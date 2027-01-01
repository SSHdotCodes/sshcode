import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MonitorError,
  ProviderInstanceId,
  ThreadId,
  type MonitorInfo,
  type MonitorStartInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { McpSchema, McpServer } from "effect/ai";

import * as MonitorService from "../monitors/MonitorService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as MonitorMcpService from "./MonitorMcpService.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as Handlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";

const threadId = ThreadId.make("thread:monitor-mcp");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:test"),
  requestNamespace: "provider:test",
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId,
    providerSessionId: "session:test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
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

const withToolkit = <A, E, R>(
  test: (input: {
    readonly invoke: (
      name: string,
      args: Record<string, unknown>,
      caller?: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InternalError | McpSchema.InvalidParams>;
    readonly caller: Ref.Ref<OrchestrationV2ThreadShell>;
    readonly threadLock: KeyedLock.KeyedLock<ThreadId>;
    readonly roster: Ref.Ref<ReadonlyArray<MonitorInfo>>;
    readonly starts: Ref.Ref<
      ReadonlyArray<
        MonitorStartInput & {
          readonly cwd: string;
          readonly threadId: ThreadId;
          readonly requestNamespace: string;
        }
      >
    >;
  }) => Effect.Effect<A, E, R>,
  stopping: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const threadLock = yield* KeyedLock.make<ThreadId>();
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>({
      ...liveThreadShell(threadId),
      worktreePath: "/scratch/projectless-chat",
    });
    const starts = yield* Ref.make<
      ReadonlyArray<
        MonitorStartInput & {
          readonly cwd: string;
          readonly threadId: ThreadId;
          readonly requestNamespace: string;
        }
      >
    >([]);
    const roster = yield* Ref.make<ReadonlyArray<MonitorInfo>>([]);
    return yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return yield* test({
        invoke: (name, args, invocation = scope) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            ),
        caller,
        threadLock,
        roster,
        starts,
      });
    }).pipe(
      Effect.provide(
        McpHttpServer.toolkitRegistration(OrchestratorToolkit, Handlers.layer).pipe(
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(MonitorMcpService.layer),
          Layer.provide(Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, threadLock)),
          Layer.provide(Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
          Layer.provide(Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({})),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Ref.get(caller),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeed(Option.none()),
            }),
          ),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
              start: (input) =>
                Ref.update(starts, (current) => [...current, input]).pipe(
                  Effect.andThen(
                    Ref.set(roster, [
                      {
                        monitorId: "monitor:test",
                        threadId: input.threadId,
                        description: input.description,
                        startedAt: 0,
                        timeoutMs: 3_600_000,
                        persistent: false,
                        output: "recent fixture output",
                      },
                    ]),
                  ),
                  Effect.as({
                    monitorId: "monitor:test",
                    ...(input.clientRequestId === "used" ? { ended: true } : {}),
                    ...(input.clientRequestId === "reserved" ? { untracked: true } : {}),
                  }),
                ),
              list: () => Ref.get(roster),
              stop: (_threadId, monitorId) =>
                monitorId === "monitor:foreign"
                  ? Effect.fail(new MonitorError({ reason: "not-found" }))
                  : monitorId !== "monitor:test"
                    ? Effect.succeed(false)
                    : stopping.pipe(Effect.andThen(Ref.set(roster, [])), Effect.as(true)),
            }),
          ),
          Layer.provideMerge(McpServer.McpServer.layer),
        ),
      ),
    );
  }).pipe(Effect.scoped);

