import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  CodexSettings,
  EnvironmentId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as CodexError from "effect-codex-app-server/errors";
import * as CodexClient from "effect-codex-app-server/client";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapter from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  CODEX_SIDE_CONVERSATION_BOUNDARY,
  CODEX_SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
} from "../provider/CodexSideConversation.ts";

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const testLayer = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer);
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const inputFor = Effect.fnUntraced(function* (driver: "claudeAgent" | "codex") {
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("native-side-test");
  const providerInstanceId = ProviderInstanceId.make(driver);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread"),
    driver: driver === "codex" ? CodexAdapter.CODEX_DRIVER_KIND : ClaudeAdapter.CLAUDE_PROVIDER,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: driver === "codex" ? CodexAdapter.CODEX_DRIVER_KIND : ClaudeAdapter.CLAUDE_PROVIDER,
      nativeId: "native-parent",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  return {
    threadId,
    providerThread,
    modelSelection: {
      instanceId: providerInstanceId,
      model: "test-model",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimePolicy,
  };
});

describe("native side chat mechanisms", () => {
  it.effect(
    "Claude reuses one SDK side-question process and its native history without a provider turn",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        let opens = 0;
        const questions: Array<unknown> = [];
        const asking = yield* Deferred.make<void>();
        const tightened = yield* Deferred.make<void>();
        let closes = 0;
        let options: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
        const adapter = yield* ClaudeAdapter.makeClaudeAdapterV2({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: yield* decodeClaudeSettings({}),
          environment: {},
          attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "side-claude-" }),
          fileSystem,
          path: yield* Path.Path,
          crypto: yield* Crypto.Crypto,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.die("Side questions must not allocate a new native session"),
            forkSession: () => Effect.die("Side questions use the SDK control request"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            assertComplete: Effect.void,
            open: (input) =>
              Effect.sync(() => {
                opens++;
                options = input.options;
                return {
                  messages: Stream.never,
                  offer: () => Effect.die("No provider turns for a side question"),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.sync(() => {
                    closes++;
                  }),
                  askSideQuestion: (question, history) =>
                    question === "pending"
                      ? Deferred.succeed(asking, undefined).pipe(Effect.andThen(Effect.never))
                      : Effect.sync(() => {
                          questions.push({ question, history });
                          return { response: `answer: ${question}`, synthetic: false };
                        }),
                };
              }),
          },
        });
        const input = yield* inputFor("claudeAgent");
        const chat = yield* adapter.openSideChat!({
          ...input,
          current: Effect.succeed({
            providerThread: input.providerThread,
            permissionsTightened: Deferred.await(tightened),
          }),
        });
        assert.equal(
          yield* chat.ask({ prompt: "first", onUpdate: () => Effect.void }),
          "answer: first",
        );
        assert.equal(
          yield* chat.ask({ prompt: "second", onUpdate: () => Effect.void }),
          "answer: second",
        );
        assert.equal(opens, 1);
        assert.deepEqual(questions, [
          { question: "first", history: [] },
          { question: "second", history: [{ question: "first", response: "answer: first" }] },
        ]);
        assert.equal(options?.resume, "native-parent");
        assert.equal(options?.forkSession, true);
        assert.equal(options?.cwd, "/workspace");
        assert.equal(options?.model, "test-model");

        const pending = yield* chat
          .ask({ prompt: "pending", onUpdate: () => Effect.void })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(asking);
        yield* Deferred.succeed(tightened, undefined);
        assert.include(String(yield* Fiber.join(pending)), "permissions changed");
        assert.equal(closes, 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("Claude's empty side answer is a failure, and stays out of the history", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const histories: Array<unknown> = [];
      const adapter = yield* ClaudeAdapter.makeClaudeAdapterV2({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: yield* decodeClaudeSettings({}),
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "side-claude-" }),
        fileSystem,
        path: yield* Path.Path,
        crypto: yield* Crypto.Crypto,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.die("Side questions must not allocate a new native session"),
          forkSession: () => Effect.die("Side questions use the SDK control request"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              messages: Stream.never,
              offer: () => Effect.die("No provider turns for a side question"),
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              stopTask: () => Effect.void,
              interrupt: Effect.void,
              close: Effect.void,
              // Claude Code answers `null` when the model wrote nothing.
              askSideQuestion: (question, history) =>
                Effect.sync(() => {
                  histories.push(history);
                  return question === "first" ? null : { response: "answer", synthetic: false };
                }),
            }),
        },
      });
      const chat = yield* adapter.openSideChat!(yield* inputFor("claudeAgent"));
      const ask = (prompt: string) => chat.ask({ prompt, onUpdate: () => Effect.void });
      const failure = yield* Effect.flip(ask("first"));
      assert.include(failure.message, "Claude gave no answer");
      assert.equal(yield* ask("second"), "answer");
      assert.deepEqual(histories, [[], []]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("Claude follows the thread after opening while no CLI ran", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const forks: Array<ClaudeAdapter.ClaudeAgentSdkQueryOptions> = [];
      let closes = 0;
      const adapter = yield* ClaudeAdapter.makeClaudeAdapterV2({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: yield* decodeClaudeSettings({}),
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "side-claude-" }),
        fileSystem,
        path: yield* Path.Path,
        crypto: yield* Crypto.Crypto,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.die("Side questions must not allocate a new native session"),
          forkSession: () => Effect.die("Side questions use the SDK control request"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          assertComplete: Effect.void,
          open: (input) =>
            Effect.sync(() => {
              const head = input.options.resumeSessionAt;
              forks.push(input.options);
              return {
                messages: Stream.never,
                offer: () => Effect.die("No provider turns for a side question"),
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.sync(() => {
                  closes++;
                }),
                askSideQuestion: (question) =>
                  Effect.succeed({
                    response: `fork ${head ?? "start"}: ${question}`,
                    synthetic: false,
                  }),
              };
            }),
        },
      });
      const input = yield* inputFor("claudeAgent");
      // Opened right after a restart: no CLI runs and the fork starts at the old head.
      let current: ProviderAdapter.ProviderAdapterV2SideChatCurrent = {
        providerThread: input.providerThread,
      };
      const chat = yield* adapter.openSideChat!({
        ...input,
        current: Effect.sync(() => current),
      });
      const ask = (prompt: string) => chat.ask({ prompt, onUpdate: () => Effect.void });
      assert.equal(yield* ask("first"), "fork start: first");

      // The main thread took a turn: the next question forks at the new head.
      current = {
        providerThread: {
          ...input.providerThread,
          nativeConversationHeadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId: "head-2",
            strength: "strong",
          },
        },
      };
      assert.equal(yield* ask("second"), "fork head-2: second");
      assert.equal(yield* ask("again"), "fork head-2: again");
      assert.deepEqual(
        forks.map((fork) => fork.resumeSessionAt),
        [undefined, "head-2"],
      );
      assert.equal(closes, 1);

      // A normal turn changes the ordinal even when there is no rollback head.
      current = { providerThread: { ...input.providerThread, lastRunOrdinal: 2 } };
      yield* ask("after turn");
      assert.equal(forks.length, 3);
      current = {
        ...current,
        providerThread: {
          ...current.providerThread,
          nativeThreadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId: "native-replacement",
            strength: "strong",
          },
        },
      };
      yield* ask("after reset");
      assert.equal(forks.at(-1)?.resume, "native-replacement");
      assert.isUndefined(forks.at(-1)?.resumeSessionAt);

      current = { ...current, modelSelection: { ...input.modelSelection, model: "new-model" } };
      yield* ask("after model change");
      assert.equal(forks.at(-1)?.model, "new-model");
      current = { ...current, runtimePolicy: { ...input.runtimePolicy, interactionMode: "plan" } };
      yield* ask("after policy change");
      assert.equal(forks.at(-1)?.permissionMode, "plan");
      current = {
        ...current,
        providerThread: {
          ...current.providerThread,
          nativeThreadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId: "another-replacement",
            strength: "strong",
          },
          nativeConversationHeadRef: {
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeId: "replacement-head",
            strength: "strong",
          },
        },
      };
      yield* ask("after another reset");
      assert.equal(forks.at(-1)?.resume, "another-replacement");
      assert.equal(forks.at(-1)?.resumeSessionAt, "replacement-head");
      assert.equal(closes, 6);

      // The thread's CLI is running again: it answers, with the chat's history.
      const liveQuestions: Array<unknown> = [];
      const liveRuntime: Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "askSideQuestion"> =
        {
          askSideQuestion: (request) =>
            Effect.sync(() => {
              liveQuestions.push({ question: request.question, history: request.history });
              return Option.some({ response: `live: ${request.question}` });
            }),
        };
      current = {
        ...current,
        liveRuntime: liveRuntime as ProviderAdapter.ProviderAdapterV2SessionRuntime,
      };
      assert.equal(yield* ask("third"), "live: third");
      assert.equal(forks.length, 7);
      assert.deepEqual(liveQuestions, [
        {
          question: "third",
          history: [
            { question: "first", response: "fork start: first" },
            { question: "second", response: "fork head-2: second" },
            { question: "again", response: "fork head-2: again" },
            { question: "after turn", response: "fork start: after turn" },
            { question: "after reset", response: "fork start: after reset" },
            { question: "after model change", response: "fork start: after model change" },
            { question: "after policy change", response: "fork start: after policy change" },
            {
              question: "after another reset",
              response: "fork replacement-head: after another reset",
            },
          ],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("Codex keeps one ephemeral fork with its boundary and reuses it for follow-ups", () =>
    Effect.gen(function* () {
      const requests: Array<{ method: string; params: unknown }> = [];
      const handlers = new Map<
        string,
        (payload: never) => Effect.Effect<void, CodexError.CodexAppServerError>
      >();
      const serverRequests = new Map<
        string,
        (payload: never) => Effect.Effect<unknown, CodexError.CodexAppServerError>
      >();
      const responses: unknown[] = [];
      const activityLabels: string[] = [];
      const sleepStatuses: string[] = [];
      let turns = 0;
      const client = yield* CodexClient.CodexAppServerClient.pipe(
        Effect.provide(
          Layer.mock(CodexClient.CodexAppServerClient)({
            raw: {} as never,
            request: (method, params) =>
              Effect.gen(function* () {
                requests.push({ method, params });
                if (method === "thread/fork") return { thread: { id: "ephemeral-fork" } } as never;
                if (method === "config/read")
                  return { config: { model_reasoning_effort: "high" } } as never;
                if (method === "turn/start") {
                  turns++;
                  responses.push(
                    yield* serverRequests.get("mcpServer/elicitation/request")!({
                      threadId: "ephemeral-fork",
                      serverName: "example",
                      elicitationId: "request-1",
                      mode: "url",
                    } as never),
                  );
                  yield* handlers.get("item/started")!({
                    threadId: "ephemeral-fork",
                    item: { type: "sleep", id: "sleep", durationMs: 1500 },
                  } as never).pipe(Effect.orDie);
                  if (turns === 1)
                    yield* handlers.get("item/completed")!({
                      threadId: "ephemeral-fork",
                      item: { type: "sleep", id: "sleep", durationMs: 1500 },
                    } as never).pipe(Effect.orDie);
                  responses.push(
                    yield* serverRequests.get("item/tool/requestUserInput")!({
                      threadId: "ephemeral-fork",
                      itemId: "question-1",
                    } as never),
                  );
                  yield* handlers.get("item/agentMessage/delta")!({
                    threadId: "ephemeral-fork",
                    itemId: `answer-${requests.length}`,
                    delta: "complete answer",
                  } as never).pipe(Effect.orDie);
                  yield* handlers.get("turn/completed")!({
                    threadId: "ephemeral-fork",
                    turn: { status: turns === 1 ? "completed" : "interrupted" },
                  } as never).pipe(Effect.orDie);
                }
                return {} as never;
              }),
            notify: () => Effect.void,
            handleServerRequest: (method, handler) =>
              Effect.sync(() => {
                serverRequests.set(method, handler);
              }),
            handleServerNotification: (method, handler) =>
              Effect.sync(() => {
                handlers.set(method, handler);
              }),
          }),
        ),
      );
      let opens = 0;
      const adapter = yield* CodexAdapter.makeCodexAdapterV2({
        instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
        settings: yield* decodeCodexSettings({}),
        environment: {},
        clientFactory: {
          open: () =>
            Effect.sync(() => {
              opens++;
              return client;
            }),
        },
        crypto: yield* Crypto.Crypto,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ServerConfig.ServerConfig,
      });
      const input = yield* inputFor("codex");
      const chat = yield* adapter.openSideChat!({
        ...input,
        current: Effect.sync(() => ({
          providerThread: input.providerThread,
          modelSelection: {
            ...input.modelSelection,
            options: [
              { id: "reasoningEffort", value: turns === 0 ? "xhigh" : "low" },
              ...(turns === 0 ? [{ id: "serviceTier", value: "priority" }] : []),
            ],
          },
        })),
      });
      assert.equal(
        yield* chat.ask({
          prompt: "first",
          onUpdate: (update) =>
            Effect.sync(() => {
              if (update.type === "activity") {
                activityLabels.push(update.activity.label);
                if (update.activity.id === "sleep") sleepStatuses.push(update.activity.status);
              }
            }),
        }),
        "complete answer",
      );
      assert.equal(
        yield* chat.ask({
          prompt: "second",
          onUpdate: (update) =>
            Effect.sync(() => {
              if (update.type === "activity" && update.activity.id === "sleep")
                sleepStatuses.push(update.activity.status);
            }),
        }),
        "complete answer",
      );
      assert.equal(opens, 1);
      assert.deepEqual(responses, [
        { action: "decline" },
        { answers: {} },
        { action: "decline" },
        { answers: {} },
      ]);
      assert.deepEqual(activityLabels, [
        "Side conversation cannot answer an MCP request",
        "Wait 1.5s",
        "Waited 1.5s",
        "Side conversation cannot answer a tool question",
      ]);
      assert.deepEqual(sleepStatuses, ["running", "completed", "running", "failed"]);
      assert.equal(requests.filter((request) => request.method === "thread/fork").length, 1);
      assert.deepInclude(requests.find((request) => request.method === "thread/fork")?.params, {
        threadId: "native-parent",
        ephemeral: true,
        excludeTurns: true,
        developerInstructions: CODEX_SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
      });
      assert.deepEqual(
        requests.find((request) => request.method === "thread/inject_items")?.params,
        {
          threadId: "ephemeral-fork",
          items: [
            {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: CODEX_SIDE_CONVERSATION_BOUNDARY }],
            },
          ],
        },
      );
      const starts = requests.filter((request) => request.method === "turn/start");
      assert.equal(starts.length, 2);
      assert.deepInclude(starts[0]?.params, { effort: "xhigh" });
      assert.deepInclude(starts[1]?.params, { effort: "low" });
      assert.deepInclude(starts[0]?.params, { serviceTier: "priority" });
      // Codex stays on Fast if the next turn omits the tier.
      assert.deepInclude(starts[1]?.params, { serviceTier: null });
      assert.equal(
        requests.some((request) => request.method === "thread/start"),
        false,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer,
          ServerConfig.layerTest(process.cwd(), { prefix: "side-codex-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );

  const makeCodexSide = Effect.fnUntraced(function* (
    reply?: (
      turnId: string,
      emit: (method: string, params: object) => Effect.Effect<void>,
    ) => Effect.Effect<void>,
  ) {
    const turnStarts: Array<{
      readonly sandboxPolicy: { readonly type: string };
      readonly approvalPolicy: unknown;
      readonly approvalsReviewer: string;
      readonly additionalContext?: Record<string, { readonly value: string }>;
    }> = [];
    const handlers = new Map<
      string,
      (payload: never) => Effect.Effect<void, CodexError.CodexAppServerError>
    >();
    const client = yield* CodexClient.CodexAppServerClient.pipe(
      Effect.provide(
        Layer.mock(CodexClient.CodexAppServerClient)({
          raw: {} as never,
          request: (method, params) =>
            Effect.gen(function* () {
              if (method === "thread/fork") return { thread: { id: "ephemeral-fork" } } as never;
              if (method === "config/read")
                return { config: { model_reasoning_effort: "high" } } as never;
              if (method === "turn/start") {
                turnStarts.push(params as never);
                const turnId = `turn-${turnStarts.length}`;
                if (reply) {
                  yield* reply(
                    turnId,
                    (method, params) =>
                      handlers
                        .get(method)?.({
                          threadId: "ephemeral-fork",
                          turnId,
                          ...params,
                        } as never)
                        .pipe(Effect.orDie) ?? Effect.void,
                  );
                  return { turn: { id: turnId, status: "inProgress", items: [] } } as never;
                }
                yield* handlers.get("turn/completed")!({
                  threadId: "ephemeral-fork",
                  turn: { status: "completed" },
                } as never).pipe(Effect.orDie);
              }
              return {} as never;
            }),
          notify: () => Effect.void,
          handleServerRequest: () => Effect.void,
          handleServerNotification: (method, handler) =>
            Effect.sync(() => {
              handlers.set(method, handler);
            }),
        }),
      ),
    );
    const crypto = yield* Crypto.Crypto;
    const adapter = yield* CodexAdapter.makeCodexAdapterV2({
      instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
      settings: yield* decodeCodexSettings({}),
      environment: {},
      clientFactory: { open: () => Effect.succeed(client) },
      crypto,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ServerConfig.ServerConfig,
    });
    const input = yield* inputFor("codex");
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make("test"),
      threadId: input.threadId,
      providerSessionId: "side-context-session",
      providerInstanceId: input.providerThread.providerInstanceId,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer test",
      browserToolsAvailable: true,
    });
    return { adapter, crypto, input, turnStarts };
  });

  it.effect.each(["summary", "late events"] as const)(
    "keeps the right final answer on each Codex side question (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { adapter, input } = yield* makeCodexSide((id, emit) =>
          Effect.gen(function* () {
            const first = id === "turn-1";
            const reply = {
              type: "agentMessage",
              id: `answer-${id}`,
              phase: "final_answer",
              text: first ? "First" : "Second \ue200cite\ue202turn1search1\ue201.",
            };
            if (!first && scenario === "late events") {
              yield* emit("item/agentMessage/delta", {
                turnId: "turn-1",
                itemId: "stale",
                delta: "Stale",
              });
              yield* emit("turn/completed", {
                turn: { id: "turn-1", status: "completed", items: [] },
              });
            }
            if (first || scenario === "late events") {
              yield* emit("item/completed", { item: reply });
            } else {
              yield* emit("item/agentMessage/delta", { itemId: "draft", delta: "Sec" });
            }
            yield* emit("turn/completed", {
              turn: { id, status: "completed", itemsView: "summary", items: [reply] },
            });
          }),
        );
        const chat = yield* adapter.openSideChat!(input);
        assert.equal(yield* chat.ask({ prompt: "One", onUpdate: () => Effect.void }), "First");
        const shown: string[] = [];
        const answer = yield* chat.ask({
          prompt: "Two",
          onUpdate: (update) =>
            Effect.sync(() => {
              if (update.type === "text") shown.push(update.text);
            }),
        });
        assert.equal(answer, "Second.");
        assert.notInclude(shown.join(" "), "Stale");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            testLayer,
            ServerConfig.layerTest(process.cwd(), { prefix: "side-summary-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      ),
  );

  it.effect("shows MCP progress in a side chat and closes every step when the answer arrives", () =>
    Effect.gen(function* () {
      const { adapter, input } = yield* makeCodexSide((id, emit) =>
        Effect.gen(function* () {
          const item = {
            id: "report",
            type: "mcpToolCall",
            server: "reports",
            tool: "build",
            status: "inProgress",
            arguments: {},
          };
          yield* emit("item/started", { item });
          yield* emit("item/mcpToolCall/progress", { itemId: item.id, message: "Page 1" });
          yield* emit("item/mcpToolCall/progress", { itemId: item.id, message: "Page 2" });
          yield* emit("item/started", { item: { ...item, id: "other" } });
          yield* emit("item/started", { item: { ...item, id: "lost" } });
          yield* emit("item/completed", { item: { ...item, id: "other", status: "failed" } });
          yield* emit("item/mcpToolCall/progress", { itemId: "other", message: "Too late" });
          yield* emit("turn/completed", {
            turn: {
              id,
              status: "completed",
              itemsView: "full",
              items: [
                { ...item, status: "completed" },
                { type: "agentMessage", id: "answer", text: "Finished." },
              ],
            },
          });
        }),
      );
      const chat = yield* adapter.openSideChat!(input);
      const updates: ProviderAdapter.ProviderAdapterV2SideChatUpdate[] = [];
      yield* chat.ask({
        prompt: "Build a report",
        onUpdate: (update) =>
          Effect.sync(() => {
            updates.push(update);
          }),
      });
      const steps = (id: string) =>
        updates.flatMap((update) =>
          update.type === "activity" && update.activity.id === id ? [update.activity] : [],
        );
      assert.deepEqual(
        steps("report").map((step) => step.label),
        [
          "Used reports build",
          "Used reports build · Page 1",
          "Used reports build · Page 2",
          "Used reports build",
        ],
      );
      assert.equal(steps("report").at(-1)?.status, "completed");
      assert.equal(steps("other").at(-1)?.status, "failed");
      assert.equal(steps("lost").at(-1)?.status, "failed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer,
          ServerConfig.layerTest(process.cwd(), { prefix: "side-steps-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );

  it.effect("each Codex side question takes the main chat's current permissions", () =>
    Effect.gen(function* () {
      const { adapter, input, turnStarts } = yield* makeCodexSide();
      let policy = runtimePolicy;
      const chat = yield* adapter.openSideChat!({
        ...input,
        current: Effect.sync(() => ({
          providerThread: input.providerThread,
          runtimePolicy: policy,
        })),
      });
      for (const runtimeMode of [
        "full-access",
        "approval-required",
        "auto",
        "auto-accept-edits",
        "full-access",
      ] as const) {
        policy = { ...runtimePolicy, runtimeMode };
        yield* chat.ask({ prompt: "Which color?", onUpdate: () => Effect.void });
      }
      assert.deepEqual(
        turnStarts.map(({ sandboxPolicy, approvalPolicy, approvalsReviewer }) => [
          sandboxPolicy.type,
          typeof approvalPolicy === "string" ? approvalPolicy : "granular",
          approvalsReviewer,
        ]),
        [
          ["dangerFullAccess", "granular", "user"],
          ["readOnly", "untrusted", "user"],
          ["workspaceWrite", "on-request", "auto_review"],
          ["workspaceWrite", "on-request", "user"],
          ["dangerFullAccess", "granular", "user"],
        ],
      );
      // Full access at fork suppressed Codex's own permission instructions.
      const access = (index: number) =>
        turnStarts[index]?.additionalContext?.t3_code_access?.value ?? "";
      assert.include(access(1), "can read files but not write them");
      assert.include(access(2), "only in the workspace");
      assert.include(access(4), "full disk and network access");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer,
          ServerConfig.layerTest(process.cwd(), { prefix: "side-modes-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );

  it.effect.each([
    { isSubagent: true, parentHasContext: false },
    { isSubagent: false, parentHasContext: true },
  ])(
    "Codex side chat sends its thread's instructions on the first ask only (subagent: $isSubagent, thread delivered: $parentHasContext)",
    ({ isSubagent, parentHasContext }) =>
      Effect.gen(function* () {
        const { adapter, input, crypto, turnStarts } = yield* makeCodexSide();
        // What the thread itself delivered, with the same settings.
        const threadContext = (yield* CodexAdapter.buildCodexTurnStartParams({
          isSubagent,
          nativeThreadId: "native-parent",
          codexInput: [{ type: "text", text: "work" }],
          runtimePolicy,
          modelSelection: input.modelSelection,
          hasT3Mcp: true,
          browserToolsAvailable: true,
          deviceToolsAvailable: false,
          threadId: input.threadId,
        })).additionalContext;
        if (threadContext === undefined) return yield* Effect.die("Missing thread context");
        const chat = yield* adapter.openSideChat!({
          ...input,
          isSubagent,
          providerThread: parentHasContext
            ? {
                ...input.providerThread,
                nativeMetadata: {
                  codexAdditionalContextDigest: yield* CodexAdapter.digestCodexAdditionalContext(
                    crypto,
                    threadContext,
                  ),
                },
              }
            : input.providerThread,
        });
        for (const prompt of ["first", "second"])
          yield* chat.ask({ prompt, onUpdate: () => Effect.void });
        assert.lengthOf(turnStarts, 2);
        assert.isUndefined(turnStarts[1]?.additionalContext, "the second question resends nothing");
        // Sent even when the thread delivered the same text: this app-server
        // never did, so Codex would not restore the forked copy after compaction.
        const rules = turnStarts[0]?.additionalContext?.t3_code_orchestration?.value ?? "";
        if (isSubagent) {
          assert.include(rules, "You are a subagent");
          assert.notInclude(rules, "The user picked your model to lead");
        } else assert.include(rules, "The user picked your model to lead");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            testLayer,
            ServerConfig.layerTest(process.cwd(), { prefix: "side-codex-context-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      ),
  );

  it.effect("Codex side chat resends its instructions after its thread compacts", () =>
    Effect.gen(function* () {
      const turnStarts: Array<{
        readonly additionalContext?: Record<string, { readonly value: string }>;
      }> = [];
      const handlers = new Map<
        string,
        (payload: never) => Effect.Effect<void, CodexError.CodexAppServerError>
      >();
      let turnIndex = 0;
      const client = yield* CodexClient.CodexAppServerClient.pipe(
        Effect.provide(
          Layer.mock(CodexClient.CodexAppServerClient)({
            raw: {} as never,
            request: (method, params) =>
              Effect.gen(function* () {
                if (method === "thread/fork") return { thread: { id: "ephemeral-fork" } } as never;
                if (method === "config/read")
                  return { config: { model_reasoning_effort: "high" } } as never;
                if (method === "turn/start") {
                  turnIndex += 1;
                  turnStarts.push(params as never);
                  if (turnIndex === 1) {
                    yield* handlers.get("item/completed")!({
                      threadId: "ephemeral-fork",
                      turnId: "side-turn-1",
                      item: { type: "contextCompaction", id: "side-compact-1" },
                    } as never).pipe(Effect.orDie);
                  }
                  yield* handlers.get("turn/completed")!({
                    threadId: "ephemeral-fork",
                    turn: { status: "completed" },
                  } as never).pipe(Effect.orDie);
                }
                return {} as never;
              }),
            notify: () => Effect.void,
            handleServerRequest: () => Effect.void,
            handleServerNotification: (method, handler) =>
              Effect.sync(() => {
                handlers.set(method, handler);
              }),
          }),
        ),
      );
      const crypto = yield* Crypto.Crypto;
      const adapter = yield* CodexAdapter.makeCodexAdapterV2({
        instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
        settings: yield* decodeCodexSettings({}),
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        crypto,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ServerConfig.ServerConfig,
      });
      const input = yield* inputFor("codex");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test"),
        threadId: input.threadId,
        providerSessionId: "side-compact-session",
        providerInstanceId: input.providerThread.providerInstanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
      });
      const threadContext = (yield* CodexAdapter.buildCodexTurnStartParams({
        isSubagent: false,
        nativeThreadId: "native-parent",
        codexInput: [{ type: "text", text: "work" }],
        runtimePolicy,
        modelSelection: input.modelSelection,
        hasT3Mcp: true,
        browserToolsAvailable: true,
        deviceToolsAvailable: false,
        threadId: input.threadId,
      })).additionalContext;
      if (threadContext === undefined) return yield* Effect.die("Missing thread context");
      const chat = yield* adapter.openSideChat!({
        ...input,
        isSubagent: false,
        providerThread: {
          ...input.providerThread,
          nativeMetadata: {
            codexAdditionalContextDigest: yield* CodexAdapter.digestCodexAdditionalContext(
              crypto,
              threadContext,
            ),
          },
        },
      });
      for (const prompt of ["first", "second"])
        yield* chat.ask({ prompt, onUpdate: () => Effect.void });
      assert.lengthOf(turnStarts, 2);
      assert.isDefined(turnStarts[0]?.additionalContext, "the first ask always sends");
      // Ask 1 compacted the side thread, which may have dropped what it carried.
      assert.isDefined(
        turnStarts[1]?.additionalContext?.t3_code_orchestration,
        "ask 2 must resend standing instructions after contextCompaction in the side chat",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer,
          ServerConfig.layerTest(process.cwd(), { prefix: "side-codex-compact-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );

  it.effect.each(["draft", "replacement"])(
    "Codex side answers replace a draft cut off by a reconnect (next id %s)",
    (id) =>
      Effect.gen(function* () {
        const handlers = new Map<
          string,
          (payload: never) => Effect.Effect<void, CodexError.CodexAppServerError>
        >();
        const threadId = "ephemeral-fork";
        const emit = (method: string, payload: object) =>
          handlers.get(method)!({ threadId, turnId: "turn", ...payload } as never).pipe(
            Effect.orDie,
          );
        const client = yield* CodexClient.CodexAppServerClient.pipe(
          Effect.provide(
            Layer.mock(CodexClient.CodexAppServerClient)({
              raw: {} as never,
              request: (method) =>
                Effect.gen(function* () {
                  if (method === "thread/fork") return { thread: { id: threadId } } as never;
                  if (method === "config/read") return { config: {} } as never;
                  if (method === "turn/start") {
                    const intro = {
                      type: "agentMessage",
                      id: "intro",
                      text: "Checking \ue200cite\ue202turn0search0\ue201.",
                    };
                    yield* emit("item/completed", { item: intro });
                    const draft = { type: "agentMessage", id: "draft", text: "" };
                    yield* emit("item/started", { item: draft });
                    yield* emit("item/agentMessage/delta", {
                      itemId: draft.id,
                      delta: "The answer is mos",
                    });
                    // Codex 0.180 never completed the first item after a dropped connection.
                    const reply = { type: "agentMessage", id, text: "The answer is moss green." };
                    yield* emit("item/started", { item: { ...reply, text: "" } });
                    yield* emit("item/agentMessage/delta", {
                      itemId: reply.id,
                      delta: "The answer is moss",
                    });
                    yield* emit("item/agentMessage/delta", {
                      itemId: reply.id,
                      delta: " green \ue200cite\ue202turn1",
                    });
                    yield* emit("item/completed", { item: reply });
                    yield* emit("turn/completed", {
                      turn: { status: "completed", items: [intro, reply] },
                    });
                  }
                  return {} as never;
                }),
              notify: () => Effect.void,
              handleServerRequest: () => Effect.void,
              handleServerNotification: (method, handler) =>
                Effect.sync(() => {
                  handlers.set(method, handler);
                }),
            }),
          ),
        );
        const adapter = yield* CodexAdapter.makeCodexAdapterV2({
          instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
          settings: yield* decodeCodexSettings({}),
          environment: {},
          clientFactory: { open: () => Effect.succeed(client) },
          crypto: yield* Crypto.Crypto,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig: yield* ServerConfig.ServerConfig,
        });
        const chat = yield* adapter.openSideChat!(yield* inputFor("codex"));
        const shown: string[] = [];
        const answer = yield* chat.ask({
          prompt: "What color?",
          onUpdate: (event) =>
            Effect.sync(() => {
              if (event.type === "text") shown.push(event.text);
            }),
        });
        assert.equal(answer, "Checking.\n\nThe answer is moss green.");
        assert.include(shown, "Checking.\n\nThe answer is moss");
        assert.notInclude(shown.join(" "), "mos\n\nThe answer");
        assert.notInclude(shown.join(" "), "\ue200", "side answers hide even partial app marks");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            testLayer,
            ServerConfig.layerTest(process.cwd(), { prefix: "side-retry-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      ),
  );

  it.effect("Codex fails a side answer when its app-server exits mid-turn", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<CodexError.CodexAppServerError>();
      const client = yield* CodexClient.CodexAppServerClient.pipe(
        Effect.provide(
          Layer.mock(CodexClient.CodexAppServerClient)({
            raw: {} as never,
            request: (method) =>
              Effect.gen(function* () {
                if (method === "thread/fork") return { thread: { id: "ephemeral-fork" } } as never;
                if (method === "config/read")
                  return { config: { model_reasoning_effort: "high" } } as never;
                // The turn is admitted, then the process dies before turn/completed.
                if (method === "turn/start") {
                  yield* Deferred.succeed(
                    exited,
                    new CodexError.CodexAppServerProcessExitedError({ code: 1 }),
                  );
                }
                return {} as never;
              }),
            notify: () => Effect.void,
            handleServerRequest: () => Effect.void,
            handleServerNotification: () => Effect.void,
            awaitTermination: Deferred.await(exited),
          }),
        ),
      );
      const adapter = yield* CodexAdapter.makeCodexAdapterV2({
        instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
        settings: yield* decodeCodexSettings({}),
        environment: {},
        clientFactory: { open: () => Effect.succeed(client) },
        crypto: yield* Crypto.Crypto,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ServerConfig.ServerConfig,
      });
      const chat = yield* adapter.openSideChat!(yield* inputFor("codex"));
      const error = yield* chat
        .ask({ prompt: "first", onUpdate: () => Effect.void })
        .pipe(Effect.timeout("30 seconds"), Effect.flip);
      assert.include(String(error), "Codex stopped before the side answer finished");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer,
          ServerConfig.layerTest(process.cwd(), { prefix: "side-codex-exit-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );
});
