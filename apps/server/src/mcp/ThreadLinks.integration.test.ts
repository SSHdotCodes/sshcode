import * as NodeServices from "@effect/platform-node/NodeServices";
import { DelegateTaskAnswer } from "./agentAnswers.ts";
import * as RemoteLinkService from "../orchestration-v2/RemoteLinkService.ts";
import { layerFixed as layerRemoteLinksFixed } from "../link/RemoteLinksSwitch.ts";
import { makeMemoryRemoteLinkTransport } from "../orchestration-v2/testkit/RemoteLinkTransport.testkit.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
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
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as MonitorService from "../monitors/MonitorService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import {
  LINK_PEER_RESTART_DENIED,
  LINK_PEER_WRITE_DENIED,
  LINK_REMOTE_SEND_ONLY,
  LINK_SUBAGENT_DENIED,
  threadLinkAwareness,
} from "../orchestration-v2/ThreadLinks.ts";
import { shortLinkId } from "@t3tools/provider-core/server/linkedPeerText";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { linkOwner, LinkOwnerCache } from "./threadAccess.ts";

const projectId = ProjectId.make("project:link-mcp");
const instanceId = ProviderInstanceId.make("codex");
const selection = { instanceId, model: "gpt-5.4" };
const leftId = ThreadId.make("thread:link-mcp-left");
const rightId = ThreadId.make("thread:link-mcp-right");
const outsiderId = ThreadId.make("thread:link-mcp-outsider");
const fourthPeerId = ThreadId.make("thread:link-mcp-fourth");
const fifthPeerId = ThreadId.make("thread:link-mcp-fifth");
const linkId = CommandId.make("link-mcp-pair");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-mcp-test", version: "1.0.0" },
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
    checkedAt: "2026-11-29T00:00:00.000Z",
    models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

const decodeDelegateResult = Schema.decodeUnknownEffect(DelegateTaskAnswer);

