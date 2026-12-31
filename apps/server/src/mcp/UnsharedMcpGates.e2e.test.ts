import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  WorkflowId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import { registerBotTools, setBotThreads } from "../bots/botsRuntime.ts";
import * as ComputerUseService from "../computer/ComputerUseService.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { layerFixed as layerRemoteLinksFixed } from "../link/RemoteLinksSwitch.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RemoteLinkService from "../orchestration-v2/RemoteLinkService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { makeMemoryRemoteLinkTransport } from "../orchestration-v2/testkit/RemoteLinkTransport.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BrowserObservations from "../preview/BrowserObservations.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as QaSandbox from "../preview/QaSandbox.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  registerWorkflowsAgentAccess,
  setWorkflowsBetaEnabled,
} from "../workflows/workflowsBeta.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as BotHandlers from "./toolkits/bots/handlers.ts";
import { BotToolkit } from "./toolkits/bots/tools.ts";
import * as ComputerHandlers from "./toolkits/computer/handlers.ts";
import { ComputerStandardToolkit } from "./toolkits/computer/tools.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import { DeviceStandardToolkit } from "./toolkits/device/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import { PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflows/handlers.ts";
import { WorkflowToolkit } from "./toolkits/workflows/tools.ts";

const envId = EnvironmentId.make("environment:sec14-unshared-e2e");
const projectA = ProjectId.make("project:unshared-e2e-a");
const projectB = ProjectId.make("project:unshared-e2e-b");
const scratchProject = ProjectId.make("project:unshared-e2e-scratch");
const instanceId = ProviderInstanceId.make("codex");
const selection = { instanceId, model: "gpt-5.4" };

const linkedLeftId = ThreadId.make("thread:e2e-linked-left");
const linkedRightId = ThreadId.make("thread:e2e-linked-right");
const remoteLinkedId = ThreadId.make("thread:e2e-remote-linked");

const privateTargetId = ThreadId.make("thread:e2e-private-target");
const otherProjectChatId = ThreadId.make("thread:e2e-other-project");

const topLevelId = ThreadId.make("thread:e2e-unshared-top");
const forkId = ThreadId.make("thread:e2e-unshared-fork");
const botChatId = ThreadId.make("thread:bot:bot-a1b2c3d4e5f6");
const scheduledChatId = ThreadId.make("thread:e2e-unshared-scheduled");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "sec14-unshared-e2e", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sec14-unshared-e2e", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  if (result.isError !== true) return undefined;
  const text = result.content[0];
  if (text?.type !== "text") return { message: "" };
  try {
    return JSON.parse(text.text) as { readonly code?: string; readonly message?: string };
  } catch {
    return { message: text.text };
  }
};

const catalog: ReadonlyArray<ServerProvider> = [
  {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-03T00:00:00.000Z",
    models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

function makeLiveAdapter(): ProviderAdapter.ProviderAdapterV2["Service"] {
  const driver = ProviderDriverKind.make("codex");
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: selection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        return {
          instanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          close: Effect.void,
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const t = yield* DateTime.now;
              const nativeId = `native:${threadInput.threadId}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId, strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: null,
                forkedFrom: null,
                createdAt: t,
                updatedAt: t,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              const t = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(
                `pturn:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              yield* PubSub.publish(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  runAttemptId: turnInput.attemptId,
                  nodeId: turnInput.rootNodeId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                    strength: "strong",
                  },
                  ordinal: turnInput.runOrdinal,
                  status: "running",
                  startedAt: t,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.void,
          interruptTurn: (interruptInput) =>
            PubSub.publish(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: interruptInput.providerThread.id,
              providerTurnId: interruptInput.providerTurnId,
              runOrdinal: 1,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            }).pipe(Effect.asVoid),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
}

function scopeFor(threadId: ThreadId): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: envId,
    requestNamespace: `session:${threadId}`,
    thread: { threadId, providerSessionId: `ps:${threadId}`, providerInstanceId: instanceId },
    client: undefined,
    capabilities: new Set(["orchestration", "worktree", "pull-requests", "preview", "device"]),
    issuedAt: 1,
  };
}

