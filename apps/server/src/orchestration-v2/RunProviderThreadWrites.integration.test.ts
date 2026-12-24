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
  ProviderThreadId,
  ProviderTurnId,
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpServer } from "effect/http";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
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

const DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "gpt-5.4" };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});
const DIGEST = { codexAdditionalContextDigest: "digest-delivered" };

/**
 * A provider whose turn emits a run-lane thread update and ends; `afterTurn` runs once the
 * run reaches its final write, as a provider that reports late would.
 */
const makeScriptedAdapter = Effect.fnUntraced(function* (options?: {
  /** Runs inside the turn, after its first thread update. */
  readonly inTurn?: (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    emit: {
      readonly sessionScoped: (
        thread: OrchestrationV2ProviderThread,
        reportedRuntimeMode?: {
          readonly previous: "full-access";
          readonly current: "approval-required";
        },
      ) => Effect.Effect<boolean>;
      readonly inTurn: (thread: OrchestrationV2ProviderThread) => Effect.Effect<boolean>;
    },
  ) => Effect.Effect<void>;
}) {
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  let thread: OrchestrationV2ProviderThread | undefined;
  const adapter = {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId: INSTANCE_ID,
          driver: DRIVER,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver: DRIVER,
            providerInstanceId: INSTANCE_ID,
            status: "ready",
            cwd: process.cwd(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          hasPendingBackgroundWork: Effect.succeed(false),
          ensureThread: ({ threadId }: { readonly threadId: ThreadId }) =>
            Effect.sync(() => {
              thread = {
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver: DRIVER,
                providerInstanceId: INSTANCE_ID,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver: DRIVER, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                contextUsage: { usedTokens: 100_000 },
                nativeMetadata: DIGEST,
              };
              return thread;
            }),
          startTurn: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
            Effect.gen(function* () {
              const providerTurn = {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running" as const,
                startedAt: now,
                completedAt: null,
              };
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              yield* Queue.offer(events, {
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: { ...turn.providerThread, status: "active" },
              });
              if (options?.inTurn !== undefined)
                yield* options.inTurn(turn, {
                  sessionScoped: (providerThread, reportedRuntimeMode) =>
                    emitSessionScoped(() => providerThread, reportedRuntimeMode),
                  inTurn: emitInTurn,
                });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver: DRIVER,
                providerThreadId: turn.providerThread.id,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
  /** A session-scoped update, as a provider sends after its turn ended. */
  const emitSessionScoped = (
    patch: (current: OrchestrationV2ProviderThread) => OrchestrationV2ProviderThread,
    reportedRuntimeMode?: {
      readonly previous: "full-access";
      readonly current: "approval-required";
    },
  ) =>
    Queue.offer(events, {
      type: "provider_thread.updated",
      driver: DRIVER,
      providerThread: patch(thread!),
      sessionScoped: true,
      ...(reportedRuntimeMode === undefined ? {} : { reportedRuntimeMode }),
    });
  /** A run-lane update, as the provider sends during its turn. */
  const emitInTurn = (providerThread: OrchestrationV2ProviderThread) =>
    Queue.offer(events, { type: "provider_thread.updated", driver: DRIVER, providerThread });
  return { adapter, emitSessionScoped, emitInTurn };
});

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43125),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-muse-review")),
  getDescriptor: Effect.die("unused"),
});

function makeServerTestLayer(adapter: ProviderAdapter.ProviderAdapterV2["Service"]) {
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
        ServerConfig.layerTest(process.cwd(), { prefix: "run-writes-ingest-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const layerMcpSessions = McpProviderSessions.layer;
  const layerAdapter = ProviderAdapterRegistry.layerSingle(adapter);
  const layerSessionManager = ProviderSessionManager.layerWithOptions({
    idleTimeoutMs: 60_000,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAdapter,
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
    projectId: ProjectId.make("project-run-writes"),
    title: "Run writes",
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
      driver: DRIVER,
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

/** Runs one turn; `beforeFinalWrite` runs inside the run's final write, before it commits. */
const runOneTurn = Effect.fnUntraced(function* (input: {
  readonly key: string;
  readonly beforeFinalWrite?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, never, ProjectionStore.ProjectionStoreV2>;
}) {
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${input.key}`);
  const providerSessionId = ProviderSessionId.make(`session:${input.key}`);
  const session = yield* manager.open({
    threadId,
    providerSessionId,
    modelSelection,
    runtimePolicy,
  });
  const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  const seeded = yield* seedRun({ threadId, providerThread: ensured, ordinal: 1, now });
  yield* runExecution.startRootRun({
    commandId: CommandId.make(`cmd:${input.key}`),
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
      (input.beforeFinalWrite?.(ensured) ?? Effect.void).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.as(true),
      ),
    message: {
      messageId: seeded.messageId,
      text: "Hello",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
  });
  while (true) {
    const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0];
    if (run?.status === "waiting") break;
    yield* Effect.yieldNow;
  }
  const stored = (yield* projections.getThreadRecords(threadId, ["providerThreads"]))
    .providerThreads[0]!;
  return { ensured, stored };
});

const storedThread = (id: ProviderThreadId, threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return (yield* projections.getThreadRecords(threadId, [
      "providerThreads",
    ])).providerThreads.find((row) => row.id === id);
  }).pipe(Effect.orDie);

describe("a run's provider-thread writes keep newer stored state", () => {
  it.effect("a value a session-scoped update removed stays removed after the final write", () =>
    Effect.gen(function* () {
      const scripted = yield* makeScriptedAdapter();
      yield* Effect.gen(function* () {
        const { stored } = yield* runOneTurn({
          key: "cleared",
          beforeFinalWrite: (providerThread) =>
            Effect.gen(function* () {
              // The provider clears its digest and drops the reading after the turn ended.
              yield* scripted.emitSessionScoped((current) => {
                const { nativeMetadata: _metadata, contextUsage: _usage, ...rest } = current;
                return { ...rest, nativeMetadata: {}, status: "idle" };
              });
              while (true) {
                const row = yield* storedThread(providerThread.id, providerThread.appThreadId!);
                if (row?.nativeMetadata?.codexAdditionalContextDigest === undefined) break;
                yield* Effect.yieldNow;
              }
            }),
        });
        assert.isUndefined(stored.nativeMetadata?.codexAdditionalContextDigest);
        assert.isUndefined(stored.contextUsage ?? undefined);
        assert.strictEqual(stored.status, "idle");
      }).pipe(Effect.provide(makeServerTestLayer(scripted.adapter)));
    }),
  );

  it.effect("with no session-scoped write the run stores the row it held, as before", () =>
    Effect.gen(function* () {
      const scripted = yield* makeScriptedAdapter();
      yield* Effect.gen(function* () {
        const { ensured, stored } = yield* runOneTurn({ key: "ordinary" });
        const { updatedAt: _stored, ...storedRest } = stored;
        // The held copy with the run's status; the row codec fills the empty defaults.
        const { updatedAt: _held, ...heldRest } = {
          ...ensured,
          status: "idle" as const,
          pendingBackgroundTasks: [],
          goal: null,
        };
        assert.deepStrictEqual(storedRest, heldRest);
      }).pipe(Effect.provide(makeServerTestLayer(scripted.adapter)));
    }),
  );
  // The two shapes the earlier design dropped: a session-scoped update the ingestor stores
  // as a row, and one that only reports a runtime mode. The adapter's next in-turn update
  // carries the run's older copy and still lands whole.
  it.effect.each(["stored row", "runtime mode report"] as const)(
    "an in-turn adapter update lands after a session-scoped %s came first",
    (shape) =>
      Effect.gen(function* () {
        let projections: ProjectionStore.ProjectionStoreV2["Service"] | undefined;
        const compacted = { codexAdditionalContextDigest: "digest-compacted" };
        const built = yield* makeScriptedAdapter({
          inTurn: (turn, emit) =>
            Effect.gen(function* () {
              const waitForStoredUsage = Effect.fnUntraced(function* (usedTokens: number) {
                while (true) {
                  const row = (yield* projections!
                    .getThreadRecords(turn.threadId, ["providerThreads"])
                    .pipe(Effect.orDie)).providerThreads[0];
                  if (row?.contextUsage?.usedTokens === usedTokens) return;
                  yield* Effect.yieldNow;
                }
              });
              if (shape === "stored row") {
                // The run's own updates take another lane, so its first one could still land last.
                yield* emit.inTurn({
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 200_000 },
                });
                yield* waitForStoredUsage(200_000);
              }
              yield* shape === "stored row"
                ? emit.sessionScoped({
                    ...turn.providerThread,
                    contextUsage: { usedTokens: 500_000 },
                  })
                : // ACP's mode report carries the adapter's cached row; only the mode is stored.
                  emit.sessionScoped(
                    { ...turn.providerThread, contextUsage: null, nativeMetadata: null },
                    { previous: "full-access", current: "approval-required" },
                  );
              if (shape === "stored row") yield* waitForStoredUsage(500_000);
              yield* emit.inTurn({
                ...turn.providerThread,
                status: "active",
                contextUsage: { usedTokens: 30_000 },
                nativeMetadata: compacted,
              });
            }),
        });
        yield* Effect.gen(function* () {
          projections = yield* ProjectionStore.ProjectionStoreV2;
          const { stored } = yield* runOneTurn({ key: `in-turn-${shape.replaceAll(" ", "-")}` });
          assert.deepStrictEqual(stored.nativeMetadata, compacted);
          assert.strictEqual(stored.contextUsage?.usedTokens, 30_000);
          assert.strictEqual(stored.status, "idle");
        }).pipe(Effect.provide(makeServerTestLayer(built.adapter)));
      }),
  );
});