describe("monitor MCP tools", () => {
  it.effect("refuses a misspelled option or conflicting retry keys before starting a command", () =>
    withToolkit(({ invoke, starts }) =>
      Effect.gen(function* () {
        for (const extra of [{ durble: true }, { clientRequestId: "one", requestId: "two" }]) {
          const result = yield* invoke("monitor_start", {
            command: "make",
            description: "Build",
            ...extra,
          });
          expect(result.isError).toBe(true);
          expect(result.content[0]).toMatchObject({
            text: expect.stringContaining("durble" in extra ? "durble" : "requestId"),
          });
        }
        expect(yield* Ref.get(starts)).toHaveLength(0);
      }),
    ),
  );

  it.effect(
    "reads an ignore-case prefix, drops options durable covers, and explains a bad regex",
    () =>
      withToolkit(({ invoke, starts }) =>
        Effect.gen(function* () {
          const base = { command: "make", description: "build" };
          const started = yield* invoke("monitor_start", {
            ...base,
            durable: "true",
            restartable: true,
            silenceMs: 600_000,
            wakeOn: "(?i)error|failed",
          });
          expect(started.isError).toBe(false);
          expect(started.structuredContent).toMatchObject({
            wakePolicy: "Matches + exit",
            warning: "Durable monitors ignore restartable and silenceMs.",
          });
          const [input] = yield* Ref.get(starts);
          expect(input).toMatchObject({ durable: true, wakeOn: "(?i:error|failed)" });
          expect(input).not.toHaveProperty("restartable");
          expect(input).not.toHaveProperty("silenceMs");
          // The same written as in code. Without flags it may be a path to wait for.
          for (const [wakeOn, read] of [
            ["/error|failed/i", "(?i:error|failed)"],
            ["/^ok$/gm", "(?m:^ok$)"],
            ["/done/g", "done"],
            ["/tmp/out/", "/tmp/out/"],
            ["/tmp/build.log", "/tmp/build.log"],
          ]) {
            yield* invoke("monitor_start", { ...base, wakeOn });
            expect((yield* Ref.get(starts)).at(-1)?.wakeOn).toBe(read);
          }
          const before = (yield* Ref.get(starts)).length;
          const refused = yield* invoke("monitor_start", { ...base, wakeOn: "done (" });
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("not a valid JavaScript regex");
          expect(yield* Ref.get(starts)).toHaveLength(before);
        }),
      ),
  );

  it.effect("says that nothing was started for a request id whose monitor is over", () =>
    withToolkit(({ invoke }) =>
      Effect.gen(function* () {
        const base = { command: "echo", description: "Watch it" };
        const repeated = yield* invoke("monitor_start", { ...base, clientRequestId: "used" });
        expect(repeated.structuredContent).toEqual({
          monitorId: "monitor:test",
          wakePolicy: "None",
          warning:
            "Nothing was started: the monitor with this clientRequestId has ended. Use a new clientRequestId to run it again.",
        });
        const fresh = yield* invoke("monitor_start", { ...base, clientRequestId: "new" });
        expect(fresh.structuredContent).not.toHaveProperty("warning");
        const uncertain = yield* invoke("monitor_start", {
          ...base,
          durable: true,
          clientRequestId: "reserved",
        });
        expect(uncertain.structuredContent).toMatchObject({
          wakePolicy: "None",
          warning: expect.stringContaining("Check the earlier result or logPath"),
        });
      }),
    ),
  );

  it.effect("starts in the calling thread's scratch/worktree directory, lists and stops", () =>
    withToolkit(({ invoke, starts }) =>
      Effect.gen(function* () {
        const result = yield* invoke("monitor_start", {
          command: "until curl -sf localhost:8080; do sleep 5; done; echo ready",
          description: "Wait for server",
          clientRequestId: "retry",
        });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toEqual({
          monitorId: "monitor:test",
          wakePolicy: "Throttled output + exit",
        });
        expect((yield* Ref.get(starts))[0]).toMatchObject({
          cwd: "/scratch/projectless-chat",
          threadId,
          requestNamespace: "provider:test",
          clientRequestId: "retry",
        });
        const listed = (yield* invoke("monitor_list", {})).structuredContent;
        expect(listed).toMatchObject({ monitors: [{ description: "Wait for server" }] });
        expect(listed).not.toHaveProperty("notice");
        expect((listed as { monitors: object[] }).monitors[0]).toEqual({
          monitorId: "monitor:test",
          description: "Wait for server",
          age: "0s",
          timeoutMs: 3_600_000,
        });
        // An id that never was must not read like a job that has ended.
        expect(
          (yield* invoke("monitor_stop", { monitorId: "monitor:old" })).structuredContent,
        ).toEqual({ stopped: false, running: ["monitor:test (Wait for server)"] });
        // Asking again with nothing changed says the monitor wakes the thread itself.
        expect((yield* invoke("monitor_list", {})).structuredContent).toMatchObject({
          monitors: [{ description: "Wait for server" }],
          notice: expect.stringContaining(
            "Monitor exit (or output selected by its policy) wakes this thread",
          ),
        });
        expect(
          (yield* invoke("monitor_list", { includeOutput: true })).structuredContent,
        ).toMatchObject({ monitors: [{ output: "recent fixture output" }] });
        expect(
          (yield* invoke("monitor_stop", { monitorId: "monitor:test" })).structuredContent,
        ).toEqual({ stopped: true });
        expect((yield* invoke("monitor_list", {})).structuredContent).toEqual({ monitors: [] });
        expect((yield* invoke("monitor_stop", { monitorId: "monitor:foreign" })).isError).toBe(
          true,
        );
      }),
    ),
  );

  it.effect("keeps the chat usable while a monitor takes its time to stop", () =>
    Effect.gen(function* () {
      const stopStarted = yield* Deferred.make<void>();
      const processExited = yield* Deferred.make<void>();
      yield* withToolkit(
        ({ invoke, threadLock }) =>
          Effect.gen(function* () {
            const stop = yield* invoke("monitor_stop", { monitorId: "monitor:test" }).pipe(
              Effect.forkChild,
            );
            yield* Deferred.await(stopStarted);
            // Every message, steer and Stop of this chat runs under its command lock.
            expect(yield* threadLock.activeKeys).toEqual([]);
            expect((yield* invoke("monitor_list", {})).isError).toBe(false);
            yield* Deferred.succeed(processExited, undefined);
            expect((yield* Fiber.join(stop)).structuredContent).toEqual({ stopped: true });
          }),
        Deferred.succeed(stopStarted, undefined).pipe(
          Effect.andThen(Deferred.await(processExited)),
        ),
      );
    }),
  );

  it.effect("returns fresh output without an unchanged notice when the monitor stays running", () =>
    withToolkit(({ invoke, roster }) =>
      Effect.gen(function* () {
        const monitor = {
          monitorId: "monitor:test",
          threadId,
          description: "Collect output",
          startedAt: 0,
          timeoutMs: null,
          persistent: false,
        };
        yield* Ref.set(roster, [{ ...monitor, output: "first line" }]);
        const first = yield* invoke("monitor_list", { includeOutput: true });
        expect(first.structuredContent).toMatchObject({ monitors: [{ output: "first line" }] });
        expect(first.structuredContent).not.toHaveProperty("notice");

        yield* Ref.set(roster, [{ ...monitor, output: "second line" }]);
        const second = yield* invoke("monitor_list", { includeOutput: true });
        expect(second.structuredContent).toMatchObject({ monitors: [{ output: "second line" }] });
        expect(second.structuredContent).not.toHaveProperty("notice");
      }),
    ),
  );

  it.effect.each([
    [{ wakeOn: false }, "Exit only"],
    [{ wakeOn: "^ready" }, "Matches + exit"],
    [{ durable: true }, "Exit only"],
    [{ durable: true, wakeOn: "^ready" }, "Matches + exit"],
  ] as const)("reports the wake policy for %j", ([options, wakePolicy]) =>
    withToolkit(({ invoke }) =>
      Effect.gen(function* () {
        const result = yield* invoke("monitor_start", {
          command: "watch",
          description: "Watch",
          ...options,
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ wakePolicy });
      }),
    ),
  );

  it.effect(
    "refuses outside clients, stale providers, archived threads and supervised callers",
    () =>
      withToolkit(({ invoke, caller, starts }) =>
        Effect.gen(function* () {
          const input = { command: "echo ready", description: "Ready" };
          const base = yield* Ref.get(caller);
          expect(
            (yield* invoke("monitor_start", input, { ...scope, thread: undefined })).isError,
          ).toBe(true);
          for (const changed of [
            { activeRunId: null },
            { providerInstanceId: ProviderInstanceId.make("other") },
            { archivedAt: base.createdAt },
            { runtimeMode: "approval-required" as const },
            { interactionMode: "plan" as const },
          ]) {
            yield* Ref.set(caller, { ...base, ...changed });
            expect((yield* invoke("monitor_start", input)).isError).toBe(true);
          }
          expect(yield* Ref.get(starts)).toEqual([]);
        }),
      ),
  );

  it.effect("rejects invalid timeouts at the MCP schema boundary", () =>
    withToolkit(({ invoke, starts }) =>
      Effect.gen(function* () {
        for (const timeoutMs of [0, -1, 86_400_001, 1.5]) {
          const result = yield* invoke("monitor_start", {
            command: "echo ready",
            description: "Ready",
            timeoutMs,
          }).pipe(Effect.result);
          expect(result._tag === "Failure" || result.success.isError === true).toBe(true);
        }
        expect(yield* Ref.get(starts)).toEqual([]);
      }),
    ),
  );

  it.effect("starts a stream piped into a buffering filter and warns with the fix", () =>
    withToolkit(({ invoke, starts }) =>
      Effect.gen(function* () {
        const command =
          "ssh host 'journalctl -f -u job' | grep --line-buffered Error | cut -c1-900";
        const result = yield* invoke("monitor_start", { command, description: "Job errors" });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ monitorId: expect.any(String) });
        expect(JSON.stringify(result.structuredContent)).toContain("fflush()");
        expect((yield* Ref.get(starts)).map((start) => start.command)).toEqual([command]);
        const clean = yield* invoke("monitor_start", {
          command: "tail -f app.log | grep --line-buffered Error",
          description: "Clean",
        });
        expect(clean.structuredContent).not.toHaveProperty("warning");
      }),
    ),
  );
});
