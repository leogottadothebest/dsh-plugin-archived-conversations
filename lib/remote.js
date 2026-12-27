/**
 * dsh-plugin-archived-conversations — host remote service.
 *
 * Owns the `archivedSessions` Remote namespace (service key
 * `archivedSessionsRemote`). The workspace registry already keeps the
 * authoritative archive set (`archivedSessionIds`); this service adds the
 * missing lifecycle halves:
 *
 *   - `list`          — archived rows for the settings page (title, cwd,
 *                       activity time, per-row read errors),
 *   - `archive`       — delegate to the built-in registry archive,
 *   - `unarchive`     — remove one id from the archive set,
 *   - `deleteSession` — permanent deletion: live-store teardown, durable
 *                       artifact removal, workspace accounting and archive
 *                       set cleanup.
 *
 * All registry mutations run through the registry's `enqueueOperation`
 * chain, so they serialize against every other workspace write; the storage
 * domain publishes `domain/changed` for each committed state write, which
 * the workspace feed turns into client `archived` increments — unarchive
 * therefore brings the conversation straight back into the sidebar without
 * any extra plumbing.
 *
 * @module dsh-plugin-archived-conversations/remote
 */
import { dirname } from "node:path";
import { rm } from "node:fs/promises";
import { Service } from "@deepseek-ai/cordis";
import { SessionLogOffset } from "@deepseek-ai/dsh-session";
import { RemoteError, TypertRemoteService, remoteErrorOf } from "@deepseek-ai/dsh-typert-protocol";
import { archiveTimesDomainSpec } from "./times.js";

/** Cordis service key (must match the Typert invocation `service` field). */
export const ARCHIVED_SESSIONS_SERVICE_KEY = "archivedSessionsRemote";
/** Wire namespace (must match the Typert invocation `namespace` field). */
export const ARCHIVED_SESSIONS_NAMESPACE = "archivedSessions";

/**
 * How long the ≥ 0.4.0 deletion path waits for a just-detached live root's
 * persistence writer to retire (or for the core's own stop release to finish)
 * before giving up with `delete-busy`, and the pause between attempts.
 */
const CORE_DELETE_RELEASE_WAIT_MS = 5000;
const CORE_DELETE_RELEASE_RETRY_MS = 80;

/**
 * Raise one business failure carried to the client as `{ ok: false, error }`.
 *
 * The wire failure type is `RemoteError`, discriminated structurally by its
 * `code` (`remoteErrorOf`) — never by `instanceof`, per the protocol's
 * cross-realm contract.
 */
function failure(code, message, details = {}) {
  return new RemoteError(code, message, details);
}

/**
 * Whether a caught value is a Remote business failure this host raised, on
 * any realm copy of the failure class.
 */
function isRemoteFailure(value) {
  return remoteErrorOf(value) !== undefined;
}

/**
 * Detach one live session from the SessionStore.
 *
 * The store's public surface only returns a detach disposer to the fiber
 * that called `enter()`; there is no public remove-by-id. The compiled
 * SessionStore keeps its entry map and `detachEntered(entry)` reachable, so
 * this helper uses them under a feature guard and fails with a clear
 * business error when a future refactor hides them. Detaching emits
 * `session/disposed`, which drives the persistence retirement drain — so the
 * caller must flush BEFORE calling this, and must not delete the artifact
 * until the flush settled (see `deleteSession`).
 *
 * @param sessions - the live SessionStore service (`ctx.sessions`).
 * @param sessionId - the session to detach.
 * @returns true when an entry was detached, false when none was live.
 * @throws {RemoteError} when the internal escape hatch is unavailable.
 */
function detachLiveSession(sessions, sessionId) {
  if (typeof sessions?.detachEntered !== "function" || !(sessions.store instanceof Map)) {
    throw failure(
      "live-detach-unsupported",
      `session "${sessionId}" is live and this build exposes no store detach surface; retry after the session is no longer open`,
      { sessionId }
    );
  }
  const entry = sessions.store.get(sessionId);
  if (entry === undefined) return false;
  sessions.detachEntered(entry);
  return true;
}

