import { isModelManagerThreadId } from "@t3tools/contracts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId as EnvironmentIdType,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type RunId,
  type ThreadId as ThreadIdType,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  connectionProjectionPhase,
  isSameLiveSession,
  type PreparedConnection,
} from "../connection/model.ts";
import { addressAuthenticatesByTlsDnsName } from "../connection/routes.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { failureMessage } from "../errors/plainFailure.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { subscribeDynamicMapped, subscriptionRetryDelay } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { restoreThreadTextAppends } from "./threadTextAppends.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "./threadRetention.ts";
import { hasPendingUserInputWithoutItem } from "./threadRequests.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import {
  applyHistoryPageMeta,
  clearActiveHistoryLoading,
  EMPTY_THREAD_HISTORY_META,
  isActiveHistoryRequestCursor,
  keepOlderHistory,
  mergeOlderHistoryIntoProjection,
  prependDisjointHistoryPages,
  projectionForCache,
  threadCacheWindow,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
} from "./threadState.ts";
import { loadMarksEnabled, markLoad } from "../loadMarks.ts";

interface GlobalThreadPerfProbe {
  readonly onThreadSynchronized?: (
    environmentId: string,
    threadId: string,
    messageCount: number,
  ) => void;
}

function notifyThreadSynchronized(
  environmentId: string,
  threadId: string,
  messageCount: number,
): void {
  (
    globalThis as { readonly __t3PerfProbe?: GlobalThreadPerfProbe }
  ).__t3PerfProbe?.onThreadSynchronized?.(environmentId, threadId, messageCount);
}

function statusWithoutLiveData(
  data: Option.Option<OrchestrationV2ThreadProjection>,
): EnvironmentThreadStatus {
  return Option.isSome(data) ? "cached" : "empty";
}

function formatThreadError(cause: Cause.Cause<unknown>): string {
  return failureMessage(Cause.squash(cause), "Could not load the chat.");
}

export const HISTORY_TARGET_UNAVAILABLE = "That message is no longer here";

function formatHistoryError(error: unknown): string {
  return failureMessage(error, "Could not load earlier activity.");
}

function historyMetaFromCachedSnapshot(
  snapshot: OrchestrationV2ThreadDetailSnapshot,
): ThreadHistoryMeta {
  const historyCursor = snapshot.historyCursor ?? null;
  const hasMoreHistory = snapshot.hasMoreHistory ?? false;
  return {
    historyCursor,
    hasMoreHistory,
    loading: false,
    error: null,
    // Cache never stores expanded progressive history (load-earlier growth).
    expanded: false,
    latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal ?? null,
  };
}

interface PendingThreadSave {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly history: ThreadHistoryMeta;
  readonly acceptsBoundedSnapshots: boolean;
}

// Reduce only the write that survived the queue. The on-screen projection and its
// cursor still identify what was saved for deduplication and teardown.
function snapshotToPersist({
  snapshotSequence,
  projection,
  history,
  acceptsBoundedSnapshots,
}: PendingThreadSave): OrchestrationV2ThreadDetailSnapshot {
  const window = history.cacheWindow;
  // A complete bounded snapshot still proves paging support. Retain that evidence
  // so a thread that grows while closed can resume with a bounded fallback.
  if (
    acceptsBoundedSnapshots ||
    history.hasMoreHistory ||
    history.historyCursor !== null ||
    window
  ) {
    return {
      snapshotSequence,
      projection: window ? projectionForCache(projection, window) : projection,
      historyCursor: window ? window.historyCursor : history.historyCursor,
      hasMoreHistory: window ? window.historyCursor !== null : history.hasMoreHistory,
      latestLocalTurnOrdinal: history.latestLocalTurnOrdinal,
    };
  }
  return { snapshotSequence, projection };
}

