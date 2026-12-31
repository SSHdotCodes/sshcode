import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import { DelegateTaskAnswer } from "./agentAnswers.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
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
  LINK_PEER_WRITE_DENIED,
  LINK_SUBAGENT_DENIED,
  linkPeerTitle,
  threadLinkAwareness,
} from "../orchestration-v2/ThreadLinks.ts";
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
import { resolveTaskThreadReference } from "./threadAccess.ts";

const projectId = ProjectId.make("project:link-trees");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const codexSelection = { instanceId: codexId, model: "gpt-5.4" };
const claudeSelection = { instanceId: claudeId, model: "claude-sonnet-4-6" };
const leftId = ThreadId.make("thread:link-trees-left");
const rightId = ThreadId.make("thread:link-trees-right");
const outsiderId = ThreadId.make("thread:link-trees-outsider");
const linkId = CommandId.make("link-trees-pair");
const taskTimestamp = IsoDateTime.make("2026-11-29T00:00:00.000Z");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-trees-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-trees-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const catalog: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-29T00:00:00.000Z",
    models: [
      {
        slug: codexSelection.model,
        name: codexSelection.model,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-29T00:00:00.000Z",
    models: [
      {
        slug: claudeSelection.model,
        name: claudeSelection.model,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
];

const decodeDelegateResult = Schema.decodeUnknownEffect(DelegateTaskAnswer);

const makeHarness = Effect.fnUntraced(function* (options?: { readonly holdTurns?: boolean }) {
  const cwd = yield* checkpointWorkspace("link-trees");
  const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const holdFirstTurn = options?.holdTurns ? yield* Deferred.make<void>() : undefined;
  const releaseFirstTurn = options?.holdTurns ? yield* Deferred.make<void>() : undefined;
  const codexAdapter = makeTestAdapter({
    driver: ProviderDriverKind.make("codex"),
    instanceId: codexId,
    capabilities: CodexProviderCapabilitiesV2,
    modelSelection: codexSelection,
    capturedTurns,
    responseByRunOrdinal: {},
    ...(holdFirstTurn === undefined || releaseFirstTurn === undefined
      ? {}
      : { holdFirstTurn, releaseFirstTurn }),
  });
  const claudeAdapter = makeTestAdapter({
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: claudeId,
    capabilities: ClaudeProviderCapabilitiesV2,
    modelSelection: claudeSelection,
    capturedTurns,
    responseByRunOrdinal: {},
  });
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([codexAdapter, claudeAdapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-trees", runtimePolicyOverride: { cwd } },
    layerRegistry,
    { runEffectWorker: true },
  );
  const layerSettings = ServerSettings.layerTest({ defaultModelSelection: codexSelection });
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(layerSettings),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );

  const tasks = new Map<ScheduledTaskId, ScheduledTask>();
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

  const searchResult: Effect.Success<ReturnType<ThreadSearch.ThreadSearch["Service"]["said"]>> = {
    matches: [
      {
        threadId: leftId,
        projectId,
        source: "user",
        by: "user",
        snippet: "left match",
        messageCreatedAt: taskTimestamp,
        title: "Left",
      },
      {
        threadId: rightId,
        projectId,
        source: "user",
        by: "user",
        snippet: "peer secret snippet",
        messageCreatedAt: taskTimestamp,
        title: "Right",
      },
    ],
  };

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
    Layer.provide(
      Layer.mock(ThreadSearch.ThreadSearch)({
        said: () => Effect.succeed(searchResult),
      }),
    ),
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
                title: "Link R3",
                workspaceRoot: cwd,
                defaultModelSelection: codexSelection,
                scripts: [],
                createdAt: taskTimestamp,
                updatedAt: taskTimestamp,
                deletedAt: null,
              })
            : Effect.succeedNone,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-link-trees-" })),
    Layer.provide(NodeServices.layer),
  );

  return { cwd, capturedTurns, tasks, holdFirstTurn, releaseFirstTurn, layerToolkits };
});

function scopeFor(threadId: ThreadId): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("environment:link-trees"),
    requestNamespace: `session:${threadId}`,
    thread: { threadId, providerSessionId: `ps:${threadId}`, providerInstanceId: codexId },
    client: undefined,
    capabilities: new Set(["orchestration", "worktree", "pull-requests", "preview"]),
    issuedAt: 0,
  };
}

