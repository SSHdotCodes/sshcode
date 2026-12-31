// @effect-diagnostics nodeBuiltinImport:off -- temp folder fixtures and realpath checks in tests.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  LINK_LIMITS,
  type LinkFileFrame,
  type LinkFrame,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import { DelegateTaskAnswer } from "./agentAnswers.ts";
import * as ServerConfig from "../config.ts";
import { LINK_FILE_DENIED_MESSAGE, makeLinkFileSeam } from "../link/LinkFiles.ts";
import { layerFixed as layerRemoteLinksFixed } from "../link/RemoteLinksSwitch.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RemoteLinkService from "../orchestration-v2/RemoteLinkService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadLinkFiles from "../orchestration-v2/ThreadLinkFiles.ts";
import {
  isLinkWorkTool,
  LINK_SUBAGENT_DENIED,
  prepareThreadLinkAwareness,
} from "../orchestration-v2/ThreadLinks.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import { makeMemoryRemoteLinkTransport } from "../orchestration-v2/testkit/RemoteLinkTransport.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LinkFolderReader from "../workspace/LinkFolderReader.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { remoteLinkFileAccessForThread } from "./AgentToolPolicy.ts";

const projectId = ProjectId.make("project:l7a-mcp");
const noFolderProjectId = ProjectId.make("project:l7a-no-folder");
const instanceId = ProviderInstanceId.make("codex");
const selection = { instanceId, model: "gpt-5.4" };
const hostThreadId = ThreadId.make("thread:l7a-host");
const peerThreadId = ThreadId.make("thread:l7a-peer");
const scratchPeerThreadId = ThreadId.make("thread:l7a-scratch-peer");
const unlinkedThreadId = ThreadId.make("thread:l7a-unlinked");
const decodeDelegateResult = Schema.decodeUnknownEffect(DelegateTaskAnswer);
const timestamp = IsoDateTime.make("2026-11-29T00:00:00.000Z");
const LINK_PENDING_APPROVAL_MESSAGE = "The other computer has not approved this link yet.";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "l7a-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "l7a-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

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

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env:l7a-mcp"),
  requestNamespace: `provider-session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider-session:${threadId}`,
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const resultText = (result: McpSchema.CallToolResult) => {
  const block = result.content[0];
  return block?.type === "text" ? block.text : "";
};

const makeTempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.makeTempDirectoryScoped({ prefix: "t3-l7a-int-" });
  return yield* Effect.promise(() => NodeFSP.realpath(raw));
});

const writeFileIn = (dir: string, relative: string, content: string) =>
  Effect.promise(async () => {
    const full = NodePath.join(dir, relative);
    await NodeFSP.mkdir(NodePath.dirname(full), { recursive: true });
    await NodeFSP.writeFile(full, content, "utf8");
  });

const makeHarness = Effect.fnUntraced(function* () {
  const cwd = yield* checkpointWorkspace("l7a-mcp");
  const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const holdFirstTurn = yield* Deferred.make<void>();
  const releaseFirstTurn = yield* Deferred.make<void>();
  const adapter = makeTestAdapter({
    driver: ProviderDriverKind.make("codex"),
    instanceId,
    capabilities: CodexProviderCapabilitiesV2,
    modelSelection: selection,
    capturedTurns,
    responseByRunOrdinal: {},
    holdFirstTurn,
    releaseFirstTurn,
  });
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "l7a-mcp", runtimePolicyOverride: { cwd } },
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
  const layerReader = LinkFolderReader.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(NodeServices.layer),
  );
  const layerToolkits = McpHttpServer.layerOrchestratorToolkit.pipe(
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
    Layer.provide(
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [] }),
      }),
    ),
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(layerReader),
    Layer.provide(layerRegistry),
    Layer.provide(ProviderRegistryMock.layer(catalog)),
    Layer.provide(layerSettings),
    Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined })),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          id === projectId
            ? Effect.succeedSome({
                id,
                title: "L7a MCP",
                workspaceRoot: cwd,
                defaultModelSelection: selection,
                scripts: [],
                createdAt: timestamp,
                updatedAt: timestamp,
                deletedAt: null,
              })
            : Effect.succeedNone,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-l7a-cfg-" })),
    Layer.provide(NodeServices.layer),
  );
  return { cwd, holdFirstTurn, releaseFirstTurn, layerToolkits };
});

