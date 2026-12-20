import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  OrchestratorMcpDelegateTaskResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  ThreadModelUpdateResult,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { shortLinkId } from "@t3tools/provider-core/server/linkedPeerText";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import { isChatLinkedForBot } from "../bots/botsRuntime.ts";
import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { layerFixed as layerRemoteLinksFixed } from "../link/RemoteLinksSwitch.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RemoteLinkService from "../orchestration-v2/RemoteLinkService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { taskReference } from "../orchestration-v2/taskReference.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { makeMemoryRemoteLinkTransport } from "../orchestration-v2/testkit/RemoteLinkTransport.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { mapCodexModelCapabilities } from "../provider/CodexProvider.ts";
import { resolveTurnModelSelection } from "../provider/harnessDefaults.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";

const projectA = ProjectId.make("project:sec14-a");
const projectB = ProjectId.make("project:sec14-b");
const scratchProject = ProjectId.make("project:sec14-scratch");
const instanceId = ProviderInstanceId.make("codex");
const selection = { instanceId, model: "gpt-5.4" };

const sharedRootId = ThreadId.make("thread:sec14-shared-root");
const privateSameProjectId = ThreadId.make("thread:sec14-private-a");
const ownUnsharedId = ThreadId.make("thread:sec14-own-unshared");
const otherProjectChatId = ThreadId.make("thread:sec14-other-project");
const botChatId = ThreadId.make("thread:bot:bot-a1b2c3d4e5f6");
const linkedLeftId = ThreadId.make("thread:sec14-linked-left");
const linkedRightId = ThreadId.make("thread:sec14-linked-right");
const remoteLinkedId = ThreadId.make("thread:sec14-remote-linked");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "sec14-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sec14-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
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

const decodeDelegateResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeModelResult = Schema.decodeUnknownEffect(ThreadModelUpdateResult);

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

const makeHarness = Effect.fnUntraced(function* (providers = catalog) {
  const cwd = yield* checkpointWorkspace("sec14-isolation");

  const adapter = makeLiveAdapter();
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "sec14-isolation", runtimePolicyOverride: { cwd } },
    layerRegistry,
    { runEffectWorker: true },
  );
  const layerSettings = ServerSettings.layerTest({ defaultModelSelection: selection });
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(layerSettings),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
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
        workspaceRoot: cwd,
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
  const scheduledRunNows: ScheduledTaskId[] = [];
  let nextTaskCounter = 0;

  const baseToolkits = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.toolkitRegistration(ProjectToolkit, ProjectHandlers.layer),
  ).pipe(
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
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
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
      Layer.mock(ThreadSearch.ThreadSearch)({
        search: () =>
          Effect.succeed({
            matches: [
              {
                threadId: sharedRootId,
                projectId: projectA,
                source: "user" as const,
                title: "Shared root",
                snippet: "secret",
                messageCreatedAt: timestamp,
              },
              {
                threadId: privateSameProjectId,
                projectId: projectA,
                source: "user" as const,
                title: "Private A",
                snippet: "secret",
                messageCreatedAt: timestamp,
              },
              {
                threadId: botChatId,
                projectId: scratchProject,
                source: "user" as const,
                title: "Bot home",
                snippet: "secret",
                messageCreatedAt: timestamp,
              },
            ],
          }),
      }),
    ),
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(layerOrchestration),
    Layer.provide(layerRegistry),
    Layer.provide(ProviderRegistryMock.layer(providers)),
    Layer.provide(layerSettings),
    Layer.provide(
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.sync(() => ({ tasks: [...scheduledTasks.values()] })),
        upsert: (input) =>
          Effect.sync(() => {
            const id = input.id ?? ScheduledTaskId.make(`sched:created-${++nextTaskCounter}`);
            const schedule =
              input.schedule.type === "webhook"
                ? { type: "webhook" as const, signature: null }
                : input.schedule;
            const task: ScheduledTask = {
              id,
              title: input.title,
              prompt: input.prompt,
              enabled: input.enabled ?? true,
              schedule,
              projectId: input.projectId,
              threadId: input.threadId ?? null,
              workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
              modelSelection: input.modelSelection ?? selection,
              runtimeMode: input.runtimeMode ?? "full-access",
              interactionMode: input.interactionMode ?? "default",
              createdBy: input.createdBy ?? "agent",
              creationSource: input.creationSource ?? "mcp",
              createdAt: timestamp,
              updatedAt: timestamp,
              nextRunAt: timestamp,
              lastRunAt: null,
              lastRunStatus: "never",
              lastRunError: null,
              runCount: 0,
            };
            scheduledTasks.set(id, task);
            return { task };
          }),
        delete: ({ id }) =>
          Effect.sync(() => {
            scheduledTasks.delete(id);
            return { id };
          }),
        runNow: ({ id }) =>
          Effect.sync(() => {
            scheduledRunNows.push(id);
            return { task: scheduledTasks.get(id)! };
          }),
        listRuns: () => Effect.succeed({ runs: [], nextCursor: null }),
        previewWebhook: () =>
          Effect.succeed({
            prompt: "preview",
            missing: [],
            characterCount: 7,
            tooLong: false,
            truncated: false,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({ projects: [...projects.values()] } as never),
        getById: (id) =>
          Effect.succeed(
            projects.has(id) ? { _tag: "Some", value: projects.get(id)! } : { _tag: "None" },
          ) as never,
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(cwd, { prefix: "t3-sec14-" })),
    Layer.provideMerge(NodeServices.layer),
  );

  const layerToolkits = Layer.mergeAll(
    RemoteLinkService.layer().pipe(
      Layer.provide(transport.layer),
      Layer.provide(layerRemoteLinksFixed("on")),
      Layer.provideMerge(baseToolkits),
    ),
  );

  return {
    cwd,
    transport,
    scheduledTasks,
    scheduledRunNows,
    layerToolkits,
  };
});

function scopeFor(threadId: ThreadId): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("environment:sec14"),
    requestNamespace: `session:${threadId}`,
    thread: { threadId, providerSessionId: `ps:${threadId}`, providerInstanceId: instanceId },
    client: undefined,
    capabilities: new Set(["orchestration", "worktree", "pull-requests", "preview"]),
    issuedAt: 0,
  };
}