/**
 * Host remote for archived-conversation management.
 *
 * NO `#` private members here, deliberately. Cordis hands every service out
 * through a traceable `Proxy` (`Context.get()` → `getTraceable` →
 * `createTraceable`), and the Typert gateway invokes a Remote method with
 * `Reflect.apply(method, ctx.get(serviceKey), args)` — so `this` inside a
 * gateway-dispatched method is that Proxy, not the raw instance. A `#private`
 * brand check does not survive a Proxy and throws
 * `TypeError: Receiver must be an instance of class ArchivedSessionsRemote`,
 * which surfaces as a per-row `readError` (or a failing bulk action) instead
 * of data. Internal state therefore uses ordinary underscore-prefixed
 * members, and `scripts/check-host.mjs` fails the build if `#` comes back.
 */
export class ArchivedSessionsRemote extends TypertRemoteService {
  static inject = [
    "workspaceRegistry",
    "sessionPersistence",
    "sessions",
    "sessionProjections",
    "sessionProjectionCache",
    "storageDomain"
  ];

  /** Archive-time table, opened at service init. */
  timesTable;
  /** Last observed archive set, for transition stamping (internal). */
  _lastArchived = [];
  /** Log-derived facts for rows the projection cache cannot describe. */
  _logFactCache = new Map();

  constructor(ctx) {
    super(ctx, ARCHIVED_SESSIONS_SERVICE_KEY, { namespace: ARCHIVED_SESSIONS_NAMESPACE });
  }

  /**
   * Open the archive-time domain and watch the workspace archive set: a
   * conversation entering the set (through the sidebar menu or this
   * plugin's own endpoints) gets stamped with the current time.
   *
   * Conversations archived before this service started have no record, so
   * their entries are backfilled once with the closest real timestamp the
   * session carries (last activity, then creation) — an approximation the
   * UI prefers over an empty field. Re-archiving always stamps the exact
   * moment.
   */
  async [Service.init]() {
    const domain = await this.ctx.storageDomain.open(archiveTimesDomainSpec);
    this.ctx.effect(() => () => domain.close(), "archived-conversations: archive-time domain close");
    this.timesTable = domain.table("sessions");
    this._lastArchived = [...this.ctx.workspaceRegistry.archivedSessionIds];
    for (const sessionId of this._lastArchived) {
      if (this.timesTable.get(sessionId) !== undefined) continue;
      try {
        const row = await this.describe(sessionId);
        const fallback = row.updatedAt ?? row.createdAt ?? Date.now();
        await this.timesTable.put(sessionId, { archivedAt: fallback });
      } catch (error) {
        // A single unreadable entry must not fail the service activation.
        this.ctx.logger.warn(`archived-conversations: archive-time backfill for "${sessionId}" failed: ${String(error)}`);
      }
    }
    this.ctx.on("domain/changed", (change) => {
      if (change.domain !== "workspace" || change.table !== "") return;
      queueMicrotask(() => {
        this.reconcileArchiveTimes().catch((error) => {
          this.ctx.logger.warn(`archived-conversations: archive-time reconcile failed: ${String(error)}`);
        });
      });
    });
  }

  /** Stamp every id that just entered the archive set. */
  async reconcileArchiveTimes() {
    const current = this.ctx.workspaceRegistry.archivedSessionIds;
    const previous = new Set(this._lastArchived);
    const now = Date.now();
    for (const sessionId of current) {
      if (previous.has(sessionId)) continue;
      await this.timesTable.put(sessionId, { archivedAt: now });
    }
    this._lastArchived = [...current];
  }

  /** Archive time for one id, when a record exists. */
  archivedAtOf(sessionId) {
    const record = this.timesTable?.get(sessionId);
    return typeof record?.archivedAt === "number" ? record.archivedAt : null;
  }

  /** Forget the stamp of a permanently deleted session. */
  async forgetArchiveTime(sessionId) {
    await this.timesTable?.delete(sessionId);
  }

