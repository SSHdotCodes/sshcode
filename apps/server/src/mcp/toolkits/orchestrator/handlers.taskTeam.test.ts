import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EnvironmentId,
  NodeId,
  type OrchestratorMcpTaskTeamResult,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import { registerRouterActive } from "@t3tools/provider-core/server/orchestrationInstructions";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ApiKeyStore from "../../../secrets/ApiKeyStore.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as MonitorMcpService from "../../MonitorMcpService.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as Handlers from "./handlers.ts";
import { OrchestratorToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread-team-handler");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-team-handler"),
  requestNamespace: "provider-session-team-handler",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  client: undefined,
  thread: {
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "provider-session-team-handler",
  },
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const page: OrchestratorMcpTaskTeamResult = {
  tasks: [
    { taskId: NodeId.make("task-a"), status: "running", age: "3m", needsInput: true },
    {
      taskId: NodeId.make("task-b"),
      status: "unknown",
      model: "gpt-5.4",
      computer: "unknown",
      age: "2d",
    },
  ],
  total: 13,
  nextCursor: 12,
};

it.effect("task_status opts into a team page and keeps the single-task form", () =>
  Effect.gen(function* () {
    const cursors: Array<number> = [];
    const single: Array<NodeId> = [];
    const layerToolkit = McpHttpServer.toolkitRegistration(
      OrchestratorToolkit,
      Handlers.layer,
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          liveThreadsLayer,
          Layer.mock(ApiKeyStore.ApiKeyStore)({}),
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(MonitorMcpService.MonitorMcpService)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            gradeTasks: () => Effect.succeed({ saved: 0, skipped: [] }),
            taskTeamStatus: (_scope, cursor) =>
              Effect.sync(() => {
                cursors.push(cursor);
                return page;
              }),
            taskStatus: (_scope, taskId) =>
              Effect.sync(() => {
                single.push(taskId);
                return {
                  taskId,
                  childThreadId: ThreadId.make("thread-team-child"),
                  childRunId: null,
                  status: "running" as const,
                  workState: "working" as const,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                };
              }),
          }),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const invoke = (args: Record<string, unknown>, caller = scope) =>
        server
          .callTool({ name: "task_status", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const first = yield* invoke({ team: true });
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toEqual(page);
      const next = yield* invoke({ team: 12 });
      expect(next.isError).toBe(false);
      // No arguments ask about every child too.
      expect((yield* invoke({})).structuredContent).toEqual(page);
      expect(cursors).toEqual([0, 12, 0]);

      // A team page never waits, pages a report, or names one task.
      for (const args of [
        { team: true, taskId: "task-a" },
        { team: true, waitForChangeMs: 5_000 },
        { team: 12, summaryOffset: 0 },
        { waitForChangeMs: 5_000 },
      ]) {
        const refused = yield* invoke(args);
        expect(refused.isError, JSON.stringify(args)).toBe(true);
      }
      expect(cursors).toEqual([0, 12, 0]);

      const one = yield* invoke({ taskId: "task-a" });
      expect(one.isError).toBe(false);
      expect(one.structuredContent).toEqual({
        taskId: "task-a",
        status: "running",
        workState: "working",
        providerInstanceId: "codex",
      });
      const notTeam = yield* invoke({ taskId: "task-b", team: false });
      expect(notTeam.isError).toBe(false);
      expect(single).toEqual(["task-a", "task-b"]);

      const outside = yield* invoke(
        { team: true },
        {
          ...scope,
          thread: undefined,
          client: { sessionId: "external", label: "external", access: "full-access" },
        },
      );
      expect(outside.isError).toBe(true);
      expect(cursors).toEqual([0, 12, 0]);
    }).pipe(Effect.provide(layerToolkit));
  }).pipe(
    Effect.provide(Layer.mergeAll(McpServer.McpServer.layer, NodeHttpServer.layerTest)),
    Effect.scoped,
  ),
);