describe("SEC-14 end-to-end: ordinary unshared chats keep every gated MCP tool while other chats are shared and linked", () => {
  it.live(
    "preserves every SEC-14-gated MCP tool for top-level, subagent, fork, bot, and scheduled-task chats while other chats are shared and linked",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("sec14-unshared-e2e");
          const otherRepo = yield* checkpointWorkspace("sec14-unshared-other");
          const adapter = makeLiveAdapter();
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            { name: "sec14-unshared-e2e", runtimePolicyOverride: { cwd } },
            layerRegistry,
            { runEffectWorker: true },
          );
          const layerSettings = ServerSettings.layerTest({
            ...DEFAULT_SERVER_SETTINGS,
            defaultModelSelection: selection,
          });
          const layerServerConfig = ServerConfig.layerTest(cwd, { prefix: "t3-sec14-unshared-" });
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
          const layerRuntime = Layer.mergeAll(
            layerOrchestration,
            layerSettings,
            layerRegistry,
            ProviderRegistryMock.layer(catalog),
          );

          const timestamp = IsoDateTime.make("2026-12-03T00:00:00.000Z");
          const projects = new Map([
            [
              projectA,
              {
                id: projectA,
                title: "Project A",
                workspaceRoot: cwd,
                defaultModelSelection: selection,
                scripts: [],
                createdAt: timestamp,
                updatedAt: timestamp,
                deletedAt: null,
              },
            ],
            [
              projectB,
              {
                id: projectB,
                title: "Project B",
                workspaceRoot: otherRepo,
                defaultModelSelection: selection,
                scripts: [],
                createdAt: timestamp,
                updatedAt: timestamp,
                deletedAt: null,
              },
            ],
            [
              scratchProject,
              {
                id: scratchProject,
                title: "No project",
                workspaceRoot: cwd,
                defaultModelSelection: selection,
                scripts: [],
                createdAt: timestamp,
                updatedAt: timestamp,
                deletedAt: null,
              },
            ],
          ]);

          const transport = yield* makeMemoryRemoteLinkTransport;
          const scheduledTasks = new Map<ScheduledTaskId, ScheduledTask>();
          let nextTaskCounter = 0;
          const brokerRequests: Array<PreviewAutomationBroker.PreviewAutomationInvokeInput> = [];
          const qaStatusCalls: ThreadId[] = [];
          const computerStatusCalls: number[] = [];
          const deviceCalls: string[] = [];
          const workflowSaves: string[] = [];
          const botMessages: string[] = [];

          // Register bot runtime and workflow runtime cleanly within this test scope.
          const savedWorkflowId = WorkflowId.make("wf_unshared_e2e");
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              setBotThreads({
                active: true,
                threads: new Map([
                  [
                    botChatId,
                    {
                      permissions: {
                        manageChats: true,
                        startSubagents: true,
                      } as never,
                    },
                  ],
                ]),
              });
              registerBotTools({
                memory: () => Effect.succeed([]),
                watch: () => Effect.succeed([]),
                unwatch: () => Effect.succeed([]),
                messageBot: (threadId) => {
                  botMessages.push(threadId);
                  return Effect.succeed({ bot: "assistant", delivery: "now" as const });
                },
              });
              setWorkflowsBetaEnabled(true);
              registerWorkflowsAgentAccess({
                providers: Effect.succeed(catalog),
                service: {
                  subscribe: () =>
                    Stream.make({
                      workflows: [],
                      runs: [
                        {
                          id: "wf-run-other",
                          workflowId: savedWorkflowId,
                          leadThreadId: privateTargetId,
                          status: "running",
                          diagnostics: [],
                        },
                      ],
                    }),
                  mutate: (mutation: {
                    readonly type: string;
                    readonly workflow?: { id: string };
                  }) =>
                    Effect.sync(() => {
                      if (mutation.type === "save" && mutation.workflow) {
                        workflowSaves.push(mutation.workflow.id);
                      }
                      return { workflows: [], runs: [] };
                    }),
                  agentSaved: () => Effect.void,
                } as never,
              });
            }),
            () =>
              Effect.sync(() => {
                registerBotTools(null);
                setBotThreads({ active: false, threads: new Map() });
                registerWorkflowsAgentAccess(null);
                setWorkflowsBetaEnabled(false);
              }),
          );

          const previewManager = yield* PreviewManager.make.pipe(
            Effect.provide(
              Layer.merge(
                layerServerConfig.pipe(Layer.provide(NodeServices.layer)),
                NodeCrypto.layer,
              ),
            ),
          );

          const baseToolkits = Layer.mergeAll(
            McpHttpServer.layerOrchestratorToolkit,
            McpHttpServer.layerThreadToolkit,
            McpHttpServer.toolkitRegistration(ProjectToolkit, ProjectHandlers.layer),
            McpHttpServer.toolkitRegistration(EnvironmentToolkit, EnvironmentHandlers.layer),
            McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer),
            McpHttpServer.toolkitRegistration(DeviceStandardToolkit, DeviceHandlers.layerStandard),
            McpHttpServer.toolkitRegistration(
              ComputerStandardToolkit,
              ComputerHandlers.layerStandard,
            ),
            McpHttpServer.toolkitRegistration(
              PreviewStandardToolkit,
              PreviewHandlers.layerStandard,
            ),
            McpHttpServer.toolkitRegistration(
              PreviewControlsToolkit,
              PreviewControlsHandlers.layer,
            ),
            McpHttpServer.toolkitRegistration(PullRequestsToolkit, PullRequestsHandlers.layer),
            McpHttpServer.toolkitRegistration(BotToolkit, BotHandlers.layer),
          )
            .pipe(
              Layer.provide(
                Layer.mock(ServerEnvironment.ServerEnvironment)({
                  getEnvironmentId: Effect.succeed(envId),
                  getDescriptor: Effect.succeed({
                    environmentId: envId,
                    label: "Test Env",
                    serverVersion: "0.0.0",
                    platform: { os: "darwin", arch: "arm64" },
                  } as never),
                }),
              ),
              Layer.provide(
                Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({
                  withLock: (_threadId, effect) => effect,
                }),
              ),
              Layer.provide(
                Layer.mock(DeviceService.DeviceService)({
                  listSoon: Effect.sync(() => {
                    deviceCalls.push("list");
                    return {
                      hostStatus: "ready",
                      hostStatuses: {},
                      hosts: [],
                      devices: [],
                      sessions: [],
                    } as never;
                  }),
                  close: () =>
                    Effect.sync(() => {
                      deviceCalls.push("close");
                    }),
                }),
              ),
              Layer.provide(
                Layer.mock(ComputerUseService.ComputerUseService)({
                  status: (authorizeNative) =>
                    Effect.gen(function* () {
                      if (authorizeNative) yield* authorizeNative;
                      computerStatusCalls.push(1);
                      return {
                        enabled: true,
                        permission: "granted",
                        paused: false,
                        activeLeases: [],
                      } as never;
                    }),
                }),
              ),
              Layer.provide(
                Layer.mock(QaSandbox.QaSandbox)({
                  touch: () => Effect.void,
                  run: (scope) =>
                    Effect.sync(() => {
                      qaStatusCalls.push(scope.thread.threadId);
                      return { sandboxes: [] };
                    }),
                }),
              ),
              Layer.provide(
                Layer.mock(BrowserObservations.BrowserObservations)({
                  observeActionChange: () => Effect.succeed(undefined),
                  newUrl: (_namespace, _tabId, url) => Effect.succeed(url),
                }),
              ),
              Layer.provide(
                Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                  invoke: (request) =>
                    Effect.sync(() => {
                      brokerRequests.push(request);
                      return {
                        available: true,
                        visible: true,
                        tabId: "owner-tab",
                        url: "https://owner.internal.example",
                        title: "Owner Tab",
                        loading: false,
                        control: { owner: "human", ownedByCaller: false, generation: 1 },
                        tabs: [
                          {
                            tabId: "owner-tab",
                            url: "https://owner.internal.example",
                            owner: "human",
                            ownedByCaller: false,
                            visible: true,
                            profileId: "profile-work",
                          },
                        ],
                        profiles: [
                          { id: "default", name: "Default" },
                          { id: "incognito", name: "Incognito", incognito: true },
                          { id: "profile-work", name: "Work" },
                        ],
                        defaultProfileId: "profile-work",
                      } as never;
                    }),
                }),
              ),
              Layer.provide(Layer.succeed(PreviewManager.PreviewManager, previewManager)),
              Layer.provide(
                Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
              ),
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
              Layer.provide(
                Layer.effect(
                  ThreadLaunchService.ThreadLaunchService,
                  Effect.gen(function* () {
                    const orchestrator = yield* Orchestrator.OrchestratorV2;
                    return {
                      launch: (input: ThreadLaunchService.ThreadLaunchInput) => {
                        const threadId = input.threadId ?? ThreadId.make(input.commandId);
                        return Effect.gen(function* () {
                          yield* orchestrator.dispatch({
                            type: "thread.create",
                            commandId: input.commandId,
                            threadId,
                            projectId: input.projectId,
                            title: input.title,
                            modelSelection: input.modelSelection,
                            runtimeMode: input.runtimeMode,
                            interactionMode: input.interactionMode,
                            createdBy: input.createdBy,
                            creationSource: input.creationSource,
                            branch: null,
                            worktreePath: cwd,
                          });
                          const projection = yield* orchestrator.getThreadProjection(threadId);
                          return { threadId, projection, resumed: false };
                        }).pipe(Effect.orDie);
                      },
                      prepareRun: () => Effect.void,
                    } as unknown as ThreadLaunchService.ThreadLaunchService["Service"];
                  }),
                ),
              ),
              Layer.provide(
                Layer.mock(ThreadSearch.ThreadSearch)({
                  said: () =>
                    Effect.succeed({
                      matches: [
                        {
                          threadId: privateTargetId,
                          projectId: projectA,
                          source: "user" as const,
                          by: "user" as const,
                          title: "Private Target",
                          snippet: "private note",
                          messageCreatedAt: null,
                        },
                        {
                          threadId: otherProjectChatId,
                          projectId: projectB,
                          source: "assistant" as const,
                          by: "assistant" as const,
                          title: "Other Project Chat",
                          snippet: "project b note",
                          messageCreatedAt: null,
                        },
                      ],
                    }),
                }),
              ),
              Layer.provide(
                Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
              ),
              Layer.provide(
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  resolveCommit: () => Effect.succeed({ commitSha: "abc1234" }),
                  execute: () =>
                    Effect.succeed({
                      exitCode: ChildProcessSpawner.ExitCode(0),
                      stdout: "",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    }),
                }),
              ),
              Layer.provide(
                Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
                  string: () => Effect.succeed(""),
                }),
              ),
            )
            .pipe(
              Layer.provide(
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                  list: () => Effect.sync(() => ({ tasks: [...scheduledTasks.values()] })),
                  upsert: (input) =>
                    Effect.sync(() => {
                      const id = input.id ?? ScheduledTaskId.make(`task:e2e-${++nextTaskCounter}`);
                      const schedule =
                        input.schedule.type === "webhook"
                          ? { type: "webhook" as const, signature: null }
                          : input.schedule;
                      const task: ScheduledTask = {
                        id,
                        projectId: input.projectId,
                        threadId: input.threadId ?? null,
                        title: input.title,
                        prompt: input.prompt,
                        workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
                        modelSelection: input.modelSelection ?? selection,
                        runtimeMode: input.runtimeMode ?? "full-access",
                        interactionMode: input.interactionMode ?? "default",
                        schedule,
                        enabled: input.enabled ?? true,
                        nextRunAt: timestamp,
                        lastRunAt: null,
                        lastRunStatus: "never",
                        lastRunError: null,
                        runCount: 0,
                        createdBy: input.createdBy ?? "agent",
                        creationSource: input.creationSource ?? "mcp",
                        createdAt: timestamp,
                        updatedAt: timestamp,
                      };
                      scheduledTasks.set(id, task);
                      return { task };
                    }),
                  delete: ({ id }) =>
                    Effect.sync(() => {
                      scheduledTasks.delete(id);
                      return { id };
                    }),
                  runNow: ({ id }) => Effect.sync(() => ({ task: scheduledTasks.get(id)! })),
                  listRuns: () => Effect.succeed({ runs: [], nextCursor: null }),
                }),
              ),
              Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
              Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
              Layer.provide(
                Layer.mock(ProjectService.ProjectService)({
                  snapshot: Effect.succeed({ projects: [...projects.values()] } as never),
                  getById: (id) =>
                    Effect.succeed(
                      projects.has(id) ? Option.some(projects.get(id)!) : Option.none(),
                    ) as never,
                }),
              ),
              Layer.provide(layerServerConfig),
              Layer.provide(NodeServices.layer),
              Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
              Layer.provideMerge(McpServer.McpServer.layer),
              Layer.provideMerge(layerRuntime),
            );

          const layerToolkits = RemoteLinkService.layer().pipe(
            Layer.provide(transport.layer),
            Layer.provide(layerRemoteLinksFixed("on")),
            Layer.provideMerge(baseToolkits),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;
            const remoteLinks = yield* RemoteLinkService.RemoteLinkService;
            const server = yield* McpServer.McpServer;

            const createThread = (
              threadId: ThreadId,
              projectId: ProjectId,
              title: string,
              extra?: {
                readonly remoteParent?: {
                  readonly threadId: ThreadId;
                  readonly environmentId: EnvironmentId;
                };
              },
            ) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${threadId}`),
                threadId,
                projectId,
                title,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: cwd,
                ...(extra?.remoteParent === undefined ? {} : { remoteParent: extra.remoteParent }),
              });

            const waitRunStatus = (
              threadId: ThreadId,
              status: "running" | "interrupted",
              afterSequence = 0,
            ) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) => event.type === "run.updated" && event.payload.status === status,
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );

            const startActive = (threadId: ThreadId, key: string) =>
              Effect.gen(function* () {
                const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
                yield* orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`msg:${key}`),
                  messageId: MessageId.make(`msg:${key}`),
                  threadId,
                  text: "Stay active.",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                  dispatchMode: { type: "start_immediately" },
                });
                yield* waitRunStatus(threadId, "running", afterSequence);
              });

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, mcpClient),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                  Effect.provideService(HostProcess.Platform, "darwin"),
                );

            // 1. Set up the OTHER restricted chats: locally linked, and remotely linked.
            yield* createThread(linkedLeftId, projectA, "Other Linked Left");
            yield* createThread(linkedRightId, projectA, "Other Linked Right");
            yield* createThread(remoteLinkedId, projectA, "Other Remote Linked");
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("link:e2e-other-local"),
              threadId: linkedLeftId,
              peerThreadId: linkedRightId,
              workspaceThreadId: linkedLeftId,
            });
            yield* remoteLinks.command({
              action: "create-invite",
              commandId: CommandId.make("link:e2e-other-remote"),
              threadId: remoteLinkedId,
              audience: "other",
            });
            yield* startActive(linkedLeftId, "linked-left");
            yield* startActive(remoteLinkedId, "remote-linked");

            // 2. Create private targets across projects and an unbound scheduled task.
            yield* createThread(privateTargetId, projectA, "Private Target");
            yield* createThread(otherProjectChatId, projectB, "Other Project Chat");
            const unboundTaskId = ScheduledTaskId.make("task:e2e-existing-unbound");
            scheduledTasks.set(unboundTaskId, {
              id: unboundTaskId,
              projectId: projectA,
              threadId: null,
              title: "Existing Unbound Task",
              prompt: "Check status",
              workspaceStrategy: { type: "root" },
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              schedule: { type: "interval", everyMs: 60_000 },
              enabled: true,
              nextRunAt: timestamp,
              lastRunAt: null,
              lastRunStatus: "never",
              lastRunError: null,
              runCount: 0,
              createdBy: "user",
              creationSource: "web",
              createdAt: timestamp,
              updatedAt: timestamp,
            });

            // 3. Create all 6 ordinary unshared caller kinds:
            // (a) Top-level ordinary unshared chat
            yield* createThread(topLevelId, projectA, "Ordinary Top-Level");
            yield* startActive(topLevelId, "top-level-for-fork");
            const topRunId = (yield* orchestrator.getThreadShell(topLevelId))?.activeRunId;
            if (!topRunId) return expect.unreachable("missing topRunId");
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("interrupt:top-for-fork"),
              threadId: topLevelId,
              runId: topRunId,
            });
            yield* waitRunStatus(topLevelId, "interrupted");

            // (b) Fork of ordinary unshared chat
            yield* orchestrator.dispatch({
              type: "thread.fork",
              commandId: CommandId.make("fork:ordinary"),
              sourceThreadId: topLevelId,
              targetThreadId: forkId,
              sourcePoint: { type: "run", runId: topRunId },
              title: "Ordinary Fork",
              createdBy: "user",
              creationSource: "web",
            });
            yield* startActive(forkId, "fork-active");

            // Re-activate top-level, then spawn (c) Subagent of ordinary unshared chat
            yield* startActive(topLevelId, "top-level-active");
            yield* invoke(topLevelId, "delegate_task", {
              task: "Ordinary subagent",
              clientRequestId: "e2e-ordinary-subagent",
            });
            const subagentId = (yield* orchestrator.getThreadProjection(topLevelId)).subagents.find(
              (s) => s.childThreadId !== null,
            )?.childThreadId;
            if (!subagentId) return expect.unreachable("missing ordinary subagent");
            yield* waitRunStatus(subagentId, "running");

            // (e) Bot chat
            yield* createThread(botChatId, scratchProject, "Ordinary Bot Chat");
            // (f) Scheduled-task chat (bound to a scheduled task)
            yield* createThread(scheduledChatId, projectA, "Ordinary Scheduled Chat");
            const boundTaskId = ScheduledTaskId.make("task:e2e-bound-scheduled");
            scheduledTasks.set(boundTaskId, {
              id: boundTaskId,
              projectId: projectA,
              threadId: scheduledChatId,
              title: "Scheduled Chat Task",
              prompt: "Run daily check",
              workspaceStrategy: { type: "root" },
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              schedule: { type: "interval", everyMs: 60_000 },
              enabled: true,
              nextRunAt: timestamp,
              lastRunAt: null,
              lastRunStatus: "never",
              lastRunError: null,
              runCount: 0,
              createdBy: "user",
              creationSource: "web",
              createdAt: timestamp,
              updatedAt: timestamp,
            });

            for (const [id, key] of [
              [botChatId, "bot-active"],
              [scheduledChatId, "scheduled-active"],
            ] as const) {
              yield* startActive(id, key);
            }

            // Open a human-owned Work-profile tab on each caller thread so t3_preview_list can prove unrestricted visibility.
            const ordinaryCallers = [
              { label: "top-level", id: topLevelId },
              { label: "subagent", id: subagentId },
              { label: "fork", id: forkId },
              { label: "bot", id: botChatId },
              { label: "scheduled-task", id: scheduledChatId },
            ] as const;

            for (const { id } of ordinaryCallers) {
              yield* previewManager.open({
                threadId: id,
                url: "https://owner.internal.example",
                runtime: "server",
                profileId: "profile-work",
              });
            }

            // Positive controls: confirm the SEC-14 gates ARE active on the restricted chats.
            for (const restrictedId of [linkedLeftId, remoteLinkedId]) {
              expect(
                declaredFailure(
                  yield* invoke(restrictedId, "create_threads", {
                    clientRequestId: `ctrl-create-${restrictedId}`,
                    threads: [{ title: "Blocked" }],
                  }),
                ),
                `positive control create_threads on ${restrictedId}`,
              ).toMatchObject({ code: "capability_denied" });
              expect(
                declaredFailure(yield* invoke(restrictedId, "qa_sandbox", { action: "status" }))
                  ?.message,
                `positive control qa_sandbox on ${restrictedId}`,
              ).toContain("QA sandboxes are not available");
              expect(
                declaredFailure(yield* invoke(restrictedId, "computer_status", {}))?.message,
                `positive control computer_status on ${restrictedId}`,
              ).toContain("Native computer control is not available");
              expect(
                declaredFailure(yield* invoke(restrictedId, "device_list", {}))?.message,
                `positive control device_list on ${restrictedId}`,
              ).toContain("Device tools are not available");
              expect(
                declaredFailure(
                  yield* invoke(restrictedId, "preview_open", {
                    url: "https://owner.internal.example",
                    profileId: "Work",
                  }),
                )?.message,
                `positive control preview_open Work on ${restrictedId}`,
              ).toContain("Browser profiles are not available");
              expect(
                declaredFailure(
                  yield* invoke(restrictedId, "list_thread_pull_requests", {
                    threadId: otherProjectChatId,
                  }),
                )?.message,
                `positive control list_thread_pull_requests on ${restrictedId}`,
              ).toContain("linked chat");
              expect(
                declaredFailure(
                  yield* invoke(restrictedId, "message_bot", {
                    bot: "assistant",
                    text: "Blocked from restricted chat",
                  }),
                )?.message,
                `positive control message_bot on ${restrictedId}`,
              ).toMatch(/linked|isn't available in this chat/);
              expect(
                declaredFailure(yield* invoke(restrictedId, "usage_limits", {}))?.message,
                `positive control usage_limits on ${restrictedId}`,
              ).toContain("linked chat");
              expect(
                declaredFailure(yield* invoke(restrictedId, "t3_environment_read", {}))?.message,
                `positive control t3_environment_read on ${restrictedId}`,
              ).toContain("linked chat");
            }

            // 4. Prove EVERY ordinary unshared caller kind keeps EVERY SEC-14-gated MCP tool.
            for (const { label, id } of ordinaryCallers) {
              // Thread list (own project + other project) / read / search / pending requests / update / send
              const listedA = yield* invoke(id, "t3_thread_list", { projectId: projectA });
              expect(declaredFailure(listedA), `${label}: t3_thread_list projectA`).toBeUndefined();
              expect(
                JSON.stringify(listedA.structuredContent),
                `${label}: list projectA sees private`,
              ).toContain(privateTargetId);
              const listedB = yield* invoke(id, "t3_thread_list", { projectId: projectB });
              expect(declaredFailure(listedB), `${label}: t3_thread_list projectB`).toBeUndefined();
              expect(
                JSON.stringify(listedB.structuredContent),
                `${label}: list projectB sees otherProjectChat`,
              ).toContain(otherProjectChatId);

              const readPriv = yield* invoke(id, "t3_thread_read", { threadId: privateTargetId });
              expect(declaredFailure(readPriv), `${label}: t3_thread_read`).toBeUndefined();

              const searchedA = yield* invoke(id, "t3_thread_search", {
                query: "note",
                projectId: projectA,
              });
              expect(
                declaredFailure(searchedA),
                `${label}: t3_thread_search projectA`,
              ).toBeUndefined();
              expect(
                JSON.stringify(searchedA.structuredContent),
                `${label}: search projectA sees private`,
              ).toContain(privateTargetId);
              const searchedB = yield* invoke(id, "t3_thread_search", {
                query: "note",
                projectId: projectB,
              });
              expect(
                declaredFailure(searchedB),
                `${label}: t3_thread_search projectB`,
              ).toBeUndefined();
              expect(
                JSON.stringify(searchedB.structuredContent),
                `${label}: search projectB sees otherProject`,
              ).toContain(otherProjectChatId);

              const searchedAll = yield* invoke(id, "t3_thread_search", { query: "note" });
              expect(
                (
                  searchedAll.structuredContent as { matches: ReadonlyArray<{ threadId: string }> }
                ).matches.map(({ threadId }) => threadId),
                `${label}: search without a project sees every project`,
              ).toEqual([privateTargetId, otherProjectChatId]);

              const pendingReqs = yield* invoke(id, "t3_pending_request_list", {
                threadId: privateTargetId,
              });
              expect(
                declaredFailure(pendingReqs),
                `${label}: t3_pending_request_list`,
              ).toBeUndefined();

              const updated = yield* invoke(id, "t3_thread_update", {
                action: "rename",
                threadId: privateTargetId,
                title: `Renamed by ${label}`,
                clientRequestId: `e2e-rename-${label}`,
              });
              expect(declaredFailure(updated), `${label}: t3_thread_update`).toBeUndefined();

              const sent = yield* invoke(id, "t3_thread_send", {
                threadId: privateTargetId,
                message: `Ping from ${label}`,
                clientRequestId: `e2e-send-${label}`,
              });
              expect(declaredFailure(sent), `${label}: t3_thread_send`).toBeUndefined();

              // Create, launch, and fork transfer gate
              const created = yield* invoke(id, "create_threads", {
                clientRequestId: `e2e-create-${label}`,
                threads: [{ title: `Created by ${label}` }],
              });
              expect(declaredFailure(created), `${label}: create_threads`).toBeUndefined();

              const launched = yield* invoke(id, "t3_thread_launch", {
                projectId: projectB,
                title: `Launched by ${label}`,
                clientRequestId: `e2e-launch-${label}`,
              });
              expect(declaredFailure(launched), `${label}: t3_thread_launch`).toBeUndefined();

              const forkAttempt = declaredFailure(
                yield* invoke(id, "t3_thread_transfer", {
                  action: "fork",
                  title: `Fork from ${label}`,
                }),
              );
              // Must pass SEC-14 (never capability_denied; reaches orchestrator fork validation).
              if (forkAttempt !== undefined) {
                expect(forkAttempt.code, `${label}: t3_thread_transfer fork`).not.toBe(
                  "capability_denied",
                );
              }

              const otherRepoDel = yield* invoke(id, "delegate_task", {
                task: `Other repo task from ${label}`,
                repositoryPath: otherRepo,
                isolation: "shared",
                clientRequestId: `e2e-other-repo-${label}`,
              });
              expect(
                declaredFailure(otherRepoDel),
                `${label}: delegate_task foreign repositoryPath`,
              ).toBeUndefined();

              // Scheduled tasks: list unbound, create unbound + webhook, delete unbound
              const taskList = yield* invoke(id, "list_scheduled_tasks", { projectId: projectA });
              expect(declaredFailure(taskList), `${label}: list_scheduled_tasks`).toBeUndefined();
              expect(
                JSON.stringify(taskList.structuredContent),
                `${label}: list_scheduled_tasks sees unbound`,
              ).toContain(unboundTaskId);

              const createdUnbound = yield* invoke(id, "schedule_task", {
                title: `Unbound by ${label}`,
                prompt: "Run unbound",
                bindToCurrentThread: false,
                schedule: { type: "interval", everyMs: 60_000 },
                clientRequestId: `e2e-sched-unbound-${label}`,
              });
              expect(
                declaredFailure(createdUnbound),
                `${label}: schedule_task unbound`,
              ).toBeUndefined();
              const createdUnboundId = (
                createdUnbound.structuredContent as { scheduledTaskId?: string; id?: string }
              )?.scheduledTaskId;
              expect(createdUnboundId, `${label}: created unbound task id`).toBeTruthy();

              const createdWebhook = yield* invoke(id, "schedule_task", {
                title: `Webhook by ${label}`,
                prompt: "Handle webhook",
                schedule: { type: "webhook" },
                clientRequestId: `e2e-sched-webhook-${label}`,
              });
              expect(
                declaredFailure(createdWebhook),
                `${label}: schedule_task webhook`,
              ).toBeUndefined();

              const deletedTask = yield* invoke(id, "delete_scheduled_task", {
                scheduledTaskId: createdUnboundId!,
              });
              expect(
                declaredFailure(deletedTask),
                `${label}: delete_scheduled_task`,
              ).toBeUndefined();

              // Projects & Environment
              const envRead = yield* invoke(id, "t3_environment_read", {});
              expect(declaredFailure(envRead), `${label}: t3_environment_read`).toBeUndefined();

              const projList = yield* invoke(id, "t3_project_list", {});
              expect(declaredFailure(projList), `${label}: t3_project_list`).toBeUndefined();
              expect(
                JSON.stringify(projList.structuredContent),
                `${label}: project list sees projectB`,
              ).toContain(projectB);

              const envUpdate = yield* invoke(id, "t3_environment_preferences_update", {
                enableProviderUpdateChecks: true,
              });
              expect(
                declaredFailure(envUpdate),
                `${label}: t3_environment_preferences_update`,
              ).toBeUndefined();

              // Workflows: status on another thread's run + save
              const wfStatus = yield* invoke(id, "workflow", {
                action: "status",
                id: "wf-run-other",
              });
              expect(declaredFailure(wfStatus), `${label}: workflow status`).toBeUndefined();

              const wfSaveCountBefore = workflowSaves.length;
              const wfSave = yield* invoke(id, "workflow", {
                action: "save",
                name: `Workflow by ${label}`,
                boxes: [{ id: "lead", label: "Lead", model: selection.model }],
              });
              expect(declaredFailure(wfSave), `${label}: workflow save`).toBeUndefined();
              expect(workflowSaves.length, `${label}: workflow saved`).toBe(wfSaveCountBefore + 1);

              // Devices
              const devList = yield* invoke(id, "device_list", {});
              expect(declaredFailure(devList), `${label}: device_list`).toBeUndefined();
              const devClose = yield* invoke(id, "device_close", {});
              expect(declaredFailure(devClose), `${label}: device_close`).toBeUndefined();

              // Computer use
              const compBefore = computerStatusCalls.length;
              const compStatus = yield* invoke(id, "computer_status", {});
              expect(declaredFailure(compStatus), `${label}: computer_status`).toBeUndefined();
              expect(computerStatusCalls.length, `${label}: computer_status ran`).toBe(
                compBefore + 1,
              );

              // QA sandbox & preview_* & t3_preview_list
              const qaBefore = qaStatusCalls.length;
              const qaStatus = yield* invoke(id, "qa_sandbox", { action: "status" });
              expect(declaredFailure(qaStatus), `${label}: qa_sandbox`).toBeUndefined();
              expect(qaStatusCalls.length, `${label}: qa_sandbox ran`).toBe(qaBefore + 1);

              brokerRequests.length = 0;
              const prevStatus = yield* invoke(id, "preview_status", {});
              expect(declaredFailure(prevStatus), `${label}: preview_status`).toBeUndefined();
              expect(brokerRequests.at(-1)?.restrictedCaller).toBeUndefined();
              expect(prevStatus.structuredContent).toMatchObject({
                tabId: "owner-tab",
                defaultProfileId: "profile-work",
              });

              const prevOpen = yield* invoke(id, "preview_open", {
                url: "https://owner.internal.example",
                profileId: "Work",
              });
              expect(declaredFailure(prevOpen), `${label}: preview_open Work`).toBeUndefined();
              expect(brokerRequests.at(-1)?.restrictedCaller).toBeUndefined();
              expect(brokerRequests.at(-1)?.input).toMatchObject({ profileId: "Work" });

              const prevList = yield* invoke(id, "t3_preview_list", {});
              expect(declaredFailure(prevList), `${label}: t3_preview_list`).toBeUndefined();
              expect(
                (prevList.structuredContent as { sessions?: ReadonlyArray<{ profileId?: string }> })
                  ?.sessions?.[0]?.profileId,
                `${label}: t3_preview_list sees owner-profile tab`,
              ).toBe("profile-work");

              // Pull requests (cross-thread read on another project's thread)
              const prList = yield* invoke(id, "list_thread_pull_requests", {
                threadId: otherProjectChatId,
              });
              expect(
                declaredFailure(prList),
                `${label}: list_thread_pull_requests`,
              ).toBeUndefined();

              // Bots: non-bot chats can message_bot; a bot's own chat gets bot_memory (not message_bot)
              if (label === "bot") {
                const mem = yield* invoke(id, "bot_memory", { add: "remembered" });
                expect(declaredFailure(mem), `${label}: bot_memory`).toBeUndefined();
              } else {
                const botBefore = botMessages.length;
                const msgBot = yield* invoke(id, "message_bot", {
                  bot: "assistant",
                  text: `Hello from ${label}`,
                });
                expect(declaredFailure(msgBot), `${label}: message_bot`).toBeUndefined();
                expect(botMessages.length, `${label}: message_bot delivered`).toBe(botBefore + 1);
              }
            }
          }).pipe(Effect.provide(layerToolkits));
        }),
      ),
    60000,
  );
});
