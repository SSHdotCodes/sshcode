import { AgentQueueOwner } from "../orchestration-v2/AgentQueueOwner.ts";
import { taskReference } from "../orchestration-v2/taskReference.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ServerConfig from "../config.ts";
import * as ApiKeyVault from "../secrets/ApiKeyVault.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import {
  CommandId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  type ChatAttachment,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  OrchestratorMcpAskUserResult,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpThreadSendResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  type ScheduledTask,
  RuntimeRequestId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
  ThreadId,
  ThreadMetadataMcpUpdateResult,
  TurnItemId,
} from "@t3tools/contracts";
import {
  DelegateTaskAnswer,
  ThreadInterruptAnswer,
  ThreadListAnswer,
  ThreadReadAnswer,
  ThreadWaitAnswer,
} from "./agentAnswers.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";

import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import {
  ProjectionStoreV2,
  threadShellFromProjection,
} from "../orchestration-v2/ProjectionStore.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { argumentDigest } from "../secrets/ToolDestination.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { layerDeferredMcpDispatcher } from "./DeferredMcpCatalog.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { delegatedTaskRun, hasPendingChildRuns } from "./OrchestratorMcpService.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({})),
  Layer.provide(
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/unused",
      folderForThread: () => Effect.succeedNone,
      isScratchProject: () => Effect.succeed(false),
    }),
  ),
  Layer.provide(
    Layer.mock(MonitorService.MonitorService)({
      canDeliver: () => true,
      ownsCwd: () => false,
      hasOpenWork: () => false,
    }),
  ),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.
const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexModel = "gpt-5.4";
const claudeModel = "claude-sonnet-4-6";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const createdThreadPrompt = "Complete the newly created ordinary thread.";
const createdThreadFailurePrompt = "Fail the created chat before provider output.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";

const decodeAskUserResult = Schema.decodeUnknownEffect(OrchestratorMcpAskUserResult);
const decodeCreateThreadsResult = Schema.decodeUnknownEffect(OrchestratorMcpCreateThreadsResult);
const decodeDelegateTaskResult = Schema.decodeUnknownEffect(DelegateTaskAnswer);
const decodeTaskCancelResult = Schema.decodeUnknownEffect(OrchestratorMcpTaskCancelResult);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(ThreadInterruptAnswer);
const decodeThreadListResult = Schema.decodeUnknownEffect(ThreadListAnswer);
const decodeThreadReadResult = Schema.decodeUnknownEffect(ThreadReadAnswer);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);
const decodeThreadWaitResult = Schema.decodeUnknownEffect(ThreadWaitAnswer);
const decodeThreadUpdateResultUnion = Schema.decodeUnknownEffect(ThreadMetadataMcpUpdateResult);
const decodeThreadUpdateResult = (input: unknown) =>
  decodeThreadUpdateResultUnion(input).pipe(
    Effect.map((result) => {
      if (!("commandId" in result)) {
        throw new Error("Expected a completed thread metadata update.");
      }
      return result;
    }),
  );

const taskForReference = (
  projection: Pick<OrchestrationV2ThreadProjection, "subagents">,
  reference: string,
) => {
  const task = projection.subagents.find((task) => taskReference(task.id) === reference);
  if (task === undefined) throw new Error(`Missing delegated task ${reference}`);
  return task;
};

const childThreadIdForReference = (
  projection: Pick<OrchestrationV2ThreadProjection, "subagents">,
  reference: string,
) => {
  const childThreadId = taskForReference(projection, reference).childThreadId;
  if (childThreadId === null) throw new Error(`Delegated task ${reference} has no child thread`);
  return childThreadId;
};

const runIdForTask = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "contextTransfers"
  >,
  task: OrchestrationV2ThreadProjection["subagents"][number],
) => delegatedTaskRun(projection, task)?.id;

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const claudeSelection = {
  instanceId: claudeInstanceId,
  model: claudeModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../orchestration-v2/testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(
      decodeURIComponent(delegatedTaskStatusTranscriptFile.pathname),
    );
    return yield* decodeProviderReplayNdjson(text);
  },
  Effect.provide(NodeServices.layer),
);

interface CapturedTurn {
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
}

function unsupported(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

function makeDeterministicAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly shouldComplete: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => boolean;
  readonly terminalGate?: (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Deferred.Deferred<void> | undefined;
  readonly response: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => string;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: sessionInput.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const publish = (providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
          Effect.forEach(providerEvents, (event) => PubSub.publish(events, event), {
            discard: true,
          });
        const runOrdinals = new Map<ProviderTurnId, number>();
        const turnInputs = new Map<ProviderTurnId, ProviderAdapter.ProviderAdapterV2TurnInput>();

        return {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  instanceId: input.instanceId,
                  threadId: turnInput.threadId,
                  text: turnInput.message.text,
                  ...(turnInput.message.attachments.length
                    ? { attachments: turnInput.message.attachments }
                    : {}),
                },
              ]);
              const eventTime = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.instanceId}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              runOrdinals.set(providerTurnId, turnInput.runOrdinal);
              turnInputs.set(providerTurnId, turnInput);
              yield* publish([
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.providerTurnOrdinal,
                    status: "running",
                    startedAt: eventTime,
                    completedAt: null,
                  },
                },
              ]);
              if (turnInput.message.text === createdThreadFailurePrompt) {
                yield* publish([
                  {
                    type: "turn.terminal",
                    driver: input.driver,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    runOrdinal: turnInput.runOrdinal,
                    failureItemOrdinal: turnInput.runOrdinal * 100 + 1,
                    status: "failed",
                    failure: {
                      class: "billing_error",
                      message: "Budget exhausted. Add credits or raise the spending limit.",
                      code: null,
                      retryable: false,
                    },
                    threadDisposition: "reusable",
                  },
                ]);
                return;
              }
              const terminalGate = input.terminalGate?.(turnInput);
              if (terminalGate !== undefined) {
                yield* Deferred.await(terminalGate);
              } else if (!input.shouldComplete(turnInput)) {
                return;
              }
              const response = input.response(turnInput);
              yield* publish([
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.providerTurnOrdinal,
                    status: "completed",
                    startedAt: eventTime,
                    completedAt: eventTime,
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.instanceId}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: "completed",
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.instanceId}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ]);
            }),
          steerTurn: () => Effect.void,
          interruptTurn: ({ providerThread, providerTurnId }) =>
            Effect.gen(function* () {
              const turnInput = turnInputs.get(providerTurnId);
              const completedAt = yield* DateTime.now;
              if (turnInput !== undefined) {
                yield* publish([
                  {
                    type: "provider_turn.updated",
                    driver: input.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: providerThread.id,
                      nodeId: turnInput.rootNodeId,
                      runAttemptId: turnInput.attemptId,
                      nativeTurnRef: {
                        driver: input.driver,
                        nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                        strength: "strong",
                      },
                      ordinal: turnInput.providerTurnOrdinal,
                      status: "interrupted",
                      startedAt: completedAt,
                      completedAt,
                    },
                  },
                ]);
              }
              yield* publish([
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: providerThread.id,
                  providerTurnId,
                  runOrdinal: runOrdinals.get(providerTurnId) ?? 1,
                  status: "interrupted",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ]);
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unsupported(input.driver, "readThreadSnapshot is unused in this test"),
          rollbackThread: () => unsupported(input.driver, "rollbackThread is unused in this test"),
          forkThread: () => unsupported(input.driver, "forkThread is unused in this test"),
        };
      }),
  };
}

function waitForProjection(
  orchestrator: Orchestrator.OrchestratorV2Shape,
  threadId: ThreadId,
  predicate: (projection: OrchestrationV2ThreadProjection) => boolean,
) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      if (predicate(projection)) {
        return projection;
      }
      yield* Effect.sleep("5 millis");
    }
    return yield* Effect.die(
      new Error(`Timed out waiting for orchestration projection ${threadId}.`),
    );
  });
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

/** Build a persisted-looking ScheduledTask from an upsert input for the in-memory stub. */
function scheduledTaskFromUpsert(input: ScheduledTaskUpsertInput): ScheduledTask {
  const timestamp = IsoDateTime.make("2026-07-01T09:00:00.000Z");
  return {
    id: input.id ?? ScheduledTaskId.make(`scheduled-task:${input.commandId ?? "stub"}`),
    title: input.title,
    prompt: input.prompt,
    enabled: input.enabled,
    schedule:
      input.schedule.type === "webhook"
        ? {
            type: "webhook",
            signature:
              input.schedule.signature == null
                ? null
                : {
                    header: input.schedule.signature.header,
                    encoding: input.schedule.signature.encoding,
                    prefix: input.schedule.signature.prefix,
                  },
          }
        : input.schedule,
    projectId: input.projectId,
    threadId: input.threadId ?? null,
    workspaceStrategy: input.workspaceStrategy,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    createdBy: input.createdBy ?? "user",
    creationSource: input.creationSource ?? "web",
    createdAt: timestamp,
    updatedAt: timestamp,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
}

const layerNoOpenCards = Layer.mock(ProjectionStoreV2)({
  getOpenSecretRequests: Effect.succeed([]),
});

/**
 * In-memory server secret store for tests that exercise secret requests. Its
 * directory is a scoped temp dir, where `file` requests write their files.
 */
const layerMemorySecretStore = Layer.effect(
  ServerSecretStore.ServerSecretStore,
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "mcp-secret-store-",
    });
    const stored = new Map<string, Uint8Array>();
    return ServerSecretStore.ServerSecretStore.of({
      directory,
      get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
      set: (name, value) => Effect.sync(() => void stored.set(name, value)),
      create: (name, value) => Effect.sync(() => void stored.set(name, value)),
      getOrCreateRandom: (name, bytes) =>
        Effect.sync(() => {
          const existing = stored.get(name);
          if (existing) return existing;
          const value = new Uint8Array(bytes).fill(7);
          stored.set(name, value);
          return value;
        }),
      remove: (name) => Effect.sync(() => void stored.delete(name)),
    });
  }),
).pipe(Layer.provide(NodeServices.layer));

const layerUnusedScheduledTaskStub = Layer.succeed(
  ScheduledTaskService.ScheduledTaskService,
  ScheduledTaskService.ScheduledTaskService.of({
    useAutoModel: () => Effect.void,
    list: () => Effect.succeed({ tasks: [] }),
    subscribeList: () => Stream.succeed({ tasks: [] }),
    upsert: () => Effect.die("ScheduledTaskService.upsert is unused in this test"),
    setEnabled: () => Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
    delete: () => Effect.die("ScheduledTaskService.delete is unused in this test"),
    runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
    rotateWebhookToken: () => Effect.die("unused in this test"),
    listRuns: () => Effect.succeed({ runs: [], nextCursor: null }),
    previewWebhook: () => Effect.die("unused in this test"),
    listWebhookDeliveries: () => Effect.die("unused in this test"),
    getWebhookDelivery: () => Effect.die("unused in this test"),
    triggerWebhook: () => Effect.die("unused in this test"),
  }),
);

