// @effect-diagnostics nodeBuiltinImport:off -- the fake CLI and its leftover child are real processes.
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import { AgentScope } from "@t3tools/shared/AgentScope";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  claudeQueryMessageStream,
  awaitClaudeAiConnectors,
  CLAUDE_AGENT_SDK_QUERY_PROTOCOL,
  claudeAiConnectorsAnswered,
  claudeLaunchMayHaveConnectors,
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQueryOpenInput,
  ClaudeCutMessageError,
  layerQueryRunner,
  spawnClaudeProcessGroup,
  watchCutClaudeMessages,
} from "./ClaudeAdapterV2.ts";
import * as ServerConfig from "../../config.ts";
import * as ClaudeConnectorMemory from "../ClaudeConnectorMemory.ts";
import { supportsEnvChdir } from "@t3tools/shared/envTrampoline";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

it.effect("logs successful task stops for replay and omits failed stops", () =>
  Effect.gen(function* () {
    const writes: unknown[] = [];
    const stopTask = vi.fn(async (_taskId: string) => {});
    const query = vi.spyOn(ClaudeSdk, "query").mockReturnValue({
      stopTask,
    } as unknown as ClaudeSdk.Query);
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const threadId = ThreadId.make("thread-stop");
    const providerSessionId = ProviderSessionId.make("session-stop");
    yield* Effect.gen(function* () {
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const session = yield* runner.open({
        threadId,
        providerSessionId,
        options: {
          sessionId: "native-session-stop",
          model: "claude-sonnet-4-6",
          tools: [],
          permissionMode: "default",
        },
      });
      writes.length = 0;
      yield* session.stopTask("workflow-task");
      assert.deepEqual(stopTask.mock.calls, [["workflow-task"]]);
      assert.deepEqual(writes, [
        {
          provider: "claudeAgent",
          protocol: CLAUDE_AGENT_SDK_QUERY_PROTOCOL,
          kind: "protocol",
          providerSessionId,
          event: {
            direction: "outgoing",
            stage: "decoded",
            payload: { type: "query.stop_task", taskId: "workflow-task" },
          },
        },
      ]);
      stopTask.mockRejectedValueOnce(new Error("Stop failed"));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(session.stopTask("failed-task"))));
      assert.equal(writes.length, 1);
    }).pipe(
      Effect.provide(
        layerQueryRunner.pipe(
          Layer.provide(
            Layer.succeed(ProviderEventLoggers, {
              native: {
                filePath: "/tmp/events.log",
                write: (event) =>
                  Effect.sync(() => {
                    writes.push(event);
                  }),
                close: () => Effect.void,
              },
              canonical: undefined,
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const realQueryRunner = layerQueryRunner.pipe(
  Layer.provide(
    Layer.succeed(ProviderEventLoggers, {
      native: undefined,
      canonical: undefined,
    }),
  ),
  Layer.provide(NodeServices.layer),
);

it.effect("forks the native transcript in each Claude account", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-history-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    const ambient = vi
      .spyOn(ClaudeSdk, "forkSession")
      .mockRejectedValue(new Error("ambient account"));
    yield* Effect.addFinalizer(() => Effect.sync(() => ambient.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const sessionId = "76543210-1234-4234-9234-123456789000";
    for (const account of ["first", "second"]) {
      const configDir = NodePath.join(root, account);
      const dir = "/fixture/workspace";
      const project = NodePath.join(configDir, "projects", "-fixture-workspace");
      NodeFS.mkdirSync(project, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(project, sessionId + ".jsonl"),
        JSON.stringify({
          type: "user",
          uuid: "76543210-1234-4234-9234-123456789001",
          parentUuid: null,
          sessionId,
          cwd: dir,
          message: { role: "user", content: account },
        }) + "\n",
      );
      const subagents = NodePath.join(project, sessionId, "subagents");
      NodeFS.mkdirSync(subagents, { recursive: true });
      const agentId = "a1234567890abcdef";
      const agentPath = NodePath.join(subagents, "agent-" + agentId);
      NodeFS.copyFileSync(NodePath.join(project, sessionId + ".jsonl"), agentPath + ".jsonl");
      const toolUseId = "toolu_" + account;
      NodeFS.writeFileSync(agentPath + ".meta.json", JSON.stringify({ toolUseId }));
      assert.equal(
        yield* runner.subagentLaunchToolUseId({
          sessionId,
          agentId,
          dir,
          configDir,
          threadId: ThreadId.make("fixture"),
          providerSessionId: ProviderSessionId.make("fixture"),
        }),
        toolUseId,
      );
      const fork = yield* runner.forkSession({
        sessionId,
        options: { dir },
        configDir,
        threadId: ThreadId.make("fixture"),
        providerSessionId: ProviderSessionId.make("fixture"),
      });
      assert.include(
        NodeFS.readFileSync(NodePath.join(project, fork.sessionId + ".jsonl"), "utf8"),
        account,
      );
    }
    assert.equal(ambient.mock.calls.length, 0);
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect.each([
  { rewound: "before the newest compaction", at: 2, copied: true },
  { rewound: "after the newest compaction", at: 6, copied: false },
])("resumes a chat rewound to $rewound", ({ at, copied }) =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-compacted-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    const sessionId = "76543210-1234-4234-9234-123456789000";
    const id = (n: number) => `76543210-1234-4234-9234-12345678900${n}`;
    const dir = "/fixture/workspace";
    const configDir = NodePath.join(root, "account");
    const project = NodePath.join(configDir, "projects", "-fixture-workspace");
    const entry = (
      n: number,
      parent: number | null,
      type: "user" | "assistant" | "system",
      fields: Record<string, unknown>,
    ) =>
      JSON.stringify({
        type,
        uuid: id(n),
        parentUuid: parent === null ? null : id(parent),
        sessionId,
        cwd: dir,
        ...fields,
      });
    const said = (role: "user" | "assistant", content: string) => ({
      message: { role, content },
    });
    NodeFS.mkdirSync(project, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(project, sessionId + ".jsonl"),
      [
        entry(1, null, "user", said("user", "first question")),
        entry(2, 1, "assistant", said("assistant", "first answer")),
        entry(3, 2, "user", said("user", "second question")),
        entry(4, null, "system", { subtype: "compact_boundary", logicalParentUuid: id(3) }),
        entry(5, 4, "user", { ...said("user", "summary"), isCompactSummary: true }),
        entry(6, 5, "assistant", said("assistant", "later answer")),
      ].join("\n") + "\n",
    );
    const querySpy = vi
      .spyOn(ClaudeSdk, "query")
      .mockImplementation(() => ({ close: () => {} }) as unknown as ClaudeSdk.Query);
    yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const session = yield* runner.open({
      threadId: ThreadId.make("fixture"),
      providerSessionId: ProviderSessionId.make("fixture"),
      options: {
        cwd: dir,
        resume: sessionId,
        resumeSessionAt: id(at),
        env: { CLAUDE_CONFIG_DIR: configDir },
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
      },
    });
    yield* session.close;
    const opened = querySpy.mock.calls[0]![0].options!;
    if (!copied) {
      assert.equal(opened.resume, sessionId);
      assert.equal(opened.resumeSessionAt, id(at));
      return;
    }
    // A copy that ends on that answer stands in, since the CLI cannot load it from the session.
    assert.notEqual(opened.resume, sessionId);
    assert.isUndefined(opened.resumeSessionAt);
    const copy = NodeFS.readFileSync(NodePath.join(project, opened.resume + ".jsonl"), "utf8");
    assert.include(copy, "first answer");
    assert.notInclude(copy, "second question");
  }).pipe(Effect.provide(realQueryRunner)),
);

const resumedMcpQueryInput = {
  threadId: ThreadId.make("thread-restart-registration"),
  providerSessionId: ProviderSessionId.make("session-restart-registration"),
  options: {
    resume: "native-resume-test",
    model: "claude-sonnet-4-6",
    tools: [],
    permissionMode: "default",
    mcpServers: {
      "t3-code": {
        type: "http",
        url: "http://localhost:3773/mcp",
        headers: { Authorization: "Bearer test-mcp-credential" },
      },
    },
  },
} satisfies ClaudeAgentSdkQueryOpenInput;

it.effect("checks a startup login on the same Claude process without sending a prompt", () =>
  Effect.gen(function* () {
    const asked = Promise.withResolvers<void>();
    const usage = vi
      .fn()
      .mockResolvedValueOnce({ rate_limits_available: true, rate_limits: { model_scoped: [] } })
      .mockResolvedValueOnce({ rate_limits_available: true, rate_limits: {} })
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockRejectedValueOnce(new Error("read ECONNRESET"))
      .mockRejectedValueOnce(Object.assign(new Error("read failed"), { code: "ETIMEDOUT" }))
      .mockImplementationOnce(() => {
        asked.resolve();
        return new Promise(() => {});
      });
    const query = vi.spyOn(ClaudeSdk, "query").mockReturnValue({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage,
      close: () => {},
    } as unknown as ClaudeSdk.Query);
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const open = (env: NodeJS.ProcessEnv) =>
      runner.open({
        threadId: resumedMcpQueryInput.threadId,
        providerSessionId: resumedMcpQueryInput.providerSessionId,
        options: {
          sessionId: "native-login",
          model: "claude-sonnet-4-6",
          tools: [],
          permissionMode: "default",
          env,
        },
      });
    const session = yield* open({});
    assert.equal(usage.mock.calls.length, 0);
    const check = session.checkLogin!;
    assert.deepEqual(yield* check, {
      rate_limits_available: true,
      rate_limits: { model_scoped: [] },
    });
    assert.deepEqual(usage.mock.calls[0], [{ skipBehaviors: true }]);
    assert.isUndefined(yield* check);
    assert.isUndefined(yield* check);
    assert.equal(yield* check, "unreachable");
    assert.equal(yield* check, "unreachable");
    const waiting = yield* check.pipe(Effect.forkChild);
    yield* Effect.promise(() => asked.promise);
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Fiber.join(waiting), "unreachable");
    yield* session.close;
    assert.equal(query.mock.calls.length, 1);
    const prompt = query.mock.calls[0]![0].prompt;
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    assert.isTrue((yield* Effect.promise(() => prompt[Symbol.asyncIterator]().next())).done);
    for (const env of [
      { CLAUDE_CODE_OAUTH_TOKEN: "saved-token" },
      { ANTHROPIC_API_KEY: "api-key" },
      { ANTHROPIC_BASE_URL: "https://synthetic.example" },
      { CLAUDE_CODE_USE_BEDROCK: "1" },
    ]) {
      const external = yield* open(env);
      assert.isUndefined(external.checkLogin);
      yield* external.close;
    }
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("reopens a stalled MCP registration before delivering the resumed prompt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registrationStarted = Promise.withResolvers<void>();
      const disposalStarted = Promise.withResolvers<void>();
      const finishDisposal = Promise.withResolvers<void>();
      const prompts: AsyncIterable<ClaudeSdk.SDKUserMessage>[] = [];
      const firstClose = vi.fn();
      const secondClose = vi.fn();
      const firstRegistration = vi.fn(() => {
        registrationStarted.resolve();
        return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
      });
      const secondRegistration = vi.fn(async () => ({
        added: ["t3-code"],
        removed: [],
        errors: {},
      }));
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ prompt }) => {
        assert.notTypeOf(prompt, "string");
        if (typeof prompt === "string") throw new Error("Expected streaming input");
        prompts.push(prompt);
        return {
          initializationResult: async () => ({}),
          setMcpServers: prompts.length === 1 ? firstRegistration : secondRegistration,
          close: prompts.length === 1 ? firstClose : secondClose,
          [Symbol.asyncDispose]: async () => {
            firstClose();
            disposalStarted.resolve();
            await finishDisposal.promise;
          },
        } as unknown as ClaudeSdk.Query;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const opening = yield* runner.open(resumedMcpQueryInput).pipe(Effect.forkChild);
      yield* Effect.promise(() => registrationStarted.promise);
      yield* TestClock.adjust("90 seconds");
      yield* Effect.promise(() => disposalStarted.promise);
      assert.equal(querySpy.mock.calls.length, 1);
      finishDisposal.resolve();
      const session = yield* Fiber.join(opening);
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

      assert.equal(firstClose.mock.calls.length, 1);
      assert.equal(secondClose.mock.calls.length, 0);
      assert.equal(querySpy.mock.calls.length, 2);
      for (const [call] of querySpy.mock.calls) {
        assert.equal(call.options?.resume, "native-resume-test");
        assert.isUndefined(call.options?.mcpServers);
      }
      assert.deepEqual(secondRegistration.mock.calls, [[resumedMcpQueryInput.options.mcpServers]]);
      const message = {
        type: "user",
        message: { role: "user", content: "Continue where you left off." },
        parent_tool_use_id: null,
        session_id: "native-resume-test",
      } satisfies ClaudeSdk.SDKUserMessage;
      yield* session.offer(message);
      assert.isTrue((yield* Effect.promise(() => prompts[0]![Symbol.asyncIterator]().next())).done);
      const delivered = yield* Effect.promise(() => prompts[1]![Symbol.asyncIterator]().next());
      assert.deepEqual(delivered.value, message);
      assert.isFalse(delivered.done);
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

const docs = (status: string) => ({ name: "claude.ai Claude Docs", status, scope: "claudeai" });
const gmail = (status: string) => ({ name: "claude.ai Gmail", status });
const own = { name: "t3-code", status: "connected", scope: "dynamic" };

it("reads whether the account's claude.ai connectors have answered", () => {
  assert.isUndefined(claudeAiConnectorsAnswered([]));
  assert.isUndefined(claudeAiConnectorsAnswered([own]));
  assert.isFalse(claudeAiConnectorsAnswered([own, docs("connected"), gmail("pending")]));
  assert.isTrue(claudeAiConnectorsAnswered([own, docs("connected"), gmail("connected")]));
  // A connector that failed or needs sign-in has answered: nothing more to wait for.
  assert.isTrue(claudeAiConnectorsAnswered([docs("failed"), gmail("needs-auth")]));
});

it("waits for connectors only where an earlier turn can have announced them", () => {
  assert.isTrue(claudeLaunchMayHaveConnectors({ resume: "native" }));
  assert.isTrue(claudeLaunchMayHaveConnectors({ resume: "native", env: { HOME: "/home" } }));
  // A new conversation has nothing announced, so nothing can be reported gone.
  assert.isFalse(claudeLaunchMayHaveConnectors({}));
  assert.isFalse(
    claudeLaunchMayHaveConnectors({
      resume: "native",
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    }),
  );
  assert.isFalse(
    claudeLaunchMayHaveConnectors({
      resume: "native",
      env: { ANTHROPIC_BASE_URL: "https://example.test" },
    }),
  );
});

it.effect("holds until the connectors answer, and never past the deadline", () =>
  Effect.gen(function* () {
    // Connected on the third look.
    let looks = 0;
    const answering = yield* awaitClaudeAiConnectors(async () => {
      looks += 1;
      return looks < 3 ? [own, docs("pending")] : [own, docs("connected")];
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("250 millis");
    assert.deepEqual(yield* Fiber.join(answering), { listed: true, answered: true, waitedMs: 200 });

    // Never listed: gives up at the deadline and says none was seen.
    const absent = yield* awaitClaudeAiConnectors(async () => [own], 1_000).pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    assert.deepEqual(yield* Fiber.join(absent), {
      listed: false,
      answered: false,
      waitedMs: 1_000,
    });

    // A CLI that cannot answer is not waited on at all.
    assert.deepEqual(
      yield* awaitClaudeAiConnectors(() => Promise.reject(new Error("no such request"))),
      { listed: false, answered: false, waitedMs: 0 },
    );

    // A status request that never returns still ends at the deadline.
    const stuck = yield* awaitClaudeAiConnectors(() => new Promise(() => {}), 1_000).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("2 seconds");
    assert.deepEqual(yield* Fiber.join(stuck), { listed: false, answered: false, waitedMs: 1_000 });
  }),
);

it.effect("delivers a resumed prompt only after the claude.ai connectors answered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const firstLook = Promise.withResolvers<void>();
      let connected = false;
      const status = vi.fn(async () => {
        firstLook.resolve();
        return [docs(connected ? "connected" : "pending")];
      });
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({}),
            setMcpServers: async () => ({ added: ["t3-code"], removed: [], errors: {} }),
            mcpServerStatus: status,
            close: () => {},
            [Symbol.asyncDispose]: async () => {},
          }) as unknown as ClaudeSdk.Query,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const opening = yield* runner.open(resumedMcpQueryInput).pipe(Effect.forkChild);
      yield* Effect.promise(() => firstLook.promise);
      yield* TestClock.adjust("300 millis");
      assert.isUndefined(opening.pollUnsafe());
      connected = true;
      yield* TestClock.adjust("100 millis");
      const session = yield* Fiber.join(opening);
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
      assert.isAtLeast(status.mock.calls.length, 2);

      // A new conversation is not held: there is nothing to report gone.
      status.mockClear();
      const { resume: _resume, ...fresh } = resumedMcpQueryInput.options;
      const created = yield* runner.open({
        ...resumedMcpQueryInput,
        options: { ...fresh, sessionId: "native-new-test" },
      });
      yield* Effect.addFinalizer(() => created.close.pipe(Effect.orDie));
      assert.equal(status.mock.calls.length, 0);
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

it.effect("holds a login without connectors once, also across restarts, until one appears", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-connectors-" });
      let servers: ReadonlyArray<ReturnType<typeof docs>> | "stuck" = "stuck";
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({}),
            setMcpServers: async () => ({ added: ["t3-code"], removed: [], errors: {} }),
            mcpServerStatus: () =>
              servers === "stuck" ? new Promise(() => {}) : Promise.resolve(servers),
            close: () => {},
            [Symbol.asyncDispose]: async () => {},
          }) as unknown as ClaudeSdk.Query,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest("/tmp", baseDir)),
      );
      const savedLogins = fileSystem
        .readFileString(`${providerStatusCacheDir}/claude-logins-without-connectors.json`)
        .pipe(Effect.orElseSucceed(() => "[]"));
      /**
       * Milliseconds the first message is held by a server that has just started, once it has
       * saved whether the login has no connectors.
       */
      const heldAfterRestart = Effect.fnUntraced(
        function* (savesNone: boolean) {
          const runner = yield* ClaudeAgentSdkQueryRunner;
          const startedAt = yield* Clock.currentTimeMillis;
          const opening = yield* runner.open(resumedMcpQueryInput).pipe(
            Effect.flatMap((session) =>
              session.close.pipe(Effect.andThen(Clock.currentTimeMillis)),
            ),
            Effect.forkChild,
          );
          // Also gives the look after an unheld launch its time.
          for (let step = 0; step < 60; step += 1) {
            yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
            yield* TestClock.adjust("100 millis");
          }
          for (let wait = 0; wait < 500; wait += 1) {
            if (((yield* savedLogins) !== "[]") === savesNone) break;
            // @effect-diagnostics-next-line globalTimers:off -- The file is written in real time.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
          }
          return (yield* Fiber.join(opening).pipe(Effect.orDie)) - startedAt;
        },
        Effect.provide(
          layerQueryRunner.pipe(
            Layer.provide(ClaudeConnectorMemory.layer),
            Layer.provide(ServerConfig.layerTest("/tmp", baseDir)),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
          ),
        ),
      );
      // A Claude too busy to say which servers it has says nothing about the login.
      assert.isAtLeast(yield* heldAfterRestart(false), 2_500);
      assert.equal(yield* savedLogins, "[]");
      servers = [];
      assert.isAtLeast(yield* heldAfterRestart(true), 2_500);
      assert.isBelow(yield* heldAfterRestart(true), 500);
      // A connector added since is noticed in the background; the next launch waits for it.
      servers = [docs("connected")];
      assert.isBelow(yield* heldAfterRestart(false), 500);
      servers = [docs("pending")];
      assert.isAtLeast(yield* heldAfterRestart(false), 2_500);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { exits: true, fresh: true },
  { exits: false, fresh: true },
  { exits: true, fresh: false },
  { exits: false, fresh: false },
])("only retries after confirmed process exit: %j", ({ exits, fresh }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const registrationStarted = Promise.withResolvers<void>();
      const cleanupProgress = Promise.withResolvers<"kill" | "retry">();
      const events = new NodeEvents.EventEmitter();
      const stdin = new NodeStream.PassThrough();
      const stdout = new NodeStream.PassThrough();
      const child = {
        stdin,
        stdout,
        killed: false,
        exitCode: null,
        kill: vi.fn(() => {
          cleanupProgress.resolve("kill");
          return true;
        }),
        on: events.on.bind(events),
        once: events.once.bind(events),
        off: events.off.bind(events),
      } satisfies ClaudeSdk.SpawnedProcess;
      const signal = yield* Effect.abortSignal;
      const disposed = vi.fn(async () => {});
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
        const first = querySpy.mock.calls.length === 1;
        if (first) {
          options?.spawnClaudeCodeProcess?.({ command: "claude", args: [], env: {}, signal });
        } else {
          cleanupProgress.resolve("retry");
        }
        return {
          initializationResult: async () => ({}),
          setMcpServers: () => {
            registrationStarted.resolve();
            return first
              ? new Promise<ClaudeSdk.McpSetServersResult>(() => {})
              : Promise.resolve({ added: ["t3-code"], removed: [], errors: {} });
          },
          close: vi.fn(),
          [Symbol.asyncDispose]: disposed,
        } as unknown as ClaudeSdk.Query;
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          querySpy.mockRestore();
          stdin.destroy();
          stdout.destroy();
        }),
      );
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const { resume, ...options } = resumedMcpQueryInput.options;
      const opening = yield* runner
        .open({
          ...resumedMcpQueryInput,
          options: {
            ...options,
            ...(fresh ? { sessionId: resume } : { resume }),
            spawnClaudeCodeProcess: () => child,
          },
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Effect.promise(() => registrationStarted.promise);
      yield* TestClock.adjust("90 seconds");

      assert.equal(yield* Effect.promise(() => cleanupProgress.promise), "kill");
      assert.equal(querySpy.mock.calls.length, 1);
      assert.deepEqual(child.kill.mock.calls, [["SIGKILL"]]);
      if (exits) events.emit("exit", null, "SIGKILL");
      else yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(opening);
      assert.equal(Exit.isSuccess(result), exits);
      if (Exit.isSuccess(result)) yield* result.value.close;
      assert.equal(querySpy.mock.calls.length, exits ? 2 : 1);
      assert.equal(disposed.mock.calls.length, 1);
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

it.effect("starts later sessions without a server that never answered, until it does", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const url = "https://asleep.fixture.invalid/mcp";
      const sets: Array<ReadonlyArray<string>> = [];
      const registrationStarted = Promise.withResolvers<void>();
      const gaveUp = Promise.withResolvers<void>();
      const joined = Promise.withResolvers<void>();
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => ({}),
            setMcpServers: async (servers: Record<string, unknown>) => {
              sets.push(Object.keys(servers));
              registrationStarted.resolve();
              if (sets.length === 1) await gaveUp.promise;
              if (sets.length === 3) joined.resolve();
              return { added: [], removed: [], errors: {} };
            },
            // As Claude Code 2 reports a server that used up its 30 seconds.
            mcpServerStatus: async () => [
              { name: "docs", status: "failed", error: "Connection timed out after 30000ms" },
            ],
            close: vi.fn(),
            [Symbol.asyncDispose]: async () => {},
          }) as unknown as ClaudeSdk.Query,
      );
      let awake = false;
      const probed: Array<RequestInit | undefined> = [];
      vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        assert.equal(input, url);
        probed.push(init);
        if (!awake) throw new Error("connect timeout");
        return new Response(null, { status: 401 });
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          querySpy.mockRestore();
          vi.unstubAllGlobals();
        }),
      );
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const { resume, ...options } = resumedMcpQueryInput.options;
      const input = {
        ...resumedMcpQueryInput,
        options: {
          ...options,
          sessionId: resume,
          mcpServers: {
            ...resumedMcpQueryInput.options.mcpServers,
            docs: { type: "http" as const, url, headers: { Authorization: "Bearer fixture" } },
          },
        },
      };
      const opening = yield* runner.open(input).pipe(Effect.forkChild);
      yield* Effect.promise(() => registrationStarted.promise);
      yield* TestClock.adjust("30 seconds");
      gaveUp.resolve();
      const first = yield* Fiber.join(opening);
      assert.deepEqual(first.lateMcpServers, []);
      yield* first.close;

      // The next session opens with no wait, and hears of the server as soon as it is back.
      const second = yield* runner.open(input);
      assert.deepEqual(second.lateMcpServers, ["docs"]);
      awake = true;
      yield* TestClock.adjust("1 minute");
      yield* Effect.promise(() => joined.promise);
      assert.deepEqual(sets, [["t3-code", "docs"], ["t3-code"], ["t3-code", "docs"]]);
      assert.isFalse(probed.some((init) => new Headers(init?.headers).has("authorization")));
      yield* second.close;
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

it.effect("retries a fresh session once after MCP registration times out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const registrationStarted = Promise.withResolvers<void>();
      const disposed = vi.fn(async () => {});
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
        const first = querySpy.mock.calls.length === 1;
        return {
          initializationResult: async () => ({}),
          setMcpServers: () => {
            registrationStarted.resolve();
            return first
              ? new Promise<ClaudeSdk.McpSetServersResult>(() => {})
              : Promise.resolve({ added: ["t3-code"], removed: [], errors: {} });
          },
          close: vi.fn(),
          [Symbol.asyncDispose]: disposed,
        } as unknown as ClaudeSdk.Query;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const { resume, ...options } = resumedMcpQueryInput.options;
      const opening = yield* runner
        .open({
          ...resumedMcpQueryInput,
          options: { ...options, sessionId: resume },
        })
        .pipe(Effect.result, Effect.forkChild);
      yield* Effect.promise(() => registrationStarted.promise);
      yield* TestClock.adjust("90 seconds");
      const result = yield* Fiber.join(opening);

      assert.equal(result._tag, "Success");
      if (result._tag === "Success") yield* result.success.close;
      assert.equal(querySpy.mock.calls.length, 2);
      assert.equal(disposed.mock.calls.length, 1);
      // A fresh ID may already have a transcript, so the retry must not open it as fresh again.
      const retry = querySpy.mock.calls[1]![0].options;
      assert.isUndefined(retry?.resume);
      assert.isString(retry?.sessionId);
      assert.notEqual(retry?.sessionId, resume);
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

it.effect.each([
  ["opens after a slow CLI boot", "120 seconds", true],
  ["times out a CLI that never boots", "5 minutes", false],
] as const)("%s", ([, bootWait, boots]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const booted = Promise.withResolvers<void>();
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
        const waiting = attempts[querySpy.mock.calls.length - 1]!;
        return {
          initializationResult: () => {
            waiting.resolve();
            return booted.promise;
          },
          // The CLI answers control requests only after it has booted.
          setMcpServers: async () => {
            waiting.resolve();
            await booted.promise;
            return { added: ["t3-code"], removed: [], errors: {} };
          },
          close: vi.fn(),
          [Symbol.asyncDispose]: async () => {},
        } as unknown as ClaudeSdk.Query;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));
      const runner = yield* ClaudeAgentSdkQueryRunner;
      const { resume, ...options } = resumedMcpQueryInput.options;
      const opening = yield* runner
        .open({ ...resumedMcpQueryInput, options: { ...options, sessionId: resume } })
        .pipe(Effect.result, Effect.forkChild);
      yield* Effect.promise(() => attempts[0]!.promise);
      yield* TestClock.adjust(bootWait);
      if (boots) booted.resolve();
      else {
        yield* Effect.raceFirst(
          Effect.promise(() => attempts[1]!.promise),
          Fiber.await(opening),
        );
        yield* TestClock.adjust(bootWait);
      }
      const result = yield* Fiber.join(opening);

      assert.equal(result._tag, boots ? "Success" : "Failure");
      assert.equal(querySpy.mock.calls.length, boots ? 1 : 2);
      if (result._tag === "Success") yield* result.success.close;
      else
        assert.equal(
          makeProviderFailure({
            cause: { _tag: "ProviderAdapterTurnStartError", cause: result.failure },
          }).message,
          "Claude timed out while starting up. Try again; if it keeps failing, check Claude and the server logs.",
        );
    }).pipe(Effect.provide(realQueryRunner)),
  ),
);

