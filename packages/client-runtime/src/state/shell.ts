import {
  ORCHESTRATION_V2_WS_METHODS,
  SHELL_RESUME_MONITOR_THREAD_LIMIT,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  type ServerConfig,
  type ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  connectionProjectionPhase,
  isSameLiveSession,
  type PreparedConnection,
} from "../connection/model.ts";
import { addressAuthenticatesByTlsDnsName } from "../connection/routes.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { sameData } from "./sameData.ts";
import { subscribeDynamic, subscriptionRetryDelay } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import type { DeferredShellSnapshot } from "./shellPullRequests.ts";
import {
  applyShellStreamEvents,
  carryOmittedShellDecorations,
  type ShellStreamEvent,
  mergeShellSnapshotProjects,
  reuseUnchangedThreadShells,
  shellThreadsDelta,
  sameThreadPullRequests,
} from "./shellReducer.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import { markLoad } from "../loadMarks.ts";

interface GlobalShellPerfProbe {
  readonly onShellSynchronized?: (environmentId: string) => void;
}

function notifyShellSynchronized(environmentId: string): void {
  (
    globalThis as { readonly __t3PerfProbe?: GlobalShellPerfProbe }
  ).__t3PerfProbe?.onShellSynchronized?.(environmentId);
}

export type { EnvironmentShellPreview } from "../platform/persistence.ts";

export type EnvironmentShellStatus = "empty" | "cached" | "synchronizing" | "live";

/** The sample holds the time the list took to arrive, which on a slow line or a busy start is
 * more than two set clocks ever differ. Only a clock that is really off is worth correcting. */
const clockOffset = (sampleMs: number) => (Math.abs(sampleMs) < 15_000 ? 0 : sampleMs);

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot>;
  readonly status: EnvironmentShellStatus;
  /** Server minus local wall time, sampled on each sync and never saved to disk. */
  readonly serverClockOffsetMs?: number | undefined;
  readonly error: Option.Option<string>;
  /**
   * Changes with each authoritative snapshot (not enrichment refreshes); 0 until the first one.
   * Thread families read for an older generation may miss changes from before the latest snapshot,
   * so they are read again.
   */
  readonly generation: number;
  /** Sequences of the thread removals applied since the latest authoritative snapshot. */
  readonly removedAt: ReadonlyMap<ThreadId, number>;
  /** Only explicit deletions. Archiving a thread also takes it out of the active list. */
  readonly deletedIds?: ReadonlySet<ThreadId> | undefined;
}

const EMPTY_REMOVALS: ReadonlyMap<ThreadId, number> = new Map();
// Shared by every shell state, so a rebuilt one never reuses a generation another already used.
let lastShellGeneration = 0;

export const EMPTY_SHELL_STATE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "empty",
  error: Option.none(),
  generation: 0,
  removedAt: EMPTY_REMOVALS,
};

function shellStatusForSnapshot(
  snapshot: Option.Option<OrchestrationV2ShellSnapshot>,
): EnvironmentShellStatus {
  return Option.isSome(snapshot) ? "cached" : "empty";
}

function withoutDeferredPullRequests(value: DeferredShellSnapshot): OrchestrationV2ShellSnapshot {
  if (value.loadPullRequests === undefined) return value;
  const { loadPullRequests: _deferred, ...snapshot } = value;
  return snapshot;
}

const SHELL_SYNCHRONIZATION_ERROR_MESSAGE = "Could not load this computer's chats.";
/**
 * Leading-edge + trailing-edge frame coalescing for live shell deltas: the first
 * update applies with zero delay, while burst updates arriving within one frame
 * (e.g. 10 chats working at once) fold into a single reducer/atom commit.
 */
const SHELL_EVENT_COALESCE_MS = 16;
const SHELL_EVENT_MAX_BATCH = 64;

