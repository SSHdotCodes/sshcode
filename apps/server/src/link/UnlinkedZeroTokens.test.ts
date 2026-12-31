import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AGENT_SUBAGENT_LEVELS,
  AGENT_TOKEN_LEVELS,
  CommandId,
  DEFAULT_AGENT_BEHAVIOR,
  DEFAULT_AGENT_TOOL_POLICY,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { kimiMcpDiscoveryInstructions } from "@t3tools/provider-acp-registry/server";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import {
  orchestrationInstructionsFor,
  registerAgentBehavior,
  t3AcpInstructionState,
  t3AcpPromptWithInstructions,
  t3OrchestrationPromptForFirstRun,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ComputerUseService } from "../computer/ComputerUseService.ts";
import { ServerConfig } from "../config.ts";
import * as DebugLog from "../debug/DebugLog.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { DelegateTaskAnswer } from "../mcp/agentAnswers.ts";
import {
  agentToolDiscoveryCatalog,
  agentToolListForScope,
  rewriteToolsListBody,
} from "../mcp/AgentToolCatalog.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as MergeTaskMcpServiceTestkit from "../mcp/MergeTaskMcpService.testkit.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  buildCodexTurnStartParams,
  CodexProviderCapabilitiesV2,
} from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import {
  linkedPeerPrompt,
  prepareThreadLinkAwareness,
  threadLinkShell,
} from "../orchestration-v2/ThreadLinks.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { QaSandbox } from "../preview/QaSandbox.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { antigravityMcpDiscoveryInstructions } from "../provider/acp/AntigravityAcpSupport.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";

const decodeDelegateResult = Schema.decodeUnknownEffect(DelegateTaskAnswer);

/**
 * Any text or field name belonging to the Link feature (linked chats / remote links / folder tool).
 * Ordinary PR links (`linkedPullRequest`, `link_pull_request`), X post links, and markdown
 * `t3-thread://` links are unrelated and allowed.
 */
const FORBIDDEN_LINK_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["t3_link_files tool name", /\bt3_link_files\b/iu],
  ["linked chat phrasing", /\blinked chat\b/iu],
  ["linked folder phrasing", /\blinked folder\b/iu],
  ["remote link phrasing", /\bremote link\b/iu],
  ["link:<uuid> address", /\blink:[0-9a-f-]{8,}/iu],
  ["threadLink field", /"threadLinks?(?:Guard)?"\s*:/u],
  ["linkedPeer field", /"linkedPeer"\s*:/u],
  ["linkedEdit field", /"linkedEdit(?:Note)?"\s*:/u],
  ["remoteLink field", /"remoteLink\w*"\s*:/u],
  ["linkId field", /"linkId"\s*:/u],
  ["folderWrite field", /"folderWrite"\s*:/u],
  ["SSHCode note: Linked", /SSHCode note:\s*Linked/iu],
  ["Earlier linked messages", /Earlier linked (?:chat )?messages/iu],
];

function assertZeroLinkBytes(surface: string, text: string) {
  for (const [label, pattern] of FORBIDDEN_LINK_PATTERNS) {
    const match = pattern.exec(text);
    expect(
      match,
      `Unlinked chat leaked Link bytes (${label}) on ${surface}: ${match?.[0] ?? ""}`,
    ).toBeNull();
  }
}

const toolHandlerServices = Layer.mergeAll(
  NodeCrypto.layer,
  Layer.mock(DebugLog.DebugLog)({}),
  Layer.mock(ApiKeyStore.ApiKeyStore)({ gate: undefined }),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(MonitorService.MonitorService)({
    canDeliver: () => true,
    ownsCwd: () => false,
    hasOpenWork: () => false,
  }),
  Layer.mock(DeviceService)({}),
  Layer.mock(ComputerUseService)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "" }),
  MergeTaskMcpServiceTestkit.layerStub,
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(QaSandbox)({ touch: () => Effect.void }),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-unlinked-zero-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettings.ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(NodeServices.layer));

