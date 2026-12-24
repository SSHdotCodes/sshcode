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
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { ClaudeOrchestratorReplayHarness } from "./Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { CodexOrchestratorReplayHarness } from "./Adapters/CodexAdapterV2.testkit.ts";
import {
  materializeMuseReplayWorkspace,
  MuseOrchestratorReplayHarness,
} from "./Adapters/MuseAdapterV2.testkit.ts";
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
import { provideDeterministicTestRuntime } from "./testkit/DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "./testkit/fixtures/index.ts";
import { materializeFixtureInput, projectionFor } from "./testkit/fixtures/shared.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./testkit/ProviderReplayHarness.ts";
import {
  materializeMuseReplayAdapterChanges,
  materializeReplayTranscriptRuntimeInstructions,
} from "./testkit/ReplayRuntimeInstructions.ts";

const DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const INSTANCE_ID_B = ProviderInstanceId.make("codex-b");
const modelSelection: ModelSelection = { instanceId: INSTANCE_ID, model: "gpt-5.4" };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43131),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-status-writes")),
  getDescriptor: Effect.die("unused"),
});

const readTranscript = Effect.fn("readStatusWritesReplayTranscript")(function* (file: URL) {
  return yield* readProviderReplayTranscript(file);
}, Effect.provide(NodeServices.layer));

function makeOrchestratorAndTurnStartLayer(input: {
  readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly onBeforeCommitCommand?: (
    writeInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0],
    delegate: EventSink.EventSinkV2["Service"],
  ) => Effect.Effect<void>;
  /** Runs before each `writeWithEffects`, as `onBeforeCommitCommand` does for commands. */
  readonly onBeforeWriteWithEffects?: (
    writeInput: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0],
    delegate: EventSink.EventSinkV2["Service"],
  ) => Effect.Effect<void>;
  readonly onTryHandlePromptCommand?: (
    delegate: EventSink.EventSinkV2["Service"],
  ) => Effect.Effect<boolean>;
  readonly adaptersLayer?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly settingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService>;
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
  let sinkDelegate: EventSink.EventSinkV2["Service"] | undefined;
  const layerSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      sinkDelegate = delegate;
      return EventSink.EventSinkV2.of({
        ...delegate,
        commitCommand: (writeInput) =>
          (input.onBeforeCommitCommand?.(writeInput, delegate) ?? Effect.void).pipe(
            Effect.andThen(delegate.commitCommand(writeInput)),
          ),
        writeWithEffects: (writeInput) =>
          (input.onBeforeWriteWithEffects?.(writeInput, delegate) ?? Effect.void).pipe(
            Effect.andThen(delegate.writeWithEffects(writeInput)),
          ),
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
        ServerConfig.layerTest(process.cwd(), { prefix: "status-writes-ingest-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  const layerAdapters = input.adaptersLayer ?? ProviderAdapterRegistry.layerSingle(input.adapter);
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
    ensureScope: (scope) => Effect.succeed(scope),
    prepareRootRunScope: (scopeInput) =>
      Effect.succeed({
        id: CheckpointScopeId.make(`scope:${scopeInput.threadId}:${scopeInput.runId}`),
        threadId: scopeInput.threadId,
        runId: scopeInput.runId,
        nodeId: scopeInput.rootNodeId,
        parentScopeId: null,
        providerThreadId: scopeInput.providerThreadId,
        kind: "root_run" as const,
        ordinalWithinParent: 1,
        advancesAppRunCount: true,
        cwd: scopeInput.cwd,
        createdAt: scopeInput.createdAt,
      }),
  });
  const layerRunExecution = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        layerCheckpoint,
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
            ServerConfig.layerTest(process.cwd(), { prefix: "status-writes-handoff-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
        layerSink,
        IdAllocator.layer,
        layerStores,
        layerSessionManager,
        layerRunExecution,
        RuntimePolicy.layer,
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed({ _tag: "None" } as never),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () =>
            input.onTryHandlePromptCommand !== undefined && sinkDelegate !== undefined
              ? input.onTryHandlePromptCommand(sinkDelegate)
              : Effect.succeed(false),
        }),
        NodeServices.layer,
      ),
    ),
  );
  const layerProviderSwitch = ProviderSwitchService.layer.pipe(Layer.provide(layerAdapters));
  const layerThreadFork = ThreadForkService.layer.pipe(
    Layer.provide(Layer.merge(IdAllocator.layer, layerAdapters)),
  );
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
            ServerConfig.layerTest(process.cwd(), { prefix: "status-writes-handoff-" }).pipe(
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
      ),
    ),
  );
  return Layer.mergeAll(
    layerStores,
    layerSink,
    IdAllocator.layer,
    layerOrchestrator,
    layerTurnStart,
    layerSessionManager,
    NodeServices.layer,
  );
}