export const makeEnvironmentShellState = Effect.fn("EnvironmentShellState.make")(function* (
  retainedSnapshot?: OrchestrationV2ShellSnapshot,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const ownedDataCleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
  const bootCursorStore = yield* Persistence.BootSyncCursorStore;
  const snapshotLoader = yield* ShellSnapshotLoader.ShellSnapshotLoader;
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const environmentId = supervisor.target.environmentId;
  const cacheLoadStartedAt = performance.now();
  const bootCursor =
    retainedSnapshot === undefined ? bootCursorStore.readSync(environmentId) : undefined;
  const hasBootShellCursor =
    bootCursor?.shellSequence !== undefined && snapshotLoader.resumeCachedSnapshot === true;
  const loadCachedShell = cache.loadShell(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not load cached environment shell.").pipe(
        Effect.annotateLogs({
          environmentId,
          ...safeErrorLogAttributes(error),
        }),
        Effect.as(Option.none<DeferredShellSnapshot>()),
      ),
    ),
  );
  const cached =
    retainedSnapshot !== undefined
      ? Option.some(retainedSnapshot)
      : hasBootShellCursor
        ? Option.none<DeferredShellSnapshot>()
        : yield* loadCachedShell;
  if (!hasBootShellCursor) {
    markLoad("shell.cached", {
      ms: Math.round(performance.now() - cacheLoadStartedAt),
      threads: Option.match(cached, { onNone: () => 0, onSome: (value) => value.threads.length }),
    });
  }
  let knownProjectIdentities = bootCursor?.knownProjectIdentities;
  const cacheHydrationDone = hasBootShellCursor ? Deferred.makeUnsafe<void>() : undefined;
  const pendingBootCursor = yield* Ref.make(hasBootShellCursor);
  const cachedSnapshot = Option.map(cached, withoutDeferredPullRequests);
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: cachedSnapshot,
    status: shellStatusForSnapshot(cachedSnapshot),
  });
  const awaitingCompletion = yield* Ref.make(false);
  // Whether the in-memory snapshot finished synchronizing with a server.
  const synchronizedSnapshot = yield* Ref.make(false);
  const lastAuthoritativeSession = yield* Ref.make<RpcSession | null>(null);
  const activeSubscriptionSession = yield* Ref.make<RpcSession | null>(null);
  const latestLiveSnapshot = yield* Ref.make<Option.Option<OrchestrationV2ShellSnapshot>>(
    Option.none(),
  );
  const persistence = yield* Queue.sliding<OrchestrationV2ShellSnapshot>(1);

  const persistenceLock = yield* Semaphore.make(1);
  let lastPersisted: OrchestrationV2ShellSnapshot | undefined;
  let persistedIdentities = knownProjectIdentities;
  const alreadySaved = (snapshot: OrchestrationV2ShellSnapshot, identities: string | undefined) =>
    snapshot === lastPersisted && identities === persistedIdentities;
  // Rows still waiting for their deferred pull request links, which must not be saved:
  // the cache would keep them without links until the next server refresh.
  let pendingLinkRows = new Set<OrchestrationV2ThreadShell>();
  const persistLatest = Effect.fn("EnvironmentShellState.persistLatest")(function* (
    flush: boolean,
  ) {
    while (true) {
      if (supervisor.isRemoved?.() === true) return;
      // Read before the snapshot, so what is saved never claims more than the copy holds.
      const projectIdentities = knownProjectIdentities;
      const latest = yield* Ref.get(latestLiveSnapshot);
      if (Option.isNone(latest) || alreadySaved(latest.value, projectIdentities)) return;
      if (latest.value.threads.some((thread) => pendingLinkRows.has(thread))) return;
      const snapshot = latest.value;
      const saved = yield* cache.saveShell(environmentId, snapshot).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist environment shell cache.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
            Effect.as(false),
          ),
        ),
      );
      // Removed during the save: the copy is gone, so its sequence must not be kept either.
      if (!saved || supervisor.isRemoved?.() === true) return;
      lastPersisted = snapshot;
      persistedIdentities = projectIdentities;
      yield* bootCursorStore
        .save(environmentId, {
          shellSequence: snapshot.snapshotSequence,
          ...(snapshot.decorationCursor === undefined
            ? {}
            : { decorationCursor: snapshot.decorationCursor }),
          ...(snapshot.idleSubagentsOmitted === true ? { idleSubagentsOmitted: true } : {}),
          ...(snapshot.idleAppOwnedSubagentsOmitted === true
            ? { idleAppOwnedSubagentsOmitted: true }
            : {}),
          ...(projectIdentities === undefined ? {} : { knownProjectIdentities: projectIdentities }),
        })
        .pipe(Effect.ignore);
      // Only lifecycle flushes chase updates that arrived during an in-flight save.
      // The regular worker leaves those updates for the next write window.
      if (!flush) return;
    }
  }, persistenceLock.withPermit);
  const persist = () => persistLatest(false);
  const flushLiveShellSnapshot = persistLatest(true);

  // Register before scoped worker fibers so reverse finalizer order interrupts
  // those fibers first and this flush sees a stable latestLiveSnapshot.
  yield* Effect.addFinalizer(() => flushLiveShellSnapshot);

  // One write holds every row, about 7 MB for a heavy user, and rows change all day. The next
  // start catches up from the saved sequence, so a copy that is a minute old costs it nothing.
  yield* runCachePersistence(persistence, persist, "1 minute").pipe(Effect.forkScoped);

  const setDisconnected = Ref.set(awaitingCompletion, false).pipe(
    Effect.andThen(
      SubscriptionRef.update(state, (current) => ({
        ...current,
        status: shellStatusForSnapshot(current.snapshot),
      })),
    ),
    Effect.andThen(flushLiveShellSnapshot.pipe(Effect.forkScoped)),
    Effect.asVoid,
  );
  const setSynchronizing = SubscriptionRef.update(state, (current) => ({
    ...current,
    status: "synchronizing" as const,
    error: Option.none(),
  }));
  const setReady = SubscriptionRef.update(state, (current) =>
    current.status === "live"
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setStreamError = (error: unknown) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(Effect.logWarning("Could not synchronize the environment shell.")),
      Effect.annotateLogs({
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status: shellStatusForSnapshot(current.snapshot),
          error: Option.some(SHELL_SYNCHRONIZATION_ERROR_MESSAGE),
        })),
      ),
    );

  // Server items and deferred link fills both read the snapshot and write it back; one at a
  // time, so neither can overwrite what the other wrote in between.
  const snapshotWriteLock = yield* Semaphore.make(1);
  // Tracks whether the current incremental shell resume sent a decorationCursor
  // without yet receiving an authoritative full snapshot; if the server finishes
  // `synchronized` without a decorationCursor, it predates the decoration journal.
  let awaitingIncrementalDecorationCursor = false;

  // Captured so work started from the subscription callback still ends with this state.
  const stateScope = yield* Effect.scope;
  /**
   * A deleted chat's saved messages and panels go too, also when no view of it is open to hear
   * of it.
   */
  const forgetDeletedThreads = (threadIds: ReadonlyArray<ThreadId>) =>
    Effect.forEach(
      threadIds,
      (threadId) =>
        cache
          .removeThread(environmentId, threadId)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not remove a deleted chat's saved copy.").pipe(
                Effect.annotateLogs({ environmentId, threadId, ...safeErrorLogAttributes(error) }),
              ),
            ),
          ),
      { discard: true },
    ).pipe(
      Effect.andThen(ownedDataCleanup.forgetThreads?.(environmentId, threadIds) ?? Effect.void),
    );

  // Apply each received batch with one state write. The RPC client's bounded
  // buffer can split a server chunk, so a bulk action can still need several
  // writes, but each write includes every event in that batch.
  const applyItems = Effect.fn("EnvironmentShellState.applyItems")(function* (
    items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
    // Ids of rows whose links will fill later; they are held out of saves before one queues.
    pendingLinkIds?: ReadonlySet<ThreadId>,
    receivedAtMs?: number,
  ) {
    // If a boot-cursor fast-start subscribed before full cached shell hydration completed,
    // wait for disk hydration before applying incremental deltas or completion (unless an
    // authoritative full snapshot arrived first, which supersedes the disk cache).
    const hasAuthoritativeSnapshot = items.some(
      (item) => item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined,
    );
    if (cacheHydrationDone !== undefined && !hasAuthoritativeSnapshot) {
      yield* Deferred.await(cacheHydrationDone);
    }
    const deletedThreadIds: ThreadId[] = [];
    yield* snapshotWriteLock.withPermit(
      Effect.gen(function* () {
        const initial = yield* SubscriptionRef.get(state);
        let waiting = yield* Ref.get(awaitingCompletion);
        let next = initial;
        let receivedSnapshot = false;
        let updatedIdentities: string | undefined;
        for (let index = 0; index < items.length; index++) {
          const item = items[index]!;
          if (item.kind === "synchronized") {
            waiting = false;
            if (Option.isSome(next.snapshot)) {
              markLoad("shell.live");
              notifyShellSynchronized(environmentId);
              yield* Ref.set(synchronizedSnapshot, true);
              const heldCursor = next.snapshot.value.decorationCursor;
              const cursor = item.decorationCursor;
              const lostDecorationJournal =
                awaitingIncrementalDecorationCursor &&
                cursor === undefined &&
                heldCursor !== undefined;
              awaitingIncrementalDecorationCursor = false;
              const heldSnapshot = next.snapshot.value;
              const snapshot =
                item.throughSequence !== undefined &&
                item.throughSequence > heldSnapshot.snapshotSequence
                  ? { ...heldSnapshot, snapshotSequence: item.throughSequence }
                  : heldSnapshot;
              let synchronizedNextSnapshot: Option.Option<OrchestrationV2ShellSnapshot>;
              if (lostDecorationJournal) {
                const { decorationCursor: _dropped, ...withoutCursor } = snapshot;
                synchronizedNextSnapshot = Option.some(withoutCursor);
              } else if (
                cursor === undefined ||
                (cursor.epoch === heldCursor?.epoch && cursor.revision === heldCursor.revision)
              ) {
                synchronizedNextSnapshot =
                  snapshot === heldSnapshot ? next.snapshot : Option.some(snapshot);
              } else {
                synchronizedNextSnapshot = Option.some(
                  carryOmittedShellDecorations(heldSnapshot, {
                    ...snapshot,
                    decorationCursor: cursor,
                  }),
                );
              }
              next = {
                removedAt: next.removedAt,
                deletedIds: next.deletedIds,
                snapshot: synchronizedNextSnapshot,
                serverClockOffsetMs:
                  item.serverTimeMs !== undefined && receivedAtMs !== undefined
                    ? clockOffset(item.serverTimeMs - receivedAtMs)
                    : undefined,
                status: "live",
                error: Option.none(),
                generation:
                  next.generation === 0 || lostDecorationJournal
                    ? ++lastShellGeneration
                    : next.generation,
              };
            } else {
              awaitingIncrementalDecorationCursor = false;
            }
            continue;
          }
          const authoritative =
            item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined;
          if (authoritative) {
            awaitingIncrementalDecorationCursor = false;
          }
          let removedAt = next.removedAt;
          let nextSnapshot: OrchestrationV2ShellSnapshot;
          if (item.kind === "snapshot") {
            updatedIdentities = item.projectIdentities ?? updatedIdentities;
            nextSnapshot = mergeShellSnapshotProjects(
              Option.getOrNull(next.snapshot),
              item.snapshot,
              item.resolvedRepositoryIdentityRoots === undefined
                ? undefined
                : {
                    resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots,
                  },
            );
            // A new name or progress line replaces the row's object, which still needs its links.
            if (
              !authoritative &&
              pendingLinkRows.size > 0 &&
              nextSnapshot.threads !== Option.getOrUndefined(next.snapshot)?.threads
            ) {
              for (const row of shellThreadsDelta(nextSnapshot.threads)?.replacements ?? []) {
                if (pendingLinkRows.has(row.previous)) pendingLinkRows.add(row.next);
              }
            }
          } else {
            const events: ShellStreamEvent[] = [item];
            while (index + 1 < items.length) {
              const following = items[index + 1]!;
              if (following.kind === "snapshot" || following.kind === "synchronized") break;
              events.push(following);
              index++;
            }
            if (Option.isNone(next.snapshot)) {
              // Our saved list is still loading. The server names what was deleted since then
              // before it sends the whole list, which no longer shows it.
              for (const event of events) {
                if (event.kind === "thread.removed" && event.deleted === true)
                  deletedThreadIds.push(event.threadId);
              }
              continue;
            }
            const snapshot = next.snapshot.value;
            nextSnapshot = applyShellStreamEvents(snapshot, events);
            let sequence = snapshot.snapshotSequence;
            let removals: Map<ThreadId, number> | undefined;
            for (const event of events) {
              if (event.sequence <= sequence) continue;
              sequence = event.sequence;
              if (event.kind === "thread.removed") {
                (removals ??= new Map(removedAt)).set(event.threadId, event.sequence);
                if (event.deleted === true) deletedThreadIds.push(event.threadId);
              }
            }
            removedAt = removals ?? removedAt;
          }
          receivedSnapshot ||= item.kind === "snapshot";
          next = {
            snapshot: Option.some(nextSnapshot),
            status: waiting ? "synchronizing" : "live",
            error: Option.none(),
            serverClockOffsetMs: authoritative && !waiting ? undefined : next.serverClockOffsetMs,
            generation: authoritative ? ++lastShellGeneration : next.generation,
            removedAt: authoritative ? EMPTY_REMOVALS : removedAt,
            deletedIds: authoritative ? undefined : next.deletedIds,
          };
        }
        yield* Ref.set(awaitingCompletion, waiting);
        if (next === initial) return;
        if (pendingLinkIds !== undefined && Option.isSome(next.snapshot)) {
          pendingLinkRows = new Set(
            next.snapshot.value.threads.filter((thread) => pendingLinkIds.has(thread.id)),
          );
        }
        if (Option.isSome(next.snapshot)) {
          yield* Ref.set(latestLiveSnapshot, next.snapshot);
        }
        // Saved with the snapshot, never before it: a start from an older copy that claims
        // these identities would not be sent them again.
        knownProjectIdentities = updatedIdentities ?? knownProjectIdentities;
        // A reconnect may replay deletions immediately before its new snapshot.
        const deletedIds = deletedThreadIds.length ? new Set(next.deletedIds) : undefined;
        for (const id of deletedThreadIds) deletedIds?.add(id);
        yield* SubscriptionRef.set(state, deletedIds ? { ...next, deletedIds } : next);
        if (receivedSnapshot) {
          const session = yield* Ref.get(activeSubscriptionSession);
          if (session !== null) {
            yield* Ref.set(lastAuthoritativeSession, session);
          }
        }
        if (
          next.snapshot !== initial.snapshot &&
          Option.isSome(next.snapshot) &&
          !alreadySaved(next.snapshot.value, knownProjectIdentities)
        ) {
          yield* Queue.offer(persistence, next.snapshot.value);
        }
      }),
    );
    if (deletedThreadIds.length > 0) {
      yield* forgetDeletedThreads(deletedThreadIds).pipe(Effect.forkIn(stateScope));
    }
  });

  // Rows can arrive before their pull request links (see DeferredShellSnapshot), so the list
  // paints first. The links then fill into the rows that still hold the object they arrived
  // with; a row the server has replaced since carries its own links.
  // Each full snapshot supersedes the previous one's fill; links from an older snapshot must
  // not land on rows a newer snapshot reused. A cancelled fill's rows stay pending until the
  // next snapshot replaces the pending set.
  let activeFill: Fiber.Fiber<void> | undefined;
  const cancelActiveFill = Effect.suspend(() => {
    const fill = activeFill;
    activeFill = undefined;
    return fill === undefined ? Effect.void : Fiber.interrupt(fill);
  });
  const fillDeferredPullRequests = Effect.fnUntraced(function* (
    source: DeferredShellSnapshot,
    applied: OrchestrationV2ShellSnapshot,
  ) {
    yield* cancelActiveFill;
    if (source.loadPullRequests === undefined) return;
    const arrivedIds = new Set(source.threads.map((thread) => thread.id));
    const arrivedRows = new Set(applied.threads.filter((thread) => arrivedIds.has(thread.id)));
    pendingLinkRows = arrivedRows;
    activeFill = yield* source.loadPullRequests.pipe(
      Effect.flatMap((linksByThreadId) => writeFilledLinks(linksByThreadId, arrivedRows)),
      Effect.forkIn(stateScope),
    );
  });
  const writeFilledLinks = Effect.fnUntraced(
    function* (
      linksByThreadId: ReadonlyMap<ThreadId, ReadonlyArray<ThreadPullRequestLink>>,
      arrivedRows: ReadonlySet<OrchestrationV2ThreadShell>,
    ) {
      const filled = yield* SubscriptionRef.modify(
        state,
        (current): [Option.Option<OrchestrationV2ShellSnapshot>, EnvironmentShellState] => {
          if (Option.isNone(current.snapshot)) return [Option.none(), current];
          const snapshot = current.snapshot.value;
          let changed = false;
          const threads = snapshot.threads.map((thread) => {
            if (!arrivedRows.has(thread)) return thread;
            const links = linksByThreadId.get(thread.id);
            // A reused row may already hold these links from an earlier fill.
            if (sameThreadPullRequests(thread.pullRequests, links)) return thread;
            changed = true;
            if (links === undefined) {
              const { pullRequests: _previous, ...row } = thread;
              return row;
            }
            return { ...thread, pullRequests: links };
          });
          if (!changed) return [Option.none(), current];
          const next = carryOmittedShellDecorations(snapshot, { ...snapshot, threads });
          return [Option.some(next), { ...current, snapshot: Option.some(next) }];
        },
      );
      // Saves skipped while links were pending are queued again. Cached rows are never live:
      // until a server snapshot arrives there is nothing new to save.
      pendingLinkRows = new Set();
      const live = yield* Ref.get(latestLiveSnapshot);
      if (Option.isNone(live)) return;
      const latest = Option.isSome(filled) ? filled : live;
      yield* Ref.set(latestLiveSnapshot, latest);
      yield* Queue.offer(persistence, latest.value);
    },
    (effect) => snapshotWriteLock.withPermit(effect),
  );
  if (Option.isSome(cached) && Option.isSome(cachedSnapshot)) {
    yield* fillDeferredPullRequests(cached.value, cachedSnapshot.value);
  }
  // Not a `resubscribe` signal: those are dropped this soon after a subscription started.
  const bootReload = yield* Deferred.make<void>();
  if (cacheHydrationDone !== undefined) {
    yield* Effect.gen(function* () {
      const loaded = yield* loadCachedShell;
      markLoad("shell.cached", {
        ms: Math.round(performance.now() - cacheLoadStartedAt),
        threads: Option.match(loaded, { onNone: () => 0, onSome: (value) => value.threads.length }),
      });
      let hydratedOk = false;
      yield* snapshotWriteLock.withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          // Only install disk snapshot if a live authoritative snapshot did not already arrive.
          if (Option.isNone(current.snapshot) && Option.isSome(loaded)) {
            const plain = withoutDeferredPullRequests(loaded.value);
            // Going into the background flushes even a quiet connection. Its list is
            // already on disk unless a previous save stopped before updating the cursor.
            if (
              bootCursor?.shellSequence === plain.snapshotSequence &&
              sameData(bootCursor.decorationCursor, plain.decorationCursor) &&
              bootCursor.idleSubagentsOmitted === plain.idleSubagentsOmitted &&
              bootCursor.idleAppOwnedSubagentsOmitted === plain.idleAppOwnedSubagentsOmitted
            ) {
              lastPersisted = plain;
            }
            yield* SubscriptionRef.set(state, {
              ...current,
              snapshot: Option.some(plain),
              status: current.status === "empty" ? "cached" : current.status,
            });
            yield* fillDeferredPullRequests(loaded.value, plain);
            hydratedOk = true;
          } else if (Option.isSome(current.snapshot)) {
            hydratedOk = true;
          }
          yield* Ref.set(pendingBootCursor, false);
        }),
      );
      yield* Deferred.succeed(cacheHydrationDone, undefined);
      if (!hydratedOk) {
        // Disk cache was empty or corrupt despite a boot cursor; trigger full subscribe.
        yield* Deferred.succeed(bootReload, undefined);
      }
    }).pipe(Effect.forkScoped);
  }

  // When the supervisor exposes `leaseVerified`, wait for its wake probe to confirm the live
  // lease before resyncing (or let the replacement session subscribe cleanly on probe failure),
  // avoiding a resubscribe storm onto a dead suspended socket.
  const foregroundResubscriptions: Stream.Stream<void> =
    supervisor.leaseVerified !== undefined
      ? supervisor.leaseVerified.pipe(
          Stream.filterEffect((verifiedSession) =>
            SubscriptionRef.get(supervisor.session).pipe(
              Effect.map((current) => Option.getOrNull(current) === verifiedSession),
            ),
          ),
          Stream.as(undefined),
        )
      : Option.match(wakeups, {
          onNone: () => Stream.never,
          onSome: (service) =>
            service.changes.pipe(
              Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup),
              Stream.as(undefined),
            ),
        });

  const resolveSessionPrepared = (
    session: RpcSession,
  ): Effect.Effect<Option.Option<PreparedConnection>> =>
    session.prepared !== undefined
      ? Effect.succeed(Option.some(session.prepared))
      : SubscriptionRef.get(supervisor.prepared).pipe(
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                SubscriptionRef.changes(supervisor.prepared).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((value) => value.value),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                ),
            }),
          ),
          Effect.map((prepared) =>
            session.httpBaseUrl === undefined || prepared.httpBaseUrl === session.httpBaseUrl
              ? Option.some(prepared)
              : Option.none(),
          ),
        );

  // Prefetch the cold HTTP shell snapshot as soon as `supervisor.prepared` is set (during
  // `stage: "opening"`, in parallel with the WebSocket handshake and `subscribeServerConfig`)
  // so mobile cold connect doesn't serialize `initialConfig` -> HTTP snapshot -> `subscribeShell`.
  // Results are held in memory and NEVER applied or persisted until `session.initialConfig`
  // proves the environment identity while the same session is still active.
  const canPrefetchColdHttpFor = (prepared: PreparedConnection) =>
    prepared.e2e === true ||
    prepared.descriptor !== undefined ||
    addressAuthenticatesByTlsDnsName(prepared.httpBaseUrl);
  const prefetchedColdHttp = new Map<string, Fiber.Fiber<Option.Option<DeferredShellSnapshot>>>();
  const clearPrefetchedColdHttp = Effect.fnUntraced(function* (keepKey?: string) {
    const fibers: Array<Fiber.Fiber<Option.Option<DeferredShellSnapshot>>> = [];
    for (const [key, fiber] of prefetchedColdHttp) {
      if (key === keepKey) continue;
      prefetchedColdHttp.delete(key);
      fibers.push(fiber);
    }
    if (fibers.length > 0) {
      yield* Fiber.interruptAll(fibers);
    }
  });
  const claimColdHttp = Effect.fnUntraced(function* (key: string) {
    const claimed = prefetchedColdHttp.get(key);
    if (claimed === undefined) {
      yield* clearPrefetchedColdHttp();
      return;
    }
    prefetchedColdHttp.delete(key);
    // This download now belongs to the socket. Withdrawing it must stop
    // the request even while closing the other routes.
    return yield* clearPrefetchedColdHttp().pipe(
      Effect.andThen(Fiber.join(claimed)),
      Effect.onInterrupt(() => Fiber.interrupt(claimed)),
    );
  });
  const loadHttpSnapshot = Effect.fnUntraced(function* (
    prepared: PreparedConnection,
    selection: Parameters<typeof snapshotLoader.load>[1],
  ) {
    const startedAt = performance.now();
    const snapshot = yield* snapshotLoader.load(prepared, selection);
    markLoad("shell.http", {
      ms: Math.round(performance.now() - startedAt),
      threads: Option.match(snapshot, {
        onNone: () => 0,
        onSome: (value) => value.threads.length,
      }),
    });
    return snapshot;
  });
  const coldSelection = { omitIdleSubagents: true, omitIdleAppOwnedSubagents: true };
  const startColdHttpPrefetch = Effect.fnUntraced(function* () {
    if (snapshotLoader.resumeCachedSnapshot !== true || hasBootShellCursor) return;
    const current = yield* SubscriptionRef.get(state);
    if (Option.isSome(current.snapshot)) {
      yield* clearPrefetchedColdHttp();
      return;
    }
    const connState = yield* SubscriptionRef.get(supervisor.state);
    const preparedOpt = yield* SubscriptionRef.get(supervisor.prepared);
    if (connState.phase !== "connecting" || Option.isNone(preparedOpt)) {
      // A fast handshake can publish the live socket before the subscription
      // sees it opening. Keep only that route's download for it to claim.
      yield* clearPrefetchedColdHttp(
        connState.phase === "connected"
          ? Option.getOrUndefined(preparedOpt)?.httpBaseUrl
          : undefined,
      );
      return;
    }
    // Synchronizing publishes the same prepared address again, after the
    // opening socket may already have taken its download out of the map.
    if (connState.stage !== "opening") return;
    const prepared = preparedOpt.value;
    if (!canPrefetchColdHttpFor(prepared)) return;
    const key = prepared.httpBaseUrl;
    if (prefetchedColdHttp.has(key)) return;
    const fiber = yield* loadHttpSnapshot(prepared, coldSelection).pipe(
      Effect.forkIn(stateScope, { startImmediately: true }),
    );
    prefetchedColdHttp.set(key, fiber);
  });
  if (snapshotLoader.resumeCachedSnapshot === true && !hasBootShellCursor) {
    yield* Stream.merge(
      SubscriptionRef.changes(supervisor.prepared),
      SubscriptionRef.changes(supervisor.state),
    ).pipe(
      Stream.runForEach(() => startColdHttpPrefetch()),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  let pendingColdHttp:
    | { readonly session: RpcSession; readonly snapshot: DeferredShellSnapshot }
    | undefined;
  const coldHttpApplyLock = yield* Semaphore.make(1);
  const applyPendingColdHttp = (targetSession: RpcSession, config: ServerConfig) =>
    coldHttpApplyLock.withPermits(1)(
      Effect.gen(function* () {
        const currentActive = yield* Ref.get(activeSubscriptionSession);
        const live = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
        const opening =
          supervisor.openingSession === undefined
            ? null
            : Option.getOrNull(yield* SubscriptionRef.get(supervisor.openingSession));
        // Defense in depth alongside `Effect.forkScoped` cancellation on session switch.
        const stillActive =
          currentActive === targetSession && (live === targetSession || opening === targetSession);
        if (!stillActive) {
          if (pendingColdHttp?.session === targetSession) pendingColdHttp = undefined;
          return;
        }
        const pending = pendingColdHttp;
        if (pending?.session === targetSession) {
          pendingColdHttp = undefined;
          yield* cancelActiveFill;
          const previous = yield* SubscriptionRef.get(state);
          const snapshot = reuseUnchangedThreadShells(
            Option.getOrNull(previous.snapshot),
            withoutDeferredPullRequests(pending.snapshot),
          );
          const pendingLinkIds = new Set(
            pending.snapshot.loadPullRequests === undefined
              ? []
              : pending.snapshot.threads.map((thread) => thread.id),
          );
          yield* applyItems([{ kind: "snapshot", snapshot }], pendingLinkIds);
          const updated = yield* SubscriptionRef.get(state);
          if (Option.isSome(updated.snapshot)) {
            yield* fillDeferredPullRequests(pending.snapshot, updated.snapshot.value);
          }
        }
        if (config.shellResumeCompletionMarker !== true) {
          yield* snapshotWriteLock.withPermit(
            Effect.gen(function* () {
              if ((yield* Ref.get(activeSubscriptionSession)) !== targetSession) return;
              yield* Ref.set(awaitingCompletion, false);
              yield* SubscriptionRef.update(state, (currentState) =>
                Option.isSome(currentState.snapshot) && currentState.status !== "live"
                  ? { ...currentState, status: "live" as const, error: Option.none() }
                  : currentState,
              );
            }),
          );
        }
      }),
    );

  yield* setSynchronizing;
  // A defect ends the whole subscription, whether it came over the socket or
  // while applying an update. Back off and subscribe again, or the thread
  // list stops updating until the app is reopened.
  let defectRetries = 0;
  const followShell = (): Effect.Effect<void, never, EnvironmentSupervisor.EnvironmentSupervisor> =>
    subscribeDynamic(
      ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      Effect.fn("EnvironmentShellState.makeSubscribeInput")(function* (session) {
        const liveSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
        const isOpeningSession = liveSession !== session;
        const prewarmingReplacement = isOpeningSession && liveSession !== null;
        if (!prewarmingReplacement) {
          yield* Ref.set(activeSubscriptionSession, session);
        }
        let current = yield* SubscriptionRef.get(state);
        const useBootCursorPipeline =
          !prewarmingReplacement &&
          (yield* Ref.get(pendingBootCursor)) &&
          bootCursor?.shellSequence !== undefined;
        if (useBootCursorPipeline) {
          yield* Ref.set(awaitingCompletion, true);
          yield* setSynchronizing;
          awaitingIncrementalDecorationCursor = bootCursor!.decorationCursor !== undefined;
          return {
            afterSequence: bootCursor!.shellSequence!,
            ...(bootCursor!.decorationCursor === undefined
              ? {}
              : { decorationCursor: bootCursor!.decorationCursor }),
            ...(knownProjectIdentities === undefined ? {} : { knownProjectIdentities }),
            ...(bootCursor!.idleSubagentsOmitted === true
              ? { omitIdleSubagents: true as const }
              : {}),
            ...(bootCursor!.idleAppOwnedSubagentsOmitted === true
              ? { omitIdleAppOwnedSubagents: true as const }
              : {}),
            requestCompletionMarker: true as const,
          };
        }
        if (
          isOpeningSession &&
          snapshotLoader.resumeCachedSnapshot === true &&
          Option.isSome(current.snapshot) &&
          current.snapshot.value.snapshotSequence > 0
        ) {
          const snapshot = current.snapshot.value;
          const refreshMonitorThreadIds = snapshot.threads.flatMap((thread) =>
            (thread.longRunningWork?.monitorCount ?? 0) > 0 ? [thread.id] : [],
          );
          if (refreshMonitorThreadIds.length <= SHELL_RESUME_MONITOR_THREAD_LIMIT) {
            if (!prewarmingReplacement) {
              yield* Ref.set(awaitingCompletion, true);
              yield* setSynchronizing;
              awaitingIncrementalDecorationCursor = snapshot.decorationCursor !== undefined;
            }
            return {
              afterSequence: snapshot.snapshotSequence,
              ...(snapshot.decorationCursor === undefined
                ? {}
                : { decorationCursor: snapshot.decorationCursor }),
              ...(knownProjectIdentities === undefined ? {} : { knownProjectIdentities }),
              ...(refreshMonitorThreadIds.length > 0 ? { refreshMonitorThreadIds } : {}),
              ...(snapshot.idleSubagentsOmitted === true
                ? { omitIdleSubagents: true as const }
                : {}),
              ...(snapshot.idleAppOwnedSubagentsOmitted === true
                ? { omitIdleAppOwnedSubagents: true as const }
                : {}),
              requestCompletionMarker: true as const,
            };
          }
        }
        if (
          isOpeningSession &&
          !prewarmingReplacement &&
          snapshotLoader.resumeCachedSnapshot === true &&
          Option.isNone(current.snapshot)
        ) {
          yield* Ref.set(synchronizedSnapshot, false);
          yield* Ref.set(awaitingCompletion, true);
          yield* setSynchronizing;
          awaitingIncrementalDecorationCursor = false;
          // Join this session's prefetched HTTP snapshot in memory (keyed to the session's
          // own route, never to a competing hedged route in `supervisor.prepared`), but defer
          // applying and persisting it until `session.initialConfig` proves the environment id.
          const preparedOpt = yield* SubscriptionRef.get(supervisor.prepared);
          const sessionPrepared =
            session.prepared ??
            (Option.isSome(preparedOpt) &&
            (session.httpBaseUrl === undefined ||
              preparedOpt.value.httpBaseUrl === session.httpBaseUrl)
              ? preparedOpt.value
              : undefined);
          const sessionRouteKey = sessionPrepared?.httpBaseUrl ?? session.httpBaseUrl;
          let httpSnapshot: Option.Option<DeferredShellSnapshot> = Option.none();
          if (sessionRouteKey !== undefined) {
            const claimed = yield* claimColdHttp(sessionRouteKey);
            if (claimed !== undefined) {
              httpSnapshot = claimed;
            } else if (sessionPrepared !== undefined && canPrefetchColdHttpFor(sessionPrepared)) {
              httpSnapshot = yield* loadHttpSnapshot(sessionPrepared, coldSelection);
            }
          }
          let resumedAfterSequence: number | undefined;
          let resumedDecorationCursor: OrchestrationV2ShellSnapshot["decorationCursor"];
          if (Option.isSome(httpSnapshot)) {
            pendingColdHttp = { session, snapshot: httpSnapshot.value };
            resumedAfterSequence = httpSnapshot.value.snapshotSequence;
            resumedDecorationCursor = httpSnapshot.value.decorationCursor;
          }
          // Apply the prefetched snapshot (and clear legacy awaitingCompletion) ONLY after
          // `initialConfig` succeeds and proves environment identity while this session is active.
          // Fork into the subscription stream's scope (not `stateScope`) so withdrawing a losing
          // opening session interrupts this waiter and drops its held snapshot immediately.
          yield* session.initialConfig.pipe(
            Effect.flatMap((config) => applyPendingColdHttp(session, config)),
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? Effect.sync(() => {
                    if (pendingColdHttp?.session === session) pendingColdHttp = undefined;
                  })
                : Effect.void,
            ),
            Effect.ignore,
            Effect.forkScoped,
          );
          awaitingIncrementalDecorationCursor = resumedDecorationCursor !== undefined;
          return {
            ...(resumedAfterSequence === undefined ? {} : { afterSequence: resumedAfterSequence }),
            ...(resumedDecorationCursor === undefined
              ? {}
              : { decorationCursor: resumedDecorationCursor }),
            ...(knownProjectIdentities === undefined ? {} : { knownProjectIdentities }),
            omitIdleSubagents: true as const,
            omitIdleAppOwnedSubagents: true as const,
            requestCompletionMarker: true as const,
          };
        }
        const configResult = yield* Effect.result(session.initialConfig);
        if (Result.isFailure(configResult)) {
          // Never swallow an `initialConfig` failure (including environment mismatch) and
          // proceed to issue a credentialed HTTP shell load against an unproven host.
          return yield* Effect.never;
        }
        const initialConfigValue = configResult.success;
        const supportsCompletionMarker = initialConfigValue.shellResumeCompletionMarker === true;
        const omitIdleSubagents = initialConfigValue.shellThreadFamilies === true;
        const omitIdleAppOwnedSubagents =
          initialConfigValue.shellThreadFamilies === true &&
          initialConfigValue.shellAppOwnedSubagentOmission === true;
        const omission = {
          ...(omitIdleSubagents ? { omitIdleSubagents: true as const } : {}),
          ...(omitIdleAppOwnedSubagents ? { omitIdleAppOwnedSubagents: true as const } : {}),
        };
        if (!prewarmingReplacement) {
          yield* Ref.set(awaitingCompletion, supportsCompletionMarker);
          yield* setSynchronizing;
        }

        // Mobile can also resume its validated disk cache. The server bounds
        // replay and replaces stale/ahead cursors with a snapshot. Require its
        // completion marker so cached rows stay synchronizing until caught up.
        current = yield* SubscriptionRef.get(state);
        const matchesSelection = (snapshot: OrchestrationV2ShellSnapshot) =>
          (snapshot.idleSubagentsOmitted === true) === omitIdleSubagents &&
          (snapshot.idleAppOwnedSubagentsOmitted === true) === omitIdleAppOwnedSubagents;
        const sameSelection = Option.exists(current.snapshot, matchesSelection);
        let canResume =
          sameSelection &&
          ((yield* Ref.get(lastAuthoritativeSession)) === session ||
            (supportsCompletionMarker &&
              ((yield* Ref.get(synchronizedSnapshot)) ||
                (snapshotLoader.resumeCachedSnapshot === true &&
                  Option.isSome(current.snapshot)))));
        if ((!canResume || Option.isNone(current.snapshot)) && !prewarmingReplacement) {
          yield* Ref.set(synchronizedSnapshot, false);
          const preparedOpt = yield* resolveSessionPrepared(session);
          if (Option.isSome(preparedOpt)) {
            const claimed = Option.isNone(current.snapshot)
              ? yield* claimColdHttp(preparedOpt.value.httpBaseUrl)
              : undefined;
            const httpSnapshot =
              claimed === undefined ||
              Option.exists(claimed, (snapshot) => !matchesSelection(snapshot))
                ? yield* loadHttpSnapshot(preparedOpt.value, { omitIdleSubagents, ...omission })
                : claimed;
            if (Option.isSome(httpSnapshot) && matchesSelection(httpSnapshot.value)) {
              yield* cancelActiveFill;
              const previous = yield* SubscriptionRef.get(state);
              const snapshot = reuseUnchangedThreadShells(
                Option.getOrNull(previous.snapshot),
                withoutDeferredPullRequests(httpSnapshot.value),
              );
              const pendingLinkIds = new Set(
                httpSnapshot.value.loadPullRequests === undefined
                  ? []
                  : httpSnapshot.value.threads.map((thread) => thread.id),
              );
              yield* applyItems([{ kind: "snapshot", snapshot }], pendingLinkIds);
              canResume = true;
              current = yield* SubscriptionRef.get(state);
              if (Option.isSome(current.snapshot)) {
                yield* fillDeferredPullRequests(httpSnapshot.value, current.snapshot.value);
              }
            }
          }
        }

        // A finished app monitor may leave no event to replay. Ask the server
        // to refresh any row that still shows a monitor in our saved shell.
        const snapshot = Option.getOrNull(current.snapshot);
        const refreshMonitorThreadIds =
          canResume && snapshot !== null
            ? snapshot.threads.flatMap((thread) =>
                (thread.longRunningWork?.monitorCount ?? 0) > 0 ? [thread.id] : [],
              )
            : [];
        // Fall back to a complete snapshot when the cache cannot resume or the
        // monitor refresh would exceed the bounded patch request.
        if (
          !canResume ||
          snapshot === null ||
          refreshMonitorThreadIds.length > SHELL_RESUME_MONITOR_THREAD_LIMIT
        ) {
          if (!prewarmingReplacement) {
            awaitingIncrementalDecorationCursor = false;
          }
          return {
            ...omission,
            ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
          };
        }
        if (!supportsCompletionMarker && !prewarmingReplacement) {
          // Without a completion marker there is no synchronized signal for a
          // resumed subscription, so report live immediately, like threads.
          yield* SubscriptionRef.update(state, (value) => ({
            ...value,
            status: "live" as const,
            error: Option.none(),
          }));
        }
        if (!prewarmingReplacement) {
          awaitingIncrementalDecorationCursor =
            supportsCompletionMarker && snapshot.decorationCursor !== undefined;
        }
        return {
          afterSequence: snapshot.snapshotSequence,
          ...(snapshot.decorationCursor === undefined
            ? {}
            : { decorationCursor: snapshot.decorationCursor }),
          ...(knownProjectIdentities === undefined ? {} : { knownProjectIdentities }),
          ...(refreshMonitorThreadIds.length > 0 ? { refreshMonitorThreadIds } : {}),
          ...omission,
          ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
        };
      }),
      {
        onExpectedFailure: (cause) => setStreamError(Cause.squash(cause)),
        retryExpectedFailureAfter: "250 millis",
        resubscribe: foregroundResubscriptions,
        includeOpeningSession: true,
        holdUntilPublished: true,
      },
    ).pipe(
      (stream) =>
        Effect.scoped(
          Effect.gen(function* () {
            const applyBatch = Effect.fnUntraced(function* (
              items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
              receivedAtMs?: number,
            ) {
              if (pendingColdHttp !== undefined) {
                const active = yield* Ref.get(activeSubscriptionSession);
                if (active !== null && pendingColdHttp.session === active) {
                  const configResult = yield* Effect.result(active.initialConfig);
                  if (Result.isSuccess(configResult)) {
                    yield* applyPendingColdHttp(active, configResult.success);
                  }
                }
              }
              yield* applyItems(items, undefined, receivedAtMs);
              defectRetries = 0;
            });

            const flushLock = yield* Semaphore.make(1);
            const flushFailure = yield* Deferred.make<never, never>();
            let flushFailed = false;
            let pending: OrchestrationV2ShellStreamItem[] = [];
            let lastDeltaFlushAt: number | undefined;
            let activeTimerToken: number | undefined;
            let nextTimerToken = 0;

            const scheduleTrailingFlush = (delayMs: number) =>
              Effect.gen(function* () {
                const token = ++nextTimerToken;
                activeTimerToken = token;
                yield* Effect.sleep(Duration.millis(delayMs)).pipe(
                  Effect.andThen(
                    flushLock.withPermit(
                      Effect.gen(function* () {
                        if (flushFailed || activeTimerToken !== token) return;
                        activeTimerToken = undefined;
                        if (pending.length === 0) return;
                        const batch = pending;
                        pending = [];
                        yield* applyBatch(batch);
                        lastDeltaFlushAt = yield* Clock.currentTimeMillis;
                      }).pipe(
                        Effect.onExit((exit) => {
                          if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
                            flushFailed = true;
                            return Deferred.failCause(flushFailure, exit.cause);
                          }
                          return Effect.void;
                        }),
                      ),
                    ),
                  ),
                  Effect.forkScoped,
                );
              });

            const consumeStream = Effect.gen(function* () {
              yield* Stream.runForEachArray(stream, (items) =>
                flushLock.withPermit(
                  Effect.gen(function* () {
                    if (flushFailed) return yield* Effect.never;
                    const hasImmediate = items.some(
                      (item) => item.kind === "snapshot" || item.kind === "synchronized",
                    );
                    if (hasImmediate) {
                      activeTimerToken = undefined;
                      const batch = pending.length === 0 ? items : [...pending, ...items];
                      pending = [];
                      // Measure before a cold start waits for the saved list.
                      yield* applyBatch(batch, yield* Clock.currentTimeMillis);
                      lastDeltaFlushAt = undefined;
                      return;
                    }
                    const now = yield* Clock.currentTimeMillis;
                    const elapsed =
                      lastDeltaFlushAt === undefined
                        ? Number.POSITIVE_INFINITY
                        : now - lastDeltaFlushAt;
                    if (pending.length === 0 && elapsed >= SHELL_EVENT_COALESCE_MS) {
                      yield* applyBatch(items);
                      lastDeltaFlushAt = yield* Clock.currentTimeMillis;
                      return;
                    }
                    for (let i = 0; i < items.length; i++) {
                      pending.push(items[i]!);
                    }
                    if (pending.length >= SHELL_EVENT_MAX_BATCH) {
                      activeTimerToken = undefined;
                      const batch = pending;
                      pending = [];
                      yield* applyBatch(batch);
                      lastDeltaFlushAt = yield* Clock.currentTimeMillis;
                      return;
                    }
                    if (activeTimerToken === undefined) {
                      const delayMs = Math.max(1, SHELL_EVENT_COALESCE_MS - Math.max(0, elapsed));
                      yield* scheduleTrailingFlush(delayMs);
                    }
                  }),
                ),
              );
              // Flush any trailing buffered items if the stream ends cleanly.
              yield* flushLock.withPermit(
                Effect.gen(function* () {
                  if (flushFailed) return yield* Effect.never;
                  activeTimerToken = undefined;
                  if (pending.length === 0) return;
                  const batch = pending;
                  pending = [];
                  yield* applyBatch(batch);
                }),
              );
            });

            yield* Effect.raceFirst(consumeStream, Deferred.await(flushFailure));
          }),
        ),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Shell subscription failed; resubscribing.", {
              cause: Cause.pretty(cause),
              environmentId,
            }).pipe(
              Effect.andThen(setStreamError(Cause.squash(cause))),
              Effect.andThen(Effect.sleep(subscriptionRetryDelay("250 millis", defectRetries++))),
              Effect.andThen(Effect.suspend(followShell)),
            ),
      ),
    );
  yield* Effect.raceFirst(
    followShell().pipe(Effect.as(false)),
    Deferred.await(bootReload).pipe(Effect.as(true)),
  ).pipe(
    Effect.flatMap((reload) => (reload ? followShell() : Effect.void)),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.changesWith(isSameLiveSession),
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return setSynchronizing;
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );

  return state;
});