function shouldPersistThread(thread: OrchestrationV2ThreadProjection): boolean {
  return !thread.runs.some(
    (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
  );
}

interface ThreadResumeSnapshot {
  readonly state: EnvironmentThreadState;
  readonly sequence: number;
  readonly persisted: boolean;
  readonly acceptsBoundedSnapshots?: boolean;
  /** Deleted only because the server said "not found", not by a delete event. */
  readonly deletedByMiss?: boolean;
}

/** First backoff before resubscribing a failed thread subscription; doubles per retry. */
const THREAD_SUBSCRIPTION_RETRY_DELAY = "250 millis";
/** Defects this far apart are unrelated, so the backoff starts over. */
const THREAD_DEFECT_BACKOFF_RESET_MS = 60_000;

/**
 * A not-found answer is only what the server knew then: a thread this client
 * just created (its first message still uploading) does not exist there yet.
 * Check again on this schedule before showing the thread as deleted.
 */
const MISS_RECHECK_DELAYS_MS: ReadonlyArray<number> = [500, 1_000, 2_000, 4_000];

function isDeletedByMiss(snapshot: ThreadResumeSnapshot | undefined): boolean {
  return snapshot?.state.status === "deleted" && snapshot.deletedByMiss === true;
}

/** Open loads by thread key, so a creation can ask a not-found load to look again. */
const missRecheckListeners = new Map<string, Set<() => void>>();

/**
 * Asks every open load of this thread that shows it deleted only because the
 * server said "not found" to check again now. Call once this client's own
 * creation of the thread has reached the server: a slow first upload can
 * outlast the recheck schedule.
 */
export function recheckMissingThread(
  environmentId: EnvironmentIdType,
  threadId: ThreadIdType,
): void {
  for (const listener of missRecheckListeners.get(threadKey({ environmentId, threadId })) ?? []) {
    listener();
  }
}

interface ThreadResumeCache {
  snapshot: ThreadResumeSnapshot | undefined;
  owner: object | undefined;
}

function matchesThreadSnapshot(
  current: ThreadResumeSnapshot,
  projection: OrchestrationV2ThreadProjection | null,
  sequence: number,
  history: Pick<ThreadHistoryMeta, "historyCursor" | "hasMoreHistory" | "latestLocalTurnOrdinal">,
): boolean {
  if (current.sequence !== sequence || Option.getOrNull(current.state.data) !== projection)
    return false;
  const currentHistory = current.state.history;
  return (
    currentHistory.historyCursor === history.historyCursor &&
    currentHistory.hasMoreHistory === history.hasMoreHistory &&
    (!(history.hasMoreHistory || history.historyCursor !== null) ||
      currentHistory.latestLocalTurnOrdinal === history.latestLocalTurnOrdinal)
  );
}

// A retained "live" state stays live: the cursor resume that follows only
// replays what the thread missed, and replayed events keep the live status.
// Downgrading would flash a sync label on every return to a recently viewed
// thread.
function cachedThreadState(value: EnvironmentThreadState): EnvironmentThreadState {
  return {
    ...value,
    status:
      value.status === "deleted" || (value.status === "live" && Option.isSome(value.data))
        ? value.status
        : statusWithoutLiveData(value.data),
    error: Option.none(),
    history: { ...value.history, loading: false, error: null },
  };
}

// Publish through the first screen, the live marker and a turn's first visible
// paragraph. Keep replay and later paragraphs batched, always in sequence order.
function threadEventBatch(awaitingCompletion: Ref.Ref<boolean>) {
  let shownRunId: RunId | null = null;
  return Sink.reduceWhile(
    (): OrchestrationV2ThreadStreamItem[] => [],
    (items) => {
      const last = items.at(-1);
      if (last?.kind === "snapshot" || last?.kind === "synchronized") return false;
      if (last?.kind === "event" && last.event.type === "turn-item.updated") {
        const item = last.event.payload;
        if (
          item.type === "assistant_message" &&
          item.streaming &&
          (item.text.length > 0 || item.textOmitted) &&
          item.runId !== null &&
          item.runId !== shownRunId &&
          !Ref.getUnsafe(awaitingCompletion)
        ) {
          shownRunId = item.runId;
          return false;
        }
      }
      return items.length < 64;
    },
    (items, item: OrchestrationV2ThreadStreamItem) => {
      items.push(item);
      return items;
    },
  );
}

let nextThreadLoadId = 0;

export const makeEnvironmentThreadState = Effect.fn("EnvironmentThreadState.make")(function* (
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
  eventBatchMs?: number,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
  const historyController = yield* Effect.serviceOption(
    ThreadHistoryController.ThreadHistoryController,
  );
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const dpopSigner = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const environmentId = supervisor.target.environmentId;
  if (cache.retainThread) yield* cache.retainThread(environmentId, threadId);
  // A delete event is final; a not-found answer is checked again by the next load.
  const resumed = resumeCache?.snapshot;
  const retained = isDeletedByMiss(resumed) ? undefined : resumed;
  const loadId = ++nextThreadLoadId;
  let attempt = 0;
  let firstFrameAttempt = 0;
  const firstTextSeen = new Set<string>();
  const markDetail = () => ({
    environment: environmentId.slice(0, 8),
    thread: threadId.slice(0, 8),
    load: loadId,
    attempt,
  });
  markLoad("thread.start", { ...markDetail(), retained: retained !== undefined });
  const cacheLoadStartedAt = performance.now();
  const owner = {};
  if (resumeCache) resumeCache.owner = owner;
  const cached =
    retained === undefined
      ? yield* cache.loadThread(environmentId, threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached thread.").pipe(
              Effect.annotateLogs({
                environmentId,
                threadId,
                error: error.message,
              }),
              Effect.as(Option.none<OrchestrationV2ThreadDetailSnapshot>()),
            ),
          ),
          // Earlier versions kept a deleted chat when its server sent it whole.
          Effect.map(Option.filter(({ projection }) => projection.thread.deletedAt === null)),
        )
      : Option.none<OrchestrationV2ThreadDetailSnapshot>();
  if (retained === undefined) {
    markLoad("thread.cached", {
      ...markDetail(),
      ms: Math.round(performance.now() - cacheLoadStartedAt),
      found: Option.isSome(cached),
    });
  }
  const cachedThread = Option.map(cached, (snapshot) => snapshot.projection);
  const initialState: EnvironmentThreadState = retained
    ? cachedThreadState(retained.state)
    : {
        appliedSequence: Option.isSome(cached) ? cached.value.snapshotSequence : 0,
        data: cachedThread,
        status: statusWithoutLiveData(cachedThread),
        error: Option.none(),
        history: Option.match(cached, {
          onNone: () => EMPTY_THREAD_HISTORY_META,
          onSome: historyMetaFromCachedSnapshot,
        }),
      };
  const state = yield* SubscriptionRef.make(initialState);
  // Paging support belongs to the client, even when the initial HTTP request
  // fails. A bounded socket reset retains a cursor so history can be retried.
  const canLoadHistory = Option.isSome(httpClient) && Option.isSome(historyController);
  const acceptsBoundedSocketSnapshots = yield* Ref.make(canLoadHistory);
  // Seed the resume cursor from the cached snapshot so a warm cache can catch up
  // via `afterSequence` instead of re-downloading the full thread body.
  const initialSequence =
    retained?.sequence ??
    Option.match(cached, { onNone: () => 0, onSome: (snapshot) => snapshot.snapshotSequence });
  const lastSequence = yield* SubscriptionRef.make(initialSequence);
  let committed: ThreadResumeSnapshot = {
    state: initialState,
    sequence: initialSequence,
    persisted: retained?.persisted ?? Option.isSome(cached),
    acceptsBoundedSnapshots: canLoadHistory,
  };
  if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
  const awaitingCompletion = yield* Ref.make(false);
  const applyLock = yield* Semaphore.make(1);
  // Set when the deletion came from a not-found answer rather than a delete event.
  let deletedByMiss = false;
  // Save only completed data/cursor updates. A canceled scope must not cache
  // a cursor whose event has not reached the data yet.
  const remember = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(state);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    committed = {
      state: current,
      sequence,
      acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
      persisted:
        committed.persisted &&
        matchesThreadSnapshot(committed, Option.getOrNull(current.data), sequence, current.history),
      ...(deletedByMiss && current.status === "deleted" ? { deletedByMiss: true } : {}),
    };
    if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
  });
  const persistence = yield* Queue.sliding<PendingThreadSave>(1);

  const persist = Effect.fn("EnvironmentThreadState.persist")(function* (
    snapshot: PendingThreadSave,
  ) {
    if (snapshot.history.expanded && !snapshot.history.cacheWindow) return;
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    if (supervisor.isRemoved?.() === true) return;
    // A deletion can arrive while an older snapshot waits in the persistence queue.
    if (committed.state.status === "deleted") return;
    if (
      committed.persisted &&
      matchesThreadSnapshot(
        committed,
        snapshot.projection,
        snapshot.snapshotSequence,
        snapshot.history,
      )
    )
      return;
    yield* cache.saveThread(environmentId, snapshotToPersist(snapshot)).pipe(
      // A deletion that landed while this save ran wins: take the copy back out.
      Effect.andThen(
        Effect.suspend(() =>
          committed.state.status === "deleted"
            ? cache.removeThread(environmentId, threadId, deletedByMiss ? "miss" : "event")
            : Effect.void,
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          if (
            !matchesThreadSnapshot(
              committed,
              snapshot.projection,
              snapshot.snapshotSequence,
              snapshot.history,
            )
          )
            return;
          committed = { ...committed, persisted: true };
          if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not persist the thread cache.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            error: error.message,
          }),
        ),
      ),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      const { state: current, sequence: snapshotSequence } = committed;
      return Option.match(current.data, {
        onNone: () => Effect.void,
        onSome: (projection) =>
          persist({
            snapshotSequence,
            projection,
            history: current.history,
            acceptsBoundedSnapshots: committed.acceptsBoundedSnapshots === true,
          }),
      });
    }),
  );

  yield* runCachePersistence(persistence, persist).pipe(Effect.forkScoped);

  const setConnecting = SubscriptionRef.update(state, (current) =>
    current.status === "deleted" || Option.isSome(current.error)
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setReady = SubscriptionRef.update(state, (previous) => {
    // An older page that failed while the connection was away can be asked for again.
    const current =
      previous.history.error === null
        ? previous
        : { ...previous, history: { ...previous.history, error: null } };
    return current.status === "live" || current.status === "deleted" || Option.isSome(current.error)
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        };
  });
  const setDisconnected = Effect.gen(function* () {
    yield* Ref.set(awaitingCompletion, false);
    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      status: current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
    }));
  });
  const setStreamError = (message: string) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status:
            current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
          error: Option.some(message),
        })),
      ),
    );

  const setThread = Effect.fn("EnvironmentThreadState.setThread")(function* (
    thread: OrchestrationV2ThreadProjection,
    options?: {
      /** Socket/full snapshots: drop progressive meta with the new timeline. */
      readonly resetHistory?: boolean;
      /**
       * Explicit progressive meta installed atomically with the projection
       * (bounded HTTP). Wins over resetHistory when both are supplied.
       */
      readonly history?: ThreadHistoryMeta;
    },
  ) {
    const waiting = yield* Ref.get(awaitingCompletion);
    const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
    // Atomic with concurrent history meta updates: never get-then-set the whole
    // state when only the projection changes. Bounded installs pass history so
    // projection + cursor persist together in one enqueue.
    const next = yield* SubscriptionRef.updateAndGet(state, (previous) => {
      // Even an overlapping snapshot starts a new timeline. Its older rows and
      // cursor may survive, but a request on the old connection cannot.
      missedByPage = undefined;
      const history =
        options?.history !== undefined
          ? options.history
          : options?.resetHistory === true
            ? EMPTY_THREAD_HISTORY_META
            : previous.history;
      return {
        ...previous,
        appliedSequence: snapshotSequence,
        data: Option.some(thread),
        // Buffered values from a failed attempt can arrive after its error.
        status: Option.isSome(previous.error)
          ? ("cached" as const)
          : waiting
            ? ("synchronizing" as const)
            : ("live" as const),
        error: previous.error,
        history,
      };
    });
    // Active projections can update many times per second and retain large tool
    // payloads. Persist once the run settles so cache encoding stays off the
    // streaming path. Progressive meta rides along when the window is incomplete.
    if (shouldPersistThread(thread)) {
      yield* Queue.offer(persistence, {
        snapshotSequence,
        projection: thread,
        history: next.history,
        acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
      });
    }
  });

  // A server sends the delete event only for two days. Later it answers with the
  // whole chat, whose `deletedAt` says the same.
  const setDeleted = Effect.fn("EnvironmentThreadState.setDeleted")(function* (
    cause: "event" | "miss",
  ) {
    missedByPage = undefined;
    // A delete event outranks an earlier miss; a miss never undoes a delete event.
    deletedByMiss =
      cause === "miss" &&
      ((yield* SubscriptionRef.get(state)).status !== "deleted" || deletedByMiss);
    yield* Ref.set(awaitingCompletion, false);
    yield* SubscriptionRef.set(state, {
      data: Option.none(),
      status: "deleted",
      error: Option.none(),
      history: EMPTY_THREAD_HISTORY_META,
    });
    yield* remember;
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    yield* cache.removeThread(environmentId, threadId, deletedByMiss ? "miss" : "event").pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the cached thread.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            error: error.message,
          }),
        ),
      ),
    );
  });

  type EventItem = Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }>;
  type SequencedItem = Extract<
    OrchestrationV2ThreadStreamItem,
    { kind: "event" | "unknown-event" }
  >;
  // Updates left out because their rows are above the loaded part, kept while a page of those
  // rows is on its way: it can have been read before them.
  // Each load has its own updates even when a reconnect keeps the same cursor.
  let missedByPage: { items: Map<string, EventItem>; moved: Map<string, number> } | undefined;
  const mergePage = (
    current: OrchestrationV2ThreadProjection,
    history: ThreadHistoryMeta,
    page: OrchestrationV2ThreadHistoryPage,
  ) => {
    // A takeover removes the card entirely. A page read before the move can
    // still contain it, even though there is no longer a local item to match.
    const moved = missedByPage?.moved;
    const rows = moved?.size
      ? page.items.filter(
          ({ item, visibility }) =>
            visibility !== "local" ||
            item.type !== "subagent" ||
            (moved.get(item.subagentId) ?? 0) <= page.snapshotSequence,
        )
      : page.items;
    const merged = mergeOlderHistoryIntoProjection(
      current,
      rows,
      page.checkpoints,
      history.windows?.[0] ?? page.jump,
    );
    if (missedByPage === undefined || missedByPage.items.size === 0) return merged;
    // A row that was here before the page has had its updates.
    const known = new Set<string>(current.turnItems.map((item) => item.id));
    let next = merged;
    for (const [itemId, { sequence, event }] of missedByPage.items) {
      if (sequence <= page.snapshotSequence || known.has(itemId)) continue;
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "subagent" &&
        (missedByPage.moved.get(event.payload.subagentId) ?? 0) > sequence
      )
        continue;
      next =
        applyOrchestrationV2ProjectionEvent(next, event, {
          partialTimeline: true,
          latestLocalTurnOrdinal: history.latestLocalTurnOrdinal,
        }) ?? next;
    }
    return next === merged ? merged : { ...next, updatedAt: merged.updatedAt };
  };

  const applyEventsLocked = Effect.fn("EnvironmentThreadState.applyEventsLocked")(function* (
    items: ReadonlyArray<SequencedItem>,
  ) {
    const appliedSequence = yield* SubscriptionRef.get(lastSequence);
    let sequence = appliedSequence;
    const fresh: EventItem[] = [];
    for (const item of items) {
      if (item.sequence <= sequence) continue;
      // An event type from a newer server still moves the resume cursor past it.
      sequence = item.sequence;
      if (item.kind === "event") {
        fresh.push(item);
        continue;
      }
      yield* Effect.logDebug("Skipped a thread event type this client does not know.").pipe(
        Effect.annotateLogs({
          environmentId,
          threadId,
          // Bounded: the type comes from a newer server and is not validated here.
          eventType: item.eventType.slice(0, 64),
          sequence: item.sequence,
        }),
      );
    }
    if (sequence === appliedSequence) return;
    yield* SubscriptionRef.set(lastSequence, sequence);

    const waiting = yield* Ref.get(awaitingCompletion);
    // Apply against the latest projection/history in one update so a concurrent
    // loadEarlier merge (or history-meta patch) cannot be clobbered by a stale
    // get-then-set rebuild.
    type EventApplyResult =
      | { readonly _tag: "noop" }
      | { readonly _tag: "delete" }
      | {
          readonly _tag: "applied";
          readonly projection: OrchestrationV2ThreadProjection;
          readonly history: ThreadHistoryMeta;
        };

    const applyEvent = (
      current: EnvironmentThreadState,
      item: EventItem,
    ): readonly [EventApplyResult, EnvironmentThreadState] => {
      if (current.status === "deleted") {
        return [{ _tag: "noop" }, current];
      }
      if (Option.isNone(current.data)) {
        return [
          item.event.type === "thread.deleted" ? { _tag: "delete" } : { _tag: "noop" },
          current,
        ];
      }
      if (item.event.type === "thread.deleted") {
        return [{ _tag: "delete" }, current];
      }

      // Incomplete progressive windows only (hasMore or open cursor). Do not
      // use expanded: it remains true after the last page as a cache marker.
      // Full/web and fully-loaded timelines keep default append-on-miss.
      const partial =
        current.history.hasMoreHistory || current.history.historyCursor !== null
          ? {
              partialTimeline: true as const,
              latestLocalTurnOrdinal: current.history.latestLocalTurnOrdinal,
            }
          : undefined;
      const next = applyOrchestrationV2ProjectionEvent(current.data.value, item.event, partial);
      if (
        missedByPage &&
        item.event.type === "turn-item.updated" &&
        item.event.payload.type === "system_notice" &&
        item.event.payload.movedSubagents
      ) {
        for (const id of item.event.payload.movedSubagents.taskIds)
          missedByPage.moved.set(id, item.sequence);
      }
      // True no-op when the reducer deliberately returns the current projection
      // reference (e.g. dropped old partial-timeline turn-item). Do not clear
      // stream error/status or enqueue persistence.
      if (next === null || next === current.data.value) {
        if (item.event.type === "turn-item.updated") {
          missedByPage?.items.set(item.event.payload.id, item);
        }
        return [{ _tag: "noop" }, current];
      }
      if (loadMarksEnabled() && item.event.type === "message.updated") {
        const message = item.event.payload;
        // A first inbound row is the server echo, distinct from queuing a send
        // locally or receiving the agent's first text. Edits keep the same count.
        if (
          message.role === "user" &&
          message.creationSource === "mobile" &&
          next.messages.length > current.data.value.messages.length
        ) {
          markLoad("send.echo", {
            ...markDetail(),
            message: message.id.slice(-24),
            replay: waiting,
          });
        }
        if (
          message.role === "assistant" &&
          message.text.length > 0 &&
          !firstTextSeen.has(message.id)
        ) {
          firstTextSeen.add(message.id);
          if (firstTextSeen.size > 128) firstTextSeen.delete(firstTextSeen.values().next().value!);
          if (
            !current.data.value.messages.some(
              (previous) => previous.id === message.id && previous.text.length > 0,
            )
          ) {
            const run = next.runs.find((run) => run.id === message.runId);
            markLoad("send.first.text", {
              ...markDetail(),
              message: message.id.slice(-24),
              ...(run === undefined ? {} : { userMessage: run.userMessageId.slice(-24) }),
              replay: waiting,
            });
          }
        }
      }

      let history = current.history;
      // A page can finish the timeline while the saved window stays partial.
      const window = history.cacheWindow;
      if (
        window &&
        item.event.type === "turn-item.updated" &&
        (next.turnItems.length > current.data.value.turnItems.length ||
          (item.event.payload.type === "system_notice" && item.event.payload.movedSubagents))
      ) {
        history = {
          ...history,
          cacheWindow: { ...window, items: new Set(window.items).add(item.event.payload.id) },
        };
      }
      if (
        window &&
        item.event.type === "checkpoint.captured" &&
        next.checkpoints.length > current.data.value.checkpoints.length
      ) {
        history = {
          ...history,
          cacheWindow: {
            ...window,
            checkpoints: new Set(window.checkpoints).add(item.event.payload.id),
          },
        };
      }
      if ((partial !== undefined || window) && item.event.type === "turn-item.updated") {
        const ordinal = item.event.payload.ordinal;
        const watermark = history.latestLocalTurnOrdinal;
        if (watermark === null || ordinal > watermark) {
          history = { ...history, latestLocalTurnOrdinal: ordinal };
        }
      }

      const updated: EnvironmentThreadState = {
        ...current,
        data: Option.some(next),
        // A warm return starts live with its messages on screen. Replaying what
        // it missed keeps that status; only a state already marked as
        // synchronizing waits for the completion marker.
        status: waiting && current.status !== "live" ? "synchronizing" : "live",
        error: Option.none(),
        history,
      };
      return [{ _tag: "applied", projection: next, history: updated.history }, updated];
    };

    const result = yield* SubscriptionRef.modify(
      state,
      (current): readonly [EventApplyResult, EnvironmentThreadState] => {
        let result: EventApplyResult = { _tag: "noop" };
        for (const item of fresh) {
          const [applied, next] = applyEvent(current, item);
          current = next;
          if (applied._tag !== "noop") result = applied;
          if (applied._tag === "delete") break;
        }
        return [
          result,
          Option.isSome(current.data) ? { ...current, appliedSequence: sequence } : current,
        ];
      },
    );

    if (result._tag === "delete") {
      yield* setDeleted("event");
      return;
    }
    if (result._tag === "applied" && shouldPersistThread(result.projection)) {
      const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
      yield* Queue.offer(persistence, {
        snapshotSequence,
        projection: result.projection,
        history: result.history,
        acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
      });
    }
  });

  const applyItemLocked = Effect.fn("EnvironmentThreadState.applyItemLocked")(function* (
    item: OrchestrationV2ThreadStreamItem,
  ) {
    if (item.kind === "synchronized") {
      markLoad("thread.live", markDetail());
      yield* Ref.set(awaitingCompletion, false);
      const updated = yield* SubscriptionRef.updateAndGet(state, (current) =>
        Option.isSome(current.data) && current.status !== "deleted" && Option.isNone(current.error)
          ? { ...current, status: "live" as const, error: Option.none() }
          : current,
      );
      if (updated.status === "live" && Option.isSome(updated.data)) {
        notifyThreadSynchronized(environmentId, threadId, updated.data.value.messages.length);
      }
      return;
    }

    if (item.kind === "snapshot") {
      if (item.projection.thread.deletedAt !== null) {
        yield* setDeleted("event");
        return;
      }
      yield* SubscriptionRef.set(lastSequence, item.snapshotSequence);
      const hasProgressiveHistory =
        item.historyCursor !== undefined ||
        item.hasMoreHistory !== undefined ||
        item.latestLocalTurnOrdinal !== undefined;
      // Bounded socket fallbacks carry their cursor. Legacy-compatible full
      // snapshots omit these fields and still replace progressive state.
      const projection = boundedSnapshotProjection(item);
      const current = yield* SubscriptionRef.get(state);
      const kept =
        hasProgressiveHistory && item.hasMoreHistory !== false && Option.isSome(current.data)
          ? keepOlderHistory(projection, item.latestLocalTurnOrdinal ?? null, {
              projection: current.data.value,
              history: current.history,
            })
          : null;
      yield* setThread(
        kept?.projection ?? projection,
        kept
          ? {
              history: {
                ...kept.history,
                loading: false,
                ...(kept.history.expanded && {
                  cacheWindow: threadCacheWindow(projection, item.historyCursor ?? null),
                }),
              },
            }
          : hasProgressiveHistory
            ? {
                history: {
                  historyCursor: item.historyCursor ?? null,
                  hasMoreHistory: item.hasMoreHistory ?? false,
                  loading: false,
                  error: null,
                  expanded: false,
                  latestLocalTurnOrdinal: item.latestLocalTurnOrdinal ?? null,
                },
              }
            : { resetHistory: true },
      );
      return;
    }

    yield* applyEventsLocked([item]);
  });

  const applyItems = Effect.fn("EnvironmentThreadState.applyItems")(function* (
    items: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
  ) {
    const startedAt = performance.now();
    if (items.length > 0 && firstFrameAttempt !== attempt) {
      firstFrameAttempt = attempt;
      markLoad("thread.first", { ...markDetail(), items: items.length, kind: items[0]!.kind });
    }
    yield* applyLock.withPermits(1)(
      Effect.gen(function* () {
        let events: SequencedItem[] = [];
        for (const item of items) {
          if (
            item.kind === "unknown-event" ||
            (item.kind === "event" && item.event.type !== "thread.deleted")
          ) {
            events.push(item);
            continue;
          }
          yield* applyEventsLocked(events);
          events = [];
          yield* applyItemLocked(item);
        }
        yield* applyEventsLocked(events);
        yield* remember;
      }),
    );
    if (items.length > 1 || items[0]?.kind === "snapshot") {
      markLoad("thread.applied", {
        ...markDetail(),
        items: items.length,
        snapshot: items.some((item) => item.kind === "snapshot"),
        ms: Math.round(performance.now() - startedAt),
      });
    }
  });

  const loadEarlier = Effect.fn("EnvironmentThreadState.loadEarlier")(function* (
    throughEntryId?: string,
    position?: ThreadHistoryController.ThreadHistoryPosition,
  ) {
    const current = yield* SubscriptionRef.get(state);
    if (
      current.status === "deleted" ||
      Option.isNone(current.data) ||
      !current.history.hasMoreHistory ||
      current.history.historyCursor === null
    ) {
      return { _tag: "noop" } satisfies ThreadHistoryController.ThreadHistoryLoadEarlierResult;
    }
    if (current.history.loading) {
      return { _tag: "busy" } satisfies ThreadHistoryController.ThreadHistoryLoadEarlierResult;
    }
    let pageCursor = typeof position === "object" ? position.cursor : current.history.historyCursor;
    if (
      pageCursor !== current.history.historyCursor &&
      !current.history.windows?.some((window) => window.cursor === pageCursor)
    )
      return { _tag: "noop" } as const;

    // Capture the cursor that initiated this request. Completions/failures must
    // no-op if a socket or new bounded snapshot replaced progressive meta mid-flight,
    // even when a reconnect snapshot carries the same cursor.
    let requestCursor = current.history.historyCursor;
    const updates = { items: new Map<string, EventItem>(), moved: new Map<string, number>() };
    const started = yield* SubscriptionRef.modify(state, (latest) => {
      if (
        latest.status === "deleted" ||
        Option.isNone(latest.data) ||
        latest.history.loading ||
        !isActiveHistoryRequestCursor(requestCursor, latest.history)
      ) {
        return [false, latest] as const;
      }
      missedByPage = updates;
      return [
        true,
        { ...latest, history: { ...latest.history, loading: true, error: null } },
      ] as const;
    });
    if (!started) {
      return { _tag: "noop" } satisfies ThreadHistoryController.ThreadHistoryLoadEarlierResult;
    }
    const isActiveLoad = (history: ThreadHistoryMeta) =>
      missedByPage === updates && isActiveHistoryRequestCursor(requestCursor, history);

    // A distant result can be hundreds of pages away. Keep each read bounded,
    // but publish a few consecutive pages together so the list needn't rebuild
    // every row between the reader and the result after each request.
    const pages: OrchestrationV2ThreadHistoryPage[] = [];
    const publish = (
      preview?: OrchestrationV2ThreadHistoryPage,
      failure?: { message: string; unavailableEntryId?: string },
    ) =>
      applyLock.withPermits(1)(
        SubscriptionRef.modify(
          state,
          (
            latest,
          ): readonly [
            ThreadHistoryController.ThreadHistoryLoadEarlierResult,
            EnvironmentThreadState,
          ] => {
            if (!isActiveLoad(latest.history)) return [{ _tag: "noop" }, latest];
            if (Option.isNone(latest.data) || latest.status === "deleted") {
              missedByPage = undefined;
              return [{ _tag: "noop" }, { ...latest, history: EMPTY_THREAD_HISTORY_META }];
            }
            let data = latest.data.value;
            let history = latest.history;
            const combined =
              pages.length > 1 &&
              !updates.items.size &&
              !updates.moved.size &&
              !history.windows &&
              !pages.some((page) => page.jump)
                ? prependDisjointHistoryPages(data, pages)
                : null;
            if (combined) {
              data = combined;
              history = applyHistoryPageMeta(history, pages[pages.length - 1]!);
            } else {
              let cursor = pageCursor;
              for (const page of pages) {
                data = mergePage(data, history, page);
                history = applyHistoryPageMeta(history, page, cursor);
                cursor = page.nextCursor ?? cursor;
              }
            }
            if (preview) {
              data = mergePage(data, history, preview);
              history = { ...history, expanded: true, loading: true };
              // Only complete pages advanced the cursor. On failure or interruption
              // retry the part whose conversation we have just shown.
              requestCursor = history.historyCursor ?? requestCursor;
              pageCursor = requestCursor;
            } else {
              missedByPage = undefined;
            }
            if (history.expanded) {
              history = {
                ...history,
                cacheWindow:
                  latest.history.cacheWindow ??
                  threadCacheWindow(latest.data.value, latest.history.historyCursor),
              };
            }
            if (failure) {
              history =
                failure.unavailableEntryId === undefined
                  ? { ...history, loading: false, error: failure.message }
                  : {
                      ...history,
                      loading: false,
                      error: null,
                      unavailableEntryId: failure.unavailableEntryId,
                    };
            }
            return [
              failure ? { _tag: "error", message: failure.message } : { _tag: "loaded" },
              { ...latest, data: Option.some(data), history },
            ];
          },
        ),
      );

    const isFork = current.data.value.thread.forkedFrom?.type === "run";
    const runLoad = Effect.gen(function* () {
      if (Option.isNone(httpClient))
        return yield* publish(undefined, { message: "Computer is not connected." });

      const startedAt = yield* Clock.currentTimeMillis;
      let cursor = pageCursor;
      let preview = throughEntryId !== undefined;
      let previewShown = false;
      while (true) {
        if (!isActiveLoad((yield* SubscriptionRef.get(state)).history))
          return { _tag: "noop" } as const;
        const preparedOption = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(preparedOption)) {
          const result = yield* publish(undefined, { message: "Computer is not connected." });
          if ((pages.length > 0 || previewShown) && result._tag === "error") yield* remember;
          return result;
        }
        const pageResult = yield* fetchEnvironmentThreadHistoryPage({
          prepared: preparedOption.value,
          threadId,
          cursor,
          throughEntryId,
          around: !previewShown && position === "around" && (isFork ? "fork" : true),
          view: preview ? "conversation" : undefined,
          signer: dpopSigner,
          remoteAuthorization,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient.value), Effect.result);
        if (Result.isFailure(pageResult)) {
          const missing =
            throughEntryId !== undefined &&
            pageResult.failure._tag === "EnvironmentResourceNotFoundError" &&
            pageResult.failure.reason === "history_target_not_found";
          const result = yield* publish(
            undefined,
            missing
              ? { message: HISTORY_TARGET_UNAVAILABLE, unavailableEntryId: throughEntryId }
              : { message: formatHistoryError(pageResult.failure) },
          );
          if ((pages.length > 0 || previewShown) && result._tag === "error") yield* remember;
          return result;
        }
        const page = pageResult.success;
        const reached =
          throughEntryId === undefined ||
          page.items.some(
            (row) =>
              row.sourceItemId === throughEntryId ||
              row.item.id === throughEntryId ||
              ("messageId" in row.item && row.item.messageId === throughEntryId),
          );
        // Older servers always send a preview first. New ones can include
        // activity immediately on pages that cannot contain the requested row.
        if (preview && !page.includesActivity) {
          preview = false;
          if (reached) {
            const result = yield* publish(page);
            if (result._tag !== "loaded") return result;
            yield* remember;
            pages.length = 0;
            previewShown = true;
          }
          continue;
        }
        pages.push(page);
        if (
          reached ||
          page.jump ||
          previewShown ||
          !page.hasMoreHistory ||
          !page.nextCursor ||
          page.nextCursor === cursor ||
          pages.length >= 8 ||
          (yield* Clock.currentTimeMillis) - startedAt >= 400
        )
          break;
        cursor = page.nextCursor;
        preview = true;
      }
      const result = yield* publish();
      if (result._tag === "loaded") yield* remember;
      return result;
    });

    // On Effect interruption only: clear loading when this load is still active.
    // Never mutate stream status/error from the interrupt path.
    return yield* runLoad.pipe(
      Effect.onInterrupt(() =>
        SubscriptionRef.update(state, (latest) => {
          if (missedByPage !== updates) return latest;
          missedByPage = undefined;
          return {
            ...latest,
            history: clearActiveHistoryLoading(requestCursor, latest.history),
          };
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          // A page asked for before the chat was reset can end while a newer one still loads.
          if (missedByPage === updates) missedByPage = undefined;
        }),
      ),
    );
  });

  if (Option.isSome(historyController)) {
    const scope = yield* Scope.Scope;
    const registration = yield* historyController.value.register(environmentId, threadId, {
      loadEarlier: (throughEntryId, position) =>
        loadEarlier(throughEntryId, position).pipe(
          Effect.forkIn(scope),
          Effect.flatMap(Fiber.join),
        ),
    });
    yield* Effect.addFinalizer(() => historyController.value.unregister(registration));
  }

  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.changesWith(isSameLiveSession),
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return setConnecting;
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );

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
  // Requests to look again at a thread the server said it did not have.
  const missRecheckRequests = yield* Queue.sliding<void>(1);
  const listenerKey = threadKey({ environmentId, threadId });
  const requestMissRecheck = () => Queue.offerUnsafe(missRecheckRequests, undefined);
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const listeners = missRecheckListeners.get(listenerKey) ?? new Set<() => void>();
      listeners.add(requestMissRecheck);
      missRecheckListeners.set(listenerKey, listeners);
    }),
    () =>
      Effect.sync(() => {
        const listeners = missRecheckListeners.get(listenerKey);
        listeners?.delete(requestMissRecheck);
        if (listeners?.size === 0) missRecheckListeners.delete(listenerKey);
      }),
  );

  // Only the first subscription after a warm live resume keeps the retained
  // status. A replacement session or foreground resubscribe on the same scope
  // may have missed events, so those show sync progress until confirmed.
  const resumingLive = yield* Ref.make(initialState.status === "live");
  const markSynchronizing = Effect.gen(function* () {
    if (yield* Ref.get(resumingLive)) return;
    // Connection notifications do not establish that a terminated load restarted.
    // Clear its diagnostic only when this subscription actually tries again.
    yield* SubscriptionRef.update(state, (current) =>
      current.status === "deleted"
        ? // A chat the server did not have is asked for again: its last failure is no longer true.
          Option.isNone(current.error)
          ? current
          : { ...current, error: Option.none() }
        : { ...current, status: "synchronizing" as const, error: Option.none() },
    );
  });

  // A replacement connection is asked while the old one is still in use, so the
  // old one's failure can come after that. It is no longer true once this one answers.
  const dropOldFailure = SubscriptionRef.get(state).pipe(
    Effect.flatMap(({ error }) =>
      Option.isNone(error)
        ? Effect.void
        : SubscriptionRef.update(state, (current) => ({
            ...current,
            status: current.status === "deleted" ? current.status : ("synchronizing" as const),
            error: Option.none(),
          })),
    ),
  );

  yield* markSynchronizing;
  markLoad("thread.session.wait", markDetail());
  // A defect ends the whole subscription, whether it came over the socket or
  // while applying an update. Back off and subscribe again for a fresh
  // snapshot, or the chat stays blank until the app is reopened.
  let defectRetries = 0;
  let lastDefectAt = 0;
  const followThread = (): Effect.Effect<
    void,
    never,
    EnvironmentSupervisor.EnvironmentSupervisor
  > =>
    subscribeDynamicMapped(
      ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      Effect.fn("EnvironmentThreadState.makeSubscribeInput")(function* (session) {
        attempt += 1;
        const attemptDetail = markDetail();
        markLoad("thread.session.available", attemptDetail);
        let current = yield* SubscriptionRef.get(state);
        // A delete event already cleared this thread: park without opening the
        // socket. A not-found answer is asked again once per new session.
        const recheckingMiss = current.status === "deleted" && deletedByMiss;
        if (current.status === "deleted" && !recheckingMiss) {
          return yield* Effect.never;
        }

        // A saved copy missing a pending question's item would keep that card
        // hidden forever: resuming only replays newer events. Load it fresh.
        let refreshSavedCopy =
          Option.isSome(current.data) && hasPendingUserInputWithoutItem(current.data.value);
        if (refreshSavedCopy) markLoad("thread.cached.pending-card-missing", attemptDetail);

        const liveSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
        const isOpeningSession = liveSession !== session;
        const prewarmingReplacement = isOpeningSession && liveSession !== null;
        // When we already hold cached/retained data and the socket is still synchronizing
        // initialConfig, pipeline subscribeThread on the first WS RTT instead of waiting
        // behind initialConfig. `holdUntilPublished` keeps frames gated until validated.
        if (isOpeningSession && Option.isSome(current.data) && !refreshSavedCopy) {
          if (!prewarmingReplacement) {
            yield* markSynchronizing;
            yield* Ref.set(resumingLive, false);
            yield* Ref.set(awaitingCompletion, true);
          }
          const sequence = yield* SubscriptionRef.get(lastSequence);
          const acceptBoundedSnapshot = yield* Ref.get(acceptsBoundedSocketSnapshots);
          markLoad("thread.subscribe", {
            ...attemptDetail,
            resume: true,
            sequence,
            completionMarker: true,
          });
          return {
            threadId,
            afterSequence: sequence,
            requestCompletionMarker: true as const,
            ...(acceptBoundedSnapshot
              ? {
                  acceptBoundedSnapshot: true as const,
                  acceptCompactTurnItems: true as const,
                  ...(isModelManagerThreadId(threadId)
                    ? { snapshotUserTurnLimit: 1 }
                    : snapshotLoader.snapshotUserTurnLimit === undefined
                      ? {}
                      : { snapshotUserTurnLimit: snapshotLoader.snapshotUserTurnLimit }),
                  acceptCompactIds: true as const,
                }
              : {}),
            acceptDedupedBodies: true as const,
            acceptTextAppends: true as const,
            acceptTurnItemTextAppends: true as const,
          };
        }

        // A speculative replacement prewarming while a live session is active must never
        // flip the live thread to synchronizing, mutate live state, or run HTTP loads.
        // Wait for its initialConfig and subscribe for a fresh WS snapshot buffered
        // behind `holdUntilPublished` until the replacement is promoted (or discarded).
        if (prewarmingReplacement) {
          const configResult = yield* Effect.result(session.initialConfig);
          if (Result.isFailure(configResult)) {
            return yield* Effect.never;
          }
          const supportsCompletionMarker =
            configResult.success.threadResumeCompletionMarker === true;
          // The live session may have loaded the chat in the meantime: then resume from there.
          current = yield* SubscriptionRef.get(state);
          const canResume =
            Option.isSome(current.data) && !hasPendingUserInputWithoutItem(current.data.value);
          const sequence = yield* SubscriptionRef.get(lastSequence);
          const acceptBoundedSnapshot = yield* Ref.get(acceptsBoundedSocketSnapshots);
          markLoad("thread.subscribe", {
            ...attemptDetail,
            resume: canResume,
            sequence,
            completionMarker: supportsCompletionMarker,
          });
          return {
            threadId,
            ...(canResume ? { afterSequence: sequence } : {}),
            ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
            ...(acceptBoundedSnapshot
              ? {
                  acceptBoundedSnapshot: true as const,
                  acceptCompactTurnItems: true as const,
                  ...(isModelManagerThreadId(threadId)
                    ? { snapshotUserTurnLimit: 1 }
                    : snapshotLoader.snapshotUserTurnLimit === undefined
                      ? {}
                      : { snapshotUserTurnLimit: snapshotLoader.snapshotUserTurnLimit }),
                  acceptCompactIds: true as const,
                }
              : {}),
            acceptDedupedBodies: true as const,
            acceptTextAppends: true as const,
            acceptTurnItemTextAppends: true as const,
          };
        }

        const canPrefetchHttpFor = (prepared: PreparedConnection) =>
          prepared.e2e === true ||
          prepared.descriptor !== undefined ||
          addressAuthenticatesByTlsDnsName(prepared.httpBaseUrl);
        const resolveSessionPrepared = (
          targetSession: RpcSession,
        ): Effect.Effect<Option.Option<PreparedConnection>> =>
          targetSession.prepared !== undefined
            ? Effect.succeed(Option.some(targetSession.prepared))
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
                  targetSession.httpBaseUrl === undefined ||
                  prepared.httpBaseUrl === targetSession.httpBaseUrl
                    ? Option.some(prepared)
                    : Option.none(),
                ),
              );
        // Defense in depth alongside `subscribeDynamicMapped` scope cancellation on session switch.
        const isSessionStillActive = Effect.gen(function* () {
          const currentLive = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
          if (currentLive === session) return true;
          const currentOpening =
            supervisor.openingSession === undefined
              ? null
              : Option.getOrNull(yield* SubscriptionRef.get(supervisor.openingSession));
          return currentOpening === session;
        });

        // A cold HTTP result is provisional until config proves identity and tells
        // us whether the socket will send a completion marker.
        if (Option.isNone(current.data)) yield* Ref.set(awaitingCompletion, true);
        // The snapshot and config are independent. Start both before waiting on
        // routes whose host identity is already authenticated by TLS DNS, E2E, or
        // a preflight descriptor, while holding the HTTP result until `initialConfig`
        // proves the environment identity.
        const configStartedAt = performance.now();
        markLoad("thread.config.wait", attemptDetail);
        const configFiber = yield* Effect.result(session.initialConfig).pipe(
          Effect.tap((result) =>
            Effect.sync(() =>
              markLoad("thread.config.ready", {
                ...attemptDetail,
                ms: Math.round(performance.now() - configStartedAt),
                completionMarker:
                  Result.isSuccess(result) && result.success.threadResumeCompletionMarker === true,
              }),
            ),
          ),
          Effect.forkChild,
        );
        yield* markSynchronizing;
        yield* Ref.set(resumingLive, false);

        const needsHttpLoad = Option.isNone(current.data) || refreshSavedCopy;
        const preparedOpt = needsHttpLoad
          ? yield* Effect.gen(function* () {
              const preparedStartedAt = performance.now();
              markLoad("thread.prepared.wait", attemptDetail);
              const resolved = yield* resolveSessionPrepared(session);
              markLoad("thread.prepared.ready", {
                ...attemptDetail,
                ms: Math.round(performance.now() - preparedStartedAt),
              });
              return resolved;
            })
          : Option.none<PreparedConnection>();

        const httpStartedAt = performance.now();
        let prefetchedHttp: Fiber.Fiber<ThreadSnapshotLoader.ThreadSnapshotLoadResult> | undefined;
        if (needsHttpLoad && Option.isSome(preparedOpt) && canPrefetchHttpFor(preparedOpt.value)) {
          markLoad("thread.http.start", attemptDetail);
          prefetchedHttp = yield* snapshotLoader
            .load(preparedOpt.value, threadId, { load: loadId, attempt })
            .pipe(Effect.forkChild({ startImmediately: true }));
        }

        // Never swallow an `initialConfig` failure (including environment mismatch)
        // and apply/persist/act on a held HTTP snapshot or load from an unproven host.
        const configResult = yield* Fiber.join(configFiber);
        if (Result.isFailure(configResult) || !(yield* isSessionStillActive)) {
          if (prefetchedHttp !== undefined) {
            yield* Fiber.interrupt(prefetchedHttp);
          }
          return yield* Effect.never;
        }
        const supportsCompletionMarker = configResult.success.threadResumeCompletionMarker === true;

        if (needsHttpLoad && Option.isSome(preparedOpt)) {
          const prepared = preparedOpt.value;
          let httpResult: ThreadSnapshotLoader.ThreadSnapshotLoadResult;
          if (prefetchedHttp !== undefined) {
            httpResult = yield* Fiber.join(prefetchedHttp);
          } else {
            markLoad("thread.http.start", attemptDetail);
            httpResult = yield* snapshotLoader.load(prepared, threadId, {
              load: loadId,
              attempt,
            });
          }
          if (!(yield* isSessionStillActive)) {
            return yield* Effect.never;
          }
          // A thread shown as deleted already waited out the schedule once.
          for (const delay of recheckingMiss ? [] : MISS_RECHECK_DELAYS_MS) {
            if (httpResult._tag !== "missing") break;
            markLoad("thread.http.recheck", { ...attemptDetail, delay });
            yield* Effect.sleep(Duration.millis(delay));
            if (!(yield* isSessionStillActive)) {
              return yield* Effect.never;
            }
            httpResult = yield* snapshotLoader.load(prepared, threadId, { load: loadId, attempt });
          }
          // Still not found: show it deleted (clearing any stale cache) and open
          // no socket subscription. Look again only when this client's creation
          // of the thread reaches the server, or on the next session.
          while (httpResult._tag === "missing") {
            if (!(yield* isSessionStillActive)) {
              return yield* Effect.never;
            }
            // A creation delivered meanwhile skips straight to looking again.
            if (Option.isNone(yield* Queue.poll(missRecheckRequests))) {
              yield* setDeleted("miss");
              yield* Queue.take(missRecheckRequests);
            }
            // The server has the thread now: show it loading, not deleted.
            yield* SubscriptionRef.update(state, (value) => ({
              ...value,
              status: "synchronizing" as const,
              error: Option.none(),
            }));
            markLoad("thread.http.recheck", { ...attemptDetail, requested: true });
            httpResult = yield* snapshotLoader.load(prepared, threadId, { load: loadId, attempt });
          }
          markLoad("thread.http", {
            ...attemptDetail,
            ms: Math.round(performance.now() - httpStartedAt),
            outcome: httpResult._tag,
          });
          switch (httpResult._tag) {
            case "present": {
              if (!(yield* isSessionStillActive)) {
                return yield* Effect.never;
              }
              if (httpResult.snapshot.projection.thread.deletedAt !== null) {
                yield* applyLock.withPermits(1)(setDeleted("event"));
                return yield* Effect.never;
              }
              if (canLoadHistory && httpResult.history !== undefined) {
                yield* Ref.set(acceptsBoundedSocketSnapshots, true);
              }
              // Atomic projection + progressive meta so a settled bounded window
              // never persists as a complete full-timeline cache entry. Socket
              // snapshots still go through applyItem (resetHistory).
              const httpApplyStartedAt = performance.now();
              yield* applyLock.withPermits(1)(
                Effect.gen(function* () {
                  yield* SubscriptionRef.set(lastSequence, httpResult.snapshot.snapshotSequence);
                  const history: ThreadHistoryMeta =
                    httpResult.history !== undefined
                      ? {
                          historyCursor: httpResult.history.historyCursor,
                          hasMoreHistory: httpResult.history.hasMoreHistory,
                          loading: false,
                          error: null,
                          expanded: false,
                          latestLocalTurnOrdinal: httpResult.history.latestLocalTurnOrdinal ?? null,
                        }
                      : EMPTY_THREAD_HISTORY_META;
                  yield* setThread(httpResult.snapshot.projection, { history });
                  yield* remember;
                }),
              );
              markLoad("thread.http.applied", {
                ...attemptDetail,
                ms: Math.round(performance.now() - httpApplyStartedAt),
              });
              current = yield* SubscriptionRef.get(state);
              refreshSavedCopy = false;
              break;
            }
            case "unavailable": {
              // Transient HTTP failure: fall through to the socket path.
              break;
            }
          }
        }

        yield* Ref.set(awaitingCompletion, supportsCompletionMarker);
        const sequence = yield* SubscriptionRef.get(lastSequence);
        const canResume = Option.isSome(current.data) && !refreshSavedCopy;
        const acceptBoundedSnapshot = yield* Ref.get(acceptsBoundedSocketSnapshots);
        if (!supportsCompletionMarker && canResume) {
          yield* SubscriptionRef.update(state, (value) => ({
            ...value,
            status: value.status === "deleted" ? value.status : ("live" as const),
            error: Option.none(),
          }));
        }

        markLoad("thread.subscribe", {
          ...attemptDetail,
          resume: canResume,
          sequence,
          completionMarker: supportsCompletionMarker,
        });
        return {
          threadId,
          ...(canResume ? { afterSequence: sequence } : {}),
          ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
          ...(acceptBoundedSnapshot
            ? {
                acceptBoundedSnapshot: true as const,
                acceptCompactTurnItems: true as const,
                ...(isModelManagerThreadId(threadId)
                  ? { snapshotUserTurnLimit: 1 }
                  : snapshotLoader.snapshotUserTurnLimit === undefined
                    ? {}
                    : { snapshotUserTurnLimit: snapshotLoader.snapshotUserTurnLimit }),
                acceptCompactIds: true as const,
              }
            : {}),
          acceptDedupedBodies: true as const,
          acceptTextAppends: true as const,
          acceptTurnItemTextAppends: true as const,
        };
      }),
      (_session, stream) =>
        restoreThreadTextAppends(stream).pipe(Stream.onFirst(() => dropOldFailure)),
      {
        onSubscribe: () => markLoad("thread.stream.start", markDetail()),
        onDefect: () => setStreamError("Could not load the chat."),
        onExpectedFailure: (cause) => setStreamError(formatThreadError(cause)),
        retryExpectedFailureAfter: THREAD_SUBSCRIPTION_RETRY_DELAY,
        resubscribe: foregroundResubscriptions,
        includeOpeningSession: true,
        holdUntilPublished: true,
      },
    ).pipe(
      (stream) =>
        eventBatchMs === undefined
          ? Stream.runForEachArray(stream, applyItems)
          : stream.pipe(
              Stream.aggregateWithin(
                threadEventBatch(awaitingCompletion),
                Schedule.spaced(eventBatchMs),
              ),
              Stream.runForEach(applyItems),
            ),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread subscription failed; resubscribing.", {
              cause: Cause.pretty(cause),
              environmentId,
              threadId,
            }).pipe(
              Effect.andThen(setStreamError("Could not load the chat.")),
              Effect.andThen(Clock.currentTimeMillis),
              Effect.flatMap((now) => {
                // Only a quiet spell resets the backoff. A snapshot that applies and
                // then fails again would otherwise ask for a new one every 250 ms.
                if (now - lastDefectAt > THREAD_DEFECT_BACKOFF_RESET_MS) defectRetries = 0;
                lastDefectAt = now;
                return Effect.sleep(
                  subscriptionRetryDelay(THREAD_SUBSCRIPTION_RETRY_DELAY, defectRetries++),
                );
              }),
              Effect.andThen(Effect.suspend(followThread)),
            ),
      ),
    );
  yield* Effect.forkScoped(followThread(), { startImmediately: true });

  return state;
});