const seedRun = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly messageText?: string;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const runId = RunId.make(`run-${input.threadId}-${input.ordinal}`);
  const attemptId = RunAttemptId.make(`attempt-${input.threadId}-${input.ordinal}`);
  const rootNodeId = NodeId.make(`node-${input.threadId}-${input.ordinal}`);
  const messageId = MessageId.make(`message-${input.threadId}-${input.ordinal}`);
  const scopeId = CheckpointScopeId.make(`scope-${input.threadId}`);
  const runStatus = input.runStatus ?? "running";
  const attemptStatus =
    runStatus === "starting" ? "pending" : runStatus === "completed" ? "completed" : "running";
  const appThread: OrchestrationV2AppThread = {
    id: input.threadId,
    projectId: ProjectId.make("project-status-writes"),
    title: "Status writes",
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
    completedAt: runStatus === "completed" ? input.now : null,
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
    completedAt: attemptStatus === "completed" ? input.now : null,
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
    completedAt: attemptStatus === "completed" ? input.now : null,
  };
  const events: OrchestrationV2DomainEvent[] = [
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
    {
      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
      type: "provider-thread.updated" as const,
      threadId: input.threadId,
      driver: DRIVER,
      providerInstanceId: INSTANCE_ID,
      occurredAt: input.now,
      payload: input.providerThread,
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
        text: input.messageText ?? `Prompt ${input.ordinal}`,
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
  return { appThread, checkpointScope, run, attempt, rootNode, messageId };
});