/** Writes an executable stand-in for the Claude CLI into a fresh directory. */
function fakeClaudeCli(script: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-claude-cli-"));
  const cli = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(cli, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return cli;
}

const openFakeCli = (cli: string) =>
  Effect.gen(function* () {
    const runner = yield* ClaudeAgentSdkQueryRunner;
    return yield* runner.open({
      threadId: ThreadId.make("thread-fake-cli"),
      providerSessionId: ProviderSessionId.make("session-fake-cli"),
      options: {
        sessionId: "native-session-fake-cli",
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
        pathToClaudeCodeExecutable: cli,
      },
    });
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude CLI process", () => {
  it.effect("does not treat a requested force stop as a possible OOM", () =>
    Effect.gen(function* () {
      const finished = yield* Deferred.make<NodeJS.Signals | null>();
      const child = spawnClaudeProcessGroup(
        {
          command: "/bin/sh",
          args: ["-c", "read line"],
          cwd: process.cwd(),
          env: process.env,
          signal: new AbortController().signal,
        },
        (signal) => Deferred.doneUnsafe(finished, Effect.succeed(signal)),
      );
      child.kill("SIGKILL");
      assert.isNull(yield* Deferred.await(finished));
      assert.equal(child.signalCode, "SIGKILL");
    }),
  );

  // A native cwd makes libuv wait for chdir, which a hung mount stalls with the whole server.
  it.effect("enters the cwd in the child, so a missing one fails the CLI and not the spawn", () =>
    Effect.gen(function* () {
      if (!(yield* Effect.promise(supportsEnvChdir))) return;
      const cli = fakeClaudeCli('pwd -P > "$(dirname "$0")/cwd"');
      const dir = NodePath.dirname(cli);
      const workspace = NodePath.join(dir, "work space");
      NodeFS.mkdirSync(workspace);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const exitCode = (cwd: string) =>
        Effect.promise(
          () =>
            new Promise<number | null>((resolve) => {
              const child = spawnClaudeProcessGroup(
                {
                  command: cli,
                  args: [],
                  cwd,
                  env: process.env,
                  signal: new AbortController().signal,
                },
                undefined,
                true,
              );
              assert.deepEqual(child.spawnargs.slice(0, 3), ["/usr/bin/env", "-C", cwd]);
              child.once("exit", resolve);
            }),
        );
      assert.equal(yield* exitCode(workspace), 0);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(dir, "cwd"), "utf8"),
        `${NodeFS.realpathSync(workspace)}\n`,
      );
      assert.equal(yield* exitCode(NodePath.join(dir, "missing")), 125);
    }).pipe(Effect.scoped),
  );

  // The SDK passes options an older CLI does not know, and only the CLI's stderr says so.
  it.effect.each([
    [
      "says that a CLI which does not know an option is too old",
      "echo \"error: unknown option '--private-value'\" >&2; exit 1",
      "This version of Claude is too old, so update it in Settings › Providers.",
    ],
    [
      "keeps another reason to end at once out of the message",
      'echo "could not read /home/private" >&2; exit 1',
      "Claude exited unexpectedly with code 1.",
    ],
    [
      "does not take what a running CLI quotes for its own complaint",
      `echo '{"type":"system"}'; echo "error: unknown option '--x'" >&2; exit 1`,
      "Claude exited unexpectedly with code 1.",
    ],
  ] as const)("%s", ([, script, message]) =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(script);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const cause = yield* session.messages.pipe(Stream.runDrain, Effect.flip);
      assert.equal(makeProviderFailure({ cause, class: "provider_error" }).message, message);
    }).pipe(Effect.scoped, Effect.provide(realQueryRunner)),
  );

  // The CLI stops the MCP servers it started, but not their children: a
  // plugin's `bun server.ts` outlives its `bun run` wrapper (#3089). The fake
  // CLI leaves a child running the same way. The child holds a FIFO open, so
  // its death reads as end-of-file here, with no polling.
  it.effect("stops what the CLI left running when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          'sleep 600 > "$dir/alive" &',
          'echo $! > "$dir/leftover.pid"',
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          // Only does anything when the test fails: do not leak its child.
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const stopped = yield* Deferred.make<string>();
      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          realQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: ({ command, args }) =>
                  Effect.succeed({ command, args, unit: "t3code-claude-test.scope" }),
                stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      );
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
      assert.strictEqual(yield* Deferred.await(stopped), "t3code-claude-test.scope");
    }),
  );
});