function threadStateChanges(
  environmentId: EnvironmentIdType,
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
  eventBatchMs?: number,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const live = Stream.unwrap(
          makeEnvironmentThreadState(threadId, resumeCache, eventBatchMs).pipe(
            Effect.map(SubscriptionRef.changes),
          ),
        );
        if (resumeCache?.snapshot !== undefined || cache.loadThreadFirstScreen === undefined)
          return live;
        const startedAt = performance.now();
        const preview = yield* cache
          .loadThreadFirstScreen(environmentId, threadId)
          .pipe(Effect.catch(() => Effect.succeedNone));
        if (Option.isNone(preview) || preview.value.projection.thread.id !== threadId) return live;
        markLoad("thread.preview", { threadId, ms: Math.round(performance.now() - startedAt) });
        // Publish before the full cache starts decoding. Only the complete copy
        // may supply a resume cursor or accept history requests, even offline.
        const first: EnvironmentThreadState = {
          data: Option.some(preview.value.projection),
          status: "cached",
          error: Option.none(),
          history: { ...EMPTY_THREAD_HISTORY_META, loading: true },
        };
        return Stream.concat(
          Stream.succeed(first),
          Stream.unwrap((cache.yieldAfterThreadFirstScreen ?? Effect.void).pipe(Effect.as(live))),
        );
      }),
    ),
  );
}

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | ThreadSnapshotLoader.ThreadSnapshotLoader
    | R,
    E
  >,
  options?: { readonly eventBatchMs?: number },
) {
  // Cache definitions must outlive collectible live-atom definitions. The
  // registry retains these nodes without retaining environment or RPC scopes.
  const resumeFamily = Atom.family((key: string) =>
    Atom.make((): ThreadResumeCache => ({
      snapshot: undefined,
      owner: undefined,
    })).pipe(
      Atom.setIdleTTL(THREAD_SNAPSHOT_IDLE_TTL_MS),
      Atom.withLabel(`environment-thread-resume:${key}`),
    ),
  );
  const family = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    const resumeAtom = resumeFamily(key);
    return runtime
      .atom(
        (get) => {
          get.mount(resumeAtom);
          const resume = get.once(resumeAtom);
          const live = threadStateChanges(environmentId, threadId, resume, options?.eventBatchMs);
          // A deletion from a not-found answer is checked again, not replayed.
          return resume.snapshot === undefined || isDeletedByMiss(resume.snapshot)
            ? live
            : Stream.concat(Stream.succeed(cachedThreadState(resume.snapshot.state)), live);
        },
        {
          initialValue: EMPTY_ENVIRONMENT_THREAD_STATE,
        },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state:${key}`));
  });

  return {
    stateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      family(threadKey({ environmentId, threadId })),
  };
}

export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export * as ThreadMediaHistory from "./threadHistoryHttp.ts";
// Flat so consumers' inferred types can name it.
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";

export { createCreatedChatShellAtoms } from "./createdChats.ts";
