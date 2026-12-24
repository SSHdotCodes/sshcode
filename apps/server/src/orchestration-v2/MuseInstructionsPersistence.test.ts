import * as NetAddress from "effect/net/NetAddress";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpServer } from "effect/http";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { makeMuseAdapterV2 } from "@t3tools/provider-muse/server";
import { MuseSettings } from "@t3tools/provider-muse/settings";
import type { MuseSdkHost } from "@t3tools/provider-muse/testing";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { nativeContextState } from "./nativeContextState.ts";

const MUSE_DRIVER = ProviderDriverKind.make("muse");
const INSTANCE_ID = ProviderInstanceId.make("muse");
const MODEL = "muse-spark-1.3-contributor";
const modelSelection: ModelSelection = {
  instanceId: INSTANCE_ID,
  model: MODEL,
  options: [{ id: "reasoningEffort", value: "max" }],
};
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});
const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });

interface NativeCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly commandId?: string;
}

function pendingPromise<A>() {
  let resolve!: (value: A) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<A>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const makeFakeMuse = Effect.fnUntraced(function* (idPrefix = "muse-review") {
  const requests = yield* Queue.unbounded<NativeCall>();
  const closed = pendingPromise<void>();
  const exited = pendingPromise<Awaited<MuseSdkHost["exited"]>>();
  let notify: Parameters<MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let sequence = 0;
  let sessionId = "";
  const responses = new Map<
    string,
    Array<Promise<Record<string, unknown>> | Record<string, unknown> | Error>
  >();
  const respond = async (call: NativeCall): Promise<Record<string, unknown>> => {
    Queue.offerUnsafe(requests, call);
    if (["session/start", "session/resume", "session/read"].includes(call.method)) {
      sessionId = String(call.params.sessionId);
    }
    const queued = responses.get(call.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    switch (call.method) {
      case "session/start":
      case "session/resume":
      case "session/read":
        sessionId = String(call.params.sessionId);
        return {
          session: { sessionId, modelId: MODEL, activeTurnId: null },
          history: { items: [] },
        };
      case "turn/start":
        return { turnId: call.commandId };
      default:
        return {};
    }
  };
  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `${idPrefix}-${++sequence}`,
      command: (method, params, options) =>
        respond({
          method,
          params,
          ...(options?.commandId ? { commandId: options.commandId } : {}),
        }),
      request: (method, params = {}) => respond({ method, params }),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    initializeResult: { grantedCapabilities: ["sessionMcp"] },
    exited: exited.promise,
    close: async () => {
      closed.resolve();
      exited.resolve({ code: 0, signal: null });
    },
  };
  return {
    host,
    queueResponse: (
      method: string,
      result: Record<string, unknown> | Promise<Record<string, unknown>> | Error,
    ) => {
      responses.set(method, [...(responses.get(method) ?? []), result]);
    },
    emit: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => {
        notify({ jsonrpc: "2.0", method, params: { sessionId, ...params } });
      }),
    takeCall: Effect.fnUntraced(function* (method: string) {
      while (true) {
        const call = yield* Queue.take(requests);
        if (call.method === method) return call;
      }
    }),
  };
});

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43125),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-muse-review")),
  getDescriptor: Effect.die("unused"),
});

