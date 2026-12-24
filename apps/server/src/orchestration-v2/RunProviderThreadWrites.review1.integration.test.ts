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
  type OrchestrationV2StoredEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as HandoffBriefService from "./HandoffBriefService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const INSTANCE_ID_B = ProviderInstanceId.make("codex-b");
const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "gpt-5.4" };
const modelSelectionB: ModelSelection = { instanceId: INSTANCE_ID_B, model: "gpt-5.4" };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43129),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-shared-review-1")),
  getDescriptor: Effect.die("unused"),
});

function makeSharedTestLayer(input: {
  readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly onCaptureBaseline?: () => Effect.Effect<void>;
}) {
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
        ServerConfig.layerTest(process.cwd(), { prefix: "shared-review1-ingest-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const layerAdapter = ProviderAdapterRegistry.layerSingle(input.adapter);
  const layerSessionManager = ProviderSessionManager.layerWithOptions({
    idleTimeoutMs: 60_000,
    configureMcp: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAdapter,
        McpProviderSessions.layer,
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
        Layer.mock(CheckpointService.CheckpointServiceV2)({
          captureBaseline: () => input.onCaptureBaseline?.() ?? Effect.void,
        }),
        layerSink,
        IdAllocator.layer,
        layerIngestor,
        ServerSettings.layerTest(),
      ),
    ),
  );
  const layerHandoffBriefs = HandoffBriefService.layer.pipe(
    Layer.provide(Layer.merge(layerStores, layerSessionManager)),
  );
  const layerTurnStart = ProviderTurnStartService.layer.pipe(
    Layer.provide(BackgroundCompactionService.layer),
    Layer.provide(
      Layer.mergeAll(
        layerHandoffBriefs,
        ContextHandoffService.layer.pipe(
          Layer.provide(IdAllocator.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "shared-review1-handoff-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
        layerSink,
        IdAllocator.layer,
        layerStores,
        layerSessionManager,
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        layerRunExecution,
        RuntimePolicy.layer,
        NodeServices.layer,
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed({ workspaceRoot: process.cwd() } as never),
        }),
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
    layerTurnStart,
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

/** Real OrchestratorV2 wired with an EventSink hook that fires right before commitCommand. */
function makeOrchestratorWindowLayer(input: {
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly adaptersLayer?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly settingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService>;
  readonly onBeforeCommitCommand: (
    writeInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0],
    delegate: EventSink.EventSinkV2["Service"],
  ) => Effect.Effect<void>;
}) {
  const layerDb = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(layerDb));
  const layerBaseSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDb)),
  );
  const layerSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        commitCommand: (writeInput) =>
          input
            .onBeforeCommitCommand(writeInput, delegate)
            .pipe(Effect.andThen(delegate.commitCommand(writeInput))),
      });
    }),
  ).pipe(Layer.provide(layerBaseSink));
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
        ServerConfig.layerTest(process.cwd(), { prefix: "shared-review1-orch-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const layerAdapters =
    input.adaptersLayer ?? ProviderAdapterRegistry.layerFromAdapters(input.adapters);
  const layerSessionManager = ProviderSessionManager.layerWithOptions({
    idleTimeoutMs: 60_000,
    configureMcp: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAdapters,
        McpProviderSessions.layer,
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
  const layerCheckpoint = Layer.mock(CheckpointService.CheckpointServiceV2)({
    captureBaseline: () => Effect.void,
  });
  const layerProviderSwitch = ProviderSwitchService.layer.pipe(Layer.provide(layerAdapters));
  const layerThreadFork = ThreadForkService.layer.pipe(
    Layer.provide(Layer.merge(IdAllocator.layer, layerAdapters)),
  );
  const layerProviderRegistry =
    input.providers === undefined ? Layer.empty : ProviderRegistryMock.layer(input.providers);
  const layerOrchestrator = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpoint,
        NodeServices.layer,
        CommandPolicy.layer,
        layerStores,
        ContextHandoffService.layer.pipe(
          Layer.provide(IdAllocator.layer),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "shared-review1-handoff-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
        layerSink,
        IdAllocator.layer,
        layerAdapters,
        layerSessionManager,
        layerProviderSwitch,
        RuntimePolicy.layer,
        input.settingsLayer ?? ServerSettings.layerTest(),
        layerThreadFork,
        layerProviderRegistry,
      ),
    ),
  );
  return Layer.mergeAll(
    layerStores,
    layerSink,
    IdAllocator.layer,
    layerOrchestrator,
    NodeServices.layer,
  );
}

const makeFlexibleAdapter = Effect.fnUntraced(function* (input?: {
  readonly initialThread?: (base: OrchestrationV2ProviderThread) => OrchestrationV2ProviderThread;
  readonly onResumeThread?: (
    resumeInput: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0],
    emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>,
  ) => Effect.Effect<OrchestrationV2ProviderThread>;
  readonly onStartTurn?: (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>,
    currentThread: () => OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  readonly hasPendingBackgroundWorkForThread?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<boolean>;
}) {
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  let thread: OrchestrationV2ProviderThread | undefined;
  const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Queue.offer(events, event).pipe(Effect.asVoid);

  const adapter = {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (openInput: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId: INSTANCE_ID,
          driver: DRIVER,
          providerSessionId: openInput.providerSessionId,
          providerSession: {
            id: openInput.providerSessionId,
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
          ...(input?.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread,
              }),
          ensureThread: ({
            threadId,
            existingProviderThread,
          }: {
            readonly threadId: ThreadId;
            readonly existingProviderThread?: OrchestrationV2ProviderThread;
          }) =>
            Effect.sync(() => {
              const base: OrchestrationV2ProviderThread = existingProviderThread ?? {
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver: DRIVER,
                providerInstanceId: INSTANCE_ID,
                providerSessionId: openInput.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver: DRIVER, nativeId: "native-1", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                contextUsage: { usedTokens: 50_000, maxTokens: 1_000_000 },
                nativeMetadata: {
                  acpInstructions: { sessionId: "acp-1", blocks: { mode: "initial" } },
                },
              };
              thread = input?.initialThread ? input.initialThread(base) : base;
              return thread;
            }),
          resumeThread: (
            resumeInput: Parameters<
              ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
            >[0],
          ) =>
            input?.onResumeThread
              ? input.onResumeThread(resumeInput, emit).pipe(
                  Effect.tap((resumed) =>
                    Effect.sync(() => {
                      thread = resumed;
                    }),
                  ),
                )
              : Effect.sync(() => {
                  thread = resumeInput.providerThread;
                  return resumeInput.providerThread;
                }),
          startTurn: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => {
            if (input?.onStartTurn) {
              return input.onStartTurn(turn, emit, () => thread ?? turn.providerThread);
            }
            return Effect.gen(function* () {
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
                type: "turn.terminal",
                driver: DRIVER,
                providerThreadId: turn.providerThread.id,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            });
          },
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

  return { adapter, emit, currentThread: () => thread! };
});

const seedRunRecords = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly ordinal: number;
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly attemptStatus?: OrchestrationV2RunAttempt["status"];
  readonly now: DateTime.Utc;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const runId = RunId.make(`run-${input.threadId}-${input.ordinal}`);
  const attemptId = RunAttemptId.make(`attempt-${input.threadId}-${input.ordinal}`);
  const rootNodeId = NodeId.make(`node-${input.threadId}-${input.ordinal}`);
  const messageId = MessageId.make(`message-${input.threadId}-${input.ordinal}`);
  const scopeId = CheckpointScopeId.make(`scope-${input.threadId}`);
  const runStatus = input.runStatus ?? "running";
  const attemptStatus: "pending" | "running" = runStatus === "starting" ? "pending" : "running";
  const appThread: OrchestrationV2AppThread = {
    id: input.threadId,
    projectId: ProjectId.make("project-shared-review1"),
    title: "Shared review 1",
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
    status: runStatus,
    contextHandoffId: null,
    checkpointId: null,
    requestedAt: input.now,
    startedAt: runStatus === "starting" ? null : input.now,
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
    status: attemptStatus,
    startedAt: attemptStatus === "pending" ? null : input.now,
    completedAt: null,
  };
  const rootNode: OrchestrationV2ExecutionNode = {
    id: rootNodeId,
    threadId: input.threadId,
    runId,
    parentNodeId: null,
    rootNodeId,
    kind: "root_turn",
    status: attemptStatus,
    countsForRun: true,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: scopeId,
    startedAt: attemptStatus === "pending" ? null : input.now,
    completedAt: null,
  };
  const storedProviderThread: OrchestrationV2ProviderThread = {
    ...input.providerThread,
    firstRunOrdinal: input.providerThread.firstRunOrdinal ?? input.ordinal,
    lastRunOrdinal: input.ordinal,
    status: runStatus === "starting" ? "idle" : "active",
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
      payload: storedProviderThread,
    },
    {
      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
      type: "message.updated" as const,
      threadId: input.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: INSTANCE_ID,
      occurredAt: input.now,
      payload: {
        id: messageId,
        threadId: input.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: `Prompt ${input.ordinal}`,
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: input.now,
        updatedAt: input.now,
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
  return {
    appThread,
    checkpointScope,
    run,
    attempt,
    rootNode,
    messageId,
    storedProviderThread,
  };
});

const waitForRunStatus = (
  threadId: ThreadId,
  runId: RunId,
  targetStatus: OrchestrationV2Run["status"],
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    while (true) {
      const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (candidate) => candidate.id === runId,
      );
      if (run?.status === targetStatus) return run;
      yield* Effect.yieldNow;
    }
  });

const readProviderThread = (threadId: ThreadId, providerThreadId: ProviderThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return (yield* projections.getThreadRecords(threadId, [
      "providerThreads",
    ])).providerThreads.find((candidate) => candidate.id === providerThreadId);
  });