export interface ShellHydrationSession {
  previewAttempted: boolean;
}

export function environmentShellStateChanges(
  publishPreview?: (preview: Option.Option<Persistence.EnvironmentShellPreview>) => void,
  hydration: ShellHydrationSession = { previewAttempted: false },
  retained?: EnvironmentShellState,
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const retainedSnapshot =
        retained === undefined ? undefined : Option.getOrUndefined(retained.snapshot);
      const hydrate = Stream.unwrap(
        makeEnvironmentShellState(retainedSnapshot).pipe(Effect.map(SubscriptionRef.changes)),
      );
      const full =
        retainedSnapshot === undefined || retained === undefined
          ? hydrate
          : Stream.concat(
              Stream.succeed({
                ...retained,
                status: "synchronizing" as const,
                error: Option.none<string>(),
              }),
              hydrate,
            );
      // Refreshes and reconnects retain complete rows. Never re-publish a disk
      // preview after one has been attempted during this registry's lifetime.
      if (retainedSnapshot !== undefined || hydration.previewAttempted) return full;
      hydration.previewAttempted = true;
      if (cache.loadShellPreview === undefined || publishPreview === undefined) return full;
      const startedAt = performance.now();
      const preview = yield* cache
        .loadShellPreview(supervisor.target.environmentId)
        .pipe(Effect.orElseSucceed(() => Option.none<Persistence.EnvironmentShellPreview>()));
      if (Option.isNone(preview)) return full;
      markLoad("shell.preview", {
        ms: Math.round(performance.now() - startedAt),
        threads: preview.value.threads.length,
      });
      // This value is display-only: the full cache must decode before the state
      // machine can choose a resume cursor or persist anything. A host timer lets
      // React Native paint the preview before the large decode starts.
      yield* Effect.sync(() => publishPreview(preview));
      return Stream.concat(
        Stream.fromEffect(cache.yieldAfterShellPreview ?? Effect.sleep("1 millis")).pipe(
          Stream.drain,
        ),
        full,
      );
    }),
  );
}