it.effect(
  "task_status with a grade leaves out the graded report, never a later turn's answer",
  () =>
    Effect.gen(function* () {
      const layerToolkit = McpHttpServer.toolkitRegistration(
        OrchestratorToolkit,
        Handlers.layer,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            liveThreadsLayer,
            Layer.mock(ApiKeyStore.ApiKeyStore)({}),
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(MonitorMcpService.MonitorMcpService)({}),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              gradeTasks: () => Effect.succeed({ saved: 1, skipped: [] }),
              taskStatus: (_scope, taskId) =>
                Effect.succeed({
                  taskId,
                  childThreadId: ThreadId.make("thread-team-child"),
                  childRunId: null,
                  status: "completed" as const,
                  workState: "result_available" as const,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  summary: "Done, two tests are red.",
                  latestTerminalSummary: "Both tests pass now.",
                }),
            }),
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const args = {
          taskId: "task-a",
          grades: [{ taskId: "task-a", score: 4, note: "red tests" }],
        };
        const answer = yield* server
          .callTool({ name: "task_status", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(answer.structuredContent).toEqual({
          taskId: "task-a",
          status: "completed",
          workState: "result_available",
          providerInstanceId: "codex",
          latestTerminalSummary: "Both tests pass now.",
        });
      }).pipe(Effect.provide(layerToolkit));
    }).pipe(
      Effect.provide(Layer.mergeAll(McpServer.McpServer.layer, NodeHttpServer.layerTest)),
      Effect.scoped,
    ),
);

it("documents team paging without losing single-task delivery and wait guidance", () => {
  const tool = OrchestratorToolkit.tools.task_status;
  expect(tool.description).toBe(
    "Read one subagent's status or clipped report. Use team=true for your direct children, questions first, or team=nextCursor for more. Don't poll running tasks. Wakes deliver results. Pass waitForChangeMs to wait for a status change, up to 25 seconds. summary is the original result; pass nextSummaryOffset or a wake's UTF-16 offset as summaryOffset. latestTerminal* covers later non-monitor turns, omitted when they would repeat summary. workState: working, waiting_for_children or result_available. failure may be retryable; hasPendingChildRuns flags later turns. Wakes and terminal reads ack delivery. Team reads never do.",
  );
  const schema = advertisedJsonSchema(tool) as {
    readonly properties: Record<string, { readonly description?: string }>;
  };
  expect(schema.properties.taskId?.description).toBe(
    "Task handle, full taskId, or unique clientRequestId from this parent thread.",
  );
  expect(schema.properties.team?.description).toContain("Instead of taskId");
});

it.effect("delegate_task starts a model Auto would not pick only with a reason", () =>
  Effect.gen(function* () {
    const started: Array<string | undefined> = [];
    const noted: Array<string | undefined> = [];
    let graded = 0;
    const layerToolkit = McpHttpServer.toolkitRegistration(
      OrchestratorToolkit,
      Handlers.layer,
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          liveThreadsLayer,
          Layer.mock(ApiKeyStore.ApiKeyStore)({}),
          Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
          Layer.mock(MonitorMcpService.MonitorMcpService)({}),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            gradeTasks: () =>
              Effect.sync(() => {
                graded++;
                return { saved: 0, skipped: [] };
              }),
            autoObjection: (_scope, input) =>
              Effect.succeed(input.modelReason === undefined ? "Auto would pick b." : undefined),
            noteOverruledAuto: (_scope, input, taskId) =>
              Effect.sync(() => {
                noted.push(`${taskId}: ${input.modelReason}`);
              }),
            delegateTask: (_scope, input, beforeStart) =>
              Effect.gen(function* () {
                if (beforeStart) yield* beforeStart(false);
                started.push(input.target?.model);
                return {
                  taskId: NodeId.make("task-a"),
                  childThreadId: ThreadId.make("thread-team-child"),
                  childRunId: null,
                  status: "running" as const,
                  workState: "working" as const,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                };
              }),
          }),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const delegate = (more: Record<string, unknown>) =>
        server
          .callTool({ name: "delegate_task", arguments: { task: "Fix it.", ...more } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const named = { target: { model: "a" } };
      registerRouterActive(() => true);
      const refused = yield* delegate(named);
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("Auto would pick b.");
      // Nothing happened yet, so the repeated call saves the grades it carries once.
      expect([started, graded]).toEqual([[], 0]);
      yield* delegate({ ...named, modelReason: "The user asked for it." });
      registerRouterActive(() => false);
      yield* delegate(named);
      expect(started).toEqual(["a", "a"]);
      expect(noted).toEqual(["task-a: The user asked for it."]);
    }).pipe(
      Effect.ensuring(Effect.sync(() => registerRouterActive(() => false))),
      Effect.provide(layerToolkit.pipe(Layer.provideMerge(McpServer.McpServer.layer))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