it.effect("hands on every message in order, then the error that ended them", () =>
  Effect.gen(function* () {
    const sent = Array.from(
      { length: 200 },
      (_, index) => ({ type: "system", index }) as unknown as SDKMessage,
    );
    const failure = new Error("the CLI went away");
    async function* messages() {
      for (const [index, message] of sent.entries()) {
        if (index % 40 === 0) await new Promise((resolve) => setImmediate(resolve));
        yield message;
      }
      throw failure;
    }
    const seen: Array<SDKMessage> = [];
    const error = yield* claudeQueryMessageStream(messages(), (cause) => cause as Error).pipe(
      Stream.runForEach((message) =>
        Effect.andThen(
          Effect.yieldNow,
          Effect.sync(() => void seen.push(message)),
        ),
      ),
      Effect.flip,
    );
    assert.deepEqual(seen, sent);
    assert.strictEqual(error, failure);
  }),
);

it.effect.each([
  // The CLI has nothing more to say, so without the error the turn would never end.
  ["and is the last one", ""],
  ["and the turn ends in the same piece", '{"type":"result","subtype":"success"}\n'],
])("ends with an error after the messages before the one that was cut off, %s", ([, rest]) =>
  Effect.gen(function* () {
    const stdout = new NodeStream.PassThrough();
    const message = (text: string) => ({ type: "assistant", text }) as unknown as SDKMessage;
    // The SDK's side: it hands on whole lines and drops the cut one.
    const lines = NodeReadline.createInterface({ input: stdout })[Symbol.asyncIterator]();
    const messages: AsyncIterable<SDKMessage, void> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          for (;;) {
            const line = String((await lines.next()).value);
            if (line.endsWith("}")) return { done: false as const, value: JSON.parse(line) };
          }
        },
        return: async () => ({ done: true as const, value: undefined }),
      }),
    };
    setImmediate(() => {
      stdout.write('{"type":"assistant","text":"one"}\n');
      stdout.write(`{"type":"assistant","text":"two"}\n{"type":"user","mess\n${rest}`);
    });
    const seen: Array<SDKMessage> = [];
    const error = yield* claudeQueryMessageStream(
      messages,
      (cause) => cause,
      () => stdout,
    ).pipe(
      Stream.runForEach((each) => Effect.sync(() => void seen.push(each))),
      Effect.flip,
    );
    assert.deepEqual(seen, [message("one"), message("two")]);
    assert.instanceOf(error, ClaudeCutMessageError);
  }),
);