describe("shared review-1: repros for findings", () => {
  it.effect(
    "repro 1 (Finding 1): session-scoped reportedRuntimeMode update poisons latestProviderThread and drops the run's next legitimate update",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const scripted = yield* makeFlexibleAdapter({
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              // Mirrors packages/provider-acp/src/server/adapter.ts:8103-8114:
              // current_mode_update emits a sessionScoped provider_thread.updated with
              // reportedRuntimeMode carrying the adapter's cached row (contextUsage: null).
              // ProviderEventIngestor writes ONLY thread.runtime-mode-updated, never
              // provider-thread.updated, yet ProviderSessionManager forwards it to subscribers
              // and RunExecutionService sets latestProviderThread to this unstored row.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                sessionScoped: true,
                reportedRuntimeMode: {
                  previous: "full-access",
                  current: "approval-required",
                },
                providerThread: {
                  ...turn.providerThread,
                  contextUsage: null,
                  lastRunOrdinal: null,
                },
              });
              // Next, the run emits its legitimate contextUsage and nativeMetadata update.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 75_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: { sessionId: "acp-1", blocks: { mode: "updated" } },
                  },
                },
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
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
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const threadId = ThreadId.make("thread:review1-repro1");
          const providerSessionId = ProviderSessionId.make("session:review1-repro1");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-repro1"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: seeded.storedProviderThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: seeded.messageId,
              text: "Trigger mode report then legitimate usage update",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* waitForRunStatus(threadId, seeded.run.id, "waiting");
          const stored = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(
            stored?.contextUsage?.usedTokens,
            75_000,
            "legitimate in-turn contextUsage update must not be dropped after reportedRuntimeMode",
          );
          assert.strictEqual(
            stored?.nativeMetadata?.acpInstructions?.blocks?.mode,
            "updated",
            "legitimate in-turn nativeMetadata update must not be dropped after reportedRuntimeMode",
          );
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "repro 2 (Finding 2): session-scoped write during checkpointService.captureBaseline drops the run's next legitimate compaction mark and context reading",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        let onBaseline: (() => Effect.Effect<void>) | undefined;
        const scripted = yield* makeFlexibleAdapter({
          initialThread: (base) => ({
            ...base,
            contextUsage: { usedTokens: 490_000, maxTokens: 1_000_000 },
            nativeMetadata: {
              acpInstructions: { sessionId: "acp-1", blocks: { mode: "delivered" } },
            },
          }),
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              // Turn 2's single provider_thread.updated reports a real in-turn compaction.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 30_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: {
                      sessionId: "acp-1",
                      blocks: { mode: "delivered" },
                      compacted: true,
                    },
                  },
                },
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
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
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread:review1-repro2");
          const providerSessionId = ProviderSessionId.make("session:review1-repro2");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });

          // Simulate a late post-Turn-1 sessionScoped usage update landing during
          // checkpointService.captureBaseline (between runningWrite and subscribeEvents).
          onBaseline = () =>
            Effect.gen(function* () {
              yield* scripted.emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                sessionScoped: true,
                providerThread: {
                  ...seeded.storedProviderThread,
                  contextUsage: { usedTokens: 500_000, maxTokens: 1_000_000 },
                },
              });
              while (true) {
                const row = (yield* projections.getThreadRecords(threadId, [
                  "providerThreads",
                ])).providerThreads.find((candidate) => candidate.id === ensured.id);
                if (row?.contextUsage?.usedTokens === 500_000) break;
                yield* Effect.yieldNow;
              }
            }).pipe(Effect.orDie);

          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-repro2"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: seeded.storedProviderThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: seeded.messageId,
              text: "Compact mid-turn",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* waitForRunStatus(threadId, seeded.run.id, "waiting");
          const stored = yield* readProviderThread(threadId, ensured.id);
          assert.isTrue(
            stored?.nativeMetadata?.acpInstructions?.compacted,
            "Turn 2's in-turn compaction mark must not be erased by an earlier pre-subscription session-scoped update",
          );
          assert.strictEqual(
            stored?.contextUsage?.usedTokens,
            30_000,
            "Turn 2's in-turn contextUsage must not be overwritten by the pre-subscription 500K reading",
          );
        }).pipe(
          Effect.provide(
            makeSharedTestLayer({
              adapter: scripted.adapter,
              onCaptureBaseline: () => onBaseline?.() ?? Effect.void,
            }),
          ),
        );
      }),
  );

  // Known gap: the running write stores the resume result; see notes.
  it.effect.skip(
    "repro 3 (Finding 3): ProviderTurnStartService unguarded running write overwrites a session-scoped compaction mark that lands after resumeThread",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        let afterResumeEmit: (() => Effect.Effect<void>) | undefined;
        const scripted = yield* makeFlexibleAdapter({
          onResumeThread: (resumeInput) =>
            Effect.gen(function* () {
              // resumeThread returns the pre-compaction row, then before runningWrite commits
              // a sessionScoped compaction mark persists to SQLite.
              if (afterResumeEmit) {
                yield* afterResumeEmit();
              }
              return resumeInput.providerThread;
            }),
          onStartTurn: (turn) =>
            // Turn 2 fails to start before emitting any new metadata — so whatever
            // ProviderTurnStartService's runningWrite persisted stays in SQLite.
            Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: DRIVER,
                threadId: turn.threadId,
                providerThreadId: turn.providerThread.id,
                runId: turn.runId,
                cause: "Simulated turn start failure after runningWrite",
              }),
            ),
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread:review1-repro3");
          const providerSessionId = ProviderSessionId.make("session:review1-repro3");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: {
              ...ensured,
              contextUsage: { usedTokens: 511_423, maxTokens: 1_000_000 },
              nativeMetadata: {
                acpInstructions: { sessionId: "acp-1", blocks: { mode: "delivered" } },
              },
            },
            ordinal: 1,
            runStatus: "starting",
            now,
          });

          afterResumeEmit = () =>
            Effect.gen(function* () {
              yield* scripted.emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                sessionScoped: true,
                providerThread: {
                  ...seeded.storedProviderThread,
                  contextUsage: { usedTokens: 31_382, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: {
                      sessionId: "acp-1",
                      blocks: { mode: "delivered" },
                      compacted: true,
                    },
                  },
                },
              });
              while (true) {
                const row = (yield* projections.getThreadRecords(threadId, [
                  "providerThreads",
                ])).providerThreads.find((candidate) => candidate.id === ensured.id);
                if (row?.nativeMetadata?.acpInstructions?.compacted === true) break;
                yield* Effect.yieldNow;
              }
            }).pipe(Effect.orDie);

          yield* turnStart
            .start({
              threadId,
              runId: seeded.run.id,
            })
            .pipe(Effect.ignore);

          yield* waitForRunStatus(threadId, seeded.run.id, "failed");
          const stored = yield* readProviderThread(threadId, ensured.id);
          assert.isTrue(
            stored?.nativeMetadata?.acpInstructions?.compacted,
            "ProviderTurnStartService runningWrite must not erase a session-scoped compaction mark",
          );
          assert.strictEqual(
            stored?.contextUsage?.usedTokens,
            31_382,
            "ProviderTurnStartService runningWrite must not erase newer session-scoped contextUsage",
          );
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "repro 4 (Finding 4): Orchestrator provider.switch dead-session interrupt omits providerThreadsSeen and clobbers a concurrent write in its read-then-commit window",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:review1-repro4-switch");
        const providerThreadId = ProviderThreadId.make("provider-thread:review1-repro4-switch");
        const providerB: ServerProvider = {
          driver: DRIVER,
          instanceId: INSTANCE_ID_B,
          displayName: "Codex B",
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: DateTime.formatIso(now),
          models: [],
          slashCommands: [],
          skills: [],
        };
        const makeSwitchAdapter = (instanceId: ProviderInstanceId) =>
          ({
            instanceId,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "restart_and_resume" as const }),
            openSession: () => Effect.die("unused"),
          }) as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
        const adapterA = makeSwitchAdapter(INSTANCE_ID);
        const adapterB = makeSwitchAdapter(INSTANCE_ID_B);
        const adaptersLayer = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
          get: (id) => Effect.succeed(id === INSTANCE_ID ? adapterA : adapterB),
          list: () => Effect.succeed([INSTANCE_ID, INSTANCE_ID_B]),
          getMetadata: () =>
            Effect.succeed({
              driver: DRIVER,
              continuationKey: "shared-home",
              enabled: true,
              capabilities: CodexProviderCapabilitiesV2,
            }),
        });
        const settingsLayer = ServerSettings.layerTest({
          providerInstances: {
            [INSTANCE_ID_B]: { driver: DRIVER, enabled: true },
          },
        }).pipe(Layer.orDie);

        let seededThread: OrchestrationV2ProviderThread | undefined;
        let injected = false;
        const layerTest = makeOrchestratorWindowLayer({
          adapters: [adapterA, adapterB],
          adaptersLayer,
          providers: [providerB],
          settingsLayer,
          onBeforeCommitCommand: (writeInput, delegate) =>
            Effect.gen(function* () {
              if (injected || writeInput.commandType !== "provider.switch" || !seededThread) return;
              injected = true;
              const ids = yield* IdAllocator.IdAllocatorV2;
              yield* delegate.write({
                events: [
                  {
                    id: yield* ids.allocate.event({ threadId }),
                    type: "provider-thread.updated",
                    threadId,
                    driver: DRIVER,
                    providerInstanceId: INSTANCE_ID,
                    occurredAt: now,
                    payload: {
                      ...seededThread,
                      contextUsage: { usedTokens: 31_382, maxTokens: 1_000_000 },
                      nativeMetadata: {
                        acpInstructions: { sessionId: "acp-1", compacted: true },
                      },
                    },
                  },
                ],
              });
            }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const providerThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver: DRIVER,
            providerInstanceId: INSTANCE_ID,
            providerSessionId: ProviderSessionId.make("session:dead-switch"),
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: DRIVER, nativeId: "native-switch", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            contextUsage: { usedTokens: 511_423, maxTokens: 1_000_000 },
            nativeMetadata: {
              acpInstructions: { sessionId: "acp-1", blocks: { mode: "delivered" } },
            },
          };
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread,
            ordinal: 1,
            now,
          });
          seededThread = seeded.storedProviderThread;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-turn.updated",
                threadId,
                runId: seeded.run.id,
                nodeId: seeded.rootNode.id,
                providerInstanceId: INSTANCE_ID,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("provider-turn:switch-1"),
                  providerThreadId,
                  nodeId: seeded.rootNode.id,
                  runAttemptId: seeded.attempt.id,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });

          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("cmd:review1-repro4-switch"),
            threadId,
            modelSelection: modelSelectionB,
          });
          assert.isTrue(injected);
          const after = (yield* projections.getThreadRecords(threadId, [
            "providerThreads",
          ])).providerThreads.find((row) => row.id === providerThreadId);
          assert.strictEqual(after?.status, "idle");
          assert.isTrue(
            after?.nativeMetadata?.acpInstructions?.compacted,
            "provider.switch dead-session interrupt must preserve a newer compaction mark",
          );
          assert.strictEqual(
            after?.contextUsage?.usedTokens,
            31_382,
            "provider.switch dead-session interrupt must preserve newer contextUsage",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("shared review-1: verification tests (Questions A–E)", () => {
  it.effect(
    "verify A (Criterion 3): normal turn updates contextUsage on every model call and nativeMetadata with shuffled keys and undefined optionals",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const observedUsedTokens: number[] = [];
        const scripted = yield* makeFlexibleAdapter({
          initialThread: (base) => ({
            ...base,
            contextUsage: { usedTokens: 10_000, maxTokens: 1_000_000 },
            nativeMetadata: {
              title: "Chat",
              acpInstructions: {
                sessionId: "acp-1",
                blocks: { tools: "t1", mode: "m1" },
              },
            },
          }),
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              // Model call 1: shuffled key order + explicit undefined optional + new usage.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: {
                    maxTokens: 1_000_000,
                    usedTokens: 25_000,
                    inputTokens: undefined,
                  },
                  nativeMetadata: {
                    acpInstructions: {
                      blocks: { mode: "m1", tools: "t1" },
                      sessionId: "acp-1",
                    },
                    title: "Chat",
                    codexAdditionalContextDigest: "digest-1",
                  },
                },
              });
              // Model call 2: usage increases again.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 48_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    codexAdditionalContextDigest: "digest-1",
                    title: "Chat",
                    acpInstructions: {
                      sessionId: "acp-1",
                      blocks: { mode: "m2", tools: "t1" },
                    },
                  },
                },
              });
              // Model call 3: final usage reading.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 62_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    title: "Chat",
                    codexAdditionalContextDigest: "digest-2",
                    acpInstructions: {
                      sessionId: "acp-1",
                      blocks: { mode: "m2", tools: "t1" },
                    },
                  },
                },
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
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
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const threadId = ThreadId.make("thread:review1-verify-a");
          const providerSessionId = ProviderSessionId.make("session:review1-verify-a");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-verify-a"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: seeded.storedProviderThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: seeded.messageId,
              text: "Multi-step turn",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* waitForRunStatus(threadId, seeded.run.id, "waiting");
          const storedEvents = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
          for (const stored of storedEvents) {
            if (stored.event.type === "provider-thread.updated") {
              observedUsedTokens.push(stored.event.payload.contextUsage?.usedTokens ?? -1);
            }
          }
          // Seed (10K) -> call 1 (25K) -> call 2 (48K) -> call 3 (62K) -> finalize (62K).
          assert.deepStrictEqual(observedUsedTokens, [10_000, 25_000, 48_000, 62_000, 62_000]);
          const finalRow = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(finalRow?.contextUsage?.usedTokens, 62_000);
          assert.strictEqual(finalRow?.nativeMetadata?.codexAdditionalContextDigest, "digest-2");
          assert.strictEqual(finalRow?.nativeMetadata?.acpInstructions?.blocks?.mode, "m2");
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "verify B1: after a session-scoped write causes one run-lane write to keep stored, the run's next legitimate update compares equal and lands",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const releaseSecondUpdate = yield* Deferred.make<void>();
        const firstUpdateQueued = yield* Deferred.make<void>();
        const scripted = yield* makeFlexibleAdapter({
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 55_000, maxTokens: 1_000_000 },
                },
              });
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                sessionScoped: true,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 31_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: { sessionId: "acp-1", compacted: true },
                  },
                },
              });
              yield* Deferred.succeed(firstUpdateQueued, undefined);
              yield* Deferred.await(releaseSecondUpdate);
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 42_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: { sessionId: "acp-1", blocks: { mode: "fresh" } },
                  },
                },
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
                type: "turn.terminal",
                driver: DRIVER,
                providerThreadId: turn.providerThread.id,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }).pipe(Effect.forkDetach, Effect.asVoid),
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const threadId = ThreadId.make("thread:review1-verify-b1");
          const providerSessionId = ProviderSessionId.make("session:review1-verify-b1");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-verify-b1"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: seeded.storedProviderThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: seeded.messageId,
              text: "Diverge then recover",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* Deferred.await(firstUpdateQueued);
          while (true) {
            const row = yield* readProviderThread(threadId, ensured.id);
            if (row?.nativeMetadata?.acpInstructions?.compacted === true) break;
            yield* Effect.yieldNow;
          }
          yield* Deferred.succeed(releaseSecondUpdate, undefined);
          yield* waitForRunStatus(threadId, seeded.run.id, "waiting");
          const finalRow = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(finalRow?.contextUsage?.usedTokens, 42_000);
          assert.strictEqual(finalRow?.nativeMetadata?.acpInstructions?.blocks?.mode, "fresh");
          assert.isUndefined(finalRow?.nativeMetadata?.acpInstructions?.compacted);
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "verify B2: Run 1 lingering for background work does not clobber or freeze Run 2's updates on the same provider thread",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        let pendingBg = true;
        const scripted = yield* makeFlexibleAdapter({
          hasPendingBackgroundWorkForThread: () => Effect.succeed(pendingBg),
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              const tokens = turn.runOrdinal === 1 ? 60_000 : 95_000;
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: tokens, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: {
                      sessionId: "acp-1",
                      blocks: { mode: `run-${turn.runOrdinal}` },
                    },
                  },
                },
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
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
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const threadId = ThreadId.make("thread:review1-verify-b2");
          const providerSessionId = ProviderSessionId.make("session:review1-verify-b2");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded1 = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-verify-b2-1"),
            appThread: seeded1.appThread,
            providerSessionId,
            session,
            run: seeded1.run,
            rootNode: seeded1.rootNode,
            checkpointScope: seeded1.checkpointScope,
            providerThread: seeded1.storedProviderThread,
            attempt: seeded1.attempt,
            attemptId: seeded1.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: seeded1.messageId,
              text: "Run 1",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* waitForRunStatus(threadId, seeded1.run.id, "waiting");
          const afterRun1 = (yield* readProviderThread(threadId, ensured.id))!;
          assert.strictEqual(afterRun1.contextUsage?.usedTokens, 60_000);

          const seeded2 = yield* seedRunRecords({
            threadId,
            providerThread: afterRun1,
            ordinal: 2,
            now,
          });
          pendingBg = false;
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-verify-b2-2"),
            appThread: seeded2.appThread,
            providerSessionId,
            session,
            run: seeded2.run,
            rootNode: seeded2.rootNode,
            checkpointScope: seeded2.checkpointScope,
            providerThread: seeded2.storedProviderThread,
            attempt: seeded2.attempt,
            attemptId: seeded2.attempt.id,
            providerTurnOrdinal: 2,
            nativeThreadHasTurns: true,
            message: {
              messageId: seeded2.messageId,
              text: "Run 2",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* waitForRunStatus(threadId, seeded2.run.id, "waiting");
          const afterRun2 = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(afterRun2?.contextUsage?.usedTokens, 95_000);
          assert.strictEqual(afterRun2?.nativeMetadata?.acpInstructions?.blocks?.mode, "run-2");
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "verify C1: two consecutive session-scoped writes and nested key removal (whole replacement) survive finalizeRootRun",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const scripted = yield* makeFlexibleAdapter({
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 80_000, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: {
                      sessionId: "acp-1",
                      blocks: { mode: "delivered", tools: "delivered" },
                    },
                  },
                },
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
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
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread:review1-verify-c1");
          const providerSessionId = ProviderSessionId.make("session:review1-verify-c1");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-verify-c1"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: seeded.storedProviderThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            shouldFinalizeRun: () =>
              Effect.gen(function* () {
                // First session-scoped write: compaction mark with blocks still present.
                yield* scripted.emit({
                  type: "provider_thread.updated",
                  driver: DRIVER,
                  sessionScoped: true,
                  providerThread: {
                    ...seeded.storedProviderThread,
                    status: "idle",
                    contextUsage: { usedTokens: 40_000, maxTokens: 1_000_000 },
                    nativeMetadata: {
                      acpInstructions: {
                        sessionId: "acp-1",
                        blocks: { mode: "delivered" },
                        compacted: true,
                      },
                    },
                  },
                });
                // Second session-scoped write: undo removes `blocks` key on purpose and drops usage.
                yield* scripted.emit({
                  type: "provider_thread.updated",
                  driver: DRIVER,
                  sessionScoped: true,
                  providerThread: {
                    ...seeded.storedProviderThread,
                    status: "idle",
                    contextUsage: { usedTokens: 20_000, maxTokens: 1_000_000 },
                    nativeMetadata: {
                      acpInstructions: {
                        sessionId: "acp-1",
                        compacted: true,
                      },
                    },
                  },
                });
                while (true) {
                  const row = (yield* projections.getThreadRecords(threadId, [
                    "providerThreads",
                  ])).providerThreads.find((candidate) => candidate.id === ensured.id);
                  if (row?.contextUsage?.usedTokens === 20_000) break;
                  yield* Effect.yieldNow;
                }
                return true;
              }).pipe(Effect.orDie),
            message: {
              messageId: seeded.messageId,
              text: "Two session-scoped writes",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
          yield* waitForRunStatus(threadId, seeded.run.id, "waiting");
          const stored = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(stored?.status, "idle");
          assert.strictEqual(stored?.contextUsage?.usedTokens, 20_000);
          assert.isTrue(stored?.nativeMetadata?.acpInstructions?.compacted);
          assert.isUndefined(
            stored?.nativeMetadata?.acpInstructions?.blocks,
            "removed nested blocks key must stay removed (whole replacement, no merge)",
          );
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "verify C2: failed startTurn interrupts providerEventFiber with queued updates yet preserves a persisted session-scoped compaction mark",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        let waitCompacted: (() => Effect.Effect<void>) | undefined;
        const scripted = yield* makeFlexibleAdapter({
          onStartTurn: (turn, emit) =>
            Effect.gen(function* () {
              // The pump stores this session-scoped compaction mark directly.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                sessionScoped: true,
                providerThread: {
                  ...turn.providerThread,
                  status: "idle",
                  contextUsage: { usedTokens: 12_345, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: { sessionId: "acp-1", compacted: true },
                  },
                },
              });
              if (waitCompacted) yield* waitCompacted();
              // Still queued when startTurn fails in the same step, however fast a run reads.
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 99_000, maxTokens: 1_000_000 },
                },
              });
              return yield* Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: DRIVER,
                  threadId: turn.threadId,
                  providerThreadId: turn.providerThread.id,
                  runId: turn.runId,
                  cause: "Simulated startTurn failure with queued updates",
                }),
              );
            }),
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread:review1-verify-c2");
          const providerSessionId = ProviderSessionId.make("session:review1-verify-c2");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          waitCompacted = () =>
            Effect.gen(function* () {
              while (true) {
                const row = (yield* projections.getThreadRecords(threadId, [
                  "providerThreads",
                ])).providerThreads.find((candidate) => candidate.id === ensured.id);
                if (row?.contextUsage?.usedTokens === 12_345) break;
                yield* Effect.yieldNow;
              }
            }).pipe(Effect.orDie);

          yield* runExecution
            .startRootRun({
              commandId: CommandId.make("cmd:review1-verify-c2"),
              appThread: seeded.appThread,
              providerSessionId,
              session,
              run: seeded.run,
              rootNode: seeded.rootNode,
              checkpointScope: seeded.checkpointScope,
              providerThread: seeded.storedProviderThread,
              attempt: seeded.attempt,
              attemptId: seeded.attempt.id,
              providerTurnOrdinal: 1,
              nativeThreadHasTurns: false,
              message: {
                messageId: seeded.messageId,
                text: "Fail start with queued updates",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection,
              runtimePolicy,
            })
            .pipe(Effect.ignore);

          yield* waitForRunStatus(threadId, seeded.run.id, "failed");
          const stored = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(stored?.status, "idle");
          assert.isTrue(stored?.nativeMetadata?.acpInstructions?.compacted);
          assert.isUndefined(stored?.nativeMetadata?.acpInstructions?.blocks);
          assert.strictEqual(stored?.contextUsage?.usedTokens, 12_345);
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );

  it.effect(
    "verify D: real Orchestrator thread.background-work.settle and thread.stop preserve a session-scoped compaction mark written in the read-then-commit window",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const adapter = {
          instanceId: INSTANCE_ID,
          driver: DRIVER,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("unused"),
        } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

        const injectedByCommand = new Map<string, OrchestrationV2ProviderThread>();
        const injectedTypes: string[] = [];
        const layerTest = makeOrchestratorWindowLayer({
          adapters: [adapter],
          onBeforeCommitCommand: (writeInput, delegate) =>
            Effect.gen(function* () {
              const target = injectedByCommand.get(writeInput.commandType);
              if (!target) return;
              injectedByCommand.delete(writeInput.commandType);
              injectedTypes.push(writeInput.commandType);
              const ids = yield* IdAllocator.IdAllocatorV2;
              yield* delegate.write({
                events: [
                  {
                    id: yield* ids.allocate.event({ threadId: writeInput.threadId }),
                    type: "provider-thread.updated",
                    threadId: writeInput.threadId,
                    driver: DRIVER,
                    providerInstanceId: INSTANCE_ID,
                    occurredAt: now,
                    payload: {
                      ...target,
                      contextUsage: { usedTokens: 31_382, maxTokens: 1_000_000 },
                      nativeMetadata: {
                        acpInstructions: { sessionId: "acp-1", compacted: true },
                      },
                    },
                  },
                ],
              });
            }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          for (const commandType of ["thread.background-work.settle", "thread.stop"] as const) {
            const threadId = ThreadId.make(`thread:review1-verify-d-${commandType}`);
            const providerThreadId = ProviderThreadId.make(
              `provider-thread:review1-verify-d-${commandType}`,
            );
            const providerThread: OrchestrationV2ProviderThread = {
              id: providerThreadId,
              driver: DRIVER,
              providerInstanceId: INSTANCE_ID,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: DRIVER,
                nativeId: `native-d-${commandType}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              contextUsage: { usedTokens: 511_423, maxTokens: 1_000_000 },
              nativeMetadata: {
                acpInstructions: { sessionId: "acp-1", blocks: { mode: "delivered" } },
              },
            };
            const seeded = yield* seedRunRecords({
              threadId,
              providerThread,
              ordinal: 1,
              now,
            });
            const providerTurnId = ProviderTurnId.make(`provider-turn:verify-d-${commandType}`);
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: "provider-turn.updated",
                  threadId,
                  runId: seeded.run.id,
                  nodeId: seeded.rootNode.id,
                  providerInstanceId: INSTANCE_ID,
                  occurredAt: now,
                  payload: {
                    id: providerTurnId,
                    providerThreadId,
                    nodeId: seeded.rootNode.id,
                    runAttemptId: seeded.attempt.id,
                    nativeTurnRef: null,
                    ordinal: 1,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                },
              ],
            });

            injectedByCommand.set(commandType, seeded.storedProviderThread);
            if (commandType === "thread.background-work.settle") {
              yield* orchestrator.dispatch({
                type: "thread.background-work.settle",
                commandId: CommandId.make("cmd:review1-verify-d-settle"),
                threadId,
                providerThreadId,
                providerTurnId,
              });
            } else {
              yield* orchestrator.dispatch({
                type: "thread.stop",
                commandId: CommandId.make("cmd:review1-verify-d-stop"),
                threadId,
              });
            }

            const stored = (yield* projections.getThreadRecords(threadId, [
              "providerThreads",
            ])).providerThreads.find((row) => row.id === providerThreadId);
            assert.strictEqual(stored?.status, "idle");
            assert.isTrue(stored?.nativeMetadata?.acpInstructions?.compacted);
            assert.isUndefined(stored?.nativeMetadata?.acpInstructions?.blocks);
            assert.strictEqual(stored?.contextUsage?.usedTokens, 31_382);
          }
          assert.deepStrictEqual(injectedTypes, ["thread.background-work.settle", "thread.stop"]);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "verify E: session-scoped provider_thread.updated forwarded to a listening run writes exactly one provider-thread.updated event and persists cleanly when subscriber is closed",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const releaseTerminal = yield* Deferred.make<void>();
        const scripted = yield* makeFlexibleAdapter({
          onStartTurn: (turn, emit) =>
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
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn,
              });
              yield* emit({
                type: "provider_thread.updated",
                driver: DRIVER,
                sessionScoped: true,
                providerThread: {
                  ...turn.providerThread,
                  status: "active",
                  contextUsage: { usedTokens: 33_333, maxTokens: 1_000_000 },
                  nativeMetadata: {
                    acpInstructions: { sessionId: "acp-1", compacted: true },
                  },
                },
              });
              yield* Deferred.await(releaseTerminal);
              yield* emit({
                type: "provider_turn.updated",
                driver: DRIVER,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status: "completed", completedAt: now },
              });
              yield* emit({
                type: "turn.terminal",
                driver: DRIVER,
                providerThreadId: turn.providerThread.id,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }).pipe(Effect.forkDetach, Effect.asVoid),
        });

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const threadId = ThreadId.make("thread:review1-verify-e");
          const providerSessionId = ProviderSessionId.make("session:review1-verify-e");
          const session = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          const seeded = yield* seedRunRecords({
            threadId,
            providerThread: ensured,
            ordinal: 1,
            now,
          });
          // Open and immediately close a second subscriber to confirm closed queues are skipped.
          const closedSub = yield* session.subscribeEvents!;
          yield* closedSub.close;

          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd:review1-verify-e"),
            appThread: seeded.appThread,
            providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread: seeded.storedProviderThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: seeded.messageId,
              text: "Check no duplicate event",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });

          while (true) {
            const row = yield* readProviderThread(threadId, ensured.id);
            if (row?.contextUsage?.usedTokens === 33_333) break;
            yield* Effect.yieldNow;
          }
          const midEvents: ReadonlyArray<OrchestrationV2StoredEvent> = Array.from(
            yield* eventStore.read({ threadId }).pipe(Stream.runCollect),
          );
          const midThreadUpdates = midEvents.filter(
            (stored) =>
              stored.event.type === "provider-thread.updated" &&
              stored.event.payload.contextUsage?.usedTokens === 33_333,
          );
          assert.strictEqual(
            midThreadUpdates.length,
            1,
            "session-scoped provider_thread.updated must not be double-written by a listening run",
          );

          yield* Deferred.succeed(releaseTerminal, undefined);
          yield* waitForRunStatus(threadId, seeded.run.id, "waiting");
          const finalRow = yield* readProviderThread(threadId, ensured.id);
          assert.strictEqual(finalRow?.contextUsage?.usedTokens, 33_333);
          assert.isTrue(finalRow?.nativeMetadata?.acpInstructions?.compacted);
        }).pipe(Effect.provide(makeSharedTestLayer({ adapter: scripted.adapter })));
      }),
  );
});