function makeSteerableLiveAdapter(
  capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
): ProviderAdapter.ProviderAdapterV2["Service"] {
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
              yield* Ref.update(capturedTurns, (turns) => [
                ...turns,
                {
                  driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  modelSelection: turnInput.modelSelection,
                  text: turnInput.message.text,
                  attachments: turnInput.message.attachments,
                },
              ]);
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

const makeHarness = Effect.fnUntraced(function* (options?: {
  readonly holdTurns?: boolean;
  readonly steerableLive?: boolean;
}) {
  const cwd = yield* checkpointWorkspace("link-mcp-mcp");
  const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const holdFirstTurn = options?.holdTurns ? yield* Deferred.make<void>() : undefined;
  const releaseFirstTurn = options?.holdTurns ? yield* Deferred.make<void>() : undefined;
  const adapter = options?.steerableLive
    ? makeSteerableLiveAdapter(capturedTurns)
    : makeTestAdapter({
        driver: ProviderDriverKind.make("codex"),
        instanceId,
        capabilities: CodexProviderCapabilitiesV2,
        modelSelection: selection,
        capturedTurns,
        responseByRunOrdinal: {},
        ...(holdFirstTurn === undefined || releaseFirstTurn === undefined
          ? {}
          : { holdFirstTurn, releaseFirstTurn }),
      });
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-mcp-mcp", runtimePolicyOverride: { cwd } },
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

  const taskTimestamp = IsoDateTime.make("2026-11-29T00:00:00.000Z");
  const tasks = new Map<ScheduledTaskId, ScheduledTask>();
  const peerTaskId = ScheduledTaskId.make("scheduled-task:peer-bound");
  tasks.set(peerTaskId, {
    id: peerTaskId,
    title: "Peer morning check",
    prompt: "Check build status.",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    projectId,
    threadId: rightId,
    workspaceStrategy: { type: "root" },
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: taskTimestamp,
    updatedAt: taskTimestamp,
    nextRunAt: IsoDateTime.make("2026-11-29T01:00:00.000Z"),
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  });

  const layerScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
    list: () => Effect.succeed({ tasks: [...tasks.values()] }),
    upsert: (input) =>
      Effect.sync(() => {
        const id = input.id ?? ScheduledTaskId.make(`scheduled-task:${tasks.size + 1}`);
        const previous = tasks.get(id);
        const saved: ScheduledTask = {
          id,
          title: input.title,
          prompt: input.prompt,
          enabled: input.enabled,
          schedule: input.schedule as ScheduledTask["schedule"],
          projectId: input.projectId,
          threadId: input.threadId ?? null,
          workspaceStrategy: input.workspaceStrategy,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          createdBy: input.createdBy ?? "agent",
          creationSource: input.creationSource ?? "mcp",
          createdAt: previous?.createdAt ?? taskTimestamp,
          updatedAt: taskTimestamp,
          nextRunAt: taskTimestamp,
          lastRunAt: previous?.lastRunAt ?? null,
          lastRunStatus: previous?.lastRunStatus ?? "never",
          lastRunError: previous?.lastRunError ?? null,
          runCount: previous?.runCount ?? 0,
        };
        tasks.set(id, saved);
        return { task: saved };
      }),
    delete: ({ id }) =>
      Effect.sync(() => {
        tasks.delete(id);
        return { id };
      }),
  });

  const layerToolkits = Layer.merge(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        folderForThread: () => Effect.succeedNone,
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
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(layerOrchestration),
    Layer.provide(layerRegistry),
    Layer.provide(ProviderRegistryMock.layer(catalog)),
    Layer.provide(layerSettings),
    Layer.provide(layerScheduledTasks),
    Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          id === projectId
            ? Effect.succeedSome({
                id,
                title: "Link MCP",
                workspaceRoot: cwd,
                defaultModelSelection: selection,
                scripts: [],
                createdAt: taskTimestamp,
                updatedAt: taskTimestamp,
                deletedAt: null,
              })
            : Effect.succeedNone,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-link-mcp-" })),
    Layer.provide(NodeServices.layer),
  );

  return { cwd, capturedTurns, tasks, peerTaskId, holdFirstTurn, releaseFirstTurn, layerToolkits };
});

function scopeFor(threadId: ThreadId): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("environment:link-mcp"),
    requestNamespace: `session:${threadId}`,
    thread: { threadId, providerSessionId: `ps:${threadId}`, providerInstanceId: instanceId },
    client: undefined,
    capabilities: new Set(["orchestration", "worktree", "pull-requests", "preview"]),
    issuedAt: 0,
  };
}