  /**
   * Filter archived ids to one project's cwd. An unreadable row cannot
   * match a project filter (the unfiltered bulk paths still reach it).
   * Internal (underscore, not `#`): see the class note on the traceable Proxy.
   */
  async _matchProject(ids, cwd, signal) {
    if (cwd === undefined) return [...ids];
    const matches = [];
    for (const sessionId of ids) {
      signal?.throwIfAborted();
      try {
        const header = await this.ctx.workspaceRegistry.readSessionHeader(sessionId);
        if (header?.cwd === cwd) matches.push(sessionId);
      } catch {
        // Unreadable rows are skipped by project-scoped sweeps.
      }
    }
    return matches;
  }

  /**
   * The one error-signalling unit an error-carrying snapshot reports. DSH
   * core ≥ 0.3.0-rc.1 folds a failed unit transition into the snapshot's own
   * `error` field instead of throwing; the core list drops the column and
   * still serves the row (`projectionsFor`), so this plugin mirrors that
   * tolerance rather than failing the whole row.
   * @param block - one snapshot from `getProjections`.
   * @returns the block without an `error` field, else undefined.
   */
  _dropFailed(block) {
    return block === undefined || Object.hasOwn(block, "error") ? undefined : block;
  }

  /**
   * Live-row projection read, mirroring the core session list's live rung:
   * `sessionProjections.getProjections(session, summaryKeys())`. On DSH core
   * ≥ 0.3.0-rc.1 the registry's `getProjections` replaces the old
   * `cachedSnapshot` bridge; the selection-free read of older cores is kept
   * behind the feature guard.
   * Internal (underscore, not `#`): see the class note on the traceable Proxy.
   */
  _liveProjections(session) {
    const projections = this.ctx.get("sessionProjections");
    if (typeof projections?.getProjections === "function") {
      const keys = typeof projections.summaryKeys === "function" ? projections.summaryKeys() : undefined;
      return this._dropFailed(projections.getProjections(session, keys));
    }
    return projections?.cachedSnapshot?.(session);
  }

  /**
   * Cold-row projection ladder, mirroring the core session list's
   * `projectionsFor`. DSH core 0.3.0-rc.1 moved the zero-I/O cache read from
   * the `sessionProjectionCache` service onto the projection registry itself:
   * `getProjectionsFromCache(header, keys)` decodes the checkpoint the
   * header's lifecycle (`formatVersion`, `createdAt`, `cwd`, `isSeeded`)
   * claims, and the title-only predecessor rung became
   * `getProjectionsFromCache(header, ["title"], { acceptLowerFormatVersion:
   * true })`. A checkpoint written before a session format migration carries
   * a lower `formatVersion`, so it fails the strict current-version check and
   * only the predecessor rung serves its title (validated against the current
   * title unit's row version and schema).
   *
   * The pre-0.3.0 ladder is kept verbatim beneath the guard. It changed shape
   * once already, in DSH core 0.1.7-rc.2: up to 0.1.5 the pair took the
   * listed log's inherited cut — `cachedSnapshot(meta, inheritedEventCount,
   * keys?)` and `cachedPredecessorTitle(meta, inheritedEventCount)` — because
   * the cache record was located by the full log identity. From 0.1.7-rc.2
   * the record is bound by the header's lifecycle alone, within one format
   * generation the fork cut is fixed, and the pair became
   * `cachedSnapshot(meta, keys?)` / `cachedPredecessorTitle(meta)`. The
   * declared arity is the discriminator: only a face that still asks for the
   * cut is handed one.
   *
   * Seeded headers are no longer excluded on ≥ 0.3.0: the core's own cold
   * summary (`summarizeCold` → `projectionsFor`) serves a seeded header from
   * its record too, because the stored identity binds `isSeeded` — a fork
   * claims only a record written for its own seeded lifecycle. The `needsLog`
   * guard below still keeps the (potentially large, inherited-prefix) log read
   * away from seeded rows.
   * Internal (underscore, not `#`): see the class note on the traceable Proxy.
   */
  _coldProjections(header) {
    const projections = this.ctx.get("sessionProjections");
    if (typeof projections?.getProjectionsFromCache === "function") {
      // ≥ 0.3.0-rc.1 registry face: strict current-version read, then the
      // lower-format predecessor rung, exactly the core list's own pair.
      const keys = typeof projections.summaryKeys === "function" ? projections.summaryKeys() : undefined;
      return projections.getProjectionsFromCache(header, keys)
        ?? projections.getProjectionsFromCache(header, ["title"], { acceptLowerFormatVersion: true });
    }
    const cache = this.ctx.get("sessionProjectionCache");
    if (typeof cache?.cachedSnapshot !== "function") return cache?.cachedPredecessorTitle?.(header);
    if (cache.cachedSnapshot.length >= 3) {
      // ≤ 0.1.5 listing face: the inherited cut is a required argument.
      const cut = SessionLogOffset(0);
      return cache.cachedSnapshot(header, cut) ?? cache.cachedPredecessorTitle?.(header, cut);
    }
    // ≥ 0.1.7-rc.2 listing face: header-bound, no cut.
    return cache.cachedSnapshot(header) ?? cache.cachedPredecessorTitle?.(header);
  }