describe("t3_link_files MCP integration (L7a, §5.3, §5.4, §8.1-8.6, §11, §13)", () => {
  it.live(
    "remote read/list/search round trip with real LinkFolderReader, policy Off mid-link without reconnect, stored folder after owning chat moves, pending/ended/require refusals, and access control",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const transport = yield* makeMemoryRemoteLinkTransport;
          const layer = RemoteLinkService.layer().pipe(
            Layer.provide(transport.layer),
            // A missing switch means remote links are off; this test wants them on.
            Layer.provide(layerRemoteLinksFixed("on")),
            Layer.provideMerge(harness.layerToolkits),
            Layer.provideMerge(ThreadLinkFiles.layer),
          );
          const folderOriginal = yield* makeTempDir;
          const folderMoved = yield* makeTempDir;
          yield* writeFileIn(folderOriginal, "src/app.ts", "export const greeting = 'hello';\n");
          yield* writeFileIn(folderOriginal, ".env", "API_KEY=super-secret\n");
          yield* writeFileIn(folderMoved, "moved-only.txt", "only in new folder\n");

          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const remote = yield* RemoteLinkService.RemoteLinkService;
            const sink = yield* EventSink.EventSinkV2;
            const files = yield* ThreadLinkFiles.ThreadLinkFiles;
            const catalogChanges = yield* Queue.unbounded<ReadonlyArray<ThreadId>>();
            yield* files.toolListChanges.pipe(
              Stream.runForEach((ids) => Queue.offer(catalogChanges, ids)),
              Effect.forkScoped({ startImmediately: true }),
            );
            const reader = yield* LinkFolderReader.LinkFolderReader;

            // Wire the real answering side (LinkFiles + LinkFolderReader) behind L5's in-memory transport.
            const answeringSeam = makeLinkFileSeam({
              reader,
              resolveFolder: (id) => remote.resolveSharedFolder(id),
            });
            yield* transport.setFileRequestHandler((id, request) =>
              answeringSeam.onFileRequest(id, {
                t: "file",
                id: "mem-1",
                ...request,
              } as LinkFileFrame),
            );

            for (const [id, title, dir] of [
              [hostThreadId, "Host Chat", folderOriginal],
              [unlinkedThreadId, "Unlinked Chat", folderOriginal],
            ] as const) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${id}`),
                threadId: id,
                title,
                projectId,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: dir,
              });
            }

            // Start a live run on hostThreadId so caller is active.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("run:host"),
              messageId: MessageId.make("run:host"),
              threadId: hostThreadId,
              text: "Hold active.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(harness.holdFirstTurn);

            const callFiles = (
              scope: McpInvocationContext.McpInvocationScope,
              args: Record<string, unknown>,
            ) =>
              server
                .callTool({ name: "t3_link_files", arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                );

            // 1. Negative test: unlinked chat is refused.
            const unlinkedRes = yield* callFiles(scopeFor(unlinkedThreadId), { op: "list" });
            expect(declaredFailure(unlinkedRes)).toBeDefined();
            expect(files.toolListed(unlinkedThreadId)).toBe(false);

            // 2. Negative test: outside MCP client is refused.
            const outsideScope: McpInvocationContext.McpInvocationScope = {
              ...scopeFor(hostThreadId),
              requestNamespace: "client:outside",
              thread: undefined,
              client: { sessionId: "outside", label: "outside", access: "full-access" },
            };
            expect(declaredFailure(yield* callFiles(outsideScope, { op: "list" }))).toMatchObject({
              code: "capability_denied",
              message: LINK_SUBAGENT_DENIED,
            });

            // 3. Create invite -> pending link (not yet approved).
            const invite = yield* remote.command({
              action: "create-invite",
              commandId: CommandId.make("l7a-invite"),
              threadId: hostThreadId,
              audience: "own",
            });
            const linkId = invite.linkId!;
            yield* remote.requested({ linkId, matchCode: "4821" });
            yield* remote.received(linkId, {
              t: "facts",
              rev: 1,
              name: "Peer Box",
              working: false,
              folder: { label: "peer-repo", access: "write" },
            } as LinkFrame);

            // Pending link gets the one denial sentence on both asking and answering sides.
            expect(files.toolListed(hostThreadId)).toBe(false);
            expect(
              declaredFailure(yield* callFiles(scopeFor(hostThreadId), { op: "list" })),
            ).toMatchObject({
              code: "capability_denied",
              message: LINK_FILE_DENIED_MESSAGE,
            });
            expect(
              yield* answeringSeam.onFileRequest(linkId, {
                t: "file",
                id: "f-pending",
                op: "list",
                args: { depth: 1 },
              }),
            ).toEqual({ ok: false, error: "policy" });

            // 4. Approve link -> fixes folderOriginal realpath at approval (§8.2)!
            yield* remote.command({
              action: "approve",
              commandId: CommandId.make("l7a-approve"),
              threadId: hostThreadId,
              linkId,
            });

            // Round trips: list, read, search (omitting `link` because there is exactly one link).
            expect(yield* Queue.take(catalogChanges)).toEqual([hostThreadId]);
            expect(files.toolListed(hostThreadId)).toBe(true);
            const thread = (yield* sink.readLinkThread(hostThreadId))!;
            const linkAwareness = (providerInstanceId: ProviderInstanceId) =>
              Effect.gen(function* () {
                const fileAccess = yield* remoteLinkFileAccessForThread(
                  thread.id,
                  providerInstanceId,
                );
                return (yield* prepareThreadLinkAwareness(
                  thread,
                  { getThread: () => Effect.die("remote peers do not have a local thread") },
                  thread.activeProviderThreadId!,
                  fileAccess,
                ))[0]!.text;
              });
            expect(yield* linkAwareness(instanceId)).toContain("Edit files: t3_link_files.");
            for (const id of ["antigravity", "antigravity_pro"]) {
              const agy = ProviderInstanceId.make(id);
              const aware = yield* linkAwareness(agy);
              expect(aware).toContain("t3_thread_send");
              expect(aware).not.toContain("t3_link_files");
              const scope = scopeFor(hostThreadId);
              const refused = yield* callFiles(
                { ...scope, thread: { ...scope.thread!, providerInstanceId: agy } },
                { op: "list" },
              );
              expect(refused.isError).toBe(true);
              expect(resultText(refused)).toContain("unavailable in Antigravity");
            }
            const listed = yield* callFiles(scopeFor(hostThreadId), { op: "list", depth: 2 });
            expect(listed.isError).not.toBe(true);
            expect(resultText(listed)).toContain("src/");
            expect(resultText(listed)).toContain("src/app.ts");
            expect(resultText(listed)).not.toContain(".env");

            const readRes = yield* callFiles(scopeFor(hostThreadId), {
              op: "read",
              path: "src/app.ts",
            });
            expect(readRes.isError).not.toBe(true);
            expect(resultText(readRes)).toMatch(
              /^“Peer Box” \(another computer\) · src\/app\.ts · lines 1 to 1 of 1 · version [0-9a-f]{32}\nexport const greeting = 'hello';\n$/u,
            );

            const searchRes = yield* callFiles(scopeFor(hostThreadId), {
              op: "search",
              query: "greeting",
            });
            expect(searchRes.isError).not.toBe(true);
            expect(resultText(searchRes)).toBe("src/app.ts:1: export const greeting = 'hello';");

            const readFrame = answeringSeam.onFileRequest;
            yield* transport.setFileRequestHandler((id, request) =>
              request.op === "write"
                ? Effect.succeed({
                    ok: true as const,
                    result: { version: request.args.delete === true ? null : "a".repeat(32) },
                  })
                : readFrame(id, { t: "file", id: "f-fixture", ...request }),
            );
            const created = yield* callFiles(scopeFor(hostThreadId), {
              op: "write",
              path: "src/peer-edit.ts",
              baseVersion: null,
              content: "fixture text",
            });
            expect(resultText(created)).toBe(`Written. Version ${"a".repeat(32)}`);
            const deleted = yield* callFiles(scopeFor(hostThreadId), {
              op: "delete",
              path: "src/peer-edit.ts",
              baseVersion: "a".repeat(32),
            });
            expect(resultText(deleted)).toBe("Deleted.");
            const sent = yield* Ref.get(transport.fileRequests);
            expect(sent.slice(-2).map(({ request }) => request)).toEqual([
              {
                op: "write",
                args: { path: "src/peer-edit.ts", baseVersion: null, content: "fixture text" },
              },
              {
                op: "write",
                args: { path: "src/peer-edit.ts", baseVersion: "a".repeat(32), delete: true },
              },
            ]);

            // Writes follow the calling chat's mode, like its local edits; reads still work.
            for (const [command, message] of [
              [
                { type: "thread.interaction-mode.set", interactionMode: "plan" },
                "Edits are off in plan mode.",
              ],
              [
                { type: "thread.runtime-mode.set", runtimeMode: "approval-required" },
                "Edits are off in read-only mode.",
              ],
            ] as const) {
              yield* orchestrator.dispatch({
                ...command,
                commandId: CommandId.make(`mode:${command.type}`),
                threadId: hostThreadId,
              });
              for (const args of [
                { op: "write", path: "src/plan.ts", baseVersion: null, content: "x" },
                { op: "delete", path: "src/app.ts", baseVersion: "a".repeat(32) },
              ]) {
                expect(
                  declaredFailure(yield* callFiles(scopeFor(hostThreadId), args)),
                ).toMatchObject({ code: "capability_denied", message });
              }
              const stillReads = yield* callFiles(scopeFor(hostThreadId), {
                op: "read",
                path: "src/app.ts",
              });
              expect(stillReads.isError).not.toBe(true);
              yield* orchestrator.dispatch(
                command.type === "thread.interaction-mode.set"
                  ? {
                      type: command.type,
                      commandId: CommandId.make("mode:default"),
                      threadId: hostThreadId,
                      interactionMode: "default",
                    }
                  : {
                      type: command.type,
                      commandId: CommandId.make("mode:full"),
                      threadId: hostThreadId,
                      runtimeMode: "full-access",
                    },
              );
            }
            const writes = (requests: typeof sent) =>
              requests.filter(({ request }) => request.op === "write").length;
            expect(writes(yield* Ref.get(transport.fileRequests))).toBe(writes(sent));

            // Reading secret `.env` returns the single denial sentence without leaking host path.
            const envRes = yield* callFiles(scopeFor(hostThreadId), { op: "read", path: ".env" });
            expect(declaredFailure(envRes)).toMatchObject({
              code: "capability_denied",
              message: LINK_FILE_DENIED_MESSAGE,
            });
            expect(resultText(envRes)).not.toContain(folderOriginal);

            // lineCount 2001 refused.
            expect(
              declaredFailure(
                yield* callFiles(scopeFor(hostThreadId), {
                  op: "read",
                  path: "src/app.ts",
                  lineCount: 2001,
                }),
              ),
            ).toMatchObject({ code: "invalid_request" });

            // 5. Stored folder is used after owning chat moves to another folder (§8.2).
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("move-folder"),
              threadId: hostThreadId,
              worktreePath: folderMoved,
              expectedWorktreePath: folderOriginal,
            });
            const afterMoveOld = yield* callFiles(scopeFor(hostThreadId), {
              op: "read",
              path: "src/app.ts",
            });
            expect(afterMoveOld.isError).not.toBe(true);
            expect(resultText(afterMoveOld)).toContain("export const greeting = 'hello';");
            const afterMoveNew = yield* callFiles(scopeFor(hostThreadId), {
              op: "read",
              path: "moved-only.txt",
            });
            expect(declaredFailure(afterMoveNew)).toMatchObject({
              code: "capability_denied",
              message: LINK_FILE_DENIED_MESSAGE,
            });

            // A wrong link id names the right one, and the chat list carries the same address.
            const wrongLink = declaredFailure(
              yield* callFiles(scopeFor(hostThreadId), { op: "list", link: "unknown" }),
            );
            expect(wrongLink).toMatchObject({ code: "invalid_request" });
            const chats = yield* server
              .callTool({ name: "t3_thread_list", arguments: {} })
              .pipe(
                Effect.provideService(McpSchema.McpServerClient, client),
                Effect.provideService(
                  McpInvocationContext.McpInvocationContext,
                  scopeFor(hostThreadId),
                ),
              );
            const linkedChats = (
              chats.structuredContent as { linkedChats?: ReadonlyArray<{ threadId: string }> }
            ).linkedChats;
            expect(linkedChats).toHaveLength(1);
            expect(wrongLink?.message).toBe(
              `Unknown link. This chat's: ${linkedChats![0]!.threadId}.`,
            );

            // 6. Negative test: subagent of the linked chat is refused.
            yield* decodeDelegateResult(
              (yield* server
                .callTool({
                  name: "delegate_task",
                  arguments: { task: "Subagent task", clientRequestId: "l7a-sub" },
                })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(hostThreadId),
                  ),
                )).structuredContent,
            );
            const subagentId = (yield* orchestrator.getThreadProjection(
              hostThreadId,
            )).subagents.find((s) => s.childThreadId !== null)?.childThreadId;
            if (subagentId == null) return expect.unreachable("missing subagent");
            expect(
              declaredFailure(yield* callFiles(scopeFor(subagentId), { op: "list" })),
            ).toMatchObject({
              code: "capability_denied",
              message: LINK_SUBAGENT_DENIED,
            });

            // 7. Policy switched to Off mid-link refuses next op without reconnect.
            yield* remote.command({
              action: "set-policy",
              commandId: CommandId.make("l7a-policy-off"),
              threadId: hostThreadId,
              linkId,
              folder: "off",
            });
            const afterPolicyOff = yield* callFiles(scopeFor(hostThreadId), {
              op: "read",
              path: "src/app.ts",
            });
            expect(declaredFailure(afterPolicyOff)).toMatchObject({
              code: "capability_denied",
              message: LINK_FILE_DENIED_MESSAGE,
            });

            // When the peer changes Write to Read and then Off, our catalog follows both changes.
            yield* remote.command({
              action: "set-policy",
              commandId: CommandId.make("l7a-policy-on"),
              threadId: hostThreadId,
              linkId,
              folder: "read",
            });
            yield* remote.received(linkId, {
              t: "facts",
              rev: 2,
              name: "Peer Box",
              working: false,
              folder: { label: "peer-repo", access: "read" },
            } as LinkFrame);
            expect(yield* Queue.take(catalogChanges)).toEqual([hostThreadId]);
            expect(files.toolListed(hostThreadId)).toBe(true);
            expect(yield* linkAwareness(instanceId)).toContain("Read files: t3_link_files.");
            yield* remote.received(linkId, {
              t: "facts",
              rev: 3,
              name: "Peer Box",
              working: false,
            } as LinkFrame);
            expect(yield* Queue.take(catalogChanges)).toEqual([hostThreadId]);
            expect(files.toolListed(hostThreadId)).toBe(false);
            expect(yield* linkAwareness(instanceId)).not.toContain("t3_link_files");
            const beforeCount = (yield* Ref.get(transport.fileRequests)).length;
            const peerOffRes = yield* callFiles(scopeFor(hostThreadId), { op: "list" });
            expect(declaredFailure(peerOffRes)).toMatchObject({
              code: "capability_denied",
              message: LINK_FILE_DENIED_MESSAGE,
            });
            expect((yield* Ref.get(transport.fileRequests)).length).toBe(beforeCount);

            // Re-enable peer folder in facts, then flip require encryption to `on` -> refused with encryption sentence.
            yield* remote.received(linkId, {
              t: "facts",
              rev: 4,
              name: "Peer Box",
              working: false,
              folder: { label: "peer-repo", access: "read" },
            } as LinkFrame);
            expect(yield* Queue.take(catalogChanges)).toEqual([hostThreadId]);
            expect(files.toolListed(hostThreadId)).toBe(true);
            yield* Ref.set(transport.require, "on");
            const reqRes = yield* callFiles(scopeFor(hostThreadId), { op: "list" });
            expect(declaredFailure(reqRes)).toMatchObject({
              code: "capability_denied",
              message:
                "This computer requires end-to-end encryption, so links to other computers are off.",
            });
            expect(yield* Queue.take(catalogChanges)).toEqual([hostThreadId]);
            expect(files.toolListed(hostThreadId)).toBe(false);

            // Ended link (from require on) still refuses on both sides even after require turns back off.
            yield* Ref.set(transport.require, "off");
            expect(
              yield* answeringSeam.onFileRequest(linkId, {
                t: "file",
                id: "f-ended",
                op: "list",
                args: { depth: 1 },
              }),
            ).toEqual({ ok: false, error: "policy" });
            expect(
              declaredFailure(yield* callFiles(scopeFor(hostThreadId), { op: "list" })),
            ).toMatchObject({
              code: "capability_denied",
              message: LINK_FILE_DENIED_MESSAGE,
            });

            // 8. Dialer side symmetry: paste-invite -> approved fixes dialer's folder at approval,
            // serves after chat moves, and refuses under require = "locked".
            const dialerFolder = yield* makeTempDir;
            const dialerMoved = yield* makeTempDir;
            yield* writeFileIn(dialerFolder, "dialer.md", "dialer content\n");
            yield* writeFileIn(dialerMoved, "other.md", "moved\n");
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("set-dialer-folder"),
              threadId: hostThreadId,
              worktreePath: dialerFolder,
              expectedWorktreePath: folderMoved,
            });
            const pasted = yield* remote.command({
              action: "paste-invite",
              commandId: CommandId.make("l7a-dialer-paste"),
              threadId: hostThreadId,
              inviteUrl: "https://host.example.test/link#v=1&s=dialer-secret",
              audience: "own",
            });
            const dialerLinkId = pasted.linkId!;
            const beforePendingRequests = (yield* Ref.get(transport.fileRequests)).length;
            for (const args of [
              // The chat's other link has ended, so there is only this one to mean.
              { op: "list" },
              { op: "list", link: dialerLinkId },
              { op: "read", link: dialerLinkId, path: "dialer.md" },
              { op: "search", link: dialerLinkId, query: "dialer" },
              {
                op: "write",
                link: dialerLinkId,
                path: "pending.txt",
                baseVersion: null,
                content: "must not leave this computer",
              },
              {
                op: "delete",
                link: dialerLinkId,
                path: "dialer.md",
                baseVersion: "a".repeat(32),
              },
            ] as const) {
              expect(declaredFailure(yield* callFiles(scopeFor(hostThreadId), args))).toMatchObject(
                { message: LINK_PENDING_APPROVAL_MESSAGE },
              );
            }
            expect((yield* Ref.get(transport.fileRequests)).length).toBe(beforePendingRequests);
            yield* remote.received(dialerLinkId, {
              t: "facts",
              rev: 1,
              name: "Remote Host",
              working: false,
              folder: { label: "host-repo", access: "read" },
            } as LinkFrame);
            yield* remote.approved(dialerLinkId);
            expect(yield* Queue.take(catalogChanges)).toEqual([hostThreadId]);
            expect(files.toolListed(hostThreadId)).toBe(true);
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("move-dialer-folder"),
              threadId: hostThreadId,
              worktreePath: dialerMoved,
              expectedWorktreePath: dialerFolder,
            });
            const dialerRead = yield* callFiles(scopeFor(hostThreadId), {
              op: "read",
              link: `link:${dialerLinkId}`,
              path: "dialer.md",
            });
            expect(dialerRead.isError).not.toBe(true);
            expect(resultText(dialerRead)).toContain("dialer content");
            expect(
              declaredFailure(
                yield* callFiles(scopeFor(hostThreadId), {
                  op: "read",
                  link: dialerLinkId,
                  path: "other.md",
                }),
              ),
            ).toMatchObject({ code: "capability_denied", message: LINK_FILE_DENIED_MESSAGE });

            // Require = "locked" also refuses with the encryption sentence.
            yield* Ref.set(transport.require, "locked");
            expect(
              declaredFailure(
                yield* callFiles(scopeFor(hostThreadId), {
                  op: "list",
                  link: dialerLinkId,
                }),
              ),
            ).toMatchObject({
              code: "capability_denied",
              message:
                "This computer requires end-to-end encryption, so links to other computers are off.",
            });

            yield* Deferred.succeed(harness.releaseFirstTurn, undefined);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "local link returns pointer line (with and without folder) without reading disk, and missing RemoteLinkService returns the unavailable sentence",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          const peerDir = yield* makeTempDir;
          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const sink = yield* EventSink.EventSinkV2;

            for (const [id, title, pid, dir] of [
              [hostThreadId, "Left", projectId, harness.cwd],
              [peerThreadId, "Right Peer", projectId, peerDir],
              [scratchPeerThreadId, "Scratch Peer", noFolderProjectId, null],
            ] as const) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${id}`),
                threadId: id,
                title,
                projectId: pid,
                modelSelection: selection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "user",
                creationSource: "web",
                branch: null,
                worktreePath: dir,
              });
            }

            yield* sink.commandThreadLink({
              action: "link",
              commandId: CommandId.make("local-link-1"),
              threadId: hostThreadId,
              peerThreadId,
              workspaceThreadId: peerThreadId,
            });

            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("run:local"),
              messageId: MessageId.make("run:local"),
              threadId: hostThreadId,
              text: "Hold active.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(harness.holdFirstTurn);

            const callFiles = (args: Record<string, unknown>) =>
              server
                .callTool({ name: "t3_link_files", arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    scopeFor(hostThreadId),
                  ),
                );

            // Local link with folder returns the one-line pointer even for a nonexistent path (reads nothing).
            const localRes = yield* callFiles({ op: "read", path: "does-not-exist.txt" });
            expect(localRes.isError).not.toBe(true);
            expect(resultText(localRes)).toBe(
              `“Right Peer” is on this computer: read its folder directly at ${peerDir}.`,
            );

            // Second local link without folder -> omitting `link` refused; passing link id returns "has no folder."
            yield* sink.commandThreadLink({
              action: "link",
              commandId: CommandId.make("local-link-2"),
              threadId: hostThreadId,
              peerThreadId: scratchPeerThreadId,
              workspaceThreadId: null,
            });
            expect(declaredFailure(yield* callFiles({ op: "list" }))).toMatchObject({
              code: "invalid_request",
            });
            const scratchRes = yield* callFiles({ op: "list", link: scratchPeerThreadId });
            expect(scratchRes.isError).not.toBe(true);
            expect(resultText(scratchRes)).toContain("“Scratch Peer” is on this computer");
            expect(resultText(scratchRes)).toContain("has no folder.");

            // Remote link when RemoteLinkService is NOT provided answers the L5 unavailable sentence.
            const fakeRemoteLinkId = CommandId.make("11111111-2222-4333-8444-555555555555");
            yield* sink.changeRemoteLink({
              key: "add-unwired-remote",
              threadId: hostThreadId,
              change: (thread) =>
                Effect.succeed({
                  thread: {
                    ...thread,
                    threadLinks: [
                      ...(thread.threadLinks ?? []),
                      {
                        id: fakeRemoteLinkId,
                        anchorThreadId: hostThreadId,
                        memberIds: [hostThreadId],
                        workspace: { ownerThreadId: null, directory: null },
                        waking: "unlimited" as const,
                        remote: {
                          role: "dialer" as const,
                          audience: "own" as const,
                          peerName: "Remote",
                          peerWorking: false,
                          peerFolder: { label: "repo", access: "read" as const },
                          policy: {
                            incoming: "deliver" as const,
                            folder: "read" as const,
                            showModel: true,
                          },
                          state: "active" as const,
                        },
                      },
                    ],
                  },
                }),
            });

            const unavailableRes = yield* callFiles({
              op: "list",
              link: `link:${fakeRemoteLinkId}`,
            });
            expect(declaredFailure(unavailableRes)).toMatchObject({
              code: "orchestration_error",
              message: RemoteLinkService.unavailable.message,
            });

            yield* Deferred.succeed(harness.releaseFirstTurn, undefined);
          }).pipe(Effect.provide(harness.layerToolkits));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it("guard (§5.4): t3_link_files never counts as work, direct, prefixed, or via t3_tool", () => {
    const now = DateTime.makeUnsafe("2026-11-29T21:00:00.000Z");
    const makeToolItem = (
      toolName: string,
      input: unknown = { op: "list" },
    ): OrchestrationV2TurnItem => ({
      id: TurnItemId.make("item-1"),
      threadId: hostThreadId,
      type: "dynamic_tool",
      toolName,
      input,
      output: null,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });

    expect(isLinkWorkTool(makeToolItem("t3_link_files"))).toBe(false);
    expect(isLinkWorkTool(makeToolItem("mcp__t3-code__t3_link_files"))).toBe(false);
    expect(
      isLinkWorkTool(makeToolItem("t3_tool", { name: "t3_link_files", input: { op: "list" } })),
    ).toBe(false);
    expect(LINK_LIMITS.readLines).toBe(2000);
  });
});
