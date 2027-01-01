import * as DebugLog from "../debug/DebugLog.ts";
import { QaSandbox } from "../preview/QaSandbox.ts";
import * as ComputerUseService from "../computer/ComputerUseService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerConfig from "../config.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import { v2PullRequestThread } from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AGENT_TOKEN_LEVELS,
  AuthMcpClientAccess,
  DEFAULT_AGENT_BEHAVIOR,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  NodeId,
  RunId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { registerAgentBehavior } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as MergeTaskMcpServiceTestkit from "./MergeTaskMcpService.testkit.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as AgentToolPolicy from "./AgentToolPolicy.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import { writeAgentQualityArtifact } from "../orchestration-v2/testkit/AgentQualityRecorder.ts";

const idleDevices = Effect.succeed({
  hostStatus: "idle",
  hostStatuses: {},
  hosts: [],
  devices: [],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/devices",
  revision: 0,
} as const);

const layerStubServices = Layer.mergeAll(
  Layer.mock(DebugLog.DebugLog)({}),
  Layer.mock(ComputerUseService.ComputerUseService)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  McpToolAccessTestkit.liveThreadsLayer,
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/unused",
    isScratchProject: () => Effect.succeed(false),
  }),
  MergeTaskMcpServiceTestkit.layerStub,
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  McpProviderSessions.layer,
);

const externalToken = "client-payload.client-signature";
const externalScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-mcp-policy"),
  requestNamespace: "client:policy",
  thread: undefined,
  client: { sessionId: "policy", label: "External", access: "auto" },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 1,
};

const decodeRpc = (text: string) =>
  JSON.parse(text.match(/\{[\s\S]*\}/)![0]) as {
    readonly error?: { readonly code: number; readonly message: string };
    readonly result?: {
      readonly capabilities?: { readonly tools?: { readonly listChanged?: boolean } };
      readonly tools?: ReadonlyArray<{
        readonly name: string;
        readonly description?: string;
        readonly inputSchema?: unknown;
        readonly outputSchema?: unknown;
        readonly annotations?: unknown;
        readonly _meta?: Readonly<Record<string, unknown>>;
      }>;
      readonly isError?: boolean;
      readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      readonly structuredContent?: Readonly<Record<string, unknown>>;
    };
  };

const toolNames = (payload: ReturnType<typeof decodeRpc>) =>
  payload.result?.tools?.map((tool) => tool.name) ?? [];

const resultText = (payload: ReturnType<typeof decodeRpc>) =>
  payload.result?.content?.map((entry) => entry.text ?? "").join("\n") ?? "";

