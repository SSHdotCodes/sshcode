import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  ThreadId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { environmentMismatchError } from "../connection/errors.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
} from "../platform/orchestrationCache.ts";
import * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  makeEnvironmentThreadState,
  recheckMissingThread,
  type EnvironmentThreadState,
  type ThreadSnapshotLoadResult,
} from "./threads.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { setLoadMarkSink, type LoadMarkDetail } from "../loadMarks.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const THREAD_ID = v2ThreadId;
const CACHED_SNAPSHOT_SEQUENCE = 7;
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const BASE_PROJECTION: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};

const TEST_DEFECT = { defect: "Malformed snapshot" } as const;
type TestThreadInput = OrchestrationV2ThreadStreamItem | Error | typeof TEST_DEFECT;

function testSession(
  client: WsRpcProtocolClient,
  config?: { readonly completionMarker?: boolean },
): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed(
      config?.completionMarker === true
        ? ({ threadResumeCompletionMarker: true } as never)
        : ({} as never),
    ),
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

function awaitThreadState(
  observed: Queue.Queue<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return Queue.take(observed).pipe(
    Effect.repeat({
      until: predicate,
    }),
  );
}

const settle = Effect.gen(function* () {
  for (let step = 0; step < 20; step += 1) yield* Effect.yieldNow;
});

// The loader's not-found recheck schedule (500 ms, 1 s, 2 s, 4 s).
const MISS_RECHECKS = 4;
const waitOutMissRechecks = Effect.gen(function* () {
  for (const delay of ["500 millis", "1 second", "2 seconds", "4 seconds"] as const) {
    yield* settle;
    yield* TestClock.adjust(delay);
  }
  yield* settle;
});

const PRESENT_SNAPSHOT: ThreadSnapshotLoadResult = {
  _tag: "present",
  snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection: BASE_PROJECTION },
};

const makeHarness = Effect.fn("TestEnvironmentThreads.makeHarness")(function* (options?: {
  readonly cached?: OrchestrationV2ThreadProjection;
  readonly cachedHistory?: {
    readonly historyCursor: string | null;
    readonly hasMoreHistory: boolean;
    readonly latestLocalTurnOrdinal?: number | null;
  };
  readonly httpSnapshot?: ThreadSnapshotLoadResult;
  /** Answers in order; the last one repeats. Overrides httpSnapshot. */
  readonly httpSnapshots?: ReadonlyArray<ThreadSnapshotLoadResult>;
  readonly completionMarker?: boolean;
  readonly eventBatchMs?: number;
  readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
  readonly loadCached?: ReturnType<Persistence.EnvironmentCacheStore["Service"]["loadThread"]>;
  readonly saveThread?: Persistence.EnvironmentCacheStore["Service"]["saveThread"];
  readonly retainThread?: Persistence.EnvironmentCacheStore["Service"]["retainThread"];
  readonly historyPaging?: "enabled" | "no-http" | "no-controller";
  readonly historyHttpClient?: HttpClient.HttpClient;
  readonly snapshotUserTurnLimit?: number;
  readonly initialConfig?: RpcSession.RpcSession["initialConfig"];
  readonly onSnapshotLoad?: Effect.Effect<void>;
  readonly prepared?: PreparedConnection | null;
  readonly sessionPrepared?: PreparedConnection;
  readonly sessionHttpBaseUrl?: string;
  readonly startOnOpeningSession?: boolean;
  readonly onLoadPrepared?: (prepared: PreparedConnection) => void;
}) {
  const inputs = yield* Queue.unbounded<TestThreadInput>();
  const observed = yield* Queue.unbounded<EnvironmentThreadState>();
  const latest = yield* Ref.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE);
  const retryCount = yield* Ref.make(0);
  const subscriptionCount = yield* Ref.make(0);
  const loaderCalls = yield* Ref.make(0);
  const lastSubscribeAfterSequence = yield* Ref.make<number | undefined>(undefined);
  const lastRequestCompletionMarker = yield* Ref.make(false);
  const lastAcceptBoundedSnapshot = yield* Ref.make<true | undefined>(undefined);
  const lastAcceptCompactTurnItems = yield* Ref.make<true | undefined>(undefined);
  const lastSnapshotUserTurnLimit = yield* Ref.make<number | undefined>(undefined);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const removalCauses: Array<string | undefined> = [];
  const removedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
    AVAILABLE_CONNECTION_STATE,
  );
  const streamFrom = (queue: Queue.Queue<TestThreadInput>) =>
    Stream.fromQueue(queue).pipe(
      Stream.mapEffect((input) =>
        input === TEST_DEFECT
          ? Effect.die(input)
          : input instanceof Error
            ? Effect.fail(input)
            : Effect.succeed(input),
      ),
    );
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
      readonly afterSequence?: number;
      readonly requestCompletionMarker?: true;
      readonly acceptBoundedSnapshot?: true;
      readonly acceptCompactTurnItems?: true;
      readonly snapshotUserTurnLimit?: number;
    }) =>
      Stream.unwrap(
        Ref.updateAndGet(subscriptionCount, (count) => count + 1).pipe(
          Effect.andThen(Ref.set(lastSubscribeAfterSequence, input.afterSequence)),
          Effect.andThen(
            Ref.set(lastRequestCompletionMarker, input.requestCompletionMarker === true),
          ),
          Effect.andThen(Ref.set(lastAcceptBoundedSnapshot, input.acceptBoundedSnapshot)),
          Effect.andThen(Ref.set(lastAcceptCompactTurnItems, input.acceptCompactTurnItems)),
          Effect.andThen(Ref.set(lastSnapshotUserTurnLimit, input.snapshotUserTurnLimit)),
          Effect.as(streamFrom(inputs)),
        ),
      ),
  } as unknown as WsRpcProtocolClient;
  const initialSession: RpcSession.RpcSession = {
    ...testSession(client, options),
    ...(options?.initialConfig ? { initialConfig: options.initialConfig } : {}),
    ...(options?.sessionPrepared ? { prepared: options.sessionPrepared } : {}),
    ...(options?.sessionHttpBaseUrl ? { httpBaseUrl: options.sessionHttpBaseUrl } : {}),
  };
  const supervisorSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    options?.startOnOpeningSession ? Option.none() : Option.some(initialSession),
  );
  const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    options?.startOnOpeningSession ? Option.some(initialSession) : Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
    options?.prepared === null ? Option.none() : Option.some(options?.prepared ?? PREPARED),
  );
  const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
    ...(options?.snapshotUserTurnLimit === undefined
      ? {}
      : { snapshotUserTurnLimit: options.snapshotUserTurnLimit }),
    load: (loadPrepared, threadId) =>
      Ref.getAndUpdate(loaderCalls, (count) => count + 1).pipe(
        Effect.tap(() => Effect.sync(() => options?.onLoadPrepared?.(loadPrepared))),
        Effect.tap(() => options?.onSnapshotLoad ?? Effect.void),
        Effect.map((call) => {
          const unavailable = { _tag: "unavailable" } satisfies ThreadSnapshotLoadResult;
          if (threadId !== THREAD_ID) return unavailable;
          const answers = options?.httpSnapshots;
          if (answers !== undefined && answers.length > 0) {
            return answers[Math.min(call, answers.length - 1)]!;
          }
          return options?.httpSnapshot ?? unavailable;
        }),
      ),
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: supervisorSession,
    openingSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const cache = Persistence.EnvironmentCacheStore.of({
    ...(options?.retainThread ? { retainThread: options.retainThread } : {}),
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: (_environmentId, threadId) =>
      options?.loadCached ??
      Effect.succeed(
        threadId === THREAD_ID && options?.cached !== undefined
          ? Option.some({
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: options.cached,
              ...(options.cachedHistory === undefined
                ? {}
                : {
                    historyCursor: options.cachedHistory.historyCursor,
                    hasMoreHistory: options.cachedHistory.hasMoreHistory,
                    ...(options.cachedHistory.latestLocalTurnOrdinal === undefined
                      ? {}
                      : {
                          latestLocalTurnOrdinal: options.cachedHistory.latestLocalTurnOrdinal,
                        }),
                  }),
            })
          : Option.none(),
      ),
    saveThread: (environmentId, thread) =>
      Ref.update(savedThreads, (current) => [...current, thread]).pipe(
        Effect.andThen(options?.saveThread?.(environmentId, thread) ?? Effect.void),
      ),
    removeThread: (_environmentId, threadId, cause) => {
      removalCauses.push(cause);
      return Ref.update(removedThreads, (current) => [...current, threadId]);
    },
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  let makeThreadState = makeEnvironmentThreadState(
    THREAD_ID,
    options?.resumeCache,
    options?.eventBatchMs,
  ).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
    Effect.provideService(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
    ),
  );
  if (options?.historyPaging !== "no-http") {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        options?.historyHttpClient ??
          HttpClient.make(() => Effect.die("Unexpected history HTTP request")),
      ),
    );
  }
  const historyController = yield* ThreadHistoryController.ThreadHistoryController.pipe(
    Effect.provide(ThreadHistoryController.layer),
  );
  if (options?.historyPaging !== "no-controller") {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(ThreadHistoryController.ThreadHistoryController, historyController),
    );
  }
  const threadState = yield* makeThreadState;
  yield* SubscriptionRef.changes(threadState).pipe(
    Stream.runForEach((state) =>
      Ref.set(latest, state).pipe(Effect.andThen(Queue.offer(observed, state))),
    ),
    Effect.forkScoped,
  );

  return {
    threadState,
    loadEarlier: (
      throughEntryId?: string,
      position?: ThreadHistoryController.ThreadHistoryPosition,
    ) => historyController.loadEarlier(TARGET.environmentId, THREAD_ID, throughEntryId, position),
    inputs,
    observed,
    latest,
    retryCount,
    subscriptionCount,
    loaderCalls,
    lastSubscribeAfterSequence,
    lastRequestCompletionMarker,
    lastAcceptBoundedSnapshot,
    lastAcceptCompactTurnItems,
    lastSnapshotUserTurnLimit,
    supervisorState,
    supervisorSession,
    openingSession,
    savedThreads,
    removedThreads,
    removalCauses,
    wakeups,
    replaceSession: SubscriptionRef.set(
      supervisorSession,
      Option.some(testSession(client, options)),
    ),
  };
});

const snapshot = (
  projection: OrchestrationV2ThreadProjection,
  snapshotSequence = 1,
): Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> => ({
  kind: "snapshot",
  snapshotSequence,
  projection,
});

const synchronized = (): OrchestrationV2ThreadStreamItem => ({ kind: "synchronized" });

const titleUpdated = (title: string, sequence = 2): OrchestrationV2ThreadStreamItem => {
  const occurredAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make("event-title"),
      type: "thread.metadata-updated",
      threadId: THREAD_ID,
      occurredAt,
      payload: { ...v2Projection.thread, title, updatedAt: occurredAt },
    },
  };
};

const deleted = (sequence = 3): OrchestrationV2ThreadStreamItem => {
  const occurredAt = DateTime.makeUnsafe("2026-06-20T02:00:00.000Z");
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make("event-deleted"),
      type: "thread.deleted",
      threadId: THREAD_ID,
      occurredAt,
      payload: { ...v2Projection.thread, updatedAt: occurredAt, deletedAt: occurredAt },
    },
  };
};