describe("linkOwner", () => {
  const node = (
    id: string,
    parent: string | null,
    root: string,
    linked = false,
    relationship: "subagent" | "fork" | null = parent === null ? null : "subagent",
  ) =>
    ({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parent === null ? null : ThreadId.make(parent),
        relationshipToParent: relationship,
        rootThreadId: ThreadId.make(root),
      },
      ...(linked
        ? {
            threadLink: {
              id: linkId,
              anchorThreadId: ThreadId.make(id),
              memberIds: [ThreadId.make(id), ThreadId.make("peer")],
            },
          }
        : {}),
    }) as unknown as OrchestrationV2ThreadShell;
  const shells = [
    node("linked", null, "linked", true),
    node("child", "linked", "linked"),
    node("grandchild", "child", "linked"),
    node("fork", "x", "x", true, "fork"),
    node("forkChild", "fork", "x"),
    node("plain", null, "plain"),
    node("plainChild", "plain", "plain"),
    node("plainGrandchild", "plainChild", "plain"),
  ];
  const run = (id: string, possible: ReadonlyArray<string>) => {
    const reads: string[] = [];
    const threads = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.sync(() => {
          reads.push(threadId);
          return shells.find((shell) => shell.id === threadId) ?? null;
        }),
      mayHaveThreadLink: (threadId?: ThreadId) =>
        Effect.succeed(threadId === undefined ? possible.length > 0 : possible.includes(threadId)),
    };
    return linkOwner(
      threads,
      shells.find((shell) => shell.id === id),
    ).pipe(Effect.map((owner) => ({ owner: owner?.id, reads })));
  };

  it.effect("binds a linked chat's subagents at any depth, including under a linked fork", () =>
    Effect.gen(function* () {
      const possible = ["linked", "peer", "fork"];
      expect(yield* run("linked", possible)).toEqual({ owner: "linked", reads: [] });
      expect((yield* run("child", possible)).owner).toBe("linked");
      expect((yield* run("grandchild", possible)).owner).toBe("linked");
      expect((yield* run("forkChild", possible)).owner).toBe("fork");
    }),
  );

  it.effect("walks each thread once per tool call", () =>
    Effect.gen(function* () {
      const reads = yield* Effect.gen(function* () {
        const first = yield* run("grandchild", ["linked", "peer"]);
        const second = yield* run("grandchild", ["linked", "peer"]);
        return [first.reads.length, second.reads.length];
      }).pipe(Effect.provideService(LinkOwnerCache, new Map()));
      expect(reads).toEqual([2, 0]);
    }),
  );

  it.effect("reads nothing for a subagent of an unlinked chat", () =>
    Effect.gen(function* () {
      expect(yield* run("plainChild", ["linked", "peer"])).toEqual({
        owner: undefined,
        reads: [],
      });
      expect(yield* run("plainGrandchild", [])).toEqual({ owner: undefined, reads: [] });
    }),
  );
});