const unlinkedScope = (instanceId: string | undefined): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-unlinked"),
  requestNamespace: "unlinked-guard",
  issuedAt: 1,
  capabilities: new Set(["orchestration", "preview", "device"]),
  client: undefined,
  thread:
    instanceId === undefined
      ? undefined
      : {
          threadId: ThreadId.make("thread-unlinked"),
          providerSessionId: "session-unlinked",
          providerInstanceId: ProviderInstanceId.make(instanceId),
        },
});

describe("Unlinked chat zero Link tokens guard", () => {
  it.effect(
    "tool lists in full, compact, gemini-compact, deferred, low-token, and native discovery modes expose zero Link bytes",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const rawTools = mcp.tools.map(({ tool }) => ({ ...tool }));
        const wireBody = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: rawTools } });

        const providerInstances = {
          claudeAgent: { driver: "claudeAgent" },
          codex: { driver: "codex" },
          antigravity: { driver: "antigravity" },
          muse: { driver: "muse" },
          stepCode: { driver: "stepCode" },
          opencode: { driver: "opencode" },
          pi: { driver: "pi" },
          cursor: { driver: "cursor" },
          grok: { driver: "grok" },
          devin: { driver: "acpRegistry", config: { agentId: "devin" } },
          hermes: { driver: "acpRegistry", config: { agentId: "hermes" } },
          kimi: { driver: "acpRegistry", config: { agentId: "kimi" } },
        };

        const chatControls = { subagentsEnabled: () => true };
        const callers: ReadonlyArray<string | undefined> = [
          undefined,
          ...Object.keys(providerInstances),
        ];

        for (const tokens of AGENT_TOKEN_LEVELS) {
          for (const instanceId of callers) {
            const scope = unlinkedScope(instanceId);
            const current = {
              policy: DEFAULT_AGENT_TOOL_POLICY,
              agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, tokens },
              providerInstances,
              grading: true,
              teamBoardHandOffs: false,
              hostPlatform: "darwin" as const,
            };

            const { visible, transform, catalogTransform } = McpHttpServer.agentToolsListRewrite(
              current,
              scope,
              chatControls,
              undefined,
              () => false,
            );
            const rewritten = rewriteToolsListBody(
              wireBody,
              new Set(["1"]),
              visible,
              transform,
              catalogTransform,
            );
            const label = `tools/list (${instanceId ?? "external"}, tokens=${tokens})`;
            assertZeroLinkBytes(label, rewritten);

            // Also verify the parsed tool names never include t3_link_files.
            const parsed = JSON.parse(rewritten) as {
              result: { tools: ReadonlyArray<{ name: string }> };
            };
            expect(
              parsed.result.tools.map((tool) => tool.name),
              label,
            ).not.toContain("t3_link_files");

            // Native discovery catalog (used by Codex, Antigravity, Kimi, OpenCode 2, Pi, Grok).
            const discoveryVisible = agentToolListForScope(
              current,
              scope,
              chatControls,
              () => false,
              () => false,
            ).visible;
            const discovery = agentToolDiscoveryCatalog(discoveryVisible);
            assertZeroLinkBytes(
              `discovery (${instanceId ?? "external"}, tokens=${tokens})`,
              discovery,
            );
            if (instanceId === "antigravity") {
              assertZeroLinkBytes(
                `antigravity discovery (tokens=${tokens})`,
                antigravityMcpDiscoveryInstructions(discovery),
              );
            }
            if (instanceId === "kimi") {
              assertZeroLinkBytes(
                `kimi discovery (tokens=${tokens})`,
                kimiMcpDiscoveryInstructions(discovery),
              );
            }
          }
        }
      }).pipe(
        Effect.provide(
          McpHttpServer.layerAgentTools.pipe(
            Layer.provideMerge(McpServer.McpServer.layer),
            Layer.provide(toolHandlerServices),
          ),
        ),
      ),
  );

  it.effect(
    "orchestration instructions across every token/subagent level and harness contain zero Link bytes",
    () =>
      Effect.gen(function* () {
        const prompt = "Continue.";
        try {
          for (const tokens of AGENT_TOKEN_LEVELS) {
            for (const subagents of AGENT_SUBAGENT_LEVELS) {
              registerAgentBehavior(() => ({ ...DEFAULT_AGENT_BEHAVIOR, tokens, subagents }));
              const tag = `tokens=${tokens}, subagents=${subagents}`;

              for (const isSubagent of [false, true]) {
                for (const subEnabled of [false, true]) {
                  const rules = orchestrationInstructionsFor(
                    "thread-unlinked",
                    () => subEnabled,
                    isSubagent,
                  );
                  assertZeroLinkBytes(
                    `orchestrationInstructionsFor (${tag}, sub=${isSubagent})`,
                    rules,
                  );

                  for (const mode of ["default", "plan"] as const) {
                    const acp = t3AcpPromptWithInstructions({
                      prompt,
                      state: t3AcpInstructionState({
                        interactionMode: mode,
                        hasT3Mcp: true,
                        subagentsEnabled: subEnabled,
                        isSubagent,
                      }),
                    });
                    assertZeroLinkBytes(`acp (${tag}, mode=${mode}, sub=${isSubagent})`, acp);
                  }

                  const firstRun = t3OrchestrationPromptForFirstRun({
                    prompt,
                    runOrdinal: 1,
                    hasT3Mcp: true,
                    threadId: "thread-unlinked",
                    subagentsEnabled: () => subEnabled,
                    isSubagent,
                  });
                  assertZeroLinkBytes(`firstRun (${tag}, sub=${isSubagent})`, firstRun);

                  const system =
                    t3OrchestrationSystemPrompt(
                      true,
                      "thread-unlinked",
                      () => subEnabled,
                      isSubagent,
                    ) ?? "";
                  assertZeroLinkBytes(`systemPrompt (${tag}, sub=${isSubagent})`, system);
                }
              }

              const claude = makeClaudeQueryOptions({
                modelSelection: {
                  instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
                  model: "claude-opus-5-5",
                },
                nativeThreadId: "unlinked-guard",
                resume: false,
                cwd: null,
                mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
              });
              const claudeAppend =
                typeof claude.systemPrompt === "object" && "append" in claude.systemPrompt
                  ? (claude.systemPrompt.append ?? "")
                  : "";
              assertZeroLinkBytes(`claudeSystemAppend (${tag})`, claudeAppend);

              const codex = yield* buildCodexTurnStartParams({
                nativeThreadId: "unlinked-guard",
                codexInput: [{ type: "text", text: prompt, text_elements: [] }],
                runtimePolicy: {
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: null,
                },
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-6.1-sol",
                },
                hasT3Mcp: true,
                browserToolsAvailable: true,
                deviceToolsAvailable: true,
              });
              const codexText = Object.values(codex.additionalContext ?? {})
                .map((entry) => entry.value)
                .join("\n");
              assertZeroLinkBytes(`codexAdditionalContext (${tag})`, codexText);
            }
          }
          for (const harness of ["ACP", "OpenCode", "Muse Code", "Pi", "Step Code", "Cursor"]) {
            assertZeroLinkBytes(
              `runtimeInstructions (${harness})`,
              buildRuntimeInstructions({ harness }),
            );
          }
        } finally {
          registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
        }
      }),
  );

  it.live(
    "unlinked per-turn notes, shell fields, and t3_thread_list / t3_thread_read / task_status outputs contain zero Link bytes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("unlinked-zero-tokens");
          const projectId = ProjectId.make("project:unlinked-zero");
          const instanceId = ProviderInstanceId.make("codex");
          const selection = { instanceId, model: "gpt-5.4" };
          const threadId = ThreadId.make("thread:unlinked-zero-lead");
          const timestamp = IsoDateTime.make("2026-12-03T12:00:00.000Z");
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const holdFirstTurn = yield* Deferred.make<void>();
          const releaseFirstTurn = yield* Deferred.make<void>();
          const adapter = makeTestAdapter({
            driver: ProviderDriverKind.make("codex"),
            instanceId,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: selection,
            capturedTurns,
            responseByRunOrdinal: { 1: "Done." },
            holdFirstTurn,
            releaseFirstTurn,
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
              checkedAt: timestamp,
              models: [
                {
                  slug: selection.model,
                  name: selection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ];
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            { name: "unlinked-zero", runtimePolicyOverride: { cwd } },
            layerRegistry,
            { runEffectWorker: true },
          );
          const layerSettings = ServerSettings.layerTest({ defaultModelSelection: selection });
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
          const layer = McpHttpServer.layerOrchestratorToolkit.pipe(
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
                        title: "Unlinked Zero",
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
            Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-unlinked-zero-cfg-" })),
            Layer.provide(NodeServices.layer),
          );

          const client = McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: {},
            clientInfo: { name: "unlinked-zero-test", version: "1.0.0" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "unlinked-zero-test", version: "1.0.0" },
            },
            getClient: Effect.die("unused"),
          });

          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("env:unlinked-zero"),
            requestNamespace: `provider-session:${threadId}`,
            thread: {
              threadId,
              providerSessionId: `provider-session:${threadId}`,
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const mcp = yield* McpServer.McpServer;

            // Verify raw prompt and pure helpers add 0 bytes on an unlinked thread.
            const rawPrompt = "Check the status of this repository.";
            expect(linkedPeerPrompt(undefined, rawPrompt)).toBe(rawPrompt);

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd:unlinked-create"),
              threadId,
              projectId,
              title: "Ordinary Chat",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });

            const shell = yield* orchestrator.getThreadShell(threadId);
            expect(shell).not.toBeNull();
            expect(shell!.threadLink).toBeUndefined();
            expect(shell!.threadLinks).toBeUndefined();

            const projection = yield* orchestrator.getThreadProjection(threadId);
            expect(threadLinkShell(projection!.thread)).toEqual({});
            const awareness = yield* prepareThreadLinkAwareness(
              projection!.thread,
              { getThread: () => Effect.die("unused") },
              ProviderThreadId.make("pt-unlinked"),
            );
            expect(awareness).toEqual([]);

            // Send a real turn, hold it while running MCP tools, and verify zero link notes.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:unlinked-msg"),
              threadId,
              messageId: MessageId.make("msg:unlinked-1"),
              text: rawPrompt,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
            });
            yield* Deferred.await(holdFirstTurn);

            const turns = yield* Ref.get(capturedTurns);
            expect(turns).toHaveLength(1);
            expect(turns[0]!.text).toBe(rawPrompt);

            const call = (name: string, args: Record<string, unknown>) =>
              mcp
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                );

            const listBrief = yield* call("t3_thread_list", { projectId, includeDetails: false });
            expect(listBrief.isError).toBe(false);
            assertZeroLinkBytes("t3_thread_list (brief)", JSON.stringify(listBrief));

            const listDetailed = yield* call("t3_thread_list", { projectId, includeDetails: true });
            expect(listDetailed.isError).toBe(false);
            assertZeroLinkBytes("t3_thread_list (detailed)", JSON.stringify(listDetailed));

            const readMessages = yield* call("t3_thread_read", { threadId, view: "messages" });
            expect(readMessages.isError).toBe(false);
            assertZeroLinkBytes("t3_thread_read (messages)", JSON.stringify(readMessages));

            const readActivity = yield* call("t3_thread_read", { threadId, view: "activity" });
            expect(readActivity.isError).toBe(false);
            assertZeroLinkBytes("t3_thread_read (activity)", JSON.stringify(readActivity));

            // Delegate a subagent and check task_status output as well.
            const delegated = yield* call("delegate_task", {
              task: "Return a short status summary.",
              clientRequestId: "unlinked-zero-delegate-1",
            });
            expect(delegated.isError, JSON.stringify(delegated)).toBe(false);
            assertZeroLinkBytes("delegate_task output", JSON.stringify(delegated));
            const decodedDelegate = yield* decodeDelegateResult(delegated.structuredContent);

            const status = yield* call("task_status", { taskId: decodedDelegate.taskId });
            expect(status.isError, JSON.stringify(status)).toBe(false);
            assertZeroLinkBytes("task_status output", JSON.stringify(status));

            yield* Deferred.succeed(releaseFirstTurn, undefined);
            yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();

            // Output schemas of t3_thread_list, t3_thread_read, task_status must also have zero Link fields.
            for (const toolName of ["t3_thread_list", "t3_thread_read", "task_status"]) {
              const entry = mcp.tools.find(({ tool }) => tool.name === toolName);
              expect(entry, toolName).toBeDefined();
              assertZeroLinkBytes(
                `${toolName} outputSchema`,
                JSON.stringify(entry!.tool.outputSchema ?? null),
              );
            }
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