it.effect("filters and refuses tools on the same MCP session as settings change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const board = yield* TeamBoard.TeamBoard;
      const screenshotRan = yield* Ref.make(false);
      const computerRan = yield* Ref.make(false);
      const failedRead = yield* Ref.make(false);
      const guardedSettings = {
        ...settings,
        getSettings: Ref.get(failedRead).pipe(
          Effect.flatMap((failed) =>
            failed
              ? Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "/test/settings.json",
                    operation: "read-secret",
                  }),
                )
              : settings.getSettings,
          ),
        ),
      };
      const layerRoutes = McpHttpServer.layer
        .pipe(
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed({
                  ...v2PullRequestThread({
                    id,
                    projectId: ProjectId.make("board-policy-test"),
                    title: "Board test",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("claudeAgent"),
                      model: "fixture",
                    },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    pullRequests: [],
                    latestUserMessageAt: null,
                    createdAt: "2026-06-17T00:00:00.000Z",
                    updatedAt: "2026-06-17T00:00:00.000Z",
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                  }),
                  activeRunId: RunId.make(`run-${id}`),
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ComputerUseService.ComputerUseService)({
              status: () =>
                Ref.set(computerRan, true).pipe(
                  Effect.as({
                    supported: true,
                    enabled: true,
                    paused: false,
                    driver: {
                      platform: "darwin",
                      installed: true,
                      accessibility: "granted",
                      screenRecording: "granted",
                      reason: null,
                    },
                    owner: null,
                    queued: [],
                    blockedAppIds: [],
                  }),
                ),
            }),
          ),
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, guardedSettings)),
          Layer.provide(
            Layer.mock(DeviceService.DeviceService)({
              listSoon: idleDevices,
              state: idleDevices,
              sessionsForThread: () => Ref.set(screenshotRan, true).pipe(Effect.as([])),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${externalToken}`
                    ? externalScope
                    : undefined,
                ),
            }),
          ),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
            }),
          ),
          Layer.provide(
            McpSessionRegistry.layer.pipe(
              Layer.provide(AgentToolPolicy.layerDiscovery),
              Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, guardedSettings)),
            ),
          ),
        )
        .pipe(Layer.provide(Layer.succeed(TeamBoard.TeamBoard, board)));
      yield* HttpRouter.serve(layerRoutes, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed("environment-scratch" as never),
          }),
        ),
        Layer.provide(PreviewAutomationBroker.layer),
        Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(layerStubServices),
        Layer.build,
      );

      const httpClient = yield* HttpClient.HttpClient;
      const issue = (
        thread: string,
        provider: string,
        capabilities: ReadonlySet<"device" | "orchestration">,
      ) =>
        Effect.gen(function* () {
          const credential = yield* McpSessionRegistry.__testing.issue({
            threadId: ThreadId.make(thread),
            providerInstanceId: ProviderInstanceId.make(provider),
            capabilities,
          });
          expect(credential).toBeDefined();
          return credential!.config;
        });
      const post = (authorization: string, sessionId: string | undefined, body: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization,
            ...(sessionId === undefined
              ? {}
              : { "mcp-protocol-version": "2025-06-18", "mcp-session-id": sessionId }),
          },
          body: HttpBody.text(body, "application/json"),
        });
      const openSession = (authorization: string) =>
        Effect.gen(function* () {
          const init = yield* post(
            authorization,
            undefined,
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"policy","version":"1.0.0"}}}`,
          );
          expect(init.status).toBe(200);
          const sessionId = init.headers["mcp-session-id"];
          expect(sessionId).toBeDefined();
          return { sessionId: sessionId!, init: decodeRpc(yield* init.text) };
        });
      const list = (authorization: string, sessionId: string, id: number) =>
        Effect.gen(function* () {
          const response = yield* post(
            authorization,
            sessionId,
            `{"jsonrpc":"2.0","id":${id},"method":"tools/list","params":{}}`,
          );
          expect(response.status).toBe(200);
          return toolNames(decodeRpc(yield* response.text));
        });
      const call = (
        authorization: string,
        sessionId: string,
        id: number,
        name: string,
        args: unknown,
      ) =>
        Effect.gen(function* () {
          const response = yield* post(
            authorization,
            sessionId,
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          );
          expect(response.status).toBe(200);
          return decodeRpc(yield* response.text);
        });

      const configA = yield* issue("thread-a", "claudeAgent", new Set(["device", "orchestration"]));
      const providerA = configA.authorizationHeader;
      const opened = yield* openSession(providerA);
      expect(opened.init.result?.capabilities?.tools?.listChanged).toBe(true);
      const initial = yield* list(providerA, opened.sessionId, 2);
      const discovery = configA.toolDiscoveryCatalog!;
      expect(
        (yield* discovery)
          .split("\n")
          .map((line) => line.split(" — ")[0])
          .toSorted(),
      ).toEqual(initial.toSorted());
      expect(initial).toContain("delegate_task");
      expect(initial).toContain("device_screenshot");
      expect(initial).toContain("computer_status");
      expect(initial).toContain("computer_screenshot");
      const conflicting = yield* call(providerA, opened.sessionId, 199, "prepare_api_key", {
        name: "EXAMPLE_KEY",
        names: ["OTHER_KEY"],
      });
      expect(conflicting.result?.isError).toBe(true);
      expect(resultText(conflicting)).toBe(
        "[invalid_request] Pass either name (one key) or names (several keys).",
      );
      for (const [name, args, message] of [
        ["monitor_start", {}, "Send command and description."],
        ["delegate_task", { task: "Review", mode: "later" }, 'Set mode to "async" or "wait".'],
        ["list_api_keys", { limit: 5 }, "Call list_api_keys with an empty object ({})."],
        [
          "ask_user",
          { questions: [{ question: "Which?", options: [{}] }] },
          "Send questions[0].options[0].label.",
        ],
        [
          "schedule_task",
          { schedule: { type: "once", runAt: "2035-01-01T09:30" } },
          "Send schedule.runAt as a UTC time such as 2027-01-15T14:30:00Z.",
        ],
      ] as const) {
        const rejected = yield* call(providerA, opened.sessionId, 200, name, args);
        expect(rejected.error, name).toEqual({ code: -32602, message });
      }
      // A wrong argument is named, so that the agent can put it right.
      for (const [id, name, args, argument] of [
        [201, "computer_screenshot", {}, "leaseId"],
        [202, "device_screenshot", { deviceId: ["a", "b"] }, "deviceId"],
      ] as const) {
        const refused = yield* call(providerA, opened.sessionId, id, name, args);
        expect(refused.result?.isError).toBe(true);
        expect(resultText(refused)).toContain(argument);
        expect(resultText(refused)).not.toContain("Toolkit.");
      }
      expect(initial.some((name) => name.startsWith("preview_"))).toBe(false);
      expect(initial).not.toContain("t3_worktree_handoff");
      expect(initial).not.toContain("team_board");
      const leadProvider = (yield* issue("board-lead", "claudeAgent", new Set(["orchestration"])))
        .authorizationHeader;
      const leadSession = yield* openSession(leadProvider);
      const leadList = (id: number) =>
        post(
          leadProvider,
          leadSession.sessionId,
          JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
        ).pipe(
          Effect.flatMap((response) => response.text),
          Effect.map((text) => decodeRpc(text).result?.tools ?? []),
        );
      expect((yield* leadList(60)).find(({ name }) => name === "team_board")).toBeUndefined();
      const cohort = {
        leadId: ThreadId.make("board-lead"),
        repo: "fixture-repo",
        members: ["thread-a", "sibling"].map((id) => ({
          threadId: ThreadId.make(id),
          taskId: NodeId.make(`task-${id}`),
          runId: RunId.make(`run-${id}`),
          cwd: `/test/${id}`,
          name: id,
          worktree: true,
        })),
      };
      board.registerSubagent(cohort.members[0]!.threadId);
      yield* board.updateTeam({ ...cohort, members: cohort.members.slice(0, 1) });
      const firstChildList = yield* post(
        providerA,
        opened.sessionId,
        '{"jsonrpc":"2.0","id":61,"method":"tools/list","params":{}}',
      );
      const firstChildCatalog = decodeRpc(yield* firstChildList.text).result?.tools;
      const soloBoard = yield* call(providerA, opened.sessionId, 610, "team_board", {});
      expect(soloBoard.result?.isError, resultText(soloBoard)).not.toBe(true);
      expect(resultText(soloBoard)).toContain("No sibling subagents right now.");
      yield* board.updateTeam(cohort);
      const activeLeadCatalog = yield* leadList(611);
      const leadBoard = activeLeadCatalog.find(({ name }) => name === "team_board");
      expect(leadBoard).toBeDefined();
      expect(JSON.stringify(leadBoard)).not.toContain("anthropic/alwaysLoad");
      const claudeTools = yield* post(
        providerA,
        opened.sessionId,
        '{"jsonrpc":"2.0","id":62,"method":"tools/list","params":{}}',
      );
      const claudeCatalog = yield* claudeTools.text;
      expect(toolNames(decodeRpc(claudeCatalog))).toContain("team_board");
      expect(claudeCatalog).toContain('"anthropic/alwaysLoad":true');
      expect(decodeRpc(claudeCatalog).result?.tools).toEqual(firstChildCatalog);
      expect(yield* discovery).toContain("team_board —");
      yield* board.postUser({ threadId: cohort.leadId, text: "Keep the file format" });
      const beforeSettleBytes = Buffer.byteLength(
        JSON.stringify(decodeRpc(claudeCatalog).result?.tools),
      );
      yield* board.endRun(cohort.members[1]!);
      const afterSettle = yield* post(
        providerA,
        opened.sessionId,
        '{"jsonrpc":"2.0","id":621,"method":"tools/list","params":{}}',
      );
      const afterSettlePayload = decodeRpc(yield* afterSettle.text).result?.tools;
      expect(afterSettlePayload).toEqual(decodeRpc(claudeCatalog).result?.tools);
      const afterSettleBytes = Buffer.byteLength(JSON.stringify(afterSettlePayload));
      expect(afterSettleBytes).toBe(beforeSettleBytes);
      yield* Effect.promise(() =>
        writeAgentQualityArtifact("team-board-tool-stability", {
          twoSiblings: beforeSettleBytes,
          firstChild: Buffer.byteLength(JSON.stringify(firstChildCatalog)),
          lastSibling: afterSettleBytes,
          delta: afterSettleBytes - beforeSettleBytes,
        }),
      );
      expect(board.hasNotices(cohort.members[0]!.threadId)).toBe(true);
      const attached = yield* call(providerA, opened.sessionId, 622, "device_list", {});
      const notice = "From the user, via the team board: Keep the file format";
      expect(attached.result?.isError, attached.result?.content?.[0]?.text).not.toBe(true);
      expect(resultText(attached)).toContain(notice);
      expect(attached.result?.structuredContent?._sshcodeTeamBoard).toBe(notice);
      expect(
        (yield* call(providerA, opened.sessionId, 623, "device_list", {})).result?.structuredContent
          ?._sshcodeTeamBoard,
      ).toBeUndefined();
      expect(board.hasNotices(cohort.members[1]!.threadId)).toBe(true);
      yield* board.endRun(cohort.members[0]!);
      expect(yield* list(providerA, opened.sessionId, 63)).toContain("team_board");
      expect(yield* discovery).toContain("team_board —");
      expect(yield* leadList(631)).toEqual(activeLeadCatalog);

      yield* settings.updateSettings({
        agentToolPolicy: {
          enabled: true,
          tools: { device_screenshot: false, computer_status: false, computer_screenshot: false },
          providers: {},
        },
      });
      const hidden = yield* list(providerA, opened.sessionId, 3);
      expect(yield* discovery).not.toContain("device_screenshot —");
      expect(yield* discovery).toContain("device_list —");
      expect(hidden).not.toContain("device_screenshot");
      expect(hidden).toContain("device_list");
      yield* Ref.set(screenshotRan, false);
      const denied = yield* call(providerA, opened.sessionId, 4, "device_screenshot", {
        providerInstanceId: "codex",
      });
      expect(denied.result?.isError).toBe(true);
      expect(resultText(denied)).toBe(
        AgentToolPolicy.disabledAgentToolMessage("device_screenshot"),
      );
      expect(yield* Ref.get(screenshotRan)).toBe(false);
      for (const [name, id] of [
        ["computer_status", 41],
        ["computer_screenshot", 42],
      ] as const) {
        const computerDenied = yield* call(providerA, opened.sessionId, id, name, {
          leaseId: "cached-lease",
        });
        expect(resultText(computerDenied)).toBe(AgentToolPolicy.disabledAgentToolMessage(name));
      }
      expect(yield* Ref.get(computerRan)).toBe(false);

      // A read error must keep cached calls blocked without publishing an empty catalog.
      yield* Ref.set(failedRead, true);
      const unavailable = yield* post(
        providerA,
        opened.sessionId,
        '{"jsonrpc":"2.0","id":91,"method":"tools/list","params":{}}',
      );
      expect(unavailable.status).toBe(503);
      expect(yield* unavailable.text).toContain("temporarily unavailable");
      const unavailableCall = yield* call(providerA, opened.sessionId, 92, "device_screenshot", {});
      expect(unavailableCall.result?.isError).toBe(true);
      expect(resultText(unavailableCall)).toContain("temporarily unavailable");
      expect(yield* Ref.get(screenshotRan)).toBe(false);
      yield* Ref.set(failedRead, false);
      expect(yield* list(providerA, opened.sessionId, 93)).not.toContain("device_screenshot");

      const codex = ProviderInstanceId.make("codex");
      yield* settings.updateSettings({
        agentToolPolicy: {
          enabled: true,
          tools: { device_screenshot: false },
          providers: {
            [codex]: { enabled: false, tools: { device_screenshot: true } },
          },
        },
      });
      const providerB = (yield* issue("thread-b", "codex", new Set(["device"])))
        .authorizationHeader;
      const openedB = yield* openSession(providerB);
      expect(yield* list(providerB, openedB.sessionId, 2)).toContain("device_screenshot");
      expect(yield* list(providerA, opened.sessionId, 5)).not.toContain("device_screenshot");
      yield* Ref.set(screenshotRan, false);
      const allowed = yield* call(providerB, openedB.sessionId, 6, "device_screenshot", {
        providerInstanceId: "claudeAgent",
      });
      // Policy lets the call through, so the device handler supplies its recovery message.
      expect(resultText(allowed)).toBe(
        "No device is open in this thread. Call device_open first.\nNot an argument: providerInstanceId. device_screenshot takes deviceId, hostId.",
      );
      expect(resultText(allowed)).not.toContain("SSHCode Tools settings");
      expect(yield* Ref.get(screenshotRan)).toBe(true);
      yield* Ref.set(screenshotRan, false);
      const stillDenied = yield* call(providerA, opened.sessionId, 7, "device_screenshot", {
        providerInstanceId: "codex",
      });
      expect(resultText(stillDenied)).toBe(
        AgentToolPolicy.disabledAgentToolMessage("device_screenshot"),
      );
      expect(yield* Ref.get(screenshotRan)).toBe(false);

      // Settings > Agents Token use = Low defers every visible tool behind t3_tool
      // for any harness and omits the redundant discovery catalog.
      yield* settings.updateSettings({ agentBehavior: { tokens: "low" } });
      expect((yield* list(providerA, opened.sessionId, 80)).toSorted()).toEqual([
        "t3_tool",
        "team_board",
      ]);
      expect(yield* discovery).toBe("");
      yield* board.updateTeam(cohort);
      expect((yield* list(providerA, opened.sessionId, 801)).toSorted()).toEqual([
        "t3_tool",
        "team_board",
      ]);
      expect(yield* discovery).toBe("");
      yield* board.updateTeam({ ...cohort, members: [] });
      const lookedUp = yield* call(providerA, opened.sessionId, 81, "t3_tool", {
        name: "device_list",
      });
      expect(lookedUp.result?.isError).not.toBe(true);
      expect(JSON.parse(resultText(lookedUp))).toMatchObject({
        name: "device_list",
        inputSchema: { type: "object" },
      });
      // With input under another program's name for it, or spread out, the tool runs.
      for (const [id, args] of [
        [812, { name: "device_list", input: {} }],
        [813, { name: "device_list", arguments: {} }],
        [814, { name: "mcp__t3-code__device_list", args: {} }],
      ] as const) {
        const ran = yield* call(providerA, opened.sessionId, id, "t3_tool", args);
        expect(resultText(ran)).not.toContain("inputSchema");
        expect(resultText(ran)).toContain("devices");
      }
      const providerC = (yield* issue("thread-c", "cursor", new Set(["device"])))
        .authorizationHeader;
      const openedC = yield* openSession(providerC);
      expect(yield* list(providerC, openedC.sessionId, 815)).toContain("t3_tool");
      yield* settings.updateSettings({ agentBehavior: { tokens: "default" } });
      // Cursor never reads its tool list again, so all it knows is t3_tool until its next start.
      const afterRaise = { name: "device_list", input: {} };
      expect(
        resultText(yield* call(providerC, openedC.sessionId, 816, "t3_tool", afterRaise)),
      ).toContain("devices");
      expect(resultText(yield* call(providerA, opened.sessionId, 817, "t3_tool", afterRaise))).toBe(
        "Your tools are listed directly now: call device_list itself.",
      );
      expect(yield* list(providerA, opened.sessionId, 82)).toContain("device_list");
      expect(yield* discovery).toContain("device_list —");

      // Settings > Agents Token use = High lists `report_progress` with `anthropic/alwaysLoad`
      // so Claude Code does not defer it behind ToolSearch; other tools carry no `_meta`.
      try {
        registerAgentBehavior(() => ({ ...DEFAULT_AGENT_BEHAVIOR, tokens: "high" }));
        yield* settings.updateSettings({ agentBehavior: { tokens: "high" } });
        const highResponse = yield* post(
          providerA,
          opened.sessionId,
          `{"jsonrpc":"2.0","id":83,"method":"tools/list","params":{}}`,
        );
        expect(highResponse.status).toBe(200);
        const highTools = decodeRpc(yield* highResponse.text).result?.tools ?? [];
        const progressTool = highTools.find((tool) => tool.name === "report_progress");
        const deviceTool = highTools.find((tool) => tool.name === "device_list");
        expect(progressTool?._meta).toEqual({ "anthropic/alwaysLoad": true });
        expect(deviceTool?._meta).toBeUndefined();
      } finally {
        registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
        yield* settings.updateSettings({ agentBehavior: { tokens: "default" } });
      }
      expect(yield* list(providerA, opened.sessionId, 84)).not.toContain("report_progress");
      const refusedProgress = yield* call(providerA, opened.sessionId, 85, "report_progress", {
        update: "Still working.",
      });
      expect(refusedProgress.result?.isError).toBe(true);
      expect(resultText(refusedProgress)).toContain("Token use is High");

      yield* settings.updateSettings({
        agentToolPolicy: { enabled: true, tools: {}, providers: {} },
      });
      expect(yield* list(providerA, opened.sessionId, 8)).toContain("device_screenshot");
      const computerAllowed = yield* call(providerA, opened.sessionId, 81, "computer_status", {});
      // Policy lets it through now; native control then checks the caller's own
      // modes (this fixture has no thread to load), so the handler itself never runs.
      expect(resultText(computerAllowed)).not.toBe(
        AgentToolPolicy.disabledAgentToolMessage("computer_status"),
      );
      const reconnected = yield* openSession(providerA);
      expect(yield* list(providerA, reconnected.sessionId, 2)).toContain("device_screenshot");
      expect(yield* list(providerA, opened.sessionId, 9)).toContain("delegate_task");

      const noDevice = (yield* issue("thread-plain", "claudeAgent", new Set(["orchestration"])))
        .authorizationHeader;
      const openedPlain = yield* openSession(noDevice);
      const plainTools = yield* list(noDevice, openedPlain.sessionId, 2);
      expect(plainTools.some((name) => name.startsWith("device_"))).toBe(false);
      expect(plainTools.some((name) => name.startsWith("preview_"))).toBe(false);
      const capabilityDenied = yield* call(noDevice, openedPlain.sessionId, 3, "device_list", {});
      expect(resultText(capabilityDenied)).toContain(
        "Agent device access is turned off for this environment.",
      );
      expect(resultText(capabilityDenied)).not.toContain("SSHCode Tools settings");

      yield* settings.updateSettings({
        agentToolPolicy: {
          enabled: true,
          tools: { delegate_task: false },
          providers: {},
        },
      });
      const external = yield* openSession(`Bearer ${externalToken}`);
      const externalTools = yield* list(`Bearer ${externalToken}`, external.sessionId, 2);
      expect(externalTools).not.toContain("delegate_task");
      expect(externalTools.some((name) => name.startsWith("device_"))).toBe(false);
      expect(externalTools.some((name) => name.startsWith("preview_"))).toBe(false);
      const externalDenied = yield* call(
        `Bearer ${externalToken}`,
        external.sessionId,
        3,
        "delegate_task",
        { providerInstanceId: "codex" },
      );
      expect(resultText(externalDenied)).toBe(
        AgentToolPolicy.disabledAgentToolMessage("delegate_task"),
      );
    }),
  ).pipe(
    Effect.provide(
      TeamBoard.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeHttpServer.layerTest,
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-tool-policy-http-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeServices.layer,
            Layer.succeed(HostProcess.Platform, "darwin"),
            ServerSettings.layerTest(),
          ),
        ),
      ),
    ),
  ),
);