describe("orchestrator MCP toolkit", () => {
  it.live(
    "delegates cross-provider tasks, polls and cancels children, and creates ordinary threads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Attachments need a workspace. Checkpoint behavior is covered by its own tests.
          const cwd = yield* FileSystem.FileSystem.use((fs) =>
            fs.makeTempDirectoryScoped({ prefix: "orchestrator-mcp-toolkit-" }),
          ).pipe(Effect.provide(NodeServices.layer));
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const terminalGates = new Map<MessageId, Deferred.Deferred<void>>();
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeDeterministicAdapter({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              // Exercise queued completion ownership on a session without native steering.
              // Native mailbox delivery and its completion races have dedicated integration tests.
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                turns: { ...CodexProviderCapabilitiesV2.turns, supportsActiveSteering: false },
              },
              capturedTurns,
              shouldComplete: (turn) =>
                turn.threadId !== parentThreadId && turn.message.text !== cancellationPrompt,
              terminalGate: (turn) => terminalGates.get(turn.message.messageId),
              response: (turn) => `Codex completed: ${turn.message.text}`,
            }),
            makeDeterministicAdapter({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              capabilities: ClaudeProviderCapabilitiesV2,
              capturedTurns,
              shouldComplete: (turn) => turn.message.text !== cancellationPrompt,
              terminalGate: (turn) => terminalGates.get(turn.message.messageId),
              response: (turn) =>
                turn.message.text === delegatedPrompt
                  ? delegatedResult
                  : `Claude completed: ${turn.message.text}`,
            }),
          ]);
          // Captures parent-wake offers made when a delegated child
          // terminalizes after the parent run settled.
          const continuationOffers = yield* Ref.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const continuationOffered = yield* Queue.unbounded<void>();
          const layerContinuationProbe = Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) =>
                Ref.update(continuationOffers, (existing) => [...existing, request]).pipe(
                  Effect.andThen(Queue.offer(continuationOffered, undefined)),
                  Effect.asVoid,
                ),
              take: Effect.never,
            },
          );
          const waitForContinuationOffers = (count: number) =>
            Effect.gen(function* () {
              while ((yield* Ref.get(continuationOffers)).length < count) {
                yield* Queue.take(continuationOffered);
              }
              return yield* Ref.get(continuationOffers);
            });
          const expectOffersToStay = (count: number) =>
            Effect.gen(function* () {
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              yield* worker.drain();
              expect(yield* Ref.get(continuationOffers)).toHaveLength(count);
            });
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            {
              name: "orchestrator-mcp-toolkit",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ).pipe(Layer.provide(layerContinuationProbe));
          const layerOrchestration = Layer.merge(
            layerOrchestrator,
            ThreadManagementService.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          );
          const layerProviderRegistry = ProviderRegistryMock.layer([
            makeProviderSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: codexModel,
              optionDescriptors: [
                {
                  id: "reasoning",
                  label: "Reasoning effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
            makeProviderSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: claudeModel,
            }),
            makeProviderSnapshot({
              instanceId: ProviderInstanceId.make("opencode"),
              driver: ProviderDriverKind.make("opencode"),
              model: "opencode/test",
            }),
          ]);
          // In-memory ScheduledTaskService stub so the schedule/list/update/
          // delete tools can be exercised without SQL/launch wiring.
          const scheduledStore = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const layerScheduledTaskStub = Layer.succeed(
            ScheduledTaskService.ScheduledTaskService,
            ScheduledTaskService.ScheduledTaskService.of({
              useAutoModel: () => Effect.void,
              list: () => Ref.get(scheduledStore).pipe(Effect.map((tasks) => ({ tasks }))),
              subscribeList: () => Stream.empty,
              upsert: (input) =>
                Effect.gen(function* () {
                  const task = scheduledTaskFromUpsert(input);
                  yield* Ref.update(scheduledStore, (all) => [
                    ...all.filter((candidate) => candidate.id !== task.id),
                    task,
                  ]);
                  return { task };
                }),
              setEnabled: () =>
                Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
              delete: (input) =>
                Ref.update(scheduledStore, (all) =>
                  all.filter((candidate) => candidate.id !== input.id),
                ).pipe(Effect.as({ id: input.id })),
              runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
              rotateWebhookToken: () => Effect.die("unused in this test"),
              listRuns: () => Effect.succeed({ runs: [], nextCursor: null }),
              previewWebhook: () => Effect.die("unused in this test"),
              listWebhookDeliveries: () => Effect.die("unused in this test"),
              getWebhookDelivery: () => Effect.die("unused in this test"),
              triggerWebhook: () => Effect.die("unused in this test"),
            }),
          );
          const layerApiKeys = Layer.effect(
            ApiKeyStore.ApiKeyStore,
            Effect.map(ApiKeyStore.ApiKeyStore, (store) =>
              ApiKeyStore.ApiKeyStore.of({
                ...store,
                // Only an installed app may connect programs, so this one takes any as proposed.
                propose: (_, proposal, args) =>
                  Effect.succeed({ ...proposal, argsDigest: argumentDigest(args) }),
              }),
            ),
          ).pipe(
            Layer.provide(ApiKeyStore.layer),
            Layer.provide(ApiKeyVault.layerMemory),
            Layer.provide(ServerConfig.layerTest(cwd, { prefix: "sshcode-api-key-mcp-" })),
            Layer.provide(NodeCrypto.layer),
          );
          const layerTest = Layer.mergeAll(
            layerOrchestratorToolkit,
            McpHttpServer.layerThreadToolkit,
            layerDeferredMcpDispatcher,
          ).pipe(
            Layer.provideMerge(McpServer.McpServer.layer),
            Layer.provideMerge(layerOrchestration),
            Layer.provide(layerRegistry),
            Layer.provide(layerProviderRegistry),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(layerScheduledTaskStub),
            Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
            Layer.provide(
              Layer.mock(ProjectService.ProjectService)({
                getById: (id) =>
                  Effect.succeed(
                    id === projectId
                      ? Option.some({
                          id,
                          workspaceRoot: cwd,
                          defaultModelSelection: null,
                        } as never)
                      : Option.none(),
                  ),
              }),
            ),
            Layer.provideMerge(
              SecretRequests.layer.pipe(
                Layer.provide(layerApiKeys),
                Layer.provide(layerNoOpenCards),
                Layer.provide(layerMemorySecretStore),
                Layer.provide(layerOrchestration),
              ),
            ),
            Layer.provideMerge(layerApiKeys),
            Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-mcp-local-files-" })),
            Layer.provide(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const server = yield* McpServer.McpServer;
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-parent:create"),
              threadId: parentThreadId,
              projectId,
              title: "MCP parent",
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-parent:start"),
              threadId: parentThreadId,
              messageId: MessageId.make("message:mcp-parent:start"),
              text: parentPrompt,
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
            });
            const parent = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.some((run) =>
                  ["starting", "running", "waiting"].includes(run.status),
                ) && projection.providerTurns.some((turn) => turn.status === "running"),
            );
            const parentRun = parent.runs[0];
            expect(parentRun?.status).toBe("running");

            const invocation: McpInvocationContext.McpInvocationScope = {
              environmentId: EnvironmentId.make("environment:mcp-orchestrator"),
              requestNamespace: "mcp-provider-session-parent",
              thread: {
                threadId: parentThreadId,
                providerSessionId: "mcp-provider-session-parent",
                providerInstanceId: codexInstanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            };
            const invokeAs = (
              callScope: McpInvocationContext.McpInvocationScope,
              name: string,
              args: Record<string, unknown>,
            ) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );
            const invoke = (name: string, args: Record<string, unknown>) =>
              invokeAs(invocation, name, args);

            const pasted = "long text ".repeat(2_000).trim();
            for (const [name, args, hint] of [
              ["t3_thread_read", { threadId: pasted }, "t3_thread_list"],
              ["t3_thread_wait", { threadId: pasted }, "t3_thread_list"],
              ["t3_thread_send", { threadId: pasted, message: "Hello" }, "t3_thread_list"],
              ["t3_thread_interrupt", { threadId: pasted }, "t3_thread_list"],
              [
                "t3_thread_update",
                { threadId: pasted, action: "rename", title: "Test" },
                "t3_thread_list",
              ],
              ["t3_thread_wait", { threadId: parentThreadId, runId: pasted }, "t3_thread_read"],
              ["scheduled_task_runs", { id: pasted }, "list_scheduled_tasks"],
            ] as const) {
              const error = declaredFailure(yield* invoke(name, args));
              expect(error.message.length, name).toBeLessThan(160);
              expect(error.message, name).toContain(hint);
            }

            // Settling would stop the session, so the agent's own turn keeps running.
            const deferredSettle = yield* invoke("t3_thread_organize", { action: "settle" });
            expect(deferredSettle.isError).toBe(false);
            expect(deferredSettle.structuredContent).toEqual({ settlesWhenTurnEnds: true });
            const afterDeferredSettle = yield* orchestrator.getThreadProjection(parentThreadId);
            expect(afterDeferredSettle.thread.settledOverride).not.toBe("settled");
            expect(afterDeferredSettle.runs.find((run) => run.id === parentRun?.id)?.status).toBe(
              "running",
            );

            // So would archiving.
            const deferredArchive = yield* invoke("t3_thread_organize", { action: "archive" });
            expect(deferredArchive.structuredContent).toEqual({ archivesWhenTurnEnds: true });
            expect(
              (yield* orchestrator.getThreadShell(parentThreadId))?.archivedAt ?? null,
            ).toBeNull();

            const deferredUpdateSettle = yield* invoke("t3_thread_update", { action: "settle" });
            expect(deferredUpdateSettle.isError).toBe(false);
            expect(deferredUpdateSettle.structuredContent).toEqual({ settlesWhenTurnEnds: true });

            const pinned = yield* invoke("t3_thread_organize", { action: "pin" });
            expect(pinned.isError).toBe(false);
            expect(pinned.structuredContent).toHaveProperty("sequence");
            expect((yield* orchestrator.getThreadShell(parentThreadId))?.pinnedAt).not.toBeNull();
            yield* invoke("t3_thread_organize", { action: "unpin" });
            expect((yield* orchestrator.getThreadShell(parentThreadId))?.pinnedAt).toBeNull();

            if (parentRun === undefined || parentRun.rootNodeId === null) {
              return yield* Effect.die(new Error("Parent run missing."));
            }
            for (const action of ["edit", "cancel"] as const) {
              const refusedQueueMutation = yield* invoke("t3_queue", {
                action,
                queuedRunId: parentRun.id,
                ...(action === "edit" ? { text: "Keep the active turn." } : {}),
              });
              expect(refusedQueueMutation.isError).toBe(true);
              expect(refusedQueueMutation.structuredContent).toBeUndefined();
              expect(declaredFailure(refusedQueueMutation)).toEqual({
                _tag: "OrchestratorMcpFailure",
                code: "orchestration_error",
                message: expect.stringContaining("is not queued"),
              });
            }

            let parentRootNodeId = parentRun.rootNodeId;
            const queueAutomaticCompletion = (suffix: string, taskText: string) =>
              Effect.gen(function* () {
                const delegated = yield* orchestrator.dispatch({
                  type: "delegated_task.request",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId: CommandId.make(`command:mcp-parent:${suffix}:delegate`),
                  parentThreadId,
                  parentRunId: parentRun.id,
                  parentNodeId: parentRootNodeId,
                  task: taskText,
                  modelSelection: claudeSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  completionWake: "always",
                });
                const taskEvent = delegated.storedEvents.find(
                  (stored) =>
                    stored.event.type === "subagent.updated" &&
                    stored.event.payload.origin === "app_owned",
                );
                if (taskEvent?.event.type !== "subagent.updated") {
                  return yield* Effect.die(
                    new Error(`Automatic completion task ${suffix} was not created.`),
                  );
                }
                const task = taskEvent.event.payload;
                const reserved = yield* waitForProjection(
                  orchestrator,
                  parentThreadId,
                  (projection) => {
                    const delivery = projection.runs.find((run) => run.id === parentRun.id)
                      ?.delegatedCompletion?.delivery;
                    return (
                      projection.subagents.find((candidate) => candidate.id === task.id)?.status ===
                        "completed" &&
                      delivery !== undefined &&
                      delivery !== null &&
                      delivery.taskIds.includes(task.id)
                    );
                  },
                );
                const delivery = reserved.runs.find((run) => run.id === parentRun.id)
                  ?.delegatedCompletion?.delivery;
                if (delivery === undefined || delivery === null) {
                  return yield* Effect.die(
                    new Error(`Automatic completion delivery ${suffix} was not reserved.`),
                  );
                }
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  createdBy: "agent",
                  creationSource: "server",
                  commandId: CommandId.make(`command:mcp-parent:${suffix}:dispatch`),
                  threadId: parentThreadId,
                  messageId: delivery.messageId,
                  text: "Delegated task reached a terminal state.",
                  attachments: [],
                  modelSelection: codexSelection,
                  dispatchMode: { type: "queue_after_active" },
                  delegatedCompletion: {
                    parentRunId: parentRun.id,
                    generation: delivery.generation,
                    taskIds: delivery.taskIds,
                  },
                });
                const queued = yield* waitForProjection(
                  orchestrator,
                  parentThreadId,
                  (projection) =>
                    projection.runs.some(
                      (run) => run.userMessageId === delivery.messageId && run.status === "queued",
                    ),
                );
                const queuedRun = queued.runs.find(
                  (run) => run.userMessageId === delivery.messageId,
                );
                if (queuedRun === undefined) {
                  return yield* Effect.die(
                    new Error(`Automatic completion delivery ${suffix} was not queued.`),
                  );
                }
                return { task, delivery, queuedRun };
              });

            // Several async terminals belonging to one parent run reserve one
            // durable delivery. The continuation worker owns the later
            // message.dispatch, so use the same metadata here while the test
            // probe records the offers instead of starting a worker.
            const coalescedTask = (suffix: string) =>
              orchestrator.dispatch({
                type: "delegated_task.request",
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make(`command:mcp-parent:coalesced-${suffix}`),
                parentThreadId,
                parentRunId: parentRun.id,
                parentNodeId: parentRootNodeId,
                task: `Complete coalesced task ${suffix}.`,
                modelSelection: claudeSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                completionWake: "always",
              });
            const firstCoalesced = yield* coalescedTask("one");
            const secondCoalesced = yield* coalescedTask("two");
            const coalescedTaskIds = [firstCoalesced, secondCoalesced].map((result) => {
              const taskEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.origin === "app_owned",
              );
              if (taskEvent?.event.type !== "subagent.updated") {
                throw new Error("Coalesced delegated task projection missing.");
              }
              return taskEvent.event.payload.id;
            });
            const coalescedProjection = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                coalescedTaskIds.every(
                  (taskId) =>
                    projection.subagents.find((task) => task.id === taskId)?.status === "completed",
                ) &&
                projection.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion !==
                  undefined,
            );
            const coalescedCohort = coalescedProjection.runs.find(
              (run) => run.id === parentRun.id,
            )?.delegatedCompletion;
            expect(coalescedCohort?.delivery?.taskIds).toEqual(
              expect.arrayContaining(coalescedTaskIds),
            );
            expect(coalescedCohort?.delivery?.taskIds).toHaveLength(2);
            const coalescedOffers = yield* waitForContinuationOffers(1);
            expect(coalescedOffers).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  delegatedCompletion: expect.objectContaining({
                    parentRunId: parentRun.id,
                    messageId: coalescedCohort?.delivery?.messageId,
                  }),
                }),
              ]),
            );
            if (coalescedCohort?.delivery === undefined || coalescedCohort.delivery === null) {
              return yield* Effect.die(new Error("Coalesced delivery reservation missing."));
            }
            const coalescedDelivery = coalescedCohort.delivery;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:mcp-parent:dispatch-coalesced-delivery"),
              threadId: parentThreadId,
              messageId: coalescedDelivery.messageId,
              text: "Delegated tasks reached terminal states.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: coalescedDelivery.generation,
                taskIds: coalescedDelivery.taskIds,
              },
            });
            const queuedCoalesced = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.some(
                  (run) =>
                    run.userMessageId === coalescedDelivery.messageId && run.status === "queued",
                ),
            );
            const queuedCoalescedRun = queuedCoalesced.runs.find(
              (run) => run.userMessageId === coalescedDelivery.messageId,
            );
            expect(queuedCoalescedRun?.status).toBe("queued");
            if (queuedCoalescedRun === undefined) {
              return yield* Effect.die(new Error("Queued coalesced delivery missing."));
            }

            // Server-owned delivery ownership is authoritative even if a
            // stale client tries to mutate the queue directly.
            const completionEditError = yield* orchestrator
              .dispatch({
                type: "queued-run.edit",
                commandId: CommandId.make("command:mcp-parent:edit-coalesced-delivery"),
                threadId: parentThreadId,
                runId: queuedCoalescedRun.id,
                text: "Rewrite the automatic delivery.",
              })
              .pipe(Effect.flip);
            expect(completionEditError._tag).toBe("OrchestratorCommandRejectedError");
            const completionReorderError = yield* orchestrator
              .dispatch({
                type: "queued-run.reorder",
                commandId: CommandId.make("command:mcp-parent:reorder-coalesced-delivery"),
                threadId: parentThreadId,
                runId: queuedCoalescedRun.id,
                beforeRunId: null,
              })
              .pipe(Effect.flip);
            expect(completionReorderError._tag).toBe("OrchestratorDispatchError");
            const completionSteerError = yield* orchestrator
              .dispatch({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make("command:mcp-parent:steer-coalesced-delivery"),
                threadId: parentThreadId,
                queuedRunId: queuedCoalescedRun.id,
                targetRunId: parentRun.id,
              })
              .pipe(Effect.flip);
            expect(completionSteerError._tag).toBe("OrchestratorDispatchError");

            for (const taskId of coalescedTaskIds) {
              const statusCall = yield* invoke("task_status", { taskId });
              expect(statusCall.isError).toBe(false);
            }
            const acknowledgedCoalesced = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.find((run) => run.id === queuedCoalescedRun.id)?.status ===
                  "cancelled" &&
                coalescedTaskIds.every(
                  (taskId) =>
                    projection.subagents.find((task) => task.id === taskId)?.completionDelivery
                      ?.state === "acknowledged",
                ),
            );
            expect(
              acknowledgedCoalesced.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion
                ?.delivery,
            ).toBeNull();
            yield* Ref.set(continuationOffers, []);

            // Waiting only observes the child run's status. A direct parent
            // read acknowledges delivery only after the terminal result is
            // returned untruncated, never from the child prompt or a partial
            // result page.
            const directRead = yield* queueAutomaticCompletion(
              "direct-child-read",
              "Complete before a parent reads this child result directly.",
            );
            if (directRead.task.childThreadId === null) {
              return yield* Effect.die(new Error("Direct-read child thread missing."));
            }
            const directChildThreadId = directRead.task.childThreadId;
            const directChildWaitCall = yield* invoke("t3_thread_wait", {
              threadId: directChildThreadId,
              timeoutMs: 10_000,
            });
            const directChildWait = yield* decodeThreadWaitResult(
              directChildWaitCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(directChildWait).toEqual({ status: "completed" });
            const pendingAfterWait = yield* orchestrator.getThreadProjection(parentThreadId);
            expect(
              pendingAfterWait.subagents.find((task) => task.id === directRead.task.id)
                ?.completionDelivery?.state,
            ).toBe("claimed");
            expect(
              pendingAfterWait.runs.find((run) => run.id === directRead.queuedRun.id)?.status,
            ).toBe("queued");

            const childPromptReadCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              fromEnd: false,
              limit: 1,
            });
            const childPromptRead = yield* decodeThreadReadResult(
              childPromptReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(childPromptRead.items.map((item) => item.type)).toEqual(["user_message"]);
            if (childPromptRead.nextPosition === null) {
              return yield* Effect.die(new Error("Direct-read child prompt position missing."));
            }
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === directRead.task.id,
              )?.completionDelivery?.state,
            ).toBe("claimed");

            const truncatedResultReadCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              afterPosition: childPromptRead.nextPosition,
              limit: 1,
              maxCharsPerItem: 1,
            });
            const truncatedResultRead = yield* decodeThreadReadResult(
              truncatedResultReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(truncatedResultRead.items).toMatchObject([
              { type: "assistant_message", textTruncated: true },
            ]);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === directRead.task.id,
              )?.completionDelivery?.state,
            ).toBe("claimed");

            const firstChunk = truncatedResultRead.items[0]!;
            expect(firstChunk.nextTextOffset).toBe(1);
            const remainderCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              itemId: firstChunk.itemId,
              textOffset: firstChunk.nextTextOffset,
              maxCharsPerItem: 50_000,
            });
            const remainder = yield* decodeThreadReadResult(remainderCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(remainder.items[0]?.nextTextOffset).toBeUndefined();
            expect(firstChunk.text + (remainder.items[0]?.text ?? "")).toBe(
              "Claude completed: Complete before a parent reads this child result directly.",
            );
            // Reading a suffix alone cannot acknowledge a whole child result.
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === directRead.task.id,
              )?.completionDelivery?.state,
            ).toBe("claimed");

            const terminalResultReadCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              afterPosition: childPromptRead.nextPosition,
              limit: 1,
            });
            const terminalResultRead = yield* decodeThreadReadResult(
              terminalResultReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(terminalResultRead.items).toMatchObject([
              {
                type: "assistant_message",
                text: "Claude completed: Complete before a parent reads this child result directly.",
              },
            ]);
            const longText = "界🧪\n".repeat(20_000) + "FINAL_CONSTRAINT";
            const childProjection = yield* orchestrator.getThreadProjection(directChildThreadId);
            const sourceItem = childProjection.turnItems.find(
              (item) => item.type === "user_message",
            )!;
            const oversizedItem = {
              ...sourceItem,
              id: TurnItemId.make("item:oversized-retrieval"),
              type: "assistant_message" as const,
              text: longText,
              streaming: false,
              ordinal: 999,
            };
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("event:oversized-retrieval"),
                  type: "turn-item.updated",
                  threadId: directChildThreadId,
                  occurredAt: yield* DateTime.now,
                  payload: oversizedItem,
                },
              ],
            });
            const defaultChunkCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              itemId: oversizedItem.id,
            });
            const defaultChunk = yield* decodeThreadReadResult(
              defaultChunkCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(defaultChunk.items[0]).toMatchObject({
              text: longText.slice(0, 4_000),
              textTruncated: true,
              nextTextOffset: 4_000,
            });
            const previousCapCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              itemId: oversizedItem.id,
              maxCharsPerItem: 20_000,
            });
            const previousCap = yield* decodeThreadReadResult(
              previousCapCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(previousCap.items[0]).toMatchObject({
              text: longText.slice(0, 20_000),
              textTruncated: true,
              nextTextOffset: 20_000,
            });
            const childRunCount = (yield* orchestrator.getThreadProjection(directChildThreadId))
              .runs.length;
            const defaultPageCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              includeDetails: true,
            });
            const defaultPage = yield* decodeThreadReadResult(
              defaultPageCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(defaultPage.items.length).toBeLessThanOrEqual(15);
            expect(
              defaultPage.items.find((item) => item.itemId === oversizedItem.id),
            ).toMatchObject({
              text: longText.slice(0, 4_000),
              textTruncated: true,
              nextTextOffset: 4_000,
            });
            expect(defaultPage.recentRuns).toHaveLength(Math.min(1, childRunCount));
            expect(defaultPage.thread).toMatchObject({
              runCount: childRunCount,
              latestRunId: defaultPage.recentRuns?.[0]?.runId ?? null,
            });
            const oldPageCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              includeDetails: true,
              limit: 50,
              runLimit: 10,
              maxCharsPerItem: 20_000,
            });
            const oldPage = yield* decodeThreadReadResult(oldPageCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(oldPage.items.find((item) => item.itemId === oversizedItem.id)).toMatchObject({
              text: longText.slice(0, 20_000),
              textTruncated: true,
              nextTextOffset: 20_000,
            });
            expect(oldPage.recentRuns).toHaveLength(Math.min(10, childRunCount));
            expect(oldPage.thread).toMatchObject({
              runCount: childRunCount,
              latestRunId: defaultPage.thread.latestRunId,
            });
            expect(oldPage.thread.activeRunId).toBe(defaultPage.thread.activeRunId);
            // What an agent reads by default: the same text without ids and run details.
            const agentPage = yield* decodeThreadReadResult(
              (yield* invoke("t3_thread_read", { threadId: directChildThreadId }))
                .structuredContent,
            ).pipe(Effect.orDie);
            expect(agentPage).not.toHaveProperty("recentRuns");
            expect(agentPage.thread).not.toHaveProperty("runCount");
            expect(agentPage.items.map((item) => item.text)).toEqual(
              defaultPage.items.map((item) => item.text),
            );
            // t3_thread_search names messages; reading one by that id opens its item, and the
            // turn it started when it has none, like the app's note that a monitor ended.
            const briefing = childProjection.messages.find((item) => item.role === "user")!;
            const answer = childProjection.turnItems.find(
              (item) => item.type === "assistant_message" && item.runId === briefing.runId,
            );
            if (answer?.type !== "assistant_message") return expect.unreachable("no answer");
            const note = MessageId.make("message:monitor:ended");
            const noteTime = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  ...briefing,
                  id: answer.messageId,
                  role: "assistant" as const,
                  text: answer.text,
                },
                { ...briefing, id: note, runId: answer.runId, text: "A monitor ended." },
              ].map((payload) => ({
                id: EventId.make(`event:${payload.id}`),
                type: "message.updated" as const,
                threadId: directChildThreadId,
                occurredAt: noteTime,
                payload,
              })),
            });
            for (const [messageId, itemId] of [
              [briefing.id, sourceItem.id],
              [answer.messageId, answer.id],
              [note, sourceItem.id],
            ] as const) {
              const found = yield* decodeThreadReadResult(
                (yield* invoke("t3_thread_read", {
                  threadId: directChildThreadId,
                  itemId: messageId,
                  includeDetails: true,
                })).structuredContent,
              ).pipe(Effect.orDie);
              expect(found.items.map((item) => item.itemId)).toEqual([itemId]);
            }
            const contractMaxCall = yield* invoke("t3_thread_read", {
              threadId: directChildThreadId,
              limit: 100,
              runLimit: 50,
              maxCharsPerItem: 50_000,
            });
            const contractMaxPage = yield* decodeThreadReadResult(
              contractMaxCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(
              contractMaxPage.items.find((item) => item.itemId === oversizedItem.id),
            ).toMatchObject({
              text: longText.slice(0, 50_000),
              textTruncated: true,
              nextTextOffset: 50_000,
            });

            let recovered = "";
            let textOffset: number | null = 0;
            while (textOffset !== null) {
              const pageCall = yield* invoke("t3_thread_read", {
                threadId: directChildThreadId,
                itemId: oversizedItem.id,
                textOffset,
                maxCharsPerItem: 50_000,
              });
              const page: typeof ThreadReadAnswer.Type = yield* decodeThreadReadResult(
                pageCall.structuredContent,
              ).pipe(Effect.orDie);
              expect(page.items).toHaveLength(1);
              recovered += page.items[0]!.text;
              textOffset = page.items[0]!.nextTextOffset ?? null;
            }
            expect(recovered).toBe(longText);

            const acknowledgedByDirectRead = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.find((run) => run.id === directRead.queuedRun.id)?.status ===
                  "cancelled" &&
                projection.subagents.find((task) => task.id === directRead.task.id)
                  ?.completionDelivery?.state === "acknowledged",
            );
            expect(
              acknowledgedByDirectRead.subagents.find((task) => task.id === directRead.task.id)
                ?.completionDelivery,
            ).toMatchObject({ state: "acknowledged", observedByRunId: parentRun.id });
            yield* Ref.set(continuationOffers, []);

            const failedRead = yield* queueAutomaticCompletion(
              "failed-read",
              "Save the preliminary report.",
            );
            const failedThreadId = failedRead.task.childThreadId!;
            const failedThread = yield* orchestrator.getThreadProjection(failedThreadId);
            const reportItem = failedThread.turnItems.find(
              (item) => item.type === "assistant_message",
            )!;
            const failedRun = failedThread.runs.find((run) => run.id === reportItem.runId)!;
            const errorId = TurnItemId.make("late-verification-error");
            const failedAt = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("late-verification-error"),
                  type: "turn-item.updated",
                  threadId: failedThreadId,
                  runId: failedRun.id,
                  occurredAt: failedAt,
                  payload: {
                    ...reportItem,
                    id: errorId,
                    type: "error",
                    ordinal: reportItem.ordinal + 1,
                    status: "failed",
                    failure: {
                      class: "unknown",
                      message: "Verification failed",
                      code: null,
                      retryable: false,
                    },
                  },
                },
                {
                  id: EventId.make("late-verification-failure"),
                  type: "run.updated",
                  threadId: failedThreadId,
                  runId: failedRun.id,
                  occurredAt: failedAt,
                  payload: { ...failedRun, status: "failed" },
                },
              ],
            });
            const errorOnly = yield* invoke("t3_thread_read", {
              threadId: failedThreadId,
              view: "activity",
              itemId: errorId,
            });
            expect(
              (yield* decodeThreadReadResult(errorOnly.structuredContent)).items,
            ).toMatchObject([{ type: "error", text: "Verification failed" }]);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === failedRead.task.id,
              )?.completionDelivery?.state,
            ).toBe("claimed");
            yield* invoke("t3_thread_read", {
              threadId: failedThreadId,
              view: "activity",
              limit: 50,
            });
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === failedRead.task.id,
              )?.completionDelivery?.state,
            ).toBe("acknowledged");
            yield* Ref.set(continuationOffers, []);

            // New user work retains its own queue entry while an explicit
            // observation disposes the stale automatic one.
            const queueRace = yield* queueAutomaticCompletion(
              "queue-race",
              "Complete before a user queues follow-up work.",
            );
            const queuedUserMessageId = MessageId.make("message:mcp-parent:queue-race:user");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-parent:queue-race:user"),
              threadId: parentThreadId,
              messageId: queuedUserMessageId,
              text: "🙂".repeat(16001),
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
            });
            const queueRaceQueued = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.some((run) => run.id === queueRace.queuedRun.id) &&
                projection.runs.some(
                  (run) => run.userMessageId === queuedUserMessageId && run.status === "queued",
                ),
            );
            const queuedUserRun = queueRaceQueued.runs.find(
              (run) => run.userMessageId === queuedUserMessageId,
            );
            if (queuedUserRun === undefined) {
              return yield* Effect.die(new Error("Queued user follow-up missing."));
            }
            const queueFirstPage = yield* invoke("t3_queue", { action: "list", limit: 1 });
            expect(queueFirstPage.isError).toBe(false);
            expect(queueFirstPage.structuredContent).toMatchObject({
              // Neither the completion notification nor the owner's message belongs to the caller.
              items: [],
              nextCursor: null,
            });
            const queueDefinition = server.tools.find(({ tool }) => tool.name === "t3_queue");
            const validateQueue = new AjvJsonSchemaValidator().getValidator(
              queueDefinition!.tool.outputSchema! as JsonSchemaType,
            );
            expect(validateQueue(queueFirstPage.structuredContent).valid).toBe(true);
            const missingThreadId = ThreadId.make("00000000-0000-4000-8000-000000000000");
            const missingThreadQueue = yield* invoke("t3_queue", {
              action: "list",
              threadId: missingThreadId,
              limit: 1,
            });
            expect(missingThreadQueue.isError).toBe(true);
            expect(declaredFailure(missingThreadQueue)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
              code: "thread_not_found",
              message: "The thread was not found.",
            });
            expect(missingThreadQueue.structuredContent).toBeUndefined();
            expect(validateQueue({ items: "invalid", nextCursor: null }).valid).toBe(false);
            const missingThreadRead = yield* invoke("t3_thread_read", {
              threadId: missingThreadId,
            });
            expect(missingThreadRead.isError).toBe(true);
            expect(declaredFailure(missingThreadRead)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
            });
            const queueSecondPage = yield* invoke("t3_queue", {
              action: "list",
              cursor: 1,
              limit: 1,
            });
            expect(queueSecondPage.structuredContent).toEqual({
              items: [],
              nextCursor: null,
            });
            const queueRead = yield* invoke("t3_queue", {
              action: "read",
              queuedRunId: queuedUserRun.id,
            });
            expect(declaredFailure(queueRead)).toMatchObject({ code: "orchestration_error" });
            for (const change of [
              { action: "edit", text: "Different" },
              { action: "cancel" },
              { action: "reorder", beforeRunId: null },
              { action: "promote_to_steer" },
            ]) {
              const refused = yield* invoke("t3_queue", {
                ...change,
                queuedRunId: queuedUserRun.id,
              });
              expect(declaredFailure(refused)).toMatchObject({ code: "orchestration_error" });
            }
            const missingQueueRead = yield* invoke("t3_queue", {
              action: "read",
              queuedRunId: parentRun.id,
            });
            expect(declaredFailure(missingQueueRead)).toMatchObject({
              code: "orchestration_error",
            });
            const queueRaceStatus = yield* invoke("task_status", { taskId: queueRace.task.id });
            expect(queueRaceStatus.isError).toBe(false);
            yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.find((run) => run.id === queueRace.queuedRun.id)?.status ===
                  "cancelled" &&
                projection.runs.find((run) => run.id === queuedUserRun.id)?.status === "queued" &&
                projection.subagents.find((task) => task.id === queueRace.task.id)
                  ?.completionDelivery?.state === "acknowledged",
            );
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("command:mcp-parent:queue-race:cleanup"),
              threadId: parentThreadId,
              runId: queuedUserRun.id,
            });

            // A user Steer keeps the parent run active. Once the
            // parent observes the child result, its queued delivery is stale.
            const steerRace = yield* queueAutomaticCompletion(
              "steer-race",
              "Complete before a user steers the parent.",
            );
            const steerMessageId = MessageId.make("message:mcp-parent:steer-race:user");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-parent:steer-race:user"),
              threadId: parentThreadId,
              messageId: steerMessageId,
              text: "Steer the active parent after receiving the result.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "steer_active", targetRunId: parentRun.id },
            });
            const steerRaceStatus = yield* invoke("task_status", { taskId: steerRace.task.id });
            expect(steerRaceStatus.isError).toBe(false);
            const acknowledgedSteerRace = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.messages.some((message) => message.id === steerMessageId) &&
                projection.runs.find((run) => run.id === parentRun.id)?.status === "running" &&
                projection.runs.find((run) => run.id === steerRace.queuedRun.id)?.status ===
                  "cancelled" &&
                projection.subagents.find((task) => task.id === steerRace.task.id)
                  ?.completionDelivery?.state === "acknowledged",
            );
            expect(
              acknowledgedSteerRace.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion
                ?.delivery,
            ).toBeNull();
            // Without native steering the steer waits as a queued follow-up rather
            // than restarting the parent; clear it so the parent settles later.
            const queuedSteerRun = acknowledgedSteerRace.runs.find(
              (run) => run.userMessageId === steerMessageId,
            );
            expect(queuedSteerRun?.status).toBe("queued");
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("command:mcp-parent:steer-race:cleanup"),
              threadId: parentThreadId,
              runId: queuedSteerRun!.id,
            });

            // Restart creates a new attempt for the same parent cohort. The
            // old terminal must not turn that continuation into a Stop
            // barrier, and an acknowledged result cancels the stale delivery.
            const restartRace = yield* queueAutomaticCompletion(
              "restart-race",
              "Complete before a user restarts the parent.",
            );
            const attemptBeforeRestart = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).runs.find((run) => run.id === parentRun.id)?.activeAttemptId;
            const restartMessageId = MessageId.make("message:mcp-parent:restart-race:user");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-parent:restart-race:user"),
              threadId: parentThreadId,
              messageId: restartMessageId,
              text: "Restart the active parent after receiving the result.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "restart_active", targetRunId: parentRun.id },
            });
            const restartedParent = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) => {
                const run = projection.runs.find((candidate) => candidate.id === parentRun.id);
                return (
                  run?.status === "running" &&
                  run.activeAttemptId !== attemptBeforeRestart &&
                  run.rootNodeId !== null
                );
              },
            );
            const currentParentRun = restartedParent.runs.find((run) => run.id === parentRun.id);
            if (currentParentRun?.rootNodeId === null || currentParentRun === undefined) {
              return yield* Effect.die(new Error("Restarted parent run missing."));
            }
            parentRootNodeId = currentParentRun.rootNodeId;
            expect(currentParentRun.delegatedCompletion?.disposition).toBe("open");
            const restartRaceStatus = yield* invoke("task_status", {
              taskId: restartRace.task.id,
            });
            expect(restartRaceStatus.isError).toBe(false);
            yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.messages.some((message) => message.id === restartMessageId) &&
                projection.runs.find((run) => run.id === restartRace.queuedRun.id)?.status ===
                  "cancelled" &&
                projection.subagents.find((task) => task.id === restartRace.task.id)
                  ?.completionDelivery?.state === "acknowledged" &&
                projection.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion
                  ?.disposition === "open",
            );
            yield* Ref.set(continuationOffers, []);

            const capabilitiesTool = server.tools.find(
              ({ tool }) => tool.name === "orchestrator_capabilities",
            );
            expect(capabilitiesTool?.tool.annotations?.readOnlyHint).toBe(true);
            expect(capabilitiesTool?.tool.annotations?.idempotentHint).toBe(true);
            const delegateTool = server.tools.find(({ tool }) => tool.name === "delegate_task");
            expect(delegateTool?.tool.annotations?.destructiveHint).toBe(true);
            expect(delegateTool?.tool.annotations?.openWorldHint).toBe(true);
            const taskStatusTool = server.tools.find(({ tool }) => tool.name === "task_status");
            expect(taskStatusTool?.tool.annotations?.readOnlyHint).toBe(false);
            expect(taskStatusTool?.tool.annotations?.idempotentHint).toBe(true);
            expect(taskStatusTool?.tool.description).toContain(
              "omitted when they would repeat summary",
            );
            const createThreadsTool = server.tools.find(
              ({ tool }) => tool.name === "create_threads",
            );
            expect(createThreadsTool?.tool.annotations?.destructiveHint).toBe(true);
            const threadListTool = server.tools.find(({ tool }) => tool.name === "t3_thread_list");
            expect(threadListTool?.tool.annotations?.readOnlyHint).toBe(true);
            expect(threadListTool?.tool.annotations?.idempotentHint).toBe(true);
            const threadReadTool = server.tools.find(({ tool }) => tool.name === "t3_thread_read");
            expect(threadReadTool?.tool.annotations?.readOnlyHint).toBe(false);
            expect(threadReadTool?.tool.inputSchema).toMatchObject({ additionalProperties: false });
            const unknownPagingParamError = yield* invoke("t3_thread_read", {
              threadId: parentThreadId,
              cursor: 90,
            }).pipe(Effect.flip);
            expect(unknownPagingParamError.message).toContain("Expected no excess property");
            const threadUpdateTool = server.tools.find(
              ({ tool }) => tool.name === "t3_thread_update",
            );
            expect(threadUpdateTool?.tool.annotations?.destructiveHint).toBe(true);
            expect(threadUpdateTool?.tool.annotations?.idempotentHint).toBe(false);
            expect(threadUpdateTool?.tool.inputSchema).toMatchObject({
              type: "object",
              properties: {
                action: expect.any(Object),
                title: expect.any(Object),
                pullRequest: expect.any(Object),
                runId: expect.any(Object),
              },
            });
            const deniedThreadUpdate = yield* invokeAs(
              { ...invocation, capabilities: new Set() },
              "t3_thread_update",
              { action: "rename", title: "Denied title" },
            );
            expect(declaredFailure(deniedThreadUpdate)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
              code: "capability_denied",
            });
            const threadSendTool = server.tools.find(({ tool }) => tool.name === "t3_thread_send");
            expect(threadSendTool?.tool.annotations?.destructiveHint).toBe(true);
            const threadWaitTool = server.tools.find(({ tool }) => tool.name === "t3_thread_wait");
            expect(threadWaitTool?.tool.annotations?.readOnlyHint).toBe(true);
            const threadInterruptTool = server.tools.find(
              ({ tool }) => tool.name === "t3_thread_interrupt",
            );
            expect(threadInterruptTool?.tool.annotations?.destructiveHint).toBe(true);

            // The default view stays compact; option descriptors come on request.
            const compactCapabilities = yield* invoke("orchestrator_capabilities", {
              providerInstanceId: codexInstanceId,
            });
            expect(compactCapabilities.structuredContent).toMatchObject({
              providers: [
                {
                  providerInstanceId: codexInstanceId,
                  models: [expect.not.objectContaining({ options: expect.anything() })],
                },
              ],
            });
            // One page, runnable: paging fields and defaults are left out.
            expect(
              (compactCapabilities.structuredContent as { providers: ReadonlyArray<object> })
                .providers[0],
            ).not.toHaveProperty("nextCursor");
            const capabilities = yield* invoke("orchestrator_capabilities", {
              includeOptions: true,
            });
            expect(capabilities.isError).toBe(false);
            expect(capabilities.structuredContent).toMatchObject({
              inheritedProviderInstanceId: codexInstanceId,
              inheritedModel: codexModel,
              providers: expect.arrayContaining([
                expect.objectContaining({ providerInstanceId: claudeInstanceId }),
                // No opencode adapter is registered in this harness, so the
                // capability view must not claim delegation can target it.
                expect.objectContaining({
                  providerInstanceId: "opencode",
                  canRunChildTask: false,
                }),
                // Models advertise their option descriptors so agents can
                // discover valid target.options ids and values.
                expect.objectContaining({
                  providerInstanceId: codexInstanceId,
                  models: [
                    expect.objectContaining({
                      id: codexModel,
                      options: [expect.objectContaining({ id: "reasoning", type: "select" })],
                    }),
                  ],
                }),
              ]),
            });
            expect(capabilities.structuredContent).not.toHaveProperty("features");

            const scheduleTool = server.tools.find(({ tool }) => tool.name === "schedule_task");
            expect(scheduleTool?.tool.annotations?.destructiveHint).toBe(true);
            const scheduleCall = yield* invoke("schedule_task", {
              prompt: "wake up in this thread and say hello",
              schedule: { type: "interval", everyMs: 60_000 },
              clientRequestId: "schedule-hello-1",
            });
            expect(scheduleCall.isError).toBe(false);
            expect(scheduleCall.structuredContent).toMatchObject({
              // Defaults to binding the calling thread.
              thisChat: true,
              schedule: { type: "interval", everyMs: 60_000 },
              // Title is derived from the prompt when omitted.
              title: "wake up in this thread and say hello",
            });
            const scheduledTaskId = (scheduleCall.structuredContent as { scheduledTaskId: string })
              .scheduledTaskId;
            const storedAfterCreate = yield* Ref.get(scheduledStore);
            expect(storedAfterCreate).toHaveLength(1);
            const mixedTriggers = yield* invoke("schedule_task", {
              scheduledTaskId,
              schedule: { type: "once", runAt: "2035-01-01T14:30:00Z", everyMs: 60_000 },
            });
            expect(mixedTriggers.isError).toBe(true);
            expect(mixedTriggers.content[0]).toMatchObject({
              text: expect.stringContaining("everyMs"),
            });
            for (const schedule of [
              { type: "weekly", time: "09:00" },
              JSON.stringify({ type: "Weekly", timeOfDay: "09:00", days: "[]" }),
            ]) {
              const missingDay = yield* invoke("schedule_task", { scheduledTaskId, schedule });
              expect(missingDay.isError).toBe(true);
              expect(missingDay.content[0]).toMatchObject({
                text: expect.stringContaining("weekdays"),
              });
            }
            expect(yield* Ref.get(scheduledStore)).toEqual(storedAfterCreate);
            expect(storedAfterCreate[0]).toMatchObject({
              threadId: parentThreadId,
              projectId,
              enabled: true,
              createdBy: "agent",
              creationSource: "mcp",
              // Inherits the parent thread's model selection.
              modelSelection: codexSelection,
            });

            // list_scheduled_tasks returns the task scoped to this project.
            const scheduledListCall = yield* invoke("list_scheduled_tasks", {});
            expect(scheduledListCall.isError).toBe(false);
            expect(scheduledListCall.structuredContent).toMatchObject({
              tasks: [{ scheduledTaskId, thisChat: true }],
            });
            expect(
              (scheduledListCall.structuredContent as { tasks: object[] }).tasks[0],
            ).not.toHaveProperty("prompt");
            const museScope = {
              ...invocation,
              thread: {
                ...invocation.thread!,
                providerInstanceId: ProviderInstanceId.make("muse"),
              },
            };
            const lookup = yield* invokeAs(museScope, "t3_tool", { name: "list_scheduled_tasks" });
            const schema = lookup.content[0];
            expect(schema?.type === "text" ? JSON.parse(schema.text) : null).toMatchObject({
              name: "list_scheduled_tasks",
              inputSchema: { type: "object" },
            });
            const dispatched = yield* invokeAs(museScope, "t3_tool", {
              name: "list_scheduled_tasks",
              input: {},
            });
            expect(dispatched.structuredContent).toEqual(scheduledListCall.structuredContent);
            const split = yield* invokeAs(museScope, "t3_tool", {
              name: "schedule_task",
              input: {
                prompt: "A second schedule",
                schedule: { type: "interval", everyMs: 60_000 },
              },
              clientRequestId: "retry",
            });
            expect(split.isError).toBe(true);
            expect(split.content[0]).toMatchObject({
              text: expect.stringContaining("inside input"),
            });
            expect(yield* Ref.get(scheduledStore)).toEqual(storedAfterCreate);
            const withMetadata = yield* invokeAs(museScope, "t3_tool", {
              name: "list_scheduled_tasks",
              input: "{}",
              toolSummary: "Check schedules",
            });
            expect(withMetadata.structuredContent).toEqual(dispatched.structuredContent);
            const invalid = yield* invokeAs(museScope, "t3_tool", {
              name: "list_scheduled_tasks",
              input: { scheduledTaskId: { id: 123 } },
            }).pipe(
              Effect.match({
                onFailure: () => true,
                onSuccess: (result) => result.isError === true,
              }),
            );
            expect(invalid).toBe(true);
            expect(
              (yield* invokeAs(museScope, "t3_tool", { name: "t3_tool", input: {} })).isError,
            ).toBe(true);
            expect(
              (yield* invokeAs(museScope, "t3_tool", { name: "preview_open", input: {} })).isError,
            ).toBe(true);
            expect(
              (yield* invoke("t3_tool", { name: "list_scheduled_tasks", input: {} })).isError,
            ).toBe(true);
            const scheduledDetail = yield* invoke("list_scheduled_tasks", { scheduledTaskId });
            expect(scheduledDetail.structuredContent).toMatchObject({
              tasks: [{ scheduledTaskId, prompt: "wake up in this thread and say hello" }],
            });

            // schedule_task pauses without deleting.
            const scheduledUpdateCall = yield* invoke("schedule_task", {
              scheduledTaskId,
              enabled: false,
            });
            expect(scheduledUpdateCall.isError).toBe(false);
            expect(scheduledUpdateCall.structuredContent).toMatchObject({
              scheduledTaskId,
              enabled: false,
            });

            // delete_scheduled_task removes it entirely.
            const scheduledDeleteCall = yield* invoke("delete_scheduled_task", { scheduledTaskId });
            expect(scheduledDeleteCall.isError).toBe(false);
            expect(scheduledDeleteCall.structuredContent).toMatchObject({
              scheduledTaskId,
              deleted: true,
            });
            expect(yield* Ref.get(scheduledStore)).toHaveLength(0);

            // OpenCode 1.15 has emitted this exact nested-object-as-JSON-string
            // shape. Decode it at the MCP boundary rather than failing a task
            // the model otherwise specified correctly.
            const serializedScheduleCall = yield* invoke("schedule_task", {
              prompt: "check for new pull requests",
              schedule: '{"type":"interval","everyMs":3600000}',
              clientRequestId: "schedule-opencode-compat-1",
            });
            expect(serializedScheduleCall.isError).toBe(false);
            expect(serializedScheduleCall.structuredContent).toMatchObject({
              schedule: { type: "interval", everyMs: 3_600_000 },
              thisChat: true,
            });
            const serializedScheduledTaskId = (
              serializedScheduleCall.structuredContent as { scheduledTaskId: string }
            ).scheduledTaskId;
            yield* invoke("delete_scheduled_task", {
              scheduledTaskId: serializedScheduledTaskId,
            });
            expect(yield* Ref.get(scheduledStore)).toHaveLength(0);

            // Asking returns immediately; a later retry retrieves the saved handle.
            const secretRequests = yield* SecretRequests.SecretRequests;
            const secretAsked = yield* invoke("request_secret", {
              label: "GitHub webhook secret",
              reason: "Signs release webhooks. Enter the same value in GitHub's webhook settings.",
              placeholder: "Paste the webhook secret",
              delivery: "secretRef",
              clientRequestId: "release-webhook-secret",
            });
            expect(secretAsked.structuredContent).toMatchObject({
              status: "asked",
              clientRequestId: "release-webhook-secret",
            });
            const asked = yield* orchestrator.getThreadProjection(parentThreadId);
            const card = asked.turnItems.find((item) => item.type === "secret_request");
            if (card?.type !== "secret_request") {
              return yield* Effect.die(new Error("Secret request card missing."));
            }
            expect(card).toMatchObject({
              label: "GitHub webhook secret",
              placeholder: "Paste the webhook secret",
            });
            // Asking again with the same id leaves the open card exactly as it was.
            yield* orchestrator.dispatch({
              type: "secret_request.record",
              commandId: CommandId.make("command:test:secret-request-replay"),
              threadId: parentThreadId,
              runId: card.runId!,
              nodeId: card.nodeId!,
              turnItemId: card.id,
              label: "Something else",
              reason: "A different reason.",
              secretStatus: "pending",
            });
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).turnItems.find(
                (item) => item.id === card.id,
              ),
            ).toMatchObject({ label: "GitHub webhook secret", runId: card.runId });
            // The agent is blocked on the user, so the thread asks for input
            // like a question does, in both shell paths.
            expect(
              (yield* orchestrator.getThreadShell(parentThreadId))?.pendingRuntimeRequest,
            ).toMatchObject({ kind: "user_input" });
            expect(threadShellFromProjection(asked).pendingRuntimeRequest).toMatchObject({
              kind: "user_input",
            });
            // What the card's Save sends (secrets.answerRequest).
            yield* secretRequests.answer(
              {
                threadId: parentThreadId,
                turnItemId: card.id,
                answer: { type: "save", secret: "github-webhook-secret" },
              },
              true,
            );
            const secretCall = yield* invoke("request_secret", {
              label: "GitHub webhook secret",
              reason: "Retry",
              delivery: "secretRef",
              clientRequestId: "release-webhook-secret",
            });
            expect(secretCall.isError).toBe(false);
            const secretResult = secretCall.structuredContent as {
              status: string;
              secretRef?: string;
            };
            expect(secretResult.status).toBe("saved");
            expect(
              (yield* orchestrator.getThreadShell(parentThreadId))?.pendingRuntimeRequest ?? null,
            ).toBeNull();
            expect(secretResult.secretRef).toMatch(/^secret-ref:[0-9a-f]{32}$/);
            // The value appears nowhere in what the agent received.
            const received = [
              ...secretCall.content.map((part) => ("text" in part ? part.text : "")),
              ...Object.values(secretResult),
            ];
            expect(received.some((value) => value.includes("github-webhook-secret"))).toBe(false);

            // A retry that lost the first result gets the same answer, with no
            // second card for the user.
            const retried = yield* invoke("request_secret", {
              label: "GitHub webhook secret",
              reason: "Signs release webhooks. Enter the same value in GitHub's webhook settings.",
              delivery: "secretRef",
              clientRequestId: "release-webhook-secret",
            });
            expect(retried.structuredContent).toEqual(secretResult);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).turnItems.filter(
                (item) => item.type === "secret_request",
              ),
            ).toHaveLength(1);

            // The ref is the secret for exactly one consumer.
            expect(
              yield* secretRequests.consume({
                ref: secretResult.secretRef as never,
                projectId,
              }),
            ).toBe("github-webhook-secret");
            const reused = yield* secretRequests
              .consume({ ref: secretResult.secretRef as never, projectId })
              .pipe(Effect.flip);
            expect(reused.message).toContain("already used");

            // A sudo password goes to a private file for the agent's own shell,
            // and the card says so instead of promising the agent never sees it.
            const sudoAsked = yield* invoke("request_secret", {
              label: "Mac administrator password",
              reason: "Runs one sudo command to install a launch daemon.",
              clientRequestId: "mac-sudo-password",
            });
            expect(sudoAsked.structuredContent).toMatchObject({ status: "asked" });
            const sudoCard = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).turnItems.find((item) => item.type === "secret_request" && item.delivery === "file");
            if (sudoCard?.type !== "secret_request") return yield* Effect.die("Missing file card");
            yield* secretRequests.answer(
              {
                threadId: parentThreadId,
                turnItemId: sudoCard.id,
                answer: { type: "save", secret: "mac-sudo-password" },
              },
              true,
            );
            const sudoCall = yield* invoke("request_secret", {
              label: "Mac administrator password",
              reason: "Retry",
              delivery: "file",
              clientRequestId: "mac-sudo-password",
            });
            expect(sudoCall.isError).toBe(false);
            const sudoResult = sudoCall.structuredContent as { status: string; file?: string };
            expect(sudoResult.status).toBe("saved");
            expect(Object.keys(sudoResult).sort()).toEqual(["deletedAt", "file", "status"]);
            const sudoFile = yield* FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) => fs.readFileString(sudoResult.file!)),
              Effect.provide(NodeServices.layer),
            );
            expect(sudoFile).toBe("mac-sudo-password");
            expect(
              sudoCall.content.some(
                (part) => "text" in part && part.text.includes("mac-sudo-password"),
              ),
            ).toBe(false);

            // A credential in parts is one card, saved with one value per field and
            // returned as one ref per field, in order.
            const modalInput = {
              label: "Modal token",
              reason: "Runs the GPU job. Create a token in Modal settings.",
              fields: [
                { label: "Token ID", placeholder: "ak-…" },
                { label: "Token secret", placeholder: "as-…" },
              ],
              delivery: "secretRef",
              clientRequestId: "modal-token",
            };
            expect((yield* invoke("request_secret", modalInput)).structuredContent).toMatchObject({
              status: "asked",
            });
            const modalCard = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).turnItems.find(
              (item) => item.type === "secret_request" && item.fields !== undefined,
            );
            if (modalCard?.type !== "secret_request")
              return yield* Effect.die("Missing parts card");
            expect(modalCard).toMatchObject({ label: "Modal token", fields: modalInput.fields });
            yield* secretRequests.answer(
              {
                threadId: parentThreadId,
                turnItemId: modalCard.id,
                answer: { type: "save", secrets: ["ak-fake-modal-id", "as-fake-modal-secret"] },
              },
              true,
            );
            const modalCall = yield* invoke("request_secret", modalInput);
            expect(modalCall.isError).toBe(false);
            const modalResult = modalCall.structuredContent as {
              status: string;
              secretRefs: ReadonlyArray<string>;
            };
            expect(Object.keys(modalResult).sort()).toEqual(["secretRefs", "status"]);
            expect(modalResult.status).toBe("saved");
            expect(JSON.stringify(modalCall)).not.toContain("fake-modal");
            expect(
              yield* Effect.forEach(modalResult.secretRefs, (ref) =>
                secretRequests.consume({ ref: ref as never, projectId }),
              ),
            ).toEqual(["ak-fake-modal-id", "as-fake-modal-secret"]);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).turnItems.find(
                (item) => item.id === modalCard.id,
              ),
            ).toMatchObject({ secretStatus: "saved", fields: modalInput.fields });

            const apiAsked = yield* invoke("request_api_key", {
              name: "FAKE_PLATFORM_API_KEY",
              label: "Fake platform",
              reason: "Call a test platform",
              clientRequestId: "fake-platform-key",
            });
            expect(apiAsked.structuredContent).toMatchObject({ status: "asked" });
            const apiCard = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).turnItems.find(
              (item) =>
                item.type === "secret_request" && item.apiKey?.name === "FAKE_PLATFORM_API_KEY",
            );
            if (apiCard?.type !== "secret_request")
              return yield* Effect.die("Missing API key request");
            expect(apiCard.apiKey).toEqual({ name: "FAKE_PLATFORM_API_KEY" });
            yield* secretRequests.answer(
              {
                threadId: parentThreadId,
                turnItemId: apiCard.id,
                answer: {
                  type: "save",
                  secret: "obviously-fake-platform-value",
                  scope: "all",
                  expiresAt: null,
                },
              },
              true,
            ); // The owner's session, which may change environment-wide keys.
            const apiCall = yield* invoke("request_api_key", {
              name: "FAKE_PLATFORM_API_KEY",
              label: "Fake platform",
              reason: "Retry",
              clientRequestId: "fake-platform-key",
            });
            expect(apiCall.isError).toBe(false);
            expect(apiCall.structuredContent).toMatchObject({ status: "api_key_saved" });
            expect(apiCall.structuredContent).not.toHaveProperty("secretRef");
            const listedKeys = yield* invoke("list_api_keys", {});
            expect(listedKeys.isError).toBe(false);
            expect(listedKeys.structuredContent).toMatchObject({
              keys: [{ name: "FAKE_PLATFORM_API_KEY", scope: "all", expiresAt: null }],
            });
            expect(
              JSON.stringify([
                apiCall,
                listedKeys,
                apiCard,
                yield* orchestrator.getThreadProjection(parentThreadId),
              ]),
            ).not.toContain("obviously-fake-platform-value");

            // A saved key for one program: one card per request, and a changed command replaces it.
            const connectKey = (...args: string[]) =>
              invoke("prepare_api_key", {
                name: "FAKE_PLATFORM_API_KEY",
                connect: { target: "/opt/tools/python", args: ["/work/run_probe.py", ...args] },
              });
            const connectCards = Effect.map(
              orchestrator.getThreadProjection(parentThreadId),
              ({ turnItems }) =>
                turnItems.flatMap((item) =>
                  item.type === "secret_request" && item.apiKey?.connect
                    ? [{ status: item.secretStatus, args: item.apiKey.connect.args.slice(1) }]
                    : [],
                ),
            );
            for (const _ of ["first", "again"])
              expect((yield* connectKey("--fast")).structuredContent).toEqual({
                status: "asked",
                note: expect.stringContaining("Let run_probe.py use your Fake Platform key?"),
              });
            expect(yield* connectCards).toEqual([{ status: "pending", args: ["--fast"] }]);
            yield* connectKey("--slow");
            expect(yield* connectCards).toEqual([
              { status: "cancelled", args: ["--fast"] },
              { status: "pending", args: ["--slow"] },
            ]);

            const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
            yield* fs.writeFileString(`${cwd}/clip.mov`, "movie");
            const delegatedCall = yield* invoke("delegate_task", {
              attachmentPaths: ["clip.mov"],
              task: delegatedPrompt,
              target: {
                providerInstanceId: claudeInstanceId,
                model: claudeModel,
              },
              mode: "wait",
              timeoutMs: 10_000,
              clientRequestId: "delegate-claude-1",
            });
            expect(delegatedCall.isError).toBe(false);
            const delegated = yield* decodeDelegateTaskResult(delegatedCall.structuredContent).pipe(
              Effect.orDie,
            );
            const retriedByRequestId = yield* invoke("delegate_task", {
              attachmentPaths: ["clip.mov"],
              task: delegatedPrompt,
              target: { providerInstanceId: claudeInstanceId, model: claudeModel },
              request_id: "delegate-claude-1",
            });
            expect(retriedByRequestId.structuredContent).toMatchObject({
              taskId: delegated.taskId,
            });
            const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentThreadId);
            const delegatedChildThreadId = childThreadIdForReference(
              parentAfterDelegate,
              delegated.taskId,
            );
            const delegatedSource = yield* orchestrator.getThreadProjection(delegatedChildThreadId);
            expect(delegatedSource.messages[0]).toMatchObject({
              senderThreadId: parentThreadId,
            });
            expect(
              delegatedSource.turnItems.find((item) => item.type === "user_message"),
            ).toMatchObject({
              senderThreadId: parentThreadId,
            });
            expect(delegated.taskId.length).toBeLessThanOrEqual(16);
            expect(delegated.status).toBe("completed");
            expect(delegated.summary).toBe(delegatedResult);
            expect(delegated.providerInstanceId).toBe(claudeInstanceId);

            const completedParent = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.subagents.some(
                  (task) =>
                    taskReference(task.id) === delegated.taskId &&
                    task.status === "completed" &&
                    task.result === delegatedResult,
                ) &&
                projection.contextTransfers.some(
                  (transfer) =>
                    transfer.type === "subagent_result" &&
                    transfer.sourceThreadId === delegatedChildThreadId,
                ),
            );
            const completedTask = completedParent.subagents.find(
              (task) => taskReference(task.id) === delegated.taskId,
            );
            expect(completedTask).toMatchObject({
              origin: "app_owned",
              createdBy: "agent",
              childThreadId: delegatedChildThreadId,
              status: "completed",
              result: delegatedResult,
            });
            // A council asks each member the same question blind and returns
            // their answers side by side for the lead to weigh.
            const councilQuestion = "Should the API boundary use a queue or direct calls?";
            const invalidCouncil = yield* invoke("council", {
              question: councilQuestion,
              members: [
                { providerInstanceId: claudeInstanceId, model: claudeModel },
                { providerInstanceId: codexInstanceId, model: "mistyped-model" },
              ],
              clientRequestId: "council-boundary",
            });
            expect(declaredFailure(invalidCouncil)).toMatchObject({
              code: "model_unavailable",
              message: expect.stringContaining("orchestrator_capabilities"),
            });
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents,
            ).toHaveLength(completedParent.subagents.length);
            const councilCall = yield* invoke("council", {
              question: councilQuestion,
              context: "Both options were prototyped last week.",
              members: [
                { providerInstanceId: claudeInstanceId, model: claudeModel },
                { providerInstanceId: codexInstanceId, model: codexModel },
              ],
              timeoutMs: 60_000,
              clientRequestId: "council-boundary",
            });
            expect(councilCall.isError).toBe(false);
            const council = councilCall.structuredContent as {
              readonly answers: ReadonlyArray<{
                readonly taskId: string | null;
                readonly providerInstanceId: string | null;
                readonly status: string;
                readonly answer: string | null;
                readonly waitTimedOut: boolean;
              }>;
              readonly note: string;
            };
            expect(council.answers.map((answer) => answer.providerInstanceId)).toEqual([
              claudeInstanceId,
              codexInstanceId,
            ]);
            const afterCouncil = yield* orchestrator.getThreadProjection(parentThreadId);
            for (const answer of council.answers) {
              expect(answer).toMatchObject({ status: "completed", waitTimedOut: false });
              if (!answer.taskId) throw new Error("Missing council task ID");
              const member = yield* orchestrator.getThreadProjection(
                childThreadIdForReference(afterCouncil, answer.taskId),
              );
              // The council stays blind even though its members inherit this checkout.
              expect(member.thread.worktreePath).toBe(cwd);
              expect(member.thread.lineage.teamBoard).toBe(false);
              expect(answer.answer).toContain(councilQuestion);
              expect(answer.answer).toContain("Answer independently for the lead.");
              expect(answer.answer).toContain("Read-only: no edits");
            }
            expect(council.note).toContain("decide");

            const child = yield* orchestrator.getThreadProjection(delegatedChildThreadId);
            expect(child.thread.worktreePath).toBe(cwd);
            expect(child.thread.lineage).toEqual({
              parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: parentThreadId,
              teamBoard: true,
            });
            expect(child.thread).toMatchObject({
              createdBy: "agent",
              creationSource: "mcp",
            });
            expect(child.thread.modelSelection).toEqual(claudeSelection);
            expect(
              child.messages
                .filter((message) => message.role === "user")
                .map((message) => message.text),
            ).toEqual([delegatedPrompt]);
            expect(
              child.contextTransfers.some(
                (transfer) =>
                  transfer.type === "subagent_spawn" && transfer.sourceThreadId === parentThreadId,
              ),
            ).toBe(true);
            yield* fs.remove(`${cwd}/clip.mov`);
            const capturedAfterDelegate = yield* Ref.get(capturedTurns);
            expect(
              capturedAfterDelegate.filter((turn) => turn.threadId === delegatedChildThreadId),
            ).toEqual([
              {
                instanceId: claudeInstanceId,
                threadId: delegatedChildThreadId,
                text: delegatedPrompt,
                attachments: [
                  expect.objectContaining({
                    type: "file",
                    name: "clip.mov",
                    mimeType: "video/quicktime",
                    sizeBytes: 5,
                  }),
                ],
              },
            ]);
            expect(
              capturedAfterDelegate.some(
                (turn) =>
                  turn.threadId === delegatedChildThreadId && turn.text.includes(parentPrompt),
              ),
            ).toBe(false);

            const delegatedStatusCall = yield* invoke("task_status", {
              taskId: delegated.taskId,
            });
            const delegatedStatus = yield* decodeDelegateTaskResult(
              delegatedStatusCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(delegatedStatus).toMatchObject({
              status: "completed",
              summary: delegatedResult,
            });
            // No tool takes these long ids, and the status would only repeat.
            for (const field of [
              "resultContextTransferId",
              "latestTerminalRunId",
              "latestTerminalResultContextTransferId",
              "latestTerminalStatus",
            ])
              expect(delegatedStatus).not.toHaveProperty(field);

            const suffix = yield* invoke("task_status", {
              taskId: delegatedStatus.taskId,
              summaryOffset: 5,
            });
            expect(suffix.structuredContent).toMatchObject({ summary: delegatedResult.slice(5) });

            const invalidGrade = yield* invoke("task_status", {
              taskId: delegated.taskId,
              grades: [{ taskId: delegated.taskId, score: 0 }],
            });
            expect(invalidGrade.structuredContent).toMatchObject({
              summary: delegatedResult,
              grades: { saved: 0 },
            });

            // Only a saved grade means the result was already read.
            const gradedStatusCall = yield* invoke("task_status", {
              taskId: delegated.taskId,
              grades: [{ taskId: delegated.taskId, score: 5 }],
            });
            const gradedStatus = yield* decodeDelegateTaskResult(
              gradedStatusCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(gradedStatus).toMatchObject({ status: "completed" });
            expect(gradedStatus.summary).toBe(
              gradedStatus.grades?.skipped.length ? delegatedResult : undefined,
            );

            // Wait-mode completion already returned its result while the parent was live.
            yield* expectOffersToStay(0);

            yield* fs.writeFileString(`${cwd}/voice.m4a`, "audio");
            const childFollowupCall = yield* invoke("t3_thread_send", {
              attachmentPaths: ["voice.m4a"],
              threadId: delegated.taskId,
              message: "Confirm the delegated API boundary remains inspected.",
              clientRequestId: "delegated-child-followup-1",
            });
            const childFollowup = yield* decodeThreadSendResult(
              childFollowupCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(childFollowup.notice).toBeUndefined();
            expect(childFollowup.runId).toBeUndefined();
            expect(childFollowup.taskId).toBeDefined();
            const childFollowupTask = taskForReference(
              yield* orchestrator.getThreadProjection(parentThreadId),
              childFollowup.taskId!,
            );
            const childFollowupProjection = yield* waitForProjection(
              orchestrator,
              delegatedChildThreadId,
              (projection) => runIdForTask(projection, childFollowupTask) !== undefined,
            );
            const childFollowupRunId = runIdForTask(childFollowupProjection, childFollowupTask)!;
            const childFollowupWaitCall = yield* invoke("t3_thread_wait", {
              threadId: delegatedChildThreadId,
              runId: childFollowupRunId,
              timeoutMs: 10_000,
            });
            const childFollowupWait = yield* decodeThreadWaitResult(
              childFollowupWaitCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(childFollowupWait).toEqual({ status: "completed" });
            expect(
              (yield* Ref.get(capturedTurns)).find(
                (turn) => turn.text === "Confirm the delegated API boundary remains inspected.",
              )?.attachments,
            ).toEqual([
              expect.objectContaining({
                type: "file",
                mimeType: "audio/mp4",
                name: "voice.m4a",
                sizeBytes: 5,
              }),
            ]);
            yield* fs.remove(`${cwd}/voice.m4a`);
            const repeatFollowup = yield* invoke("t3_thread_send", {
              threadId: delegated.taskId,
              message: "Confirm the delegated API boundary remains inspected.",
              attachmentPaths: ["voice.m4a"],
              clientRequestId: "delegated-child-followup-1",
            });
            expect(repeatFollowup.isError).toBe(false);
            const delegatedStatusAfterFollowupCall = yield* invoke("task_status", {
              taskId: delegated.taskId,
            });
            const delegatedStatusAfterFollowup = yield* decodeDelegateTaskResult(
              delegatedStatusAfterFollowupCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(delegatedStatusAfterFollowup).toMatchObject({
              status: "completed",
              summary: delegatedResult,
              latestTerminalSummary:
                "Claude completed: Confirm the delegated API boundary remains inspected.",
            });

            const activeChildFollowupCall = yield* invoke("t3_thread_send", {
              threadId: delegated.taskId,
              message: cancellationPrompt,
              clientRequestId: "delegated-child-active-followup-1",
            });
            const activeChildFollowup = yield* decodeThreadSendResult(
              activeChildFollowupCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(activeChildFollowup.runId).toBeUndefined();
            expect(activeChildFollowup.taskId).toBeDefined();
            const activeChildFollowupTask = taskForReference(
              yield* orchestrator.getThreadProjection(parentThreadId),
              activeChildFollowup.taskId!,
            );
            const activeFollowupProjection = yield* waitForProjection(
              orchestrator,
              delegatedChildThreadId,
              (projection) => {
                const runId = runIdForTask(projection, activeChildFollowupTask);
                return projection.runs.some((run) => run.id === runId && run.status === "running");
              },
            );
            const activeChildFollowupRunId = runIdForTask(
              activeFollowupProjection,
              activeChildFollowupTask,
            )!;
            const delegatedStatusDuringFollowupCall = yield* invoke("task_status", {
              taskId: delegated.taskId,
            });
            const delegatedStatusDuringFollowup = yield* decodeDelegateTaskResult(
              delegatedStatusDuringFollowupCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(delegatedStatusDuringFollowup).toMatchObject({
              status: "completed",
              summary: delegatedResult,
              hasPendingChildRuns: true,
              latestTerminalSummary:
                "Claude completed: Confirm the delegated API boundary remains inspected.",
            });
            const activeChildProjection =
              yield* orchestrator.getThreadProjection(delegatedChildThreadId);
            const legacyChildProjection = {
              ...activeChildProjection,
              contextTransfers: activeChildProjection.contextTransfers.filter(
                (transfer) => transfer.type !== "subagent_spawn",
              ),
            };
            const legacyDelegatedRun = delegatedTaskRun(legacyChildProjection, completedTask!);
            expect(legacyDelegatedRun?.id).toBe(
              runIdForTask(activeChildProjection, completedTask!),
            );
            expect(hasPendingChildRuns(legacyChildProjection, legacyDelegatedRun)).toBe(true);
            expect(
              hasPendingChildRuns(
                {
                  ...legacyChildProjection,
                  runs: legacyChildProjection.runs.map((run) =>
                    run.id === activeChildFollowupRunId ? { ...run, status: "queued" } : run,
                  ),
                },
                legacyDelegatedRun,
              ),
            ).toBe(true);
            // A queue Stop held waits for the user; it is not pending child work.
            expect(
              hasPendingChildRuns(
                {
                  ...legacyChildProjection,
                  runs: legacyChildProjection.runs.map((run) =>
                    run.id === activeChildFollowupRunId
                      ? { ...run, status: "queued", queueHeld: true }
                      : run,
                  ),
                },
                legacyDelegatedRun,
              ),
            ).toBe(false);
            // The parent can ask to archive Claude's chat while a follow-up is still running.
            const childArchive = yield* invoke("t3_thread_organize", {
              threadId: delegatedChildThreadId,
              action: "archive",
            });
            expect(childArchive.structuredContent).toEqual({ archivesWhenTurnEnds: true });
            const childShell = yield* orchestrator.getThreadShell(delegatedChildThreadId);
            expect(childShell?.archivedAt).toBeNull();
            expect(childShell?.activeRunId).toBe(activeChildFollowupRunId);
            const completedTaskCancelCall = yield* invoke("task_cancel", {
              taskId: delegated.taskId,
              reason: "Stop the child's later work too.",
              clientRequestId: "cancel-completed-delegated-task-1",
            });
            const completedTaskCancel = yield* decodeTaskCancelResult(
              completedTaskCancelCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(completedTaskCancel).toEqual({
              taskId: delegated.taskId,
              status: "completed",
            });
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => taskReference(task.id) === delegated.taskId,
              ),
            ).toMatchObject({
              result: delegatedResult,
              completionDelivery: { state: "disposed" },
            });
            // Cancelling a finished task still stops the child thread's later work.
            yield* waitForProjection(orchestrator, delegatedChildThreadId, (projection) =>
              projection.runs.some(
                (run) => run.id === activeChildFollowupRunId && run.status === "interrupted",
              ),
            );
            const delegatedStatusAfterCancelCall = yield* invoke("task_status", {
              taskId: delegated.taskId,
            });
            const delegatedStatusAfterCancel = yield* decodeDelegateTaskResult(
              delegatedStatusAfterCancelCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(delegatedStatusAfterCancel).toMatchObject({
              status: "completed",
              summary: delegatedResult,
              latestTerminalStatus: "interrupted",
            });

            // Later requested work has its own delivery, including an interrupted follow-up.
            expect(childFollowup.taskId).toBeDefined();
            expect(activeChildFollowup.taskId).toBeDefined();
            yield* waitForContinuationOffers(2);
            yield* expectOffersToStay(2);
            yield* invoke("task_status", { taskId: childFollowup.taskId });
            yield* invoke("task_status", { taskId: activeChildFollowup.taskId });
            yield* Ref.set(continuationOffers, []);

            const repeatedDelegatedCall = yield* invoke("delegate_task", {
              attachmentPaths: ["clip.mov"],
              task: delegatedPrompt,
              target: {
                providerInstanceId: claudeInstanceId,
                model: claudeModel,
              },
              mode: "async",
              clientRequestId: "delegate-claude-1",
            });
            const repeatedDelegated = yield* decodeDelegateTaskResult(
              repeatedDelegatedCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(repeatedDelegated.taskId).toBe(delegated.taskId);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.filter(
                (task) => taskReference(task.id) === delegated.taskId,
              ),
            ).toHaveLength(1);

            // Options outside the model's advertised descriptors are rejected
            // before any child thread is created.
            const rejectedOptionsCall = yield* invoke("delegate_task", {
              task: cancellationPrompt,
              target: {
                providerInstanceId: codexInstanceId,
                model: codexModel,
                options: { reasoning: "extreme" },
              },
              mode: "async",
              clientRequestId: "delegate-rejected-options-1",
            });
            expect(declaredFailure(rejectedOptionsCall)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
              code: "invalid_request",
              message: expect.stringContaining("rejected options"),
            });

            // Duplicate option ids fail fast: downstream consumers disagree on
            // whether the first or last value of a duplicated id wins.
            const duplicateOptionsCall = yield* invoke("delegate_task", {
              task: cancellationPrompt,
              target: {
                providerInstanceId: codexInstanceId,
                model: codexModel,
                options: [
                  { id: "reasoning", value: "low" },
                  { id: "reasoning", value: "high" },
                ],
              },
              mode: "async",
              clientRequestId: "delegate-duplicate-options-1",
            });
            expect(declaredFailure(duplicateOptionsCall)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
              code: "invalid_request",
              message: expect.stringContaining("more than once"),
            });

            const cancellableCall = yield* invoke("delegate_task", {
              task: cancellationPrompt,
              target: {
                providerInstanceId: codexInstanceId,
                model: codexModel,
                // Shorthand record form; decodes to the canonical array.
                options: { reasoning: "low" },
              },
              mode: "async",
              clientRequestId: "delegate-cancel-1",
            });
            const cancellable = yield* decodeDelegateTaskResult(
              cancellableCall.structuredContent,
            ).pipe(Effect.orDie);
            const parentAfterCancellable = yield* orchestrator.getThreadProjection(parentThreadId);
            const cancellableChildThreadId = childThreadIdForReference(
              parentAfterCancellable,
              cancellable.taskId,
            );
            // The child may not have started its provider turn yet.
            expect(["starting", "running"]).toContain(cancellable.status);
            // Original delegated run alone is not "later" work.
            expect(cancellable.hasPendingChildRuns).toBeUndefined();
            yield* waitForProjection(orchestrator, cancellableChildThreadId, (projection) =>
              projection.providerTurns.some((turn) => turn.status === "running"),
            );
            const statusWhileOriginalRunningCall = yield* invoke("task_status", {
              taskId: cancellable.taskId,
            });
            const statusWhileOriginalRunning = yield* decodeDelegateTaskResult(
              statusWhileOriginalRunningCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(statusWhileOriginalRunning).toMatchObject({
              status: "running",
            });
            expect(statusWhileOriginalRunning.latestTerminalRunId).toBeUndefined();
            expect(statusWhileOriginalRunning.latestTerminalStatus).toBeUndefined();
            expect(statusWhileOriginalRunning.hasPendingChildRuns).toBeUndefined();
            // The requested model options reach the child thread's selection.
            const optionedChild = yield* orchestrator.getThreadProjection(cancellableChildThreadId);
            expect(optionedChild.thread.modelSelection).toEqual({
              instanceId: codexInstanceId,
              model: codexModel,
              options: [{ id: "reasoning", value: "low" }],
            });
            const cancelCall = yield* invoke("task_cancel", {
              taskId: cancellable.taskId,
              reason: "Parent no longer needs this work.",
              clientRequestId: "cancel-1",
            });
            const cancelResult = yield* decodeTaskCancelResult(cancelCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(cancelResult.status).toBe("cancel_requested");
            yield* waitForProjection(orchestrator, cancellableChildThreadId, (projection) =>
              projection.runs.some((run) => run.status === "interrupted"),
            );
            const cancelledStatusCall = yield* invoke("task_status", {
              taskId: cancellable.taskId,
            });
            const cancelledStatus = yield* decodeDelegateTaskResult(
              cancelledStatusCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(cancelledStatus.status).toBe("interrupted");

            // Explicit task_cancel disposes automatic delivery after the child
            // interrupt succeeds. The interrupted result remains readable,
            // but it cannot create a parent continuation.
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => taskReference(task.id) === cancellable.taskId,
              )?.completionDelivery,
            ).toMatchObject({ state: "disposed" });
            yield* expectOffersToStay(0);

            const createInput = {
              clientRequestId: "create-thread-batch-1",
              threads: [
                {
                  title: "Inherited empty thread",
                },
                {
                  title: "Claude ordinary thread",
                  prompt: createdThreadPrompt,
                  target: {
                    driverKind: "claudeAgent",
                  },
                },
              ],
            };
            const createCall = yield* invoke("create_threads", createInput);
            expect(createCall.isError).toBe(false);
            const created = yield* decodeCreateThreadsResult(createCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(created.threads).toHaveLength(2);
            const emptyThread = created.threads[0]!;
            const promptedThread = created.threads[1]!;
            expect(emptyThread).toMatchObject({
              startup: "still starting",
              status: "idle",
              notice: "Empty: it runs once you send it a message.",
              createdBy: "agent",
              creationSource: "mcp",
              providerInstanceId: codexInstanceId,
              model: codexModel,
            });
            expect(promptedThread).toMatchObject({
              startup: "started",
              createdBy: "agent",
              creationSource: "mcp",
              providerInstanceId: claudeInstanceId,
              model: claudeModel,
            });
            const createdSource = yield* orchestrator.getThreadProjection(promptedThread.threadId);
            expect(createdSource.thread.worktreePath).toBe(cwd);
            expect(createdSource.messages[0]).toMatchObject({
              senderThreadId: parentThreadId,
            });
            expect(
              createdSource.turnItems.find((item) => item.type === "user_message"),
            ).toMatchObject({
              senderThreadId: parentThreadId,
            });
            const emptyProjection = yield* orchestrator.getThreadProjection(emptyThread.threadId);
            expect(emptyProjection.thread.lineage).toEqual({
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: emptyThread.threadId,
            });
            expect(emptyProjection.thread).toMatchObject({
              createdBy: "agent",
              creationSource: "mcp",
            });
            expect(emptyProjection.thread.forkedFrom).toBeNull();
            expect(emptyProjection.runs).toEqual([]);

            const defaultRenameCall = yield* invoke("t3_thread_update", {
              action: "rename",
              title: "MCP parent metadata",
              clientRequestId: "metadata-default-thread-1",
            });
            const defaultRenamed = yield* decodeThreadUpdateResult(
              defaultRenameCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(defaultRenamed).toMatchObject({
              threadId: parentThreadId,
              action: "rename",
              title: "MCP parent metadata",
            });

            const renameCall = yield* invoke("t3_thread_update", {
              threadId: emptyThread.threadId,
              action: "rename",
              title: "Metadata-managed thread",
              clientRequestId: "metadata-rename-1",
            });
            const renamed = yield* decodeThreadUpdateResult(renameCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(renamed).toMatchObject({
              threadId: emptyThread.threadId,
              action: "rename",
              title: "Metadata-managed thread",
              linkedPullRequest: null,
            });
            const repeatedRenameCall = yield* invoke("t3_thread_update", {
              threadId: emptyThread.threadId,
              action: "rename",
              title: "Metadata-managed thread",
              clientRequestId: "metadata-rename-1",
            });
            const repeatedRename = yield* decodeThreadUpdateResult(
              repeatedRenameCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(repeatedRename.commandId).toBe(renamed.commandId);
            expect(repeatedRename.sequence).toBe(renamed.sequence);
            const retryTitle = (title: string) =>
              invoke("t3_thread_update", {
                threadId: emptyThread.threadId,
                action: "rename",
                title,
                clientRequestId: "metadata-rename-1",
              });
            expect(declaredFailure(yield* retryTitle("Wrong title"))).toMatchObject({
              code: "invalid_request",
            });
            for (const [action, settled] of [
              ["settle", true],
              ["settle", true],
              ["unsettle", false],
            ] as const) {
              const settleCall = yield* invoke("t3_thread_update", {
                threadId: emptyThread.threadId,
                action,
              });
              expect(settleCall.isError).toBe(false);
              const settleResult = yield* decodeThreadUpdateResult(
                settleCall.structuredContent,
              ).pipe(Effect.orDie);
              expect(settleResult).toMatchObject({
                threadId: emptyThread.threadId,
                action,
                settled,
              });
            }

            const linkedCall = yield* invoke("t3_thread_update", {
              threadId: emptyThread.threadId,
              action: "link_pull_request",
              pullRequest: {
                repository: "pingdotgg/t3code",
                number: 8689,
                url: "https://github.com/pingdotgg/t3code/pull/8689",
              },
              clientRequestId: "metadata-link-1",
            });
            const linked = yield* decodeThreadUpdateResult(linkedCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(linked.linkedPullRequest).toEqual({
              projectId,
              repository: "pingdotgg/t3code",
              number: 8689,
              url: "https://github.com/pingdotgg/t3code/pull/8689",
            });
            // The rename was delivered before the link. Its receipt is not the current chat.
            const afterLink = yield* retryTitle("Metadata-managed thread");
            expect(afterLink.structuredContent).toMatchObject({
              sequence: renamed.sequence,
              linkedPullRequest: linked.linkedPullRequest,
            });
            const changedLink = yield* invoke("t3_thread_update", {
              threadId: emptyThread.threadId,
              action: "link_pull_request",
              pullRequest: {
                repository: "orchard/trays",
                number: 19,
                url: "https://example.org/orchard/trays/pull/19",
              },
              clientRequestId: "metadata-link-1",
            });
            expect(declaredFailure(changedLink)).toMatchObject({ code: "invalid_request" });
            const metadataReadCall = yield* invoke("t3_thread_read", {
              threadId: emptyThread.threadId,
              includeDetails: true,
            });
            const metadataRead = yield* decodeThreadReadResult(
              metadataReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(metadataRead.thread).toMatchObject({
              title: "Metadata-managed thread",
              linkedPullRequest: linked.linkedPullRequest,
            });
            const metadataListCall = yield* invoke("t3_thread_list", { limit: 100 });
            const metadataList = yield* decodeThreadListResult(
              metadataListCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(
              metadataList.threads.find((thread) => thread.threadId === emptyThread.threadId),
            ).toMatchObject({
              title: "Metadata-managed thread",
              linkedPullRequest: linked.linkedPullRequest,
            });
            expect(
              metadataList.threads.find((thread) => thread.threadId === emptyThread.threadId)
                ?.settledAt,
            ).toBeUndefined();
            const metadataRow = metadataList.threads.find(
              (thread) => thread.threadId === emptyThread.threadId,
            );
            expect(metadataRow?.runtimeMode).toBeUndefined();
            expect(metadataRow?.settled).toBeUndefined();
            // One's own subagent goes by the handle its lead has, which reads it like a thread id.
            const ownRow = metadataList.threads.find((thread) => thread.taskId !== undefined);
            expect(ownRow).not.toHaveProperty("threadId");
            expect(ownRow).not.toHaveProperty("parentThreadId");
            expect(
              (yield* invoke("t3_thread_read", { threadId: ownRow!.taskId!, limit: 1 })).isError,
            ).toBe(false);
            const metadataDetailList = yield* invoke("t3_thread_list", {
              titleContains: "Metadata-managed thread",
              includeDetails: true,
            });
            expect(metadataDetailList.structuredContent).toMatchObject({
              threads: [
                {
                  threadId: emptyThread.threadId,
                  runtimeMode: metadataRead.thread.runtimeMode,
                  settled: false,
                },
              ],
            });
            expect(metadataRead.thread).toMatchObject({ settled: false });
            expect(metadataRead.thread.settledAt).toBeUndefined();

            yield* orchestrator.dispatch({
              type: "thread.settle",
              commandId: CommandId.make("command:mcp-empty:settle"),
              threadId: emptyThread.threadId,
              settledAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
            });
            const settledReadCall = yield* invoke("t3_thread_read", {
              threadId: emptyThread.threadId,
            });
            const settledRead = yield* decodeThreadReadResult(
              settledReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(settledRead.thread).toMatchObject({
              settled: true,
              settledAt: "2026-01-01T00:00:00.000Z",
            });
            const settledListCall = yield* invoke("t3_thread_list", { settled: true, limit: 100 });
            const settledList = yield* decodeThreadListResult(
              settledListCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(settledList.threads.map((thread) => thread.threadId)).toEqual([
              emptyThread.threadId,
            ]);
            expect(settledList.threads[0]).toMatchObject({
              settled: true,
              settledAt: "2026-01-01T00:00:00.000Z",
            });
            const activeListCall = yield* invoke("t3_thread_list", { settled: false, limit: 100 });
            const activeList = yield* decodeThreadListResult(activeListCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(
              activeList.threads.some((thread) => thread.threadId === emptyThread.threadId),
            ).toBe(false);
            yield* orchestrator.dispatch({
              type: "thread.unsettle",
              commandId: CommandId.make("command:mcp-empty:unsettle"),
              threadId: emptyThread.threadId,
              reason: "user",
            });

            expect(metadataRead.thread).toMatchObject({ snoozed: false });
            expect(metadataRead.thread.snoozedUntil).toBeUndefined();
            yield* orchestrator.dispatch({
              type: "thread.snooze",
              commandId: CommandId.make("command:mcp-empty:snooze"),
              threadId: emptyThread.threadId,
              snoozedUntil: "2099-01-01T00:00:00.000Z",
            });
            const snoozedListCall = yield* invoke("t3_thread_list", { snoozed: true, limit: 100 });
            const snoozedList = yield* decodeThreadListResult(
              snoozedListCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(snoozedList.threads.map((thread) => thread.threadId)).toEqual([
              emptyThread.threadId,
            ]);
            expect(snoozedList.threads[0]).toMatchObject({
              snoozed: true,
              snoozedUntil: "2099-01-01T00:00:00.000Z",
            });
            const snoozedReadCall = yield* invoke("t3_thread_read", {
              threadId: emptyThread.threadId,
            });
            const snoozedRead = yield* decodeThreadReadResult(
              snoozedReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(snoozedRead.thread).toMatchObject({
              snoozed: true,
              snoozedUntil: "2099-01-01T00:00:00.000Z",
            });
            yield* orchestrator.dispatch({
              type: "thread.unsnooze",
              commandId: CommandId.make("command:mcp-empty:unsnooze"),
              threadId: emptyThread.threadId,
              reason: "user",
            });

            const unlinkedCall = yield* invoke("t3_thread_update", {
              threadId: emptyThread.threadId,
              action: "unlink_pull_request",
              clientRequestId: "metadata-unlink-1",
            });
            const unlinked = yield* decodeThreadUpdateResult(unlinkedCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(unlinked.linkedPullRequest).toBeNull();

            const regenerateCall = yield* invoke("t3_thread_update", {
              threadId: emptyThread.threadId,
              action: "regenerate_title",
              clientRequestId: "metadata-regenerate-title-1",
            });
            const regenerating = yield* decodeThreadUpdateResult(
              regenerateCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(regenerating).toMatchObject({
              threadId: emptyThread.threadId,
              action: "regenerate_title",
              titleRegeneration: { requestId: regenerating.commandId },
            });
            const promptedProjection = yield* waitForProjection(
              orchestrator,
              promptedThread.threadId,
              (projection) => projection.runs.some((run) => run.status === "completed"),
            );
            expect(promptedProjection.thread.lineage.parentThreadId).toBeNull();
            expect(
              promptedProjection.messages
                .filter((message) => message.role === "user")
                .map((message) => message.text),
            ).toEqual([createdThreadPrompt]);
            const createdThreadItems = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).visibleTurnItems
              .map((row) => row.item)
              .filter((item) => item.type === "thread_created");
            expect(
              createdThreadItems.map((item) => ({
                targetThreadId: item.targetThreadId,
                targetRunId: item.targetRunId,
                title: item.title,
                providerInstanceId: item.targetProviderInstanceId,
                model: item.targetModel,
              })),
            ).toEqual([
              {
                targetThreadId: emptyThread.threadId,
                targetRunId: null,
                title: emptyThread.title,
                providerInstanceId: codexInstanceId,
                model: codexModel,
              },
              {
                targetThreadId: promptedThread.threadId,
                targetRunId: promptedThread.runId,
                title: promptedThread.title,
                providerInstanceId: claudeInstanceId,
                model: claudeModel,
              },
            ]);

            const repeatedCreateCall = yield* invoke("create_threads", createInput);
            const repeatedCreated = yield* decodeCreateThreadsResult(
              repeatedCreateCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(repeatedCreated.threads[1]?.startup).toBe("started");
            expect(repeatedCreated.threads.map((thread) => thread.threadId)).toEqual(
              created.threads.map((thread) => thread.threadId),
            );
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).visibleTurnItems.filter(
                (row) => {
                  if (row.item.type !== "thread_created") return false;
                  const targetThreadId = row.item.targetThreadId;
                  return created.threads.some((thread) => thread.threadId === targetThreadId);
                },
              ),
            ).toHaveLength(2);

            const failedCreate = yield* invoke("create_threads", {
              clientRequestId: "create-thread-billing-failure",
              threads: [{ title: "Failed independent chat", prompt: createdThreadFailurePrompt }],
            });
            const failedCreated = yield* decodeCreateThreadsResult(
              failedCreate.structuredContent,
            ).pipe(Effect.orDie);
            expect(failedCreated.threads[0]?.startup).toBe("failed");
            expect(failedCreated.threads[0]?.error).toContain("Budget exhausted");
            expect(failedCreated.threads[0]?.error?.length).toBeLessThanOrEqual(200);
            const failedCreatedThread = yield* orchestrator.getThreadProjection(
              failedCreated.threads[0]!.threadId,
            );
            expect(failedCreatedThread.thread.createdChat?.startup).toBe("failed");
            expect(failedCreatedThread.thread.createdChat?.failureNoticeQueued).toBeUndefined();
            expect(failedCreatedThread.thread.lineage.parentThreadId).toBeNull();

            const promptedReadCall = yield* invoke("t3_thread_read", {
              threadId: promptedThread.threadId,
              includeDetails: true,
              fromEnd: false,
              limit: 1,
            });
            const promptedRead = yield* decodeThreadReadResult(
              promptedReadCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(promptedRead.thread.status).toBe("completed");
            expect(promptedRead.thread).toMatchObject({
              createdBy: "agent",
              creationSource: "mcp",
            });
            expect(promptedRead.items.map((item) => item.type)).toEqual(["user_message"]);
            expect(promptedRead.items[0]).toMatchObject({
              createdBy: "agent",
              creationSource: "mcp",
            });
            expect(promptedRead.hasMore).toBe(true);
            const promptedReadNextCall = yield* invoke("t3_thread_read", {
              threadId: promptedThread.threadId,
              afterPosition: promptedRead.nextPosition,
              limit: 1,
            });
            const promptedReadNext = yield* decodeThreadReadResult(
              promptedReadNextCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(promptedReadNext.items.map((item) => item.type)).toEqual(["assistant_message"]);
            expect(promptedReadNext.items[0]?.text).toBe(
              `Claude completed: ${createdThreadPrompt}`,
            );

            const tailReadCall = yield* invoke("t3_thread_read", {
              threadId: promptedThread.threadId,
              fromEnd: true,
              limit: 1,
            });
            const tailRead = yield* decodeThreadReadResult(tailReadCall.structuredContent);
            expect(tailRead.items[0]?.text).toBe(`Claude completed: ${createdThreadPrompt}`);
            expect(tailRead.hasMore).toBe(true);
            const backwardsReadCall = yield* invoke("t3_thread_read", {
              threadId: promptedThread.threadId,
              beforePosition: tailRead.prevPosition,
              limit: 1,
            });
            const backwardsRead = yield* decodeThreadReadResult(
              backwardsReadCall.structuredContent,
            );
            expect(backwardsRead.items[0]?.text).toBe(createdThreadPrompt);
            // The usual values are left out; they would repeat on every item.
            for (const usual of ["visibility", "status"])
              expect(backwardsRead.items[0]).not.toHaveProperty(usual);
            expect(backwardsRead.hasMore).toBe(false);
            const searchedReadCall = yield* invoke("t3_thread_read", {
              threadId: promptedThread.threadId,
              query: "CLAUDE completed",
              limit: 1,
            });
            const searchedRead = yield* decodeThreadReadResult(searchedReadCall.structuredContent);
            expect(searchedRead.items[0]?.position).toBe(tailRead.items[0]?.position);
            expect(searchedRead.items[0]?.snippet).toContain("Claude completed:");
            expect(searchedRead.search?.hasMoreMatches).toBe(false);

            const forkedThreadId = ThreadId.make("thread:mcp-orchestrator-inherited-read");
            yield* orchestrator.dispatch({
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-orchestrator-inherited-read"),
              sourceThreadId: promptedThread.threadId,
              targetThreadId: forkedThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Inherited read thread",
            });
            const forkedProjection = yield* orchestrator.getThreadProjection(forkedThreadId);
            expect(forkedProjection.messages).toEqual([]);
            expect(
              forkedProjection.visibleTurnItems.some(
                (row) =>
                  row.sourceThreadId === promptedThread.threadId &&
                  row.item.type === "user_message",
              ),
            ).toBe(true);

            const forkedReadCall = yield* invoke("t3_thread_read", {
              threadId: forkedThreadId,
            });
            const forkedRead = yield* decodeThreadReadResult(forkedReadCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(
              forkedRead.items.find((item) => item.text === createdThreadPrompt),
            ).toMatchObject({
              sourceThreadId: promptedThread.threadId,
              createdBy: "agent",
              creationSource: "mcp",
            });

            const inheritedSearchCall = yield* invoke("t3_thread_read", {
              threadId: forkedThreadId,
              query: "claude completed",
            });
            const inheritedSearch = yield* decodeThreadReadResult(
              inheritedSearchCall.structuredContent,
            );
            expect(inheritedSearch.items).toHaveLength(1);
            expect(inheritedSearch.items[0]).toMatchObject({
              sourceThreadId: promptedThread.threadId,
              visibility: "inherited",
              snippet: expect.stringContaining(`Claude completed: ${createdThreadPrompt}`),
            });

            const ordinaryLoopPrompt = "Run an ordinary thread loop iteration.";
            const sendCall = yield* invoke("t3_thread_send", {
              threadId: emptyThread.threadId,
              message: ordinaryLoopPrompt,
              clientRequestId: "ordinary-loop-send-1",
            });
            const sent = yield* decodeThreadSendResult(sendCall.structuredContent).pipe(
              Effect.orDie,
            );
            const sentSource = yield* orchestrator.getThreadProjection(emptyThread.threadId);
            expect(
              sentSource.messages.find((message) => message.text === ordinaryLoopPrompt),
            ).toMatchObject({
              senderThreadId: parentThreadId,
            });
            expect(
              sentSource.turnItems.find(
                (item) => item.type === "user_message" && item.text === ordinaryLoopPrompt,
              ),
            ).toMatchObject({
              senderThreadId: parentThreadId,
            });
            expect(sent).toMatchObject({
              delivery: "started",
              notice: "You’ll wake when this run ends.",
            });
            const waitCall = yield* invoke("t3_thread_wait", {
              threadId: emptyThread.threadId,
              runId: sent.runId,
              timeoutMs: 10_000,
            });
            const waited = yield* decodeThreadWaitResult(waitCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(waited).toEqual({ status: "completed" });
            const repeatedSendCall = yield* invoke("t3_thread_send", {
              threadId: emptyThread.threadId,
              message: ordinaryLoopPrompt,
              clientRequestId: "ordinary-loop-send-1",
            });
            const repeatedSend = yield* decodeThreadSendResult(
              repeatedSendCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(repeatedSend.runId).toBe(sent.runId);
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();
            const peerNotices = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).messages.filter(
              (m) => m.notification && m.text.startsWith(`Thread ${emptyThread.threadId} run `),
            );
            expect(peerNotices).toHaveLength(1);
            expect(
              (yield* Ref.get(capturedTurns))
                .filter((turn) => turn.threadId === emptyThread.threadId)
                .map((turn) => turn.text),
            ).toEqual([ordinaryLoopPrompt]);
            expect(peerNotices[0]?.text).toBe(
              `Thread ${emptyThread.threadId} run 1 completed\nCodex completed: ${ordinaryLoopPrompt}`,
            );
            expect(
              (yield* orchestrator.getThreadProjection(emptyThread.threadId)).runs,
            ).toHaveLength(1);

            const links = yield* EventSink.EventSinkV2;
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("mcp-test-link"),
              threadId: parentThreadId,
              peerThreadId: emptyThread.threadId,
              workspaceThreadId: null,
            });
            const linkId = (yield* orchestrator.getThreadShell(parentThreadId))!.threadLink!.id;
            const linkedSendCall = yield* invoke("t3_thread_send", {
              threadId: emptyThread.threadId,
              message: "Review the test results.",
              clientRequestId: "linked-peer-send",
            });
            const linkedSend = yield* decodeThreadSendResult(linkedSendCall.structuredContent);
            expect(linkedSend).toMatchObject({
              delivery: "started",
              notice: "Replies come through explicit peer sends.",
            });
            const linkedWaitCall = yield* invoke("t3_thread_wait", {
              threadId: emptyThread.threadId,
              runId: linkedSend.runId,
              timeoutMs: 10_000,
            });
            const linkedWait = yield* decodeThreadWaitResult(linkedWaitCall.structuredContent);
            expect(linkedWait).toEqual({ status: "completed" });
            yield* worker.drain();
            expect(
              (yield* orchestrator.getThreadProjection(emptyThread.threadId)).messages.find(
                (message) => message.text === "Review the test results.",
              ),
            ).toMatchObject({ senderThreadId: parentThreadId, linkedPeer: { linkId } });
            expect(
              (yield* Ref.get(capturedTurns)).findLast(
                (turn) => turn.threadId === emptyThread.threadId,
              )?.text,
            ).toContain("(agent, no user authority):\n> Review the test results.");
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).messages.filter(
                (message) =>
                  message.notification &&
                  message.text.startsWith(`Thread ${emptyThread.threadId} run `),
              ),
            ).toHaveLength(1);
            const peer = emptyThread.threadId;
            const blockedChanges = [
              ["t3_thread_organize", { threadId: peer, action: "archive" }],
              ["t3_thread_organize", { threadId: peer, action: "settle" }],
              [
                "t3_thread_organize",
                { threadId: peer, action: "snooze", snoozedUntil: "2099-01-01T00:00:00.000Z" },
              ],
              ["t3_thread_organize", { action: "archive" }],
              ["t3_thread_update", { threadId: peer, action: "rename", title: "Changed by peer" }],
              [
                "t3_thread_update",
                { threadId: peer, action: "cancel_queued", runId: "peer-queued" },
              ],
              [
                "t3_thread_configure",
                {
                  threadId: peer,
                  modelSelection: { instanceId: codexInstanceId, model: codexModel },
                },
              ],
              ["t3_thread_interrupt", { threadId: peer }],
              ["t3_queue", { threadId: peer, action: "cancel", queuedRunId: "peer-queued" }],
              [
                "t3_pending_request_respond",
                { threadId: peer, requestId: "peer-pending", answers: {} },
              ],
            ] as const;
            for (const [tool, input] of blockedChanges) {
              const refused = yield* invoke(tool, input);
              expect(
                declaredFailure(refused),
                `${tool} ${"action" in input ? input.action : ""}`,
              ).toMatchObject({
                _tag: "OrchestratorMcpFailure",
                message:
                  "Linked chats can only message each other; the user changes anything else.",
              });
            }
            expect((yield* orchestrator.getThreadShell(peer))?.threadLink?.id).toBe(linkId);
            expect((yield* orchestrator.getThreadShell(parentThreadId))?.threadLink?.id).toBe(
              linkId,
            );
            expect((yield* invoke("t3_thread_read", { threadId: peer })).isError).toBe(false);
            expect((yield* invoke("t3_thread_list", {})).isError).toBe(false);
            yield* links.commandThreadLink({
              action: "unlink",
              commandId: CommandId.make("mcp-test-unlink"),
              threadId: parentThreadId,
              linkId,
            });

            // The first batch member was created empty. A later send does not belong to its receipt.
            const replayedBatch = yield* invoke("create_threads", createInput);
            const replayedThreads = yield* decodeCreateThreadsResult(
              replayedBatch.structuredContent,
            );
            expect(replayedThreads.threads[0]?.runId).toBeNull();
            expect(replayedThreads.threads[1]?.runId).toBe(promptedThread.runId);

            // This agent never says a word. The tool waits 20 seconds for the first one, which
            // ThreadManagementService.test.ts checks; here the time runs a hundred times as fast.
            const clock = yield* Clock.Clock;
            const activeThreadCall = yield* invoke("create_threads", {
              threads: [{ prompt: cancellationPrompt, title: "Managed active thread" }],
              clientRequestId: "managed-active-thread-1",
            }).pipe(
              Effect.provideService(Clock.Clock, {
                currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
                currentTimeMillis: clock.currentTimeMillis,
                currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
                currentTimeNanos: clock.currentTimeNanos,
                monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
                monotonicTimeNanos: clock.monotonicTimeNanos,
                sleep: (duration) => clock.sleep(Duration.divideUnsafe(duration, 100)),
              }),
            );
            const activeThread = (yield* decodeCreateThreadsResult(
              activeThreadCall.structuredContent,
            ).pipe(Effect.orDie)).threads[0]!;
            const activeThreadItem = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).visibleTurnItems
              .map((row) => row.item)
              .find(
                (item) =>
                  item.type === "thread_created" && item.targetThreadId === activeThread.threadId,
              );
            expect(activeThreadItem).toMatchObject({
              type: "thread_created",
              title: "Managed active thread",
              targetThreadId: activeThread.threadId,
              targetRunId: activeThread.runId,
              targetProviderInstanceId: codexInstanceId,
              targetModel: codexModel,
            });
            const activeProjection = yield* waitForProjection(
              orchestrator,
              activeThread.threadId,
              (projection) =>
                projection.runs.some((run) => run.status === "running") &&
                projection.providerTurns.some((turn) => turn.status === "running"),
            );
            const activeRun = activeProjection.runs[0]!;
            const activeTimeoutCall = yield* invoke("t3_thread_wait", {
              threadId: activeThread.threadId,
              runId: activeRun.id,
              timeoutMs: 1,
            });
            const activeTimeout = yield* decodeThreadWaitResult(
              activeTimeoutCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(activeTimeout).toEqual({
              runId: activeRun.id,
              status: "running",
              timedOut: true,
            });
            // This independent agent steers the same Claude turn twice and queues a third send.
            const peerScope = {
              ...invocation,
              thread: { ...invocation.thread!, threadId: activeThread.threadId },
              requestNamespace: "independent-sender",
            };
            const peerSend = (key: string, message: string, mode: "auto" | "queue") =>
              invokeAs(peerScope, "t3_thread_send", {
                threadId: promptedThread.threadId,
                message,
                mode,
                clientRequestId: key,
              }).pipe(Effect.flatMap((call) => decodeThreadSendResult(call.structuredContent)));
            const peerStart = yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              threadId: promptedThread.threadId,
              commandId: CommandId.make("command:independent-claude-start"),
              messageId: MessageId.make("message:independent-claude-start"),
              text: cancellationPrompt,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator
              .streamStoredEventsFrom({
                threadId: promptedThread.threadId,
                afterSequence: peerStart.sequence,
                eventType: "provider-turn.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "provider-turn.updated" && event.payload.status === "running",
                ),
                Stream.take(1),
                Stream.runDrain,
              );
            const firstPeerSteer = yield* peerSend("steer-one", "First steer", "auto");
            const secondPeerSteer = yield* peerSend("steer-two", "Second steer", "auto");
            expect(firstPeerSteer.delivery).toBe("steered");
            expect(secondPeerSteer).toMatchObject({
              delivery: "steered",
              runId: firstPeerSteer.runId,
            });
            const queuedPeerSend = yield* peerSend(
              "queued",
              "Queued result " + "🐈".repeat(5000),
              "queue",
            );
            expect(queuedPeerSend.delivery).toBe("queued");
            expect(queuedPeerSend.notice).toContain("1 active, 0 queued ahead.");
            expect(queuedPeerSend.notice).toContain("wake when this run ends");
            expect(queuedPeerSend.runId).not.toBe(firstPeerSteer.runId);
            const peerPage = yield* invokeAs(peerScope, "t3_queue", {
              threadId: promptedThread.threadId,
              action: "list",
            });
            expect(peerPage.structuredContent).toMatchObject({
              items: [
                { queuedRunId: queuedPeerSend.runId, position: 1, ageSeconds: expect.any(Number) },
              ],
            });
            for (const action of ["cancel_queued", "steer_queued"]) {
              const refused = yield* invoke("t3_thread_update", {
                threadId: promptedThread.threadId,
                runId: queuedPeerSend.runId,
                action,
              });
              expect(declaredFailure(refused)).toMatchObject({ code: "orchestration_error" });
            }
            yield* worker.drain();
            const peerResults = () =>
              orchestrator
                .getThreadProjection(activeThread.threadId)
                .pipe(
                  Effect.map((p) =>
                    p.messages.filter(
                      (m) =>
                        m.notification && m.text.includes(`Thread ${promptedThread.threadId} run `),
                    ),
                  ),
                );
            expect(yield* peerResults()).toHaveLength(0);
            const interruptedPeer = yield* invoke("t3_thread_interrupt", {
              threadId: promptedThread.threadId,
              runId: firstPeerSteer.runId,
            });
            expect(interruptedPeer.isError).toBe(false);
            const queueWait = yield* invoke("t3_thread_wait", {
              threadId: promptedThread.threadId,
              runId: queuedPeerSend.runId,
              timeoutMs: 10_000,
            });
            expect(queueWait.structuredContent).toMatchObject({ status: "completed" });
            yield* worker.drain();
            const reports = yield* peerResults();
            // Both steers belong to the same sender and run, so they share one completion report.
            expect(reports).toHaveLength(2);
            expect(
              reports.filter((m) => m.notification?.summary.endsWith("interrupted")),
            ).toHaveLength(1);
            const queuedReply = reports.find((m) => m.notification?.outcome === "completed")!.text;
            expect(queuedReply).toContain("Claude completed: Queued result 🐈");
            expect(queuedReply).not.toContain("\uFFFD");
            expect(queuedReply).toContain("report bytes omitted");
            expect(Buffer.byteLength(queuedReply)).toBeLessThanOrEqual(16_384);
            // A later unrelated run on the same target has no sender to wake.
            const unrelated = yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              threadId: promptedThread.threadId,
              commandId: CommandId.make("command:later-peer-turn"),
              messageId: MessageId.make("message:later-peer-turn"),
              text: "Later turn",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator
              .streamStoredEventsFrom({
                threadId: promptedThread.threadId,
                afterSequence: unrelated.sequence,
                eventType: "run.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" && event.payload.status === "completed",
                ),
                Stream.take(1),
                Stream.runDrain,
              );
            yield* worker.drain();
            expect(yield* peerResults()).toHaveLength(2);

            const steerCall = yield* invoke("t3_thread_send", {
              threadId: activeThread.threadId,
              message: "Include the latest parent guidance before finishing.",
              mode: "steer",
              clientRequestId: "managed-active-steer-1",
            });
            const steered = yield* decodeThreadSendResult(steerCall.structuredContent).pipe(
              Effect.orDie,
            );
            // This Codex session has no native steering, so the steer becomes a
            // queued follow-up run instead of interrupting the active one.
            expect(steered).toMatchObject({ delivery: "queued" });
            expect(steered.runId).not.toBe(activeRun.id);
            const steeredSource = yield* orchestrator.getThreadProjection(activeThread.threadId);
            expect(steeredSource.runs.find((run) => run.id === steered.runId)).toMatchObject({
              status: "queued",
              userMessageId: steeredSource.messages.find(
                (message) =>
                  message.text === "Include the latest parent guidance before finishing.",
              )?.id,
            });
            expect(steeredSource.runs.find((run) => run.id === activeRun.id)?.status).toBe(
              "running",
            );
            const page = yield* invoke("t3_thread_update", {
              threadId: activeThread.threadId,
              action: "list_queued",
            });
            // Both peer completion notices count ahead of this send. Their text stays private.
            expect(page.structuredContent).toMatchObject({
              items: [{ queuedRunId: steered.runId, position: 3, ageSeconds: expect.any(Number) }],
              nextCursor: null,
            });
            const ownedRead = yield* invoke("t3_queue", {
              threadId: activeThread.threadId,
              action: "read",
              queuedRunId: steered.runId,
            });
            expect(ownedRead.structuredContent).toMatchObject({
              queuedRunId: steered.runId,
              text: "Include the latest parent guidance before finishing.",
              truncated: false,
            });
            const cancelMine = (threadId: string) =>
              invoke("t3_thread_update", {
                threadId,
                action: "cancel_queued",
                runId: steered.runId,
                clientRequestId: "cancel-agent-send",
              });
            const ownCancel = yield* cancelMine(activeThread.threadId);
            expect(
              (yield* cancelMine(`t3-thread://v1/${activeThread.threadId}`)).structuredContent,
            ).toEqual(ownCancel.structuredContent);
            expect(ownCancel.structuredContent).toMatchObject({
              threadId: activeThread.threadId,
              action: "cancel_queued",
              runId: steered.runId,
            });
            const messageToCancel = MessageId.make("message:mcp-cancel-queued-user");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              threadId: activeThread.threadId,
              commandId: CommandId.make("command:mcp-active:queued-user"),
              messageId: messageToCancel,
              text: "Queued user message",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            });
            const runToCancel = (yield* orchestrator.getThreadProjection(
              activeThread.threadId,
            )).runs.find((run) => run.userMessageId === messageToCancel)!;
            expect(runToCancel.status).toBe("queued");
            const cancelQueued = (runId: RunId) =>
              invoke("t3_thread_update", {
                threadId: activeThread.threadId,
                action: "cancel_queued",
                runId,
              });
            expect(declaredFailure(yield* cancelQueued(activeRun.id))).toMatchObject({
              code: "orchestration_error",
              message: expect.stringContaining("is not queued"),
            });
            expect(
              declaredFailure(
                yield* invoke("t3_thread_update", {
                  threadId: activeThread.threadId,
                  action: "steer_queued",
                  runId: runToCancel.id,
                }),
              ),
            ).toMatchObject({ code: "orchestration_error" });
            expect(declaredFailure(yield* cancelQueued(runToCancel.id))).toMatchObject({
              code: "orchestration_error",
              message: expect.stringContaining("is not queued"),
            });
            expect(
              (yield* orchestrator.getThreadProjection(activeThread.threadId)).runs.find(
                (run) => run.id === runToCancel.id,
              )?.status,
            ).toBe("queued");
            const changedAfterListing = yield* orchestrator
              .dispatch({
                type: "queued-run.cancel",
                threadId: activeThread.threadId,
                runId: runToCancel.id,
                commandId: CommandId.make("command:mcp-active:wrong-owner"),
              })
              .pipe(
                Effect.provideService(AgentQueueOwner, { threadId: parentThreadId }),
                Effect.flip,
              );
            expect(changedAfterListing).toMatchObject({
              _tag: "OrchestratorDispatchError",
              cause: expect.stringContaining("not queued by this caller"),
            });
            // The actual owner can still remove it with the UI.
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              threadId: activeThread.threadId,
              runId: runToCancel.id,
              commandId: CommandId.make("command:mcp-active:owner-clears-queued"),
            });
            // An archive from another chat must leave the turn visible and interruptible.
            const archiveCall = yield* invoke("t3_thread_organize", {
              threadId: activeThread.threadId,
              action: "archive",
            });
            const beforeStop = yield* orchestrator.getThreadProjection(activeThread.threadId);
            expect(beforeStop.thread.archivedAt).toBeNull();
            expect(beforeStop.runs.find((run) => run.id === activeRun.id)?.status).toBe("running");
            expect(archiveCall.structuredContent).toEqual({ archivesWhenTurnEnds: true });
            const interruptCall = yield* invoke("t3_thread_interrupt", {
              threadId: activeThread.threadId,
              reason: "The orchestration loop has enough evidence.",
              clientRequestId: "managed-active-interrupt-1",
            });
            const interrupted = yield* decodeThreadInterruptResult(
              interruptCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(interrupted).toEqual({ status: "interrupt_requested" });
            const interruptedWaitCall = yield* invoke("t3_thread_wait", {
              threadId: activeThread.threadId,
              runId: activeRun.id,
              timeoutMs: 10_000,
            });
            const interruptedWait = yield* decodeThreadWaitResult(
              interruptedWaitCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(interruptedWait.status).toBe("interrupted");
            expect(
              (yield* orchestrator.getThreadProjection(activeThread.threadId)).thread.archivedAt,
            ).toBeNull();
            const repeatedInterruptCall = yield* invoke("t3_thread_interrupt", {
              threadId: activeThread.threadId,
              runId: activeRun.id,
            });
            const repeatedInterrupt = yield* decodeThreadInterruptResult(
              repeatedInterruptCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(repeatedInterrupt.status).toBe("interrupted");

            const foreignThreadId = ThreadId.make("thread:mcp-foreign-project");
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-foreign-project:create"),
              threadId: foreignThreadId,
              projectId: ProjectId.make("project:mcp-foreign"),
              title: "Foreign project thread",
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            // Targets reach the whole environment; the caller's modes still cap writes.
            const foreignOrganizeCall = yield* invoke("t3_thread_organize", {
              threadId: foreignThreadId,
              action: "pin",
            });
            expect(foreignOrganizeCall.isError).toBe(false);
            expect((yield* orchestrator.getThreadShell(foreignThreadId))?.pinnedAt).not.toBeNull();

            const foreignReadCall = yield* invoke("t3_thread_read", {
              threadId: foreignThreadId,
            });
            expect(foreignReadCall.structuredContent).toMatchObject({
              thread: { threadId: foreignThreadId, projectId: "project:mcp-foreign" },
            });
            const foreignUpdateCall = yield* invoke("t3_thread_update", {
              threadId: foreignThreadId,
              action: "rename",
              title: "Renamed from another project",
            });
            expect(foreignUpdateCall.structuredContent).toMatchObject({
              threadId: foreignThreadId,
              title: "Renamed from another project",
            });
            const foreignListCall = yield* invoke("t3_thread_list", {
              projectId: "project:mcp-foreign",
            });
            const foreignListed = yield* decodeThreadListResult(
              foreignListCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(foreignListed.threads.map((thread) => thread.threadId)).toEqual([
              foreignThreadId,
            ]);
            const listCall = yield* invoke("t3_thread_list", {
              includeSubagents: false,
              includeDetails: true,
              limit: 100,
            });
            const listed = yield* decodeThreadListResult(listCall.structuredContent).pipe(
              Effect.orDie,
            );
            expect(listed.projectId).toBe(projectId);
            expect(listed.threads.map((thread) => thread.threadId)).toEqual(
              expect.arrayContaining([
                parentThreadId,
                emptyThread.threadId,
                promptedThread.threadId,
                activeThread.threadId,
              ]),
            );
            expect(
              listed.threads.find((thread) => thread.threadId === emptyThread.threadId),
            ).toMatchObject({
              createdBy: "agent",
              creationSource: "mcp",
            });
            expect(listed.threads.some((thread) => thread.threadId === foreignThreadId)).toBe(
              false,
            );
            expect(
              listed.threads.some((thread) => thread.relationshipToParent === "subagent"),
            ).toBe(false);

            // A wait-mode delegation whose blocking wait times out no longer
            // owns delivery, so delegate_task upgrades the task to "always".
            // Its terminal then wakes the parent even mid-turn.
            const upgradedCall = yield* invoke("delegate_task", {
              task: cancellationPrompt,
              target: {
                providerInstanceId: codexInstanceId,
                model: codexModel,
              },
              mode: "wait",
              timeoutMs: 1,
              clientRequestId: "delegate-wait-upgrade-1",
            });
            const upgradedDelegated = yield* decodeDelegateTaskResult(
              upgradedCall.structuredContent,
            ).pipe(Effect.orDie);
            expect(["starting", "running"]).toContain(upgradedDelegated.status);
            const upgradedChildThreadId = childThreadIdForReference(
              yield* orchestrator.getThreadProjection(parentThreadId),
              upgradedDelegated.taskId,
            );
            yield* waitForProjection(orchestrator, upgradedChildThreadId, (projection) =>
              projection.providerTurns.some((turn) => turn.status === "running"),
            );
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => taskReference(task.id) === upgradedDelegated.taskId,
              )?.completionWake,
            ).toBe("always");
            const upgradeCancelCall = yield* invoke("task_cancel", {
              taskId: upgradedDelegated.taskId,
              reason: "Terminalize while the parent run is live.",
              clientRequestId: "cancel-wait-upgrade-1",
            });
            expect(upgradeCancelCall.isError).toBe(false);
            yield* waitForProjection(orchestrator, parentThreadId, (projection) =>
              projection.subagents.some(
                (task) =>
                  taskReference(task.id) === upgradedDelegated.taskId &&
                  task.status === "interrupted",
              ),
            );
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => taskReference(task.id) === upgradedDelegated.taskId,
              )?.completionDelivery,
            ).toMatchObject({ state: "disposed" });
            yield* expectOffersToStay(0);

            // A live question ends the wait and leaves completion delivery armed.
            const questionWait = yield* invoke("delegate_task", {
              task: cancellationPrompt,
              title: "Wait question",
              target: { providerInstanceId: codexInstanceId, model: codexModel },
              mode: "wait",
              timeoutMs: 30_000,
              clientRequestId: "delegate-wait-question-1",
            }).pipe(Effect.forkChild);
            const question = (yield* waitForProjection(orchestrator, parentThreadId, (p) =>
              p.subagents.some(
                (task) => task.title === "Wait question" && task.childThreadId !== null,
              ),
            )).subagents.find((task) => task.title === "Wait question")!;
            const asking = yield* waitForProjection(orchestrator, question.childThreadId!, (p) =>
              p.providerTurns.some((turn) => turn.status === "running"),
            );
            const askedAt = yield* DateTime.now;
            const waitQuestions = [
              {
                id: "target",
                header: "Target",
                question: "Which target should the subagent use?",
                options: [
                  { label: "Local", description: "Use this machine", value: "local" },
                  { label: "Remote", description: "Use the server", value: "remote" },
                ],
              },
            ];
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("event:wait-question:item"),
                  type: "turn-item.updated",
                  threadId: question.childThreadId!,
                  occurredAt: askedAt,
                  payload: {
                    id: TurnItemId.make("turn-item:wait-question"),
                    threadId: question.childThreadId!,
                    runId: asking.runs[0]!.id,
                    nodeId: question.id,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "waiting",
                    title: "Choose target",
                    startedAt: askedAt,
                    completedAt: null,
                    updatedAt: askedAt,
                    type: "user_input_request",
                    requestId: RuntimeRequestId.make("request:wait-question"),
                    questions: waitQuestions,
                  },
                },
                {
                  id: EventId.make("event:wait-question:live"),
                  type: "runtime-request.updated",
                  threadId: question.childThreadId!,
                  occurredAt: askedAt,
                  payload: {
                    id: RuntimeRequestId.make("request:wait-question"),
                    nodeId: question.id,
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "pending",
                    responseCapability: {
                      type: "live",
                      providerSessionId: asking.providerSessions[0]!.id,
                    },
                    createdAt: askedAt,
                    resolvedAt: null,
                  },
                },
              ],
            });
            expect((yield* Fiber.join(questionWait)).structuredContent).toMatchObject({
              status: "running",
              hasPendingQuestion: true,
            });
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === question.id,
              )?.completionWake,
            ).toBe("always");
            const pendingRequestTarget = {
              threadId: taskReference(question.id),
              requestId: RuntimeRequestId.make("request:wait-question"),
            };
            const pendingRead = yield* invoke("t3_pending_request_read", pendingRequestTarget);
            expect(pendingRead.isError).toBe(false);
            expect(pendingRead.structuredContent).toMatchObject({
              questions: waitQuestions,
            });
            const pendingRespond = yield* invoke("t3_pending_request_respond", {
              ...pendingRequestTarget,
              answers: { target: "local" },
            });
            expect(pendingRespond.isError).toBe(false);
            expect(
              (yield* orchestrator.getThreadProjection(
                question.childThreadId!,
              )).runtimeRequests.find((request) => request.id === pendingRequestTarget.requestId)
                ?.status,
            ).toBe("resolved");
            // Only the options on the winning card can be answered, even if both calls
            // checked for an earlier question before either committed.
            const askBasket = (label: string, important = true) =>
              invokeAs(
                {
                  ...invocation,
                  thread: {
                    threadId: question.childThreadId!,
                    providerInstanceId: codexInstanceId,
                    providerSessionId: asking.providerSessions[0]!.id,
                  },
                },
                "ask_user",
                {
                  clientRequestId: "basket",
                  questions: [{ question: "Which basket?", options: [{ label }], important }],
                },
              );
            const choices = ["Pear", "Apple"];
            const replies = yield* Effect.forEach(choices, (label) => askBasket(label), {
              concurrency: 2,
            });
            const winner = replies.findIndex((reply) => !reply.isError);
            expect(replies.filter((reply) => !reply.isError)).toHaveLength(1);
            expect(declaredFailure(replies[1 - winner]!)).toMatchObject({
              code: "invalid_request",
            });
            const basketCard = yield* decodeAskUserResult(replies[winner]!.structuredContent);
            expect((yield* askBasket(choices[winner]!)).structuredContent).toEqual(basketCard);
            expect((yield* askBasket(choices[1 - winner]!)).isError).toBe(true);
            expect((yield* askBasket(choices[winner]!, false)).isError).toBe(true);
            const visible = yield* invoke("t3_pending_request_read", {
              threadId: taskReference(question.id),
              requestId: basketCard.requestId,
            });
            expect(visible.structuredContent).toMatchObject({
              questions: [{ options: [{ label: choices[winner] }] }],
            });
            yield* invoke("task_cancel", {
              taskId: question.id,
              clientRequestId: "cancel-wait-question-1",
            });
            yield* waitForProjection(orchestrator, parentThreadId, (p) =>
              p.subagents.some((task) => task.id === question.id && task.status === "interrupted"),
            );

            // The MCP tool cannot force the reverse interleaving (child
            // terminal before the upgrade lands), so dispatch the command
            // directly. The first wait-mode delegation completed while the
            // parent run was live, so finalize skipped its offer under
            // settled_only; the upgrade must accept, persist the policy, and
            // deliver the wake finalize declined.
            const terminalUpgrade = yield* orchestrator.dispatch({
              type: "delegated_task.wake-policy",
              commandId: CommandId.make("command:mcp-parent:wake-policy-terminal"),
              parentThreadId,
              taskId: completedTask!.id,
              completionWake: "always",
            });
            expect(
              terminalUpgrade.storedEvents.some(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  taskReference(stored.event.payload.id) === delegated.taskId &&
                  stored.event.payload.completionWake === "always",
              ),
            ).toBe(true);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => taskReference(task.id) === delegated.taskId,
              )?.completionWake,
            ).toBe("always");
            // task_status above acknowledged this terminal result, so making
            // its policy eager later cannot re-arm a stale parent wake.
            yield* expectOffersToStay(0);

            // Legacy records omit completionWake and stay settled_only. The
            // MCP service always sets the field now, so dispatch the request
            // directly to cover the legacy shape.
            const legacyDispatch = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:mcp-parent:delegate-legacy"),
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRootNodeId,
              task: cancellationPrompt,
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
            });
            const legacyTaskEvent = legacyDispatch.storedEvents.find(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.origin === "app_owned",
            );
            if (legacyTaskEvent?.event.type !== "subagent.updated") {
              return yield* Effect.die(new Error("Legacy delegated task projection missing."));
            }
            const legacyTask = legacyTaskEvent.event.payload;
            expect(legacyTask.completionWake).toBeUndefined();
            if (legacyTask.childThreadId === null) {
              return yield* Effect.die(new Error("Legacy delegated task child thread missing."));
            }
            const legacyChildThreadId = legacyTask.childThreadId;
            yield* waitForProjection(orchestrator, legacyChildThreadId, (projection) =>
              projection.providerTurns.some((turn) => turn.status === "running"),
            );
            // Nothing terminalized here, so the offer count must hold.
            yield* expectOffersToStay(0);

            // Stop cancels a queued server-owned delivery for this cohort and
            // records a barrier before any still-running child reaches a
            // terminal state.
            const stopQueuedDispatch = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:mcp-parent:stop-queued-delivery"),
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRootNodeId,
              task: "Complete the stop barrier delivery task.",
              modelSelection: claudeSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
            });
            const stopQueuedTaskEvent = stopQueuedDispatch.storedEvents.find(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.origin === "app_owned",
            );
            if (stopQueuedTaskEvent?.event.type !== "subagent.updated") {
              return yield* Effect.die(
                new Error("Stop barrier delegated task projection missing."),
              );
            }
            const stopQueuedTaskId = stopQueuedTaskEvent.event.payload.id;
            const stopQueuedProjection = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.subagents.find((task) => task.id === stopQueuedTaskId)?.status ===
                  "completed" &&
                projection.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion
                  ?.delivery !== null &&
                projection.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion
                  ?.delivery !== undefined,
            );
            const stopQueuedDelivery = stopQueuedProjection.runs.find(
              (run) => run.id === parentRun.id,
            )?.delegatedCompletion?.delivery;
            if (stopQueuedDelivery === undefined || stopQueuedDelivery === null) {
              return yield* Effect.die(new Error("Stop barrier delivery reservation missing."));
            }
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:mcp-parent:dispatch-stop-queued-delivery"),
              threadId: parentThreadId,
              messageId: stopQueuedDelivery.messageId,
              text: "Delegated task reached a terminal state.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: stopQueuedDelivery.generation,
                taskIds: stopQueuedDelivery.taskIds,
              },
            });
            const queuedStopDelivery = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.some(
                  (run) =>
                    run.userMessageId === stopQueuedDelivery.messageId && run.status === "queued",
                ),
            );
            const queuedStopDeliveryRun = queuedStopDelivery.runs.find(
              (run) => run.userMessageId === stopQueuedDelivery.messageId,
            );
            if (queuedStopDeliveryRun === undefined) {
              return yield* Effect.die(new Error("Queued stop barrier delivery missing."));
            }
            yield* Ref.set(continuationOffers, []);

            const parentStop = yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("command:mcp-parent:interrupt-wake"),
              threadId: parentThreadId,
              runId: parentRun.id,
              reason: "Settle the parent before the legacy child terminalizes.",
            });
            // A plain interrupt lets queued secret-answer notices start a new run.
            // Wait for the interrupted parent, rather than for the whole queue to settle.
            yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.runs.find((run) => run.id === parentRun.id)?.status === "interrupted",
            );
            const stoppedParent = yield* orchestrator.getThreadProjection(parentThreadId);
            expect(stoppedParent.runs.some((run) => run.id === parentRun.id)).toBe(true);
            expect(
              parentStop.storedEvents.some(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === parentRun.id &&
                  stored.event.payload.delegatedCompletion?.disposition === "stopped",
              ),
            ).toBe(true);
            expect(
              stoppedParent.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion,
            ).toMatchObject({ disposition: "stopped", delivery: null });
            expect(
              stoppedParent.runs.find((run) => run.id === queuedStopDeliveryRun.id)?.status,
            ).toBe("cancelled");
            expect(
              stoppedParent.subagents.find((task) => task.id === legacyTask.id)?.completionDelivery,
            ).toMatchObject({ state: "disposed" });
            const legacyChildRun = (yield* orchestrator.getThreadProjection(
              legacyChildThreadId,
            )).runs.find((run) => run.status === "running");
            if (legacyChildRun === undefined) {
              return yield* Effect.die(
                new Error("Still-running child was missing after parent Stop."),
              );
            }
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("command:mcp-parent:interrupt-legacy-after-parent-stop"),
              threadId: legacyChildThreadId,
              runId: legacyChildRun.id,
              reason: "Terminalize after the parent Stop barrier.",
            });
            // The parent hears of the child's end in a step of its own, a moment later.
            const told = yield* waitForProjection(
              orchestrator,
              parentThreadId,
              (projection) =>
                projection.subagents.find((task) => task.id === legacyTask.id)?.completionDelivery
                  ?.state !== "disposed",
            );
            expect(
              told.subagents.find((task) => task.id === legacyTask.id)?.completionDelivery,
            ).toMatchObject({ state: "pending", withNextTurn: true });
            yield* expectOffersToStay(0);

            // Same command against a terminal task whose finalize already
            // offered (the parent was settled then, and still is): the policy
            // must persist without a second offer, or the parent wakes twice.
            const settledUpgrade = yield* orchestrator.dispatch({
              type: "delegated_task.wake-policy",
              commandId: CommandId.make("command:mcp-parent:wake-policy-settled"),
              parentThreadId,
              taskId: legacyTask.id,
              completionWake: "always",
            });
            expect(
              settledUpgrade.storedEvents.some(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === legacyTask.id &&
                  stored.event.payload.completionWake === "always",
              ),
            ).toBe(true);
            expect(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === legacyTask.id,
              )?.completionWake,
            ).toBe("always");
            yield* expectOffersToStay(0);

            // A child that terminalizes after the coalesced delivery started
            // is held for one successor. It must not fan out into a second
            // concurrent delivery for the same parent run.
            const lateParentThreadId = ThreadId.make("thread:mcp-late-completion-parent");
            const lateParentMessageId = MessageId.make("message:mcp-late-parent:start");
            const lateParentGate = yield* Deferred.make<void>();
            const lateDeliveryGate = yield* Deferred.make<void>();
            terminalGates.set(lateParentMessageId, lateParentGate);
            yield* Ref.set(continuationOffers, []);
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-late-parent:create"),
              threadId: lateParentThreadId,
              projectId,
              title: "Late completion parent",
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-late-parent:start"),
              threadId: lateParentThreadId,
              messageId: lateParentMessageId,
              text: "Hold this parent until its completion delivery is queued.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
            });
            const lateParentProjection = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.some((run) => run.status === "running") &&
                projection.providerTurns.some((turn) => turn.status === "running"),
            );
            const lateParentRun = lateParentProjection.runs.find((run) => run.status === "running");
            if (lateParentRun?.rootNodeId === null || lateParentRun === undefined) {
              return yield* Effect.die(new Error("Late completion parent run missing."));
            }
            const earlyLateDelivery = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:mcp-late-parent:early-task"),
              parentThreadId: lateParentThreadId,
              parentRunId: lateParentRun.id,
              parentNodeId: lateParentRun.rootNodeId,
              task: "Complete before the first delivery starts.",
              modelSelection: claudeSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
            });
            const lateChild = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:mcp-late-parent:late-task"),
              parentThreadId: lateParentThreadId,
              parentRunId: lateParentRun.id,
              parentNodeId: lateParentRun.rootNodeId,
              task: cancellationPrompt,
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
            });
            const taskFromDispatch = (result: typeof earlyLateDelivery) => {
              const taskEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.origin === "app_owned",
              );
              if (taskEvent?.event.type !== "subagent.updated") {
                throw new Error("Late completion delegated task projection missing.");
              }
              return taskEvent.event.payload;
            };
            const earlyLateTask = taskFromDispatch(earlyLateDelivery);
            const lateTask = taskFromDispatch(lateChild);
            const thirdLateChild = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:mcp-late-parent:third-late-task"),
              parentThreadId: lateParentThreadId,
              parentRunId: lateParentRun.id,
              parentNodeId: lateParentRun.rootNodeId,
              task: cancellationPrompt,
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
            });
            const thirdLateTask = taskFromDispatch(thirdLateChild);
            const fourthLateTask = taskFromDispatch(
              yield* orchestrator.dispatch({
                type: "delegated_task.request",
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make("command:mcp-late-parent:fourth-late-task"),
                parentThreadId: lateParentThreadId,
                parentRunId: lateParentRun.id,
                parentNodeId: lateParentRun.rootNodeId,
                task: cancellationPrompt,
                modelSelection: codexSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                completionWake: "always",
              }),
            );
            if (
              lateTask.childThreadId === null ||
              thirdLateTask.childThreadId === null ||
              fourthLateTask.childThreadId === null
            ) {
              return yield* Effect.die(new Error("Late completion child thread missing."));
            }
            const beforeFirstDelivery = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.subagents.find((task) => task.id === earlyLateTask.id)?.status ===
                  "completed" &&
                projection.subagents.find((task) => task.id === lateTask.id)?.status ===
                  "running" &&
                projection.runs.find((run) => run.id === lateParentRun.id)?.delegatedCompletion
                  ?.delivery !== null &&
                projection.runs.find((run) => run.id === lateParentRun.id)?.delegatedCompletion
                  ?.delivery !== undefined,
            );
            const firstLateDelivery = beforeFirstDelivery.runs.find(
              (run) => run.id === lateParentRun.id,
            )?.delegatedCompletion?.delivery;
            if (firstLateDelivery === undefined || firstLateDelivery === null) {
              return yield* Effect.die(new Error("First late completion delivery missing."));
            }
            terminalGates.set(firstLateDelivery.messageId, lateDeliveryGate);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:mcp-late-parent:dispatch-first-delivery"),
              threadId: lateParentThreadId,
              messageId: firstLateDelivery.messageId,
              text: "Delegated task reached a terminal state.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: lateParentRun.id,
                generation: firstLateDelivery.generation,
                taskIds: firstLateDelivery.taskIds,
              },
            });
            yield* Deferred.succeed(lateParentGate, undefined);
            const activeFirstDelivery = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.some(
                  (run) =>
                    run.userMessageId === firstLateDelivery.messageId && run.status === "running",
                ),
            );
            const activeFirstDeliveryRun = activeFirstDelivery.runs.find(
              (run) => run.userMessageId === firstLateDelivery.messageId,
            );
            if (activeFirstDeliveryRun === undefined) {
              return yield* Effect.die(new Error("First late completion delivery did not start."));
            }
            const lateChildProjection = yield* orchestrator.getThreadProjection(
              lateTask.childThreadId,
            );
            const lateChildRun = lateChildProjection.runs[0];
            if (lateChildRun === undefined) {
              return yield* Effect.die(new Error("Late completion child run missing."));
            }
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("command:mcp-late-parent:interrupt-late-child"),
              threadId: lateTask.childThreadId,
              runId: lateChildRun.id,
              reason: "Terminalize after the first completion delivery started.",
            });
            yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.subagents.find((task) => task.id === lateTask.id)?.completionDelivery
                  ?.state === "pending",
            );
            yield* Deferred.succeed(lateDeliveryGate, undefined);
            const successorReserved = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) => {
                const delivery = projection.runs.find((run) => run.id === lateParentRun.id)
                  ?.delegatedCompletion?.delivery;
                return (
                  delivery !== undefined &&
                  delivery !== null &&
                  delivery.generation === firstLateDelivery.generation + 1 &&
                  delivery.taskIds.length === 1 &&
                  delivery.taskIds[0] === lateTask.id
                );
              },
            );
            const successorDelivery = successorReserved.runs.find(
              (run) => run.id === lateParentRun.id,
            )?.delegatedCompletion?.delivery;
            expect(successorDelivery).toMatchObject({
              generation: firstLateDelivery.generation + 1,
              taskIds: [lateTask.id],
            });
            const lateOffers = yield* waitForContinuationOffers(2);
            expect(lateOffers).toHaveLength(2);
            expect(
              successorReserved.runs.filter((run) => {
                const message = successorReserved.messages.find(
                  (candidate) => candidate.id === run.userMessageId,
                );
                return message?.delegatedCompletion?.parentRunId === lateParentRun.id;
              }),
            ).toHaveLength(1);
            if (successorDelivery === undefined || successorDelivery === null) {
              return yield* Effect.die(new Error("Late completion successor delivery missing."));
            }

            // Results that land while the successor runs wait for it to settle,
            // then go out together in one more delivery. Nothing is left
            // pending once the parent has been told about every child.
            const successorGate = yield* Deferred.make<void>();
            terminalGates.set(successorDelivery.messageId, successorGate);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:mcp-late-parent:dispatch-successor-delivery"),
              threadId: lateParentThreadId,
              messageId: successorDelivery.messageId,
              text: "Delegated task reached a terminal state.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: lateParentRun.id,
                generation: successorDelivery.generation,
                taskIds: successorDelivery.taskIds,
              },
            });
            const activeSuccessor = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.some(
                  (run) =>
                    run.userMessageId === successorDelivery.messageId && run.status === "running",
                ),
            );
            const activeSuccessorRun = activeSuccessor.runs.find(
              (run) => run.userMessageId === successorDelivery.messageId,
            );
            if (activeSuccessorRun === undefined) {
              return yield* Effect.die(new Error("Late completion successor did not start."));
            }
            expect(activeSuccessor.turnItems).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: "notification",
                  runId: activeSuccessorRun.id,
                  source: {
                    kind: "delegated_task",
                    taskIds: successorDelivery.taskIds,
                    childThreadId: lateTask.childThreadId,
                  },
                  outcome: "cancelled",
                  summary: `Delegated task "${cancellationPrompt}" stopped`,
                }),
              ]),
            );
            expect(
              activeSuccessor.turnItems.some(
                (item) =>
                  item.type === "user_message" && item.messageId === successorDelivery.messageId,
              ),
            ).toBe(false);
            for (const [label, childThreadId] of [
              ["third", thirdLateTask.childThreadId],
              ["fourth", fourthLateTask.childThreadId],
            ] as const) {
              const childProjection = yield* waitForProjection(
                orchestrator,
                childThreadId,
                (projection) =>
                  projection.runs.some((run) => run.status === "running") &&
                  projection.providerTurns.some((turn) => turn.status === "running"),
              );
              const childRun = childProjection.runs.find((run) => run.status === "running");
              if (childRun === undefined) {
                return yield* Effect.die(new Error(`${label} late completion child run missing.`));
              }
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make(`command:mcp-late-parent:interrupt-${label}-late-child`),
                threadId: childThreadId,
                runId: childRun.id,
                reason: "Terminalize while the successor delivery is running.",
              });
            }
            const pendingDuringSuccessor = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                [thirdLateTask.id, fourthLateTask.id].every(
                  (taskId) =>
                    projection.subagents.find((task) => task.id === taskId)?.completionDelivery
                      ?.state === "pending",
                ),
            );
            // The running successor still owns the cohort's only reservation.
            expect(
              pendingDuringSuccessor.runs.find((run) => run.id === lateParentRun.id)
                ?.delegatedCompletion?.delivery,
            ).toMatchObject({
              generation: successorDelivery.generation,
              taskIds: successorDelivery.taskIds,
            });
            yield* expectOffersToStay(2);
            yield* Deferred.succeed(successorGate, undefined);
            const batchedReserved = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) => {
                const delivery = projection.runs.find((run) => run.id === lateParentRun.id)
                  ?.delegatedCompletion?.delivery;
                return (
                  delivery !== undefined &&
                  delivery !== null &&
                  delivery.generation === successorDelivery.generation + 1 &&
                  projection.runs.find((run) => run.id === activeSuccessorRun.id)?.status ===
                    "completed"
                );
              },
            );
            const batchedDelivery = batchedReserved.runs.find((run) => run.id === lateParentRun.id)
              ?.delegatedCompletion?.delivery;
            if (batchedDelivery === undefined || batchedDelivery === null) {
              return yield* Effect.die(new Error("Batched late completion delivery missing."));
            }
            expect([...batchedDelivery.taskIds].toSorted()).toEqual(
              [thirdLateTask.id, fourthLateTask.id].toSorted(),
            );
            expect(
              [lateTask.id, thirdLateTask.id, fourthLateTask.id].map(
                (taskId) =>
                  batchedReserved.subagents.find((task) => task.id === taskId)?.completionDelivery
                    ?.state,
              ),
            ).toEqual(["acknowledged", "claimed", "claimed"]);
            // One offer per delivery: first, successor, and this batch.
            yield* waitForContinuationOffers(3);
            yield* expectOffersToStay(3);
            expect(
              batchedReserved.runs.filter((run) => {
                const message = batchedReserved.messages.find(
                  (candidate) => candidate.id === run.userMessageId,
                );
                return (
                  message?.delegatedCompletion?.parentRunId === lateParentRun.id &&
                  run.status !== "completed"
                );
              }),
            ).toHaveLength(0);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:mcp-late-parent:dispatch-batched-delivery"),
              threadId: lateParentThreadId,
              messageId: batchedDelivery.messageId,
              text: "Delegated tasks reached terminal states.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: lateParentRun.id,
                generation: batchedDelivery.generation,
                taskIds: batchedDelivery.taskIds,
              },
            });
            const drainedCohort = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.find((run) => run.id === lateParentRun.id)?.delegatedCompletion
                  ?.delivery === null &&
                projection.runs.some(
                  (run) =>
                    run.userMessageId === batchedDelivery.messageId && run.status === "completed",
                ),
            );
            expect(
              [earlyLateTask.id, lateTask.id, thirdLateTask.id, fourthLateTask.id].map(
                (taskId) =>
                  drainedCohort.subagents.find((task) => task.id === taskId)?.completionDelivery
                    ?.state,
              ),
            ).toEqual(["acknowledged", "acknowledged", "acknowledged", "acknowledged"]);
            yield* expectOffersToStay(3);

            // Queue Remove is a durable disposal action, not a local queue
            // edit. Start a fresh parent-run cohort so removing this delivery
            // cannot interfere with the bounded late-delivery assertions.
            const removeParentGate = yield* Deferred.make<void>();
            const removeParentMessageId = MessageId.make("message:mcp-late-parent:remove-start");
            terminalGates.set(removeParentMessageId, removeParentGate);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-late-parent:remove-start"),
              threadId: lateParentThreadId,
              messageId: removeParentMessageId,
              text: "Keep the parent active while removing automatic delivery.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
            });
            const removeParentProjection = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.some(
                  (run) => run.userMessageId === removeParentMessageId && run.status === "running",
                ),
            );
            const removeParentRun = removeParentProjection.runs.find(
              (run) => run.userMessageId === removeParentMessageId,
            );
            if (removeParentRun?.rootNodeId === null || removeParentRun === undefined) {
              return yield* Effect.die(new Error("Queue Remove parent run missing."));
            }
            const removeDelegation = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:mcp-late-parent:remove-delegate"),
              parentThreadId: lateParentThreadId,
              parentRunId: removeParentRun.id,
              parentNodeId: removeParentRun.rootNodeId,
              task: "Complete before Queue Remove disposes this automatic delivery.",
              modelSelection: claudeSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
            });
            const removeTaskEvent = removeDelegation.storedEvents.find(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.origin === "app_owned",
            );
            if (removeTaskEvent?.event.type !== "subagent.updated") {
              return yield* Effect.die(
                new Error("Queue Remove delegated task projection missing."),
              );
            }
            const removeTask = removeTaskEvent.event.payload;
            const removeReserved = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.subagents.find((task) => task.id === removeTask.id)?.status ===
                  "completed" &&
                projection.runs.find((run) => run.id === removeParentRun.id)?.delegatedCompletion
                  ?.delivery !== null &&
                projection.runs.find((run) => run.id === removeParentRun.id)?.delegatedCompletion
                  ?.delivery !== undefined,
            );
            const removeDelivery = removeReserved.runs.find((run) => run.id === removeParentRun.id)
              ?.delegatedCompletion?.delivery;
            if (removeDelivery === undefined || removeDelivery === null) {
              return yield* Effect.die(new Error("Queue Remove delivery reservation missing."));
            }
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:mcp-late-parent:remove-dispatch"),
              threadId: lateParentThreadId,
              messageId: removeDelivery.messageId,
              text: "Delegated task reached a terminal state.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: removeParentRun.id,
                generation: removeDelivery.generation,
                taskIds: removeDelivery.taskIds,
              },
            });
            const removeQueued = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.some(
                  (run) =>
                    run.userMessageId === removeDelivery.messageId && run.status === "queued",
                ),
            );
            const removeQueuedRun = removeQueued.runs.find(
              (run) => run.userMessageId === removeDelivery.messageId,
            );
            if (removeQueuedRun === undefined) {
              return yield* Effect.die(new Error("Queue Remove delivery did not queue."));
            }
            yield* Ref.set(continuationOffers, []);
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("command:mcp-late-parent:remove-queued-delivery"),
              threadId: lateParentThreadId,
              runId: removeQueuedRun.id,
            });
            const removedDelivery = yield* waitForProjection(
              orchestrator,
              lateParentThreadId,
              (projection) =>
                projection.runs.find((run) => run.id === removeParentRun.id)?.delegatedCompletion
                  ?.disposition === "disposed" &&
                projection.runs.find((run) => run.id === removeQueuedRun.id)?.status ===
                  "cancelled" &&
                projection.subagents.find((task) => task.id === removeTask.id)?.completionDelivery
                  ?.state === "disposed",
            );
            expect(
              removedDelivery.runs.find((run) => run.id === removeParentRun.id)
                ?.delegatedCompletion,
            ).toMatchObject({ disposition: "disposed", delivery: null });
            expect(
              removedDelivery.subagents.find((task) => task.id === removeTask.id),
            ).toMatchObject({ result: expect.any(String), status: "completed" });
            yield* expectOffersToStay(0);

            // A wide fan-out keeps waking its parent until every result is
            // delivered. Two children finish before the first delivery starts,
            // five while it runs, three before the successor starts, and two
            // while the successor runs. Three batched deliveries cover all
            // twelve, and the cohort never has two deliveries outstanding.
            const fanoutParentThreadId = ThreadId.make("thread:mcp-fanout-parent");
            const fanoutParentMessageId = MessageId.make("message:mcp-fanout-parent:start");
            const fanoutParentGate = yield* Deferred.make<void>();
            const firstFanoutDeliveryGate = yield* Deferred.make<void>();
            const secondFanoutDeliveryGate = yield* Deferred.make<void>();
            terminalGates.set(fanoutParentMessageId, fanoutParentGate);
            yield* Ref.set(continuationOffers, []);
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-fanout-parent:create"),
              threadId: fanoutParentThreadId,
              projectId,
              title: "Fan-out parent",
              modelSelection: codexSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:mcp-fanout-parent:start"),
              threadId: fanoutParentThreadId,
              messageId: fanoutParentMessageId,
              text: "Fan out twelve review agents.",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
            });
            const fanoutStarted = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                projection.runs.some((run) => run.status === "running") &&
                projection.providerTurns.some((turn) => turn.status === "running"),
            );
            const fanoutRun = fanoutStarted.runs.find((run) => run.status === "running");
            if (fanoutRun === undefined || fanoutRun.rootNodeId === null) {
              return yield* Effect.die(new Error("Fan-out parent run missing."));
            }
            const fanoutRootNodeId = fanoutRun.rootNodeId;
            const fanoutTasks = yield* Effect.forEach(
              Array.from({ length: 12 }, (_, index) => index),
              (index) =>
                orchestrator
                  .dispatch({
                    type: "delegated_task.request",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: CommandId.make(`command:mcp-fanout-parent:task-${index}`),
                    parentThreadId: fanoutParentThreadId,
                    parentRunId: fanoutRun.id,
                    parentNodeId: fanoutRootNodeId,
                    task: cancellationPrompt,
                    modelSelection: codexSelection,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    completionWake: "always",
                  })
                  .pipe(Effect.map(taskFromDispatch)),
            );
            type FanoutTask = (typeof fanoutTasks)[number];
            const finishFanoutChildren = (tasks: ReadonlyArray<FanoutTask>) =>
              Effect.forEach(
                tasks,
                (task) =>
                  Effect.gen(function* () {
                    const childThreadId = task.childThreadId;
                    if (childThreadId === null) {
                      return yield* Effect.die(new Error("Fan-out child thread missing."));
                    }
                    const child = yield* waitForProjection(
                      orchestrator,
                      childThreadId,
                      (projection) =>
                        projection.runs.some((run) => run.status === "running") &&
                        projection.providerTurns.some((turn) => turn.status === "running"),
                    );
                    const childRun = child.runs.find((run) => run.status === "running");
                    if (childRun === undefined) {
                      return yield* Effect.die(new Error("Fan-out child run missing."));
                    }
                    yield* orchestrator.dispatch({
                      type: "run.interrupt",
                      commandId: CommandId.make(`command:mcp-fanout-parent:finish-${task.id}`),
                      threadId: childThreadId,
                      runId: childRun.id,
                      reason: "Finish this fan-out child.",
                    });
                  }),
                { discard: true },
              );
            const fanoutDelivery = (projection: OrchestrationV2ThreadProjection) =>
              projection.runs.find((run) => run.id === fanoutRun.id)?.delegatedCompletion
                ?.delivery ?? null;
            const fanoutDeliveryRuns = (projection: OrchestrationV2ThreadProjection) =>
              projection.runs.filter(
                (run) =>
                  projection.messages.find((message) => message.id === run.userMessageId)
                    ?.delegatedCompletion?.parentRunId === fanoutRun.id,
              );
            // The cohort holds one reservation, and at most one of its
            // delivery runs is queued or running at a time.
            const expectAtMostOneOutstandingDelivery = (
              projection: OrchestrationV2ThreadProjection,
            ) =>
              expect(
                fanoutDeliveryRuns(projection).filter(
                  (run) =>
                    run.status !== "completed" &&
                    run.status !== "failed" &&
                    run.status !== "cancelled" &&
                    run.status !== "interrupted",
                ).length,
              ).toBeLessThanOrEqual(1);
            const deliveryStates = (
              projection: OrchestrationV2ThreadProjection,
              tasks: ReadonlyArray<FanoutTask>,
            ) =>
              tasks.map(
                (task) =>
                  projection.subagents.find((candidate) => candidate.id === task.id)
                    ?.completionDelivery?.state,
              );
            const sortedIds = (ids: ReadonlyArray<string>) => [...ids].toSorted();
            const idsOf = (tasks: ReadonlyArray<FanoutTask>) =>
              sortedIds(tasks.map((task) => task.id));
            const dispatchFanoutDelivery = (
              label: string,
              delivery: OrchestrationV2DelegatedCompletionDelivery,
            ) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "agent",
                creationSource: "server",
                commandId: CommandId.make(`command:mcp-fanout-parent:dispatch-${label}`),
                threadId: fanoutParentThreadId,
                messageId: delivery.messageId,
                text: "Delegated tasks reached terminal states.",
                attachments: [],
                modelSelection: codexSelection,
                dispatchMode: { type: "queue_after_active" },
                delegatedCompletion: {
                  parentRunId: fanoutRun.id,
                  generation: delivery.generation,
                  taskIds: delivery.taskIds,
                },
              });
            const deliveryRunStatus = (
              projection: OrchestrationV2ThreadProjection,
              delivery: OrchestrationV2DelegatedCompletionDelivery,
            ) => projection.runs.find((run) => run.userMessageId === delivery.messageId)?.status;

            const beforeFirstStarts = fanoutTasks.slice(0, 2);
            const duringFirst = fanoutTasks.slice(2, 7);
            const beforeSecondStarts = fanoutTasks.slice(7, 10);
            const duringSecond = fanoutTasks.slice(10, 12);

            yield* finishFanoutChildren(beforeFirstStarts);
            const firstReserved = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryStates(projection, beforeFirstStarts).every(
                  (state) => state === "claimed",
                ) && fanoutDelivery(projection)?.taskIds.length === 2,
            );
            const firstFanoutDelivery = fanoutDelivery(firstReserved);
            if (firstFanoutDelivery === null) {
              return yield* Effect.die(new Error("First fan-out delivery missing."));
            }
            expect(sortedIds(firstFanoutDelivery.taskIds)).toEqual(idsOf(beforeFirstStarts));
            terminalGates.set(firstFanoutDelivery.messageId, firstFanoutDeliveryGate);
            yield* dispatchFanoutDelivery("first", firstFanoutDelivery);
            yield* Deferred.succeed(fanoutParentGate, undefined);
            yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) => deliveryRunStatus(projection, firstFanoutDelivery) === "running",
            );

            yield* finishFanoutChildren(duringFirst);
            const pendingDuringFirst = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryStates(projection, duringFirst).every((state) => state === "pending"),
            );
            expect(fanoutDelivery(pendingDuringFirst)).toEqual(firstFanoutDelivery);
            expectAtMostOneOutstandingDelivery(pendingDuringFirst);

            yield* Deferred.succeed(firstFanoutDeliveryGate, undefined);
            const secondReserved = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryRunStatus(projection, firstFanoutDelivery) === "completed" &&
                fanoutDelivery(projection)?.generation === firstFanoutDelivery.generation + 1,
            );
            expect(sortedIds(fanoutDelivery(secondReserved)?.taskIds ?? [])).toEqual(
              idsOf(duringFirst),
            );
            expect(deliveryStates(secondReserved, beforeFirstStarts)).toEqual([
              "acknowledged",
              "acknowledged",
            ]);

            // Results that land before the successor starts join it.
            yield* finishFanoutChildren(beforeSecondStarts);
            const secondJoined = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryStates(projection, beforeSecondStarts).every(
                  (state) => state === "claimed",
                ) && fanoutDelivery(projection)?.taskIds.length === 8,
            );
            const secondFanoutDelivery = fanoutDelivery(secondJoined);
            if (secondFanoutDelivery === null) {
              return yield* Effect.die(new Error("Second fan-out delivery missing."));
            }
            expect(sortedIds(secondFanoutDelivery.taskIds)).toEqual(
              idsOf([...duringFirst, ...beforeSecondStarts]),
            );
            expectAtMostOneOutstandingDelivery(secondJoined);
            terminalGates.set(secondFanoutDelivery.messageId, secondFanoutDeliveryGate);
            yield* dispatchFanoutDelivery("second", secondFanoutDelivery);
            yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) => deliveryRunStatus(projection, secondFanoutDelivery) === "running",
            );

            yield* finishFanoutChildren(duringSecond);
            const pendingDuringSecond = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryStates(projection, duringSecond).every((state) => state === "pending"),
            );
            expectAtMostOneOutstandingDelivery(pendingDuringSecond);

            yield* Deferred.succeed(secondFanoutDeliveryGate, undefined);
            const thirdReserved = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryRunStatus(projection, secondFanoutDelivery) === "completed" &&
                fanoutDelivery(projection)?.generation === secondFanoutDelivery.generation + 1,
            );
            const thirdFanoutDelivery = fanoutDelivery(thirdReserved);
            if (thirdFanoutDelivery === null) {
              return yield* Effect.die(new Error("Third fan-out delivery missing."));
            }
            expect(sortedIds(thirdFanoutDelivery.taskIds)).toEqual(idsOf(duringSecond));
            yield* dispatchFanoutDelivery("third", thirdFanoutDelivery);
            const fanoutDrained = yield* waitForProjection(
              orchestrator,
              fanoutParentThreadId,
              (projection) =>
                deliveryRunStatus(projection, thirdFanoutDelivery) === "completed" &&
                fanoutDelivery(projection) === null,
            );
            expect(deliveryStates(fanoutDrained, fanoutTasks)).toEqual(
              fanoutTasks.map(() => "acknowledged"),
            );
            expect(
              fanoutTasks.map(
                (task) =>
                  fanoutDrained.subagents.find((candidate) => candidate.id === task.id)?.status,
              ),
            ).toEqual(fanoutTasks.map(() => "interrupted"));
            const drainedDeliveryRuns = fanoutDeliveryRuns(fanoutDrained);
            expect(drainedDeliveryRuns.map((run) => run.status)).toEqual([
              "completed",
              "completed",
              "completed",
            ]);
            const deliveredTaskIds = drainedDeliveryRuns.flatMap(
              (run) =>
                fanoutDrained.messages.find((message) => message.id === run.userMessageId)
                  ?.delegatedCompletion?.taskIds ?? [],
            );
            expect(sortedIds(deliveredTaskIds)).toEqual(idsOf(fanoutTasks));
            const offeredDeliveries = new Set(
              (yield* Ref.get(continuationOffers)).map(
                (offer) => offer.delegatedCompletion?.messageId,
              ),
            );
            expect(offeredDeliveries).toEqual(
              new Set([
                firstFanoutDelivery.messageId,
                secondFanoutDelivery.messageId,
                thirdFanoutDelivery.messageId,
              ]),
            );
          }).pipe(Effect.provide(layerTest));
        }),
      ),
  );

  it.live("starts top-level chats for outside clients within their approved modes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("orchestrator-mcp-outside-create");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const providers = [
          {
            ...codexSelection,
            driver: ProviderDriverKind.make("codex"),
            capabilities: CodexProviderCapabilitiesV2,
          },
          {
            ...claudeSelection,
            driver: ProviderDriverKind.make("claudeAgent"),
            capabilities: ClaudeProviderCapabilitiesV2,
          },
        ];
        const catalog = providers.map(makeProviderSnapshot);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
          providers.map((provider) =>
            makeDeterministicAdapter({
              ...provider,
              capturedTurns,
              shouldComplete: () => true,
              response: () => "Done.",
            }),
          ),
        );
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "orchestrator-mcp-outside-create", runtimePolicyOverride: { cwd } },
          layerRegistry,
        );
        const layerSettings = ServerSettings.layerTest({ defaultModelSelection: codexSelection });
        const layerOrchestration = Layer.merge(
          layerOrchestrator,
          ThreadManagementService.layer.pipe(
            Layer.provide(layerOrchestrator),
            Layer.provide(layerSettings),
            Layer.provide(
              CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        );
        const timestamp = IsoDateTime.make("2026-06-17T00:00:00.000Z");
        const scratchProjectId = ProjectId.make("project:scratch");
        const scratchFolder = `${cwd}/scratch/2026-06-17-start-this-chat`;
        let scratchProjectCreated = false;
        let scratchEnsures = 0;
        const layerTest = McpHttpServer.layerOrchestratorToolkit.pipe(
          Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({})),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/unused",
              ensureScratchProject: Effect.sync(() => {
                scratchEnsures += 1;
                scratchProjectCreated = true;
                return { projectId: scratchProjectId };
              }),
              folderForThread: ({ projectId: targetProjectId }) =>
                Effect.succeed(
                  targetProjectId === scratchProjectId ? Option.some(scratchFolder) : Option.none(),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
            }),
          ),
          Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(layerOrchestration),
          Layer.provide(layerRegistry),
          Layer.provide(ProviderRegistryMock.layer(catalog)),
          Layer.provide(layerSettings),
          Layer.provide(layerUnusedScheduledTaskStub),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                id === projectId
                  ? Effect.succeedSome({
                      id,
                      title: "Outside MCP test",
                      workspaceRoot: cwd,
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: timestamp,
                      updatedAt: timestamp,
                      deletedAt: null,
                    })
                  : id === scratchProjectId && scratchProjectCreated
                    ? Effect.succeedSome({
                        id,
                        title: "No project",
                        workspaceRoot: `${cwd}/scratch`,
                        defaultModelSelection: null,
                        scripts: [],
                        createdAt: timestamp,
                        updatedAt: timestamp,
                        deletedAt: null,
                      })
                    : Effect.succeedNone,
            }),
          ),
          Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-mcp-local-files-" })),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const invoke = (
            name: string,
            args: Record<string, unknown>,
            access: "approval-required" | "read-only" = "approval-required",
          ) =>
            server.callTool({ name, arguments: args }).pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("environment:mcp-orchestrator"),
                requestNamespace: "client:outside-create",
                thread: undefined,
                client: { sessionId: "outside-create", label: "Outside client", access },
                capabilities: new Set(["orchestration"] as const),
                issuedAt: 1,
              }),
            );
          const prompt = "Start this chat from an outside client.";
          const input = {
            projectId,
            clientRequestId: "outside-start",
            threads: [
              { prompt },
              {
                title: "Explicit target",
                target: { driverKind: "claudeAgent" },
                interactionMode: "plan",
              },
            ],
          };
          expect(
            declaredFailure(yield* invoke("create_threads", input, "read-only")),
          ).toMatchObject({
            code: "capability_denied",
            message: expect.stringContaining("read-only access"),
          });
          expect(
            declaredFailure(
              yield* invoke("create_threads", { threads: [{ prompt }] }, "read-only"),
            ),
          ).toMatchObject({
            code: "capability_denied",
            message: expect.stringContaining("read-only access"),
          });
          expect(scratchEnsures).toBe(0);
          expect(
            declaredFailure(
              yield* invoke("create_threads", {
                projectId: ProjectId.make("project:does-not-exist"),
                threads: [{ prompt }],
              }),
            ),
          ).toMatchObject({
            code: "invalid_request",
            message:
              "Unknown project. Omit projectId to start a chat with no project, or call t3_project_list.",
          });
          expect(
            declaredFailure(
              yield* invoke("create_threads", {
                clientRequestId: "scratch-above-ceiling",
                threads: [{ prompt, runtimeMode: "full-access" }],
              }),
            ),
          ).toMatchObject({ code: "runtime_mode_escalation_denied" });
          expect(scratchEnsures).toBe(0);
          expect(
            declaredFailure(
              yield* invoke("create_threads", {
                ...input,
                clientRequestId: "above-ceiling",
                threads: [{ prompt, runtimeMode: "full-access" }],
              }),
            ),
          ).toMatchObject({ code: "runtime_mode_escalation_denied" });

          const scratchPrompt = "Spin up a Claude agent to test.";
          const scratchCreated = yield* invoke("create_threads", {
            clientRequestId: "outside-no-project",
            threads: [
              {
                title: "Scratch test",
                prompt: scratchPrompt,
                target: { driverKind: "claudeAgent" },
              },
            ],
          }).pipe(Effect.flatMap((result) => decodeCreateThreadsResult(result.structuredContent)));
          expect(scratchEnsures).toBe(1);
          expect(scratchCreated.threads[0]).toMatchObject({
            startup: "started",
            providerInstanceId: claudeInstanceId,
            model: claudeModel,
          });
          const scratchThreadId = scratchCreated.threads[0]!.threadId;
          expect(
            declaredFailure(
              yield* invoke("t3_thread_send", {
                threadId: scratchThreadId,
                message: "Inspect this recording",
                attachmentPaths: ["recording.m4a"],
              }),
            ),
          ).toMatchObject({
            code: "invalid_request",
            message: "Local attachment paths require a sender thread.",
          });
          const scratchProjection = yield* orchestrator.getThreadProjection(scratchThreadId);
          expect(scratchProjection.thread).toMatchObject({
            projectId: scratchProjectId,
            branch: null,
            worktreePath: scratchFolder,
            runtimeMode: "approval-required",
            interactionMode: "default",
          });

          const create = () =>
            invoke("create_threads", input).pipe(
              Effect.flatMap((result) => decodeCreateThreadsResult(result.structuredContent)),
            );
          const {
            threads: [created, explicit],
          } = yield* create();
          expect(created).toMatchObject({
            startup: "started",
            createdBy: "agent",
            creationSource: "mcp",
            providerInstanceId: codexInstanceId,
            model: codexModel,
          });
          expect(explicit).toMatchObject({
            providerInstanceId: claudeInstanceId,
            model: claudeModel,
          });
          expect(
            (yield* orchestrator.getThreadProjection(explicit!.threadId)).thread,
          ).toMatchObject({
            runtimeMode: "approval-required",
            interactionMode: "plan",
          });
          const { threadId, runId } = created!;
          const projection = yield* orchestrator.getThreadProjection(threadId);
          expect(projection.thread).toMatchObject({
            projectId,
            lineage: { parentThreadId: null, rootThreadId: threadId },
            branch: null,
            worktreePath: null,
            runtimeMode: "approval-required",
            interactionMode: "default",
          });
          expect(projection.thread.createdChat).toBeUndefined();
          const message = projection.messages.find((message) => message.role === "user");
          expect(message?.text).toBe(prompt);
          expect(message?.senderThreadId).toBeUndefined();

          // Both creations are committed before their providers disappear.
          catalog.splice(0);
          const retry = yield* create();
          expect(retry.threads[0]).toMatchObject({ threadId, runId, startup: "started" });
          expect(retry.threads[1]?.threadId).toBe(explicit!.threadId);
          const list = yield* invoke("t3_thread_list", { projectId, includeSubagents: false });
          const listed = yield* decodeThreadListResult(list.structuredContent);
          expect(listed.threads.map((thread) => thread.threadId).sort()).toEqual(
            [threadId, explicit!.threadId].sort(),
          );
          expect(yield* Ref.get(capturedTurns)).toEqual([
            { instanceId: claudeInstanceId, threadId: scratchThreadId, text: scratchPrompt },
            { instanceId: codexInstanceId, threadId, text: prompt },
          ]);

          catalog.push(...providers.map(makeProviderSnapshot));
          const prompts = ["Count the trays.", "Check the labels."];
          const race = yield* Effect.forEach(
            prompts,
            (text) =>
              invoke("create_threads", {
                projectId,
                clientRequestId: "same-key",
                threads: [{ prompt: text }],
              }),
            { concurrency: 2 },
          );
          expect(race.filter((reply) => !reply.isError)).toHaveLength(1);
          const winner = race.findIndex((reply) => !reply.isError);
          expect(declaredFailure(race[1 - winner]!)).toMatchObject({ code: "invalid_request" });
          const accepted = yield* decodeCreateThreadsResult(race[winner]!.structuredContent);
          expect((yield* Ref.get(capturedTurns)).slice(2)).toEqual([
            {
              instanceId: codexInstanceId,
              threadId: accepted.threads[0]!.threadId,
              text: prompts[winner],
            },
          ]);
        }).pipe(Effect.provide(layerTest));
      }),
    ),
  );

  it.live("reports running and queued child follow-ups from a Codex replay transcript", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("delegated-task-status");
        // The parent turn remains active while the child finishes and the MCP
        // tools are called; exhausting the transcript must not exit Codex.
        const rawTranscript = yield* readDelegatedTaskStatusTranscript();
        const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
          materializeReplayTranscriptWorkspace(rawTranscript, cwd),
        );
        const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
          {
            name: "delegated-task-status/codex",
            transcript,
            commands: [],
            runtimePolicyOverride: { cwd },
          },
          CodexOrchestratorReplayHarness,
        );
        const layerOrchestration = Layer.merge(
          layerOrchestrator,
          ThreadManagementService.layer.pipe(
            Layer.provide(layerOrchestrator),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(
              CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          ),
        );
        const layerProviderRegistry = ProviderRegistryMock.layer([
          makeProviderSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: codexModel,
          }),
        ]);
        const layerTest = layerOrchestratorToolkit.pipe(
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(layerOrchestration),
          Layer.provide(
            CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript).pipe(
              Layer.provide(McpProviderSessions.layer),
            ),
          ),
          Layer.provide(layerProviderRegistry),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerUnusedScheduledTaskStub),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provideMerge(
            SecretRequests.layer.pipe(
              Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
              Layer.provide(layerNoOpenCards),
              Layer.provide(layerMemorySecretStore),
              Layer.provide(layerOrchestration),
            ),
          ),
          Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-mcp-local-files-" })),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const server = yield* McpServer.McpServer;
          const parentCreate = yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mcp-replay-parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP replay parent",
            modelSelection: codexSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:mcp-replay-parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:mcp-replay-parent:start"),
            text: parentPrompt,
            attachments: [],
            modelSelection: codexSelection,
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: parentCreate.sequence,
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "provider-turn.updated" &&
                  stored.event.payload.status === "running",
              ),
              Stream.runHead,
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die("Parent provider turn did not start."),
                  onSome: () => Effect.void,
                }),
              ),
            );

          const invocation: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:mcp-replay"),
            requestNamespace: "mcp-provider-session-replay-parent",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "mcp-provider-session-replay-parent",
              providerInstanceId: codexInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          const delegationStartSequence =
            yield* orchestrator.getThreadEventSequence(parentThreadId);
          const delegatedCall = yield* invoke("delegate_task", {
            task: delegatedPrompt,
            target: {
              providerInstanceId: codexInstanceId,
              model: codexModel,
            },
            mode: "async",
            clientRequestId: "delegate-codex-replay-1",
          });
          const delegatedStart = yield* decodeDelegateTaskResult(
            delegatedCall.structuredContent,
          ).pipe(Effect.orDie);
          const parentAfterDelegation = yield* orchestrator.getThreadProjection(parentThreadId);
          const delegatedTaskRecord = taskForReference(
            parentAfterDelegation,
            delegatedStart.taskId,
          );
          const delegatedChildThreadId = childThreadIdForReference(
            parentAfterDelegation,
            delegatedStart.taskId,
          );
          const delegatedInitialChildProjection = yield* waitForProjection(
            orchestrator,
            delegatedChildThreadId,
            (projection) => runIdForTask(projection, delegatedTaskRecord) !== undefined,
          );
          const delegatedOriginalRunId = runIdForTask(
            delegatedInitialChildProjection,
            delegatedTaskRecord,
          );
          expect(delegatedOriginalRunId).toBeDefined();
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: delegationStartSequence,
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "context-transfer.created" &&
                  stored.event.payload.type === "subagent_result" &&
                  stored.event.payload.sourceThreadId === delegatedChildThreadId &&
                  stored.event.payload.sourcePoint.runId === delegatedOriginalRunId,
              ),
              Stream.runHead,
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die("Delegated result transfer was not created."),
                  onSome: () => Effect.void,
                }),
              ),
            );
          const delegatedStatusCall = yield* invoke("task_status", {
            taskId: delegatedStart.taskId,
          });
          const delegated = yield* decodeDelegateTaskResult(
            delegatedStatusCall.structuredContent,
          ).pipe(Effect.orDie);
          expect(delegated).toMatchObject({
            status: "completed",
            summary: delegatedResult,
            providerInstanceId: codexInstanceId,
          });

          // Delegated children are subagent threads too, but T3 owns them, so
          // they keep taking follow-ups (provider-native children do not).
          const delegatedChild = yield* orchestrator.getThreadProjection(delegatedChildThreadId);
          expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
          expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
          const followupStartSequence =
            yield* orchestrator.getThreadEventSequence(delegatedChildThreadId);
          const runningFollowupCall = yield* invoke("t3_thread_send", {
            threadId: delegated.taskId,
            message: cancellationPrompt,
            clientRequestId: "delegated-child-replay-running-1",
          });
          const runningFollowup = yield* decodeThreadSendResult(
            runningFollowupCall.structuredContent,
          ).pipe(Effect.orDie);
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: delegatedChildThreadId,
              afterSequence: followupStartSequence,
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "provider-turn.updated" &&
                  stored.event.payload.status === "running",
              ),
              Stream.runHead,
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die("Follow-up provider turn did not start."),
                  onSome: () => Effect.void,
                }),
              ),
            );

          const queuedFollowupCall = yield* invoke("t3_thread_send", {
            threadId: delegated.taskId,
            message: queuedFollowupPrompt,
            mode: "queue",
            clientRequestId: "delegated-child-replay-queued-1",
          });
          const queuedFollowup = yield* decodeThreadSendResult(
            queuedFollowupCall.structuredContent,
          ).pipe(Effect.orDie);
          expect(queuedFollowup).toMatchObject({
            status: "queued",
            delivery: "queued",
          });

          const pendingProjection = yield* orchestrator.getThreadProjection(delegatedChildThreadId);
          const followupTasks = (yield* orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.filter(
            (task) =>
              task.childThreadId === delegatedChildThreadId &&
              taskReference(task.id) !== delegated.taskId,
          );
          expect(followupTasks).toHaveLength(2);
          expect(followupTasks.every((task) => task.result === null)).toBe(true);
          expect(followupTasks.map((task) => taskReference(task.id))).toEqual([
            runningFollowup.taskId,
            queuedFollowup.taskId,
          ]);
          expect(runningFollowup.runId).toBeUndefined();
          expect(queuedFollowup.runId).toBeUndefined();
          const runningFollowupTask = taskForReference(
            yield* orchestrator.getThreadProjection(parentThreadId),
            runningFollowup.taskId!,
          );
          const queuedFollowupTask = taskForReference(
            yield* orchestrator.getThreadProjection(parentThreadId),
            queuedFollowup.taskId!,
          );
          const runningFollowupRunId = runIdForTask(pendingProjection, runningFollowupTask)!;
          const queuedFollowupRunId = runIdForTask(pendingProjection, queuedFollowupTask)!;
          expect(
            pendingProjection.runs.find((run) => run.id === delegatedOriginalRunId)?.status,
          ).toBe("completed");
          expect(
            pendingProjection.runs.find((run) => run.id === runningFollowupRunId)?.status,
          ).toBe("running");
          expect(pendingProjection.runs.find((run) => run.id === queuedFollowupRunId)?.status).toBe(
            "queued",
          );
          expect(
            (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
              (run) => run.status === "running",
            ),
          ).toBe(true);

          const pendingStatusCall = yield* invoke("task_status", {
            taskId: delegated.taskId,
          });
          const pendingStatus = yield* decodeDelegateTaskResult(
            pendingStatusCall.structuredContent,
          ).pipe(Effect.orDie);
          expect(pendingStatus).toMatchObject({
            status: "completed",
            summary: delegatedResult,
            hasPendingChildRuns: true,
          });
          expect(pendingStatus.latestTerminalSummary).toBeUndefined();

          for (const followup of [runningFollowup, queuedFollowup]) {
            const response = yield* invoke("task_status", { taskId: followup.taskId });
            const status = yield* decodeDelegateTaskResult(response.structuredContent).pipe(
              Effect.orDie,
            );
            expect(status.status).toBe(followup === runningFollowup ? "running" : "queued");
            expect(status.latestTerminalStatus).toBeUndefined();
            expect(status.latestTerminalSummary).toBeUndefined();
          }

          const finalSequence = yield* orchestrator.getThreadEventSequence(delegatedChildThreadId);
          const interruptCall = yield* invoke("t3_thread_interrupt", {
            threadId: delegated.taskId,
            runId: runningFollowupRunId,
            reason: "Allow the queued replay follow-up to run.",
            clientRequestId: "interrupt-delegated-child-replay-1",
          });
          const interrupt = yield* decodeThreadInterruptResult(
            interruptCall.structuredContent,
          ).pipe(Effect.orDie);
          expect(interrupt).toEqual({ status: "interrupt_requested" });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: delegatedChildThreadId,
              afterSequence: finalSequence,
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === queuedFollowupRunId &&
                  stored.event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die("Queued follow-up did not complete."),
                  onSome: () => Effect.void,
                }),
              ),
            );

          const finalProjection = yield* orchestrator.getThreadProjection(delegatedChildThreadId);
          expect(finalProjection.runs.find((run) => run.id === runningFollowupRunId)?.status).toBe(
            "interrupted",
          );
          expect(finalProjection.runs.find((run) => run.id === queuedFollowupRunId)?.status).toBe(
            "completed",
          );
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: finalSequence,
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === followupTasks[1]!.id &&
                  stored.event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die("Follow-up task did not settle."),
                  onSome: () => Effect.void,
                }),
              ),
            );
          const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(finishedParent.runs.at(-1)?.status).toBe("running");
          expect(
            finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
          ).toBe("interrupted");
          expect(
            finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
          ).toMatchObject({
            status: "completed",
            result: queuedFollowupResult,
          });
          expect(
            finishedParent.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === delegatedChildThreadId,
            ),
          ).toHaveLength(3);
          expect(
            finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const finalStatusCall = yield* invoke("task_status", {
            taskId: delegated.taskId,
          });
          const finalStatus = yield* decodeDelegateTaskResult(
            finalStatusCall.structuredContent,
          ).pipe(Effect.orDie);
          expect(finalStatus).toMatchObject({
            status: "completed",
            summary: delegatedResult,
            latestTerminalSummary: queuedFollowupResult,
          });
          const transferReads: Array<string> = [];
          const messageReads: Array<string> = [];
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                const query = span.attributes.get("db.query.text");
                if (typeof query !== "string") return;
                if (
                  /SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)
                ) {
                  transferReads.push(query);
                }
                if (
                  /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
                ) {
                  messageReads.push(query);
                }
              };
              return span;
            },
          });
          const wait = yield* invoke(
            "t3_thread_wait",
            { threadId: delegatedChildThreadId, runId: queuedFollowupRunId },
            { ...invocation, thread: undefined },
          ).pipe(Effect.withTracer(tracer));
          expect(wait.isError).not.toBe(true);
          const expectedWait = {
            threadId: delegatedChildThreadId,
            runId: queuedFollowupRunId,
            status: "completed",
            timedOut: false,
          };
          expect(wait.structuredContent).toEqual(expectedWait);
          expect(messageReads).toEqual([]);
          expect(transferReads).toHaveLength(0);
          const parentlessRead = yield* invoke(
            "t3_thread_read",
            // Agents read newest first by default; a client asks for the same page.
            { threadId: delegatedChildThreadId, limit: 100, fromEnd: true },
            { ...invocation, thread: undefined },
          ).pipe(Effect.withTracer(tracer));
          expect(parentlessRead.isError).not.toBe(true);
          expect(transferReads).toHaveLength(0);
          const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            afterParentlessRead.subagents.find(
              (task) => taskReference(task.id) === queuedFollowup.taskId,
            )?.completionDelivery?.state,
          ).toBe("claimed");

          const read = yield* invoke("t3_thread_read", {
            threadId: delegated.taskId,
            limit: 100,
            includeDetails: true,
          }).pipe(Effect.withTracer(tracer));
          expect(read.isError).not.toBe(true);
          expect(transferReads.length).toBeGreaterThan(0);
          expect(read.structuredContent).toEqual(parentlessRead.structuredContent);
          const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            afterRead.subagents.find((task) => taskReference(task.id) === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("acknowledged");

          const messageReadsBeforeCapabilities = messageReads.length;
          const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
            Effect.withTracer(tracer),
          );
          expect(capabilities.isError).not.toBe(true);
          expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        }).pipe(Effect.provide(layerTest));
      }),
    ),
  );
});