it("tells a message that was cut off from all other output, in pieces of any size", () => {
  const whole = `{"type":"assistant","text":"${"å ".repeat(40)}"}\n`;
  const harmless = [
    // Reading started in the middle of a line.
    'end of a line","more":[1\n',
    whole,
    "\n",
    '{"type":"result"}\r\n',
    "Warning: something odd\n",
    "{\n  port: 1\n}\n",
    // The whole message still follows a lost piece of text.
    '{"type":"stream_event","event":{"del\n',
    whole,
  ].join("");
  const cuts = (output: string, size: number) => {
    const stdout = new NodeEvents.EventEmitter();
    let count = 0;
    watchCutClaudeMessages(stdout as NodeStream.Readable, () => count++);
    const bytes = Buffer.from(output);
    for (let at = 0; at < bytes.length; at += size)
      stdout.emit("data", bytes.subarray(at, at + size));
    return count;
  };
  for (const size of [1, 2, 7, 64, 4_096]) {
    assert.equal(cuts(harmless, size), 0);
    assert.equal(cuts(`${harmless}{"type":"result","resu\n${whole}`, size), 1);
    assert.equal(cuts(`${harmless}{"\n`, size), 1);
  }
});

it.effect("returns the message iterator when its reader stops early", () =>
  Effect.gen(function* () {
    let returned = 0;
    const first = { type: "system" } as unknown as SDKMessage;
    const messages: AsyncIterable<SDKMessage, void> = {
      [Symbol.asyncIterator]: () => {
        let sent = false;
        return {
          // The next message never comes, as with an idle CLI.
          next: () => {
            if (sent) return new Promise<never>(() => {});
            sent = true;
            return Promise.resolve({ done: false as const, value: first });
          },
          return: () => {
            returned += 1;
            return Promise.resolve({ done: true as const, value: undefined });
          },
        };
      },
    };
    const seen = yield* claudeQueryMessageStream(messages, (cause) => cause as Error).pipe(
      Stream.take(1),
      Stream.runCollect,
    );
    assert.deepEqual(seen, [first]);
    assert.strictEqual(returned, 1);
  }),
);