describe("EnvironmentThreads", () => {
  it.effect(
    "pins the offline snapshot before loading and releases it when the thread scope closes",
    () =>
      Effect.gen(function* () {
        let pinned = false;
        yield* makeHarness({
          retainThread: (environmentId, threadId) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                expect(environmentId).toBe(TARGET.environmentId);
                expect(threadId).toBe(THREAD_ID);
                pinned = true;
              }),
              () =>
                Effect.sync(() => {
                  pinned = false;
                }),
            ),
          loadCached: Effect.sync(() => {
            expect(pinned).toBe(true);
            return Option.none();
          }),
        }).pipe(Effect.scoped);
        expect(pinned).toBe(false);
      }),
  );

  it.effect("discards an oversized version-4 cache and requests a fresh bounded snapshot", () =>
    Effect.gen(function* () {
      const item: OrchestrationV2TurnItem = {
        id: TurnItemId.make("old-unbounded-cache-item"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: BASE_PROJECTION.updatedAt,
        completedAt: BASE_PROJECTION.updatedAt,
        updatedAt: BASE_PROJECTION.updatedAt,
        type: "system_notice",
        message: "x".repeat(1_100_000),
      };
      const schema = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
      const encoded = yield* Schema.encodeEffect(schema)({
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        environmentId: TARGET.environmentId,
        threadId: THREAD_ID,
        snapshot: {
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          projection: { ...BASE_PROJECTION, turnItems: [item] },
        },
      });
      const stale = encoded.replace(
        `"schemaVersion":${ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION}`,
        '"schemaVersion":4',
      );
      let discarded = false;
      const h = yield* makeHarness({
        loadCached: decodeOrDiscardOrchestrationCache(
          Schema.decodeUnknownEffect(schema)(stale).pipe(
            Effect.map((stored) => Option.some(stored.snapshot)),
          ),
          Effect.sync(() => {
            discarded = true;
          }),
        ),
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE, projection: BASE_PROJECTION },
          history: { historyCursor: "fresh-bounded-cursor", hasMoreHistory: true },
        },
      });
      const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
      expect(discarded).toBe(true);
      expect(yield* Ref.get(h.loaderCalls)).toBe(1);
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(state.history.historyCursor).toBe("fresh-bounded-cursor");
      expect(state.history.hasMoreHistory).toBe(true);
    }),
  );

  it.effect(
    "retries a text append with the applied cursor before showing or saving any suffix",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ cached: BASE_PROJECTION });
        yield* awaitThreadState(h.observed, (state) => state.status === "live");
        const messageId = MessageId.make("append-recovery");
        const at = BASE_PROJECTION.updatedAt;
        const message = (
          sequence: number,
          text: string,
          textAppendFrom?: number,
        ): OrchestrationV2ThreadStreamItem => ({
          kind: "event",
          sequence,
          ...(textAppendFrom === undefined ? {} : { textAppendFrom }),
          event: {
            id: EventId.make(`append-${sequence}`),
            threadId: THREAD_ID,
            type: "message.updated",
            occurredAt: at,
            payload: {
              id: messageId,
              threadId: THREAD_ID,
              runId: null,
              nodeId: null,
              role: "assistant",
              text,
              attachments: [],
              streaming: true,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: at,
              updatedAt: at,
            },
          },
        });
        const opening = "a".repeat(512);
        yield* Queue.offer(h.inputs, message(8, opening));
        yield* awaitThreadState(
          h.observed,
          (state) => Option.getOrNull(state.data)?.messages[0]?.text === opening,
        );
        yield* Queue.offer(h.inputs, message(9, "unsafe suffix", 513));
        const failed = yield* awaitThreadState(h.observed, (state) => Option.isSome(state.error));
        expect(Option.getOrThrow(failed.data).messages[0]?.text).toBe(opening);
        yield* TestClock.adjust("250 millis");
        yield* Queue.offer(h.inputs, message(9, opening + " recovered"));
        const recovered = yield* awaitThreadState(
          h.observed,
          (state) => Option.getOrNull(state.data)?.messages[0]?.text === opening + " recovered",
        );
        expect(recovered.error).toEqual(Option.none());
        expect(yield* Ref.get(h.subscriptionCount)).toBe(2);
        expect(yield* Ref.get(h.lastSubscribeAfterSequence)).toBe(8);
      }),
  );

  it.effect("loads the server thread when its local cache read fails", () =>
    Effect.gen(function* () {
      const marks: Array<{ name: string; detail: LoadMarkDetail | undefined }> = [];
      yield* Effect.acquireRelease(
        Effect.sync(() => setLoadMarkSink((name, _at, detail) => marks.push({ name, detail }))),
        () => Effect.sync(() => setLoadMarkSink(null)),
      );
      const h = yield* makeHarness({
        loadCached: Effect.fail(
          new Persistence.ConnectionPersistenceError({
            operation: "load-thread",
            message: "The database connection is closing.",
          }),
        ),
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
        },
      });

      const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(h.loaderCalls)).toBe(1);
      expect(yield* Ref.get(h.subscriptionCount)).toBe(1);
      expect(marks).toContainEqual({
        name: "thread.http",
        detail: {
          thread: THREAD_ID.slice(0, 8),
          environment: TARGET.environmentId.slice(0, 8),
          load: expect.any(Number),
          attempt: 1,
          ms: expect.any(Number),
          outcome: "present",
        },
      });
    }),
  );

  it.effect.each(["snapshot", "synchronized"] as const)(
    "publishes %s without waiting for the 16 ms event batch",
    (kind) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          eventBatchMs: 16,
          completionMarker: true,
          httpSnapshot: kind === "snapshot" ? { _tag: "unavailable" } : PRESENT_SNAPSHOT,
        });
        const started = yield* Clock.currentTimeMillis;
        const visible = yield* awaitThreadState(h.observed, (state) =>
          kind === "snapshot" ? Option.isSome(state.data) : state.status === "live",
        ).pipe(Effect.andThen(Clock.currentTimeMillis), Effect.forkScoped);
        yield* Queue.offer(
          h.inputs,
          kind === "snapshot" ? snapshot(BASE_PROJECTION) : synchronized(),
        );
        yield* settle;
        yield* TestClock.adjust(16);
        expect((yield* Fiber.join(visible)) - started).toBe(0);
      }),
  );

  it.effect("shows a live turn's opening text at once and batches later paragraphs", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ completionMarker: true, eventBatchMs: 16 });
      const reply = (
        sequence: number,
        ordinal: number,
        text?: string,
      ): OrchestrationV2ThreadStreamItem => ({
        kind: "event",
        sequence,
        event: {
          id: EventId.make(`reply-${sequence}`),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: v2Now,
          payload: {
            type: "assistant_message",
            id: TurnItemId.make(`item-${ordinal}`),
            messageId: MessageId.make(`message-${ordinal}`),
            threadId: THREAD_ID,
            runId: RunId.make(`run-${ordinal}`),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "running",
            title: null,
            startedAt: v2Now,
            completedAt: null,
            updatedAt: v2Now,
            ...(text === undefined ? { text: "", textOmitted: true } : { text }),
            streaming: true,
          },
        },
      });
      const shown = SubscriptionRef.get(h.threadState).pipe(
        Effect.map(({ data }) =>
          Option.getOrThrow(data).visibleTurnItems.flatMap(({ item }) =>
            item.type === "assistant_message" ? [item.text] : [],
          ),
        ),
      );
      yield* Queue.offer(h.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(h.observed, (state) => Option.isSome(state.data));
      yield* Queue.offer(h.inputs, reply(2, 1, "Replay"));
      yield* settle;
      expect(yield* shown).toEqual([]);
      yield* Queue.offer(h.inputs, synchronized());
      yield* awaitThreadState(h.observed, (state) => state.status === "live");
      yield* Queue.offerAll(h.inputs, [reply(3, 2, "One"), reply(4, 2, "One two")]);
      yield* settle;
      expect(yield* shown).toEqual(["Replay", "One"]);
      yield* TestClock.adjust(16);
      expect(yield* shown).toEqual(["Replay", "One two"]);
      // On the wire the message can carry the body for both the message and its timeline row.
      yield* Queue.offerAll(h.inputs, [
        {
          kind: "event",
          sequence: 5,
          event: {
            id: EventId.make("message-next"),
            threadId: THREAD_ID,
            type: "message.updated",
            occurredAt: v2Now,
            payload: {
              id: MessageId.make("message-3"),
              threadId: THREAD_ID,
              runId: RunId.make("run-3"),
              nodeId: null,
              role: "assistant",
              text: "Next",
              attachments: [],
              streaming: true,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: v2Now,
              updatedAt: v2Now,
            },
          },
        },
        reply(6, 3),
      ]);
      yield* settle;
      expect(yield* shown).toEqual(["Replay", "One two", "Next"]);
    }),
  );

  it.effect("flushes replay before synchronization and still batches subsequent updates", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ completionMarker: true, eventBatchMs: 16 });
      yield* Queue.offerAll(h.inputs, [
        snapshot(BASE_PROJECTION),
        titleUpdated("At marker", 2),
        synchronized(),
        titleUpdated("Later", 3),
      ]);
      yield* settle;
      yield* TestClock.adjust(1);
      const live = yield* SubscriptionRef.get(h.threadState);
      expect(live.status).toBe("live");
      expect(Option.getOrThrow(live.data).thread.title).toBe("At marker");
      yield* TestClock.adjust(15);
      const after = yield* SubscriptionRef.get(h.threadState);
      expect(Option.getOrThrow(after.data).thread.title).toBe("Later");
    }),
  );

  it.effect("keeps an HTTP snapshot synchronizing until the completion marker", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        completionMarker: true,
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
        },
      });
      const cached = yield* awaitThreadState(h.observed, (state) => Option.isSome(state.data));
      expect(cached.status).toBe("synchronizing");
      yield* Queue.offer(h.inputs, synchronized());
      yield* awaitThreadState(h.observed, (state) => state.status === "live");
    }),
  );

  it.effect("marks an inbound mobile message once and does not record its contents", () =>
    Effect.gen(function* () {
      const echoes: Array<LoadMarkDetail | undefined> = [];
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setLoadMarkSink((name, _at, detail) => {
            if (name === "send.echo") echoes.push(detail);
          }),
        ),
        () => Effect.sync(() => setLoadMarkSink(null)),
      );
      const h = yield* makeHarness({ completionMarker: true, httpSnapshot: PRESENT_SNAPSHOT });
      yield* Queue.offer(h.inputs, synchronized());
      yield* awaitThreadState(h.observed, (state) => state.status === "live");
      const id = MessageId.make("mobile-message-0123456789abcdef");
      const at = BASE_PROJECTION.thread.createdAt;
      const message = (sequence: number): OrchestrationV2ThreadStreamItem => ({
        kind: "event",
        sequence,
        event: {
          id: EventId.make(`event-${sequence}`),
          threadId: THREAD_ID,
          type: "message.updated",
          occurredAt: at,
          payload: {
            id,
            threadId: THREAD_ID,
            runId: null,
            nodeId: null,
            role: "user",
            text: `private text ${sequence}`,
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "mobile",
            createdAt: at,
            updatedAt: at,
          },
        },
      });
      yield* Queue.offerAll(h.inputs, [message(8), message(8), message(9)]);
      yield* awaitThreadState(h.observed, (state) => state.appliedSequence === 9);
      expect(echoes).toHaveLength(1);
      expect(echoes[0]).toMatchObject({ message: id.slice(-24), replay: false });
      expect(JSON.stringify(echoes)).not.toContain("private text");
    }),
  );

  it.effect("marks each cold-load wait and the first replay frame with one attempt id", () =>
    Effect.gen(function* () {
      const marks: Array<{ name: string; detail: LoadMarkDetail | undefined }> = [];
      const live = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setLoadMarkSink((name, _at, detail) => {
            marks.push({ name, detail });
            if (name === "thread.live") live.resolve();
          }),
        ),
        () => Effect.sync(() => setLoadMarkSink(null)),
      );
      const h = yield* makeHarness({
        completionMarker: true,
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
        },
      });
      yield* Queue.offer(h.inputs, synchronized());
      yield* Effect.promise(() => live.promise);
      const names = marks.map((mark) => mark.name);
      for (const name of [
        "thread.start",
        "thread.cached",
        "thread.session.wait",
        "thread.session.available",
        "thread.config.wait",
        "thread.config.ready",
        "thread.prepared.wait",
        "thread.prepared.ready",
        "thread.http.start",
        "thread.http",
        "thread.http.applied",
        "thread.subscribe",
        "thread.stream.start",
        "thread.first",
        "thread.live",
      ]) {
        expect(names).toContain(name);
      }
      const load = marks.find((mark) => mark.name === "thread.start")!.detail?.load;
      for (const mark of marks.filter((entry) => entry.name.startsWith("thread."))) {
        expect(mark.detail?.load).toBe(load);
      }
      expect(names.indexOf("thread.subscribe")).toBeLessThan(names.indexOf("thread.stream.start"));
      expect(names.indexOf("thread.stream.start")).toBeLessThan(names.indexOf("thread.first"));
      expect(names.indexOf("thread.first")).toBeLessThan(names.indexOf("thread.live"));
    }),
  );

  it.effect.each(["disk", "HTTP"] as const)(
    "does not rewrite an unchanged %s snapshot on navigation or warm return",
    (source) =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const firstSaved = yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeHarness({
              resumeCache,
              ...(source === "disk"
                ? { cached: BASE_PROJECTION }
                : {
                    httpSnapshot: {
                      _tag: "present",
                      snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
                    },
                  }),
            });
            yield* awaitThreadState(h.observed, (value) => value.status === "live");
            if (source === "HTTP") yield* TestClock.adjust("500 millis");
            return h.savedThreads;
          }),
        );
        expect(yield* Ref.get(firstSaved)).toHaveLength(source === "disk" ? 0 : 1);
        const nextSaved = yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeHarness({ resumeCache });
            yield* awaitThreadState(h.observed, (value) => value.status === "live");
            return h.savedThreads;
          }),
        );
        expect(yield* Ref.get(nextSaved)).toEqual([]);
      }),
  );

  it.effect("persists a complete bounded HTTP window only once", () =>
    Effect.gen(function* () {
      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeHarness({
            httpSnapshot: {
              _tag: "present",
              snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
              history: {
                historyCursor: null,
                hasMoreHistory: false,
                latestLocalTurnOrdinal: 12,
              },
            },
          });
          yield* awaitThreadState(h.observed, (value) => value.status === "live");
          yield* TestClock.adjust("500 millis");
          return h.savedThreads;
        }),
      );
      expect(yield* Ref.get(saved)).toEqual([
        {
          snapshotSequence: 7,
          projection: BASE_PROJECTION,
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: 12,
        },
      ]);
    }),
  );

  it.effect("retries a failed background cache write when the scope closes", () =>
    Effect.gen(function* () {
      let attempts = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeHarness({
            httpSnapshot: {
              _tag: "present",
              snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
            },
            saveThread: () =>
              Effect.suspend(() => {
                attempts += 1;
                return attempts === 1
                  ? Effect.fail(
                      new Persistence.ConnectionPersistenceError({
                        operation: "save-thread",
                        message: "Test storage failure",
                      }),
                    )
                  : Effect.void;
              }),
          });
          yield* awaitThreadState(h.observed, (value) => value.status === "live");
          yield* TestClock.adjust("500 millis");
          expect(attempts).toBe(1);
        }),
      );
      expect(attempts).toBe(2);
    }),
  );

  it.effect("flushes newer data after an older background write completes", () =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeHarness({
            cached: BASE_PROJECTION,
            saveThread: (_environmentId, snapshot) =>
              snapshot.snapshotSequence === 8
                ? Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(Deferred.succeed(written, undefined)),
                  )
                : Effect.void,
          });
          yield* Queue.offer(h.inputs, titleUpdated("First update", 8));
          yield* awaitThreadState(
            h.observed,
            (value) => Option.getOrNull(value.data)?.thread.title === "First update",
          );
          yield* TestClock.adjust("500 millis");
          yield* Deferred.await(writing);
          yield* Queue.offer(h.inputs, titleUpdated("Newer update", 9));
          yield* awaitThreadState(
            h.observed,
            (value) => Option.getOrNull(value.data)?.thread.title === "Newer update",
          );
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(written);
          return h.savedThreads;
        }),
      );
      expect(
        (yield* Ref.get(saved)).map((snapshot) => [
          snapshot.snapshotSequence,
          snapshot.projection.thread.title,
        ]),
      ).toEqual([
        [8, "First update"],
        [9, "Newer update"],
      ]);
    }),
  );

  it.effect("does not resume past a canceled event whose data was not applied", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const first = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            projection: BASE_PROJECTION,
            snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          },
        },
        resumeCache,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* awaitThreadState(first.observed, (value) => value.status === "live");
      const applying = yield* Deferred.make<void>();
      const update = titleUpdated("Not applied", 8);
      if (update.kind !== "event") return yield* Effect.die("Expected an event");
      let sequenceReads = 0;
      Object.defineProperty(update, "sequence", {
        get: () => {
          if (++sequenceReads === 2) Deferred.doneUnsafe(applying, Exit.void);
          return 8;
        },
      });
      // Hold the projection write while the event advances its cursor. Closing
      // the scope must resume from the last fully applied projection.
      yield* first.threadState.semaphore.take(1);
      yield* Queue.offer(first.inputs, update);
      yield* Deferred.await(applying);
      yield* Scope.close(scope, Exit.void);
      yield* first.threadState.semaphore.release(1);

      const resumed = yield* makeHarness({ resumeCache });
      const state = yield* awaitThreadState(resumed.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data).thread.title).toBe(BASE_PROJECTION.thread.title);
      expect(yield* Ref.get(resumed.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(yield* Ref.get(first.savedThreads)).toEqual([
        {
          projection: BASE_PROJECTION,
          snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        },
      ]);
    }),
  );

  it.effect("prevents an old scope from replacing its successor's cached data", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const oldScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const old = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache }).pipe(
        Effect.provideService(Scope.Scope, oldScope),
      );
      yield* awaitThreadState(old.observed, (value) => value.status === "live");
      const successor = yield* makeHarness({ resumeCache });
      yield* Queue.offer(successor.inputs, titleUpdated("Successor title", 9));
      yield* awaitThreadState(
        successor.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Successor title",
      );
      yield* Queue.offer(old.inputs, titleUpdated("Old scope title", 8));
      yield* awaitThreadState(
        old.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Old scope title",
      );
      yield* Scope.close(oldScope, Exit.void);

      expect(resumeCache.snapshot?.sequence).toBe(9);
      expect(Option.getOrThrow(resumeCache.snapshot!.state.data).thread.title).toBe(
        "Successor title",
      );
      expect(yield* Ref.get(old.savedThreads)).toEqual([]);
    }),
  );

  it.effect("does not let a delayed cache read replace an initialized successor", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const loading = yield* Deferred.make<void>();
      const response = yield* Deferred.make<Option.Option<OrchestrationV2ThreadDetailSnapshot>>();
      const oldFiber = yield* makeHarness({
        resumeCache,
        loadCached: Deferred.succeed(loading, undefined).pipe(
          Effect.andThen(Deferred.await(response)),
        ),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(loading);
      const successor = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
      yield* awaitThreadState(successor.observed, (value) => value.status === "live");
      yield* Deferred.succeed(
        response,
        Option.some({
          snapshotSequence: 3,
          projection: {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Old disk data" },
          },
        }),
      );
      const old = yield* Fiber.join(oldFiber);
      yield* awaitThreadState(old.observed, (value) => value.status === "live");

      expect(resumeCache.snapshot?.sequence).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(Option.getOrThrow(resumeCache.snapshot!.state.data).thread.title).toBe(
        BASE_PROJECTION.thread.title,
      );
    }),
  );

  it.effect("does not let an old deletion remove its successor's persisted cache", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      const old = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
      yield* awaitThreadState(old.observed, (value) => value.status === "live");
      const successor = yield* makeHarness({ resumeCache });
      yield* Queue.offer(successor.inputs, titleUpdated("Successor title", 9));
      yield* awaitThreadState(
        successor.observed,
        (value) => Option.getOrNull(value.data)?.thread.title === "Successor title",
      );
      const update = deleted();
      if (update.kind !== "event") return yield* Effect.die("Expected an event");
      yield* Queue.offer(old.inputs, { ...update, sequence: 8 });
      yield* awaitThreadState(old.observed, (value) => value.status === "deleted");

      expect(resumeCache.snapshot?.sequence).toBe(9);
      expect(yield* Ref.get(old.removedThreads)).toEqual([]);
    }),
  );

  it.effect("retains a deletion instead of restoring the old disk snapshot", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
          const update = deleted();
          if (update.kind !== "event") return yield* Effect.die("Expected an event");
          yield* Queue.offer(first.inputs, { ...update, sequence: 8 });
          yield* awaitThreadState(first.observed, (value) => value.status === "deleted");
        }),
      );
      const resumed = yield* makeHarness({ cached: BASE_PROJECTION, resumeCache });
      const state = yield* awaitThreadState(
        resumed.observed,
        (value) => value.status === "deleted",
      );
      expect(Option.isNone(state.data)).toBe(true);
      expect(yield* Ref.get(resumed.loaderCalls)).toBe(0);
    }),
  );

  it.effect("publishes cached data immediately from a warm cache", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(Option.isNone(state.error)).toBe(true);
    }),
  );

  it.effect("resumes a warm cache via afterSequence without an HTTP fetch", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });

      // The warm cache reaches live from the cached data, and a live event
      // applies on top of it.
      yield* Queue.offer(harness.inputs, titleUpdated("Live title", CACHED_SNAPSHOT_SEQUENCE + 1));
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live title",
      );

      // The subscription resumed from the cached sequence and never fetched the
      // full snapshot over HTTP.
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
    }),
  );

  it.effect("coalesces streaming cache writes and flushes the latest thread on teardown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const harness = yield* makeHarness().pipe(Effect.provideService(Scope.Scope, scope));
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(harness.observed, (state) => state.status === "live");
      yield* TestClock.adjust("500 millis");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);

      for (let sequence = 2; sequence <= 10; sequence++) {
        yield* Queue.offer(harness.inputs, titleUpdated(`Title ${sequence}`, sequence));
        yield* awaitThreadState(
          harness.observed,
          (state) =>
            Option.isSome(state.data) && state.data.value.thread.title === `Title ${sequence}`,
        );
        yield* TestClock.adjust("1 second");
      }
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect((yield* Ref.get(harness.savedThreads)).map((saved) => saved.snapshotSequence)).toEqual(
        [1, 10],
      );

      yield* Queue.offer(harness.inputs, titleUpdated("Final title", 11));
      yield* awaitThreadState(
        harness.observed,
        (state) => Option.isSome(state.data) && state.data.value.thread.title === "Final title",
      );
      yield* Scope.close(scope, Exit.void);
      expect((yield* Ref.get(harness.savedThreads)).map((saved) => saved.snapshotSequence)).toEqual(
        [1, 10, 11],
      );
    }),
  );

  it.effect("reduces live events and persists the latest thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* Queue.offer(harness.inputs, titleUpdated("Live title"));

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live title",
      );
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;

      expect(Option.getOrThrow(state.data).thread.title).toBe("Live title");
      expect((yield* Ref.get(harness.savedThreads)).at(-1)?.projection.thread.title).toBe(
        "Live title",
      );
      expect((yield* Ref.get(harness.savedThreads)).at(-1)?.snapshotSequence).toBe(2);
    }),
  );

  it.effect("keeps progressive history metadata from a bounded socket fallback", () =>
    Effect.gen(function* () {
      const olderItem = {
        id: "item:older",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
        type: "command_execution",
        input: "pwd",
        output: "older history",
        exitCode: 0,
      };
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          expect(url.searchParams.get("cursor")).toBe("socket-history-cursor");
          expect(url.searchParams.get("throughEntryId")).toBe(olderItem.id);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: 14,
                items: [
                  {
                    position: 0,
                    visibility: "local",
                    sourceThreadId: THREAD_ID,
                    sourceItemId: olderItem.id,
                    item: olderItem,
                  },
                ],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          );
        }),
      });
      yield* Queue.offer(harness.inputs, {
        kind: "snapshot",
        snapshotSequence: 14,
        projection: BASE_PROJECTION,
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" && value.history.historyCursor === "socket-history-cursor",
      );
      expect(state.history).toMatchObject({
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        loading: false,
        error: null,
        expanded: false,
        latestLocalTurnOrdinal: 47,
      });
      // A transient cold HTTP failure still requests a bounded socket snapshot.
      // Its cursor remains available for a later history request.
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBeUndefined();
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      expect((yield* Ref.get(harness.savedThreads)).at(-1)).toMatchObject({
        snapshotSequence: 14,
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });
      expect(yield* harness.loadEarlier(olderItem.id)).toEqual({ _tag: "loaded" });
      const expanded = yield* SubscriptionRef.get(harness.threadState);
      expect(
        Option.getOrThrow(expanded.data).turnItems.some((item) => item.id === olderItem.id),
      ).toBe(true);
      expect(expanded.history.hasMoreHistory).toBe(false);

      // A new reply still belongs on disk, but the history page just read does not.
      const recent = {
        ...olderItem,
        id: TurnItemId.make("item:new"),
        ordinal: 48,
        type: "command_execution",
        status: "completed",
        startedAt: v2Now,
        updatedAt: v2Now,
        completedAt: v2Now,
        output: "new reply",
      } as const;
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 15,
        event: {
          id: EventId.make("event-new"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: v2Now,
          payload: recent,
        },
      });
      const current = yield* awaitThreadState(harness.observed, (s) => s.appliedSequence === 15);
      expect(
        Option.getOrThrow(current.data).visibleTurnItems.map((row) => row.sourceItemId),
      ).toEqual([olderItem.id, recent.id]);
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(saved).toMatchObject({
        snapshotSequence: 15,
        historyCursor: "socket-history-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 48,
      });
      expect(saved?.projection.turnItems.map((item) => item.id)).toEqual([recent.id]);
      expect(saved?.projection.visibleTurnItems).toMatchObject([{ position: 0, item: recent }]);

      // The computer can give us a different window on reconnect. Keep the rows the
      // reader had in front of it, but take the saved copy's cursor from the new one.
      yield* Queue.offer(harness.inputs, {
        ...snapshot(
          {
            ...BASE_PROJECTION,
            turnItems: [recent],
            visibleTurnItems: [
              {
                item: recent,
                position: 0,
                visibility: "local",
                sourceThreadId: THREAD_ID,
                sourceItemId: recent.id,
              },
            ],
          },
          16,
        ),
        historyCursor: "replacement",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 48,
      });
      const reconnected = yield* awaitThreadState(
        harness.observed,
        (s) => s.appliedSequence === 16,
      );
      expect(Option.getOrThrow(reconnected.data).visibleTurnItems).toHaveLength(2);
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      expect((yield* Ref.get(harness.savedThreads)).at(-1)).toMatchObject({
        snapshotSequence: 16,
        historyCursor: "replacement",
        hasMoreHistory: true,
        projection: { visibleTurnItems: [{ position: 0, item: recent }] },
      });
    }),
  );

  it.effect.each(["complete", "replacement snapshot", "retry"] as const)(
    "progressively reveals conversation history before activity, then handles %s",
    (mode) =>
      Effect.gen(function* () {
        const common = {
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          startedAt: "2026-06-20T00:00:00.000Z",
          completedAt: "2026-06-20T00:00:00.000Z",
          updatedAt: "2026-06-20T00:00:00.000Z",
        };
        const message = {
          ...common,
          id: "item:older-message",
          ordinal: 1,
          type: "assistant_message",
          messageId: "message:older",
          text: "COD4 result",
          streaming: false,
        };
        const activity = {
          ...common,
          id: "item:older-command",
          ordinal: 2,
          type: "command_execution",
          input: "pwd",
          output: "",
          exitCode: 0,
        };
        const projected = (item: typeof message | typeof activity, position: number) => ({
          position,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: item.id,
          item,
        });
        const activityStarted = yield* Deferred.make<void>();
        const releaseActivity = yield* Deferred.make<void>();
        let activityRequests = 0;
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              expect(url.searchParams.get("cursor")).toBe("progressive-cursor");
              const conversationOnly = url.searchParams.get("view") === "conversation";
              if (!conversationOnly && activityRequests++ === 0) {
                yield* Deferred.succeed(activityStarted, undefined);
                yield* Deferred.await(releaseActivity);
                if (mode === "retry")
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response("Activity unavailable", { status: 503 }),
                  );
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: conversationOnly
                    ? [projected(message, 0)]
                    : [projected(message, 0), projected(activity, 1)],
                  nextCursor: "next-cursor",
                  hasMoreHistory: true,
                }),
              );
            }),
          ),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, 14),
          historyCursor: "progressive-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 47,
        });
        yield* awaitThreadState(
          harness.observed,
          (state) => state.history.historyCursor === "progressive-cursor",
        );
        const loading = yield* harness.loadEarlier(message.messageId).pipe(Effect.forkScoped);
        yield* Deferred.await(activityStarted);
        const preview = yield* SubscriptionRef.get(harness.threadState);
        expect(preview.history).toMatchObject({
          loading: true,
          historyCursor: "progressive-cursor",
          expanded: true,
        });
        expect(
          Option.getOrThrow(preview.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([message.id]);
        if (mode === "replacement snapshot") {
          yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION, 15));
          yield* awaitThreadState(
            harness.observed,
            (state) => state.history.historyCursor === null,
          );
        }
        yield* Deferred.succeed(releaseActivity, undefined);
        const result = yield* Fiber.join(loading);
        if (mode === "replacement snapshot") {
          expect(result).toEqual({ _tag: "noop" });
          const state = yield* SubscriptionRef.get(harness.threadState);
          expect(Option.getOrThrow(state.data).visibleTurnItems).toEqual(
            BASE_PROJECTION.visibleTurnItems,
          );
          expect(state.history.historyCursor).toBeNull();
          return;
        }
        if (mode === "retry") {
          expect(result._tag).toBe("error");
          // The ordinary load-earlier button must also finish a failed search load.
          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        } else expect(result).toEqual({ _tag: "loaded" });
        const complete = yield* SubscriptionRef.get(harness.threadState);
        expect(complete.history).toMatchObject({
          loading: false,
          historyCursor: "next-cursor",
          error: null,
          latestLocalTurnOrdinal: 47,
        });
        expect(
          Option.getOrThrow(complete.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([message.id, activity.id]);
        expect(Option.getOrThrow(complete.data).turnItems).toHaveLength(2);
      }),
  );

  it.effect("keeps nested fork jumps in source order as the missing pages arrive", () =>
    Effect.gen(function* () {
      const root = ThreadId.make("root");
      const parent = ThreadId.make("parent");
      const forkOrder = [root, parent, THREAD_ID];
      const point = (threadId: ThreadId, ordinal: number) => ({
        id: TurnItemId.make(`item-${threadId}-${ordinal}`),
        threadId,
        ordinal,
      });
      const reply = (threadId: ThreadId, ordinal: number) => ({
        position: 0,
        sourceThreadId: threadId,
        sourceItemId: point(threadId, ordinal).id,
        visibility: threadId === THREAD_ID ? ("local" as const) : ("inherited" as const),
        item: {
          ...point(threadId, ordinal),
          type: "assistant_message" as const,
          messageId: MessageId.make(`message-${threadId}-${ordinal}`),
          text: String(threadId),
          streaming: false,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed" as const,
          title: null,
          startedAt: v2Now,
          completedAt: v2Now,
          updatedAt: v2Now,
        },
      });
      const tail = reply(THREAD_ID, 1);
      const reads: Array<string | null> = [];
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          reads.push(url.searchParams.get("around"));
          const page = [
            {
              items: [reply(root, 100)],
              nextCursor: "root",
              jump: { forkOrder, anchor: point(THREAD_ID, 1), next: point(root, 101) },
            },
            {
              items: [reply(parent, 3)],
              nextCursor: "parent",
              jump: { forkOrder, anchor: point(THREAD_ID, 1), next: point(parent, 4) },
            },
            { items: [reply(root, 101), reply(parent, 2)], nextCursor: "bridge" },
            { items: [reply(parent, 4)], nextCursor: "last" },
          ][reads.length - 1]!;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                ...page,
                snapshotSequence: 14,
                hasMoreHistory: true,
                includesActivity: true,
              }),
            ),
          );
        }),
      });
      yield* Queue.offer(harness.inputs, {
        ...snapshot(
          {
            ...BASE_PROJECTION,
            thread: {
              ...BASE_PROJECTION.thread,
              forkedFrom: { type: "run", threadId: parent, runId: RunId.make("parent-run") },
            },
            visibleTurnItems: [tail],
            turnItems: [tail.item],
          },
          14,
        ),
        historyCursor: "tail",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 1,
      });
      yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 14);
      yield* harness.loadEarlier(point(root, 100).id, "around");
      yield* harness.loadEarlier(point(parent, 3).id, "around");
      const partial = yield* SubscriptionRef.get(harness.threadState);
      expect(partial.history.windows?.map((w) => w.cursor)).toEqual(["root", "parent", "tail"]);
      yield* harness.loadEarlier(undefined, { cursor: "parent" });
      yield* harness.loadEarlier();
      const joined = yield* SubscriptionRef.get(harness.threadState);
      expect(reads).toEqual(["2", "2", null, null]);
      expect(joined.history.windows).toBeUndefined();
      expect(joined.history.historyCursor).toBe("root");
      const projection = Option.getOrThrow(joined.data);
      expect(projection.visibleTurnItems.map((row) => row.item.ordinal)).toEqual([
        100, 101, 2, 3, 4, 1,
      ]);
      expect(projection.turnItems.map((item) => item.id)).toEqual([tail.sourceItemId]);
    }),
  );

  it.effect(
    "does not request a disjoint jump when hydrating activity after an older server preview",
    () =>
      Effect.gen(function* () {
        const root = ThreadId.make("root");
        const forkOrder = [root, THREAD_ID];
        const point = (threadId: ThreadId, ordinal: number) => ({
          id: TurnItemId.make(`item-${threadId}-${ordinal}`),
          threadId,
          ordinal,
        });
        const reply = (threadId: ThreadId, ordinal: number) => ({
          position: 0,
          sourceThreadId: threadId,
          sourceItemId: point(threadId, ordinal).id,
          visibility: threadId === THREAD_ID ? ("local" as const) : ("inherited" as const),
          item: {
            ...point(threadId, ordinal),
            type: "assistant_message" as const,
            messageId: MessageId.make(`message-${threadId}-${ordinal}`),
            text: `${threadId}-${ordinal}`,
            streaming: false,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            status: "completed" as const,
            title: null,
            startedAt: v2Now,
            completedAt: v2Now,
            updatedAt: v2Now,
          },
        });
        const tail = reply(THREAD_ID, 20);
        const reads: Array<{ around: string | null; view: string | null }> = [];
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) => {
            const around = url.searchParams.get("around");
            const view = url.searchParams.get("view");
            reads.push({ around, view });
            // First request hits an older server (ignores around=2, returns a conversation preview).
            // Server then restarts onto the newer build: if the follow-up still asks for around=2,
            // it would jump and strand the preview's middle row inside an unloaded gap.
            const body =
              reads.length === 1
                ? {
                    snapshotSequence: 14,
                    items: [reply(root, 1), reply(root, 10)],
                    nextCursor: "root-1",
                    hasMoreHistory: true,
                  }
                : around === "2"
                  ? {
                      snapshotSequence: 14,
                      items: [reply(root, 1)],
                      nextCursor: "root-1",
                      hasMoreHistory: true,
                      includesActivity: true,
                      jump: {
                        forkOrder,
                        anchor: point(THREAD_ID, 20),
                        next: point(root, 5),
                      },
                    }
                  : {
                      snapshotSequence: 14,
                      items: [reply(root, 1), reply(root, 10)],
                      nextCursor: "root-1",
                      hasMoreHistory: true,
                      includesActivity: true,
                    };
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
          }),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(
            {
              ...BASE_PROJECTION,
              thread: {
                ...BASE_PROJECTION.thread,
                forkedFrom: { type: "run", threadId: root, runId: RunId.make("root-run") },
              },
              visibleTurnItems: [tail],
              turnItems: [tail.item],
            },
            14,
          ),
          historyCursor: "tail",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 20,
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 14);
        yield* harness.loadEarlier(point(root, 1).id, "around");
        const finalState = yield* SubscriptionRef.get(harness.threadState);
        expect(reads).toEqual([
          { around: "2", view: "conversation" },
          { around: null, view: null },
        ]);
        expect(finalState.history.windows).toBeUndefined();
        expect(finalState.history.historyCursor).toBe("root-1");
      }),
  );

  it.effect("reads either edge of a jump while the live reply changes, then joins the tail", () =>
    Effect.gen(function* () {
      const point = (ordinal: number) => ({ id: TurnItemId.make(`row-${ordinal}`), ordinal });
      const reply = (ordinal: number, text = `Reply ${ordinal}`): OrchestrationV2TurnItem => ({
        ...point(ordinal),
        type: "assistant_message",
        messageId: MessageId.make(`m-${ordinal}`),
        text,
        streaming: false,
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed",
        title: null,
        startedAt: v2Now,
        completedAt: v2Now,
        updatedAt: v2Now,
      });
      const rows = (...ordinals: number[]) =>
        ordinals.map((ordinal, position) => ({
          item: reply(ordinal),
          position,
          sourceItemId: point(ordinal).id,
          sourceThreadId: THREAD_ID,
          visibility: "local" as const,
        }));
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reads: string[] = [];
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) =>
          Effect.gen(function* () {
            const query = url.searchParams;
            reads.push(
              [query.get("cursor"), query.get("around"), query.get("throughEntryId")].join("/"),
            );
            if (reads.length === 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            const page = [
              { items: rows(3, 4), nextCursor: "c3", jump: { anchor: point(9), next: point(5) } },
              { items: rows(1, 2), nextCursor: null },
              {
                items: rows(4, 5, 6),
                nextCursor: "c4",
                jump: { anchor: point(9), next: point(7) },
              },
              { items: rows(6, 7, 8), nextCursor: "c6" },
            ][reads.length - 1]!;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ...page,
                snapshotSequence: 14,
                hasMoreHistory: !!page.nextCursor,
                includesActivity: true,
              }),
            );
          }),
        ),
      });
      yield* Queue.offer(harness.inputs, {
        ...snapshot({ ...BASE_PROJECTION, visibleTurnItems: rows(9), turnItems: [reply(9)] }, 14),
        historyCursor: "c9",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 9,
      });
      yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 14);
      const pending = yield* harness.loadEarlier("m-3", "around").pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      for (const [sequence, ordinal] of [
        [15, 9],
        [16, 10],
      ] as const) {
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence,
          event: {
            id: EventId.make(`reply-${sequence}`),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt: v2Now,
            payload: reply(ordinal, "Live"),
          },
        });
      }
      yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 16);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(pending)).toEqual({ _tag: "loaded" });
      expect((yield* SubscriptionRef.get(harness.threadState)).history.historyCursor).toBe("c9");
      yield* harness.loadEarlier(undefined, { cursor: "c3" });
      yield* harness.loadEarlier("row-5", "around");
      yield* harness.loadEarlier();
      expect(reads).toEqual(["c9/1/m-3", "c3//", "c9/1/row-5", "c9//"]);
      const state = yield* SubscriptionRef.get(harness.threadState);
      const visible = Option.getOrThrow(state.data).visibleTurnItems;
      expect(visible.map(({ item }) => item.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(
        visible.slice(-2).map(({ item }) => item.type === "assistant_message" && item.text),
      ).toEqual(["Live", "Live"]);
      expect(state.history.windows).toBeUndefined();
      expect(state.history.historyCursor).toBeNull();
      expect([...state.history.cacheWindow!.items]).toEqual(["row-9", "row-10"]);
    }),
  );

  it.effect(
    "drops stale jump windows when reconnect sends a complete bounded snapshot and never caches holes",
    () =>
      Effect.gen(function* () {
        const point = (ordinal: number) => ({ id: TurnItemId.make(`row-${ordinal}`), ordinal });
        const reply = (ordinal: number): OrchestrationV2TurnItem => ({
          ...point(ordinal),
          type: "assistant_message",
          messageId: MessageId.make(`m-${ordinal}`),
          text: `Reply ${ordinal}`,
          streaming: false,
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          startedAt: v2Now,
          completedAt: v2Now,
          updatedAt: v2Now,
        });
        const rows = (...ordinals: number[]) =>
          ordinals.map((ordinal, position) => ({
            item: reply(ordinal),
            position,
            sourceItemId: point(ordinal).id,
            sourceThreadId: THREAD_ID,
            visibility: "local" as const,
          }));
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: rows(2, 3),
                  nextCursor: "c2",
                  hasMoreHistory: true,
                  includesActivity: true,
                  jump: { anchor: point(9), next: point(4) },
                }),
              ),
            ),
          ),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(
            { ...BASE_PROJECTION, visibleTurnItems: rows(9, 10), turnItems: [reply(9), reply(10)] },
            14,
          ),
          historyCursor: "c9",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 10,
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 14);
        expect(yield* harness.loadEarlier("m-2", "around")).toEqual({ _tag: "loaded" });
        // Reconnect with a newer partial bounded snapshot: cache must keep only the contiguous tail.
        yield* Queue.offer(harness.inputs, {
          ...snapshot(
            {
              ...BASE_PROJECTION,
              visibleTurnItems: rows(10, 11),
              turnItems: [reply(10), reply(11)],
            },
            16,
          ),
          historyCursor: "c10",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 11,
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 16);
        const partial = yield* SubscriptionRef.get(harness.threadState);
        expect(partial.history.windows).toHaveLength(2);
        expect(partial.history.cacheWindow?.historyCursor).toBe("c10");
        expect([...partial.history.cacheWindow!.items]).toEqual(["row-10", "row-11"]);
        // Reconnect with a complete bounded snapshot (hasMoreHistory: false): stale windows must clear.
        yield* Queue.offer(harness.inputs, {
          ...snapshot(
            {
              ...BASE_PROJECTION,
              visibleTurnItems: rows(10, 11),
              turnItems: [reply(10), reply(11)],
            },
            18,
          ),
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: 11,
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 18);
        const complete = yield* SubscriptionRef.get(harness.threadState);
        expect(complete.history.windows).toBeUndefined();
        expect(complete.history.hasMoreHistory).toBe(false);
        expect(complete.history.historyCursor).toBeNull();
        expect(
          Option.getOrThrow(complete.data).visibleTurnItems.map((r) => r.item.ordinal),
        ).toEqual([10, 11]);
      }),
  );

  it.effect("stops a missing jump at the preview and keeps the cursor for ordinary scrolling", () =>
    Effect.gen(function* () {
      const requests: Array<string | null> = [];
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          const target = url.searchParams.get("throughEntryId");
          requests.push(url.searchParams.get("view"));
          expect(url.searchParams.get("cursor")).toBe("prior");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              target === "gone"
                ? Response.json(
                    {
                      _tag: "EnvironmentResourceNotFoundError",
                      code: "not_found",
                      reason: "history_target_not_found",
                      traceId: "deleted",
                    },
                    { status: 404 },
                  )
                : Response.json({
                    snapshotSequence: 14,
                    items: [],
                    nextCursor: null,
                    hasMoreHistory: false,
                  }),
            ),
          );
        }),
      });
      yield* Queue.offer(harness.inputs, {
        ...snapshot(BASE_PROJECTION, 14),
        historyCursor: "prior",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });
      yield* awaitThreadState(harness.observed, (state) => state.history.historyCursor === "prior");
      expect(yield* harness.loadEarlier("gone")).toEqual({
        _tag: "error",
        message: "That message is no longer here",
      });
      expect(requests).toEqual(["conversation"]);
      expect((yield* SubscriptionRef.get(harness.threadState)).history).toMatchObject({
        historyCursor: "prior",
        hasMoreHistory: true,
        loading: false,
        error: null,
        unavailableEntryId: "gone",
      });
      expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
      expect(requests).toEqual(["conversation", null]);
      expect((yield* SubscriptionRef.get(harness.threadState)).history.hasMoreHistory).toBe(false);
    }),
  );

  it.effect(
    "skips merging the intermediate conversation preview when a targeted jump has not reached its target yet",
    () =>
      Effect.gen(function* () {
        const common = {
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          startedAt: "2026-06-20T00:00:00.000Z",
          completedAt: "2026-06-20T00:00:00.000Z",
          updatedAt: "2026-06-20T00:00:00.000Z",
        };
        const intermediateMessage = {
          ...common,
          id: "item:mid-message",
          ordinal: 10,
          type: "assistant_message",
          messageId: "message:mid",
          text: "Intermediate page",
          streaming: false,
        };
        const projected = {
          position: 0,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: intermediateMessage.id,
          item: intermediateMessage,
        };
        const fullStarted = yield* Deferred.make<void>();
        const releaseFull = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              const conversationOnly = url.searchParams.get("view") === "conversation";
              if (!conversationOnly) {
                yield* Deferred.succeed(fullStarted, undefined);
                yield* Deferred.await(releaseFull);
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: [projected],
                  nextCursor: "earlier-cursor",
                  hasMoreHistory: true,
                }),
              );
            }),
          ),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, 14),
          historyCursor: "start-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 47,
        });
        yield* awaitThreadState(
          harness.observed,
          (state) => state.history.historyCursor === "start-cursor",
        );
        const loading = yield* harness.loadEarlier("message:much-older").pipe(Effect.forkScoped);
        yield* Deferred.await(fullStarted);
        const duringLoad = yield* SubscriptionRef.get(harness.threadState);
        // Since the target message is not in this intermediate page, do not pay for an extra merge.
        expect(Option.getOrThrow(duringLoad.data).visibleTurnItems).toEqual(
          BASE_PROJECTION.visibleTurnItems,
        );
        yield* Deferred.succeed(releaseFull, undefined);
        expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });
        const afterLoad = yield* SubscriptionRef.get(harness.threadState);
        expect(
          Option.getOrThrow(afterLoad.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([intermediateMessage.id]);
      }),
  );

  it.effect.each(["found", "offline", "replaced"] as const)(
    "loads consecutive older pages in one jump and keeps the last good cursor (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const at = "2026-06-20T00:00:00.000Z";
        const second = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              const ordinal = Number(url.searchParams.get("cursor"));
              if (ordinal === 2) {
                yield* Deferred.succeed(second, undefined);
                yield* Deferred.await(resume);
                if (outcome === "offline")
                  return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
              }
              const id = `item:${ordinal}`;
              const item = {
                id,
                threadId: THREAD_ID,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "completed",
                title: null,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
                type: "assistant_message",
                messageId: `message:${ordinal}`,
                text: `Reply ${ordinal}`,
                streaming: false,
              };
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: [
                    {
                      position: 0,
                      visibility: "local",
                      sourceThreadId: THREAD_ID,
                      sourceItemId: id,
                      item,
                    },
                  ],
                  nextCursor: String(ordinal - 1),
                  hasMoreHistory: true,
                }),
              );
            }),
          ),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, 14),
          historyCursor: "3",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 4,
        });
        yield* awaitThreadState(harness.observed, (state) => state.history.historyCursor === "3");
        const loading = yield* harness.loadEarlier("message:1").pipe(Effect.forkScoped);
        yield* Effect.raceFirst(Deferred.await(second), Fiber.join(loading));
        const during = yield* SubscriptionRef.get(harness.threadState);
        expect(during.history.loading).toBe(true);
        expect(Option.getOrThrow(during.data).visibleTurnItems).toHaveLength(0);
        if (outcome === "replaced") {
          yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION, 15));
          yield* awaitThreadState(
            harness.observed,
            (state) => state.history.historyCursor === null,
          );
        } else {
          yield* Queue.offer(harness.inputs, titleUpdated("Live", 15));
          yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 15);
        }
        yield* Deferred.succeed(resume, undefined);
        const result = yield* Fiber.join(loading);
        const state = yield* SubscriptionRef.get(harness.threadState);
        const data = Option.getOrThrow(state.data);
        expect(state.history.loading).toBe(false);
        if (outcome === "replaced") {
          expect(result._tag).toBe("noop");
          expect(state.history.historyCursor).toBeNull();
          expect(data.visibleTurnItems).toHaveLength(0);
        } else {
          expect(data.thread.title).toBe("Live");
          expect(result._tag).toBe(outcome === "found" ? "loaded" : "error");
          expect(state.history.historyCursor).toBe(outcome === "found" ? "0" : "2");
          expect(data.visibleTurnItems.map((row) => row.item.ordinal)).toEqual(
            outcome === "found" ? [1, 2, 3] : [3],
          );
          expect(data.turnItems.map((item) => item.ordinal)).toEqual(
            outcome === "found" ? [3, 2, 1] : [3],
          );
        }
      }),
  );

  it.effect("does not ask again for activity already included on a jump", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request, url) => {
          requests.push(url.searchParams.get("includeActivityOnMiss") ?? "absent");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: 14,
                items: [],
                includesActivity: true,
                nextCursor: null,
                hasMoreHistory: false,
              }),
            ),
          );
        }),
      });
      yield* Queue.offer(harness.inputs, {
        ...snapshot(BASE_PROJECTION, 14),
        historyCursor: "before",
        hasMoreHistory: true,
      });
      yield* awaitThreadState(
        harness.observed,
        (state) => state.history.historyCursor === "before",
      );
      expect(yield* harness.loadEarlier("older")).toEqual({ _tag: "loaded" });
      expect(requests).toEqual(["1"]);
      expect((yield* SubscriptionRef.get(harness.threadState)).history.hasMoreHistory).toBe(false);
    }),
  );

  it.effect("keeps what an older row became while its page was still loading", () =>
    Effect.gen(function* () {
      const at = "2026-06-20T00:00:00.000Z";
      const command = {
        id: "item:older-command",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "pending",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "command_execution",
        input: "sleep 60",
      };
      const requests = yield* Queue.unbounded<Deferred.Deferred<void>>();
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request) =>
          Effect.gen(function* () {
            const answer = yield* Deferred.make<void>();
            yield* Queue.offer(requests, answer);
            yield* Deferred.await(answer);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: 14,
                items: [
                  {
                    position: 0,
                    visibility: "local",
                    sourceThreadId: THREAD_ID,
                    sourceItemId: command.id,
                    item: command,
                  },
                ],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            );
          }),
        ),
      });
      yield* Queue.offer(harness.inputs, {
        ...snapshot(BASE_PROJECTION, 14),
        historyCursor: "older-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 47,
      });
      yield* awaitThreadState(
        harness.observed,
        (state) => state.history.historyCursor === "older-cursor",
      );
      const update = Effect.fnUntraced(function* (sequence: number, status: string) {
        const occurredAt = DateTime.makeUnsafe(at);
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence,
          event: {
            id: EventId.make(`event-command-${sequence}`),
            type: "turn-item.updated",
            threadId: THREAD_ID,
            occurredAt,
            payload: {
              ...command,
              status,
              startedAt: occurredAt,
              updatedAt: occurredAt,
            } as unknown as OrchestrationV2TurnItem,
          },
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === sequence);
      });
      const shown = SubscriptionRef.get(harness.threadState).pipe(
        Effect.map(({ data }) =>
          Option.getOrThrow(data).visibleTurnItems.map((row) => row.item.status),
        ),
      );

      // Going to a message reads its part of the chat twice, the conversation first.
      const loading = yield* harness.loadEarlier(command.id).pipe(Effect.forkScoped);
      const conversation = yield* Queue.take(requests);
      yield* update(15, "running");
      yield* Deferred.succeed(conversation, undefined);
      const everything = yield* Queue.take(requests);
      expect(yield* shown).toEqual(["running"]);
      yield* update(16, "completed");
      yield* Deferred.succeed(everything, undefined);
      expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });
      expect(yield* shown).toEqual(["completed"]);
    }),
  );

  it.effect("keeps an older row's update when a page asked for before the chat's reset ends", () =>
    Effect.gen(function* () {
      const at = "2026-06-20T00:00:00.000Z";
      const command = {
        id: "item:older-command",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "command_execution",
        input: "sleep 60",
      };
      const requests = yield* Queue.unbounded<Deferred.Deferred<void>>();
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request) =>
          Effect.gen(function* () {
            const answer = yield* Deferred.make<void>();
            yield* Queue.offer(requests, answer);
            yield* Deferred.await(answer);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: 21,
                items: [
                  {
                    position: 0,
                    visibility: "local",
                    sourceThreadId: THREAD_ID,
                    sourceItemId: command.id,
                    item: command,
                  },
                ],
                nextCursor: null,
                hasMoreHistory: false,
              }),
            );
          }),
        ),
      });
      const reset = Effect.fnUntraced(function* (sequence: number, historyCursor: string) {
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, sequence),
          historyCursor,
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 47,
        });
        yield* awaitThreadState(
          harness.observed,
          (state) => state.history.historyCursor === historyCursor,
        );
      });
      yield* reset(14, "first-cursor");
      const first = yield* harness.loadEarlier().pipe(Effect.forkScoped);
      const firstPage = yield* Queue.take(requests);
      // The server sends the chat fresh, and the reader asks for the older part again.
      yield* reset(21, "second-cursor");
      const second = yield* harness.loadEarlier().pipe(Effect.forkScoped);
      const secondPage = yield* Queue.take(requests);
      yield* Deferred.succeed(firstPage, undefined);
      expect(yield* Fiber.join(first)).toEqual({ _tag: "noop" });

      const occurredAt = DateTime.makeUnsafe(at);
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 22,
        event: {
          id: EventId.make("event-command-22"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt,
          payload: {
            ...command,
            status: "completed",
            startedAt: occurredAt,
            updatedAt: occurredAt,
          } as unknown as OrchestrationV2TurnItem,
        },
      });
      yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 22);
      yield* Deferred.succeed(secondPage, undefined);
      expect(yield* Fiber.join(second)).toEqual({ _tag: "loaded" });

      const { data } = yield* SubscriptionRef.get(harness.threadState);
      expect(Option.getOrThrow(data).visibleTurnItems.map((row) => row.item.status)).toEqual([
        "completed",
      ]);
    }),
  );

  it.effect.each(["deleted", "reconnected"] as const)(
    "stops the previous jump before fetching activity when the chat is %s",
    (outcome) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const views: (string | null)[] = [];
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              views.push(url.searchParams.get("view"));
              if (views.length === 1) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              );
            }),
          ),
        });
        const window = (sequence: number, ordinals: number[]) => {
          const turnItems = ordinals.map((ordinal): OrchestrationV2TurnItem => ({
            type: "command_execution",
            id: TurnItemId.make(`item:${ordinal}`),
            threadId: THREAD_ID,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            input: "pwd",
            startedAt: v2Now,
            completedAt: v2Now,
            updatedAt: v2Now,
          }));
          return {
            ...snapshot(
              {
                ...BASE_PROJECTION,
                turnItems,
                visibleTurnItems: turnItems.map((item, position) => ({
                  position,
                  item,
                  visibility: "local",
                  sourceThreadId: THREAD_ID,
                  sourceItemId: item.id,
                })),
              },
              sequence,
            ),
            historyCursor: `cursor:${ordinals[0]}`,
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 4,
          };
        };
        yield* Queue.offer(harness.inputs, window(14, [2, 3]));
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 14);
        const jump = yield* harness.loadEarlier("item:1").pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        yield* Queue.offer(
          harness.inputs,
          outcome === "deleted" ? deleted(15) : window(15, [3, 4]),
        );
        const current = yield* awaitThreadState(harness.observed, (state) =>
          outcome === "deleted" ? state.status === "deleted" : state.appliedSequence === 15,
        );
        expect(current.history.loading).toBe(false);
        if (outcome === "reconnected") {
          expect(current.history.historyCursor).toBe("cursor:2");
          expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        }
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(jump)).toEqual({ _tag: "noop" });
        expect(views).toEqual(outcome === "deleted" ? ["conversation"] : ["conversation", null]);
      }),
  );

  it.effect(
    "does not let a stale load clobber a newer load after a same-cursor reconnect snapshot",
    () =>
      Effect.gen(function* () {
        const firstGate = yield* Deferred.make<void>();
        const secondGate = yield* Deferred.make<void>();
        let call = 0;
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request) =>
            Effect.gen(function* () {
              const current = ++call;
              if (current === 1) {
                yield* Deferred.await(firstGate);
                return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
              }
              yield* Deferred.await(secondGate);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  items: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                }),
              );
            }),
          ),
        });
        const sendSameCursorSnapshot = () =>
          Queue.offer(harness.inputs, {
            ...snapshot(BASE_PROJECTION, 14),
            historyCursor: "same-cursor",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 47,
          });
        yield* sendSameCursorSnapshot();
        yield* awaitThreadState(
          harness.observed,
          (state) => state.history.historyCursor === "same-cursor",
        );

        const first = yield* harness.loadEarlier().pipe(Effect.forkScoped);
        yield* awaitThreadState(harness.observed, (state) => state.history.loading);
        // Reconnect sends the same bounded snapshot (same cursor), clearing loading.
        yield* sendSameCursorSnapshot();
        yield* awaitThreadState(harness.observed, (state) => !state.history.loading);

        const second = yield* harness.loadEarlier().pipe(Effect.forkScoped);
        yield* awaitThreadState(harness.observed, (state) => state.history.loading);

        // The first load fails on the old connection while the second load is still running.
        yield* Deferred.succeed(firstGate, undefined);
        expect(yield* Fiber.join(first)).toEqual({ _tag: "noop" });

        const mid = yield* SubscriptionRef.get(harness.threadState);
        expect(mid.history.loading).toBe(true);
        expect(mid.history.error).toBeNull();

        yield* Deferred.succeed(secondGate, undefined);
        expect(yield* Fiber.join(second)).toEqual({ _tag: "loaded" });
        const final = yield* SubscriptionRef.get(harness.threadState);
        expect(final.history.loading).toBe(false);
        expect(final.history.hasMoreHistory).toBe(false);
      }),
  );

  it.effect(
    "does not resurrect items from an earlier page when an undo arrives before the batch merges",
    () =>
      Effect.gen(function* () {
        const at = "2026-06-20T00:00:00.000Z";
        const occurredAt = DateTime.makeUnsafe(at);
        const undoneRunId = RunId.make("run:undone");
        const keptRunId = RunId.make("run:kept");
        const secondStarted = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          historyHttpClient: HttpClient.make((request, url) =>
            Effect.gen(function* () {
              const cursor = url.searchParams.get("cursor");
              if (cursor === "2") {
                yield* Deferred.succeed(secondStarted, undefined);
                yield* Deferred.await(releaseSecond);
              }
              const ordinal = Number(cursor);
              const runId = ordinal === 3 ? undoneRunId : keptRunId;
              const id = `item:${ordinal}`;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  snapshotSequence: 14,
                  includesActivity: true,
                  items: [
                    {
                      position: 0,
                      visibility: "local",
                      sourceThreadId: THREAD_ID,
                      sourceItemId: id,
                      item: {
                        id,
                        threadId: THREAD_ID,
                        runId,
                        nodeId: null,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal,
                        status: "completed",
                        title: null,
                        startedAt: at,
                        completedAt: at,
                        updatedAt: at,
                        type: "assistant_message",
                        messageId: `message:${ordinal}`,
                        text: `Reply ${ordinal}`,
                        streaming: false,
                      },
                    },
                  ],
                  nextCursor: ordinal > 2 ? String(ordinal - 1) : null,
                  hasMoreHistory: ordinal > 2,
                }),
              );
            }),
          ),
        });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, 14),
          historyCursor: "3",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 4,
        });
        yield* awaitThreadState(harness.observed, (state) => state.history.historyCursor === "3");

        const loading = yield* harness.loadEarlier("message:2").pipe(Effect.forkScoped);
        yield* Deferred.await(secondStarted);
        // Undo arrives over the socket after page 3 was fetched and before the batch merges.
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: 15,
          event: {
            id: EventId.make("event-undo-15"),
            type: "run.updated",
            threadId: THREAD_ID,
            occurredAt,
            payload: {
              id: undoneRunId,
              threadId: THREAD_ID,
              ordinal: 3,
              providerInstanceId: "codex" as never,
              modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make("message:3"),
              rootNodeId: "node:3" as never,
              activeAttemptId: null,
              status: "rolled_back",
              requestedAt: occurredAt,
              startedAt: occurredAt,
              completedAt: occurredAt,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 15);
        yield* Deferred.succeed(releaseSecond, undefined);
        expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });

        const data = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
        expect(data.visibleTurnItems.map((row) => row.sourceItemId)).toEqual(["item:2"]);
      }),
  );

  it.effect.each([
    { ending: "stays away", rows: ["kept", "notice"] },
    { ending: "comes back during the same load", rows: ["kept", "notice", "moved"] },
  ])("an older page shows a moved subagent only where it is now: $ending", ({ ending, rows }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const base = {
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        title: null,
        startedAt: v2Now,
        completedAt: v2Now,
        updatedAt: v2Now,
      };
      const cards = ["kept", "moved"].map((id, position) => ({
        position,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: id,
        item: {
          ...base,
          id,
          ordinal: position + 1,
          type: "subagent",
          subagentId: id,
          origin: "app_owned",
          driver: "codex",
          providerInstanceId: "codex",
          childThreadId: null,
          prompt: "Check",
          result: "Done",
        },
      }));
      const harness = yield* makeHarness({
        historyHttpClient: HttpClient.make((request) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                snapshotSequence: 14,
                items: cards,
                nextCursor: null,
                hasMoreHistory: false,
              }),
            );
          }),
        ),
      });
      yield* Queue.offer(harness.inputs, {
        ...snapshot(BASE_PROJECTION, 14),
        historyCursor: "earlier",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 3,
      });
      yield* awaitThreadState(
        harness.observed,
        (state) => state.history.historyCursor === "earlier",
      );
      const load = yield* harness.loadEarlier().pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 15,
        event: {
          type: "turn-item.updated",
          threadId: THREAD_ID,
          id: EventId.make("move"),
          occurredAt: v2Now,
          payload: {
            ...base,
            id: TurnItemId.make("notice"),
            ordinal: 4,
            type: "system_notice",
            message: "Moved one subagent.",
            movedSubagents: {
              threadId: ThreadId.make("new-lead"),
              taskIds: [NodeId.make("moved")],
            },
          },
        },
      });
      yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 15);
      if (ending !== "stays away") {
        yield* Queue.offer(harness.inputs, {
          kind: "event",
          sequence: 16,
          event: {
            type: "turn-item.updated",
            threadId: THREAD_ID,
            id: EventId.make("return"),
            occurredAt: v2Now,
            payload: { ...cards[1]!.item, ordinal: 5 } as never,
          },
        });
        yield* awaitThreadState(harness.observed, (state) => state.appliedSequence === 16);
      }
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(load)).toEqual({ _tag: "loaded" });
      const data = Option.getOrThrow((yield* SubscriptionRef.get(harness.threadState)).data);
      expect(data.visibleTurnItems.map((row) => row.sourceItemId)).toEqual(rows);
      expect(data.turnItems.filter((item) => item.id === "moved")).toHaveLength(rows.length - 2);
    }),
  );

  it.effect("restores compact socket snapshot turnItems before reducing and caching", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const command = (id: string, ordinal: number, threadId = THREAD_ID) =>
        ({
          id: TurnItemId.make(id),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed" as const,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type: "command_execution" as const,
          input: id,
          output: id,
          exitCode: 0,
        }) satisfies OrchestrationV2TurnItem;
      const parentThread = ThreadId.make("thread:compact-parent");
      const inherited = command("parent-item", 1, parentThread);
      const local = [command("local-1", 1), command("local-2", 2)];
      const retainedRequest = {
        ...command("retained-request", 0),
        type: "run_interrupt_request" as const,
        message: "Stop",
      } as unknown as OrchestrationV2TurnItem;
      const visibleTurnItems = [
        {
          position: 0,
          visibility: "inherited" as const,
          sourceThreadId: parentThread,
          sourceItemId: inherited.id,
          item: inherited,
        },
        ...local.map((item, index) => ({
          position: index + 1,
          visibility: "local" as const,
          sourceThreadId: THREAD_ID,
          sourceItemId: item.id,
          item,
        })),
      ];
      const harness = yield* makeHarness();
      yield* Queue.offer(harness.inputs, {
        kind: "snapshot",
        snapshotSequence: 5,
        // Only the dependency that is not a visible local row is on the wire.
        projection: { ...BASE_PROJECTION, turnItems: [retainedRequest], visibleTurnItems },
        historyCursor: "compact-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 2,
        turnItemsOmitLocalVisible: true,
      });

      const seeded = yield* awaitThreadState(
        harness.observed,
        (value) => value.history.historyCursor === "compact-cursor",
      );
      expect(Option.getOrThrow(seeded.data).turnItems).toEqual([...local, retainedRequest]);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
      expect(yield* Ref.get(harness.lastAcceptCompactTurnItems)).toBe(true);

      // Live updates reduce against the restored list, not the compact one.
      const updated = { ...local[1]!, output: "updated", ordinal: 2 };
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 6,
        event: {
          id: EventId.make("event-compact-update"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: at,
          payload: updated,
        },
      });
      const live = yield* awaitThreadState(harness.observed, (value) =>
        Option.exists(value.data, (data) =>
          data.turnItems.some(
            (item) => item.type === "command_execution" && item.output === "updated",
          ),
        ),
      );
      expect(Option.getOrThrow(live.data).turnItems.map((item) => String(item.id))).toEqual([
        "local-1",
        "local-2",
        "retained-request",
      ]);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(saved?.projection.turnItems.map((item) => String(item.id))).toEqual([
        "local-1",
        "local-2",
        "retained-request",
      ]);
      expect(saved && "turnItemsOmitLocalVisible" in saved).toBe(false);
    }),
  );

  it.effect("loads a cold snapshot while initial config is still pending", () =>
    Effect.gen(function* () {
      const config = yield* Deferred.make<never>();
      const loaded = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        initialConfig: Deferred.await(config),
        onSnapshotLoad: Deferred.succeed(loaded, undefined).pipe(Effect.asVoid),
      });
      yield* Deferred.await(loaded);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(1);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(0);
    }),
  );

  it.effect("reloads a warm cache that holds a pending question without its item", () =>
    Effect.gen(function* () {
      const requestId = RuntimeRequestId.make("hidden-question");
      const questionItem = {
        id: TurnItemId.make("hidden-question-item"),
        threadId: BASE_PROJECTION.thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "waiting",
        title: null,
        startedAt: BASE_PROJECTION.updatedAt,
        completedAt: null,
        updatedAt: BASE_PROJECTION.updatedAt,
        type: "user_input_request",
        requestId,
        questions: [{ id: "q1", header: "Post", question: "Post it?", options: [] }],
      } as unknown as OrchestrationV2ThreadProjection["turnItems"][number];
      const cached: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        runtimeRequests: [
          {
            id: requestId,
            nodeId: null,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: BASE_PROJECTION.updatedAt,
            resolvedAt: null,
          },
        ] as unknown as OrchestrationV2ThreadProjection["runtimeRequests"],
      };
      const fresh = { ...cached, turnItems: [questionItem] };
      const harness = yield* makeHarness({
        cached,
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: CACHED_SNAPSHOT_SEQUENCE + 5, projection: fresh },
        },
      });

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) &&
          value.data.value.turnItems.some((item) => item.id === questionItem.id),
      );

      expect(Option.getOrThrow(state.data).turnItems).toContainEqual(questionItem);
      expect(yield* Ref.get(harness.loaderCalls)).toBeGreaterThanOrEqual(1);
      yield* awaitThreadState(harness.observed, (value) => value.status === "live").pipe(
        Effect.timeoutOption("1 second"),
      );
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 5);
    }),
  );

  it.effect("seeds the thread from the HTTP snapshot and resumes live events", () =>
    Effect.gen(function* () {
      const httpProjection: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        thread: { ...BASE_PROJECTION.thread, title: "HTTP title" },
      };
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 1, projection: httpProjection },
        },
      });
      // No socket snapshot is pushed; only a live event arrives over the socket.
      // It can only be applied if the HTTP snapshot already seeded the thread.
      yield* Queue.offer(harness.inputs, titleUpdated("Live title", 2));

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live title",
      );

      expect(Option.getOrThrow(state.data).thread.title).toBe("Live title");
      // Cold cache: the full snapshot was loaded over HTTP and the socket
      // resumed from that snapshot's sequence.
      expect(yield* Ref.get(harness.loaderCalls)).toBeGreaterThanOrEqual(1);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(1);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
    }),
  );

  it.effect("installs bounded snapshot history meta and resumes via afterSequence", () =>
    Effect.gen(function* () {
      const httpProjection: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        thread: { ...BASE_PROJECTION.thread, title: "Bounded title" },
      };
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 11, projection: httpProjection },
          history: {
            historyCursor: "opaque-cursor",
            hasMoreHistory: true,
          },
        },
      });
      yield* Queue.offer(harness.inputs, titleUpdated("Live after bounded", 12));

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live after bounded" &&
          value.history.hasMoreHistory,
      );

      expect(state.appliedSequence).toBe(12);
      expect(state.history).toMatchObject({
        historyCursor: "opaque-cursor",
        hasMoreHistory: true,
        loading: false,
        error: null,
        expanded: false,
      });
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(11);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
      // Bounded HTTP success must not require a socket snapshot frame.
      expect(Option.getOrThrow(state.data).thread.title).toBe("Live after bounded");
    }),
  );

  it.effect("persists progressive history meta with a settled bounded snapshot", () =>
    Effect.gen(function* () {
      const httpProjection: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        thread: { ...BASE_PROJECTION.thread, title: "Bounded cache title" },
      };
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 4, projection: httpProjection },
          history: {
            historyCursor: "cursor-oldest",
            hasMoreHistory: true,
          },
        },
      });
      // Bounded install alone (settled) must enqueue progressive meta with the
      // projection. Never persist the partial window as a complete full snapshot.
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Bounded cache title" &&
          value.history.historyCursor === "cursor-oldest",
      );
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;

      const savedAll = yield* Ref.get(harness.savedThreads);
      expect(savedAll.length).toBeGreaterThanOrEqual(1);
      const first = savedAll[0];
      expect(first?.snapshotSequence).toBe(4);
      expect(first?.projection.thread.title).toBe("Bounded cache title");
      expect(first?.historyCursor).toBe("cursor-oldest");
      expect(first?.hasMoreHistory).toBe(true);
      // No earlier complete-looking entry without progressive meta.
      expect(
        savedAll.some(
          (entry) =>
            entry.projection.thread.title === "Bounded cache title" &&
            entry.historyCursor === undefined &&
            entry.hasMoreHistory === undefined,
        ),
      ).toBe(false);

      // A later live update still carries the progressive cursor.
      yield* Queue.offer(harness.inputs, titleUpdated("Settled bounded", 5));
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Settled bounded",
      );
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;

      const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(saved?.snapshotSequence).toBe(5);
      expect(saved?.projection.thread.title).toBe("Settled bounded");
      expect(saved?.historyCursor).toBe("cursor-oldest");
      expect(saved?.hasMoreHistory).toBe(true);
    }),
  );

  it.effect.each([1, 3])(
    "requests the configured %s-turn mobile window and persists it as partial history",
    (limit) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ snapshotUserTurnLimit: limit });
        yield* Queue.offer(harness.inputs, {
          ...snapshot(BASE_PROJECTION, 4),
          historyCursor: "older-turns-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 3,
        });
        yield* awaitThreadState(
          harness.observed,
          (value) => value.history.historyCursor === "older-turns-cursor",
        );
        expect(yield* Ref.get(harness.lastSnapshotUserTurnLimit)).toBe(limit);
        yield* TestClock.adjust("500 millis");
        yield* Effect.yieldNow;
        expect((yield* Ref.get(harness.savedThreads)).at(-1)).toMatchObject({
          snapshotSequence: 4,
          historyCursor: "older-turns-cursor",
          hasMoreHistory: true,
        });
      }),
  );

  it.effect("warm resume restores progressive history meta and skips HTTP", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Cached bounded" },
        },
        cachedHistory: {
          historyCursor: "warm-cursor",
          hasMoreHistory: true,
        },
      });

      // Apply a live event so the subscription is known to have resumed from cache.
      yield* Queue.offer(
        harness.inputs,
        titleUpdated("Cached bounded live", CACHED_SNAPSHOT_SEQUENCE + 1),
      );
      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Cached bounded live" &&
          value.history.hasMoreHistory,
      );

      expect(state.history).toMatchObject({
        historyCursor: "warm-cursor",
        hasMoreHistory: true,
        expanded: false,
      });
      // Warm progressive cache must not re-download; resume via afterSequence.
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBe(true);
    }),
  );

  it.effect("legacy warm cache without history meta stays complete (no false load-earlier)", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));
      expect(state.history).toMatchObject({
        historyCursor: null,
        hasMoreHistory: false,
        expanded: false,
      });
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
      expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBeUndefined();
    }),
  );

  it.effect.each(["disk", "retained"] as const)(
    "retains paging support through a complete bounded %s cache",
    (cacheKind) =>
      Effect.gen(function* () {
        const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
          snapshot: undefined,
          owner: undefined,
        };
        const cold = yield* Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              resumeCache,
              httpSnapshot: {
                _tag: "present",
                snapshot: { snapshotSequence: 4, projection: BASE_PROJECTION },
                history: {
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: null,
                },
              },
            });
            yield* Queue.offer(harness.inputs, titleUpdated("Complete bounded", 5));
            yield* awaitThreadState(
              harness.observed,
              (value) =>
                value.status === "live" &&
                Option.isSome(value.data) &&
                value.data.value.thread.title === "Complete bounded",
            );
            return harness;
          }),
        );
        const saved = (yield* Ref.get(cold.savedThreads)).at(-1);
        expect(saved).toMatchObject({
          snapshotSequence: 5,
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        });

        const warm = yield* makeHarness(
          cacheKind === "retained"
            ? { resumeCache }
            : { loadCached: Effect.succeed(Option.some(saved!)) },
        );
        // The thread may have grown past the replay budget while closed. Its
        // warm subscription must still allow the server to bound that fallback.
        yield* Queue.offer(warm.inputs, titleUpdated("Grown while closed", 200));
        yield* awaitThreadState(
          warm.observed,
          (value) =>
            value.status === "live" &&
            Option.isSome(value.data) &&
            value.data.value.thread.title === "Grown while closed",
        );
        expect(yield* Ref.get(warm.loaderCalls)).toBe(0);
        expect(yield* Ref.get(warm.lastSubscribeAfterSequence)).toBe(5);
        expect(yield* Ref.get(warm.lastAcceptBoundedSnapshot)).toBe(true);
      }),
  );

  it.effect.each(["no-http", "no-controller"] as const)(
    "does not negotiate bounded fallbacks with %s",
    (historyPaging) =>
      Effect.gen(function* () {
        for (const source of ["cache", "http"] as const) {
          const history = {
            historyCursor: "known-paging-cursor",
            hasMoreHistory: true,
          };
          const harness = yield* makeHarness({
            historyPaging,
            ...(source === "cache"
              ? { cached: BASE_PROJECTION, cachedHistory: history }
              : {
                  httpSnapshot: {
                    _tag: "present" as const,
                    snapshot: { snapshotSequence: 4, projection: BASE_PROJECTION },
                    history,
                  },
                }),
          });
          yield* Queue.offer(harness.inputs, titleUpdated("Paging unavailable", 10));
          yield* awaitThreadState(
            harness.observed,
            (value) =>
              value.status === "live" &&
              Option.isSome(value.data) &&
              value.data.value.thread.title === "Paging unavailable",
          );
          expect(yield* Ref.get(harness.lastAcceptBoundedSnapshot)).toBeUndefined();
        }
      }),
  );

  it.effect("socket snapshot clears progressive history meta left from a bounded window", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Warm progressive" },
        },
        cachedHistory: {
          historyCursor: "stale-cursor",
          hasMoreHistory: true,
        },
      });

      yield* Queue.offer(
        harness.inputs,
        snapshot(
          {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Full socket snapshot" },
          },
          CACHED_SNAPSHOT_SEQUENCE + 1,
        ),
      );

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Full socket snapshot" &&
          value.history.historyCursor === null &&
          value.history.hasMoreHistory === false,
      );

      expect(state.history).toMatchObject({
        historyCursor: null,
        hasMoreHistory: false,
        expanded: false,
        loading: false,
        error: null,
      });

      // Settled full snapshot persistence must not keep the stale cursor.
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const saved = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(saved?.projection.thread.title).toBe("Full socket snapshot");
      expect(saved?.historyCursor).toBeNull();
      expect(saved?.hasMoreHistory).toBe(false);
    }),
  );

  it.effect("bounded socket fallback replaces progressive history meta during resume", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Warm progressive" },
        },
        cachedHistory: {
          historyCursor: "stale-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 3,
        },
      });

      yield* Queue.offer(harness.inputs, {
        ...snapshot(
          {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "Bounded resume fallback" },
          },
          CACHED_SNAPSHOT_SEQUENCE + 1,
        ),
        historyCursor: "replacement-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 9,
      });

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.getOrNull(value.data)?.thread.title === "Bounded resume fallback" &&
          value.history.historyCursor === "replacement-cursor",
      );

      expect(state.history).toMatchObject({
        historyCursor: "replacement-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 9,
        expanded: false,
        loading: false,
        error: null,
      });
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE);
    }),
  );

  it.effect("live events preserve progressive history meta under atomic setThread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            snapshotSequence: 8,
            projection: {
              ...BASE_PROJECTION,
              thread: { ...BASE_PROJECTION.thread, title: "Bounded seed" },
            },
          },
          history: {
            historyCursor: "keep-me",
            hasMoreHistory: true,
          },
        },
      });

      yield* Queue.offer(harness.inputs, titleUpdated("Live preserves meta", 9));
      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live preserves meta",
      );

      expect(state.history).toMatchObject({
        historyCursor: "keep-me",
        hasMoreHistory: true,
        expanded: false,
      });
    }),
  );

  it.effect("bounded HTTP install sets projection and progressive meta atomically", () =>
    Effect.gen(function* () {
      // One setThread with explicit history (not applyItem reset + later meta).
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            snapshotSequence: 2,
            projection: {
              ...BASE_PROJECTION,
              thread: { ...BASE_PROJECTION.thread, title: "Bounded atomic install" },
            },
          },
          history: {
            historyCursor: "post-install-cursor",
            hasMoreHistory: true,
          },
        },
      });

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Bounded atomic install" &&
          value.history.historyCursor === "post-install-cursor" &&
          value.history.hasMoreHistory === true,
      );

      expect(state.history).toMatchObject({
        historyCursor: "post-install-cursor",
        hasMoreHistory: true,
        loading: false,
        error: null,
        expanded: false,
      });
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(2);
    }),
  );

  it.effect("dropped partial-timeline turn item is a true applyItem no-op", () =>
    Effect.gen(function* () {
      const recent = {
        id: TurnItemId.make("item-window"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
        status: "completed" as const,
        title: null,
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        type: "command_execution" as const,
        input: "pwd",
        output: "ok",
        exitCode: 0,
      } satisfies OrchestrationV2TurnItem;
      const recentRow = {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: THREAD_ID,
        sourceItemId: recent.id,
        item: recent,
      };
      const boundedProjection: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        thread: { ...BASE_PROJECTION.thread, title: "Partial noop" },
        turnItems: [recent],
        visibleTurnItems: [recentRow],
      };
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            snapshotSequence: 5,
            projection: boundedProjection,
            latestLocalTurnOrdinal: 10,
          },
          history: {
            historyCursor: "partial-cursor",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 10,
          },
        },
      });

      const seeded = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Partial noop" &&
          value.history.historyCursor === "partial-cursor",
      );
      const seededProjection = Option.getOrThrow(seeded.data);
      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const savedBefore = (yield* Ref.get(harness.savedThreads)).length;

      const older = {
        ...recent,
        id: TurnItemId.make("item-old-outside"),
        ordinal: 3,
        output: "must-not-append",
      } satisfies OrchestrationV2TurnItem;
      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 6,
        event: {
          id: EventId.make("event-old-partial"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
          payload: older,
        },
      });

      // Allow the event to be processed without requiring a state transition.
      for (let attempt = 0; attempt < 30; attempt += 1) {
        yield* Effect.yieldNow;
      }
      // Drive a later unrelated title update so we know the stream continued.
      yield* Queue.offer(harness.inputs, titleUpdated("After dropped event", 7));
      const after = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "After dropped event",
      );

      // The dropped event must not have appended the old item.
      expect(Option.getOrThrow(after.data).turnItems.map((item) => String(item.id))).toEqual([
        String(recent.id),
      ]);
      // Watermark unchanged (only advanced on successful newer turn-item applies).
      expect(after.history.latestLocalTurnOrdinal).toBe(10);
      // No persistence enqueue from the dropped event itself.
      const savedAfterDrop = (yield* Ref.get(harness.savedThreads)).length;
      expect(savedAfterDrop).toBe(savedBefore);
      // Seeded projection reference path: event path kept partial meta intact.
      expect(after.history.historyCursor).toBe("partial-cursor");
      expect(after.history.hasMoreHistory).toBe(true);
      // Title event applied; drop itself did not clear progressive meta.
      expect(seededProjection.turnItems.map((item) => String(item.id))).toEqual([
        String(recent.id),
      ]);
    }),
  );

  it.effect("installs and advances latestLocalTurnOrdinal for partial progressive windows", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: {
            snapshotSequence: 3,
            projection: {
              ...BASE_PROJECTION,
              thread: { ...BASE_PROJECTION.thread, title: "Watermark seed" },
            },
            latestLocalTurnOrdinal: 15,
          },
          history: {
            historyCursor: "wm-cursor",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 15,
          },
        },
      });

      const seeded = yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Watermark seed" &&
          value.history.latestLocalTurnOrdinal === 15,
      );
      expect(seeded.history.latestLocalTurnOrdinal).toBe(15);

      yield* TestClock.adjust("500 millis");
      yield* Effect.yieldNow;
      const savedSeed = (yield* Ref.get(harness.savedThreads)).at(-1);
      expect(savedSeed?.latestLocalTurnOrdinal).toBe(15);

      const newer = {
        id: TurnItemId.make("item-newer-live"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 22,
        status: "completed" as const,
        title: null,
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        type: "command_execution" as const,
        input: "echo newer",
        output: "newer",
        exitCode: 0,
      } satisfies OrchestrationV2TurnItem;

      yield* Queue.offer(harness.inputs, {
        kind: "event",
        sequence: 4,
        event: {
          id: EventId.make("event-newer-item"),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
          payload: newer,
        },
      });

      const advanced = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.history.latestLocalTurnOrdinal === 22 &&
          value.data.value.turnItems.some((item) => String(item.id) === String(newer.id)),
      );
      expect(advanced.history.latestLocalTurnOrdinal).toBe(22);
      expect(advanced.history.historyCursor).toBe("wm-cursor");
    }),
  );

  it.effect("warm resume restores latestLocalTurnOrdinal from progressive cache", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Warm watermark" },
        },
        cachedHistory: {
          historyCursor: "warm-wm-cursor",
          hasMoreHistory: true,
          latestLocalTurnOrdinal: 33,
        },
      });

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Warm watermark" &&
          value.history.latestLocalTurnOrdinal === 33,
      );
      expect(state.history).toMatchObject({
        historyCursor: "warm-wm-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 33,
        expanded: false,
      });
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
    }),
  );

  it.effect("shows a thread deleted only after every not-found recheck, then parks", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: { _tag: "missing" },
      });

      yield* settle;
      // The first answer alone is not a deletion: a new thread may not exist yet.
      expect((yield* Ref.get(harness.latest)).status).not.toBe("deleted");
      expect(yield* Ref.get(harness.loaderCalls)).toBe(1);

      yield* waitOutMissRechecks;
      const state = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "deleted",
      );

      expect(Option.isNone(state.data)).toBe(true);
      expect(Option.isNone(state.error)).toBe(true);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(1 + MISS_RECHECKS);
      expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID]);
      expect(harness.removalCauses).toEqual(["miss"]);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(0);

      // Parked: no retries on its own, one plain check per new session.
      yield* TestClock.adjust("1 minute");
      yield* settle;
      expect(yield* Ref.get(harness.loaderCalls)).toBe(1 + MISS_RECHECKS);
      yield* harness.replaceSession;
      yield* settle;
      expect(yield* Ref.get(harness.loaderCalls)).toBe(2 + MISS_RECHECKS);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(0);
      expect(yield* Ref.get(harness.retryCount)).toBe(0);
      expect((yield* Ref.get(harness.latest)).status).toBe("deleted");
    }),
  );

  it.effect("loads a thread the server creates after its first not-found answer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshots: [{ _tag: "missing" }, { _tag: "missing" }, PRESENT_SNAPSHOT],
      });

      yield* waitOutMissRechecks;
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(3);
      expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(1);
    }),
  );

  it.effect("recovers a not-found thread on the next session once the server has it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshots: [
          ...Array.from({ length: 1 + MISS_RECHECKS }, () => ({ _tag: "missing" as const })),
          PRESENT_SNAPSHOT,
        ],
      });
      yield* waitOutMissRechecks;
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");

      yield* harness.replaceSession;
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));

      expect(state.status).not.toBe("deleted");
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(1);
    }),
  );

  it.effect("checks a not-found thread again when its creation is delivered", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshots: [
          ...Array.from({ length: 1 + MISS_RECHECKS }, () => ({ _tag: "missing" as const })),
          PRESENT_SNAPSHOT,
        ],
      });
      yield* waitOutMissRechecks;
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");

      recheckMissingThread(TARGET.environmentId, THREAD_ID);
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(2 + MISS_RECHECKS);
    }),
  );

  it.effect("shows a delivered thread loading, not deleted, while it is fetched again", () =>
    Effect.gen(function* () {
      const fetching = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const loads = yield* Ref.make(0);
      const harness = yield* makeHarness({
        httpSnapshots: [
          ...Array.from({ length: 1 + MISS_RECHECKS }, () => ({ _tag: "missing" as const })),
          PRESENT_SNAPSHOT,
        ],
        onSnapshotLoad: Ref.updateAndGet(loads, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 2 + MISS_RECHECKS
              ? Deferred.succeed(fetching, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          ),
        ),
      });
      yield* waitOutMissRechecks;
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");

      recheckMissingThread(TARGET.environmentId, THREAD_ID);
      yield* Deferred.await(fetching);
      expect((yield* Ref.get(harness.latest)).status).toBe("synchronizing");

      yield* Deferred.succeed(release, undefined);
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
    }),
  );

  it.effect("never shows deleted when the creation lands during the last recheck", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const harness = yield* makeHarness({
        httpSnapshots: [
          ...Array.from({ length: 1 + MISS_RECHECKS }, () => ({ _tag: "missing" as const })),
          PRESENT_SNAPSHOT,
        ],
      });
      // Every recheck but the last, then the creation's signal before the last answer.
      for (const delay of ["500 millis", "1 second", "2 seconds"] as const) {
        yield* settle;
        yield* TestClock.adjust(delay);
      }
      yield* settle;
      recheckMissingThread(TARGET.environmentId, THREAD_ID);
      yield* TestClock.adjust("4 seconds");
      yield* settle;

      const state = yield* Queue.take(harness.observed).pipe(
        Effect.tap((value) => Effect.sync(() => seen.push(value.status))),
        Effect.repeat({ until: (value) => Option.isSome(value.data) }),
      );
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(seen).not.toContain("deleted");
      expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
    }),
  );

  it.effect("ignores a recheck request for a thread a delete event removed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      const update = deleted();
      if (update.kind !== "event") return yield* Effect.die("Expected an event");
      yield* Queue.offer(harness.inputs, { ...update, sequence: 8 });
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
      const subscriptions = yield* Ref.get(harness.subscriptionCount);

      yield* TestClock.adjust("5 seconds");
      recheckMissingThread(TARGET.environmentId, THREAD_ID);
      yield* settle;

      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(subscriptions);
    }),
  );

  it.effect("drops the error of a failed look at a not-found chat once the chat loads", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshots: [
          ...Array.from({ length: 1 + MISS_RECHECKS }, () => ({ _tag: "missing" as const })),
          { _tag: "unavailable" },
          PRESENT_SNAPSHOT,
        ],
      });
      yield* waitOutMissRechecks;
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");

      yield* harness.replaceSession;
      yield* settle;
      yield* Queue.offer(harness.inputs, new Error("Chat not found."));
      yield* settle;
      yield* TestClock.adjust("1 second");
      const state = yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(Option.getOrNull(state.error)).toBeNull();
    }),
  );

  it.effect("checks a not-found thread again when it is opened again", () =>
    Effect.gen(function* () {
      const resumeCache: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]> = {
        snapshot: undefined,
        owner: undefined,
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* makeHarness({ httpSnapshot: { _tag: "missing" }, resumeCache });
          yield* waitOutMissRechecks;
          yield* awaitThreadState(first.observed, (value) => value.status === "deleted");
        }),
      );
      expect(resumeCache.snapshot?.deletedByMiss).toBe(true);

      const reopened = yield* makeHarness({ httpSnapshot: PRESENT_SNAPSHOT, resumeCache });
      const firstState = yield* Queue.take(reopened.observed);
      expect(firstState.status).not.toBe("deleted");
      const state = yield* awaitThreadState(reopened.observed, (value) =>
        Option.isSome(value.data),
      );
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(reopened.loaderCalls)).toBe(1);
    }),
  );

  it.effect("keeps a delete event final across new sessions", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      const update = deleted();
      if (update.kind !== "event") return yield* Effect.die("Expected an event");
      yield* Queue.offer(harness.inputs, { ...update, sequence: 8 });
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
      const subscriptions = yield* Ref.get(harness.subscriptionCount);

      yield* harness.replaceSession;
      yield* settle;

      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(subscriptions);
      expect((yield* Ref.get(harness.latest)).status).toBe("deleted");
    }),
  );

  it.effect("falls back to the socket when the HTTP snapshot is only unavailable", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        httpSnapshot: { _tag: "unavailable" },
      });

      yield* Queue.offer(
        harness.inputs,
        snapshot({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Socket title" },
        }),
      );

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Socket title",
      );

      expect(Option.getOrThrow(state.data).thread.title).toBe("Socket title");
      expect(yield* Ref.get(harness.loaderCalls)).toBeGreaterThanOrEqual(1);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(1);
      expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
    }),
  );

  it.effect("ignores replayed thread events at or below the snapshot sequence", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* Queue.offer(harness.inputs, titleUpdated("Replayed title", 1));
      yield* Queue.offer(harness.inputs, titleUpdated("Live title", 2));

      const state = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Live title",
      );

      expect(Option.getOrThrow(state.data).thread.title).toBe("Live title");
    }),
  );

  it.effect("does not recreate a deleted cache from a queued save or finalizer", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const harness = yield* makeHarness().pipe(Effect.provideService(Scope.Scope, scope));
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      yield* TestClock.adjust("500 millis");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);

      yield* Queue.offer(harness.inputs, titleUpdated("Queued before deletion"));
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) && value.data.value.thread.title === "Queued before deletion",
      );
      yield* Queue.offer(harness.inputs, deleted());
      const state = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "deleted",
      );
      expect(Option.isNone(state.data)).toBe(true);
      expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID]);

      yield* TestClock.adjust("10 seconds");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(1);
    }),
  );

  it.effect("takes back a cache copy whose save was running when the thread was deleted", () =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        saveThread: () =>
          Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      yield* TestClock.adjust("500 millis");
      yield* Deferred.await(writing);

      yield* Queue.offer(harness.inputs, deleted());
      yield* awaitThreadState(harness.observed, (value) => value.status === "deleted");
      expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID]);

      yield* Deferred.succeed(release, undefined);
      yield* settle;
      expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID, THREAD_ID]);
    }),
  );

  it.effect("leaves Working when the server resends the thread after the client fell behind", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const run = {
        id: RunId.make("run-burst"),
        threadId: THREAD_ID,
        ordinal: 1,
        providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
        modelSelection: BASE_PROJECTION.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message-burst"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: v2Now,
        startedAt: v2Now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* Queue.offer(harness.inputs, snapshot({ ...BASE_PROJECTION, runs: [run] }, 4));
      yield* Queue.offer(harness.inputs, titleUpdated("Mid burst", 5));
      yield* awaitThreadState(
        harness.observed,
        (value) => Option.isSome(value.data) && value.data.value.thread.title === "Mid burst",
      );

      // The server dropped the tail it could not deliver (the run's completion among it)
      // and resent the thread on the same subscription, then kept streaming.
      yield* Queue.offer(
        harness.inputs,
        snapshot(
          {
            ...BASE_PROJECTION,
            thread: { ...BASE_PROJECTION.thread, title: "After burst" },
            runs: [{ ...run, status: "completed", completedAt: v2Now }],
          },
          1_500,
        ),
      );
      yield* Queue.offer(harness.inputs, titleUpdated("Live again", 1_501));
      const caughtUp = yield* awaitThreadState(
        harness.observed,
        (value) => Option.isSome(value.data) && value.data.value.thread.title === "Live again",
      );

      expect(caughtUp.status).toBe("live");
      expect(Option.isNone(caughtUp.error)).toBe(true);
      expect(Option.getOrThrow(caughtUp.data).runs.map((entry) => entry.status)).toEqual([
        "completed",
      ]);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(1);
    }),
  );

  it.effect("caches a running thread once when its view closes, not on each update", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const harness = yield* makeHarness().pipe(Effect.provideService(Scope.Scope, scope));
      const running: OrchestrationV2ThreadProjection = {
        ...BASE_PROJECTION,
        runs: [
          {
            id: RunId.make("run-running"),
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: BASE_PROJECTION.thread.providerInstanceId,
            modelSelection: BASE_PROJECTION.thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message-running"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: v2Now,
            startedAt: v2Now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
      };
      yield* Queue.offer(harness.inputs, snapshot(running, 4));
      yield* Queue.offer(harness.inputs, titleUpdated("Streaming update", 5));
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          Option.isSome(value.data) && value.data.value.thread.title === "Streaming update",
      );
      yield* TestClock.adjust("10 seconds");
      expect(yield* Ref.get(harness.savedThreads)).toHaveLength(0);

      yield* Scope.close(scope, Exit.void);
      const saved = yield* Ref.get(harness.savedThreads);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.snapshotSequence).toBe(5);
      expect(saved[0]?.projection.thread.title).toBe("Streaming update");
      expect(saved[0]?.projection.runs[0]?.status).toBe("running");
    }),
  );

  it.effect("preserves data after a domain failure and resumes on a replacement session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* Queue.offer(harness.inputs, new Error("stream failed"));

      const state = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );

      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(Option.getOrThrow(state.error)).toBe("stream failed");
      expect(yield* Ref.get(harness.retryCount)).toBe(0);

      yield* harness.replaceSession;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 2) {
          break;
        }
        yield* Effect.yieldNow;
      }
      yield* Queue.offer(
        harness.inputs,
        snapshot({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Recovered thread" },
        }),
      );
      const recovered = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Recovered thread",
      );

      expect(Option.isNone(recovered.error)).toBe(true);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
    }),
  );

  it.effect("recovers from a transient domain failure without replacing the session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Queue.offer(harness.inputs, new Error("thread not found yet"));

      const failed = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );
      expect(Option.getOrThrow(failed.error)).toBe("thread not found yet");
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(1);

      yield* TestClock.adjust("250 millis");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 2) {
          break;
        }
        yield* Effect.yieldNow;
      }
      yield* Queue.offer(
        harness.inputs,
        snapshot({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Materialized thread" },
        }),
      );

      const recovered = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Materialized thread",
      );

      expect(Option.isNone(recovered.error)).toBe(true);
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
      expect(yield* Ref.get(harness.retryCount)).toBe(0);
    }),
  );

  it.effect("keeps a failed page of older messages while a silent connection is checked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: BASE_PROJECTION,
        cachedHistory: { historyCursor: "older", hasMoreHistory: true },
        prepared: null,
      });
      const live = {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected" as const,
        generation: 1,
      };
      yield* SubscriptionRef.set(harness.supervisorState, live);
      yield* awaitThreadState(harness.observed, (state) => state.history.historyCursor === "older");
      expect(yield* harness.loadEarlier()).toMatchObject({ _tag: "error" });
      yield* awaitThreadState(harness.observed, (state) => state.history.error !== null);
      yield* SubscriptionRef.set(harness.supervisorState, { ...live, checking: true });
      yield* TestClock.adjust("1 second");
      expect((yield* Ref.get(harness.latest)).history.error).not.toBeNull();
    }),
  );

  it.effect("lets go of a failed page of older messages once the computer is back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        cached: BASE_PROJECTION,
        cachedHistory: { historyCursor: "older", hasMoreHistory: true },
        prepared: null,
      });
      const setPhase = (phase: SupervisorConnectionState["phase"]) =>
        SubscriptionRef.set<SupervisorConnectionState>(harness.supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase,
        });
      yield* setPhase("connecting");
      yield* awaitThreadState(harness.observed, (state) => state.history.historyCursor === "older");
      expect(yield* harness.loadEarlier()).toMatchObject({ _tag: "error" });
      yield* awaitThreadState(harness.observed, (state) => state.history.error !== null);

      yield* setPhase("connected");
      const state = yield* awaitThreadState(
        harness.observed,
        (state) => state.history.error === null,
      );
      expect(state.history).toMatchObject({
        historyCursor: "older",
        hasMoreHistory: true,
        loading: false,
      });
    }),
  );

  it.effect("ends the sync label when the marker lands while an older page waits its turn", () =>
    Effect.gen(function* () {
      const stuck: number[] = [];
      // Lets the marker and the page meet at every point of either one's way.
      for (let step = 0; step < 20; step += 1) {
        yield* Effect.gen(function* () {
          const requested = yield* Deferred.make<void>();
          const answer = yield* Deferred.make<void>();
          const harness = yield* makeHarness({
            completionMarker: true,
            historyHttpClient: HttpClient.make((request) =>
              Deferred.succeed(requested, undefined).pipe(
                Effect.andThen(Deferred.await(answer)),
                Effect.as(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      snapshotSequence: 14,
                      items: [],
                      nextCursor: null,
                      hasMoreHistory: false,
                    }),
                  ),
                ),
              ),
            ),
          });
          yield* Queue.offer(harness.inputs, {
            ...snapshot(BASE_PROJECTION, 14),
            historyCursor: "older-cursor",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 47,
          });
          yield* awaitThreadState(harness.observed, (state) => state.history.hasMoreHistory);
          expect((yield* SubscriptionRef.get(harness.threadState)).status).toBe("synchronizing");

          const loading = yield* harness.loadEarlier().pipe(Effect.forkScoped);
          yield* Deferred.await(requested);
          yield* Deferred.succeed(answer, undefined);
          for (let count = 0; count < step; count += 1) yield* Effect.yieldNow;
          yield* Queue.offer(harness.inputs, synchronized());
          expect(yield* Fiber.join(loading)).toEqual({ _tag: "loaded" });
          yield* settle;
          yield* settle;
          if ((yield* SubscriptionRef.get(harness.threadState)).status !== "live") stuck.push(step);
        }).pipe(Effect.scoped);
      }
      expect(stuck).toEqual([]);
    }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 8)),
  );

  it.effect("does not overwrite a live snapshot when the supervisor becomes ready", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION });
      yield* SubscriptionRef.set(harness.supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Queue.offer(harness.inputs, snapshot(BASE_PROJECTION));
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");

      yield* SubscriptionRef.set(harness.supervisorState, {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      for (let index = 0; index < 10; index += 1) {
        yield* Effect.yieldNow;
      }

      expect((yield* Ref.get(harness.latest)).status).toBe("live");
    }),
  );

  it.effect("resubscribes after a stream defect instead of staying blank", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ httpSnapshot: { _tag: "unavailable" } });
      yield* Queue.offer(harness.inputs, TEST_DEFECT);
      const failed = yield* awaitThreadState(harness.observed, (value) =>
        Option.isSome(value.error),
      );
      expect(Option.getOrThrow(failed.error)).toBe("Could not load the chat.");

      // The backoff starts after the error is shown, so step the clock until it resubscribes.
      const resubscribed = yield* TestClock.adjust("250 millis").pipe(
        Effect.andThen(Ref.get(harness.subscriptionCount)),
        Effect.repeat({ until: (count) => count >= 2, times: 20 }),
      );
      expect(resubscribed).toBe(2);

      yield* Queue.offer(
        harness.inputs,
        snapshot({
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Recovered thread" },
        }),
      );
      const recovered = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Recovered thread",
      );
      expect(Option.isNone(recovered.error)).toBe(true);

      // A defect right after a snapshot that applied waits longer, not 250 ms again.
      yield* Queue.offer(harness.inputs, TEST_DEFECT);
      yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));
      yield* TestClock.adjust("250 millis");
      yield* Effect.yieldNow;
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
      const again = yield* TestClock.adjust("250 millis").pipe(
        Effect.andThen(Ref.get(harness.subscriptionCount)),
        Effect.repeat({ until: (count) => count >= 3, times: 20 }),
      );
      expect(again).toBe(3);
    }),
  );

  it.effect("keeps replayed updates synchronizing until the completion marker arrives", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "synchronizing" && Option.isSome(value.data),
      );
      expect(yield* Ref.get(harness.lastRequestCompletionMarker)).toBe(true);

      yield* Queue.offer(
        harness.inputs,
        titleUpdated("Caught-up title", CACHED_SNAPSHOT_SEQUENCE + 1),
      );
      const catchingUp = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "synchronizing" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Caught-up title",
      );
      expect(catchingUp.status).toBe("synchronizing");

      yield* Queue.offer(harness.inputs, synchronized());
      const live = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "live" && Option.isSome(value.data),
      );
      expect(Option.getOrThrow(live.data).thread.title).toBe("Caught-up title");
    }),
  );

  it.effect("skips an unknown event type and resumes after it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      const unknown = (sequence: number): OrchestrationV2ThreadStreamItem => ({
        kind: "unknown-event",
        sequence,
        eventType: "run.from-a-future-server",
      });
      const occurredAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
      yield* Queue.offerAll(harness.inputs, [
        {
          kind: "event",
          sequence: CACHED_SNAPSHOT_SEQUENCE + 1,
          event: {
            id: EventId.make("event-message"),
            type: "message.updated",
            threadId: THREAD_ID,
            occurredAt,
            payload: {
              id: MessageId.make("message-before"),
              threadId: THREAD_ID,
              runId: null,
              nodeId: null,
              role: "assistant",
              text: "Before",
              streaming: false,
              attachments: [],
              createdBy: "agent",
              creationSource: "provider",
              createdAt: occurredAt,
              updatedAt: occurredAt,
            },
          },
        },
        unknown(CACHED_SNAPSHOT_SEQUENCE + 2),
        titleUpdated("After", CACHED_SNAPSHOT_SEQUENCE + 3),
        // A trailing unknown event must still advance the resume cursor.
        unknown(CACHED_SNAPSHOT_SEQUENCE + 4),
        synchronized(),
      ]);
      const live = yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "After",
      );
      expect(Option.isNone(live.error)).toBe(true);
      expect(Option.getOrThrow(live.data).messages.map((message) => message.text)).toEqual([
        "Before",
      ]);

      yield* harness.replaceSession;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 2) break;
        yield* Effect.yieldNow;
      }
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 4);
    }),
  );

  it.effect("resumes replacement sessions from the latest applied sequence", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      yield* Queue.offer(
        harness.inputs,
        titleUpdated("Latest title", CACHED_SNAPSHOT_SEQUENCE + 1),
      );
      yield* Queue.offer(harness.inputs, synchronized());
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Latest title",
      );

      yield* harness.replaceSession;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 2) break;
        yield* Effect.yieldNow;
      }

      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
      expect((yield* Ref.get(harness.latest)).status).toBe("synchronizing");
    }),
  );

  it.effect("resubscribes on app foreground from the latest applied sequence", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      yield* Queue.offer(
        harness.inputs,
        titleUpdated("Latest title", CACHED_SNAPSHOT_SEQUENCE + 1),
      );
      yield* Queue.offer(harness.inputs, synchronized());
      yield* awaitThreadState(
        harness.observed,
        (value) =>
          value.status === "live" &&
          Option.isSome(value.data) &&
          value.data.value.thread.title === "Latest title",
      );

      // Past the settle window after the subscription started.
      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(harness.wakeups, "application-active");
      const synchronizing = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "synchronizing" && Option.isSome(value.data),
      );
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 2) break;
        yield* Effect.yieldNow;
      }

      expect(synchronizing.status).toBe("synchronizing");
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
      expect(yield* Ref.get(harness.lastRequestCompletionMarker)).toBe(true);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);

      yield* Queue.offer(harness.inputs, synchronized());
      const live = yield* awaitThreadState(
        harness.observed,
        (value) => value.status === "live" && Option.isSome(value.data),
      );
      expect(Option.getOrThrow(live.data).thread.title).toBe("Latest title");

      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(harness.wakeups, "application-active-probe");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 3) break;
        yield* Effect.yieldNow;
      }
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(3);

      // A long resume keeps a session that answers its probe, so the thread
      // catches up on it from its cursor too.
      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(harness.wakeups, "application-active-reconnect");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 4) break;
        yield* Effect.yieldNow;
      }
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(4);
      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(harness.wakeups, "network-changed");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 5) break;
        yield* Effect.yieldNow;
      }
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(5);
      expect(yield* Ref.get(harness.lastSubscribeAfterSequence)).toBe(CACHED_SNAPSHOT_SEQUENCE + 1);
      expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
    }),
  );

  it.effect("ignores a foreground signal right after the subscription started", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      yield* Queue.offer(harness.inputs, synchronized());
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");

      // iOS reports the app active just after a cold launch connected: the
      // fresh subscription has nothing to catch up on, so it keeps running.
      yield* Queue.offer(harness.wakeups, "application-active");
      for (let attempt = 0; attempt < 100; attempt += 1) yield* Effect.yieldNow;
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(1);

      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(harness.wakeups, "application-active");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(harness.subscriptionCount)) >= 2) break;
        yield* Effect.yieldNow;
      }
      expect(yield* Ref.get(harness.subscriptionCount)).toBe(2);
    }),
  );

  it.effect(
    "keeps live thread status live when prewarming a speculative replacement and the live session wins (TH1)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitThreadState(harness.observed, (value) => value.status === "live");

        const spareSubscribed = yield* Deferred.make<void>();
        const spareInputs = yield* Queue.unbounded<TestThreadInput>();
        const spareClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
            Stream.fromEffect(Deferred.succeed(spareSubscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(spareInputs)),
            ),
        } as unknown as WsRpcProtocolClient;
        const spareSession = testSession(spareClient, { completionMarker: true });

        const statuses: string[] = [];
        yield* SubscriptionRef.changes(harness.threadState).pipe(
          Stream.runForEach((value) => Effect.sync(() => void statuses.push(value.status))),
          Effect.forkScoped({ startImmediately: true }),
        );

        // Speculative replacement prewarms on openingSession while live session is active.
        yield* SubscriptionRef.set(harness.openingSession, Option.some(spareSession));
        yield* Deferred.await(spareSubscribed);
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        // Live session wins probe -> openingSession clears; thread status must never have flipped.
        yield* SubscriptionRef.set(harness.openingSession, Option.none());
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        expect(statuses.every((status) => status === "live")).toBe(true);
        expect((yield* SubscriptionRef.get(harness.threadState)).status).toBe("live");
      }),
  );

  it.effect("drops the failure of the old connection once the prewarmed one takes over", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ cached: BASE_PROJECTION, completionMarker: true });
      yield* Queue.offer(harness.inputs, synchronized());
      yield* awaitThreadState(harness.observed, (value) => value.status === "live");
      yield* Queue.offer(harness.inputs, new Error("Could not read the chat"));
      yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.error));

      const spareSubscribed = yield* Deferred.make<void>();
      const spareInputs = yield* Queue.unbounded<TestThreadInput>();
      const spareClient = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
          Stream.fromEffect(Deferred.succeed(spareSubscribed, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(spareInputs)),
          ),
      } as unknown as WsRpcProtocolClient;
      const spareSession = testSession(spareClient, { completionMarker: true });
      yield* SubscriptionRef.set(harness.openingSession, Option.some(spareSession));
      yield* Deferred.await(spareSubscribed);
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some(spareSession));
      yield* SubscriptionRef.set(harness.openingSession, Option.none());
      // Nothing happened in the chat meanwhile, so only the marker follows.
      yield* Queue.offer(spareInputs, synchronized());

      for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
      const state = yield* SubscriptionRef.get(harness.threadState);
      expect(Option.isNone(state.error)).toBe(true);
      expect(state.status).toBe("live");
    }),
  );

  it.effect(
    "keeps live thread status live and skips HTTP loads when prewarming on the refresh/no-data branch",
    () =>
      Effect.gen(function* () {
        const requestId = RuntimeRequestId.make("pending-without-item");
        const liveWithMissingItem: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          runtimeRequests: [
            {
              id: requestId,
              nodeId: null,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: BASE_PROJECTION.updatedAt,
              resolvedAt: null,
            },
          ] as unknown as OrchestrationV2ThreadProjection["runtimeRequests"],
        };
        const harness = yield* makeHarness({
          httpSnapshot: {
            _tag: "present",
            snapshot: { snapshotSequence: 5, projection: liveWithMissingItem },
          },
          completionMarker: true,
        });
        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "live" && Option.isSome(value.data),
        );
        const loaderCallsBeforePrewarm = yield* Ref.get(harness.loaderCalls);

        const spareSubscribed = yield* Deferred.make<void>();
        const spareInputs = yield* Queue.unbounded<TestThreadInput>();
        const spareClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () =>
            Stream.fromEffect(Deferred.succeed(spareSubscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(spareInputs)),
            ),
        } as unknown as WsRpcProtocolClient;
        const spareSession = testSession(spareClient, { completionMarker: true });

        const statuses: string[] = [];
        yield* SubscriptionRef.changes(harness.threadState).pipe(
          Stream.runForEach((value) => Effect.sync(() => void statuses.push(value.status))),
          Effect.forkScoped({ startImmediately: true }),
        );

        // Speculative replacement enters the refreshSavedCopy branch while live session is active.
        yield* SubscriptionRef.set(harness.openingSession, Option.some(spareSession));
        yield* Deferred.await(spareSubscribed);
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        // Live session wins probe -> openingSession clears; status must stay live and no HTTP load fired.
        yield* SubscriptionRef.set(harness.openingSession, Option.none());
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        expect(statuses.every((status) => status === "live")).toBe(true);
        expect((yield* SubscriptionRef.get(harness.threadState)).status).toBe("live");
        expect(yield* Ref.get(harness.loaderCalls)).toBe(loaderCallsBeforePrewarm);
      }),
  );

  it.effect.each(["the live connection", "the first load", "a saved copy"] as const)(
    "a chat deleted long ago reads as deleted from %s",
    (source) =>
      Effect.gen(function* () {
        // The server keeps events for two days. After that it answers with the whole chat, marked.
        const deletedProjection: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, deletedAt: v2Now },
        };
        const harness = yield* makeHarness(
          source === "the live connection"
            ? { cached: BASE_PROJECTION, completionMarker: true }
            : {
                completionMarker: true,
                ...(source === "a saved copy" ? { cached: deletedProjection } : {}),
                httpSnapshot: {
                  _tag: "present",
                  snapshot: { snapshotSequence: 9, projection: deletedProjection },
                },
              },
        );
        if (source === "the live connection") {
          yield* Queue.offer(harness.inputs, snapshot(deletedProjection, 9));
        }
        yield* Queue.offer(harness.inputs, synchronized());

        yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "live" || value.status === "deleted",
        );
        const state = yield* SubscriptionRef.get(harness.threadState);
        expect(state.status).toBe("deleted");
        expect(Option.isNone(state.data)).toBe(true);
        expect(yield* Ref.get(harness.removedThreads)).toEqual([THREAD_ID]);
      }),
  );

  it.effect("a prewarmed connection resumes a chat that finished loading in the meantime", () =>
    Effect.gen(function* () {
      const loadGate = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 5, projection: BASE_PROJECTION },
        },
        onSnapshotLoad: Deferred.await(loadGate),
        completionMarker: true,
      });
      const spareConfig = yield* Deferred.make<never>();
      const spareInput = yield* Deferred.make<{ readonly afterSequence?: number }>();
      const spareClient = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
          readonly afterSequence?: number;
        }) =>
          Stream.fromEffect(Deferred.succeed(spareInput, input)).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        harness.openingSession,
        Option.some({
          ...testSession(spareClient, { completionMarker: true }),
          initialConfig: Deferred.await(spareConfig),
        }),
      );
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

      yield* Deferred.succeed(loadGate, undefined);
      yield* awaitThreadState(harness.observed, (value) => Option.isSome(value.data));
      yield* Deferred.succeed(spareConfig, { threadResumeCompletionMarker: true } as never);

      // A whole new snapshot would leave older rows, loaded in between, with their old text.
      expect((yield* Deferred.await(spareInput)).afterSequence).toBe(5);
    }),
  );

  it.effect(
    "holds a cold HTTP thread snapshot until initialConfig proves identity and drops it on mismatch",
    () =>
      Effect.gen(function* () {
        const identity = yield* Deferred.make<never, ConnectionAttemptError>();
        const loaded = yield* Deferred.make<void>();
        const spoofed: OrchestrationV2ThreadProjection = {
          ...BASE_PROJECTION,
          thread: { ...BASE_PROJECTION.thread, title: "Spoofed host thread" },
        };
        const harness = yield* makeHarness({
          httpSnapshot: {
            _tag: "present",
            snapshot: { snapshotSequence: 99, projection: spoofed },
          },
          initialConfig: Deferred.await(identity),
          onSnapshotLoad: Deferred.succeed(loaded, undefined).pipe(Effect.asVoid),
        });

        // TLS DNS route may prefetch in parallel, but must hold the result while identity is pending.
        yield* Deferred.await(loaded);
        yield* settle;
        expect(yield* Ref.get(harness.loaderCalls)).toBe(1);
        expect(Option.isNone((yield* SubscriptionRef.get(harness.threadState)).data)).toBe(true);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
        expect(yield* Ref.get(harness.subscriptionCount)).toBe(0);

        // Identity proof fails (environment mismatch): held snapshot must never be applied or saved.
        yield* Deferred.fail(
          identity,
          environmentMismatchError({
            expected: TARGET.environmentId,
            actual: EnvironmentId.make("wrong-env"),
          }),
        );
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(Option.isNone((yield* SubscriptionRef.get(harness.threadState)).data)).toBe(true);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
        expect(yield* Ref.get(harness.subscriptionCount)).toBe(0);
      }),
  );

  it.effect(
    "does not mark a thread deleted or remove cached data when a mismatched host returns HTTP missing",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          httpSnapshot: { _tag: "missing" },
          initialConfig: Effect.fail(
            environmentMismatchError({
              expected: TARGET.environmentId,
              actual: EnvironmentId.make("wrong-env"),
            }),
          ),
        });
        yield* settle;
        yield* TestClock.adjust("10 seconds");
        yield* settle;
        expect((yield* SubscriptionRef.get(harness.threadState)).status).not.toBe("deleted");
        expect(yield* Ref.get(harness.removedThreads)).toEqual([]);
        expect(yield* Ref.get(harness.subscriptionCount)).toBe(0);
      }),
  );

  it.effect.each(["http://127.0.0.1:3773", "https://192.168.1.5:3773", "https://[::1]:3773"])(
    "makes zero HTTP thread loads before identity proof on unverified host %s",
    (httpBaseUrl) =>
      Effect.gen(function* () {
        const unverifiedPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl,
          socketUrl: `${httpBaseUrl.replace(/^http/, "ws")}/ws`,
        };
        const identity = yield* Deferred.make<never, ConnectionAttemptError>();
        const harness = yield* makeHarness({
          prepared: unverifiedPrepared,
          sessionPrepared: unverifiedPrepared,
          httpSnapshot: PRESENT_SNAPSHOT,
          initialConfig: Deferred.await(identity),
        });
        yield* settle;
        expect(yield* Ref.get(harness.loaderCalls)).toBe(0);

        yield* Deferred.fail(
          identity,
          environmentMismatchError({
            expected: TARGET.environmentId,
            actual: EnvironmentId.make("wrong-env"),
          }),
        );
        yield* settle;
        expect(yield* Ref.get(harness.loaderCalls)).toBe(0);
        expect(Option.isNone((yield* SubscriptionRef.get(harness.threadState)).data)).toBe(true);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
      }),
  );

  it.effect(
    "discards a held HTTP thread snapshot when its opening session is withdrawn before identity resolves",
    () =>
      Effect.gen(function* () {
        const identity = yield* Deferred.make<{ readonly threadResumeCompletionMarker: boolean }>();
        const loaded = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          startOnOpeningSession: true,
          httpSnapshot: {
            _tag: "present",
            snapshot: {
              snapshotSequence: 42,
              projection: {
                ...BASE_PROJECTION,
                thread: { ...BASE_PROJECTION.thread, title: "Withdrawn opening thread" },
              },
            },
          },
          initialConfig: Deferred.await(identity) as never,
          onSnapshotLoad: Deferred.succeed(loaded, undefined).pipe(Effect.asVoid),
        });
        yield* Deferred.await(loaded);
        yield* settle;
        expect(Option.isNone((yield* SubscriptionRef.get(harness.threadState)).data)).toBe(true);

        // Withdraw openingSession before initialConfig resolves, then resolve late.
        yield* SubscriptionRef.set(harness.openingSession, Option.none());
        yield* settle;
        yield* Deferred.succeed(identity, { threadResumeCompletionMarker: true });
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* settle;

        expect(Option.isNone((yield* SubscriptionRef.get(harness.threadState)).data)).toBe(true);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
      }),
  );

  it.effect(
    "loads the HTTP thread snapshot from the session's own prepared route instead of supervisor.prepared",
    () =>
      Effect.gen(function* () {
        const ownPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://own-route.example.test",
          socketUrl: "wss://own-route.example.test/ws",
        };
        const otherPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://other-route.example.test",
          socketUrl: "wss://other-route.example.test/ws",
        };
        const loadedUrls: Array<string> = [];
        const harness = yield* makeHarness({
          prepared: otherPrepared,
          sessionPrepared: ownPrepared,
          httpSnapshot: PRESENT_SNAPSHOT,
          onLoadPrepared: (loaded) => {
            loadedUrls.push(loaded.httpBaseUrl);
          },
        });
        yield* Queue.offer(harness.inputs, synchronized());
        yield* awaitThreadState(
          harness.observed,
          (value) => value.status === "live" && Option.isSome(value.data),
        );
        expect(loadedUrls).toEqual(["https://own-route.example.test"]);
      }),
  );
});