describe("the final stored row matches the adapter's last report", () => {
  it.effect("Claude Code: a normal turn stores the adapter's last reading and metadata", () =>
    Effect.gen(function* () {
      const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find(({ name }) => name === "simple")!;
      const provider = fixture.providers.find(({ driver }) => driver === "claudeAgent")!;
      const raw = yield* readTranscript(provider.transcriptFile);
      const replayTranscript = materializeReplayTranscriptRuntimeInstructions(raw, {
        driver: provider.driver,
        model: provider.modelSelection.model,
      });
      const fixtureInput = fixture.buildInput();
      const workspace = yield* checkpointWorkspace(
        "status-claude-simple",
        fixtureInput.workspaceFiles,
      );
      const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript(replayTranscript);
      const materialized = yield* materializeFixtureInput({
        scenario: "simple",
        fixtureInput,
        driver: provider.driver,
        modelSelection: provider.modelSelection,
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);

      const result = yield* runOrchestratorV2ProviderReplayScenario(
        {
          name: "status/simple/claudeAgent",
          transcript,
          commands: materialized.commands,
          steps: materialized.steps,
          projectionThreadIds: materialized.projectionThreadIds,
          runtimePolicyOverride: { ...provider.runtimePolicyOverride, cwd: workspace },
        },
        ClaudeOrchestratorReplayHarness,
      ).pipe(provideDeterministicTestRuntime);

      const projection = projectionFor(result, "simple");
      const finalThread = projection.providerThreads[0];
      assert.isDefined(finalThread);
      assert.strictEqual(finalThread.status, "idle");

      // Compare final stored nativeMetadata and contextUsage against the last adapter-emitted
      // provider-thread.updated event prior to finalizeRootRun's status write.
      const threadEvents = result.domainEvents.filter(
        (event) => event.type === "provider-thread.updated" && event.payload.id === finalThread.id,
      );
      assert.isAtLeast(threadEvents.length, 2);
      const lastBeforeFinal = threadEvents.at(-2)!;
      assert.strictEqual(lastBeforeFinal.type, "provider-thread.updated");
      if (lastBeforeFinal.type === "provider-thread.updated") {
        assert.deepStrictEqual(
          finalThread.nativeMetadata ?? null,
          lastBeforeFinal.payload.nativeMetadata ?? null,
        );
        assert.deepStrictEqual(
          finalThread.contextUsage ?? null,
          lastBeforeFinal.payload.contextUsage ?? null,
        );
      }

      // Verify Claude's reported turn usage landed intact on the stored provider turn
      // (assistant frame usage: 3 + 2338 + 9455 + 1 = 11797; turnTokenUsage inputTokens = 3 + 2338 + 9455 = 11796).
      const turn = projection.providerTurns[0];
      assert.isDefined(turn?.tokenUsage);
      assert.strictEqual(turn.tokenUsage.maxTokens, 200_000);
      assert.strictEqual(turn.tokenUsage.usedTokens, 3 + 2338 + 9455 + 1);
      assert.isDefined(turn?.turnTokenUsage);
      assert.strictEqual(turn.turnTokenUsage.inputTokens, 3 + 2338 + 9455);
      assert.strictEqual(turn.turnTokenUsage.outputTokens, 6);
    }).pipe(Effect.scoped),
  );

  it.effect("Codex: a normal turn stores the adapter's last reading and metadata", () =>
    Effect.gen(function* () {
      const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find(({ name }) => name === "simple")!;
      const provider = fixture.providers.find(({ driver }) => driver === "codex")!;
      const raw = yield* readTranscript(provider.transcriptFile);
      const replayTranscript = materializeReplayTranscriptRuntimeInstructions(raw, {
        driver: provider.driver,
        model: provider.modelSelection.model,
      });
      const fixtureInput = fixture.buildInput();
      const workspace = yield* checkpointWorkspace(
        "status-codex-simple",
        fixtureInput.workspaceFiles,
      );
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(replayTranscript, workspace),
      );
      const materialized = yield* materializeFixtureInput({
        scenario: "simple",
        fixtureInput,
        driver: provider.driver,
        modelSelection: provider.modelSelection,
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);

      const result = yield* runOrchestratorV2ProviderReplayScenario(
        {
          name: "status/simple/codex",
          transcript,
          commands: materialized.commands,
          steps: materialized.steps,
          projectionThreadIds: materialized.projectionThreadIds,
          runtimePolicyOverride: { ...provider.runtimePolicyOverride, cwd: workspace },
        },
        CodexOrchestratorReplayHarness,
      ).pipe(provideDeterministicTestRuntime);

      const projection = projectionFor(result, "simple");
      const finalThread = projection.providerThreads[0];
      assert.isDefined(finalThread);
      assert.strictEqual(finalThread.status, "idle");

      const threadEvents = result.domainEvents.filter(
        (event) => event.type === "provider-thread.updated" && event.payload.id === finalThread.id,
      );
      assert.isAtLeast(threadEvents.length, 2);
      const lastBeforeFinal = threadEvents.at(-2)!;
      assert.strictEqual(lastBeforeFinal.type, "provider-thread.updated");
      if (lastBeforeFinal.type === "provider-thread.updated") {
        assert.deepStrictEqual(
          finalThread.nativeMetadata ?? null,
          lastBeforeFinal.payload.nativeMetadata ?? null,
        );
        assert.deepStrictEqual(
          finalThread.contextUsage ?? null,
          lastBeforeFinal.payload.contextUsage ?? null,
        );
      }

      // Verify Codex's reported thread/tokenUsage/updated landed intact.
      const turn = projection.providerTurns[0];
      assert.isDefined(turn?.tokenUsage);
      assert.strictEqual(turn.tokenUsage.usedTokens, 22_737);
      assert.strictEqual(turn.tokenUsage.maxTokens, 258_400);
    }).pipe(Effect.scoped),
  );

  it.effect("Muse: a multi-turn replay stores Muse's last context reading", () =>
    Effect.gen(function* () {
      const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find(({ name }) => name === "multi_turn")!;
      const provider = fixture.providers.find(({ driver }) => driver === "muse")!;
      const raw = yield* readTranscript(provider.transcriptFile);
      const replayTranscript = materializeMuseReplayAdapterChanges(
        materializeReplayTranscriptRuntimeInstructions(raw, {
          driver: provider.driver,
          model: provider.modelSelection.model,
        }),
      );
      const fixtureInput = fixture.buildInput();
      const workspace = yield* checkpointWorkspace(
        "status-muse-multi",
        fixtureInput.workspaceFiles,
      );
      const transcript = yield* MuseOrchestratorReplayHarness.decodeTranscript(
        yield* materializeMuseReplayWorkspace(replayTranscript, workspace),
      );
      const materialized = yield* materializeFixtureInput({
        scenario: "multi_turn",
        fixtureInput,
        driver: provider.driver,
        modelSelection: provider.modelSelection,
      }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);

      const result = yield* runOrchestratorV2ProviderReplayScenario(
        {
          name: "status/multi_turn/muse",
          transcript,
          commands: materialized.commands,
          steps: materialized.steps,
          projectionThreadIds: materialized.projectionThreadIds,
          runtimePolicyOverride: { ...provider.runtimePolicyOverride, cwd: workspace },
        },
        MuseOrchestratorReplayHarness,
      ).pipe(provideDeterministicTestRuntime);

      const projection = projectionFor(result, "multi_turn");
      const finalThread = projection.providerThreads[0];
      assert.isDefined(finalThread);
      assert.strictEqual(finalThread.status, "idle");
      assert.strictEqual(finalThread.contextUsage?.usedTokens, 32_769);
      assert.strictEqual(finalThread.contextUsage?.maxTokens, 1_007_997);
    }).pipe(Effect.scoped),
  );
});

describe("status writes keep a mark stored while they ran", () => {
  it.effect("settling background work keeps a compaction mark while it clears the roster", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:status-settle-bg");
      const providerThreadId = ProviderThreadId.make("provider-thread:status-settle-bg");
      const providerTurnId = ProviderTurnId.make("provider-turn:status-settle-bg");
      const adapter = {
        instanceId: INSTANCE_ID,
        driver: DRIVER,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("unused"),
      } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

      let seededThread: OrchestrationV2ProviderThread | undefined;
      let injected = false;
      const layer = makeOrchestratorAndTurnStartLayer({
        adapter,
        onBeforeCommitCommand: (writeInput, delegate) =>
          Effect.gen(function* () {
            if (
              injected ||
              writeInput.commandType !== "thread.background-work.settle" ||
              !seededThread
            )
              return;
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
                      acpInstructions: { sessionId: "acp-bg", compacted: true },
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

        // Completed run (so settleInterruptedRun is skipped) with non-empty pendingBackgroundTasks
        // so ONLY settleBackgroundWork (Orchestrator.ts:10273) emits provider-thread.updated.
        const providerThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver: DRIVER, nativeId: "native-bg-1", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [
            {
              taskId: "bg-task-1",
              description: "background shell",
              kind: "command",
            },
          ],
          createdAt: now,
          updatedAt: now,
          contextUsage: { usedTokens: 511_423, maxTokens: 1_000_000 },
          nativeMetadata: {
            acpInstructions: { sessionId: "acp-bg", blocks: { mode: "delivered" } },
          },
        };
        seededThread = providerThread;
        const seeded = yield* seedRun({
          threadId,
          providerThread,
          ordinal: 1,
          now,
          runStatus: "completed",
        });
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
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });

        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("cmd:status-settle-bg"),
          threadId,
          providerThreadId,
          providerTurnId,
        });
        assert.isTrue(injected);
        const stored = (yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((row) => row.id === providerThreadId);
        assert.strictEqual(stored?.status, "idle");
        assert.deepStrictEqual(stored?.pendingBackgroundTasks, []);
        assert.isTrue(
          stored?.nativeMetadata?.acpInstructions?.compacted,
          "settleBackgroundWork must preserve newer compacted mark",
        );
        assert.isUndefined(stored?.nativeMetadata?.acpInstructions?.blocks);
        assert.strictEqual(stored?.contextUsage?.usedTokens, 31_382);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a sign-out before the turn starts keeps a compaction mark written meanwhile", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:status-ptss-signout");
      const providerThreadId = ProviderThreadId.make("provider-thread:status-ptss-signout");
      const adapter = {
        instanceId: INSTANCE_ID,
        driver: DRIVER,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("unused"),
      } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

      let seededThread: OrchestrationV2ProviderThread | undefined;
      let injected = false;
      const layer = makeOrchestratorAndTurnStartLayer({
        adapter,
        onTryHandlePromptCommand: (delegate) =>
          Effect.gen(function* () {
            if (!seededThread) return false;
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
                      acpInstructions: { sessionId: "acp-signout", compacted: true },
                    },
                  },
                },
              ],
            });
            return true;
          }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
      });

      yield* Effect.gen(function* () {
        const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const providerThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          providerSessionId: ProviderSessionId.make("session:status-ptss-signout"),
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver: DRIVER, nativeId: "native-signout-1", strength: "strong" },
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
            acpInstructions: { sessionId: "acp-signout", blocks: { mode: "delivered" } },
          },
        };
        seededThread = providerThread;
        const seeded = yield* seedRun({
          threadId,
          providerThread,
          ordinal: 1,
          now,
          runStatus: "starting",
          messageText: "/logout",
        });

        yield* turnStart.start({ threadId, runId: seeded.run.id });
        assert.isTrue(injected);
        const stored = (yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((row) => row.id === providerThreadId);
        assert.strictEqual(stored?.status, "idle");
        assert.isTrue(
          stored?.nativeMetadata?.acpInstructions?.compacted,
          "ProviderTurnStartService sign-out status write must preserve newer compacted mark",
        );
        assert.isUndefined(stored?.nativeMetadata?.acpInstructions?.blocks);
        assert.strictEqual(stored?.contextUsage?.usedTokens, 31_382);
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("which stored row a status write keeps", () => {
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const layerSinkTest = Layer.mergeAll(
    EventSink.layer.pipe(Layer.provide(layerStores)),
    layerStores,
    IdAllocator.layer,
  );

  it.effect(
    "an unstored row, a replaced or cross-driver native session, and a re-written payload",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:status-session-eq");
        const providerThreadId = ProviderThreadId.make("provider-thread:status-session-eq");
        const emit = (payload: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            yield* eventSink.write({
              events: [
                {
                  id: yield* ids.allocate.event({ threadId }),
                  type: "provider-thread.updated",
                  threadId,
                  providerInstanceId: payload.providerInstanceId,
                  occurredAt: now,
                  payload,
                },
              ],
            });
            return (yield* projections.getThreadRecords(threadId, [
              "providerThreads",
            ])).providerThreads.find((row) => row.id === providerThreadId)!;
          });

        // Create parent app thread only (no provider thread row yet).
        yield* eventSink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "thread.created",
              threadId,
              providerInstanceId: INSTANCE_ID,
              occurredAt: now,
              payload: {
                id: threadId,
                projectId: ProjectId.make("project-status-writes-eq"),
                title: "Session equality",
                createdBy: "user",
                creationSource: "web",
                providerInstanceId: INSTANCE_ID,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            },
          ],
        });

        const base: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          nativeMetadata: { codexAdditionalContextDigest: "initial-unstored" },
          contextUsage: { usedTokens: 1_000 },
        };

        // 1. Unstored row: tagged status write writes its own metadata & usage.
        const afterFirst = yield* emit(EventSink.providerThreadStatusWrite({ ...base }));
        assert.strictEqual(
          afterFirst.nativeMetadata?.codexAdditionalContextDigest,
          "initial-unstored",
        );
        assert.strictEqual(afterFirst.contextUsage?.usedTokens, 1_000);

        // 2. Same missing nativeThreadRef (null === null): tagged status write keeps stored.
        const afterNullStatus = yield* emit(
          EventSink.providerThreadStatusWrite({
            ...base,
            status: "idle",
            nativeMetadata: { codexAdditionalContextDigest: "stale-null" },
            contextUsage: { usedTokens: 9_999 },
          }),
        );
        assert.strictEqual(afterNullStatus.status, "idle");
        assert.strictEqual(
          afterNullStatus.nativeMetadata?.codexAdditionalContextDigest,
          "initial-unstored",
        );
        assert.strictEqual(afterNullStatus.contextUsage?.usedTokens, 1_000);

        // 3. null -> driver:nativeId counts as replaced session: writes payload's own values.
        const assignedRef = { driver: DRIVER, nativeId: "sess-1", strength: "strong" as const };
        const afterAssign = yield* emit(
          EventSink.providerThreadStatusWrite({
            ...base,
            nativeThreadRef: assignedRef,
            status: "active",
            nativeMetadata: { codexAdditionalContextDigest: "sess-1-digest" },
            contextUsage: { usedTokens: 20_000 },
          }),
        );
        assert.strictEqual(
          afterAssign.nativeMetadata?.codexAdditionalContextDigest,
          "sess-1-digest",
        );
        assert.strictEqual(afterAssign.contextUsage?.usedTokens, 20_000);

        // 4. Account move keeping same driver:nativeId under a different providerInstanceId:
        //    same native session -> keeps stored values!
        const taggedAccountMove = EventSink.providerThreadStatusWrite({
          ...afterAssign,
          providerInstanceId: ProviderInstanceId.make("codex-account-2"),
          status: "idle",
          nativeMetadata: { codexAdditionalContextDigest: "stale-move" },
          contextUsage: { usedTokens: 500_000 },
        });
        const afterMove = yield* emit(taggedAccountMove);
        assert.strictEqual(
          afterMove.providerInstanceId,
          ProviderInstanceId.make("codex-account-2"),
        );
        assert.strictEqual(afterMove.nativeMetadata?.codexAdditionalContextDigest, "sess-1-digest");
        assert.strictEqual(afterMove.contextUsage?.usedTokens, 20_000);

        // 5. Re-using the same tagged payload object (as retrySqliteTransaction does on retry)
        //    still sees the tag in the WeakSet.
        yield* emit({
          ...afterMove,
          nativeMetadata: { codexAdditionalContextDigest: "newer-on-retry" },
          contextUsage: { usedTokens: 12_345 },
        });
        const afterRetry = yield* emit(taggedAccountMove);
        assert.strictEqual(
          afterRetry.nativeMetadata?.codexAdditionalContextDigest,
          "newer-on-retry",
        );
        assert.strictEqual(afterRetry.contextUsage?.usedTokens, 12_345);

        // 6. Different driver reusing same row id: replaced session -> writes payload's own values.
        const otherDriver = ProviderDriverKind.make("claudeAgent");
        const afterDriverSwap = yield* emit(
          EventSink.providerThreadStatusWrite({
            ...afterRetry,
            driver: otherDriver,
            nativeThreadRef: { driver: otherDriver, nativeId: "sess-1", strength: "strong" },
            nativeMetadata: { claudeAttachmentBudget: { bytesUsed: 42, pagesUsed: 1 } },
            contextUsage: null,
          }),
        );
        assert.deepStrictEqual(afterDriverSwap.nativeMetadata, {
          claudeAttachmentBudget: { bytesUsed: 42, pagesUsed: 1 },
        });
        assert.isNull(afterDriverSwap.contextUsage);
      }).pipe(Effect.provide(layerSinkTest)),
  );
});