function makeServerTestLayer(fake: Effect.Success<ReturnType<typeof makeFakeMuse>>) {
  const layerDb = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDb),
  );
  const layerSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(layerStores, layerDb)));
  const layerMcpRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.make(),
  ).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
    Layer.provide(NodeServices.layer),
  );
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "muse-review-ingest-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const layerMcpSessions = McpProviderSessions.layer;
  const layerMuseAdapter = Layer.unwrap(
    makeMuseAdapterV2({
      instanceId: INSTANCE_ID,
      settings: museSettings,
      environment: { PATH: "/fake/bin" },
      createHost: async () => fake.host,
    }).pipe(Effect.map(ProviderAdapterRegistry.layerSingle)),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        IdAllocator.layer,
        layerMcpSessions,
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  );
  const layerSessionManager = ProviderSessionManager.layerWithOptions({
    idleTimeoutMs: 60_000,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerMuseAdapter,
        layerMcpSessions,
        CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerSink, layerStores))),
        layerSink,
        IdAllocator.layer,
        layerIngestor,
        layerMcpRegistry,
        layerStores,
        NodeServices.layer,
      ),
    ),
  );
  const layerRunExecution = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
        layerSink,
        IdAllocator.layer,
        layerIngestor,
        ServerSettings.layerTest(),
      ),
    ),
  );
  return Layer.mergeAll(
    layerStores,
    layerSink,
    IdAllocator.layer,
    layerIngestor,
    layerSessionManager,
    layerRunExecution,
    NodeServices.layer,
  );
}

const seedRun = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const runId = RunId.make(`run-${input.threadId}-${input.ordinal}`);
  const attemptId = RunAttemptId.make(`attempt-${input.threadId}-${input.ordinal}`);
  const rootNodeId = NodeId.make(`node-${input.threadId}-${input.ordinal}`);
  const messageId = MessageId.make(`message-${input.threadId}-${input.ordinal}`);
  const scopeId = CheckpointScopeId.make(`scope-${input.threadId}`);
  const appThread: OrchestrationV2AppThread = {
    id: input.threadId,
    projectId: ProjectId.make("project-muse-review"),
    title: "Muse review",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    runtimeMode: runtimePolicy.runtimeMode,
    interactionMode: runtimePolicy.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const checkpointScope: OrchestrationV2CheckpointScope = {
    id: scopeId,
    threadId: input.threadId,
    runId,
    nodeId: rootNodeId,
    parentScopeId: null,
    providerThreadId: input.providerThread.id,
    kind: "root_run",
    ordinalWithinParent: input.ordinal,
    advancesAppRunCount: true,
    cwd: process.cwd(),
    createdAt: input.now,
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection,
    providerThreadId: input.providerThread.id,
    rootNodeId,
    activeAttemptId: attemptId,
    userMessageId: messageId,
    status: "running",
    contextHandoffId: null,
    checkpointId: null,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: null,
  };
  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId,
    providerInstanceId: INSTANCE_ID,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    ...(input.providerThread.nativeThreadRef?.nativeId == null
      ? {}
      : { nativeThreadId: input.providerThread.nativeThreadRef.nativeId }),
    reason: "initial",
    status: "running",
    startedAt: input.now,
    completedAt: null,
  };
  const rootNode: OrchestrationV2ExecutionNode = {
    id: rootNodeId,
    threadId: input.threadId,
    runId,
    parentNodeId: null,
    rootNodeId,
    kind: "root_turn",
    status: "running",
    countsForRun: true,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: scopeId,
    startedAt: input.now,
    completedAt: null,
  };
  const events: OrchestrationV2DomainEvent[] = [
    ...(input.ordinal === 1
      ? [
          {
            id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
            type: "thread.created" as const,
            threadId: input.threadId,
            providerInstanceId: INSTANCE_ID,
            occurredAt: input.now,
            payload: appThread,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
            type: "checkpoint-scope.created" as const,
            threadId: input.threadId,
            providerInstanceId: INSTANCE_ID,
            occurredAt: input.now,
            payload: checkpointScope,
          },
        ]
      : []),
    {
      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
      type: "provider-thread.updated" as const,
      threadId: input.threadId,
      driver: MUSE_DRIVER,
      providerInstanceId: INSTANCE_ID,
      occurredAt: input.now,
      payload: {
        ...input.providerThread,
        firstRunOrdinal: input.providerThread.firstRunOrdinal ?? input.ordinal,
        lastRunOrdinal: input.ordinal,
        status: "active",
      },
    },
    {
      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
      type: "run.created" as const,
      threadId: input.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: INSTANCE_ID,
      occurredAt: input.now,
      payload: run,
    },
    {
      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
      type: "run-attempt.created" as const,
      threadId: input.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: INSTANCE_ID,
      occurredAt: input.now,
      payload: attempt,
    },
    {
      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
      type: "node.updated" as const,
      threadId: input.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: INSTANCE_ID,
      occurredAt: input.now,
      payload: rootNode,
    },
  ];
  yield* eventSink.write({ events });
  return { appThread, checkpointScope, run, attempt, rootNode, messageId };
});