  /**
   * Resolve one archived row through the zero-I/O projection ladder (the same
   * rungs the core session list serves rows from): live sessions read the
   * already-materialized cells of the in-memory projection registry; cold
   * sessions read the durable checkpoint rows the persisted projection cache
   * accepts for the stored header's lifecycle, with the lower-format-version
   * predecessor-title rung above (on DSH core ≥ 0.3.0-rc.1 both run through
   * `sessionProjections.getProjectionsFromCache`; seeded headers follow the
   * core's own summary and claim the record their seeded lifecycle wrote). A
   * row that cannot be read still returns with `readError` set — the
   * management page must be able to delete a broken archive entry.
   *
   * `blank` mirrors the core session list's own flag
   * (`dsh-api-session-controller`'s `ApiSessionList`): a Session that never
   * received a single event. Those are the "new conversation" placeholders a
   * workspace reuses and recreates, and they carry no title by definition —
   * the page labels them and filters them, so it needs the flag rather than
   * inferring "no title" (a real conversation can lack a title too).
   */
  async describe(sessionId, signal) {
    signal?.throwIfAborted();
    const row = {
      sessionId,
      title: null,
      blank: false,
      cwd: null,
      createdAt: null,
      updatedAt: null,
      archivedAt: null,
      running: this.ctx.sessions.get(sessionId) !== undefined,
      readError: null
    };
    try {
      const header = await this.ctx.workspaceRegistry.readSessionHeader(sessionId);
      signal?.throwIfAborted();
      const live = this.ctx.sessions.get(sessionId);
      const projections = live !== undefined
        ? this._liveProjections(live)
        : this._coldProjections(header);
      const values = projections?.values;
      const lastPromptAt = values?.sessionListMetadata?.lastPromptAt ?? 0;
      // A cold row whose projection block carries no `sessionListMetadata`
      // predates a format migration: the cache binds a record to
      // `formatVersion` (`currentLifecycleMatches`) and exposes only the
      // *predecessor title* for an older record, so a legacy log that was
      // never re-opened has no list metadata to read. That is exactly how an
      // empty v3-era session used to survive the "real conversations only"
      // filter as an untitled row. The stored log settles both questions.
      const needsLog = live === undefined
        && header.isSeeded !== true
        && typeof values?.sessionListMetadata?.blank !== "boolean";
      const facts = needsLog ? await this._logFacts(sessionId, signal) : undefined;
      row.title = values?.title ?? facts?.title ?? null;
      row.blank = typeof values?.sessionListMetadata?.blank === "boolean"
        ? values.sessionListMetadata.blank
        : header.isSeeded === true
          // A seeded log inherited its parent's prefix, and forking is
          // blocked on blank sessions, so a fork always has content.
          ? false
          : live !== undefined
            ? live.seq === 0
            : facts?.blank ?? false;
      row.cwd = header.cwd ?? null;
      row.createdAt = header.createdAt ?? null;
      row.updatedAt = Math.max(header.createdAt ?? 0, lastPromptAt) || null;
      row.archivedAt = this.archivedAtOf(sessionId);
    } catch (error) {
      row.readError = error instanceof Error ? error.message : String(error);
    }
    return row;
  }