it.effect(
  "exposes read-only project listing to outside clients at every access level without widening writes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const timestamp = IsoDateTime.make("2026-06-17T00:00:00.000Z");
        const activeProject = {
          id: ProjectId.make("project:alpha"),
          title: "Alpha",
          workspaceRoot: "/work/alpha",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: null,
        };
        const deletedProject = {
          id: ProjectId.make("project:gone"),
          title: "Gone",
          workspaceRoot: "/work/gone",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
          deletedAt: timestamp,
        };
        const tokenFor = (access: AuthMcpClientAccess) => `outside.${access}`;
        const scopes = new Map<string, McpInvocationContext.McpInvocationScope>(
          AuthMcpClientAccess.literals.map((access) => [
            `Bearer ${tokenFor(access)}`,
            {
              environmentId: EnvironmentId.make("environment-mcp-outside-access"),
              requestNamespace: `client:${access}`,
              thread: undefined,
              client: { sessionId: `session-${access}`, label: `Outside (${access})`, access },
              capabilities: new Set(["orchestration", "worktree", "pull-requests"] as const),
              issuedAt: 1,
            },
          ]),
        );
        const layerRoutes = McpHttpServer.layer.pipe(
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === undefined
                    ? undefined
                    : scopes.get(request.headers.authorization),
                ),
            }),
          ),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
            }),
          ),
          Layer.provide(Layer.mock(DeviceService.DeviceService)({})),
          Layer.provide(McpSessionRegistry.layer),
        );
        yield* HttpRouter.serve(layerRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed("environment-outside-access" as never),
            }),
          ),
          Layer.provide(PreviewAutomationBroker.layer),
          Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
          Layer.provide(PreviewBrowser.layer),
          Layer.provide(
            Layer.mergeAll(
              layerStubServices,
              Layer.mock(ProjectService.ProjectService)({
                snapshot: Effect.succeed({
                  snapshotSequence: 1,
                  updatedAt: timestamp,
                  projects: [activeProject, deletedProject],
                }),
              }),
            ),
          ),
          Layer.build,
        );

        const httpClient = yield* HttpClient.HttpClient;
        const post = (authorization: string, sessionId: string | undefined, body: string) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization,
              ...(sessionId === undefined
                ? {}
                : { "mcp-protocol-version": "2025-06-18", "mcp-session-id": sessionId }),
            },
            body: HttpBody.text(body, "application/json"),
          });

        for (const access of AuthMcpClientAccess.literals) {
          const auth = `Bearer ${tokenFor(access)}`;
          const init = yield* post(
            auth,
            undefined,
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"outside","version":"1.0.0"}}}`,
          );
          expect(init.status).toBe(200);
          const sessionId = init.headers["mcp-session-id"]!;

          const listed = yield* post(
            auth,
            sessionId,
            `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
          );
          expect(listed.status).toBe(200);
          const names = toolNames(decodeRpc(yield* listed.text));
          expect(names, access).toContain("t3_project_list");
          expect(names, access).toContain("create_threads");
          for (const forbidden of [
            "t3_project_create",
            "t3_project_update",
            "t3_project_delete",
            "t3_project_clone",
            "t3_thread_launch",
          ]) {
            expect(names, `${access} must not expose ${forbidden}`).not.toContain(forbidden);
          }

          const listCall = yield* post(
            auth,
            sessionId,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "t3_project_list", arguments: {} },
            }),
          );
          expect(listCall.status).toBe(200);
          const listResult = decodeRpc(yield* listCall.text);
          expect(listResult.result?.isError, access).not.toBe(true);
          const parsed = JSON.parse(resultText(listResult)) as {
            readonly projects: ReadonlyArray<{
              readonly id: string;
              readonly title: string;
              readonly workspaceRoot: string;
            }>;
            readonly nextCursor: number | null;
          };
          expect(parsed.projects).toEqual([
            { id: activeProject.id, title: "Alpha", workspaceRoot: "/work/alpha" },
          ]);
          expect(parsed.nextCursor).toBeNull();
        }

        // Read-only still cannot start a chat, even when omitting projectId.
        const readOnlyAuth = `Bearer ${tokenFor("read-only")}`;
        const roInit = yield* post(
          readOnlyAuth,
          undefined,
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"ro","version":"1.0.0"}}}`,
        );
        const roCreate = yield* post(
          readOnlyAuth,
          roInit.headers["mcp-session-id"]!,
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "create_threads", arguments: { threads: [{ prompt: "hi" }] } },
          }),
        );
        expect(roCreate.status).toBe(200);
        const roPayload = decodeRpc(yield* roCreate.text);
        expect(roPayload.result?.isError).toBe(true);
        expect(resultText(roPayload)).toContain("read-only access");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-outside-access-http-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeServices.layer,
          ServerSettings.layerTest(),
        ),
      ),
    ),
);

it.effect(
  "marks show_card with anthropic/alwaysLoad for Claude at High and in bot chats, and keeps discovery in sync with callable tools",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const layerRoutes = McpHttpServer.layer.pipe(
          Layer.provide(
            Layer.mock(ComputerUseService.ComputerUseService)({
              status: () => Effect.die("unused"),
            }),
          ),
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
          Layer.provide(Layer.mock(DeviceService.DeviceService)({})),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: () => Effect.succeed(undefined),
            }),
          ),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
            }),
          ),
          Layer.provide(
            McpSessionRegistry.layer.pipe(
              Layer.provide(AgentToolPolicy.layerDiscovery),
              Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
            ),
          ),
        );
        yield* HttpRouter.serve(layerRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed("environment-cards-http" as never),
            }),
          ),
          Layer.provide(PreviewAutomationBroker.layer),
          Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
          Layer.provide(PreviewBrowser.layer),
          Layer.provide(layerStubServices),
          Layer.build,
        );

        const httpClient = yield* HttpClient.HttpClient;
        const post = (authorization: string, sessionId: string | undefined, body: string) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization,
              ...(sessionId === undefined
                ? {}
                : { "mcp-protocol-version": "2025-06-18", "mcp-session-id": sessionId }),
            },
            body: HttpBody.text(body, "application/json"),
          });

        const openAndList = (thread: string, provider: string, id: number) =>
          Effect.gen(function* () {
            const cred = yield* McpSessionRegistry.__testing.issue({
              threadId: ThreadId.make(thread),
              providerInstanceId: ProviderInstanceId.make(provider),
              capabilities: new Set(["orchestration"]),
            });
            const auth = cred!.config.authorizationHeader;
            const init = yield* post(
              auth,
              undefined,
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"cards","version":"1.0.0"}}}`,
            );
            expect(init.status).toBe(200);
            const listed = yield* post(
              auth,
              init.headers["mcp-session-id"]!,
              `{"jsonrpc":"2.0","id":${id},"method":"tools/list","params":{}}`,
            );
            expect(listed.status, `${provider}/${id}`).toBe(200);
            const tools = decodeRpc(yield* listed.text).result?.tools ?? [];
            const discovery = yield* cred!.config.toolDiscoveryCatalog ?? Effect.succeed("");
            return { tools, discovery, auth, sessionId: init.headers["mcp-session-id"]! };
          });

        try {
          // Default token use (from ServerSettingsService, even without syncing the module global):
          // Claude sees show_card without anthropic/alwaysLoad; Antigravity omits it; report_progress is hidden.
          registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
          McpHttpServer.registerEagerCardsCheck(() => false);
          const { tools: claudeDefault } = yield* openAndList(
            "thread-claude-default",
            "claudeAgent",
            2,
          );
          const defaultCard = claudeDefault.find((t) => t.name === "show_card");
          expect(defaultCard).toBeDefined();
          expect(defaultCard?._meta?.["anthropic/alwaysLoad"]).toBeUndefined();
          expect(claudeDefault.some((t) => t.name === "report_progress")).toBe(false);

          const { tools: agDefault } = yield* openAndList("thread-ag-default", "antigravity", 3);
          expect(agDefault.some((t) => t.name === "show_card")).toBe(false);

          // High token use via ServerSettingsService alone (module global intentionally still Default):
          // Claude sees show_card + report_progress with anthropic/alwaysLoad=true; Antigravity includes show_card.
          yield* settings.updateSettings({ agentBehavior: { tokens: "high" } });
          const { tools: claudeHigh } = yield* openAndList("thread-claude-high", "claudeAgent", 4);
          const highCard = claudeHigh.find((t) => t.name === "show_card");
          expect(highCard).toBeDefined();
          expect(highCard?._meta?.["anthropic/alwaysLoad"]).toBe(true);
          const highProgress = claudeHigh.find((t) => t.name === "report_progress");
          expect(highProgress).toBeDefined();
          expect(highProgress?._meta?.["anthropic/alwaysLoad"]).toBe(true);

          const { tools: agHigh } = yield* openAndList("thread-ag-high", "antigravity", 5);
          expect(agHigh.some((t) => t.name === "show_card")).toBe(true);

          // Bot chat at Default token use: Claude still sees anthropic/alwaysLoad=true.
          yield* settings.updateSettings({ agentBehavior: { tokens: "default" } });
          McpHttpServer.registerEagerCardsCheck((id) => id === "thread-claude-bot");
          const { tools: claudeBot } = yield* openAndList("thread-claude-bot", "claudeAgent", 6);
          const botCard = claudeBot.find((t) => t.name === "show_card");
          expect(botCard).toBeDefined();
          expect(botCard?._meta?.["anthropic/alwaysLoad"]).toBe(true);

          for (const agentId of ["devin", "hermes", "kimi", "minimax-code", "other"]) {
            yield* settings.updateProviderInstance({
              operation: "upsert",
              instanceId: ProviderInstanceId.make(`registry_${agentId}`),
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                config: { agentId, distribution: "auto" },
              },
            });
          }
          // MiniMax Code sends every tool with every request: shorter texts, and nothing left out.
          const { tools: long } = yield* openAndList("thread-long", "registry_other", 7);
          const { tools: short } = yield* openAndList("thread-short", "registry_minimax-code", 7);
          const fields = (tools: typeof long) =>
            tools.map(({ name, inputSchema }) => [
              name,
              Object.keys((inputSchema as { readonly properties?: object }).properties ?? {}),
            ]);
          expect(fields(short)).toEqual(fields(long));
          expect(short.map(({ name }) => name)).toEqual(
            expect.arrayContaining(["show_card", "merge_task"]),
          );
          const words = (tools: typeof long) =>
            JSON.stringify(tools.map(({ outputSchema: _output, ...tool }) => tool)).length;
          // Every trim of the ordinary texts brings the two closer.
          expect(words(short)).toBeLessThan(words(long) * 0.75);
          const highCatalogs = new Map<string, string[]>();
          for (const tokens of AGENT_TOKEN_LEVELS.toReversed()) {
            yield* settings.updateSettings({ agentBehavior: { tokens } });
            for (const provider of [
              "antigravity",
              "codex",
              "claudeAgent",
              "cursor",
              "grok",
              "opencode",
              "muse",
              "qwen_modelscope",
              "registry_devin",
              "registry_hermes",
              "registry_kimi",
              "registry_other",
            ]) {
              const label = `${provider}/${tokens}`;
              const { tools, discovery, auth, sessionId } = yield* openAndList(
                "thread-discovery",
                provider,
                7,
              );
              const dispatcher = tools.find(({ name }) => name === "t3_tool");
              const indexed = (dispatcher?.description ?? "")
                .split("\n")
                .slice(1)
                .map((line) => line.split(": ", 1)[0]!);
              const callable = [
                ...tools.filter(({ name }) => name !== "t3_tool").map(({ name }) => name),
                ...indexed,
              ].sort();
              for (const name of [
                "cloud_session_move",
                "cloud_session_status",
                "cloud_session_return",
              ]) {
                expect(callable.includes(name), label).toBe(false);
              }
              const compactEager = ["antigravity", "registry_kimi", "registry_hermes"];
              expect(callable.includes("show_card"), label).toBe(
                tokens !== "default" || !compactEager.includes(provider),
              );
              if (tokens === "low") {
                expect(discovery, label).toBe("");
                const expectedLow = new Set(highCatalogs.get(provider));
                expectedLow.add("merge_task");
                expect(callable, label).toEqual([...expectedLow].sort());
                if (provider === "claudeAgent") {
                  const lookup = yield* post(
                    auth,
                    sessionId,
                    `{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"t3_tool","arguments":{"name":"merge_task"}}}`,
                  );
                  expect(lookup.status).toBe(200);
                  const payload = decodeRpc(yield* lookup.text);
                  expect(payload.result?.isError).not.toBe(true);
                  expect(resultText(payload)).toContain('"name":"merge_task"');
                  expect(resultText(payload)).toContain('"inputSchema"');
                }
              } else {
                const advertised = discovery.split("\n").map((line) => line.split(" — ", 1)[0]);
                expect(advertised.sort(), label).toEqual(callable);
                if (tokens === "high") {
                  highCatalogs.set(
                    provider,
                    callable.filter((name) => name !== "report_progress"),
                  );
                }
              }
            }
          }
        } finally {
          registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
          McpHttpServer.registerEagerCardsCheck(() => false);
        }
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-cards-meta-http-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeServices.layer,
          ServerSettings.layerTest(),
        ),
      ),
    ),
);