describe("bookkeeping writes keep a mark stored while they ran", () => {
  it.effect("a message to a warm thread keeps a compaction mark stored before it commits", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:status-dispatch-window");
      const providerThreadId = ProviderThreadId.make("provider-thread:status-dispatch-window");
      const adapter = {
        instanceId: INSTANCE_ID,
        driver: DRIVER,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("unused"),
      } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

      let seededThread: OrchestrationV2ProviderThread | undefined;
      let injected = false;
      const layer = makeOrchestratorAndTurnStartLayer({
        adapter,
        onBeforeCommitCommand: (writeInput, delegate) =>
          Effect.gen(function* () {
            if (injected || writeInput.commandType !== "message.dispatch" || !seededThread) return;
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
                      acpInstructions: { sessionId: "acp-dispatch", compacted: true },
                    },
                  },
                },
              ],
            });
          }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const providerThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          providerSessionId: ProviderSessionId.make("session:status-dispatch-window"),
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver: DRIVER, nativeId: "native-dispatch-1", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          contextUsage: { usedTokens: 511_423, maxTokens: 1_000_000 },
          nativeMetadata: {
            acpInstructions: { sessionId: "acp-dispatch", blocks: { mode: "delivered" } },
          },
        };
        seededThread = providerThread;
        yield* seedRun({
          threadId,
          providerThread,
          ordinal: 1,
          now,
          runStatus: "completed",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:status-dispatch-turn2"),
          threadId,
          messageId: MessageId.make("msg:status-dispatch-turn2"),
          text: "Turn 2",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        assert.isTrue(injected);
        const stored = (yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((row) => row.id === providerThreadId);
        assert.isTrue(
          stored?.nativeMetadata?.acpInstructions?.compacted,
          "message.dispatch bookkeeping write must not overwrite a newer session-scoped compacted mark",
        );
        assert.strictEqual(stored?.contextUsage?.usedTokens, 31_382);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("starting a queued message keeps a compaction mark stored before it commits", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:status-queued-start");
      const providerThreadId = ProviderThreadId.make("provider-thread:status-queued-start");
      let injected = false;
      const layer = makeOrchestratorAndTurnStartLayer({
        adapter: stubAdapter(),
        onBeforeWriteWithEffects: (writeInput, delegate) =>
          Effect.gen(function* () {
            const starts = writeInput.events.some(
              (event) =>
                event.type === "provider-thread.updated" &&
                event.payload.id === providerThreadId &&
                event.payload.lastRunOrdinal === 2,
            );
            if (injected || !starts) return;
            injected = true;
            yield* writeCompactionMark(
              delegate,
              warmProviderThread(threadId, providerThreadId, now),
            );
          }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        const seeded = yield* seedRun({
          threadId,
          providerThread: warmProviderThread(threadId, providerThreadId, now),
          ordinal: 1,
          now,
          runStatus: "running",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:status-queued-turn2"),
          threadId,
          messageId: MessageId.make("msg:status-queued-turn2"),
          text: "Turn 2",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        });
        // Turn 1 ends; the queue starts turn 2.
        const base = {
          threadId,
          runId: seeded.run.id,
          nodeId: seeded.rootNode.id,
          providerInstanceId: INSTANCE_ID,
          occurredAt: now,
        };
        yield* eventSink.write({
          events: [
            {
              ...base,
              id: yield* ids.allocate.event({ threadId }),
              type: "run-attempt.updated",
              payload: { ...seeded.attempt, status: "completed", completedAt: now },
            },
            {
              ...base,
              id: yield* ids.allocate.event({ threadId }),
              type: "node.updated",
              payload: { ...seeded.rootNode, status: "completed", completedAt: now },
            },
            {
              ...base,
              id: yield* ids.allocate.event({ threadId }),
              type: "run.updated",
              payload: { ...seeded.run, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        const stored = yield* storedProviderThread(threadId, providerThreadId, 2);
        assert.isTrue(injected);
        assert.isTrue(stored.nativeMetadata?.acpInstructions?.compacted);
        assert.strictEqual(stored.contextUsage?.usedTokens, 31_382);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a message moving to another provider keeps that provider's stored mark", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:status-switch");
      const activeId = ProviderThreadId.make("provider-thread:status-switch-a");
      const targetId = ProviderThreadId.make("provider-thread:status-switch-b");
      const target: OrchestrationV2ProviderThread = {
        ...warmProviderThread(threadId, targetId, now),
        providerInstanceId: INSTANCE_ID_B,
        providerSessionId: ProviderSessionId.make("session:status-switch-b"),
        nativeThreadRef: { driver: DRIVER, nativeId: "native-switch-b", strength: "strong" },
        status: "idle",
      };
      const adapterA = stubAdapter(INSTANCE_ID);
      const adapterB = stubAdapter(INSTANCE_ID_B);
      let injected = false;
      const layer = makeOrchestratorAndTurnStartLayer({
        adapter: adapterA,
        adaptersLayer: Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
          get: (id) => Effect.succeed(id === INSTANCE_ID_B ? adapterB : adapterA),
          list: () => Effect.succeed([INSTANCE_ID, INSTANCE_ID_B]),
          getMetadata: (id) =>
            Effect.succeed({
              driver: DRIVER,
              continuationKey: `codex:instance:${id}`,
              enabled: true,
              capabilities: CodexProviderCapabilitiesV2,
            }),
        }),
        settingsLayer: ServerSettings.layerTest({
          providerInstances: { [INSTANCE_ID_B]: { driver: DRIVER, enabled: true } },
        }).pipe(Layer.orDie),
        onBeforeCommitCommand: (writeInput, delegate) =>
          Effect.gen(function* () {
            if (injected || writeInput.commandType !== "message.dispatch") return;
            injected = true;
            yield* writeCompactionMark(delegate, target);
          }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const ids = yield* IdAllocator.IdAllocatorV2;
        yield* seedRun({
          threadId,
          providerThread: warmProviderThread(threadId, activeId, now),
          ordinal: 1,
          now,
          runStatus: "completed",
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: DRIVER,
              providerInstanceId: INSTANCE_ID_B,
              occurredAt: now,
              payload: target,
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:status-switch-turn2"),
          threadId,
          messageId: MessageId.make("msg:status-switch-turn2"),
          text: "Turn 2",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID_B, model: "gpt-5.4" },
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        const stored = yield* storedProviderThread(threadId, targetId, 2);
        assert.isTrue(injected);
        assert.isTrue(stored.nativeMetadata?.acpInstructions?.compacted);
        assert.strictEqual(stored.contextUsage?.usedTokens, 31_382);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "a send-now that restarts the provider session keeps a mark stored before it commits",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:status-restart");
        const providerThreadId = ProviderThreadId.make("provider-thread:status-restart");
        const providerSessionId = ProviderSessionId.make("session:status-restart");
        const providerThread = {
          ...warmProviderThread(threadId, providerThreadId, now),
          providerSessionId,
          status: "active" as const,
        };
        let injected = false;
        const layer = makeOrchestratorAndTurnStartLayer({
          adapter: liveAdapter(),
          onBeforeCommitCommand: (writeInput, delegate) =>
            Effect.gen(function* () {
              if (injected || writeInput.commandType !== "message.dispatch") return;
              injected = true;
              yield* writeCompactionMark(delegate, providerThread);
            }).pipe(Effect.provide(IdAllocator.layer), Effect.orDie),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const ids = yield* IdAllocator.IdAllocatorV2;
          yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
          const seeded = yield* seedRun({ threadId, providerThread, ordinal: 1, now });
          yield* eventSink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId }),
                type: "provider-turn.updated",
                threadId,
                runId: seeded.run.id,
                nodeId: seeded.rootNode.id,
                providerInstanceId: INSTANCE_ID,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("provider-turn:status-restart"),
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
            type: "message.dispatch",
            commandId: CommandId.make("cmd:status-restart-turn2"),
            threadId,
            messageId: MessageId.make("msg:status-restart-turn2"),
            text: "Now, on the other model",
            attachments: [],
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4-other" },
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "restart_active", targetRunId: seeded.run.id },
          });
          const stored = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
            threadId,
            ["providerThreads"],
          )).providerThreads.find((row) => row.id === providerThreadId);
          assert.isTrue(injected);
          assert.notStrictEqual(stored?.providerSessionId, providerSessionId);
          assert.isTrue(stored?.nativeMetadata?.acpInstructions?.compacted);
          assert.strictEqual(stored?.contextUsage?.usedTokens, 31_382);
        }).pipe(Effect.provide(layer));
      }),
  );
});

/** An adapter the Orchestrator only plans with; it never opens a session. */
function stubAdapter(instanceId: ProviderInstanceId = INSTANCE_ID) {
  return {
    instanceId,
    driver: DRIVER,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("unused"),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
}

/** An adapter whose live session asks for a restart on any model change. */
function liveAdapter() {
  return {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "restart_session" as const }),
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
          events: Stream.never,
          hasPendingBackgroundWork: Effect.succeed(false),
          ensureThread: () => Effect.die("unused"),
          startTurn: () => Effect.die("unused"),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
}

/** A warm provider thread holding delivered instructions and a 511K reading. */
function warmProviderThread(
  threadId: ThreadId,
  id: ProviderThreadId,
  now: DateTime.Utc,
): OrchestrationV2ProviderThread {
  return {
    id,
    driver: DRIVER,
    providerInstanceId: INSTANCE_ID,
    providerSessionId: ProviderSessionId.make(`session:${id}`),
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver: DRIVER, nativeId: `native:${id}`, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    contextUsage: { usedTokens: 511_423, maxTokens: 1_000_000 },
    nativeMetadata: {
      acpInstructions: { sessionId: "acp-status", blocks: { mode: "delivered" } },
    },
  };
}

/** A session-scoped compaction mark and smaller reading, written as the pump would. */
const writeCompactionMark = Effect.fnUntraced(function* (
  sink: EventSink.EventSinkV2["Service"],
  thread: OrchestrationV2ProviderThread,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  yield* sink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId: thread.appThreadId! }),
        type: "provider-thread.updated",
        threadId: thread.appThreadId!,
        driver: DRIVER,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: thread.updatedAt,
        payload: {
          ...thread,
          contextUsage: { usedTokens: 31_382, maxTokens: 1_000_000 },
          nativeMetadata: { acpInstructions: { sessionId: "acp-status", compacted: true } },
        },
      },
    ],
  });
});

/** The stored row once the run it last started has the given ordinal. */
const storedProviderThread = (threadId: ThreadId, id: ProviderThreadId, lastRunOrdinal: number) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    while (true) {
      const row = (yield* projections.getThreadRecords(threadId, [
        "providerThreads",
      ])).providerThreads.find((candidate) => candidate.id === id);
      if (row !== undefined && row.lastRunOrdinal === lastRunOrdinal) return row;
      yield* Effect.yieldNow;
    }
  }).pipe(Effect.orDie);
