import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AcpRegistrySettings } from "../settings.ts";
import { makeAcpRegistryAdapterV2 } from "./adapter.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const decodeSettings = Schema.decodeUnknownEffect(AcpRegistrySettings);
const SESSION = "local-c0c68b11";

/** Notes how long it waits for tool servers, thinks aloud once per prompt, sends `lines`, then answers as soon as `go` exists. */
const fakeAgent = String.raw`
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [go, lines] = process.argv.slice(2);
writeFileSync(go + "-tools-wait", process.env.KIMI_MCP_STARTUP_WAIT_MS ?? "its own");
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const update = (sessionId, sessionUpdate, text) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === "initialize") result = { protocolVersion: 1, authMethods: [], agentCapabilities: {} };
  if (method === "session/new") result = { sessionId: "${SESSION}" };
  if (method === "session/prompt") {
    update(params.sessionId, "agent_thought_chunk", "Let me see.");
    for (const message of JSON.parse(lines)) send(message);
    while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 10));
    update(params.sessionId, "agent_message_chunk", "Here it is.");
    result = { stopReason: "end_turn" };
  }
  send({ id, result });
}
`;

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

type ErrorItem = Extract<OrchestrationV2TurnItem, { type: "error" }>;

/** Starts a turn of a fake agent; `next` reads its events up to one that matches. */
const openTurn = Effect.fnUntraced(function* (input: {
  readonly agentId: string;
  readonly sends?: ReadonlyArray<object>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-retries-" });
  const script = path.join(dir, "agent.mjs");
  const go = path.join(dir, "go");
  yield* fs.writeFileString(script, fakeAgent);
  const instanceId = ProviderInstanceId.make("fixture");
  const modelSelection = { instanceId, model: "default" };
  const threadId = ThreadId.make("fixture-thread");
  const environment = { HOME: dir, MINIMAX_DATA_DIR: path.join(dir, ".minimax") };
  const adapter = yield* makeAcpRegistryAdapterV2({
    instanceId,
    settings: yield* decodeSettings(
      input.agentId === ""
        ? { source: "local", commandPath: process.execPath }
        : { source: "registry", agentId: input.agentId },
    ),
    environment,
    selfInvocation: yield* resolveSelfInvocation(),
  }).pipe(
    Effect.provide(
      Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
        resolve: () =>
          Effect.succeed({
            distribution: "local",
            spawn: {
              command: process.execPath,
              args: [script, go, JSON.stringify(input.sends ?? [])],
              env: environment,
            },
          }),
      }),
    ),
  );
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    cwd: dir,
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("fixture-session"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  yield* session.startTurn({
    threadId,
    providerThread,
    modelSelection,
    runtimePolicy,
    appThread: {
      id: threadId,
      projectId: ProjectId.make("fixture-project"),
      createdBy: "user",
      creationSource: "web",
      title: "Retries",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runId: RunId.make("fixture-run"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("fixture-attempt"),
    rootNodeId: NodeId.make("fixture-root"),
    message: {
      messageId: MessageId.make("fixture-msg"),
      text: "Look.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
  });
  const next = Effect.fnUntraced(function* (
    matches: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean,
  ) {
    while (true) {
      const event = yield* Queue.take(events);
      if (matches(event)) return event;
    }
  });
  const nextRetry = Effect.map(
    next((event) => event.type === "turn_item.updated" && event.turnItem.type === "error"),
    (event) => (event as unknown as { readonly turnItem: ErrorItem }).turnItem,
  );
  yield* next((event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning");
  return { dir, next, nextRetry, answer: fs.writeFileString(go, "") };
});

// Kimi Code 2.11 waits 2 seconds itself, and never lists tools that come later.
it.effect("gives Kimi Code, and no other program, longer to connect its tools", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [agentId, wait] of [
      ["kimi", "15000"],
      ["kimi-code", "15000"],
      ["qwen-code", "its own"],
    ] as const) {
      const turn = yield* openTurn({ agentId });
      expect(yield* fs.readFileString(path.join(turn.dir, "go-tools-wait")), agentId).toBe(wait);
      yield* turn.answer;
      yield* turn.next((event) => event.type === "turn.terminal");
    }
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

describe("retries an ACP agent makes on its own", () => {
  const kimiRetry = {
    method: "session/update",
    params: {
      sessionId: SESSION,
      update: {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Model request failed; retrying (attempt 2)",
        description: "in 1s · overloaded · 503 · The server is overloaded",
      },
    },
  };
  it.effect.each([
    ["kimi", kimiRetry],
    ["kimi-code", kimiRetry],
    [
      "qwen-code",
      {
        method: "qwen/notify/session/retry-status",
        params: {
          v: 1,
          sessionId: SESSION,
          active: true,
          attempt: 2,
          maxRetries: 7,
          delayMs: 1000,
          statusCode: 503,
          phase: "http",
          errorMessage: "Overloaded.",
        },
      },
    ],
    [
      "mistral-vibe",
      {
        method: "_session/retrying",
        params: { sessionId: SESSION, category: "connection", detail: "ConnectError" },
      },
    ],
  ] as const)("withdraws a partial answer on %s's retry notification", ([agentId, retry]) =>
    Effect.gen(function* () {
      const chunk = (text: string) => ({
        method: "session/update",
        params: {
          sessionId: SESSION,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      });
      const turn = yield* openTurn({ agentId, sends: [chunk("Here i"), chunk("t"), retry] });
      yield* turn.answer;
      const messages = new Map<string, string>();
      const items = new Map<string, [string, string]>();
      while (true) {
        const event = yield* turn.next(() => true);
        if (event.type === "turn.terminal") {
          expect(event.status).toBe("completed");
          break;
        }
        if (event.type === "message.updated" && event.message.role === "assistant")
          messages.set(event.message.id, event.message.text);
        if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message")
          items.set(event.turnItem.id, [event.turnItem.text, event.turnItem.status]);
      }
      expect([...messages.values()]).toEqual(["", "Here it is."]);
      expect([...items.values()]).toEqual([
        ["", "cancelled"],
        ["Here it is.", "completed"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows Qwen Code's retries with their reason, and ends the row with the answer", () =>
    Effect.gen(function* () {
      // As Qwen Code 0.31.1 sends them for a used-up quota.
      const status = (attempt: number, delayMs: number) => ({
        method: "qwen/notify/session/retry-status",
        params: {
          v: 1,
          sessionId: SESSION,
          active: true,
          attempt,
          maxRetries: 7,
          delayMs,
          retryAt: 1798116795152,
          statusCode: 429,
          phase: "http",
          errorMessage: "HTTP 429: You exceeded your current quota.",
        },
      });
      const turn = yield* openTurn({
        agentId: "qwen-code",
        sends: [status(2, 2_422), status(3, 4_762)],
      });
      const first = yield* turn.nextRetry;
      expect(first).toMatchObject({
        status: "running",
        retry: { attempt: 2, maxAttempts: 7, retryDelayMs: 2_422 },
        failure: { class: "usage_limit", message: "HTTP 429: You exceeded your current quota." },
      });
      expect(yield* turn.nextRetry).toMatchObject({ id: first.id, retry: { attempt: 3 } });
      yield* turn.answer;
      expect(yield* turn.nextRetry).toMatchObject({ id: first.id, status: "completed" });
      expect(yield* turn.next((event) => event.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows Kimi Code's retry notices as one row that ends with the answer", () =>
    Effect.gen(function* () {
      // As Kimi Code 2.10.1 sends them.
      const notice = (attempt: number, seconds: number) => ({
        method: "session/update",
        params: {
          sessionId: SESSION,
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: `Model request failed; retrying (attempt ${attempt})`,
            description: `in ${seconds}s · overloaded · 503 · The server is overloaded`,
          },
        },
      });
      const turn = yield* openTurn({ agentId: "kimi", sends: [notice(2, 1), notice(3, 2)] });
      const first = yield* turn.nextRetry;
      expect(first).toMatchObject({
        status: "running",
        retry: { attempt: 2, retryDelayMs: 1_000 },
        failure: { class: "provider_error", message: "The server is overloaded" },
      });
      expect(yield* turn.nextRetry).toMatchObject({ id: first.id, retry: { attempt: 3 } });
      yield* turn.answer;
      expect(yield* turn.nextRetry).toMatchObject({ id: first.id, status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says what a local Vibe means by a bare HTTP 503 or ConnectError", () =>
    Effect.gen(function* () {
      const retrying = (category: string, detail: string) => ({
        method: "_session/retrying",
        params: { sessionId: SESSION, category, detail },
      });
      const turn = yield* openTurn({
        agentId: "",
        sends: [retrying("server_error", "HTTP 503"), retrying("connection", "ConnectError")],
      });
      expect(yield* turn.nextRetry).toMatchObject({
        failure: { message: "The provider had an error (HTTP 503)." },
      });
      expect(yield* turn.nextRetry).toMatchObject({
        failure: { class: "transport_error", message: "Connection error (ConnectError)." },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows what MiniMax Code waits for, which it only writes to its hourly log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const turn = yield* openTurn({ agentId: "minimax-code" });
      const logs = path.join(turn.dir, ".minimax", "v2", "observability", "logs");
      yield* fs.makeDirectory(logs, { recursive: true });
      // As MiniMax Code 0.8.9 writes them, plus a retry of another chat.
      const log = (hour: string, retry: object) =>
        fs.writeFileString(
          path.join(logs, `runtime-20261224${hour}.log`),
          `[${hour}:27:06.094] INFO: [] [llm-retry] ${JSON.stringify({
            event: "llm_retry",
            session_id: SESSION,
            turn_id: "015c4e44",
            call_id: "695e2443",
            scope: "agent",
            status: "waiting",
            ...retry,
          })}\n`,
          { flag: "a" },
        );
      yield* log("08", { retry_attempt: 1, delay_ms: 3_392, reason: "rate_limited" });
      yield* log("08", { session_id: "mvs_other", retry_attempt: 9, delay_ms: 1, reason: "auth" });
      yield* TestClock.adjust("4 seconds");
      const first = yield* turn.nextRetry;
      expect(first).toMatchObject({
        status: "running",
        retry: { attempt: 1, retryDelayMs: 3_392 },
        failure: {
          class: "usage_limit",
          message: "Rate limit or quota reached (HTTP 429).",
          summary: "Wait for the limit to reset or choose another provider.",
        },
      });
      yield* log("09", { retry_attempt: 2, delay_ms: 9_672, reason: "not_found" });
      yield* TestClock.adjust("4 seconds");
      expect(yield* turn.nextRetry).toMatchObject({
        id: first.id,
        retry: { attempt: 2, retryDelayMs: 9_672 },
        failure: { message: "Model not found (HTTP 404)." },
      });
      yield* turn.answer;
      expect(yield* turn.nextRetry).toMatchObject({ id: first.id, status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says that the model sent nothing for a minute, and when it answered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const turn = yield* openTurn({ agentId: "minimax-code" });
      yield* TestClock.adjust("1 minute");
      const waiting = yield* turn.nextRetry;
      expect(waiting).toMatchObject({
        status: "running",
        title: "Waiting for the provider",
        failure: { message: "The provider has sent nothing for over a minute." },
      });
      expect(waiting.retry).toBeUndefined();
      // The first request it tries again takes the same row over.
      const logs = path.join(turn.dir, ".minimax", "v2", "observability", "logs");
      yield* fs.makeDirectory(logs, { recursive: true });
      yield* fs.writeFileString(
        path.join(logs, "runtime-2026122408.log"),
        `[08:27:06.094] INFO: [] [llm-retry] ${JSON.stringify({
          session_id: SESSION,
          status: "waiting",
          retry_attempt: 1,
          reason: "timeout",
        })}\n`,
      );
      yield* TestClock.adjust("4 seconds");
      expect(yield* turn.nextRetry).toMatchObject({
        id: waiting.id,
        status: "running",
        title: "Provider retry",
        retry: { attempt: 1 },
      });
      yield* turn.answer;
      expect(yield* turn.nextRetry).toMatchObject({ id: waiting.id, status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("says when a silent model answered after all", () =>
    Effect.gen(function* () {
      const turn = yield* openTurn({ agentId: "kimi" });
      yield* TestClock.adjust("90 seconds");
      const waiting = yield* turn.nextRetry;
      yield* turn.answer;
      expect(yield* turn.nextRetry).toMatchObject({
        id: waiting.id,
        status: "completed",
        title: "Provider answered",
        failure: { message: "The provider answered after 1m 30s." },
      });
      expect(yield* turn.next((event) => event.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves a turn alone whose own command runs in silence", () =>
    Effect.gen(function* () {
      const turn = yield* openTurn({
        agentId: "minimax-code",
        sends: [
          {
            method: "session/update",
            params: {
              sessionId: SESSION,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "build",
                title: "bash",
                kind: "execute",
                status: "in_progress",
                rawInput: { command: "make" },
              },
            },
          },
        ],
      });
      yield* turn.next(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      yield* TestClock.adjust("3 hours");
      yield* turn.answer;
      const end = yield* turn.next(
        (event) =>
          event.type === "turn.terminal" ||
          (event.type === "turn_item.updated" && event.turnItem.type === "error"),
      );
      expect(end).toMatchObject({ type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows what Hermes waits for, which it only writes to its log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const turn = yield* openTurn({ agentId: "hermes" });
      const logs = path.join(turn.dir, ".hermes", "logs");
      yield* fs.makeDirectory(logs, { recursive: true });
      // As Hermes 1.1.0 writes them without a network, plus a line of another chat.
      const context =
        "thread=hermes-gateway_1:1346 provider=custom base_url=http://10.0.0.7/v1 model=fake-model";
      const log = (session: string, text: string) =>
        fs.writeFileString(
          path.join(logs, "errors.log"),
          `2026-12-24 07:54:47,642 WARNING [${session}] agent.conversation_loop: ${text}\n`,
          { flag: "a" },
        );
      const failed = (attempt: number) =>
        log(
          SESSION,
          `API call failed (attempt ${attempt}/3) error_type=APIConnectionError ${context} summary=Connection error.`,
        );
      yield* log("local-other", `Retrying API call in 9.5s (attempt 1/3) ${context}`);
      yield* failed(1);
      yield* log(
        SESSION,
        `Retrying API call in 2.35s (attempt 1/3) ${context} policy=default error=Connection error.`,
      );
      yield* TestClock.adjust("4 seconds");
      const first = yield* turn.nextRetry;
      expect(first).toMatchObject({
        status: "running",
        retry: { attempt: 1, retryDelayMs: 2_350 },
        failure: { class: "transport_error", message: "Connection error." },
      });

      yield* failed(3);
      yield* log(
        SESSION,
        `Network unreachable (10.0.0.7:80) — waiting for connectivity, budget 21600s left ${context}`,
      );
      yield* TestClock.adjust("4 seconds");
      const waiting = {
        id: first.id,
        status: "running",
        retry: { attempt: 2, retryDelayMs: null },
        failure: {
          class: "transport_error",
          message: "No connection to the provider. Hermes continues by itself when it is back.",
        },
      };
      expect(yield* turn.nextRetry).toMatchObject(waiting);
      // It waits for hours without another word, and a retry that goes quiet counts as stalled.
      yield* TestClock.adjust("5 minutes");
      expect(yield* turn.nextRetry).toMatchObject(waiting);

      yield* turn.answer;
      expect(yield* turn.nextRetry).toMatchObject({ id: first.id, status: "completed" });
      expect(yield* turn.next((event) => event.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