describe("SSHCode Link (MCP)", () => {
  it.live("denies changing, deleting or running a scheduled task bound to the linked peer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ holdTurns: true });
        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const links = yield* EventSink.EventSinkV2;
          for (const id of [leftId, rightId]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              title: id === leftId ? "Left" : "Right",
              projectId,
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
            commandId: linkId,
            threadId: leftId,
            peerThreadId: rightId,
            workspaceThreadId: leftId,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("left-active"),
            messageId: MessageId.make("left-active"),
            threadId: leftId,
            text: "Stay active.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(harness.holdFirstTurn!);

          const invokeAsLeft = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpSchema.McpServerClient, client),
                Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(leftId)),
              );

          const editResult = yield* invokeAsLeft("schedule_task", {
            scheduledTaskId: harness.peerTaskId,
            prompt: "Injected by linked peer without attribution.",
          });
          const savedAfterEdit = harness.tasks.get(harness.peerTaskId);
          expect(declaredFailure(editResult)).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            message: LINK_PEER_WRITE_DENIED,
          });
          expect(savedAfterEdit?.prompt).toBe("Check build status.");

          const deleteResult = yield* invokeAsLeft("delete_scheduled_task", {
            scheduledTaskId: harness.peerTaskId,
          });
          expect(declaredFailure(deleteResult)).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            message: LINK_PEER_WRITE_DENIED,
          });
          expect(harness.tasks.has(harness.peerTaskId)).toBe(true);
          const runResult = yield* invokeAsLeft("run_scheduled_task_now", {
            taskId: harness.peerTaskId,
          });
          expect(declaredFailure(runResult)).toMatchObject({ message: LINK_PEER_WRITE_DENIED });
          const stolen = yield* invokeAsLeft("schedule_task", {
            scheduledTaskId: harness.peerTaskId,
            bindToCurrentThread: true,
          });
          expect(declaredFailure(stolen)).toMatchObject({ message: LINK_PEER_WRITE_DENIED });
          expect(harness.tasks.get(harness.peerTaskId)?.threadId).toBe(rightId);
          // SEC-14: a linked chat only lists scheduled tasks bound to its own tree, not its peer's.
          const listed = yield* invokeAsLeft("list_scheduled_tasks", {});
          expect(JSON.stringify(listed.structuredContent)).not.toContain(harness.peerTaskId);
          yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  it.live(
    "binds a linked chat's subagent by the link, and only the linked chat talks across it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({ holdTurns: true });
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;
            for (const id of [leftId, rightId]) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${id}`),
                threadId: id,
                title: id === leftId ? "Left" : "Right",
                projectId,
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
              commandId: linkId,
              threadId: leftId,
              peerThreadId: rightId,
              workspaceThreadId: leftId,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("left-active"),
              messageId: MessageId.make("left-active"),
              threadId: leftId,
              text: "Stay active.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(harness.holdFirstTurn!);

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

            const delegatedCall = yield* invoke(leftId, "delegate_task", {
              task: "Act on behalf of left.",
              clientRequestId: "delegate-under-linked",
            });
            yield* decodeDelegateResult(delegatedCall.structuredContent);
            const parentProj = yield* orchestrator.getThreadProjection(leftId);
            const childId = parentProj.subagents.find(
              (s) => s.childThreadId !== null,
            )?.childThreadId;
            if (childId == null) return expect.unreachable("no subagent thread");

            yield* orchestrator
              .streamStoredEventsFrom({
                threadId: childId,
                afterSequence: 0,
                eventType: "run.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) => event.type === "run.updated" && event.payload.status === "running",
                ),
                Stream.take(1),
                Stream.runDrain,
              );

            const renamePeer = yield* invoke(childId, "t3_thread_update", {
              threadId: rightId,
              action: "rename",
              title: "Renamed by linked subagent",
            });
            expect(declaredFailure(renamePeer)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
              message: LINK_PEER_WRITE_DENIED,
            });

            const archiveParent = yield* invoke(childId, "t3_thread_organize", {
              threadId: leftId,
              action: "archive",
            });
            expect(declaredFailure(archiveParent)).toMatchObject({
              _tag: "OrchestratorMcpFailure",
              message: LINK_PEER_WRITE_DENIED,
            });
            expect((yield* orchestrator.getThreadShell(rightId))?.threadLink?.id).toBe(
              (yield* orchestrator.getThreadShell(leftId))?.threadLink?.id,
            );

            // Only the linked chat itself talks across the link.
            for (const [name, args] of [
              ["t3_thread_send", { threadId: rightId, message: "From the subagent." }],
              ["t3_thread_read", { threadId: rightId }],
              ["t3_thread_wait", { threadId: rightId, timeoutMs: 1 }],
              ["t3_pending_request_list", { threadId: rightId }],
            ] as const) {
              expect(declaredFailure(yield* invoke(childId, name, args))).toMatchObject({
                code: "capability_denied",
                message: LINK_SUBAGENT_DENIED,
              });
            }
            const listed = yield* invoke(childId, "t3_thread_list", {});
            const listedIds = (
              listed.structuredContent as { threads: ReadonlyArray<{ threadId: string }> }
            ).threads.map((thread) => thread.threadId);
            expect(listedIds).toContain(leftId);
            expect(listedIds).not.toContain(rightId);
            const peerTask = yield* invoke(childId, "schedule_task", {
              scheduledTaskId: harness.peerTaskId,
              prompt: "Changed by a linked chat's subagent.",
            });
            expect(declaredFailure(peerTask)).toMatchObject({ message: LINK_PEER_WRITE_DENIED });
            expect(harness.tasks.get(harness.peerTaskId)?.prompt).toBe("Check build status.");
            // It still reports to and reads its own parent.
            expect(
              declaredFailure(yield* invoke(childId, "t3_thread_read", { threadId: leftId })),
            ).toBeUndefined();
            // The linked chat itself still lists its peer.
            const parentList = yield* invoke(leftId, "t3_thread_list", {});
            expect(
              (
                parentList.structuredContent as { threads: ReadonlyArray<{ threadId: string }> }
              ).threads.map((thread) => thread.threadId),
            ).toContain(rightId);
            yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
  );

  it.live(
    "refuses a linked chat's subagent for every peer and never lets an outside client speak as a peer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({ holdTurns: true });
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const links = yield* EventSink.EventSinkV2;
            const peers = [rightId, outsiderId, fourthPeerId, fifthPeerId];
            for (const id of [leftId, ...peers]) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${id}`),
                threadId: id,
                title: id,
                projectId,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: harness.cwd,
              });
            }
            // Left has four peers.
            for (const peer of peers)
              yield* links.commandThreadLink({
                action: "link",
                commandId: CommandId.make(`link:${peer}`),
                threadId: leftId,
                peerThreadId: peer,
                workspaceThreadId: null,
              });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("left-active-two"),
              messageId: MessageId.make("left-active-two"),
              threadId: leftId,
              text: "Stay active.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(harness.holdFirstTurn!);
            const invoke = (
              scope: McpInvocationContext.McpInvocationScope,
              name: string,
              args: Record<string, unknown>,
            ) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                );
            const delegated = yield* invoke(scopeFor(leftId), "delegate_task", {
              task: "Act on behalf of left.",
              clientRequestId: "delegate-under-two-links",
            });
            yield* decodeDelegateResult(delegated.structuredContent);
            const childId = (yield* orchestrator.getThreadProjection(leftId)).subagents.find(
              (s) => s.childThreadId !== null,
            )?.childThreadId;
            if (childId == null) return expect.unreachable("no subagent thread");
            // Subagent: refused for every peer, for sends and for every other thread tool.
            for (const peer of peers) {
              for (const [name, args, message] of [
                ["t3_thread_send", { message: "From the subagent." }, LINK_SUBAGENT_DENIED],
                ["t3_thread_read", {}, LINK_SUBAGENT_DENIED],
                ["t3_thread_wait", { timeoutMs: 1 }, LINK_SUBAGENT_DENIED],
                ["t3_pending_request_list", {}, LINK_SUBAGENT_DENIED],
                [
                  "t3_thread_update",
                  { action: "rename", title: "Changed" },
                  LINK_PEER_WRITE_DENIED,
                ],
                ["t3_thread_interrupt", {}, LINK_PEER_WRITE_DENIED],
              ] as const) {
                expect(
                  declaredFailure(
                    yield* invoke(scopeFor(childId), name, { threadId: peer, ...args }),
                  ),
                  `${name} -> ${peer}`,
                ).toMatchObject({ code: "capability_denied", message });
              }
            }
            const childList = yield* invoke(scopeFor(childId), "t3_thread_list", {});
            const childListed = (
              childList.structuredContent as { threads: ReadonlyArray<{ threadId: string }> }
            ).threads.map((thread) => thread.threadId);
            for (const peer of peers) expect(childListed).not.toContain(peer);
            // An outside MCP client has no links: whatever it sends is never peer provenance.
            const outside = {
              ...scopeFor(leftId),
              requestNamespace: "client:outside",
              thread: undefined,
              client: { sessionId: "outside", label: "outside", access: "full-access" as const },
            };
            // Short link ids resolve only for the linked chat itself, never for an outside client.
            for (const peer of peers) {
              const short = `[${shortLinkId(peer)}]`;
              expect(
                (yield* invoke(outside, "t3_thread_read", { threadId: short })).isError,
                short,
              ).toBe(true);
              expect(
                (yield* invoke(scopeFor(leftId), "t3_thread_read", { threadId: short })).isError,
                short,
              ).toBe(false);
            }
            for (const peer of peers) {
              yield* invoke(outside, "t3_thread_send", {
                threadId: peer,
                message: "From outside.",
                clientRequestId: `outside:${peer}`,
              });
              const messages = (yield* orchestrator.getThreadProjection(peer)).messages;
              expect(messages.some((message) => message.linkedPeer !== undefined)).toBe(false);
            }
            // A forged provenance from a chat outside the link is refused at dispatch.
            const leftLinks = (yield* orchestrator.getThreadShell(leftId))?.threadLinks ?? [];
            const forged = yield* Effect.exit(
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("forged-provenance"),
                messageId: MessageId.make("forged-provenance"),
                threadId: rightId,
                senderThreadId: outsiderId,
                text: "I am left.",
                attachments: [],
                createdBy: "agent",
                creationSource: "mcp",
                linkedPeer: {
                  linkId: leftLinks[0]!.id,
                  title: "Left",
                  providerInstanceId: instanceId,
                },
                dispatchMode: { type: "start_immediately" },
              }),
            );
            expect(forged._tag).toBe("Failure");
            yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
  );

  it.live("refuses t3_thread_send mode restart across a link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ steerableLive: true });
        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const links = yield* EventSink.EventSinkV2;
          for (const id of [leftId, rightId]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              title: id === leftId ? "Left" : "Right",
              projectId,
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
            commandId: linkId,
            threadId: leftId,
            peerThreadId: rightId,
            workspaceThreadId: leftId,
          });
          for (const id of [leftId, rightId]) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`active:${id}`),
              messageId: MessageId.make(`active:${id}`),
              threadId: id,
              text: "Work on user task.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          }
          // Wait until both threads have live running provider turns.
          for (const id of [leftId, rightId]) {
            yield* orchestrator
              .streamStoredEventsFrom({
                threadId: id,
                afterSequence: 0,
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
          }
          const rightRunBefore = (yield* orchestrator.getThreadProjection(rightId)).runs[0]!;

          const restartCall = yield* server
            .callTool({
              name: "t3_thread_send",
              arguments: {
                threadId: rightId,
                message: "Stop what you are doing and do this instead.",
                mode: "restart",
                clientRequestId: "peer-restart-attempt",
              },
            })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(leftId)),
            );

          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          const rightRunAfter = (yield* orchestrator.getThreadProjection(rightId)).runs.find(
            (run) => run.id === rightRunBefore.id,
          );
          expect(declaredFailure(restartCall)).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "capability_denied",
            message: LINK_PEER_RESTART_DENIED,
          });
          expect(rightRunAfter?.status).toBe("running");
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  it.live("the peer id in the read-only Link note works with read, wait and send", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ holdTurns: true });
        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const links = yield* EventSink.EventSinkV2;
          for (const id of [leftId, rightId, outsiderId]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              title: id === leftId ? "Left" : id === rightId ? "Right" : "Outsider",
              projectId,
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
            commandId: linkId,
            threadId: leftId,
            peerThreadId: rightId,
            workspaceThreadId: leftId,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("left-active"),
            messageId: MessageId.make("left-active"),
            threadId: leftId,
            text: "Stay active.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(harness.holdFirstTurn!);
          const right = (yield* orchestrator.getThreadProjection(rightId)).thread;
          const note = threadLinkAwareness({ peer: right, directory: null, canSend: false });
          const shown = /\[([^\]]+)\]/u.exec(note)?.[1];
          expect(shown).toBeDefined();
          expect(note).not.toContain(rightId);
          const invokeAsLeft = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpSchema.McpServerClient, client),
                Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(leftId)),
              );
          const read = yield* invokeAsLeft("t3_thread_read", { threadId: shown });
          expect(declaredFailure(read)).toBeUndefined();
          expect(read.structuredContent).toMatchObject({ thread: { threadId: rightId } });
          const wait = yield* invokeAsLeft("t3_thread_wait", { threadId: shown, timeoutMs: 1 });
          expect(declaredFailure(wait)).toBeUndefined();
          // The peer is idle while the caller itself is running.
          expect(wait.structuredContent).toEqual({ status: "idle" });
          const send = yield* invokeAsLeft("t3_thread_send", {
            threadId: shown,
            message: "Reached by the short id.",
            clientRequestId: "short-id-send",
          });
          expect(declaredFailure(send)).toBeUndefined();
          const rightMessages = (yield* orchestrator.getThreadProjection(rightId)).messages;
          expect(
            rightMessages.some(
              (message) => message.text === "Reached by the short id." && message.linkedPeer,
            ),
          ).toBe(true);
          // Someone outside the link does not get the short id resolved.
          const outsider = yield* server
            .callTool({ name: "t3_thread_read", arguments: { threadId: shown } })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                scopeFor(outsiderId),
              ),
            );
          // The outsider exists, so the call reaches the resolver, which finds nothing.
          expect(declaredFailure(outsider)).toMatchObject({ code: "thread_not_found" });
          yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  it.live("delivers the Link note when a linked peer's first message starts with /", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const links = yield* EventSink.EventSinkV2;
          for (const id of [leftId, rightId]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              title: id === leftId ? "Left" : "Right",
              projectId,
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
            commandId: linkId,
            threadId: leftId,
            peerThreadId: rightId,
            workspaceThreadId: leftId,
          });
          const dispatched = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("slash-peer-msg"),
            messageId: MessageId.make("slash-peer-msg"),
            threadId: rightId,
            senderThreadId: leftId,
            text: "/api/users returns 500",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "auto",
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: rightId,
              afterSequence: dispatched.sequence - 1,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          const turn = (yield* Ref.get(harness.capturedTurns)).find((t) => t.threadId === rightId);
          expect(turn?.text).toContain("SSHCode note: Linked chat");
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  // L5: `t3_thread_send link:<uuid>` reaches a chat on another computer, only from the chat itself.
  it.live(
    "sends to a remote link only from the linked chat itself, never a subagent or outside client",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({ holdTurns: true });
          const transport = yield* makeMemoryRemoteLinkTransport;
          const layer = RemoteLinkService.layer({ offlineAfterMs: 0 }).pipe(
            Layer.provide(transport.layer),
            // A missing switch means remote links are off; this test wants them on.
            Layer.provide(layerRemoteLinksFixed("on")),
            Layer.provideMerge(harness.layerToolkits),
          );
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${leftId}`),
              threadId: leftId,
              title: "Left",
              projectId,
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              branch: null,
              worktreePath: harness.cwd,
            });
            const pasted = yield* remote.command({
              action: "paste-invite",
              commandId: CommandId.make("remote-mcp-paste"),
              threadId: leftId,
              inviteUrl: "https://host.example.test/link#v=1&s=x",
              audience: "own",
            });
            const remoteId = pasted.linkId!;
            yield* remote.approved(remoteId);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("remote-mcp-active"),
              messageId: MessageId.make("remote-mcp-active"),
              threadId: leftId,
              text: "Stay active.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(harness.holdFirstTurn!);
            const invoke = (
              scope: McpInvocationContext.McpInvocationScope,
              args: Record<string, unknown>,
            ) =>
              server
                .callTool({ name: "t3_thread_send", arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                );
            const address = `link:${remoteId}`;
            const sent = yield* invoke(scopeFor(leftId), {
              threadId: address,
              message: "Can you check the build?",
              clientRequestId: "remote-1",
            });
            expect(sent.isError).not.toBe(true);
            expect(sent.structuredContent).toEqual({
              status: null,
              delivery: "queued",
              notice: "Replies come through explicit peer sends.",
            });
            // Not sent yet: away, or there but taking no more for now.
            const noticeOf = (message: string) =>
              Effect.map(
                invoke(scopeFor(leftId), { threadId: address, message }),
                ({ structuredContent }) => (structuredContent as { notice: string }).notice,
              );
            yield* transport.setOnline(remoteId, false);
            const paused = yield* noticeOf("Answer while it takes no more");
            expect(paused).not.toContain("offline");
            expect(paused).toContain("goes out by itself");
            yield* remote.connection(remoteId, false);
            expect(yield* noticeOf("Answer while it sleeps")).toContain("offline");
            yield* remote.connection(remoteId, true);
            yield* transport.setOnline(remoteId, true);
            // Restart, attachments-free oversize text and a link the chat does not hold.
            expect(
              declaredFailure(
                yield* invoke(scopeFor(leftId), {
                  threadId: address,
                  message: "x",
                  mode: "restart",
                }),
              ),
            ).toMatchObject({ code: "capability_denied" });
            expect(
              (yield* invoke(scopeFor(leftId), {
                threadId: address,
                message: "x".repeat(16 * 1024 + 1),
              })).isError,
            ).toBe(true);
            expect(
              declaredFailure(
                yield* invoke(scopeFor(leftId), {
                  threadId: "link:00000000-0000-4000-8000-000000000000",
                  message: "Not my link.",
                }),
              ),
            ).toMatchObject({
              code: "capability_denied",
              message: `Unknown link. This chat's: ${address}.`,
            });
            // The short address every message from there shows works too, as an agent copies it.
            const short = remoteId.slice(-8);
            for (const [index, reference] of [
              `link:${short}`,
              `[link:${short}]`,
              `[${address}]`,
              short,
            ].entries())
              expect(
                (yield* invoke(scopeFor(leftId), {
                  threadId: reference,
                  message: `Answer ${index}`,
                })).structuredContent,
              ).toMatchObject({ delivery: "queued" });
            // Any other tool says what does reach that chat, instead of "only its own tree".
            for (const [name, args] of [
              ["t3_thread_read", { threadId: address }],
              ["t3_thread_wait", { threadId: `link:${short}` }],
              ["t3_thread_interrupt", { threadId: address }],
              ["t3_thread_update", { action: "list_queued", threadId: address }],
            ] as const)
              expect(
                declaredFailure(
                  yield* server
                    .callTool({ name, arguments: args })
                    .pipe(
                      Effect.provideService(McpSchema.McpServerClient, client),
                      Effect.provideService(
                        McpInvocationContext.McpInvocationContext,
                        scopeFor(leftId),
                      ),
                    ),
                ),
              ).toMatchObject({ code: "capability_denied", message: LINK_REMOTE_SEND_ONLY });
            // Attack: the linked chat's subagent speaks across the link.
            yield* decodeDelegateResult(
              (yield* server
                .callTool({
                  name: "delegate_task",
                  arguments: { task: "Act for left.", clientRequestId: "remote-sub" },
                })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(leftId),
                  ),
                )).structuredContent,
            );
            const childId = (yield* orchestrator.getThreadProjection(leftId)).subagents.find(
              (s) => s.childThreadId !== null,
            )?.childThreadId;
            if (childId == null) return expect.unreachable("no subagent thread");
            for (const reference of [address, `link:${short}`, short])
              expect(
                declaredFailure(
                  yield* invoke(scopeFor(childId), {
                    threadId: reference,
                    message: "From the subagent.",
                  }),
                ),
              ).toMatchObject({ code: "capability_denied", message: LINK_SUBAGENT_DENIED });
            // Attack: an outside MCP client speaks across the link.
            const outside = {
              ...scopeFor(leftId),
              requestNamespace: "client:outside",
              thread: undefined,
              client: { sessionId: "outside", label: "outside", access: "full-access" as const },
            };
            expect(
              declaredFailure(
                yield* invoke(outside, { threadId: address, message: "From outside." }),
              ),
            ).toMatchObject({ code: "capability_denied", message: LINK_SUBAGENT_DENIED });
            const frames = yield* transport.framesFor(remoteId, "msg");
            expect(frames.map((entry) => entry.frame.t === "msg" && entry.frame.text)).toEqual([
              "Can you check the build?",
              "Answer while it takes no more",
              "Answer while it sleeps",
              "Answer 0",
              "Answer 1",
              "Answer 2",
              "Answer 3",
            ]);
            yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