function shellStateChanges(
  environmentId: EnvironmentId,
  publishPreview: (preview: Option.Option<Persistence.EnvironmentShellPreview>) => void,
  hydration: ShellHydrationSession,
  retained?: EnvironmentShellState,
) {
  return followStreamInEnvironment(
    environmentId,
    environmentShellStateChanges(publishPreview, hydration, retained),
  );
}

export interface EnvironmentShellSummary {
  readonly hasSnapshot: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly hasCachedShell: boolean;
  readonly hasLiveShell: boolean;
  readonly firstError: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  hasSnapshot: false,
  hasSynchronizingShell: false,
  hasCachedShell: false,
  hasLiveShell: false,
  firstError: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.hasSnapshot === right.hasSnapshot &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.hasCachedShell === right.hasCachedShell &&
    left.hasLiveShell === right.hasLiveShell &&
    left.firstError === right.firstError
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    let hasSnapshot = false;
    let hasSynchronizingShell = false;
    let hasCachedShell = false;
    let hasLiveShell = false;
    let firstError: string | null = null;

    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(input.shellStateValueAtom(environmentId));
      hasSynchronizingShell ||= state.status === "synchronizing";
      hasCachedShell ||= state.status === "cached";
      hasLiveShell ||= state.status === "live";
      if (firstError === null) {
        firstError = Option.getOrNull(state.error);
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
    }