  /**
   * Read the two facts the projection ladder cannot serve for a legacy log.
   *
   * `blank` mirrors the core's own projection (`applySessionListMetadata`):
   * it starts true and only a `turn/start` flips it, so an empty log is one
   * without a single `turn/start`. `title` is the newest `session/title`
   * event, the same source the title projection folds — recovering it here
   * keeps a real legacy conversation from rendering as "untitled" just
   * because its cache record predates the current format.
   *
   * Memoized per Session: a legacy, never-reopened log costs one read per
   * plugin lifetime. A failed read is not memoized (it may be transient) and
   * reports `blank: false`, because hiding a conversation on an unreadable
   * log would be worse than showing it untitled.
   *
   * @param sessionId - the archived session.
   * @param signal - cancellation for the read.
   * @returns the log-derived blank flag and title (null when it has none).
   */
  async _logFacts(sessionId, signal) {
    const memo = this._logFactCache.get(sessionId);
    if (memo !== undefined) return memo;
    const options = signal === undefined ? undefined : { signal };
    let facts;
    try {
      const handle = await this.ctx.sessionPersistence.open(sessionId, "read", options);
      try {
        const { events } = await handle.read(0, undefined, options);
        let title = null;
        let started = false;
        for (const event of events) {
          if (event.type === "turn/start") started = true;
          else if (event.type === "session/title" && typeof event.data?.title === "string" && event.data.title.trim() !== "") title = event.data.title;
        }
        facts = { blank: !started, title };
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.ctx.logger.warn(`archived-conversations: could not read the log of "${sessionId}" to describe it: ${String(error)}`);
      return { blank: false, title: null };
    }
    this._logFactCache.set(sessionId, facts);
    return facts;
  }

  /**
   * List every archived conversation, newest archived first.
   * @param signal - cancellation for header reads.
   */
  async list(signal) {
    const registry = this.ctx.workspaceRegistry;
    const ids = [...registry.archivedSessionIds].reverse();
    const items = [];
    for (const sessionId of ids) {
      items.push(await this.describe(sessionId, signal));
    }
    return { items, archivedSessionIds: [...registry.archivedSessionIds] };
  }

  /**
   * Archive one known session through the built-in registry path. Provided
   * for API completeness; the sidebar menu already archives through the core
   * workspace controller.
   */
  async archive(request, signal) {
    signal?.throwIfAborted();
    await this.ctx.workspaceRegistry.archiveSession(request.sessionId);
    return {
      sessionId: request.sessionId,
      archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds]
    };
  }