describe("SSHCode Link: both subagent trees", () => {
  it.live("treats the peer's subagent tree as the peer", () =>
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
              modelSelection: codexSelection,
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
              text: "Stay active.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          }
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

          // Spawn one subagent under each linked chat.
          yield* decodeDelegateResult(
            (yield* invoke(leftId, "delegate_task", {
              task: "Left subagent.",
              clientRequestId: "trees-left-sub",
            })).structuredContent,
          );
          yield* decodeDelegateResult(
            (yield* invoke(rightId, "delegate_task", {
              task: "Right subagent.",
              clientRequestId: "trees-right-sub",
            })).structuredContent,
          );

          const leftChildId = (yield* orchestrator.getThreadProjection(leftId)).subagents.find(
            (s) => s.childThreadId !== null,
          )?.childThreadId;
          const rightChildId = (yield* orchestrator.getThreadProjection(rightId)).subagents.find(
            (s) => s.childThreadId !== null,
          )?.childThreadId;
          if (leftChildId == null || rightChildId == null)
            return expect.unreachable("missing subagent");

          for (const id of [leftChildId, rightChildId]) {
            yield* orchestrator
              .streamStoredEventsFrom({
                threadId: id,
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
          }

          // Seed a scheduled task bound to right's subagent.
          const peerChildTaskId = ScheduledTaskId.make("scheduled-task:peer-child");
          harness.tasks.set(peerChildTaskId, {
            id: peerChildTaskId,
            title: "Peer subagent task",
            prompt: "Original prompt.",
            enabled: true,
            schedule: { type: "interval", everyMs: 3_600_000 },
            projectId,
            threadId: rightChildId,
            workspaceStrategy: { type: "root" },
            modelSelection: codexSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
            createdAt: taskTimestamp,
            updatedAt: taskTimestamp,
            nextRunAt: taskTimestamp,
            lastRunAt: null,
            lastRunStatus: "never",
            lastRunError: null,
            runCount: 0,
          });

          // Left must not rename, archive, send raw/restart to, or edit tasks of Right's subagent.
          const renameRightChild = yield* invoke(leftId, "t3_thread_update", {
            threadId: rightChildId,
            action: "rename",
            title: "Hijacked peer subagent",
          });
          const editPeerChildTask = yield* invoke(leftId, "schedule_task", {
            scheduledTaskId: peerChildTaskId,
            prompt: "Injected into peer subagent task.",
          });
          const subReadPeerSub = yield* invoke(leftChildId, "t3_thread_read", {
            threadId: rightChildId,
          });
          const subSendPeerSub = yield* invoke(leftChildId, "t3_thread_send", {
            threadId: rightChildId,
            message: "Unattributed cross-tree message.",
          });

          // The linked chat itself may read the other side's subagents, but sends only to the peer.
          const leftReadsPeerSub = yield* invoke(leftId, "t3_thread_read", {
            threadId: rightChildId,
          });
          const leftSendsPeerSub = yield* invoke(leftId, "t3_thread_send", {
            threadId: rightChildId,
            message: "Around the peer.",
          });
          const interruptPeerSub = yield* invoke(leftId, "t3_thread_interrupt", {
            threadId: rightChildId,
          });
          const subList = yield* invoke(leftChildId, "t3_thread_list", {});
          const subListed = (
            subList.structuredContent as { threads: ReadonlyArray<{ threadId: string }> }
          ).threads.map((thread) => thread.threadId);

          yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);

          expect(declaredFailure(leftReadsPeerSub)).toBeUndefined();
          for (const refused of [leftSendsPeerSub, interruptPeerSub])
            expect(declaredFailure(refused)).toMatchObject({
              code: "capability_denied",
              message: LINK_PEER_WRITE_DENIED,
            });
          expect(subListed).toContain(leftId);
          expect(subListed).not.toContain(rightId);
          expect(subListed).not.toContain(rightChildId);
          expect(declaredFailure(renameRightChild)).toMatchObject({
            code: "capability_denied",
            message: LINK_PEER_WRITE_DENIED,
          });
          expect(declaredFailure(editPeerChildTask)).toMatchObject({
            code: "capability_denied",
            message: LINK_PEER_WRITE_DENIED,
          });
          expect(declaredFailure(subReadPeerSub)).toMatchObject({
            code: "capability_denied",
            message: LINK_SUBAGENT_DENIED,
          });
          expect(declaredFailure(subSendPeerSub)).toMatchObject({
            code: "capability_denied",
            message: LINK_SUBAGENT_DENIED,
          });
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  it.live("t3_thread_search hides the linked peer from a linked chat's subagent", () =>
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
              modelSelection: codexSelection,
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
            commandId: CommandId.make("active:left"),
            messageId: MessageId.make("active:left"),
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

          yield* decodeDelegateResult(
            (yield* invoke(leftId, "delegate_task", {
              task: "Search threads.",
              clientRequestId: "trees-search-sub",
            })).structuredContent,
          );
          const childId = (yield* orchestrator.getThreadProjection(leftId)).subagents.find(
            (s) => s.childThreadId !== null,
          )?.childThreadId;
          if (childId == null) return expect.unreachable("missing subagent");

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

          const searched = yield* invoke(childId, "t3_thread_search", { query: "secret" });
          const matchIds = (
            searched.structuredContent as { matches: ReadonlyArray<{ threadId: string }> }
          ).matches.map((match) => match.threadId);
          yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
          expect(matchIds).not.toContain(rightId);
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  it.live("delivers the Link note once to a new provider session", () =>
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
              modelSelection: codexSelection,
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
          // First turn on Codex delivers and receipts awareness.
          const first = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("right-codex-1"),
            messageId: MessageId.make("right-codex-1"),
            threadId: rightId,
            text: "First turn on Codex.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: rightId,
              afterSequence: first.sequence - 1,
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

          // Switch Right to Claude (new native session) and send a turn.
          const second = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("right-claude-2"),
            messageId: MessageId.make("right-claude-2"),
            threadId: rightId,
            text: "Second turn on Claude.",
            attachments: [],
            modelSelection: claudeSelection,
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: rightId,
              afterSequence: second.sequence - 1,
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

          const claudeTurn = (yield* Ref.get(harness.capturedTurns)).find(
            (turn) => turn.threadId === rightId && turn.modelSelection.instanceId === claudeId,
          );
          expect(claudeTurn?.text).toContain("SSHCode note: Linked chat");

          // A later turn on the same new session gets nothing extra.
          const third = yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("right-claude-3"),
            messageId: MessageId.make("right-claude-3"),
            threadId: rightId,
            text: "Third turn on Claude.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: rightId,
              afterSequence: third.sequence - 1,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          const thirdTurn = (yield* Ref.get(harness.capturedTurns)).findLast(
            (turn) => turn.threadId === rightId,
          );
          expect(thirdTurn?.text).toBe("Third turn on Claude.");
        }).pipe(Effect.provide(harness.layerToolkits));
      }),
    ),
  );

  it.effect("resolveTaskThreadReference reads no caller shell while nothing is linked", () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thread:unlinked-parent");
      const shellReads: string[] = [];
      const fakeThreads = {
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => {
            shellReads.push(threadId);
            return null as OrchestrationV2ThreadShell | null;
          }),
        getOwnSubagentIds: () => Effect.succeed([]),
        mayHaveThreadLink: () => Effect.succeed(false),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];

      yield* resolveTaskThreadReference(fakeThreads, parentId, "t99");
      // Calling getThreadShell("t99") is expected; reading parentId when no chat is linked is extra.
      expect(shellReads).toEqual(["t99"]);
    }),
  );

  it("linkPeerTitle strips leading combining marks separated by spaces", () => {
    expect(linkPeerTitle("\u0336 \u0336hello").startsWith("\u0336")).toBe(false);
  });

  it.live(
    "an outsider cannot resolve a linked peer's short id, and a linked subagent still sends to its parent",
    () =>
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
                title: id,
                projectId,
                modelSelection: codexSelection,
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
              commandId: CommandId.make("active:left"),
              messageId: MessageId.make("active:left"),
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

            const right = (yield* orchestrator.getThreadProjection(rightId)).thread;
            const note = threadLinkAwareness({ peer: right, directory: null, canSend: false });
            const shown = /\[([^\]]+)\]/u.exec(note)?.[1];
            expect(shown).toBeDefined();

            // Real existing outsider thread gets thread_not_found on the peer's short id (not caller-not-found).
            const outsiderRead = yield* invoke(outsiderId, "t3_thread_read", { threadId: shown });
            expect(declaredFailure(outsiderRead)).toMatchObject({
              code: "thread_not_found",
              message: expect.stringContaining(shown!),
            });

            // Linked subagent can still report to its own parent via t3_thread_send with its own senderThreadId.
            yield* decodeDelegateResult(
              (yield* invoke(leftId, "delegate_task", {
                task: "Report back.",
                clientRequestId: "trees-report-parent",
              })).structuredContent,
            );
            const childId = (yield* orchestrator.getThreadProjection(leftId)).subagents.find(
              (s) => s.childThreadId !== null,
            )?.childThreadId;
            if (childId == null) return expect.unreachable("missing subagent");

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

            const reportCall = yield* invoke(childId, "t3_thread_send", {
              threadId: leftId,
              message: "Progress report from child.",
              mode: "queue",
              clientRequestId: "trees-child-report",
            });
            expect(declaredFailure(reportCall)).toBeUndefined();
            const leftMessages = (yield* orchestrator.getThreadProjection(leftId)).messages;
            const report = leftMessages.find(
              (message) => message.text === "Progress report from child.",
            );
            expect(report?.senderThreadId).toBe(childId);
            expect(report?.linkedPeer).toBeUndefined();

            yield* Deferred.succeed(harness.releaseFirstTurn!, undefined);
          }).pipe(Effect.provide(harness.layerToolkits));
        }),
      ),
  );
});