it.effect(
  "strips wire outputSchema only on harnesses proven not to pass it to the model, with byte-identical model-facing fields",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const layerRoutes = McpHttpServer.layer.pipe(
          Layer.provide(
            Layer.mock(ComputerUseService.ComputerUseService)({
              status: () => Effect.die("unused"),
            }),
          ),
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
          Layer.provide(
            Layer.mock(DeviceService.DeviceService)({
              listSoon: idleDevices,
              state: idleDevices,
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${externalToken}`
                    ? externalScope
                    : undefined,
                ),
            }),
          ),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
            }),
          ),
          Layer.provide(
            McpSessionRegistry.layer.pipe(
              Layer.provide(AgentToolPolicy.layerDiscovery),
              Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
            ),
          ),
        );
        yield* HttpRouter.serve(layerRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed("environment-output-schema-http" as never),
            }),
          ),
          Layer.provide(PreviewAutomationBroker.layer),
          Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
          Layer.provide(PreviewBrowser.layer),
          Layer.provide(layerStubServices),
          Layer.build,
        );

        for (const agentId of [
          "claude-acp",
          "hermes",
          "kimi",
          "kimi-code",
          "qwen",
          "qwen-code",
          "mistral-vibe",
          "github-copilot-cli",
          "other",
        ]) {
          yield* settings.updateProviderInstance({
            operation: "upsert",
            instanceId: ProviderInstanceId.make(`registry_${agentId.replace(/-/g, "_")}`),
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              config: { agentId, distribution: "auto" },
            },
          });
        }
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("registry_qwen_path"),
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            config: { commandPath: "/opt/homebrew/bin/qwen", distribution: "custom" },
          },
        });
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("registry_claude_acp_path"),
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            config: { commandPath: "/usr/local/bin/claude-agent-acp", distribution: "custom" },
          },
        });
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("remote_claude"),
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
          },
        });

        const httpClient = yield* HttpClient.HttpClient;
        const post = (authorization: string, sessionId: string | undefined, body: string) =>
          httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization,
              ...(sessionId === undefined
                ? {}
                : { "mcp-protocol-version": "2025-06-18", "mcp-session-id": sessionId }),
            },
            body: HttpBody.text(body, "application/json"),
          });

        const listFor = (provider: string | null) =>
          Effect.gen(function* () {
            const auth =
              provider === null
                ? `Bearer ${externalToken}`
                : (yield* McpSessionRegistry.__testing.issue({
                    threadId: ThreadId.make(`thread-out-${provider}`),
                    providerInstanceId: ProviderInstanceId.make(provider),
                    capabilities: new Set(["orchestration", "device", "preview"]),
                  }))!.config.authorizationHeader;
            const init = yield* post(
              auth,
              undefined,
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"out-test","version":"1.0.0"}}}`,
            );
            expect(init.status).toBe(200);
            const sessionId = init.headers["mcp-session-id"]!;
            const listed = yield* post(
              auth,
              sessionId,
              `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
            );
            expect(listed.status).toBe(200);
            const tools = decodeRpc(yield* listed.text).result?.tools ?? [];
            return { auth, sessionId, tools };
          });

        const outputBytes = (tools: ReadonlyArray<{ readonly outputSchema?: unknown }>) =>
          Buffer.byteLength(
            JSON.stringify(
              tools.filter((tool) => tool.outputSchema !== undefined).map((t) => t.outputSchema),
            ),
            "utf8",
          );

        const stripOut = (tools: ReadonlyArray<{ readonly outputSchema?: unknown }>) =>
          tools.map((tool) => {
            const { outputSchema: _omitted, ...rest } = tool;
            return rest;
          });

        const codex = yield* listFor("codex");
        const codexWithoutOutput = JSON.stringify(stripOut(codex.tools));
        expect(outputBytes(codex.tools)).toBeGreaterThan(45_000);

        for (const preserved of [
          "opencode",
          "remote_opencode",
          "pi",
          "remote_pi",
          "cursor",
          "registry_mistral_vibe",
          "remote_vibe",
          "registry_github_copilot_cli",
          "registry_other",
        ]) {
          const { tools } = yield* listFor(preserved);
          expect(outputBytes(tools), preserved).toBeGreaterThan(45_000);
        }

        const external = yield* listFor(null);
        expect(outputBytes(external.tools), "external").toBeGreaterThan(25_000);

        for (const strippedFull of [
          "claudeAgent",
          "remote_claude",
          "registry_claude_acp",
          "registry_claude_acp_path",
          "grok",
          // Qwen Code defers MCP tools itself and shows only the names it is given, so every
          // tool has to be in its list.
          "registry_qwen",
          "registry_qwen_code",
          "registry_qwen_path",
          "qwen_modelscope",
        ]) {
          const { tools } = yield* listFor(strippedFull);
          expect(outputBytes(tools), strippedFull).toBe(2);
          expect(
            tools.every((tool) => !("outputSchema" in tool)),
            strippedFull,
          ).toBe(true);
          expect(JSON.stringify(tools), `${strippedFull} byte-identical model fields`).toBe(
            codexWithoutOutput,
          );
        }

        for (const strippedCompact of [
          "antigravity",
          "registry_hermes",
          "registry_kimi",
          "registry_kimi_code",
        ]) {
          const { tools } = yield* listFor(strippedCompact);
          expect(outputBytes(tools), strippedCompact).toBe(2);
          expect(
            tools.every((tool) => !("outputSchema" in tool)),
            strippedCompact,
          ).toBe(true);
          expect(tools.length, strippedCompact).toBeGreaterThan(50);
        }

        // Calling a tool on a stripped harness still succeeds and returns content + structuredContent.
        const claude = yield* listFor("claudeAgent");
        const call = yield* post(
          claude.auth,
          claude.sessionId,
          `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"device_list","arguments":{}}}`,
        );
        expect(call.status).toBe(200);
        const callResult = decodeRpc(yield* call.text).result;
        expect(callResult?.isError).not.toBe(true);
        expect(callResult?.content?.length).toBeGreaterThan(0);
        expect(callResult?.structuredContent).toBeDefined();
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-output-schema-http-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeServices.layer,
          Layer.succeed(HostProcess.Platform, "darwin"),
          ServerSettings.layerTest(),
        ),
      ),
    ),
);