    const next: EnvironmentShellSummary = {
      hasSnapshot,
      hasSynchronizingShell,
      hasCachedShell,
      hasLiveShell,
      firstError,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | ShellSnapshotLoader.ShellSnapshotLoader
    | R,
    E
  >,
) {
  // Keep only the once-per-launch marker across idle disposal, not private rows.
  const hydrationAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ShellHydrationSession>({ previewAttempted: false }).pipe(Atom.keepAlive),
  );
  // Presentation-only. Command consumers must use stateAtom/stateValueAtom,
  // which never publish the partial snapshot.
  const previewAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(Option.none<Persistence.EnvironmentShellPreview>()).pipe(
      Atom.withLabel(`environment-shell-preview:${environmentId}`),
    ),
  );
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      (get) => {
        const preview = previewAtom(environmentId);
        get.mount(preview);
        const hydration = hydrationAtom(environmentId);
        get.mount(hydration);
        const retained = Option.getOrUndefined(
          Option.flatMap(
            get.self<AsyncResult.AsyncResult<EnvironmentShellState, unknown>>(),
            AsyncResult.value,
          ),
        );
        return shellStateChanges(
          environmentId,
          (value) => get.set(preview, value),
          get.once(hydration),
          retained,
        );
      },
      {
        initialValue: EMPTY_SHELL_STATE,
      },
    ),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrElse(AsyncResult.value(get(stateAtom(environmentId))), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  return {
    stateAtom,
    stateValueAtom,
    previewAtom,
  };
}

export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * from "./shellPullRequests.ts";
export * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
export * from "./snapshots.ts";