  /**
   * Unarchive one session: remove its id from the durable archive set. The
   * session keeps its workspace accounting, so it reappears exactly where it
   * was in the sidebar as soon as the workspace feed replays the change.
   */
  async unarchive(request, signal) {
    signal?.throwIfAborted();
    const registry = this.ctx.workspaceRegistry;
    const { sessionId } = request;
    if (!registry.archivedSessionIds.includes(sessionId)) {
      throw failure("not-archived", `session "${sessionId}" is not archived`, { sessionId });
    }
    await registry.enqueueOperation(async () => {
      const state = registry.requireState();
      if (!state.archivedSessionIds.includes(sessionId)) return;
      await registry.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId)
      });
    });
    return { sessionId, archivedSessionIds: [...registry.archivedSessionIds] };
  }

  /**
   * Unarchive every archived session (optionally scoped to one project's
   * cwd) in one serialized registry write: the archive set is replaced once,
   * so the workspace feed emits a single `archived` increment and the
   * sidebar restores every conversation together.
   */
  async unarchiveAll(request, signal) {
    signal?.throwIfAborted();
    const registry = this.ctx.workspaceRegistry;
    const ids = await this._matchProject([...registry.archivedSessionIds], request?.cwd, signal);
    if (ids.length === 0) return { archivedSessionIds: [...registry.archivedSessionIds] };
    await registry.enqueueOperation(async () => {
      const state = registry.requireState();
      await registry.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter((id) => !ids.includes(id))
      });
    });
    return { archivedSessionIds: [...registry.archivedSessionIds] };
  }

  /**
   * Permanently delete every archived session (optionally scoped to one
   * project's cwd), sequentially, one id at a time through `deleteSession`
   * (which delegates to `workspaceRegistry.deleteSession` on DSH core
   * ≥ 0.4.0-rc.1 and keeps the pre-0.4 manual order otherwise). A per-session
   * business failure — the registry refusals are mapped to `RemoteError`s in
   * `_coreDeleteFailure` — is skipped and counted in the result instead of
   * aborting the sweep.
   */
  async deleteAll(request, signal) {
    const registry = this.ctx.workspaceRegistry;
    const ids = await this._matchProject([...registry.archivedSessionIds], request?.cwd, signal);
    let deleted = 0;
    for (const sessionId of ids) {
      signal?.throwIfAborted();
      try {
        await this.deleteSession({ sessionId }, signal);
        deleted += 1;
      } catch (error) {
        if (isRemoteFailure(error)) {
          this.ctx.logger.warn(`archived-conversations: deleteAll skipped "${sessionId}": ${error.message}`);
          continue;
        }
        throw error;
      }
    }
    return { deleted, archivedSessionIds: [...registry.archivedSessionIds] };
  }

  /**
   * Remove one session's persisted artifact directory.
   *
   * A header that cannot be read means the archive entry is already broken:
   * there is nothing on disk to remove, and the caller still cleans the
   * registry so the dead entry cannot resurrect. A real removal failure is
   * deliberately NOT swallowed — un-archiving a session whose artifact
   * survived would turn a failed deletion into a conversation that silently
   * migrates out of the archive and back into the workspace lists.
   *
   * @param sessionId - the archived session whose artifact to remove.
   * @param registry - the workspace registry (header reads).
   * @throws {RemoteError} when the persistence backend exposes no artifact path.
   */
  async _removeArtifact(sessionId, registry) {
    let header;
    try {
      header = await registry.readSessionHeader(sessionId);
    } catch (error) {
      this.ctx.logger.warn(`archived-conversations: artifact removal for "${sessionId}" skipped (unreadable archive entry): ${String(error)}`);
      return;
    }
    // `locate` is the jsonl backend's path resolution; a backend without it
    // cannot support deletion.
    const location = this.ctx.sessionPersistence.locate?.(header);
    if (location === undefined) {
      throw failure(
        "unsupported-backend",
        "this session-persistence backend does not expose session artifacts; nothing was removed from disk",
        { sessionId }
      );
    }
    await rm(dirname(location.path), { recursive: true, force: true });
  }

  /**
   * Permanently delete one archived session.
   *
   * Two paths, chosen by the runtime's capability:
   *
   * **DSH core ≥ 0.4.0-rc.1 — delegated to the registry (`registry.deleteSession`).**
   * The workspace registry now owns permanent deletion: it stops the deletion
   * set's live work (`workspace/session-stop`), takes each member's write
   * reservation through `sessionPersistence.reserveDeletion`, removes the
   * stored history through the backend's own deletion member, then drops the
   * gone ids from its header index, every Workspace's `sessionIds`, and the
   * archive and pin sets, and announces `workspace/session-deleted`. The
   * plugin must not reach around it (`SessionStore.store` /
   * `detachEntered` are still private escape hatches; the jsonl artifact
   * layout is the backend's own). What the core does NOT do is tell the
   * clients about a cold row: the removal event it forwards,
   * `api-session/removed`, is still emitted only on `session/disposed` (a
   * live session). So the plugin announces `api-session/removed` for every id
   * the registry reports deleted, and forgets the archive-time stamp / log
   * facts for them.
   *
   *   - An attached live ROOT Session holds its persistence writer; the core's
   *     `reserveDeletion` refuses with `SessionAlreadyOwnedError` until that
   *     writer is retired. The retirement drain runs asynchronously on
   *     `session/disposed`, so the first refusal is answered by flushing and
   *     detaching the live entry (feature-guarded) and retrying within a
   *     bounded window; the same window covers a
   *     `WorkspaceSessionReleaseTimeoutError` (the core's own doc: the
   *     release keeps running, a retry can succeed once it finishes).
   *   - Registry refusals surface as business failures (`RemoteError`), so a
   *     bulk sweep (`deleteAll`) skips one bad row instead of aborting:
   *     `delete-refused` (a subagent whose creator still exists),
   *     `delete-busy` (a writer another process still holds),
   *     `delete-failed` (history removal or registry cleanup failed),
   *     `unsupported-backend` (the backend reports `capabilities().delete`
   *     false — e.g. SQLite), and `live-detach-unsupported` from the escape
   *     hatch above.
   *   - A stale archive entry (the registry holds no header and persistence
   *     holds no log → `WorkspaceUnknownSessionError`) is still cleaned:
   *     nothing stored exists to delete, so the registry references are
   *     dropped and the removal announced — the operation is self-healing,
   *     as it was on the pre-0.4 path.
   *
   * **DSH core < 0.4.0 — the original manual path.** Order matters:
   *  1. flush the live store entry (public `SessionStore.flush`) so every
   *     buffered event is durable before anything is removed;
   *  2. detach the entry (feature-guarded) — the paired `session/disposed`
   *     retirement drain then finds nothing left to write;
   *  3. remove the persisted artifact directory (`fs.rm`, recursive);
   *  4. announce the removal to every client (`api-session/removed`);
   *  5. inside one registry operation: drop the id from the archive set and
   *     detach it from its workspace's `sessionIds` accounting;
   *  6. forget the archive-time stamp.
   *
   * Step 4 is what keeps a deleted conversation from coming BACK, and it is
   * the half that is easy to leave out. The client's session list is a
   * snapshot fed by `api-session/added` / `api-session/removed` — the session
   * controller emits the latter only on `session/disposed`, i.e. only for
   * sessions that were LIVE in the store — while the sidebar hides archived
   * rows at render time (`sessionVisible`) and buckets any row that no
   * workspace accounts for under "未分组" / "Ungrouped". A cold archived
   * session therefore has to be announced explicitly: without it, step 5's
   * un-archive makes the still-listed row visible again and its detach makes
   * it a stray, so the conversation appears to return to the ungrouped bucket
   * instead of disappearing. The event is in the core's forwarded-Host-event
   * allowlist (`dsh-api-remotes`, `API_REMOTE_FORWARDED_EVENTS`), so emitting
   * it here reaches every client through the same relay the core uses; a
   * duplicate for an already-detached live session is a no-op on the client
   * (`handleSessionRemoved` removes a row that is already gone).
   *
   * A row whose artifact is already gone (broken archive entry) still cleans
   * the registry — the operation is self-healing.
   */
  async deleteSession(request, signal) {
    signal?.throwIfAborted();
    const registry = this.ctx.workspaceRegistry;
    const { sessionId } = request;
    if (!registry.archivedSessionIds.includes(sessionId)) {
      throw failure("not-archived", `session "${sessionId}" is not archived`, { sessionId });
    }
    if (typeof registry.deleteSession === "function") {
      return await this._deleteViaRegistry(registry, sessionId);
    }
    return await this._deleteManually(registry, sessionId);
  }

  /** Pre-0.4.0 deletion path; kept verbatim for the older declared core lines. */
  async _deleteManually(registry, sessionId) {
    // 1 + 2 — live-store teardown. Detaching an announced entry emits
    // `session/disposed`, which already relays `api-session/removed`.
    const sessions = this.ctx.sessions;
    const live = sessions.get(sessionId);
    if (live !== undefined) {
      await sessions.flush(live);
      detachLiveSession(sessions, sessionId);
    }

    // 3 — durable artifact removal.
    await this._removeArtifact(sessionId, registry);

    // 4 — announce the removal BEFORE the archive set and the workspace
    // accounting stop hiding this session: the client must drop the row in
    // the same breath that makes it visible, or it lands in the ungrouped
    // bucket. See the method note.
    this.ctx.emit("api-session/removed", sessionId);

    // 5 — registry cleanup in one serialized operation.
    await this._forgetRegistryEntry(registry, sessionId);

    // 6 — forget the archive-time stamp and the log-derived facts.
    await this.forgetArchiveTime(sessionId);
    this._logFactCache.delete(sessionId);

    return { sessionId, deleted: true };
  }

  /** Drop a dangling archive entry's registry references (no stored log exists to delete). */
  async _forgetRegistryEntry(registry, sessionId) {
    await registry.enqueueOperation(async () => {
      const state = registry.requireState();
      await registry.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId)
      });
      for (const entity of registry.list()) {
        if (entity.sessionIds.includes(sessionId)) await entity.detachSession(sessionId);
      }
    });
  }

  /** Announce one gone session and forget the plugin's own bookkeeping for it. */
  async _forgetOwnRecords(sessionId) {
    this.ctx.emit("api-session/removed", sessionId);
    await this.forgetArchiveTime(sessionId);
    this._logFactCache.delete(sessionId);
  }

  /**
   * Call the registry's own deletion, answering the two transient ownership
   * refusals of an attached live root: release it (flush → detach) and retry
   * within a bounded window (see the method note on `deleteSession`).
   * @param registry - the workspace registry (DSH core ≥ 0.4.0-rc.1).
   * @param sessionId - the archived session to delete.
   * @returns the deleted session ids (root first) the registry reports.
   */
  async _coreDelete(registry, sessionId) {
    const deadline = Date.now() + CORE_DELETE_RELEASE_WAIT_MS;
    for (;;) {
      try {
        return await registry.deleteSession(sessionId);
      } catch (error) {
        const name = error?.name;
        if (name !== "SessionAlreadyOwnedError" && name !== "WorkspaceSessionReleaseTimeoutError") throw error;
        if (name === "SessionAlreadyOwnedError") {
          const live = this.ctx.sessions.get(sessionId);
          if (live !== undefined) {
            await this.ctx.sessions.flush(live);
            detachLiveSession(this.ctx.sessions, sessionId);
          }
        }
        if (Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, CORE_DELETE_RELEASE_RETRY_MS));
      }
    }
  }

  /**
   * Map a registry deletion refusal onto the plugin's wire business failures.
   * Unknown error shapes are rethrown untouched so `deleteAll` aborts on
   * real faults instead of silently skipping them.
   */
  _coreDeleteFailure(error, sessionId) {
    switch (error?.name) {
      case "WorkspaceSessionDeleteUnsupportedError":
        return failure("unsupported-backend", error.message, { sessionId });
      case "WorkspaceSessionDeleteOriginError":
        return failure("delete-refused", error.message, { sessionId });
      case "SessionAlreadyOwnedError":
      case "WorkspaceSessionReleaseTimeoutError":
        return failure("delete-busy", error.message, { sessionId });
      case "WorkspaceSessionDeleteFailedError":
        return failure("delete-failed", error.message, { sessionId });
      default:
        return error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * DSH core ≥ 0.4.0-rc.1 deletion: delegate to
   * `workspaceRegistry.deleteSession` and add the plugin's own halves
   * (client announcement + timestamps).
   */
  async _deleteViaRegistry(registry, sessionId) {
    const persistence = this.ctx.sessionPersistence;
    const capabilities = persistence?.capabilities?.();
    if (capabilities !== undefined && capabilities.delete !== true) {
      throw failure(
        "unsupported-backend",
        "this session-persistence backend does not support deletion; nothing was removed",
        { sessionId }
      );
    }
    let deletedIds;
    try {
      deletedIds = await this._coreDelete(registry, sessionId);
    } catch (error) {
      if (error?.name === "WorkspaceUnknownSessionError") {
        // The archive set names a session neither live nor stored: nothing exists to delete.
        this.ctx.logger.warn(`archived-conversations: "${sessionId}" is archived but unknown to the registry; dropping the stale entry`);
        await this._forgetRegistryEntry(registry, sessionId);
        await this._forgetOwnRecords(sessionId);
        return { sessionId, deleted: true };
      }
      throw this._coreDeleteFailure(error, sessionId);
    }
    const ids = Array.isArray(deletedIds) && deletedIds.length > 0 ? deletedIds : [sessionId];
    for (const id of ids) await this._forgetOwnRecords(id);
    return { sessionId, deleted: true };
  }
}

export default ArchivedSessionsRemote;