describe("Muse standing instructions persistence", () => {
  it.effect(
    "post-turn sessionScoped compaction is not clobbered by RunExecutionService.finalizeRootRun",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("clobber");
        const layer = makeServerTestLayer(fake);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:muse-post-turn-clobber");
          const providerSessionId = ProviderSessionId.make("session:muse-post-turn-clobber");

          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const seeded = yield* seedRun({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });

          const finalizationReached = yield* Deferred.make<void>();
          const releaseFinalization = yield* Deferred.make<void>();
          let asked = 0;
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:muse-review:1"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: ensured,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            shouldFinalizeRun: () =>
              Effect.suspend(() =>
                // The first ask comes when the turn is reported: a Stop may have come before it.
                asked++ === 0
                  ? Effect.succeed(true)
                  : Deferred.succeed(finalizationReached, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFinalization)),
                      Effect.as(true),
                    ),
              ),
            message: {
              messageId: seeded.messageId,
              text: "Hello Muse",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });

          const call = yield* fake.takeCall("turn/start");
          yield* fake.emit("session/contextUsage", { usedTokens: 300_000, windowTokens: 400_000 });
          yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
          // RunExecutionService has dequeued turn.terminal and is about to commit writeFinalRunEvents.
          yield* Deferred.await(finalizationReached);

          // Muse emits a post-turn contextUsage drop (active is already undefined -> sessionScoped: true).
          yield* fake.emit("session/contextUsage", { usedTokens: 40_000, windowTokens: 400_000 });
          // Wait until ProviderSessionManager's pump has persisted the sessionScoped compaction mark.
          while (true) {
            const current = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
              .providerThreads[0];
            if (current?.nativeMetadata?.museInstructions?.compacted === true) break;
            yield* Effect.yieldNow;
          }

          // Now let RunExecutionService.finalizeRootRun finish its writeFinalRunEvents commit.
          yield* Deferred.succeed(releaseFinalization, undefined);
          while (true) {
            const current = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0];
            if (current?.status === "waiting") break;
            yield* Effect.yieldNow;
          }

          const persisted = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
            .providerThreads[0];
          assert.strictEqual(
            persisted?.nativeMetadata?.museInstructions?.compacted,
            true,
            "RunExecutionService.finalizeRootRun must not overwrite a persisted post-turn sessionScoped compaction mark",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "compaction arriving while turn/start is pending is not lost when Muse refuses turn/start",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("refuse-after-compact");
        const layer = makeServerTestLayer(fake);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:muse-refuse-after-compact");
          const providerSessionId = ProviderSessionId.make("session:muse-refuse-after-compact");

          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const run1 = yield* seedRun({ threadId, providerThread: ensured, ordinal: 1, now });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:muse-refuse:1"),
            appThread: run1.appThread,
            providerSessionId,
            session,
            run: run1.run,
            rootNode: run1.rootNode,
            checkpointScope: run1.checkpointScope,
            providerThread: ensured,
            attempt: run1.attempt,
            attemptId: run1.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: run1.messageId,
              text: "Turn 1",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          const turn1Call = yield* fake.takeCall("turn/start");
          yield* fake.emit("turn/completed", {
            turnId: turn1Call.commandId!,
            terminal: "completed",
          });
          while (true) {
            const r = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0];
            if (r?.status === "waiting") break;
            yield* Effect.yieldNow;
          }
          const afterTurn1 = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
            .providerThreads[0]!;
          assert.isDefined(afterTurn1.nativeMetadata?.museInstructions?.digest);

          // Turn 2: hold turn/start, emit compaction, then reject turn/start immediately.
          const pendingStart = pendingPromise<Record<string, unknown>>();
          fake.queueResponse("turn/start", pendingStart.promise);
          const run2 = yield* seedRun({
            threadId,
            providerThread: afterTurn1,
            ordinal: 2,
            now,
          });
          const starting2 = yield* runExecution
            .startRootRun({
              commandId: CommandId.make("cmd:muse-refuse:2"),
              appThread: run2.appThread,
              providerSessionId,
              session,
              run: run2.run,
              rootNode: run2.rootNode,
              checkpointScope: run2.checkpointScope,
              providerThread: afterTurn1,
              attempt: run2.attempt,
              attemptId: run2.attempt.id,
              providerTurnOrdinal: 2,
              nativeThreadHasTurns: true,
              message: {
                messageId: run2.messageId,
                text: "Turn 2",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection,
              runtimePolicy,
            })
            .pipe(Effect.forkScoped);
          const turn2Call = yield* fake.takeCall("turn/start");
          yield* fake.emit("item/completed", {
            turnId: turn2Call.commandId!,
            item: {
              itemId: "mid-start-compact",
              kind: "compaction",
              revision: 1,
              status: "completed",
              outcome: "compacted",
              turnId: turn2Call.commandId!,
            },
          });
          pendingStart.reject(new Error("Muse rejected turn 2"));
          yield* Fiber.join(starting2);
          // The run finalizes the failed start, then the session pump stores the mark.
          while (true) {
            const records = yield* projections.getThreadRecords(threadId, [
              "runs",
              "providerThreads",
            ]);
            if (
              records.runs.find((run) => run.id === run2.run.id)?.status !== "running" &&
              records.providerThreads[0]?.nativeMetadata?.museInstructions?.compacted === true
            )
              break;
            yield* Effect.yieldNow;
          }
          const persisted = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
            .providerThreads[0];
          assert.strictEqual(
            persisted?.nativeMetadata?.museInstructions?.compacted,
            true,
            "a compaction before a refused turn/start must survive RunExecutionService start failure",
          );
        }).pipe(Effect.scoped, Effect.provide(layer));
      }),
  );

  it.effect(
    "a pre-cutoff Muse thread whose only turn was refused is not counted as nativeThreadHasTurns",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("legacy-refused");
        const layer = makeServerTestLayer(fake);
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const now = DateTime.makeUnsafe("2026-11-10T03:00:00Z");
          const threadId = ThreadId.make("thread:muse-legacy-refused");
          const providerSessionId = ProviderSessionId.make("session:muse-legacy-refused");

          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          // Simulate a pre-cutoff thread (no museInstructions record).
          const legacyThread: OrchestrationV2ProviderThread = {
            ...ensured,
            createdAt: now,
            updatedAt: now,
            nativeMetadata: {},
          };
          const run1 = yield* seedRun({ threadId, providerThread: legacyThread, ordinal: 1, now });
          const pendingStart = pendingPromise<Record<string, unknown>>();
          fake.queueResponse("turn/start", pendingStart.promise);
          const starting1 = yield* runExecution
            .startRootRun({
              commandId: CommandId.make("cmd:muse-legacy-refused:1"),
              appThread: run1.appThread,
              providerSessionId,
              session,
              run: run1.run,
              rootNode: run1.rootNode,
              checkpointScope: run1.checkpointScope,
              providerThread: legacyThread,
              attempt: run1.attempt,
              attemptId: run1.attempt.id,
              providerTurnOrdinal: 1,
              nativeThreadHasTurns: false,
              message: {
                messageId: run1.messageId,
                text: "Turn 1",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection,
              runtimePolicy,
            })
            .pipe(Effect.forkScoped);
          yield* fake.takeCall("turn/start");
          // Wait for the pre-admission provider_turn.updated emitted by adapter.ts:2238 to persist,
          // matching real IPC where turn/start rejection arrives asynchronously.
          while (true) {
            const turns = (yield* projections.getThreadRecords(threadId, ["providerTurns"]))
              .providerTurns;
            if (turns.length > 0) break;
            yield* Effect.yieldNow;
          }
          pendingStart.reject(new Error("Muse refused turn 1"));
          yield* Fiber.join(starting1);

          const records = yield* projections.getThreadRecords(threadId, [
            "runs",
            "attempts",
            "providerThreads",
            "providerTurns",
            "contextHandoffs",
          ]);
          const nextRun: OrchestrationV2Run = {
            ...run1.run,
            id: RunId.make("run-2"),
            ordinal: 2,
          };
          const state = nativeContextState({
            projection: records,
            providerThread: records.providerThreads[0]!,
            run: nextRun,
            nativeThreadId: legacyThread.nativeThreadRef?.nativeId,
          });
          const nativeThreadHasTurns = state.nativeInputRunIds.size > 0;
          assert.isFalse(
            nativeThreadHasTurns,
            "a refused turn/start must not produce nativeThreadHasTurns=true (which causes pre-cutoff threads to be wrongly adopted)",
          );
        }).pipe(Effect.scoped, Effect.provide(layer));
      }),
  );

  it.effect("a /compact whose host times out before Muse answers keeps its compaction mark", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("compact-timeout");
      const layer = makeServerTestLayer(fake);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const threadId = ThreadId.make("thread:muse-compact-timeout");
        const providerSessionId = ProviderSessionId.make("session:muse-compact-timeout");

        const session = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const ensured = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const run1 = yield* seedRun({ threadId, providerThread: ensured, ordinal: 1, now });
        yield* runExecution.startRootRun({
          commandId: CommandId.make("cmd:muse-compact-timeout:1"),
          appThread: run1.appThread,
          providerSessionId,
          session,
          run: run1.run,
          rootNode: run1.rootNode,
          checkpointScope: run1.checkpointScope,
          providerThread: ensured,
          attempt: run1.attempt,
          attemptId: run1.attempt.id,
          providerTurnOrdinal: 1,
          nativeThreadHasTurns: false,
          message: {
            messageId: run1.messageId,
            text: "Turn 1",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        const turn1Call = yield* fake.takeCall("turn/start");
        yield* fake.emit("turn/completed", {
          turnId: turn1Call.commandId!,
          terminal: "completed",
        });
        while (true) {
          const r = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0];
          if (r?.status === "waiting") break;
          yield* Effect.yieldNow;
        }
        const afterTurn1 = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
          .providerThreads[0]!;
        assert.isDefined(afterTurn1.nativeMetadata?.museInstructions?.digest);

        // Run /compact and let session/compact time out before answering.
        const pendingCompact = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("session/compact", pendingCompact.promise);
        const run2 = yield* seedRun({
          threadId,
          providerThread: afterTurn1,
          ordinal: 2,
          now,
        });
        const starting2 = yield* runExecution
          .startRootRun({
            commandId: CommandId.make("cmd:muse-compact-timeout:2"),
            appThread: run2.appThread,
            providerSessionId,
            session,
            run: run2.run,
            rootNode: run2.rootNode,
            checkpointScope: run2.checkpointScope,
            providerThread: afterTurn1,
            attempt: run2.attempt,
            attemptId: run2.attempt.id,
            providerTurnOrdinal: 2,
            nativeThreadHasTurns: true,
            message: {
              messageId: run2.messageId,
              text: "/compact",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* fake.takeCall("session/compact");
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(starting2);
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        const persisted = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
          .providerThreads[0];
        assert.strictEqual(
          persisted?.nativeMetadata?.museInstructions?.compacted,
          true,
          "a timed-out /compact turn must persist compacted: true in SQLite",
        );
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );
});