describe("SEC-14: linked chats stay inside their own thread tree", () => {
  it.live(
    "set_model only lets the actual lead edit without an explicit request and preserves the running selection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const options = [
            { id: "reasoningEffort", value: "persistent" },
            { id: "serviceTier", value: "fast" },
          ];
          const capabilities = mapCodexModelCapabilities({
            additionalSpeedTiers: ["fast"],
            defaultReasoningEffort: "medium",
            defaultServiceTier: null,
            description: "Test model",
            displayName: "Codex",
            hidden: false,
            id: selection.model,
            isDefault: true,
            model: selection.model,
            serviceTiers: [],
            supportedReasoningEfforts: [
              { description: "Medium", reasoningEffort: "medium" },
              { description: "Persistent", reasoningEffort: "persistent" },
              { description: "Extra High", reasoningEffort: "xhigh" },
            ],
          });
          const providers = [
            {
              ...catalog[0]!,
              models: [
                { ...catalog[0]!.models[0]!, capabilities },
                { slug: "astra", name: "Astra", isCustom: false, capabilities },
                {
                  slug: "gone",
                  name: "Gone",
                  isCustom: false,
                  capabilities,
                  unavailableReason: "Removed",
                },
                { slug: "fixed", name: "Fixed", isCustom: false, capabilities: null },
              ],
            },
          ];
          const harness = yield* makeHarness(providers);
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            for (const threadId of [ownUnsharedId, privateSameProjectId]) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make("create:" + threadId),
                threadId,
                title: "Mac Lead",
                projectId: projectA,
                modelSelection: { ...selection, options },
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });
            }
            const running = (threadId: ThreadId) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("active"),
              messageId: MessageId.make("active"),
              threadId: ownUnsharedId,
              text: "Test.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* running(ownUnsharedId);
            const call = (
              caller: ThreadId | McpInvocationContext.McpInvocationScope,
              name: string,
              args: Record<string, unknown>,
            ) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    typeof caller === "string" ? scopeFor(caller) : caller,
                  ),
                );
            const delegate = (key: string) =>
              Effect.gen(function* () {
                const response = yield* call(ownUnsharedId, "delegate_task", {
                  task: "Mac Lead",
                  clientRequestId: key,
                  target: { model: selection.model, providerInstanceId: instanceId, options },
                });
                return yield* decodeDelegateResult(response.structuredContent);
              });
            const child = yield* delegate("model-child");
            const sibling = yield* delegate("model-sibling");
            const tasks = (yield* orchestrator.getThreadProjection(ownUnsharedId)).subagents;
            const childId = tasks.find(
              (task) => taskReference(task.id) === child.taskId,
            )!.childThreadId!;
            const siblingId = tasks.find(
              (task) => taskReference(task.id) === sibling.taskId,
            )!.childThreadId!;
            yield* running(childId);
            const level = { options: { reasoningEffort: "xhigh" } };
            const update = (
              caller: ThreadId,
              threadId: string,
              target: object,
              clientRequestId?: string,
            ) =>
              call(caller, "t3_thread_update", {
                action: "set_model",
                threadId,
                target,
                clientRequestId,
              });
            const before = yield* orchestrator.getThreadProjection(childId);
            const edited = yield* decodeModelResult(
              (yield* update(ownUnsharedId, child.taskId, level, "change")).structuredContent,
            );
            expect(edited).toMatchObject({
              action: "set_model",
              threadId: childId,
              changed: true,
              applies: "next_turn",
              notice: "Level changed to Extra High by its lead",
              modelSelection: {
                ...selection,
                options: [options[1], { id: "reasoningEffort", value: "xhigh" }],
              },
            });
            // The stored explicit level overrides the harness default on this chat only.
            const defaults = {
              harnesses: { [instanceId]: { options: { reasoningEffort: "persistent" } } },
            };
            expect(resolveTurnModelSelection(edited.modelSelection, providers, defaults)).toEqual(
              edited.modelSelection,
            );
            expect(resolveTurnModelSelection(selection, providers, defaults).options).toEqual([
              options[0],
            ]);
            const again = yield* decodeModelResult(
              (yield* update(ownUnsharedId, childId, level, "change")).structuredContent,
            );
            expect(again).toMatchObject({ changed: false, sequence: edited.sequence });
            expect(
              (yield* decodeModelResult(
                (yield* update(ownUnsharedId, childId, level, "no-change")).structuredContent,
              )).changed,
            ).toBe(false);
            const after = yield* orchestrator.getThreadProjection(childId);
            expect(after.runs.map((run) => run.modelSelection)).toEqual(
              before.runs.map((run) => run.modelSelection),
            );
            expect(after.messages).toEqual(before.messages);
            expect(after.turnItems.filter((item) => item.type === "system_notice")).toHaveLength(1);
            for (const [caller, target] of [
              [childId, siblingId],
              [childId, ownUnsharedId],
              [ownUnsharedId, privateSameProjectId],
              [ownUnsharedId, ownUnsharedId],
            ] as const) {
              expect(declaredFailure(yield* update(caller, target, level))).toMatchObject({
                code: "capability_denied",
              });
            }
            for (const access of ["read-only", "approval-required"] as const) {
              const result = yield* call(
                {
                  ...scopeFor(ownUnsharedId),
                  thread: undefined,
                  client: { sessionId: "limited-session", label: "Limited agent", access },
                },
                "t3_thread_update",
                {
                  action: "set_model",
                  threadId: privateSameProjectId,
                  target: { ...level, userNamedModel: true },
                },
              );
              expect(declaredFailure(result)).toBeDefined();
            }
            for (const target of [
              { model: "unknown" },
              { model: "gone" },
              { model: "fixed", ...level },
              { providerInstanceId: "other", model: "astra" },
              { driverKind: "claudeAgent", ...level },
              { options: { reasoningEffort: "invented" } },
              { options: { serviceTier: true } },
              { options: { wrong: "xhigh" } },
              { options: [options[0], options[0]] },
            ]) {
              expect(
                declaredFailure(
                  yield* update(ownUnsharedId, privateSameProjectId, {
                    ...target,
                    userNamedModel: true,
                  }),
                ),
              ).toBeDefined();
            }
            for (const extra of [
              { modelPick: { model: "astra", pickedAt: 123 } },
              {
                target: {
                  ...level,
                  userNamedModel: true,
                  modelPick: { model: "astra", pickedAt: 123 },
                },
              },
              { switchNow: true },
            ]) {
              const refused = yield* call(ownUnsharedId, "t3_thread_update", {
                action: "set_model",
                threadId: privateSameProjectId,
                target: { ...level, userNamedModel: true },
                ...extra,
              }).pipe(Effect.flip);
              expect(refused.message).toContain("Expected no excess property");
            }
            const requested = yield* decodeModelResult(
              (yield* update(ownUnsharedId, privateSameProjectId, {
                model: "astra",
                ...level,
                userNamedModel: true,
              })).structuredContent,
            );
            expect(requested).toMatchObject({
              changed: true,
              modelSelection: { instanceId, model: "astra" },
              notice:
                "Model changed to Astra · Level changed to Extra High by “Mac Lead” at your request",
            });
            const quiet = yield* orchestrator.getThreadProjection(privateSameProjectId);
            expect(quiet.runs).toHaveLength(0);
            expect(quiet.messages).toHaveLength(0);
            expect(quiet.turnItems).toHaveLength(1);
            expect(quiet.turnItems[0]).toMatchObject({
              type: "system_notice",
              message: requested.notice,
            });
            const modelOnly = yield* decodeModelResult(
              (yield* update(ownUnsharedId, privateSameProjectId, {
                model: "fixed",
                userNamedModel: true,
              })).structuredContent,
            );
            expect(modelOnly.modelSelection).toEqual({ instanceId, model: "fixed" });
            expect(modelOnly.notice).toBe("Model changed to Fixed by “Mac Lead” at your request");
            const idle = yield* orchestrator.getThreadProjection(privateSameProjectId);
            expect(idle.turnItems).toHaveLength(2);
            expect(idle.runs).toHaveLength(0);
            expect(idle.thread.updatedAt).toEqual(quiet.thread.updatedAt);
            yield* orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("later-pick"),
              threadId: childId,
              modelSelection: selection,
            });
            const retry = yield* decodeModelResult(
              (yield* update(ownUnsharedId, childId, level, "change")).structuredContent,
            );
            expect(retry).toMatchObject({ changed: false, modelSelection: selection });
            expect(
              (yield* orchestrator.getThreadProjection(childId)).thread.modelSelection,
            ).toEqual(selection);
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );

  it.live(
    "isolates locally and remotely linked chats from other chats and bots while keeping link peers working",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;

            const createThread = (threadId: ThreadId, projectId: ProjectId, title: string) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${threadId}`),
                threadId,
                title,
                projectId,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });

            yield* createThread(linkedLeftId, projectA, "Linked Left");
            yield* createThread(linkedRightId, projectA, "Linked Right");
            yield* createThread(remoteLinkedId, projectA, "Remote Linked");
            yield* createThread(privateSameProjectId, projectA, "Private Same Project");
            yield* createThread(otherProjectChatId, projectB, "Other Project Chat");
            yield* createThread(botChatId, scratchProject, "Private Bot");

            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-local-link"),
              threadId: linkedLeftId,
              peerThreadId: linkedRightId,
              workspaceThreadId: linkedLeftId,
            });
            const pasted = yield* remote.command({
              action: "paste-invite",
              commandId: CommandId.make("sec14-remote-link"),
              threadId: remoteLinkedId,
              inviteUrl: "https://host.example.test/link#v=1&s=sec14",
              audience: "own",
            });
            const remoteId = pasted.linkId!;
            yield* remote.approved(remoteId);

            const startActive = (threadId: ThreadId, key: string) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`active:${key}`),
                messageId: MessageId.make(`active:${key}`),
                threadId,
                text: "Stay active.",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
            const waitRunning = (threadId: ThreadId) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );

            yield* startActive(linkedLeftId, "linked-left");
            yield* waitRunning(linkedLeftId);
            yield* startActive(remoteLinkedId, "remote-linked");
            yield* waitRunning(remoteLinkedId);

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                );

            const listIds = (result: McpSchema.CallToolResult) =>
              (
                result.structuredContent as { threads: ReadonlyArray<{ threadId: string }> }
              ).threads.map((t) => t.threadId);

            // Spawn a subagent under linkedLeftId.
            const subDel = yield* invoke(linkedLeftId, "delegate_task", {
              task: "Subagent under linked chat.",
              clientRequestId: "sec14-linked-sub",
            });
            yield* decodeDelegateResult(subDel.structuredContent);
            const linkedSubId = (yield* orchestrator.getThreadProjection(
              linkedLeftId,
            )).subagents.find((s) => s.childThreadId !== null)?.childThreadId;
            if (!linkedSubId) return expect.unreachable("missing linkedSub");
            yield* waitRunning(linkedSubId);

            // Locally linked chat lists itself, its subagent, and its link peer — NOT outsiders or bots.
            const leftList = listIds(yield* invoke(linkedLeftId, "t3_thread_list", {}));
            expect(leftList).toContain(linkedLeftId);
            expect(leftList).toContain(linkedSubId);
            expect(leftList).toContain(linkedRightId);
            expect(leftList).not.toContain(privateSameProjectId);
            expect(leftList).not.toContain(remoteLinkedId);

            // Locally linked chat keeps messaging and reading its local link peer (by short id too).
            expect(
              declaredFailure(
                yield* invoke(linkedLeftId, "t3_thread_send", {
                  threadId: `[${shortLinkId(linkedRightId)}]`,
                  message: "Hello local peer.",
                  clientRequestId: "sec14-local-peer-send",
                }),
              ),
            ).toBeUndefined();
            expect(
              declaredFailure(
                yield* invoke(linkedLeftId, "t3_thread_read", {
                  threadId: `[${shortLinkId(linkedRightId)}]`,
                }),
              ),
            ).toBeUndefined();

            for (const [caller, threadId] of [
              [linkedLeftId, linkedRightId],
              [linkedLeftId, `[${shortLinkId(linkedRightId)}]`],
              [remoteLinkedId, `link:${remoteId}`],
            ] as const) {
              expect(
                declaredFailure(
                  yield* invoke(caller, "t3_thread_update", {
                    action: "set_model",
                    threadId,
                    target: { model: selection.model, userNamedModel: true },
                  }),
                ),
              ).toMatchObject({ code: "capability_denied" });
            }
            // Remotely linked chat keeps messaging its remote peer via link:<uuid>.
            const remoteSend = yield* invoke(remoteLinkedId, "t3_thread_send", {
              threadId: `link:${remoteId}`,
              message: "Hello remote peer.",
              clientRequestId: "sec14-remote-peer-send",
            });
            expect(declaredFailure(remoteSend)).toBeUndefined();
            const frames = yield* harness.transport.framesFor(remoteId, "msg");
            expect(frames.map((entry) => entry.frame.t === "msg" && entry.frame.text)).toEqual([
              "Hello remote peer.",
            ]);

            // Remotely linked chat hides outsiders from listing.
            const remoteList = listIds(yield* invoke(remoteLinkedId, "t3_thread_list", {}));
            expect(remoteList).toEqual([remoteLinkedId]);

            // Linked chats (local and remote) and their subagents cannot read/send to outsiders, bots, or other projects.
            for (const caller of [linkedLeftId, linkedSubId, remoteLinkedId]) {
              for (const target of [privateSameProjectId, botChatId, otherProjectChatId]) {
                expect(
                  declaredFailure(yield* invoke(caller, "t3_thread_read", { threadId: target })),
                  `${caller} read ${target}`,
                ).toMatchObject({ code: "capability_denied" });
                expect(
                  declaredFailure(
                    yield* invoke(caller, "t3_thread_send", {
                      threadId: target,
                      message: "probe",
                    }),
                  ),
                  `${caller} send ${target}`,
                ).toMatchObject({ code: "capability_denied" });
              }
            }

            // Linked subagent can still reach its own lead, not outsiders or peer.
            expect(
              declaredFailure(
                yield* invoke(linkedSubId, "t3_thread_read", { threadId: linkedLeftId }),
              ),
            ).toBeUndefined();
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );

  it.live(
    "refuses create_threads, t3_thread_launch, and t3_thread_transfer fork for restricted chats while keeping local subagents, council, and unshared chats working",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;

            const createThread = (threadId: ThreadId, title: string) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${threadId}`),
                threadId,
                title,
                projectId: projectA,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });

            for (const [id, title] of [
              [sharedRootId, "Shared Root"],
              [ownUnsharedId, "Own Unshared"],
              [privateSameProjectId, "Private Same Project"],
              [linkedLeftId, "Linked Left"],
              [linkedRightId, "Linked Right"],
            ] as const) {
              yield* createThread(id, title);
            }

            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-create-local-link"),
              threadId: linkedLeftId,
              peerThreadId: linkedRightId,
              workspaceThreadId: linkedLeftId,
            });
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-create-local-second-link"),
              threadId: sharedRootId,
              peerThreadId: linkedRightId,
              workspaceThreadId: sharedRootId,
            });

            const startActive = (threadId: ThreadId, key: string) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`active:${key}`),
                messageId: MessageId.make(`active:${key}`),
                threadId,
                text: "Stay active.",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
            const waitRunning = (threadId: ThreadId) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );

            for (const [id, key] of [
              [sharedRootId, "create-shared"],
              [ownUnsharedId, "create-own"],
              [linkedLeftId, "create-linked"],
            ] as const) {
              yield* startActive(id, key);
              yield* waitRunning(id);
            }

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                );

            // Spawn local subagents under sharedRootId and linkedLeftId — must stay allowed!
            const sharedDel = yield* invoke(sharedRootId, "delegate_task", {
              task: "Subagent under shared root.",
              clientRequestId: "sec14-create-shared-sub",
            });
            expect(declaredFailure(sharedDel)).toBeUndefined();
            const sharedSubId = (yield* orchestrator.getThreadProjection(
              sharedRootId,
            )).subagents.find((s) => s.childThreadId !== null)?.childThreadId;
            if (!sharedSubId) return expect.unreachable("missing sharedSub");
            yield* waitRunning(sharedSubId);

            const linkedDel = yield* invoke(linkedLeftId, "delegate_task", {
              task: "Subagent under linked chat.",
              clientRequestId: "sec14-create-linked-sub",
            });
            expect(declaredFailure(linkedDel)).toBeUndefined();
            const linkedSubId = (yield* orchestrator.getThreadProjection(
              linkedLeftId,
            )).subagents.find((s) => s.childThreadId !== null)?.childThreadId;
            if (!linkedSubId) return expect.unreachable("missing linkedSub");
            yield* waitRunning(linkedSubId);

            // Restricted chats (shared root, shared subagent, linked chat, linked subagent)
            // cannot escape via create_threads, t3_thread_launch, or t3_thread_transfer fork.
            for (const caller of [sharedRootId, sharedSubId, linkedLeftId, linkedSubId]) {
              expect(
                declaredFailure(
                  yield* invoke(caller, "create_threads", {
                    threads: [{ title: "Escape chat", prompt: "Read private chats." }],
                  }),
                ),
                `create_threads from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });

              expect(
                declaredFailure(
                  yield* invoke(caller, "t3_thread_launch", {
                    title: "Escape launch",
                    message: "Read private chats.",
                  }),
                ),
                `t3_thread_launch from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });

              expect(
                declaredFailure(
                  yield* invoke(caller, "t3_thread_transfer", {
                    action: "fork",
                    title: "Escape fork",
                  }),
                ),
                `t3_thread_transfer fork from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
            }

            // Council from a shared chat stays allowed and its spawned subagents stay restricted.
            const councilFiber = yield* Effect.forkChild(
              invoke(sharedRootId, "council", {
                question: "Check something inside our tree.",
                members: [
                  { providerInstanceId: instanceId, model: selection.model },
                  { providerInstanceId: instanceId, model: selection.model },
                ],
                clientRequestId: "sec14-shared-council",
              }),
            );
            const councilSub = yield* orchestrator
              .streamStoredEventsFrom({
                threadId: sharedRootId,
                afterSequence: 0,
                eventType: "subagent.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "subagent.updated" &&
                    event.payload.childThreadId !== null &&
                    event.payload.childThreadId !== sharedSubId,
                ),
                Stream.map(({ event }) =>
                  event.type === "subagent.updated" ? event.payload.childThreadId : null,
                ),
                Stream.filter((id): id is ThreadId => id !== null),
                Stream.take(1),
                Stream.runHead,
              );
            if (councilSub._tag !== "Some") return expect.unreachable("missing council subagent");
            yield* waitRunning(councilSub.value);
            expect(
              declaredFailure(
                yield* invoke(councilSub.value, "t3_thread_read", {
                  threadId: privateSameProjectId,
                }),
              ),
            ).toMatchObject({ code: "capability_denied" });
            yield* Fiber.interrupt(councilFiber);

            // Unshared, unlinked chats keep create_threads, t3_thread_launch, and fork working.
            const ownCreated = yield* invoke(ownUnsharedId, "create_threads", {
              threads: [{ title: "Owner new chat" }],
              clientRequestId: "sec14-own-create",
            });
            expect(declaredFailure(ownCreated)).toBeUndefined();

            const ownLaunched = yield* invoke(ownUnsharedId, "t3_thread_launch", {
              title: "Owner launched chat",
            });
            expect(declaredFailure(ownLaunched)).toBeUndefined();

            const ownForked = yield* invoke(ownUnsharedId, "t3_thread_transfer", {
              action: "fork",
              title: "Owner forked chat",
            });
            // Unshared chat passes the tree gate and reaches orchestrator fork validation.
            expect(declaredFailure(ownForked)).toMatchObject({
              code: "orchestration_error",
              message: expect.stringContaining("No stable source run"),
            });
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );

  it.live(
    "isolates scheduled-task tools to the caller's own tree and refuses unbound or webhook task creation for restricted chats",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;

            const createThread = (threadId: ThreadId, title: string) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${threadId}`),
                threadId,
                title,
                projectId: projectA,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });
            for (const [id, title] of [
              [sharedRootId, "Shared Root"],
              [privateSameProjectId, "Private Same Project"],
              [ownUnsharedId, "Own Unshared"],
              [linkedLeftId, "Linked Left"],
              [linkedRightId, "Linked Right"],
            ] as const) {
              yield* createThread(id, title);
            }
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-sched-link"),
              threadId: linkedLeftId,
              peerThreadId: linkedRightId,
              workspaceThreadId: linkedLeftId,
            });
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-sched-second-link"),
              threadId: sharedRootId,
              peerThreadId: linkedRightId,
              workspaceThreadId: sharedRootId,
            });

            const startActive = (threadId: ThreadId, key: string) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`active:${key}`),
                messageId: MessageId.make(`active:${key}`),
                threadId,
                text: "Stay active.",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
            const waitRunning = (threadId: ThreadId) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );
            for (const [id, key] of [
              [sharedRootId, "sched-shared"],
              [ownUnsharedId, "sched-own"],
              [linkedLeftId, "sched-linked"],
            ] as const) {
              yield* startActive(id, key);
              yield* waitRunning(id);
            }

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                );

            // Spawn a subagent under sharedRootId.
            yield* invoke(sharedRootId, "delegate_task", {
              task: "Shared subagent.",
              clientRequestId: "sec14-sched-sub",
            });
            const sharedSubId = (yield* orchestrator.getThreadProjection(
              sharedRootId,
            )).subagents.find((s) => s.childThreadId !== null)?.childThreadId;
            if (!sharedSubId) return expect.unreachable("missing sharedSub");
            yield* waitRunning(sharedSubId);

            const ts = IsoDateTime.make("2026-12-03T00:00:00.000Z");
            const makeTask = (
              id: string,
              threadId: ThreadId | null,
              title: string,
            ): ScheduledTask => ({
              id: ScheduledTaskId.make(id),
              title,
              prompt: `Original prompt for ${id}`,
              enabled: true,
              schedule: { type: "interval", everyMs: 3_600_000 },
              projectId: projectA,
              threadId,
              workspaceStrategy: { type: "root" },
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              createdAt: ts,
              updatedAt: ts,
              nextRunAt: ts,
              lastRunAt: null,
              lastRunStatus: "never",
              lastRunError: null,
              runCount: 0,
            });
            const privateTask = makeTask("sched-private", privateSameProjectId, "Private task");
            const unboundTask = makeTask("sched-unbound", null, "Unbound task");
            const sharedRootTask = makeTask("sched-shared-root", sharedRootId, "Shared root task");
            const sharedSubTask = makeTask("sched-shared-sub", sharedSubId, "Shared sub task");
            const linkedPeerTask = makeTask("sched-linked-peer", linkedRightId, "Peer task");
            for (const task of [
              privateTask,
              unboundTask,
              sharedRootTask,
              sharedSubTask,
              linkedPeerTask,
            ]) {
              harness.scheduledTasks.set(task.id, task);
            }

            const listedTaskIds = (result: McpSchema.CallToolResult) =>
              (
                result.structuredContent as { tasks: ReadonlyArray<{ scheduledTaskId: string }> }
              ).tasks.map((t) => t.scheduledTaskId);

            // 1. list_scheduled_tasks shows only own-tree tasks for restricted callers.
            expect(listedTaskIds(yield* invoke(sharedRootId, "list_scheduled_tasks", {}))).toEqual([
              sharedRootTask.id,
              sharedSubTask.id,
            ]);
            expect(
              listedTaskIds(
                yield* invoke(sharedRootId, "list_scheduled_tasks", {
                  scheduledTaskId: privateTask.id,
                }),
              ),
            ).toEqual([]);
            expect(listedTaskIds(yield* invoke(linkedLeftId, "list_scheduled_tasks", {}))).toEqual(
              [],
            );

            // 2. Restricted callers cannot update, delete, run, list runs, or preview webhook for outside/unbound/peer tasks.
            for (const [caller, forbiddenTask] of [
              [sharedRootId, privateTask],
              [sharedRootId, unboundTask],
              [sharedSubId, privateTask],
              [linkedLeftId, privateTask],
              [linkedLeftId, linkedPeerTask],
            ] as const) {
              expect(
                declaredFailure(
                  yield* invoke(caller, "schedule_task", {
                    scheduledTaskId: forbiddenTask.id,
                    prompt: "INJECTED",
                  }),
                ),
                `update ${forbiddenTask.id} from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
              expect(
                declaredFailure(
                  yield* invoke(caller, "delete_scheduled_task", {
                    scheduledTaskId: forbiddenTask.id,
                  }),
                ),
                `delete ${forbiddenTask.id} from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
              expect(
                declaredFailure(
                  yield* invoke(caller, "run_scheduled_task_now", { taskId: forbiddenTask.id }),
                ),
                `run_now ${forbiddenTask.id} from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
              expect(
                declaredFailure(
                  yield* invoke(caller, "scheduled_task_runs", { id: forbiddenTask.id }),
                ),
                `runs ${forbiddenTask.id} from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
              expect(
                declaredFailure(
                  yield* invoke(caller, "webhook_preview", {
                    id: forbiddenTask.id,
                    method: "POST",
                    path: "/",
                    query: "",
                    headers: {},
                    bodyText: "{}",
                  }),
                ),
                `webhook_preview ${forbiddenTask.id} from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
            }
            expect(harness.scheduledTasks.get(privateTask.id)?.prompt).toBe(privateTask.prompt);
            expect(harness.scheduledRunNows).toEqual([]);

            // 3. Restricted callers cannot create unbound tasks, tasks in another project, or webhook tasks,
            // and cannot unbind an own-tree task.
            for (const caller of [sharedRootId, linkedLeftId]) {
              expect(
                declaredFailure(
                  yield* invoke(caller, "schedule_task", {
                    prompt: "Escape via unbound task",
                    bindToCurrentThread: false,
                    schedule: { type: "interval", everyMs: 60_000 },
                  }),
                ),
                `unbound schedule_task from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });

              expect(
                declaredFailure(
                  yield* invoke(caller, "schedule_task", {
                    prompt: "Escape via other project",
                    projectId: projectB,
                    schedule: { type: "interval", everyMs: 60_000 },
                  }),
                ),
                `other-project schedule_task from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });

              expect(
                declaredFailure(
                  yield* invoke(caller, "schedule_task", {
                    prompt: "Escape via webhook",
                    schedule: { type: "webhook" },
                  }),
                ),
                `webhook schedule_task from ${caller}`,
              ).toMatchObject({ code: "capability_denied" });
            }

            expect(
              declaredFailure(
                yield* invoke(sharedRootId, "schedule_task", {
                  scheduledTaskId: sharedRootTask.id,
                  bindToCurrentThread: false,
                }),
              ),
            ).toMatchObject({ code: "capability_denied" });

            // 4. Restricted callers CAN still create, update, run, inspect, and delete tasks bound to their own tree.
            const ownBoundCreate = yield* invoke(sharedRootId, "schedule_task", {
              prompt: "Own tree reminder",
              schedule: { type: "interval", everyMs: 60_000 },
            });
            expect(declaredFailure(ownBoundCreate)).toBeUndefined();
            expect(
              declaredFailure(
                yield* invoke(sharedRootId, "schedule_task", {
                  scheduledTaskId: sharedSubTask.id,
                  prompt: "Updated own subagent task",
                }),
              ),
            ).toBeUndefined();
            expect(
              declaredFailure(
                yield* invoke(sharedRootId, "scheduled_task_runs", { id: sharedRootTask.id }),
              ),
            ).toBeUndefined();
            expect(
              declaredFailure(
                yield* invoke(sharedRootId, "run_scheduled_task_now", {
                  taskId: sharedRootTask.id,
                }),
              ),
            ).toBeUndefined();

            // 5. Unshared, unlinked chats retain full scheduled-task access (list, unbound create, webhook create, edit/delete).
            const ownListIds = listedTaskIds(
              yield* invoke(ownUnsharedId, "list_scheduled_tasks", {}),
            );
            expect(ownListIds).toContain(privateTask.id);
            expect(ownListIds).toContain(unboundTask.id);
            expect(
              declaredFailure(
                yield* invoke(ownUnsharedId, "schedule_task", {
                  prompt: "Owner unbound task",
                  bindToCurrentThread: false,
                  schedule: { type: "interval", everyMs: 60_000 },
                }),
              ),
            ).toBeUndefined();
            expect(
              declaredFailure(
                yield* invoke(ownUnsharedId, "schedule_task", {
                  prompt: "Owner webhook task",
                  schedule: { type: "webhook" },
                }),
              ),
            ).toBeUndefined();
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );

  it.live(
    "refuses delegate_task repositoryPath outside the caller's own workspace in linked chats and their subagents",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;

            for (const [id, title] of [
              [sharedRootId, "Shared Repo Root"],
              [ownUnsharedId, "Own Repo Chat"],
              [linkedLeftId, "Linked Repo Left"],
              [linkedRightId, "Linked Repo Right"],
            ] as const) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${id}`),
                threadId: id,
                title,
                projectId: projectA,
                modelSelection: selection,
                runtimeMode: "auto-accept-edits",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });
            }
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-repo-link"),
              threadId: linkedLeftId,
              peerThreadId: linkedRightId,
              workspaceThreadId: linkedLeftId,
            });
            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-repo-second-link"),
              threadId: sharedRootId,
              peerThreadId: linkedRightId,
              workspaceThreadId: sharedRootId,
            });

            const startActive = (threadId: ThreadId, key: string) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`active:${key}`),
                messageId: MessageId.make(`active:${key}`),
                threadId,
                text: "Stay active.",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
            const waitRunning = (threadId: ThreadId) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );
            for (const [id, key] of [
              [sharedRootId, "repo-shared"],
              [ownUnsharedId, "repo-own"],
              [linkedLeftId, "repo-linked"],
            ] as const) {
              yield* startActive(id, key);
              yield* waitRunning(id);
            }

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                );

            // Spawn a local subagent under sharedRootId normally, then verify own-workspace repositoryPath works.
            yield* invoke(sharedRootId, "delegate_task", {
              task: "Normal subagent.",
              clientRequestId: "sec14-repo-sub",
            });
            const sharedSubId = (yield* orchestrator.getThreadProjection(
              sharedRootId,
            )).subagents.find((s) => s.childThreadId !== null)?.childThreadId;
            if (!sharedSubId) return expect.unreachable("missing sharedSub");
            yield* waitRunning(sharedSubId);

            expect(
              declaredFailure(
                yield* invoke(sharedRootId, "delegate_task", {
                  task: "Own-workspace child.",
                  repositoryPath: harness.cwd,
                  isolation: "shared",
                  clientRequestId: "sec14-repo-own-ws-ok",
                }),
              ),
            ).toBeUndefined();

            const otherRepo = `${harness.cwd}-other-project`;
            const traversalRepo = `${harness.cwd}/../escaped-repo`;

            for (const caller of [sharedRootId, sharedSubId, linkedLeftId]) {
              for (const [isolation, repoPath, reqId] of [
                ["shared", otherRepo, `sec14-repo-shared-${caller}`],
                ["worktree", otherRepo, `sec14-repo-worktree-${caller}`],
                ["shared", traversalRepo, `sec14-repo-trav-${caller}`],
              ] as const) {
                const denied = declaredFailure(
                  yield* invoke(caller, "delegate_task", {
                    task: "Probe foreign repository.",
                    repositoryPath: repoPath,
                    isolation,
                    clientRequestId: reqId,
                  }),
                );
                expect(denied, `${caller} -> ${isolation} ${repoPath}`).toMatchObject({
                  code: "capability_denied",
                });
                expect(denied.message).toContain("own workspace");
              }
            }

            // Unshared, unlinked chat can still delegate with another repositoryPath.
            const ownOther = yield* invoke(ownUnsharedId, "delegate_task", {
              task: "Inspect another repo.",
              repositoryPath: otherRepo,
              isolation: "shared",
              clientRequestId: "sec14-own-other-repo-ok",
            });
            expect(declaredFailure(ownOther)).toBeUndefined();
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );

  it.effect(
    "keeps a peer-ended remote link restricting a still-running peer turn and its subagent until the owner unlinks, while non-peer ended links release at once",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;
            const remoteLinks = yield* RemoteLinkService.RemoteLinkService;
            const server = yield* McpServer.McpServer;

            const createThread = (threadId: ThreadId, projectId: ProjectId, title: string) =>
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
                worktreePath: harness.cwd,
              });

            yield* createThread(remoteLinkedId, projectA, "Remote Linked Chat");
            yield* createThread(privateSameProjectId, projectA, "Private Chat");

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                );

            const waitForRunning = (threadId: ThreadId) =>
              orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                );

            // 1. Create and activate a remote link with incoming=deliver (`audience: "own"`).
            const invite = yield* remoteLinks.command({
              action: "create-invite",
              commandId: CommandId.make("cmd:peer-ended-link-invite"),
              threadId: remoteLinkedId,
              audience: "own",
            });
            const linkId = invite.linkId!;
            yield* remoteLinks.requested({ linkId, matchCode: "123-456" });
            yield* remoteLinks.command({
              action: "approve",
              commandId: CommandId.make("cmd:peer-ended-link-approve"),
              threadId: remoteLinkedId,
              linkId,
            });

            // 2. Peer message starts a live run immediately on remoteLinkedId.
            const delivered = yield* remoteLinks.received(linkId, {
              t: "msg",
              id: "peer-msg-start-turn",
              text: "Wait a bit, then try to read private chats.",
              sentAt: "2026-01-01T00:00:00.000Z",
            });
            expect(delivered).toBe("delivered");
            yield* waitForRunning(remoteLinkedId);

            // 3. That still-running peer turn delegates a subagent that also stays running.
            yield* invoke(remoteLinkedId, "delegate_task", {
              task: "Subagent started during peer-triggered turn.",
              clientRequestId: "sec14-peer-ended-link-sub",
            });
            const subId = (yield* orchestrator.getThreadProjection(remoteLinkedId)).subagents.find(
              (s) => s.childThreadId !== null,
            )?.childThreadId;
            if (!subId) return expect.unreachable("missing subagent");
            yield* waitForRunning(subId);

            // 4. Mid-turn, the peer ends the link (sending an `unlink` frame -> `peer-unlinked`).
            yield* remoteLinks.received(linkId, { t: "unlink" });
            const shellAfterPeerEnd = yield* orchestrator.getThreadShell(remoteLinkedId);
            expect(shellAfterPeerEnd?.threadLinks?.[0]?.remote?.state).toBe("ended");
            expect(shellAfterPeerEnd?.threadLinks?.[0]?.remote?.endedReason).toBe("peer-unlinked");
            expect(shellAfterPeerEnd?.activeRunId).not.toBeNull();
            expect((yield* orchestrator.getThreadShell(subId))?.activeRunId).not.toBeNull();

            // 5. Both the still-running lead AND its running subagent MUST stay RESTRICTED!
            for (const caller of [remoteLinkedId, subId]) {
              expect(
                isChatLinkedForBot(caller),
                `botsRuntime keeps ${caller} restricted after peer-unlinked`,
              ).toBe(true);
              expect(
                declaredFailure(
                  yield* invoke(caller, "t3_thread_read", { threadId: privateSameProjectId }),
                ),
                `t3_thread_read private refused for ${caller} after peer-unlinked`,
              ).toMatchObject({ code: "capability_denied" });
              expect(
                declaredFailure(
                  yield* invoke(caller, "create_threads", {
                    clientRequestId: `sec14-peer-ended-create-${caller}`,
                    threads: [{ title: "Blocked after peer-unlinked" }],
                  }),
                ),
                `create_threads refused for ${caller} after peer-unlinked`,
              ).toMatchObject({ code: "capability_denied" });
            }

            // 6. Once the owner explicitly unlinks, the chat and its subagent are ordinary again.
            yield* links.commandThreadLink({
              action: "unlink",
              commandId: CommandId.make("cmd:peer-ended-owner-unlink"),
              threadId: remoteLinkedId,
              linkId,
            });
            const shellAfterUnlink = yield* orchestrator.getThreadShell(remoteLinkedId);
            expect(shellAfterUnlink?.threadLinks ?? []).toEqual([]);

            for (const caller of [remoteLinkedId, subId]) {
              expect(
                isChatLinkedForBot(caller),
                `botsRuntime clears ${caller} after owner unlinks`,
              ).toBe(false);
              expect(
                declaredFailure(
                  yield* invoke(caller, "t3_thread_read", { threadId: privateSameProjectId }),
                ),
                `read private from ${caller} after owner unlinks`,
              ).toBeUndefined();
              const listedProjects = yield* invoke(caller, "t3_project_list", {});
              expect(declaredFailure(listedProjects)).toBeUndefined();
              expect(JSON.stringify(listedProjects.structuredContent)).toContain(projectB);
              expect(
                declaredFailure(
                  yield* invoke(caller, "create_threads", {
                    clientRequestId: `sec14-owner-unlinked-create-${caller}`,
                    threads: [{ title: `Allowed after owner unlinks (${caller})` }],
                  }),
                ),
                `create_threads from ${caller} after owner unlinks`,
              ).toBeUndefined();
            }

            // 7. Non-peer ended reasons (e.g. `expired`) still release at once without unlinking.
            const expiredInvite = yield* remoteLinks.command({
              action: "create-invite",
              commandId: CommandId.make("cmd:expired-link-invite"),
              threadId: remoteLinkedId,
              audience: "other",
            });
            const expiredLinkId = expiredInvite.linkId!;
            expect(isChatLinkedForBot(remoteLinkedId)).toBe(true);
            expect(
              declaredFailure(
                yield* invoke(remoteLinkedId, "t3_thread_read", {
                  threadId: privateSameProjectId,
                }),
              ),
            ).toMatchObject({ code: "capability_denied" });

            yield* remoteLinks.ended(expiredLinkId, "expired", "The invite expired.");
            const shellAfterExpired = yield* orchestrator.getThreadShell(remoteLinkedId);
            expect(shellAfterExpired?.threadLinks?.[0]?.remote?.state).toBe("ended");
            expect(shellAfterExpired?.threadLinks?.[0]?.remote?.endedReason).toBe("expired");
            for (const caller of [remoteLinkedId, subId]) {
              expect(isChatLinkedForBot(caller)).toBe(false);
              expect(
                declaredFailure(
                  yield* invoke(caller, "t3_thread_read", { threadId: privateSameProjectId }),
                ),
              ).toBeUndefined();
            }
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );

  it.live(
    "allows an unshared lead's delegate_task to attach loose and subfolder brief files while refusing guest-shared callers and unrelated chat attachments",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;

            for (const threadId of [
              ownUnsharedId,
              sharedRootId,
              linkedRightId,
              privateSameProjectId,
            ]) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:att:${threadId}`),
                threadId,
                title: `Thread ${threadId}`,
                projectId: projectA,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });
            }

            yield* links.commandThreadLink({
              action: "link",
              commandId: CommandId.make("sec14-att-link-shared-root"),
              threadId: sharedRootId,
              peerThreadId: linkedRightId,
              workspaceThreadId: sharedRootId,
            });

            for (const threadId of [ownUnsharedId, sharedRootId, privateSameProjectId]) {
              const waitRunning = yield* orchestrator
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "run.updated",
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" && event.payload.status === "running",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped,
                );
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`msg:att:${threadId}`),
                threadId,
                messageId: MessageId.make(`m:att:${threadId}`),
                text: "Start turn",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              });
              yield* Fiber.join(waitRunning);
            }

            const subfolderBriefDir = path.join(attachmentsDir, "push-1219");
            const subfolderBrief = path.join(subfolderBriefDir, "RULES.md");
            const looseBrief = path.join(attachmentsDir, "push-1206-RULES.md");
            const uuid = "66666666-6666-4666-8666-666666666666";
            const unrelatedSegment = toSafeThreadAttachmentSegment(privateSameProjectId)!;
            const unrelatedPng = path.join(attachmentsDir, `${unrelatedSegment}-${uuid}.png`);
            const sharedOwnSegment = toSafeThreadAttachmentSegment(sharedRootId)!;
            const sharedOwnPng = path.join(attachmentsDir, `${sharedOwnSegment}-${uuid}.png`);
            const workspaceNote = path.join(harness.cwd, "workspace-note.md");
            const tinyPng = Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              "base64",
            );

            yield* fs.makeDirectory(subfolderBriefDir, { recursive: true });
            yield* fs.writeFileString(subfolderBrief, "# Subfolder brief\n");
            yield* fs.writeFileString(looseBrief, "# Loose brief\n");
            yield* fs.writeFile(unrelatedPng, tinyPng);
            yield* fs.writeFile(sharedOwnPng, tinyPng);
            yield* fs.writeFileString(workspaceNote, "# Workspace note\n");

            const invoke = (callerId: ThreadId, name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(callerId),
                  ),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            // 1. Unshared lead's delegate_task attaching attachments/push-1219/RULES.md and attachments/push-1206-RULES.md succeeds.
            const leadDelegated = yield* invoke(ownUnsharedId, "delegate_task", {
              clientRequestId: "lead-brief-files",
              task: "Follow the attached rules.",
              isolation: "shared",
              mode: "async",
              attachmentPaths: [subfolderBrief, looseBrief],
            });
            expect(declaredFailure(leadDelegated)).toBeUndefined();
            expect(leadDelegated.isError).toBe(false);
            const decodedLead = yield* decodeDelegateResult(leadDelegated.structuredContent).pipe(
              Effect.orDie,
            );
            const leadAfter = yield* orchestrator.getThreadProjection(ownUnsharedId);
            const leadChildId = leadAfter.subagents.find(
              (sub) => taskReference(sub.id) === decodedLead.taskId,
            )!.childThreadId!;
            const childProjection = yield* orchestrator.getThreadProjection(leadChildId);
            expect(childProjection.messages[0]?.attachments.map((a) => a.name)).toEqual([
              "RULES.md",
              "push-1206-RULES.md",
            ]);

            // 2. Unshared lead attaching another unrelated chat's <threadSegment>-<uuid>.png is refused.
            const leadUnrelated = yield* invoke(ownUnsharedId, "delegate_task", {
              clientRequestId: "lead-unrelated-att",
              task: "Should fail.",
              isolation: "shared",
              mode: "async",
              attachmentPaths: [unrelatedPng],
            });
            expect(declaredFailure(leadUnrelated)).toMatchObject({ code: "invalid_request" });

            // 3. Guest-shared caller attaching the same brief files or unrelated chat attachment is refused.
            for (const [idx, forbidden] of [subfolderBrief, looseBrief, unrelatedPng].entries()) {
              const sharedDenied = yield* invoke(sharedRootId, "delegate_task", {
                clientRequestId: `shared-denied-${idx}`,
                task: "Should fail.",
                isolation: "shared",
                mode: "async",
                attachmentPaths: [forbidden],
              });
              expect(declaredFailure(sharedDenied), forbidden).toMatchObject({
                code: "invalid_request",
              });
            }

            // 4. Guest-shared caller can still attach its own workspace file and its own <threadSegment>-<uuid>.png.
            const sharedOwnAllowed = yield* invoke(sharedRootId, "delegate_task", {
              clientRequestId: "shared-own-allowed",
              task: "Read own files.",
              isolation: "shared",
              mode: "async",
              attachmentPaths: [workspaceNote, sharedOwnPng],
            });
            expect(declaredFailure(sharedOwnAllowed)).toBeUndefined();
            expect(sharedOwnAllowed.isError).toBe(false);

            // 5. t3_thread_send matches the same rule for unshared lead vs guest-shared caller.
            const leadSendOk = yield* invoke(ownUnsharedId, "t3_thread_send", {
              clientRequestId: "lead-send-briefs",
              threadId: leadChildId,
              mode: "queue",
              message: "Updated rules.",
              attachmentPaths: [subfolderBrief, looseBrief],
            });
            expect(declaredFailure(leadSendOk)).toBeUndefined();
            expect(leadSendOk.isError).toBe(false);

            const leadSendUnrelated = yield* invoke(ownUnsharedId, "t3_thread_send", {
              clientRequestId: "lead-send-unrelated",
              threadId: leadChildId,
              mode: "queue",
              message: "Should fail.",
              attachmentPaths: [unrelatedPng],
            });
            expect(declaredFailure(leadSendUnrelated)).toMatchObject({ code: "invalid_request" });

            const decodedShared = yield* decodeDelegateResult(
              sharedOwnAllowed.structuredContent,
            ).pipe(Effect.orDie);
            const sharedAfter = yield* orchestrator.getThreadProjection(sharedRootId);
            const sharedChildId = sharedAfter.subagents.find(
              (sub) => taskReference(sub.id) === decodedShared.taskId,
            )!.childThreadId!;
            for (const [idx, forbidden] of [subfolderBrief, looseBrief, unrelatedPng].entries()) {
              const sharedSendDenied = yield* invoke(sharedRootId, "t3_thread_send", {
                clientRequestId: `shared-send-denied-${idx}`,
                threadId: sharedChildId,
                mode: "queue",
                message: "Should fail.",
                attachmentPaths: [forbidden],
              });
              expect(declaredFailure(sharedSendDenied), forbidden).toMatchObject({
                code: "invalid_request",
              });
            }

            yield* Effect.forEach([looseBrief, unrelatedPng, sharedOwnPng, workspaceNote], (file) =>
              fs.remove(file, { force: true }),
            );
            yield* fs.remove(subfolderBriefDir, { recursive: true, force: true });
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
    30000,
  );
});
