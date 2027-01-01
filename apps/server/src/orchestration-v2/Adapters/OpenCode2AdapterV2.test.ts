/**
 * Failures and settings a live OpenCode 2 server cannot produce on demand,
 * driven through the real adapter and `@opencode/client` against a replayed
 * HTTP server. Frames reuse the shapes recorded against 2.0.18.
 */
import { orchestrationInstructionsFor } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type RuntimeRequestId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderReplayEntry,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import { describe } from "vite-plus/test";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import {
  OPENCODE_2_STILL_STOPPING,
  OPENCODE_PROVIDER,
  t3McpServerName,
} from "@t3tools/provider-opencode/testing";
import { openCode2ReplayRuntime } from "./OpenCode2AdapterV2.testkit.ts";
import { makeProviderEventRoutingState, routeProviderEvent } from "../RunExecutionService.ts";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const WORK = "/work/opencode2";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-adapter");

const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
/** A recorded response body; `{ data }` is the server's envelope, `null` an empty 204. */
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const replyData = (operation: string, data: unknown) => reply(operation, { data });
const event = (
  type: string,
  data: Record<string, unknown>,
  /** Holds the event until a test's replay gate releases this label. */
  label?: string,
  version = 1,
): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_${type.replaceAll(".", "")}0000`,
      created: 1,
      type,
      data,
      durable: { ...durable.durable, version },
    },
  },
  ...(label === undefined ? {} : { label }),
});
const durable = { durable: { aggregateID: SESSION, seq: 1, version: 1 } };

/** The rules T3 gives every session it runs, with only this thread's own T3 MCP server allowed. */
const mcpRules = [
  { action: "t3-code-*", resource: "*", effect: "deny" },
  { action: "t3-code-thread_opencode2-adapter_*", resource: "*", effect: "allow" },
  { action: "t3u-*", resource: "*", effect: "deny" },
];
const t3Rules = [{ action: "*", resource: "*", effect: "allow" }, ...mcpRules];
/** The thread's title, which the recorded session already carries. */
const TITLE = "Prime check";
const sessionInfo = (overrides: Record<string, unknown> = {}) => ({
  id: SESSION,
  title: TITLE,
  permissions: t3Rules,
  projectID: "global",
  model: { id: "big-pickle", providerID: "opencode", variant: "default" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1790656601394, updated: 1790656601394 },
  location: { directory: WORK },
  ...overrides,
});
// `/api/model` as 2.0.18 lists big-pickle: its 160k input limit is the usable window.
const modelCatalog = {
  location: { directory: WORK },
  data: [
    {
      id: "big-pickle",
      modelID: "big-pickle",
      providerID: "opencode",
      family: "big-pickle",
      name: "Big Pickle",
      compatibility: { reasoningField: "reasoning_content" },
      package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1760659200000 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200000, input: 160000, output: 32000 },
    },
  ],
};

/** The prompt id the recorded answer carries; a replay maps it to the one T3 chose. */
const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
const promptAccepted = replyData("session.prompt", {
  id: PROMPT_ID,
  sessionID: SESSION,
  time: { created: 1790656601410 },
  type: "user",
  payload: { text: "hi" },
  delivery: "steer",
});

/** A resumed session that waits on nothing. */
const noOpenRequests: ReadonlyArray<ProviderReplayEntry> = [
  out("permission.list", { sessionID: SESSION }),
  replyData("permission.list", []),
  out("session.form.list", { sessionID: SESSION }),
  replyData("session.form.list", []),
];

/**
 * A thread's first turn writes T3's instructions entry before it starts; the
 * adapter only rewrites it when it changes, so later turns do not.
 */
const withInstructions = (
  entries: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyArray<ProviderReplayEntry> => {
  const first = entries.findIndex(
    (entry) =>
      entry.type === "expect_outbound" &&
      typeof entry.frame === "object" &&
      entry.frame !== null &&
      "type" in entry.frame &&
      [
        "session.prompt",
        "session.command",
        "session.compact",
        "command.list",
        "skill.list",
      ].includes(String(entry.frame.type)),
  );
  // T3's MCP server is added before the entry that describes it.
  const after = entries.findIndex(
    (entry, index) =>
      index < first &&
      entry.type === "emit_inbound" &&
      typeof entry.frame === "object" &&
      entry.frame !== null &&
      "operation" in entry.frame &&
      entry.frame.operation === "mcp.add",
  );
  const at = after < 0 ? first : after + 1;
  return first < 0
    ? entries
    : [
        ...entries.slice(0, at),
        out("session.instructions.entry.put", {
          sessionID: SESSION,
          key: "t3-code",
          value: "<any>",
        }),
        reply("session.instructions.entry.put", null),
        ...entries.slice(at),
      ];
};

const openCode2ReplayRuntimeWithInstructions = (
  entries: ReadonlyArray<ProviderReplayEntry>,
  options?: { readonly external?: boolean },
) => openCode2ReplayRuntime(withInstructions(entries), options);

/** What every session sends when it opens: the event stream, then the model list. */
const opening: ReadonlyArray<ProviderReplayEntry> = [
  out("event.subscribe"),
  out("model.list", "<any>"),
  reply("model.list", modelCatalog),
];
/** The model list read the first time a thread runs in `directory`. */
const directoryModels = (directory: string): ReadonlyArray<ProviderReplayEntry> => [
  out("model.list", { "location[directory]": directory }),
  reply("model.list", { ...modelCatalog, location: { directory } }),
];

const modelUpdated = (directory: string): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_modelupdated_${directory.replaceAll(/[^a-z0-9]/gi, "")}`,
      created: 1,
      type: "model.updated",
      location: { directory },
      data: {},
    },
  },
});

const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const policy = (
  runtimeMode: "full-access" | "approval-required" | "auto-accept-edits" | "auto" = "full-access",
) => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd: WORK,
});

const providerThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId: ProviderSessionId.make("provider-session:opencode2-adapter"),
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});

const turnInput = (
  thread: OrchestrationV2ProviderThread,
  modelSelection: ModelSelection = bigPickle,
  runtimeMode: "full-access" | "approval-required" = "full-access",
) => ({
  appThread: { title: TITLE } as OrchestrationV2AppThread,
  threadId,
  runId: RunId.make("run:opencode2-adapter"),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  attemptId: RunAttemptId.make("attempt:opencode2-adapter"),
  rootNodeId: NodeId.make("node:opencode2-adapter"),
  providerThread: thread,
  message: {
    messageId: MessageId.make("message:opencode2-adapter"),
    text: "hi",
    attachments: [],
    createdBy: "user" as const,
    creationSource: "web" as const,
    scheduledTaskId: undefined,
    senderThreadId: undefined,
  },
  modelSelection,
  runtimePolicy: policy(runtimeMode),
});

/** The id `turnInput`'s message is prompted under in the attempt. */
const promptIdOf = (attemptId: string) =>
  `msg_t3_turn_${SESSION}:${attemptId}:message:opencode2-adapter`;

/** The agents' own path rules, as `/api/agent` lists them for build. */
const buildPaths = [
  {
    action: "external_directory",
    resource: "/home/.local/share/opencode/tool-output/*",
    effect: "allow",
  },
];
const agentList = {
  location: { directory: WORK },
  data: [
    {
      id: "build",
      name: "Build",
      request: { settings: {}, headers: {}, body: {} },
      description: "The default agent.",
      mode: "primary",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, ...buildPaths],
    },
  ],
};
/** Supervised: shell, edits and other directories ask. */
const supervisedRules = [
  { action: "shell", resource: "*", effect: "ask" },
  { action: "edit", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
  ...buildPaths,
  ...mcpRules,
];

// The first ask and question form the spike recorded (recordings/permission, question).
const shellAsk = {
  data: {
    id: "per_0eb7c4d7e001Pyt8o50Vi4KrOO",
    sessionID: SESSION,
    action: "shell",
    resources: ["echo FIRST"],
    save: ["echo *"],
    source: { type: "tool", messageID: "msg_0eb7c4330001dYFQKuTpfD780v", id: "call_1" },
  },
};
const shellAskEvent = event("permission.asked", shellAsk.data);
const colorForm = {
  id: "frm_0eb79ab35001fkvFECSh3wYNVD",
  sessionID: SESSION,
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      title: "Color preference",
      description: "Which color do you prefer?",
      type: "string",
      options: [{ value: "Red", label: "Red" }],
      custom: true,
    },
  ],
};

/**
 * Resumes the recorded session and returns the runtime and the thread. A
 * supervised resume gives the session Supervised rules first.
 */
const resumed = (
  entries: ReadonlyArray<ProviderReplayEntry>,
  options?: {
    readonly variants?: string[];
    readonly external?: boolean;
    readonly attachmentsDir?: string;
    readonly fileSystem?: FileSystem.FileSystem;
    readonly onPrompt?: (input: unknown) => void;
    readonly processExit?: Effect.Effect<void>;
    readonly beforeResponse?: (path: string) => Effect.Effect<void>;
    readonly borrowers?: { current: number };
    readonly supervised?: boolean;
    readonly replayGate?: ProviderReplayGate;
    readonly goal?: OrchestrationV2ProviderThread["goal"];
  },
) =>
  Effect.gen(function* () {
    const runtime = yield* openCode2ReplayRuntime(
      withInstructions([
        ...opening.slice(0, 2),
        reply(
          "model.list",
          options?.variants
            ? {
                ...modelCatalog,
                data: modelCatalog.data.map((model) => ({
                  ...model,
                  variants: options.variants!.map((id) => ({ id })),
                })),
              }
            : modelCatalog,
        ),
        out("session.get", { sessionID: SESSION }),
        replyData("session.get", sessionInfo()),
        ...noOpenRequests,
        ...(options?.supervised === true
          ? [
              out("agent.list", "<any>"),
              reply("agent.list", agentList),
              out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
              reply("session.update", null),
            ]
          : []),
        ...entries,
      ]),
      {
        ...(options?.attachmentsDir === undefined
          ? {}
          : { attachmentsDir: options.attachmentsDir }),
        ...(options?.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
        ...(options?.onPrompt === undefined ? {} : { onPrompt: options.onPrompt }),
        ...(options?.processExit === undefined ? {} : { processExit: options.processExit }),
        ...(options?.beforeResponse === undefined
          ? {}
          : { beforeResponse: options.beforeResponse }),
        ...(options?.borrowers === undefined ? {} : { borrowers: options.borrowers }),
        ...(options?.external === undefined ? {} : { external: options.external }),
        ...(options?.replayGate === undefined ? {} : { replayGate: options.replayGate }),
      },
    );
    const thread = yield* runtime.resumeThread({
      providerThread: {
        ...providerThread(yield* DateTime.now),
        ...(options?.goal === undefined ? {} : { goal: options.goal }),
      },
      threadId,
      modelSelection: bigPickle,
      runtimePolicy: policy(options?.supervised === true ? "approval-required" : "full-access"),
    });
    return { runtime, thread };
  });

const requestOf = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.events.pipe(
    Stream.filter(
      (
        event,
      ): event is Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "runtime_request.updated" }
      > => event.type === "runtime_request.updated",
    ),
    Stream.map((event) => event.runtimeRequest),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );

const terminalOf = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.events.pipe(
    Stream.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
        event.type === "turn.terminal",
    ),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );

// The history the spike read back after its `simple` turn (recordings/simple.ndjson).
const history = {
  data: [
    {
      id: "msg_0eb732081001RntUJfRtTXOAjd",
      time: { created: 1790656585885 },
      text: "Think carefully step by step about whether 391 is prime, showing your reasoning, then answer in one short sentence.",
      type: "user",
    },
    {
      id: "msg_0eb7320a9001vve3OV5uNi2HRT",
      time: { created: 1790656585925, streamed: 1790656590719, completed: 1790656590736 },
      type: "assistant",
      agent: "build",
      model: { id: "space-bunny-free", providerID: "opencode", variant: "high" },
      content: [
        { type: "reasoning", text: "Check divisibility up to sqrt(391)." },
        { type: "text", text: "391 is not prime: it's the product 17 × 23." },
      ],
      finish: "stop",
      cost: 0,
      tokens: { input: 8701, output: 113, reasoning: 147, cache: { read: 489, write: 0 } },
    },
    {
      id: "msg_0eb733399001NhwTrB32UU6d6H",
      time: { created: 1790656590745 },
      type: "idle",
      outcome: "succeeded",
    },
  ],
  cursor: {},
};

it.layer(McpProviderSessions.layer)("OpenCode2 adapter", (it) => {
  it.effect.each(["msg_retry", "msg_new"])(
    "starts OpenCode's retried text from scratch (%s)",
    (assistantMessageID) =>
      Effect.gen(function* () {
        const block = { sessionID: SESSION, assistantMessageID: "msg_retry", ordinal: 0 };
        const next = { ...block, assistantMessageID };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.text.ended", {
            ...block,
            assistantMessageID: "msg_before",
            text: "Checking.",
          }),
          event("session.reasoning.delta", { ...block, delta: "I think th" }),
          event("session.text.delta", { ...block, delta: "The answer i" }),
          event("session.retry.scheduled", {
            sessionID: SESSION,
            assistantMessageID: block.assistantMessageID,
            attempt: 2,
            at: 1798012369150,
            error: { type: "provider.internal", message: "overloaded", status: 503 },
          }),
          event("session.text.started", next),
          event("session.text.delta", { ...next, delta: "The answer is 42." }),
          event("session.text.ended", { ...next, text: "The answer is 42." }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const recorded = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const messages = new Map<string, string>();
        const items = new Map<string, string>();
        for (const event of yield* Fiber.join(recorded)) {
          if (event.type === "message.updated") {
            if (event.message.streaming && event.message.text) {
              assert.include(["The answer i", "The answer is 42."], event.message.text);
            }
            messages.set(event.message.id, event.message.text);
          }
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          if (item.type === "reasoning" || item.type === "assistant_message")
            items.set(item.id, item.text);
        }
        assert.deepEqual([...messages.values()].filter(Boolean), [
          "Checking.",
          "The answer is 42.",
        ]);
        assert.deepEqual([...items.values()].filter(Boolean), ["Checking.", "The answer is 42."]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the result of each OpenCode message that uses the same tool id", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        ...["first", "second"].flatMap((command) => {
          const call = {
            sessionID: SESSION,
            assistantMessageID: `msg_${command}`,
            id: "same",
            name: "shell",
          };
          return [
            event("session.tool.input.started", call),
            event("session.tool.called", { ...call, input: { command }, executed: false }),
            event(
              "session.tool.success",
              { ...call, content: [{ type: "text", text: command }], executed: true },
              undefined,
              2,
            ),
          ];
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const recorded = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const commands = new Map<string, string>();
      for (const event of yield* Fiber.join(recorded)) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
          continue;
        const item = event.turnItem;
        assert.equal(item.nativeItemRef?.nativeId, "same");
        commands.set(item.id, `${item.input}:${item.output}`);
      }
      assert.deepEqual([...commands.values()], ["first:first", "second:second"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not close a running background subagent when a later message reuses its tool id for a shell command",
    () =>
      Effect.gen(function* () {
        const subCall = {
          sessionID: SESSION,
          assistantMessageID: "msg_sub",
          id: "same",
          name: "subagent",
        };
        const shellCall = {
          sessionID: SESSION,
          assistantMessageID: "msg_shell",
          id: "same",
          name: "shell",
        };
        const secondSubCall = {
          sessionID: SESSION,
          assistantMessageID: "msg_sub_2",
          id: "same",
          name: "subagent",
        };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.tool.input.started", subCall),
          event("session.tool.called", {
            ...subCall,
            input: { prompt: "Check logs", description: "Log checker", background: true },
            executed: false,
          }),
          event(
            "session.tool.success",
            {
              ...subCall,
              content: [{ type: "text", text: "launched" }],
              metadata: { status: "running" },
              executed: true,
            },
            undefined,
            2,
          ),
          // Later message reuses id="same" for a shell command while subagent runs in background.
          event("session.tool.input.started", shellCall),
          event("session.tool.called", {
            ...shellCall,
            input: { command: "echo ok" },
            executed: false,
          }),
          event(
            "session.tool.success",
            { ...shellCall, content: [{ type: "text", text: "ok" }], executed: true },
            undefined,
            2,
          ),
          // Duplicate success must update the same command row and preserve its input.
          event(
            "session.tool.success",
            { ...shellCall, content: [{ type: "text", text: "ok-again" }], executed: true },
            undefined,
            2,
          ),
          // Another subagent reusing id="same" in a new message gets its own row.
          event("session.tool.input.started", secondSubCall),
          event("session.tool.called", {
            ...secondSubCall,
            input: { prompt: "Check tests", description: "Test checker" },
            executed: false,
          }),
          event(
            "session.tool.success",
            { ...secondSubCall, content: [{ type: "text", text: "all green" }], executed: true },
            undefined,
            2,
          ),
          // A reconnect can replay just the prefix of calls already completed.
          event("session.tool.input.started", shellCall),
          event("session.tool.called", {
            ...shellCall,
            input: { command: "echo ok" },
            executed: false,
          }),
          event("session.tool.input.started", secondSubCall),
          event("session.tool.called", {
            ...secondSubCall,
            input: { prompt: "Check tests", description: "Test checker" },
            executed: false,
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const recorded = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const commands = new Map<string, string>();
        const subagents = new Map<string, string>();
        const completed = new Set<string>();
        for (const event of yield* Fiber.join(recorded)) {
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          if (item.status === "completed") completed.add(item.id);
          if (item.status === "running") assert.isFalse(completed.has(item.id));
          if (item.type === "command_execution") {
            commands.set(item.id, `${item.input}:${item.status}:${item.output ?? ""}`);
          } else if (item.type === "subagent") {
            subagents.set(item.id, `${item.title}:${item.status}:${item.result ?? ""}`);
          }
        }
        assert.deepEqual(
          [...subagents.values()],
          ["Log checker:running:", "Test checker:completed:all green"],
        );
        assert.deepEqual([...commands.values()], ["echo ok:completed:ok-again"]);
      }).pipe(Effect.scoped),
  );

  it.effect("interrupts unfinished tool inputs on retry and keeps a call already made", () =>
    Effect.gen(function* () {
      const step = { sessionID: SESSION, assistantMessageID: "msg_retry" };
      const running = { ...step, name: "shell", id: "running" };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", running),
        event("session.tool.called", { ...running, input: { command: "pwd" }, executed: false }),
        event("session.tool.input.started", { ...step, id: "draft", name: "shell" }),
        event("session.tool.input.started", { ...step, id: "child", name: "subagent" }),
        event("session.retry.scheduled", {
          ...step,
          attempt: 2,
          at: 1798012369150,
          error: { type: "provider.internal", message: "overloaded", status: 503 },
        }),
        event("session.tool.success", {
          ...running,
          content: [{ type: "text", text: "done" }],
          executed: true,
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const recorded = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const outcomes = new Map<string, string>();
      for (const event of yield* Fiber.join(recorded)) {
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.type === "command_execution" || item.type === "subagent")
          outcomes.set(item.nativeItemRef?.nativeId ?? "", item.status);
      }
      assert.deepEqual(Object.fromEntries(outcomes), {
        running: "completed",
        draft: "interrupted",
        child: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  // Events recorded from OpenCode 2.6.7 with an API that answers 503.
  it.effect.each(["recovered", "stopped", "failed"] as const)(
    "shows OpenCode's API retries and how they ended (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const error = {
          type: "provider.internal",
          message: "overloaded",
          status: 503,
          response: { body: '{"error":{"message":"overloaded"}}' },
        };
        const scheduled = (attempt: number) =>
          event("session.retry.scheduled", {
            sessionID: SESSION,
            assistantMessageID: "msg_answer",
            attempt,
            at: 1798012369150,
            error,
          });
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          scheduled(2),
          scheduled(3),
          ...(outcome === "recovered"
            ? [
                event("session.text.started", {
                  sessionID: SESSION,
                  assistantMessageID: "msg_answer",
                  ordinal: 0,
                }),
                event("session.text.ended", {
                  sessionID: SESSION,
                  assistantMessageID: "msg_answer",
                  ordinal: 0,
                  text: "Done.",
                }),
                event("session.execution.succeeded", { sessionID: SESSION }),
              ]
            : outcome === "stopped"
              ? [event("session.execution.interrupted", { sessionID: SESSION, reason: "user" })]
              : [event("session.execution.failed", { sessionID: SESSION, error })]),
        ]);
        const collected = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const events = yield* Fiber.join(collected);
        const retries = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          retries.map((item) => [item.status, item.retry?.attempt, item.failure.message]),
          [
            ["running", 1, "overloaded"],
            ["running", 2, "overloaded"],
            ...(outcome === "recovered"
              ? [["completed", 2, "overloaded"]]
              : outcome === "stopped"
                ? [["interrupted", 2, "overloaded"]]
                : []),
          ],
        );
        assert.equal(new Set(retries.map((item) => item.id)).size, 1);
        const terminal = events.at(-1);
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        assert.equal(
          terminal.status,
          outcome === "recovered" ? "completed" : outcome === "stopped" ? "interrupted" : "failed",
        );
        // The failed row keeps the count it reached.
        if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 2);
      }),
  );

  it.effect.each([
    {
      source: "subagent",
      metadata: { source: "subagent", childID: "ses_child", state: "completed" },
      text: '<subagent sessionID="ses_child" state="completed">Checks passed</subagent>',
    },
    {
      source: "shell",
      metadata: { source: "shell", shellID: "sh_dev", state: "completed" },
      text: '<shell id="sh_dev" state="completed">Checks passed</shell>',
    },
  ])("keeps the answer and shows the $source report delivered after it", ({ text, metadata }) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_answer",
          ordinal: 0,
          text: "The screenshot is at shots/home.png",
        }),
        event("session.inbox.enqueued", {
          inboxID: "msg_child_report",
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text,
              description: "Check logs",
              metadata,
            },
            delivery: "steer",
          },
        }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_child_report" }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_note_reply",
          ordinal: 0,
          text: "The checks passed.",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const items = (yield* Fiber.join(events)).flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      // The fork keeps all assistant prose visible. A report belongs between the two messages.
      const displayed = items.flatMap((item): string[] => {
        if (item.type === "assistant_message") return [item.text];
        if (item.type === "notification") return ["report"];
        return [];
      });
      assert.deepEqual(displayed, [
        "The screenshot is at shots/home.png",
        "report",
        "The checks passed.",
      ]);
    }),
  );

  it.effect("publishes a text block only once it holds more than whitespace", () =>
    Effect.gen(function* () {
      const text = (type: string, msg: string, extra: Record<string, unknown> = {}) =>
        event(`session.text.${type}`, {
          sessionID: SESSION,
          assistantMessageID: msg,
          ordinal: 0,
          ...extra,
        });
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        // Some models send a "\n\n" text block before tool calls.
        text("started", "msg_assistant_blank"),
        text("delta", "msg_assistant_blank", { delta: "\n\n" }),
        text("ended", "msg_assistant_blank", { text: "\n\n" }),
        // Left open, so turn settlement would publish it if unguarded.
        text("started", "msg_assistant_open"),
        text("delta", "msg_assistant_open", { delta: "\n" }),
        text("started", "msg_assistant_real"),
        text("delta", "msg_assistant_real", { delta: "\n\n" }),
        text("delta", "msg_assistant_real", { delta: "Hello" }),
        text("ended", "msg_assistant_real", { text: "\n\nHello" }),
        // A block already published still completes if its final update turns blank.
        text("started", "msg_assistant_shown"),
        text("delta", "msg_assistant_shown", { delta: "Draft" }),
        text("ended", "msg_assistant_shown", { text: " " }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((ev) => ev.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const events = Array.from(yield* Fiber.join(collected));
      const items = events.flatMap((ev) =>
        ev.type === "turn_item.updated" && ev.turnItem.type === "assistant_message"
          ? [[ev.turnItem.nativeItemRef?.nativeId, ev.turnItem.text, ev.turnItem.status]]
          : [],
      );
      assert.deepEqual(items, [
        ["msg_assistant_real:text:0", "\n\nHello", "running"],
        ["msg_assistant_real:text:0", "\n\nHello", "completed"],
        ["msg_assistant_shown:text:0", "Draft", "running"],
        ["msg_assistant_shown:text:0", " ", "completed"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["Insufficient balance", "billing_error"],
    ["This model is not supported with your current subscription", "subscription_error"],
    ["Authentication required", "authentication_error"],
    ["Permission denied", "permission_error"],
    ["Too many requests", "usage_limit"],
  ] as const)("normalizes OpenCode 2 execution failure: %s", ([message, kind]) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { type: "provider", message },
        }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.failure?.class, kind);
      assert.equal(ended?.failure?.message, message);
    }).pipe(Effect.scoped),
  );

  it.effect("switches the session's model and variant before a turn that changed them", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.switchModel", {
          sessionID: SESSION,
          model: { providerID: "openrouter", id: "deepseek/deepseek-v4-flash", variant: "high" },
        }),
        reply("session.switchModel", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      assert.deepEqual(thread.nativeMetadata?.modelSelection, {
        ...bigPickle,
        options: [{ id: "variant", value: "default" }],
      });
      assert.equal(bigPickle.options, undefined);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(
        turnInput(thread, {
          instanceId,
          model: "openrouter/deepseek/deepseek-v4-flash",
          options: [{ id: "variant", value: "high" }],
        }),
      );
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect.each(["high", "ultra"])("runs at the supported OpenCode variant for %s", (value) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          out("session.switchModel", {
            sessionID: SESSION,
            model: { providerID: "opencode", id: "big-pickle", variant: "high" },
          }),
          reply("session.switchModel", null),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { variants: ["low", "high"] },
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(
        turnInput(thread, { ...bigPickle, options: [{ id: "variant", value }] }),
      );
      const all = yield* Fiber.join(events);
      assert.isTrue(
        all.some((event) => event.type === "turn.terminal" && event.status === "completed"),
      );
      assert.lengthOf(
        all.filter(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        ),
        value === "high" ? 0 : 1,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("drops a variant the model's listing lacks instead of failing the turn", () =>
    Effect.gen(function* () {
      // Big Pickle lists no variants; a carried-over "high" would fail the whole turn.
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(
        turnInput(thread, { ...bigPickle, options: [{ id: "variant", value: "high" }] }),
      );
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("creates the session with the thread's title, so OpenCode generates none", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntimeWithInstructions([
        ...opening,
        out("session.create", {
          location: { directory: WORK },
          model: { providerID: "opencode", id: "big-pickle" },
          permissions: t3Rules,
          title: "Check whether 391 is prime",
        }),
        replyData("session.create", sessionInfo({ title: "Check whether 391 is prime" })),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const thread = yield* runtime.ensureThread({
        threadId,
        title: "  Check whether 391 is prime ",
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        appThread: { title: "Check whether 391 is prime" } as OrchestrationV2AppThread,
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("renames the session before the first turn after the thread was renamed", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.update", { sessionID: SESSION, title: "Prime factors of 391" }),
        reply("session.update", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
        // Renamed once: the next turn under the same title sends no update.
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const renamed = {
        ...turnInput(thread),
        appThread: { title: "Prime factors of 391" } as OrchestrationV2AppThread,
      };
      const first = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(renamed);
      assert.equal((yield* Fiber.join(first))?.status, "completed");
      const second = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...renamed,
        runId: RunId.make("run:opencode2-adapter:2"),
        attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
      });
      assert.equal((yield* Fiber.join(second))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("ends a turn on the provider thread it started on", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      // A forked run starts on its own row for the same native session, while
      // the adapter tracks the session under the id it minted for the fork.
      const forkedRow = {
        ...thread,
        id: ProviderThreadId.make("provider-thread:opencode2-adapter:forked-run-row"),
      };
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(forkedRow));
      assert.equal((yield* Fiber.join(terminal))?.providerThreadId, forkedRow.id);
    }).pipe(Effect.scoped),
  );

  // OpenCode types an empty balance as provider.quota too, but answers it with
  // HTTP 402 and it never resets. Usage windows and budgets arrive as 429.
  it.effect.each([
    {
      name: "an out-of-funds provider.quota (402)",
      failureClass: "billing_error",
      error: {
        type: "provider.quota",
        message: "Upstream request failed: Insufficient account funds",
        status: 402,
      },
    },
    {
      name: "a provider.quota usage window (429)",
      failureClass: "usage_limit",
      error: {
        type: "provider.quota",
        message: "Subscription quota exceeded.",
        status: 429,
        response: {
          body: JSON.stringify({
            type: "error",
            error: { type: "GoUsageLimitError", message: "Subscription quota exceeded." },
          }),
        },
      },
    },
    {
      name: "a provider.quota account budget (429)",
      failureClass: "usage_limit",
      error: {
        type: "provider.quota",
        message: "Upstream request failed: Account budget exceeded",
        status: 429,
      },
    },
    {
      name: "a provider.rate-limit failure (429)",
      failureClass: "usage_limit",
      error: {
        type: "provider.rate-limit",
        message: "Rate limit exceeded: free-models-per-min.",
        status: 429,
      },
    },
  ] as const)("classifies $name as $failureClass", ({ error, failureClass }) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.failed", { sessionID: SESSION, error }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.failure?.class, failureClass);
      assert.equal(ended?.failure?.code, error.status === 402 ? "402" : error.type);
      assert.equal(ended?.failure?.message, error.message);
      assert.equal(ended?.failure?.retryable, false);
    }).pipe(Effect.scoped),
  );

  const resetsAt = "2027-01-01T00:00:00.000Z";
  it.effect.each([
    {
      type: "provider.quota",
      message: "Claude Code subscription limit reached. Resets at 1/1/2027, 12:00:00 AM GMT.",
      body: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: Date.parse(resetsAt) / 1000,
      },
      resetAt: resetsAt,
    },
    {
      type: "provider.model-budget-limit",
      message: "You've reached the spend limit for this model. Switch models to keep going.",
      body: { metadata: { coverage: "models", resetsAt } },
      status: 429,
      resetAt: resetsAt,
    },
    {
      type: "provider.budget-limit",
      message: "Workspace usage limit reached. Model use is paused until the limit resets.",
      body: {
        error: {
          details: [{ reason: "BudgetLimitError", metadata: { coverage: "all", resetsAt } }],
        },
      },
      status: 429,
      resetAt: resetsAt,
    },
    {
      type: "provider.chatgpt-workspace-limit",
      message: "You've reached the usage limit your ChatGPT workspace admin set for you.",
      body: { error: { code: "subscription_sharing_workplace_individual_usage_limit_exceeded" } },
      resetAt: undefined,
    },
  ])("keeps the scope and reset of $type", ({ body, resetAt, ...fields }) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { ...fields, response: { body: JSON.stringify(body) } },
        }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const failure = (yield* Fiber.join(terminal))?.failure;
      assert.equal(failure?.class, "usage_limit");
      assert.equal(
        failure?.usageLimitScope,
        fields.type === "provider.model-budget-limit" ? "model" : undefined,
      );
      assert.equal(failure?.resetAt, resetAt);
      assert.equal(failure?.message, fields.message);
    }).pipe(Effect.scoped),
  );

  it.effect("ends the turn when its terminal event is one this build cannot decode", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        // A reason added after 2.0.18: the full schema rejects the frame.
        event("session.execution.interrupted", { sessionID: SESSION, reason: "budget" }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "interrupted");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a turn running through a start event this build cannot decode", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        {
          type: "emit_inbound",
          frame: {
            type: "sdk.event",
            event: {
              id: "evt_executionstartedx",
              created: 1,
              type: "session.execution.started",
              data: { sessionID: SESSION },
              durable: "not-an-envelope",
            },
          },
        },
        event("session.text.started", {
          sessionID: SESSION,
          assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
          ordinal: 0,
        }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
          ordinal: 0,
          text: "DONE",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const seen = yield* Fiber.join(collected);
      const terminals = seen.filter((event) => event.type === "turn.terminal");
      assert.deepEqual(
        terminals.map((event) => event.type === "turn.terminal" && event.status),
        ["completed"],
      );
      // The reply after the malformed start still reached the turn.
      assert.isTrue(
        seen.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "DONE",
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("stops running turns on an external server when the session closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
        ],
        { external: true },
      ).pipe(Scope.provide(scope));
      yield* runtime.startTurn(turnInput(thread));
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("ends a turn on Stop when OpenCode dropped it without an event", () =>
    Effect.gen(function* () {
      const prompt = [out("session.prompt", { sessionID: SESSION, text: "<any>" }), promptAccepted];
      const started = event("session.execution.started", { sessionID: SESSION });
      const idle = [out("session.active"), replyData("session.active", {})];
      const { runtime, thread } = yield* resumed([
        ...prompt,
        started,
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: false }),
        ...idle,
        ...idle,
        ...prompt,
        started,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const running = yield* Deferred.make<void>();
      const statuses = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "running"
            ? Deferred.succeed(running, undefined)
            : Effect.void,
        ),
        Stream.flatMap((event) =>
          event.type === "turn.terminal" ? Stream.make(event.status) : Stream.empty,
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(running);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* runtime.startTurn(turnInput(thread));
      assert.deepEqual(yield* Fiber.join(statuses), ["interrupted", "completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing for a turn stopped while it reads the workspace's commands", () =>
    Effect.gen(function* () {
      // The command list never answers; the Stop lands while the turn waits
      // on it, before anything was sent, so OpenCode has nothing running. The
      // replay fails on any prompt or command sent after the Stop.
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", "<hang>"),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: false }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const started = yield* runtime
        .startTurn({
          ...turnInput(thread),
          message: { ...turnInput(thread).message, text: "/hello WORLD" },
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      // The command list times out; the stopped turn must not go on to prompt.
      yield* TestClock.adjust("6 seconds");
      yield* Fiber.join(started);
      const updates = Array.from(yield* Fiber.join(events));
      assert.deepInclude(updates.at(-1), { status: "interrupted" });
      const turn = updates.findLast((event) => event.type === "provider_turn.updated");
      assert.deepInclude(turn?.providerTurn, { status: "interrupted", promptDropped: true });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("ends a turn locally when a stuck server never answers Stop", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", "<hang>"),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const interrupt = yield* runtime
        .interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(interrupt);
      assert.equal((yield* Fiber.join(terminal))?.status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  /** A subagent's session as 2.0.18 announced it in the spike's `background` run. */
  const childCreated = (child: string) => ({
    sessionID: child,
    slug: "proud-canyon",
    version: "2.0.18",
    projectID: "global",
    parentID: SESSION,
    location: { directory: WORK },
    subpath: "",
    title: "Sleep",
    agent: "general",
    model: { id: "big-pickle", providerID: "opencode", variant: "default" },
  });
  const childInstructions = (sessionID: string) => [
    out("session.instructions.entry.put", {
      sessionID,
      key: "t3-code",
      value: buildRuntimeInstructions({ harness: "OpenCode" }),
    }),
    reply("session.instructions.entry.put", null),
  ];
  /** A turn whose model launched a background subagent that still runs. */
  const backgroundLaunch = (child: string): ReadonlyArray<ProviderReplayEntry> => {
    const call = "call-background";
    const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: call };
    return [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      event("session.execution.started", { sessionID: SESSION }),
      event("session.tool.input.started", { ...tool, name: "subagent" }),
      event("session.tool.called", {
        ...tool,
        name: "subagent",
        input: { description: "Sleep", prompt: "sleep", background: true },
        executed: false,
      }),
      event("session.created", childCreated(child)),
      ...childInstructions(child),
      event("session.tool.progress", {
        ...tool,
        metadata: { sessionID: child, status: "running" },
      }),
    ];
  };
  // The subagent's child thread hangs off the app thread's lineage.
  const withLineage = (thread: OrchestrationV2ProviderThread) => ({
    ...turnInput(thread),
    appThread: {
      id: threadId,
      title: TITLE,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2AppThread,
  });
  /**
   * The continuation turn the orchestrator starts for an offered wake: its
   * message is the one the offer named, as `ProviderContinuationService` dispatches it.
   */
  const continuationTurn = (
    thread: OrchestrationV2ProviderThread,
    offer: ProviderContinuationRequests.ProviderContinuationRequest,
    suffix = "wake",
  ) => ({
    ...withLineage(thread),
    runId: RunId.make(`run:opencode2-adapter:${suffix}`),
    runOrdinal: 2,
    providerTurnOrdinal: 2,
    attemptId: RunAttemptId.make(`attempt:opencode2-adapter:${suffix}`),
    message: {
      ...turnInput(thread).message,
      messageId: offer.messageId!,
      text: offer.detail ?? "",
      createdBy: "agent" as const,
      creationSource: "provider" as const,
    },
  });
  const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
  /**
   * The single reader of the runtime's events: resolves `attached` once the
   * running background child has its thread, then returns the turn's terminal.
   */
  const watchBackgroundTurn = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
    Effect.gen(function* () {
      const attached = yield* Deferred.make<void>();
      const terminal = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "subagent.updated" && event.subagent.childThreadId !== null
            ? Deferred.succeed(attached, undefined)
            : Effect.void,
        ),
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
        Effect.forkScoped,
      );
      return { attached: Deferred.await(attached), terminal: Fiber.join(terminal) };
    });
  it.effect("gives a native subagent SSHCode instructions once, leaving other sessions alone", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          event("session.created", { ...childCreated("ses_other"), parentID: "ses_unknown" }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        {
          beforeResponse: (path) =>
            Effect.sync(() => {
              if (path.endsWith("/instructions/entries/t3-code")) writes.push(path.split("/")[4]!);
            }),
        },
      );
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(withLineage(thread));
      assert.equal((yield* watch.terminal)?.status, "completed");
      assert.deepEqual(writes, [SESSION, CHILD]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps background subagents running when a turn is interrupted to restart it", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        // Only the parent's execution is stopped.
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.attached;
      // The orchestrator's restart interrupt: no `requestRuntimeRestart`.
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
      });
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the picture a tool returns beside its text", () =>
    Effect.gen(function* () {
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-picture" };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...tool, name: "read" }),
        event("session.tool.called", {
          ...tool,
          name: "read",
          input: { path: "shot.png" },
          executed: true,
        }),
        event(
          "session.tool.success",
          {
            ...tool,
            content: [
              { type: "text", text: "Image read successfully" },
              { type: "file", mime: "image/png", uri: "data:image/png;base64,c2hvdA==" },
              { type: "file", mime: "application/pdf", uri: "data:application/pdf;base64,cGRm" },
              { type: "file", mime: "image/png", uri: "file:///project/shot.png" },
            ],
            metadata: { truncated: false },
            executed: true,
          },
          undefined,
          2,
        ),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const outputs = (yield* Fiber.join(events)).flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.status === "completed"
          ? [event.turnItem.output]
          : [],
      );
      assert.deepEqual(outputs, [
        {
          content: [
            { type: "text", text: "Image read successfully" },
            { type: "image", mimeType: "image/png", data: "c2hvdA==" },
          ],
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("restores exact T3 MCP results from Code Mode in reported call order", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => sessions.clear(threadId));
      const server = "t3-code-thread_opencode2-adapter";
      const first = { task: "Review first" };
      const second = { task: "Review second" };
      const foreign = { task: "Foreign" };
      const ambiguous = { task: "Review either" };
      yield* sessions.recordToolResult(threadId, "delegate_task", second, { taskId: "task-2" });
      yield* sessions.recordToolResult(threadId, "delegate_task", first, { taskId: "task-1" });
      yield* sessions.recordToolResult(threadId, "delegate_task", foreign, { taskId: "foreign" });
      yield* sessions.recordToolResult(threadId, "delegate_task", ambiguous, { taskId: "task-3" });
      yield* sessions.recordToolResult(threadId, "delegate_task", ambiguous, { taskId: "task-4" });
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-execute" };
      const call = (input: Record<string, unknown>, name = server) => ({
        tool: `${name}.delegate_task`,
        status: "completed",
        input,
      });
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...tool, name: "execute" }),
        event("session.tool.called", {
          ...tool,
          name: "execute",
          input: { code: "<script>" },
          executed: true,
        }),
        event(
          "session.tool.success",
          {
            ...tool,
            content: [{ type: "text", text: "Script finished" }],
            metadata: {
              truncated: false,
              toolCalls: [
                call({ task: "Missing" }),
                call(first),
                call(foreign, "other"),
                call(second),
                call(ambiguous),
                call({ task: "Still missing" }),
              ],
            },
            executed: true,
          },
          undefined,
          2,
        ),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const received = yield* Fiber.join(events);
      assert.isTrue(
        received.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "execute" &&
            event.turnItem.status === "completed",
        ),
      );
      const projected = received.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.toolName === "t3-code.delegate_task"
          ? [event.turnItem.output]
          : [],
      );
      assert.deepEqual(projected, [{ taskId: "task-1" }, { taskId: "task-2" }]);
      assert.deepEqual(yield* sessions.takeToolResult(threadId, "delegate_task", foreign), {
        taskId: "foreign",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("stops background subagents on a user Stop", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        out("session.interrupt", { sessionID: CHILD }),
        reply("session.interrupt", { interrupted: true }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.attached;
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: ProviderTurnId.make("previous-turn"),
        requestRuntimeRestart: true,
      });
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped),
  );

  it.effect("stops a background subagent launched between Stop and the parent ending", () =>
    Effect.gen(function* () {
      const launch = backgroundLaunch(CHILD);
      const { runtime, thread } = yield* resumed([
        ...launch.slice(0, 3),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        ...launch.slice(3),
        event("session.execution.interrupted", { sessionID: SESSION }),
        out("session.interrupt", { sessionID: CHILD }),
        reply("session.interrupt", { interrupted: true }),
      ]);
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* watch.attached;
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps tracking a background subagent whose Stop did not reach it", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        out("session.interrupt", { sessionID: CHILD }),
        reply("session.interrupt", {
          status: 500,
          body: { _tag: "UnknownError", message: "interrupt failed" },
        }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.attached;
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      // The subagent still runs, so the session is not idle and the next Stop reaches it.
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("stops a background subagent announced before its call named it", () =>
    Effect.gen(function* () {
      const call = "call-background";
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: call };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...tool, name: "subagent" }),
        event("session.tool.called", {
          ...tool,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        // OpenCode announces the child before the call's progress names it.
        event("session.created", childCreated(CHILD)),
        ...childInstructions(CHILD),
        // Emitted after the announcement, so the Stop comes after it too.
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant",
          ordinal: 0,
          text: "Launched.",
        }),
        out("session.interrupt", { sessionID: CHILD }),
        reply("session.interrupt", { interrupted: true }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const announced = yield* Deferred.make<void>();
      const terminal = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? Deferred.succeed(announced, undefined)
            : Effect.void,
        ),
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(announced);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "interrupted");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped),
  );

  it.effect("gives a background subagent the rules of a mode changed while it runs", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // The next turn runs Supervised while the subagent from Full access still runs.
        out("agent.list", "<any>"),
        reply("agent.list", agentList),
        out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
        reply("session.update", null),
        // A subagent's session may use its thread's T3 MCP server.
        out("session.update", {
          sessionID: CHILD,
          permissions: [...supervisedRules.slice(0, 3), ...mcpRules],
        }),
        reply("session.update", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const firstEnded = yield* Deferred.make<void>();
      const ended = yield* runtime.events.pipe(
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.tap(() => Deferred.succeed(firstEnded, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(firstEnded);
      yield* runtime.startTurn({
        ...withLineage(thread),
        runId: RunId.make("run:opencode2-adapter:2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
        runtimePolicy: policy("approval-required"),
      });
      assert.deepEqual(
        [...(yield* Fiber.join(ended))].map((terminal) => terminal.status),
        ["completed", "completed"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a finished background subagent's queued report as pending work", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // The child ends; OpenCode queues its report for the parent, and only
        // then starts the parent's follow-up execution.
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.inbox.enqueued", {
          inboxID: "msg_report",
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
              description: "Sleep",
              metadata: {
                source: "subagent",
                childID: CHILD,
                agent: "General",
                state: "completed",
              },
            },
            delivery: "steer",
          },
        }),
        // Emitted once the report is in, so the check below runs in the gap.
        event("session.usage.updated", { sessionID: SESSION }),
      ]);
      const reported = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "subagent.updated" && event.subagent.status === "completed"
            ? Deferred.succeed(reported, undefined)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(reported);
      // The follow-up execution OpenCode will start for the report is still to come.
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  /** A `subagent` call's result while its subagent runs on (`session.tool.success` is at version 2). */
  const returnedRunning = (id: string): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: {
      type: "sdk.event",
      event: {
        id: `evt_toolsuccess_${id}`,
        created: 1,
        type: "session.tool.success",
        data: {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant",
          id,
          content: [{ type: "text", text: "The subagent is working in the background." }],
          metadata: { sessionID: CHILD, status: "running" },
          executed: true,
        },
        durable: { aggregateID: SESSION, seq: 1, version: 2 },
      },
    },
  });
  /** The model calls the subagent again by its session; the tool returns while it runs on. */
  const callAgain = (
    input: Record<string, unknown>,
    { id = "call-again", writesRules = true } = {},
  ): ReadonlyArray<ProviderReplayEntry> => {
    const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id };
    return [
      event("session.tool.input.started", { ...tool, name: "subagent" }),
      event("session.tool.called", {
        ...tool,
        name: "subagent",
        input: { description: "Again", prompt: "also this", sessionID: CHILD, ...input },
        executed: false,
      }),
      event("session.tool.progress", {
        ...tool,
        metadata: { sessionID: CHILD, status: "running" },
      }),
      // The adapter writes a child's rules only when they changed.
      ...(writesRules
        ? [
            out("session.update", { sessionID: CHILD, permissions: "<any>" }),
            reply("session.update", null),
          ]
        : []),
      returnedRunning(tool.id),
    ];
  };
  const childReport = (inboxID: string, text: string, description = "Sleep") =>
    event("session.inbox.enqueued", {
      inboxID,
      sessionID: SESSION,
      item: {
        type: "synthetic",
        payload: {
          // OpenCode 2.6 on; the other reports here are the older `<subagent …>`.
          text: `<background-result kind="subagent" sessionID="${CHILD}" state="completed" description="${description}">\n${text}\n</background-result>`,
          description,
          metadata: { source: "subagent", childID: CHILD, agent: "General", state: "completed" },
        },
        delivery: "steer",
      },
    });
  const watchCalls = (
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    thread: OrchestrationV2ProviderThread,
  ) =>
    Effect.gen(function* () {
      const callsById = new Map<string, { status: string; result: string | null }>();
      const calls = new Map<string, { status: string; result: string | null }>();
      const childTurns = new Map<string, string>();
      const callsAtChildTurnStart = new Map<
        string,
        Record<string, { status: string; result: string | null }>
      >();
      const state: { roster: ReadonlyArray<unknown> | undefined } = { roster: undefined };
      let wake = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (event.type === "subagent.updated") {
              callsById.set(event.subagent.nativeTaskRef?.nativeId ?? "", {
                status: event.subagent.status,
                result: event.subagent.result,
              });
            }
            if (event.type === "subagent.updated" && event.subagent.title !== null) {
              calls.set(event.subagent.title, {
                status: event.subagent.status,
                result: event.subagent.result,
              });
            }
            if (event.type === "provider_thread.updated" && event.providerThread.id === thread.id) {
              state.roster = event.providerThread.pendingBackgroundTasks;
            }
            const id =
              event.type === "provider_turn.updated"
                ? event.providerTurn.nativeTurnRef?.nativeId
                : undefined;
            if (
              event.type === "provider_turn.updated" &&
              id?.startsWith(`${CHILD}:turn:`) === true
            ) {
              if (!childTurns.has(id)) {
                callsAtChildTurnStart.set(id, Object.fromEntries(calls));
              }
              childTurns.set(id, event.providerTurn.status);
            }
            yield* Deferred.succeed(wake, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const until = (check: () => boolean): Effect.Effect<void> =>
        Effect.suspend(() => {
          if (check()) return Effect.void;
          return Effect.gen(function* () {
            wake = yield* Deferred.make<void>();
            if (check()) return;
            yield* Deferred.await(wake);
            yield* until(check);
          });
        });
      return { calls, callsById, callsAtChildTurnStart, childTurns, state, until };
    });
  const launchedAndRunning = [
    ...backgroundLaunch(CHILD),
    returnedRunning("call-background"),
    event("session.execution.started", { sessionID: CHILD }),
  ];

  const childSaid = (text: string, run = 1) =>
    event("session.text.ended", {
      sessionID: CHILD,
      assistantMessageID: `msg_child_${run}`,
      ordinal: 0,
      text,
    });
  it.effect("shows the model a subagent runs on when it is sent back to work", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        returnedRunning("call-background"),
        event("session.execution.started", { sessionID: CHILD }),
        event("session.step.started", {
          sessionID: CHILD,
          assistantMessageID: "msg_child_1",
          agent: "general",
          model: { id: "big-pickle", providerID: "opencode", variant: "default" },
          started: 1,
        }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        ...callAgain({ background: true }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      const models = new Map(
        (yield* Fiber.join(events)).flatMap((event) =>
          event.type === "subagent.updated"
            ? [[event.subagent.nativeTaskRef?.nativeId, event.subagent.model] as const]
            : [],
        ),
      );
      assert.deepEqual(Object.fromEntries(models), {
        "call-background": "opencode/big-pickle",
        "call-again": "opencode/big-pickle",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      name: "an earlier run's report never arrived",
      replay: [
        ...launchedAndRunning,
        ...callAgain({ background: true }),
        childSaid("FIRST_OK"),
        event("session.execution.succeeded", { sessionID: CHILD }),
        ...callAgain({ background: true }, { id: "call-later", writesRules: false }),
        event("session.execution.started", { sessionID: CHILD }),
        childSaid("SECOND_OK", 2),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        childReport("msg_report_2", "SECOND_OK", "Again > later"),
      ],
      expected: {
        "call-background": { status: "completed", result: "FIRST_OK" },
        "call-again": { status: "completed", result: "FIRST_OK" },
        "call-later": { status: "completed", result: "SECOND_OK" },
      },
    },
    {
      name: "both runs' reports arrive after the runs ended",
      replay: [
        ...launchedAndRunning,
        event("session.execution.succeeded", { sessionID: CHILD }),
        ...callAgain({ background: true, description: "Sleep" }),
        event("session.execution.started", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        childReport("msg_report_1", "FIRST_OK"),
        childReport("msg_report_2", "SECOND_OK"),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ],
      expected: {
        "call-background": { status: "completed", result: "FIRST_OK" },
        "call-again": { status: "completed", result: "SECOND_OK" },
      },
    },
    {
      name: "two runs with the same answer report late",
      replay: [
        ...launchedAndRunning,
        childSaid("DONE"),
        event("session.execution.succeeded", { sessionID: CHILD }),
        ...callAgain({ background: true }),
        event("session.execution.started", { sessionID: CHILD }),
        childSaid("DONE", 2),
        event("session.execution.succeeded", { sessionID: CHILD }),
        childReport("msg_report_1", "DONE"),
        ...callAgain({ background: true }, { id: "call-later", writesRules: false }),
        event("session.execution.started", { sessionID: CHILD }),
        childReport("msg_report_2", "DONE", "Again"),
        childSaid("THIRD_OK", 3),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        childReport("msg_report_3", "THIRD_OK", "Again"),
      ],
      expected: {
        "call-background": { status: "completed", result: "DONE" },
        "call-again": { status: "completed", result: "DONE" },
        "call-later": { status: "completed", result: "THIRD_OK" },
      },
    },
    {
      name: "the call it joined already returned",
      replay: [
        ...backgroundLaunch(CHILD),
        event("session.execution.started", { sessionID: CHILD }),
        ...callAgain({ background: true }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event(
          "session.tool.success",
          {
            sessionID: SESSION,
            assistantMessageID: "msg_assistant",
            id: "call-background",
            content: [{ type: "text", text: "FIRST_OK" }],
            metadata: { sessionID: CHILD, status: "completed" },
            executed: true,
          },
          undefined,
          2,
        ),
        event("session.execution.succeeded", { sessionID: SESSION }),
        childReport("msg_report", "CHILD_OK", "Again"),
      ],
      expected: {
        "call-background": { status: "completed", result: "FIRST_OK" },
        "call-again": { status: "completed", result: "CHILD_OK" },
      },
    },
  ])("settles a resumed subagent's calls when $name", ({ replay, expected }) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(replay);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(
        () =>
          watch.state.roster?.length === 0 &&
          Object.keys(expected).every((id) => watch.callsById.get(id)?.status === "completed"),
      );
      assert.deepEqual(Object.fromEntries(watch.callsById), expected);
    }).pipe(Effect.scoped),
  );

  it.effect("answers a stopped subagent's next run", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        out("session.interrupt", { sessionID: CHILD }),
        reply("session.interrupt", { interrupted: true }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
        // OpenCode never delivers a report of the run the Stop ended.
        event("session.execution.interrupted", { sessionID: CHILD }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        ...callAgain({ background: true }),
        event("session.execution.started", { sessionID: CHILD }),
        childSaid("AGAIN_OK", 2),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        childReport("msg_report_2", "AGAIN_OK", "Again"),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      // The child's run has started, so its call is known as a background one.
      yield* watch.until(() => watch.childTurns.size === 1);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* watch.until(() => watch.callsById.get("call-background")?.status === "interrupted");
      yield* runtime.startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread });
      yield* watch.until(() => {
        const again = watch.callsById.get("call-again")?.status;
        return again !== undefined && again !== "running";
      });
      assert.deepEqual(watch.callsById.get("call-again"), {
        status: "completed",
        result: "AGAIN_OK",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["joined", "unconfirmed", "later run", "replayed"] as const)(
    "a cancel settles only the work OpenCode confirmed it stopped (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const confirmed = scenario !== "unconfirmed";
        const tool = {
          sessionID: SESSION,
          assistantMessageID: "msg_cancel",
          id: "cancel-one",
          name: "cancel",
        };
        const text = confirmed
          ? `Cancelled ${CHILD}.`
          : `No running background work with id Cancelled ${CHILD}.`;
        const cancel = [
          event("session.tool.input.started", tool),
          event("session.tool.called", { ...tool, input: { ids: [CHILD] }, executed: false }),
          event(
            "session.tool.success",
            { ...tool, content: [{ type: "text", text }], executed: true },
            undefined,
            2,
          ),
        ];
        const { runtime, thread } = yield* resumed([
          ...launchedAndRunning,
          ...(scenario === "later run"
            ? [childSaid("FIRST_OK"), event("session.execution.succeeded", { sessionID: CHILD })]
            : []),
          ...callAgain({ background: true }),
          ...(scenario === "later run"
            ? [event("session.execution.started", { sessionID: CHILD })]
            : []),
          ...(confirmed ? [event("session.execution.interrupted", { sessionID: CHILD })] : []),
          ...cancel,
          ...(scenario === "replayed"
            ? [
                ...callAgain(
                  { background: true, description: "Later" },
                  { id: "call-later", writesRules: false },
                ),
                event("session.execution.started", { sessionID: CHILD }),
                ...cancel,
              ]
            : []),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const recorded = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        const calls = new Map<string | null, { status: string; result: string | null }>();
        for (const event of yield* Fiber.join(recorded)) {
          if (event.type === "subagent.updated") calls.set(event.subagent.title, event.subagent);
        }
        const status = confirmed ? "interrupted" : "running";
        if (scenario === "later run")
          assert.deepInclude(calls.get("Sleep"), { status: "completed", result: "FIRST_OK" });
        else assert.equal(calls.get("Sleep")?.status, status);
        assert.equal(calls.get("Again")?.status, status);
        if (scenario === "replayed") assert.equal(calls.get("Later")?.status, "running");
        assert.equal(
          yield* runtime.hasPendingBackgroundWorkForThread!(thread),
          !confirmed || scenario === "replayed",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("settles a background subagent that fails, so no work is left pending", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        // The parent turn ends, and the background child fails: it reports
        // nothing back, so its call has to end with the failure.
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.failed", {
          sessionID: CHILD,
          error: { type: "provider.quota", message: "Rate limit exceeded." },
        }),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(
        () => watch.calls.get("Sleep")?.status === "failed" && watch.state.roster?.length === 0,
      );
      assert.deepEqual(watch.state.roster, []);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("settles every call joined to a failed background subagent", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        // A second call joins the running child, so its turn answers for both.
        ...callAgain({ background: true }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.failed", {
          sessionID: CHILD,
          error: { type: "provider.quota", message: "Rate limit exceeded." },
        }),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(
        () =>
          watch.calls.get("Sleep")?.status === "failed" &&
          watch.calls.get("Again")?.status === "failed" &&
          watch.state.roster?.length === 0,
      );
      assert.deepEqual(watch.state.roster, []);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("settles the background call a foreground call joined to a failed child", () =>
    Effect.gen(function* () {
      const again = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-again" };
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        // A foreground call joins the running background child. It is only
        // marked background once its own tool call returns, so the child can
        // fail while this call is still the foreground one.
        event("session.tool.input.started", { ...again, name: "subagent" }),
        event("session.tool.called", {
          ...again,
          name: "subagent",
          input: { description: "Again", prompt: "also this", sessionID: CHILD },
          executed: false,
        }),
        event("session.tool.progress", {
          ...again,
          metadata: { sessionID: CHILD, status: "running" },
        }),
        out("session.update", { sessionID: CHILD, permissions: "<any>" }),
        reply("session.update", null),
        // The child fails while the joined call is still the foreground one.
        event("session.execution.failed", {
          sessionID: CHILD,
          error: { type: "provider.quota", message: "Rate limit exceeded." },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(
        () =>
          watch.calls.get("Sleep")?.status === "failed" &&
          watch.calls.get("Again")?.status === "failed" &&
          watch.state.roster?.length === 0,
      );
      assert.deepEqual(watch.state.roster, []);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("settles every call that joined a running subagent with its one report", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        // OpenCode steers the running subagent and joins its run: one report answers both calls.
        ...callAgain({ background: true }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        childReport("msg_report", "CHILD_OK"),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(
        () =>
          watch.calls.get("Again")?.status === "completed" &&
          watch.calls.get("Sleep")?.status === "completed" &&
          watch.state.roster?.length === 0,
      );
      assert.deepEqual(Object.fromEntries(watch.calls), {
        Sleep: { status: "completed", result: "CHILD_OK" },
        Again: { status: "completed", result: "CHILD_OK" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["completed", "failed"] as const)(
    "keeps a background child's question open past its parent's %s turn",
    (status) =>
      Effect.gen(function* () {
        const form = { ...colorForm, sessionID: CHILD };
        const { runtime, thread } = yield* resumed([
          ...launchedAndRunning,
          event("form.created", { form }),
          status === "failed"
            ? event("session.execution.failed", {
                sessionID: SESSION,
                error: { type: "provider", message: "failed" },
              })
            : event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
        const ended = yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn.terminal" ||
              (event.type === "provider_turn.updated" && event.providerTurn.status === status),
          ),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        const request = yield* Fiber.join(requested);
        assert.equal(request?.nativeRequestRef?.nativeId, form.id);
        for (const terminal of yield* Fiber.join(ended)) {
          assert.deepEqual(
            "retainedRuntimeRequestIds" in terminal
              ? terminal.retainedRuntimeRequestIds
              : undefined,
            [request!.id],
          );
          if (terminal.type === "turn.terminal" && terminal.status === "failed")
            assert.isTrue(terminal.childTurnsContinue);
        }
      }).pipe(Effect.scoped),
  );

  // A cancel without a message aborts the asking session's step, so the child would never report.
  it.effect.each(["cancel", "decline"] as const)(
    "lets a background child carry on when its question is dismissed with %s",
    (decision) =>
      Effect.gen(function* () {
        const form = { ...colorForm, sessionID: CHILD };
        const { runtime, thread } = yield* resumed([
          ...launchedAndRunning,
          event("form.created", { form }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("session.form.cancel", { sessionID: CHILD, formID: form.id, message: "<string>" }),
          reply("session.form.cancel", null),
        ]);
        const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(withLineage(thread));
        const request = yield* Fiber.join(requested);
        yield* runtime.respondToRuntimeRequest({ requestId: request!.id, decision });
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a foreground call that joined a background run for that run's report", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        // Without `background`, the call joins the run in the background all the same.
        ...callAgain({}),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        childReport("msg_report", "CHILD_OK"),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(
        () =>
          watch.calls.get("Again")?.status === "completed" &&
          watch.calls.get("Sleep")?.status === "completed" &&
          watch.state.roster?.length === 0,
      );
      // Not settled empty when the turn that made it ended.
      assert.deepEqual(watch.calls.get("Again"), { status: "completed", result: "CHILD_OK" });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a call to a finished subagent for its own run's report", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        event("session.execution.succeeded", { sessionID: CHILD }),
        // Called again after it ended but before its report: the call starts a new run.
        ...callAgain({ background: true }),
        childReport("msg_report_1", "FIRST_OK"),
        event("session.execution.started", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        childReport("msg_report_2", "SECOND_OK"),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(withLineage(thread));
      // The new run's turn starts after the first report was handled.
      yield* watch.until(() => watch.childTurns.has(`${CHILD}:turn:2`));
      assert.deepEqual(watch.callsAtChildTurnStart.get(`${CHILD}:turn:2`), {
        Sleep: { status: "completed", result: "FIRST_OK" },
        Again: { status: "running", result: null },
      });
      yield* watch.until(() => watch.calls.get("Again")?.status === "completed");
      assert.deepEqual(watch.calls.get("Again"), { status: "completed", result: "SECOND_OK" });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves no background work pending once a reconnect finds its subagent gone", () =>
    Effect.gen(function* () {
      // The subagent ends while the stream is down: its end, its report and
      // the follow-up it starts are never seen. `session.active` lists nothing.
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.execution.started", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        { type: "runtime_exit", status: "success" } as const,
        out("event.subscribe"),
        out("session.active"),
        replyData("session.active", {}),
      ]);
      const settled = yield* Deferred.make<string | null>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "subagent.updated" && event.subagent.status === "interrupted"
            ? Deferred.succeed(settled, event.subagent.result)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      assert.include((yield* Deferred.await(settled)) ?? "", "lost its connection to OpenCode");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("stops a nested background subagent's report on its own parent's session", () =>
    Effect.gen(function* () {
      const MIDDLE = "ses_middle0000000000000000000";
      const GRANDCHILD = "ses_grandchild00000000000000";
      const tool = (session: string, id: string) => ({
        sessionID: session,
        assistantMessageID: `msg_assistant_${id}`,
        id,
      });
      const report = {
        inboxID: "msg_nested_report",
        sessionID: MIDDLE,
        item: {
          type: "synthetic",
          payload: {
            text: `<subagent sessionID="${GRANDCHILD}" state="cancelled" description="Deep">\n</subagent>`,
            description: "Deep",
            metadata: {
              source: "subagent",
              childID: GRANDCHILD,
              agent: "General",
              state: "cancelled",
            },
          },
          delivery: "steer",
        },
      };
      const offered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        // The thread's model starts a background subagent...
        event("session.tool.input.started", { ...tool(SESSION, "call-middle"), name: "subagent" }),
        event("session.tool.called", {
          ...tool(SESSION, "call-middle"),
          name: "subagent",
          input: { description: "Middle", prompt: "delegate", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(MIDDLE), title: "Middle" }),
        ...childInstructions(MIDDLE),
        event("session.tool.progress", {
          ...tool(SESSION, "call-middle"),
          metadata: { sessionID: MIDDLE, status: "running" },
        }),
        event("session.execution.started", { sessionID: MIDDLE }),
        // ...which starts one of its own in the background.
        event("session.tool.input.started", { ...tool(MIDDLE, "call-deep"), name: "subagent" }),
        event("session.tool.called", {
          ...tool(MIDDLE, "call-deep"),
          name: "subagent",
          input: { description: "Deep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", {
          ...childCreated(GRANDCHILD),
          parentID: MIDDLE,
          title: "Deep",
        }),
        ...childInstructions(GRANDCHILD),
        event("session.tool.progress", {
          ...tool(MIDDLE, "call-deep"),
          metadata: { sessionID: GRANDCHILD, status: "running" },
        }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant_root",
          ordinal: 0,
          text: "Launched.",
        }),
        // A Stop on the thread interrupts both background subagents.
        out("session.interrupt", { sessionID: MIDDLE }),
        reply("session.interrupt", { interrupted: true }),
        out("session.interrupt", { sessionID: GRANDCHILD }),
        reply("session.interrupt", { interrupted: true }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
        event("session.execution.interrupted", { sessionID: MIDDLE }),
        // OpenCode still reports the stopped grandchild to the middle session
        // and wakes it; that execution is stopped, not run as a subagent turn.
        event("session.inbox.enqueued", report),
        event("session.execution.started", { sessionID: MIDDLE }),
        out("session.interrupt", { sessionID: MIDDLE }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: MIDDLE }),
        // Later OpenCode runs the thread's own session by itself: a follow-up
        // T3 offers a turn for, which marks that everything above was handled.
        event("session.execution.started", { sessionID: SESSION }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      const launched = yield* Deferred.make<void>();
      const middleTurns: Array<string> = [];
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId?.startsWith(`${MIDDLE}:turn:`) === true
            ) {
              middleTurns.push(event.providerTurn.nativeTurnRef.nativeId);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") {
              yield* Deferred.succeed(launched, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(launched);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      // The report wakes the middle session; the adapter stops that execution
      // (the replay fails on any other request) and opens no turn for it.
      yield* Deferred.await(offered);
      assert.deepEqual([...new Set(middleTurns)], [`${MIDDLE}:turn:1`]);
    }).pipe(Effect.scoped),
  );

  /**
   * A foreground subagent starts one in the background and returns, so the
   * thread's turn ends while that one runs. Frames as 2.0.18 sent them in a
   * live run with `subagent_depth` 2, ids shortened.
   */
  const MIDDLE = "ses_middle0000000000000000000";
  const DEEP = "ses_grandchild00000000000000";
  const toolOf = (session: string, id: string) => ({
    sessionID: session,
    assistantMessageID: `msg_assistant_${id}`,
    id,
  });
  const deepReport = (state: "completed" | "cancelled") =>
    event("session.inbox.enqueued", {
      inboxID: "msg_deep_report",
      sessionID: MIDDLE,
      item: {
        type: "synthetic",
        payload: {
          text: `<subagent sessionID="${DEEP}" state="${state}" description="Deep">\nDEEP_OK\n</subagent>`,
          description: "Deep",
          metadata: { source: "subagent", childID: DEEP, agent: "General", state },
        },
        delivery: "steer",
      },
    });
  const nestedLaunch: ReadonlyArray<ProviderReplayEntry> = [
    out("session.prompt", { sessionID: SESSION, text: "<any>" }),
    promptAccepted,
    event("session.execution.started", { sessionID: SESSION }),
    event("session.tool.input.started", { ...toolOf(SESSION, "call-middle"), name: "subagent" }),
    event("session.tool.called", {
      ...toolOf(SESSION, "call-middle"),
      name: "subagent",
      input: { description: "Middle", prompt: "delegate" },
      executed: false,
    }),
    event("session.created", { ...childCreated(MIDDLE), title: "Middle" }),
    ...childInstructions(MIDDLE),
    event("session.tool.progress", {
      ...toolOf(SESSION, "call-middle"),
      metadata: { sessionID: MIDDLE, status: "running" },
    }),
    event("session.execution.started", { sessionID: MIDDLE }),
    event("session.tool.input.started", { ...toolOf(MIDDLE, "call-deep"), name: "subagent" }),
    event("session.tool.called", {
      ...toolOf(MIDDLE, "call-deep"),
      name: "subagent",
      input: { description: "Deep", prompt: "sleep", background: true },
      executed: false,
    }),
    event("session.created", { ...childCreated(DEEP), parentID: MIDDLE, title: "Deep" }),
    ...childInstructions(DEEP),
    event("session.tool.progress", {
      ...toolOf(MIDDLE, "call-deep"),
      metadata: { sessionID: DEEP, status: "running" },
    }),
    event("session.tool.success", {
      ...toolOf(MIDDLE, "call-deep"),
      content: [{ type: "text", text: "The subagent is working in the background." }],
      metadata: { sessionID: DEEP, status: "running", truncated: false },
      executed: false,
    }),
    event("session.execution.started", { sessionID: DEEP }),
    event("session.execution.succeeded", { sessionID: MIDDLE }),
    event("session.tool.success", {
      ...toolOf(SESSION, "call-middle"),
      content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
      metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
      executed: false,
    }),
    event("session.execution.succeeded", { sessionID: SESSION }),
  ];
  /** The runtime's events, with the background subagent's statuses and the middle session's turns. */
  const watchNested = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
    Effect.gen(function* () {
      const deep: Array<string> = [];
      const middleTurns = new Map<string, string>();
      const terminals: Array<string> = [];
      const changed = yield* Deferred.make<void>();
      let wake = changed;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (event.type === "turn.terminal") terminals.push(event.status);
            if (event.type === "subagent.updated" && event.subagent.title === "Deep") {
              deep.push(event.subagent.status);
            }
            const native = event.type === "provider_turn.updated" ? event.providerTurn : undefined;
            const id = native?.nativeTurnRef?.nativeId;
            if (native !== undefined && id?.startsWith(`${MIDDLE}:turn:`) === true) {
              middleTurns.set(id, native.status);
            }
            yield* Deferred.succeed(wake, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      /** Waits until `check` holds for what the runtime emitted. */
      const until = (check: () => boolean): Effect.Effect<void> =>
        Effect.suspend(() => {
          if (check()) return Effect.void;
          return Effect.gen(function* () {
            wake = yield* Deferred.make<void>();
            if (check()) return;
            yield* Deferred.await(wake);
            yield* until(check);
          });
        });
      return { deep, middleTurns, terminals, until };
    });

  it.effect("a subagent started after the turn ended has a chat the run takes in", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.tool.input.started", { ...toolOf(CHILD, "call-deep"), name: "subagent" }),
        event("session.tool.called", {
          ...toolOf(CHILD, "call-deep"),
          name: "subagent",
          input: { description: "Deep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(DEEP), parentID: CHILD, title: "Deep" }),
        ...childInstructions(DEEP),
        event("session.tool.progress", {
          ...toolOf(CHILD, "call-deep"),
          metadata: { sessionID: DEEP, status: "running" },
        }),
      ]);
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const input = withLineage(thread);
      yield* runtime.startTurn(input);
      yield* runtime.events.pipe(
        Stream.tap((event) => Effect.sync(() => events.push(event))),
        Stream.takeUntil(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.title === "Deep" &&
            event.subagent.childThreadId !== null,
        ),
        Stream.runDrain,
      );
      const created = (title: string) => {
        const child = events.findLast(
          (event) => event.type === "subagent.updated" && event.subagent.title === title,
        );
        assert(child?.type === "subagent.updated" && child.subagent.childThreadId !== null);
        const { childThreadId } = child.subagent;
        return events.findIndex(
          (event) => event.type === "app_thread.created" && event.appThread.id === childThreadId,
        );
      };
      assert.isAbove(
        created("Deep"),
        events.findIndex((event) => event.type === "turn.terminal"),
      );

      const identity = {
        threadId,
        runId: input.runId,
        attemptId: input.attemptId,
        providerThreadId: thread.id,
      };
      let state = makeProviderEventRoutingState({ identity, providerTurnId: null });
      const taken = events.map((event) => {
        const [accepted, next] = routeProviderEvent(event, identity, state);
        state = next;
        return accepted;
      });
      assert.isTrue(taken[created("Deep")]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops a foreground subagent's background subagent after the turn ended", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        ...nestedLaunch,
        // The Stop reaches the background subagent. OpenCode reports it to the
        // middle session and wakes that session, which is stopped as well.
        out("session.interrupt", { sessionID: DEEP }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: DEEP }),
        deepReport("cancelled"),
        event("session.execution.started", { sessionID: MIDDLE }),
        out("session.interrupt", { sessionID: MIDDLE }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: MIDDLE }),
        // Later OpenCode runs the thread's own session by itself: a follow-up
        // T3 offers a turn for, which marks that everything above was handled.
        event("session.execution.started", { sessionID: SESSION }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      const watch = yield* watchNested(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(() => watch.terminals.length > 0);
      assert.deepEqual(watch.terminals, ["completed"]);
      // The middle call ended; the subagent it started runs on, and keeps the thread busy.
      assert.equal(watch.deep.at(-1), "running");
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* Deferred.await(offered);
      assert.equal(watch.deep.at(-1), "interrupted");
      // The replay fails on any request but the stops above, and no turn
      // opened for the middle session's stopped wake.
      assert.deepEqual([...watch.middleTurns.keys()], [`${MIDDLE}:turn:1`]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a reused subagent's background subagent tracked and stops it", () =>
    Effect.gen(function* () {
      const again = "call-middle-again";
      const { runtime, thread } = yield* resumed([
        ...nestedLaunch,
        // The next turn gives the running subagent the thread's rules, and its
        // model calls the middle subagent again, by its session.
        out("session.update", { sessionID: DEEP, permissions: "<any>" }),
        reply("session.update", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...toolOf(SESSION, again), name: "subagent" }),
        event("session.tool.called", {
          ...toolOf(SESSION, again),
          name: "subagent",
          input: { description: "Middle", prompt: "again", sessionID: MIDDLE },
          executed: false,
        }),
        event("session.tool.progress", {
          ...toolOf(SESSION, again),
          metadata: { sessionID: MIDDLE, status: "running" },
        }),
        out("session.update", { sessionID: MIDDLE, permissions: "<any>" }),
        reply("session.update", null),
        event("session.execution.started", { sessionID: MIDDLE }),
        event("session.execution.succeeded", { sessionID: MIDDLE }),
        event("session.tool.success", {
          ...toolOf(SESSION, again),
          content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
          metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
          executed: false,
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // A Stop still reaches the subagent the first call started.
        out("session.interrupt", { sessionID: DEEP }),
        reply("session.interrupt", { interrupted: true }),
      ]);
      const watch = yield* watchNested(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(() => watch.terminals.length === 1);
      yield* runtime.startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread });
      yield* watch.until(() => watch.terminals.length === 2);
      assert.deepEqual(watch.terminals, ["completed", "completed"]);
      // The first call's background subagent still runs after the second call.
      assert.equal(watch.deep.at(-1), "running");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      // The replay fails on a Stop that does not interrupt it.
      yield* watch.until(() => watch.deep.at(-1) === "interrupted");
    }).pipe(Effect.scoped),
  );

  it.effect("stops the turn a foreground subagent runs to answer its background subagent", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...nestedLaunch,
        // The background subagent ends; OpenCode wakes the middle session to answer it.
        event("session.execution.succeeded", { sessionID: DEEP }),
        deepReport("completed"),
        event("session.execution.started", { sessionID: MIDDLE }),
        event("session.text.ended", {
          sessionID: MIDDLE,
          assistantMessageID: "msg_assistant_answer",
          ordinal: 0,
          text: "Noted.",
        }),
        out("session.interrupt", { sessionID: MIDDLE }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: MIDDLE }),
      ]);
      const watch = yield* watchNested(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(() => watch.middleTurns.get(`${MIDDLE}:turn:2`) === "running");
      assert.equal(watch.deep.at(-1), "completed");
      // Its answer still runs after the thread's turn ended.
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* watch.until(() => watch.middleTurns.get(`${MIDDLE}:turn:2`) === "interrupted");
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("leaves nothing pending once a reconnect drops a subagent's queued report", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...nestedLaunch,
        // The background subagent ends and its report is queued for the middle
        // session; the stream drops before OpenCode wakes that session.
        event("session.execution.succeeded", { sessionID: DEEP }),
        deepReport("completed"),
        { type: "runtime_exit", status: "success" } as const,
        out("event.subscribe"),
        out("session.active"),
        replyData("session.active", {}),
      ]);
      const watch = yield* watchNested(runtime);
      yield* runtime.startTurn(withLineage(thread));
      yield* watch.until(() => watch.deep.at(-1) === "completed");
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      // The reconnect does not read back what the stream carried outside a
      // turn, so the report's follow-up is not waited on.
      yield* Effect.repeat(runtime.hasPendingBackgroundWorkForThread!(thread), {
        while: (pending) => pending,
      });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped),
  );

  /** A prompt accepted, then a Stop the server never answers, advanced past its timeout. */
  const stopTimedOut: ReadonlyArray<ProviderReplayEntry> = [
    out("session.prompt", { sessionID: SESSION, text: "<any>" }),
    promptAccepted,
    out("session.interrupt", { sessionID: SESSION }),
    reply("session.interrupt", "<hang>"),
  ];
  const secondTurn = (thread: OrchestrationV2ProviderThread) => ({
    ...turnInput(thread),
    runId: RunId.make("run:opencode2-adapter:2"),
    runOrdinal: 2,
    providerTurnOrdinal: 2,
    attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
  });
  const stopFirstTurn = (
    runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    thread: OrchestrationV2ProviderThread,
  ) =>
    Effect.gen(function* () {
      yield* runtime.startTurn(turnInput(thread));
      const interrupt = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(interrupt);
    });
  const terminals = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime, count: number) =>
    runtime.events.pipe(
      Stream.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      ),
      Stream.take(count),
      Stream.runCollect,
      Effect.forkScoped,
    );

  it.effect("ignores a Stop timeout after its target ended and another turn started", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["second-end"]);
      const { runtime, thread } = yield* resumed(
        [
          ...stopTimedOut,
          event("session.execution.interrupted", { sessionID: SESSION }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }, "second-end"),
        ],
        { replayGate: gate },
      );
      const first = yield* terminals(runtime, 1);
      yield* runtime.startTurn(turnInput(thread));
      const stop = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      assert.equal((yield* Fiber.join(first))[0]?.status, "interrupted");
      const second = yield* terminals(runtime, 1);
      yield* runtime.startTurn(secondTurn(thread));
      yield* Effect.promise(() => gate.waitForReached("second-end"));
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(stop);
      gate.release("second-end");
      assert.equal((yield* Fiber.join(second))[0]?.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
  it.effect("never lets a timed-out Stop's late end finish the next turn", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...stopTimedOut,
        // The server no longer runs the stopped execution, so the next turn goes ahead.
        out("session.active"),
        reply("session.active", { data: {} }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        // The stopped execution's end arrives late, then the new turn's own.
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { type: "provider", message: "second turn failed" },
        }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* stopFirstTurn(runtime, thread);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "interrupted");
      // Only the second turn's own end finishes it.
      assert.equal(second?.status, "failed");
      assert.equal(second?.failure?.message, "second turn failed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "starts the next turn once the server no longer runs a timed-out Stop's execution",
    () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          ...stopTimedOut,
          out("session.active"),
          reply("session.active", { data: {} }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const ended = yield* terminals(runtime, 2);
        yield* stopFirstTurn(runtime, thread);
        yield* runtime.startTurn(secondTurn(thread));
        const [, second] = yield* Fiber.join(ended);
        assert.equal(second?.status, "completed");
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("reads a timed-out Stop's next turn from an execution start it cannot decode", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...stopTimedOut,
        out("session.active"),
        reply("session.active", { data: {} }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        // A newer server's start: the full schema rejects it, but it still opens the turn.
        {
          type: "emit_inbound",
          frame: {
            type: "sdk.event",
            event: {
              id: "evt_executionstartednewer",
              created: 1,
              type: "session.execution.started",
              data: { sessionID: SESSION },
              durable: "not-an-envelope",
            },
          },
        },
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
          ordinal: 0,
          text: "DONE",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* stopFirstTurn(runtime, thread);
      yield* runtime.startTurn(secondTurn(thread));
      const [, second] = yield* Fiber.join(ended);
      assert.equal(second?.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("checks the server before prompting again after a prompt request failed", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        // The request failed, but the server may have taken the prompt.
        reply("session.prompt", {
          status: 502,
          body: { _tag: "UnknownError", message: "bad gateway" },
        }),
        out("session.active"),
        reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "failed");
      assert.equal(second?.failure?.message, OPENCODE_2_STILL_STOPPING);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("marks the prompt dropped when a turn ends because OpenCode is still stopping", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          status: 502,
          body: { _tag: "UnknownError", message: "bad gateway" },
        }),
        out("session.active"),
        reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
      ]);
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal" && event.runOrdinal === 2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      yield* runtime.startTurn(secondTurn(thread));
      const events = Array.from(yield* Fiber.join(collected));
      const secondTerminal = events.findLast((event) => event.type === "turn.terminal");
      assert.equal(secondTerminal?.failure?.message, OPENCODE_2_STILL_STOPPING);
      const secondTurnUpdate = events.findLast((event) => event.type === "provider_turn.updated");
      assert.deepInclude(secondTurnUpdate?.providerTurn, {
        status: "failed",
        promptDropped: true,
      });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("still checks the server when a failed prompt's execution starts late", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        // The request failed, but the server took the prompt: its execution
        // starts only after the turn already failed.
        reply("session.prompt", {
          status: 502,
          body: { _tag: "UnknownError", message: "bad gateway" },
        }),
        event("session.execution.started", { sessionID: SESSION }),
        // That run is still going, so the next turn stops it and fails.
        out("session.active"),
        reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      // The late start has been read.
      yield* Deferred.await(offered);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "failed");
      assert.equal(second?.failure?.message, OPENCODE_2_STILL_STOPPING);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("still checks the server when a failed prompt starts after a reconnect", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const gate = makeProviderReplayGate(["drop"]);
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          reply("session.prompt", {
            status: 502,
            body: { _tag: "UnknownError", message: "bad gateway" },
          }),
          // The stream drops before the prompt's execution starts, and the
          // reconnect finds the session active: the prompt's run is still to come.
          event("session.usage.updated", { sessionID: SESSION }, "drop"),
          { type: "runtime_exit", status: "success" } as const,
          out("event.subscribe"),
          out("session.active"),
          replyData("session.active", { [SESSION]: { type: "running" } }),
          out("permission.list", { sessionID: SESSION }),
          replyData("permission.list", []),
          out("session.form.list", { sessionID: SESSION }),
          replyData("session.form.list", []),
          // Its own start: that run is still going, so the next turn stops it and fails.
          event("session.execution.started", { sessionID: SESSION }),
          out("session.active"),
          reply("session.active", { data: { [SESSION]: { type: "running" } } }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
        ],
        { replayGate: gate },
      ).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      gate.release("drop");
      // The late start has been read.
      yield* Deferred.await(offered);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "failed");
      assert.equal(second?.failure?.message, OPENCODE_2_STILL_STOPPING);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("prompts again without a check after the server refused a prompt", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          status: 400,
          body: { _tag: "InvalidRequestError", message: "bad prompt" },
        }),
        // A clear refusal: nothing runs, so the next turn prompts directly.
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.deepEqual([first?.status, second?.status], ["failed", "completed"]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("stops a timed-out Stop's execution again and fails the turn while it runs", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...stopTimedOut,
        out("session.active"),
        reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        // Stopped again, and the turn fails without a prompt.
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* stopFirstTurn(runtime, thread);
      yield* runtime.startTurn(secondTurn(thread));
      const [, second] = yield* Fiber.join(ended);
      assert.equal(second?.status, "failed");
      assert.equal(second?.failure?.message, OPENCODE_2_STILL_STOPPING);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("ends a background reply's continuation after a lost stream took a Stop's end", () =>
    Effect.gen(function* () {
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const gate = makeProviderReplayGate(["drop", "reply"]);
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          // Restarting the turn stops only the parent, and the server never answers.
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", "<hang>"),
          // The restarted turn finds the parent still stopping and fails.
          out("session.active"),
          replyData("session.active", { [SESSION]: { type: "running" } }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          // The stream drops before the parent's end; the reconnect finds it idle.
          event("session.usage.updated", { sessionID: SESSION }, "drop"),
          { type: "runtime_exit", status: "success" } as const,
          out("event.subscribe"),
          out("session.active"),
          replyData("session.active", { [CHILD]: { type: "running" } }),
          out("permission.list", { sessionID: CHILD }),
          replyData("permission.list", []),
          out("session.form.list", { sessionID: CHILD }),
          replyData("session.form.list", []),
          // The subagent ends and OpenCode answers its report on its own.
          event("session.execution.succeeded", { sessionID: CHILD }),
          event("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: CHILD,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          event(
            "session.text.ended",
            {
              sessionID: SESSION,
              assistantMessageID: "msg_followup",
              ordinal: 0,
              text: "CHILD_OK",
            },
            "reply",
          ),
          event("session.execution.succeeded", { sessionID: SESSION }),
          // The subagent's session runs again: its turn marks that the reply's end was handled.
          event("session.execution.started", { sessionID: CHILD }),
        ],
        { replayGate: gate },
      ).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Deferred.succeed(offered, request).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      // The single reader of the runtime's events.
      const attached = yield* Deferred.make<void>();
      const collected = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "subagent.updated" && event.subagent.childThreadId !== null
            ? Deferred.succeed(attached, undefined)
            : Effect.void,
        ),
        Stream.takeUntil(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId?.startsWith(`${CHILD}:turn:`) === true,
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(attached);
      const interrupt = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(interrupt);
      yield* runtime.startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread });
      gate.release("drop");
      yield* runtime.startTurn({
        ...continuationTurn(thread, yield* Deferred.await(offered)),
        runOrdinal: 3,
        providerTurnOrdinal: 3,
      });
      gate.release("reply");
      // The reply's own end finishes its continuation: the lost Stop's end does not take it.
      const events = [...(yield* Fiber.join(collected))];
      assert.deepEqual(
        events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
        ["interrupted", "failed", "completed"],
      );
      // The continuation replayed the reply.
      assert.include(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        ),
        "CHILD_OK",
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("lets a prompt join a background reply after a lost stream took a Stop's end", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const gate = makeProviderReplayGate(["drop"]);
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          // Restarting the turn stops only the parent, and the server never answers.
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", "<hang>"),
          // The restarted turn finds the parent still stopping and fails.
          out("session.active"),
          replyData("session.active", { [SESSION]: { type: "running" } }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          // The stream drops before the parent's end; the reconnect finds it idle.
          event("session.usage.updated", { sessionID: SESSION }, "drop"),
          { type: "runtime_exit", status: "success" } as const,
          out("event.subscribe"),
          out("session.active"),
          replyData("session.active", { [CHILD]: { type: "running" } }),
          out("permission.list", { sessionID: CHILD }),
          replyData("permission.list", []),
          out("session.form.list", { sessionID: CHILD }),
          replyData("session.form.list", []),
          // The subagent ends and OpenCode answers its report on its own.
          event("session.execution.succeeded", { sessionID: CHILD }),
          event("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: CHILD,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          // A prompt sent while that reply runs joins it, with no check first.
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.inbox.delivered", {
            sessionID: SESSION,
            inboxID: promptIdOf("attempt:opencode2-adapter:3"),
          }),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_followup",
            ordinal: 0,
            text: "CHILD_OK",
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { replayGate: gate },
      ).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      // The single reader of the runtime's events.
      const attached = yield* Deferred.make<void>();
      const ended = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "subagent.updated" && event.subagent.childThreadId !== null
            ? Deferred.succeed(attached, undefined)
            : Effect.void,
        ),
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(attached);
      const interrupt = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(interrupt);
      yield* runtime.startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread });
      gate.release("drop");
      // The reply has started.
      yield* Deferred.await(offered);
      yield* runtime.startTurn({
        ...withLineage(thread),
        runId: RunId.make("run:opencode2-adapter:3"),
        runOrdinal: 3,
        providerTurnOrdinal: 3,
        attemptId: RunAttemptId.make("attempt:opencode2-adapter:3"),
      });
      // The reply's start cleared the Stop's mark, so its end finishes the joined turn.
      assert.deepEqual(
        [...(yield* Fiber.join(ended))].map((terminal) => terminal.status),
        ["interrupted", "failed", "completed"],
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  /**
   * A prompt fails without a clear rejection, OpenCode never took it, and a
   * background subagent's report then wakes the parent into a reply. With
   * `endedFirst` that reply ends before its continuation takes it.
   */
  const replyAfterUnclearFailure = (endedFirst: boolean) =>
    Effect.gen(function* () {
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const gate = makeProviderReplayGate(endedFirst ? ["wake"] : ["wake", "reply"]);
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("session.update", { sessionID: CHILD, permissions: t3Rules }),
          reply("session.update", null),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          reply("session.prompt", {
            status: 502,
            body: { _tag: "UnknownError", message: "bad gateway" },
          }),
          // The subagent ends and OpenCode answers its report on its own.
          event("session.execution.succeeded", { sessionID: CHILD }, "wake"),
          event("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: CHILD,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          event(
            "session.text.ended",
            {
              sessionID: SESSION,
              assistantMessageID: "msg_followup",
              ordinal: 0,
              text: "CHILD_OK",
            },
            endedFirst ? undefined : "reply",
          ),
          event("session.execution.succeeded", { sessionID: SESSION }),
          // The subagent's session runs again: a turn of its own, after the reply's end.
          event("session.execution.started", { sessionID: CHILD }),
        ],
        { replayGate: gate },
      ).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Deferred.succeed(offered, request).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      // The single reader of the runtime's events.
      const launched = yield* Deferred.make<void>();
      const childRan = yield* Deferred.make<void>();
      const ended: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const allEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId?.startsWith(`${CHILD}:turn:`) === true
            ) {
              yield* Deferred.succeed(childRan, undefined);
            }
            if (event.type !== "turn_item.updated" && event.type !== "turn.terminal") return;
            ended.push(event);
            if (event.type === "turn.terminal") yield* Deferred.succeed(launched, undefined);
            if (ended.filter((entry) => entry.type === "turn.terminal").length === 3) {
              yield* Deferred.succeed(allEnded, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(launched);
      yield* runtime
        .startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread })
        .pipe(Effect.ignore);
      gate.release("wake");
      // Everything up to the subagent's next run has been read: the reply ended.
      if (endedFirst) yield* Deferred.await(childRan);
      yield* runtime.startTurn({
        ...continuationTurn(thread, yield* Deferred.await(offered)),
        runOrdinal: 3,
        providerTurnOrdinal: 3,
      });
      if (!endedFirst) gate.release("reply");
      // The reply's own end finishes its continuation: the failed prompt's mark does not take it.
      yield* Deferred.await(allEnded);
      assert.deepEqual(
        ended.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
        ["completed", "failed", "completed"],
      );
      assert.include(
        ended.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        ),
        "CHILD_OK",
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));

  it.effect("ends a background reply's continuation after a prompt failed unclearly", () =>
    replyAfterUnclearFailure(false),
  );

  it.effect("ends a finished background reply's continuation after a prompt failed unclearly", () =>
    replyAfterUnclearFailure(true),
  );

  it.effect("does not report a Stop the server says did nothing", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: false }),
      ]);
      yield* runtime.startTurn(turnInput(thread));
      const failed = yield* runtime
        .interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ProviderAdapterProtocolError");
    }).pipe(Effect.scoped),
  );

  it.effect("reports a turn as completed when its Stop request failed", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", {
          status: 500,
          body: { _tag: "UnknownError", message: "interrupt failed" },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const failed = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ProviderAdapterInterruptError");
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to resume a thread without an OpenCode session as a protocol error", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntime(opening);
      const failed = yield* runtime
        .resumeThread({
          providerThread: { ...providerThread(yield* DateTime.now), nativeThreadRef: null },
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ProviderAdapterProtocolError");
    }).pipe(Effect.scoped),
  );

  it.effect("gives a resumed session T3's rules when it was made with others", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntimeWithInstructions([
        ...opening,
        out("session.get", { sessionID: SESSION }),
        // Made by an earlier build that denied subagents; resuming drops the deny.
        replyData(
          "session.get",
          sessionInfo({
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "subagent", resource: "*", effect: "deny" },
            ],
          }),
        ),
        ...noOpenRequests,
        out("session.update", { sessionID: SESSION, permissions: t3Rules }),
        reply("session.update", null),
      ]);
      yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([false, true])(
    "moves the session when the thread's worktree changed (active goal: %s)",
    (active) =>
      Effect.gen(function* () {
        const objective = "Make it fast";
        const runtime = yield* openCode2ReplayRuntimeWithInstructions([
          ...opening,
          ...directoryModels("/work/opencode2-feature"),
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          ...noOpenRequests,
          out("session.move", { sessionID: SESSION, directory: "/work/opencode2-feature" }),
          reply("session.move", null),
          ...(active
            ? [
                out("rpc.call", {
                  path: "/api/rpc/opencode.goal/get",
                  input: { sessionID: SESSION },
                }),
                reply("rpc.call", { output: { objective, status: "paused" } }),
              ]
            : []),
        ]);
        yield* runtime.resumeThread({
          providerThread: {
            ...providerThread(yield* DateTime.now),
            ...(active ? { goal: { objective, status: "active" as const } } : {}),
          },
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: { ...policy(), cwd: "/work/opencode2-feature" },
        });
        if (active) {
          const update = yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.goal?.status === "paused",
            ),
            Stream.runHead,
          );
          assert.isTrue(Option.isSome(update));
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "moves the session when a thread it resumes through ensureThread changed worktree",
    () =>
      Effect.gen(function* () {
        const runtime = yield* openCode2ReplayRuntimeWithInstructions([
          ...opening,
          ...directoryModels("/work/opencode2-feature"),
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          ...noOpenRequests,
          out("session.move", { sessionID: SESSION, directory: "/work/opencode2-feature" }),
          reply("session.move", null),
        ]);
        yield* runtime.ensureThread({
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: { ...policy(), cwd: "/work/opencode2-feature" },
          existingProviderThread: providerThread(yield* DateTime.now),
        });
      }).pipe(Effect.scoped),
  );

  it.effect("breaks the thread and forgets it when the session was deleted outside T3", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          status: 404,
          body: {
            _tag: "SessionNotFoundError",
            sessionID: SESSION,
            message: `Session not found: ${SESSION}`,
          },
        }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.threadDisposition, "broken");
      // The next turn must resume (and fail into a handoff), not reuse the dead session.
      const again = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.flip);
      assert.equal(again._tag, "ProviderAdapterProtocolError");
      assert.include(again.message, "not registered");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a model slug that is not provider/model before creating a session", () =>
    Effect.gen(function* () {
      // Nothing but the session's opening is expected: no create, no prompt.
      const runtime = yield* openCode2ReplayRuntime([...opening]);
      const created = yield* runtime
        .ensureThread({
          threadId,
          modelSelection: { instanceId, model: "big-pickle" },
          runtimePolicy: policy(),
        })
        .pipe(Effect.flip);
      assert.equal(created._tag, "ProviderAdapterProtocolError");
      assert.include(created.message, "OpenCode model 'big-pickle' has no provider in its name");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a turn whose model slug is not provider/model before prompting", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, { instanceId, model: "big-pickle" }));
      const refused = yield* Fiber.join(terminal);
      assert.equal(refused?.failure?.class, "validation_error");
      assert.include(refused?.failure?.message, "has no provider in its name");
    }).pipe(Effect.scoped),
  );

  it.effect("stops the requests a session still waits on when a restarted T3 loads it", () =>
    Effect.gen(function* () {
      // T3 restarted while the server kept waiting on an ask T3 no longer shows.
      const runtime = yield* openCode2ReplayRuntimeWithInstructions(
        [
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          out("permission.list", { sessionID: SESSION }),
          replyData("permission.list", [shellAsk.data]),
          out("session.form.list", { sessionID: SESSION }),
          replyData("session.form.list", [colorForm]),
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "reject",
          }),
          reply("permission.reply", null),
          out("session.form.cancel", { sessionID: SESSION, formID: colorForm.id }),
          reply("session.form.cancel", null),
          // The next turn checks that the stopped run is gone. Its end arrives
          // late and is its own; the turn ends on its own execution's end.
          out("session.active"),
          reply("session.active", { data: {} }),
          event("session.execution.interrupted", { sessionID: SESSION, reason: "user" }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { external: true },
      );
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      name: "approval",
      request: shellAskEvent,
      method: "permission.reply",
      body: { sessionID: SESSION, requestID: shellAsk.data.id, decision: "once" },
      response: { decision: "accept" },
      outcome: "Success",
    },
    {
      name: "form",
      request: event("form.created", { form: colorForm }),
      method: "session.form.reply",
      body: { sessionID: SESSION, formID: colorForm.id, answer: { q0: "Red" } },
      response: { answers: { q0: "Red" } },
      outcome: "Failure",
    },
  ] as const)("ends the turn when the $name response cannot be delivered", (sample) =>
    Effect.gen(function* () {
      const failedReply = reply(sample.method, {
        status: 500,
        body: { _tag: "UnknownError", message: "reply failed" },
      });
      const replyOut = out(sample.method, sample.body);
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          sample.request,
          replyOut,
          failedReply,
          replyOut,
          failedReply,
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const request = yield* Fiber.join(requested);
      const response = yield* runtime
        .respondToRuntimeRequest({ requestId: request!.id, ...sample.response })
        .pipe(Effect.result);
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(
        ended?.status === "failed" ? ended.failure.message : undefined,
        "OpenCode asked something SSHCode couldn't answer, so its turn was stopped. Try again to go on.",
      );
      assert.equal(response._tag, sample.outcome);
    }).pipe(Effect.scoped),
  );

  it.effect("counts an answer to a request OpenCode already dropped as delivered", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          shellAskEvent,
          // The execution ended first, so OpenCode no longer knows the request.
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", {
            status: 404,
            body: {
              _tag: "PermissionNotFoundError",
              requestID: shellAsk.data.id,
              message: "Permission request not found",
            },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const request = yield* Fiber.join(requested);
      yield* runtime.respondToRuntimeRequest({ requestId: request!.id, decision: "accept" });
      // Not "asked something SSHCode couldn't answer": nothing waits on it.
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("declines a form T3 cannot show with the reason, instead of leaving it open", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("form.created", {
          form: {
            id: "frm_0eb79ab35001fkvFECSh3wYNVD",
            sessionID: SESSION,
            title: "MCP authorization",
            metadata: { kind: "mcp" },
            fields: [
              {
                key: "authorization",
                type: "external",
                url: "https://example.com/authorize",
                title: "Authorize",
              },
            ],
          },
        }),
        out("session.form.cancel", {
          sessionID: SESSION,
          formID: "frm_0eb79ab35001fkvFECSh3wYNVD",
        }),
        reply("session.form.cancel", null),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.include(
        ended?.status === "failed" ? ended.failure.message : "",
        "asked for a link to open",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("asks a subagent's permission request on the parent thread's turn", () =>
    Effect.gen(function* () {
      const child = "ses_f0e5aa64cffelFnoQRL0DAA9BH";
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          // As 2.0.18 announced the child the live probe's parent started.
          event("session.created", {
            sessionID: child,
            slug: "stellar-garden",
            version: "2.0.18",
            projectID: "global",
            parentID: SESSION,
            location: { directory: WORK },
            subpath: "",
            title: "Echo test command",
            agent: "general",
            permissions: supervisedRules,
            model: { id: "big-pickle", providerID: "opencode", variant: "default" },
          }),
          ...childInstructions(child),
          event("permission.asked", { ...shellAsk.data, sessionID: child }),
          out("permission.reply", {
            sessionID: child,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          event("permission.replied", {
            sessionID: child,
            requestID: shellAsk.data.id,
            reply: "once",
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const request = yield* Fiber.join(requested);
      assert.equal(request?.nativeRequestRef?.nativeId, shellAsk.data.id);
      yield* runtime.respondToRuntimeRequest({ requestId: request!.id, decision: "accept" });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  /**
   * A supervised foreground subagent that asks to run `echo FIRST`: the
   * child is announced and named by the parent's call, then asks.
   */
  const subagentAsks = (child: string): ReadonlyArray<ProviderReplayEntry> => {
    const call = "call-subagent";
    const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: call };
    return [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      event("session.execution.started", { sessionID: SESSION }),
      event("session.tool.input.started", { ...tool, name: "subagent" }),
      event("session.tool.called", {
        ...tool,
        name: "subagent",
        input: { description: "Echo", prompt: "echo" },
        executed: false,
      }),
      event("session.created", { ...childCreated(child), title: "Echo" }),
      ...childInstructions(child),
      event("session.tool.progress", {
        ...tool,
        metadata: { sessionID: child, status: "running" },
      }),
      event("session.execution.started", { sessionID: child }),
      event("permission.asked", { ...shellAsk.data, sessionID: child }),
    ];
  };

  it.effect("keeps a subagent's 'allow this session' in the subagent's own rules", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          ...subagentAsks(CHILD),
          // The subagent's session asked, so the grant is its rule, not the parent's.
          // Supervised rules for the subagent's own agent (`general`, which lists
          // no path rules here) with the grant.
          out("session.update", {
            sessionID: CHILD,
            permissions: [
              ...supervisedRules.slice(0, 3),
              { action: "shell", resource: "echo *", effect: "allow" },
              // A subagent's session may use its thread's T3 MCP server.
              ...mcpRules,
            ],
          }),
          reply("session.update", null),
          out("permission.reply", {
            sessionID: CHILD,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          event("session.execution.succeeded", { sessionID: CHILD }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...withLineage(thread),
        runtimePolicy: policy("approval-required"),
      });
      const request = yield* Fiber.join(requested);
      yield* runtime.respondToRuntimeRequest({
        requestId: request!.id,
        decision: "acceptForSession",
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("answers an approval though OpenCode never confirms the rule for the session", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          shellAskEvent,
          out("session.update", "<any>"),
          reply("session.update", "<hang>"),
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        runtimePolicy: policy("approval-required"),
      });
      const request = yield* Fiber.join(requested);
      const answer = yield* runtime
        .respondToRuntimeRequest({ requestId: request!.id, decision: "acceptForSession" })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(answer);
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("stops the subagent whose request's answer cannot be delivered", () =>
    Effect.gen(function* () {
      const replyOut = out("permission.reply", {
        sessionID: CHILD,
        requestID: shellAsk.data.id,
        decision: "once",
      });
      const failedReply = reply("permission.reply", {
        status: 500,
        body: { _tag: "UnknownError", message: "reply failed" },
      });
      const { runtime, thread } = yield* resumed(
        [
          ...subagentAsks(CHILD),
          replyOut,
          failedReply,
          replyOut,
          failedReply,
          // The subagent's session is the one waiting on the answer.
          out("session.interrupt", { sessionID: CHILD }),
          reply("session.interrupt", { interrupted: true }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...withLineage(thread),
        runtimePolicy: policy("approval-required"),
      });
      const request = yield* Fiber.join(requested);
      yield* runtime.respondToRuntimeRequest({ requestId: request!.id, decision: "accept" });
    }).pipe(Effect.scoped),
  );

  it.effect("stops the subagent whose form T3 cannot show or decline", () =>
    Effect.gen(function* () {
      const linkForm = {
        id: "frm_0eb79ab35001fkvFECSh3wYNVD",
        sessionID: CHILD,
        title: "MCP authorization",
        metadata: { kind: "mcp" },
        fields: [{ key: "authorization", type: "external", url: "https://example.com/authorize" }],
      };
      const cancelOut = out("session.form.cancel", { sessionID: CHILD, formID: linkForm.id });
      const failedCancel = reply("session.form.cancel", {
        status: 500,
        body: { _tag: "UnknownError", message: "cancel failed" },
      });
      const { runtime, thread } = yield* resumed([
        ...subagentAsks(CHILD).slice(0, -1),
        event("form.created", { form: linkForm }),
        cancelOut,
        failedCancel,
        cancelOut,
        failedCancel,
        // The subagent's session is the one blocked on the form; the parent
        // goes on once its subagent is stopped.
        out("session.interrupt", { sessionID: CHILD }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(withLineage(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("ends only the subagent's turn when it declines the subagent's form", () =>
    Effect.gen(function* () {
      const linkForm = {
        id: "frm_0eb79ab35001fkvFECSh3wYNVD",
        sessionID: CHILD,
        title: "MCP authorization",
        metadata: { kind: "mcp" },
        fields: [{ key: "authorization", type: "external", url: "https://example.com/authorize" }],
      };
      const { runtime, thread } = yield* resumed([
        ...subagentAsks(CHILD).slice(0, -1),
        event("form.created", { form: linkForm }),
        out("session.form.cancel", { sessionID: CHILD, formID: linkForm.id }),
        reply("session.form.cancel", null),
        // The cancel stops the subagent; its parent reads the failed call and goes on.
        event("session.execution.interrupted", { sessionID: CHILD }),
        event("session.tool.failed", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant",
          id: "call-subagent",
          error: { type: "unknown", message: `Subagent cancelled (sessionID: ${CHILD})` },
          executed: true,
        }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant_after",
          ordinal: 0,
          text: "The subagent could not finish.",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(withLineage(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the reason a subagent's own turn failed on its call", () =>
    Effect.gen(function* () {
      const reason = "This request requires more credits, or fewer max_tokens.";
      const { runtime, thread } = yield* resumed([
        ...subagentAsks(CHILD).slice(0, -1),
        // The subagent's model request is refused; the parent then reads the failed call.
        event("session.execution.failed", {
          sessionID: CHILD,
          error: { type: "provider", message: reason },
        }),
        event("session.tool.failed", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant",
          id: "call-subagent",
          error: { type: "unknown", message: reason },
          executed: true,
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      // One reader, up to the parent turn's end.
      const seen = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      const failed = Array.from(yield* Fiber.join(seen)).flatMap((event) =>
        event.type === "subagent.updated" && event.subagent.status === "failed"
          ? [event.subagent]
          : [],
      );
      assert.equal(failed.at(-1)?.result, reason);
    }).pipe(Effect.scoped),
  );

  it.effect("gives a resumed subagent the rules of the thread's current mode", () =>
    Effect.gen(function* () {
      const call = "call-resume";
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant_2", id: call };
      const { runtime, thread } = yield* resumed([
        // A first turn on Full access runs the subagent once.
        ...subagentAsks(CHILD).slice(0, -1),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.tool.success", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant",
          id: "call-subagent",
          content: [{ type: "text", text: "done" }],
          metadata: { sessionID: CHILD, status: "completed" },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // The thread is now Supervised: the parent gets the narrower rules...
        out("agent.list", "<any>"),
        reply("agent.list", agentList),
        out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
        reply("session.update", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        // ...and its model resumes the same subagent, whose session OpenCode
        // made with the Full access rules it inherited back then.
        event("session.tool.input.started", { ...tool, name: "subagent" }),
        event("session.tool.called", {
          ...tool,
          name: "subagent",
          input: { description: "Echo", prompt: "again", sessionID: CHILD },
          executed: false,
        }),
        event("session.tool.progress", {
          ...tool,
          metadata: { sessionID: CHILD, status: "running" },
        }),
        // The subagent gets them too before its execution runs anything.
        out("session.update", {
          sessionID: CHILD,
          permissions: [...supervisedRules.slice(0, 3), ...mcpRules],
        }),
        reply("session.update", null),
        event("session.execution.started", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const firstEnded = yield* Deferred.make<void>();
      const childTurns = new Set<string>();
      const ended = yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            const nativeId =
              event.type === "provider_turn.updated"
                ? event.providerTurn.nativeTurnRef?.nativeId
                : undefined;
            if (nativeId?.startsWith(`${CHILD}:turn:`) === true) childTurns.add(nativeId);
          }),
        ),
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.tap(() => Deferred.succeed(firstEnded, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(firstEnded);
      yield* runtime.startTurn({
        ...withLineage(thread),
        runId: RunId.make("run:opencode2-adapter:2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
        runtimePolicy: policy("approval-required"),
      });
      assert.deepEqual(
        [...(yield* Fiber.join(ended))].map((terminal) => terminal.status),
        ["completed", "completed"],
      );
      // The resumed subagent's execution is its next turn, not its first again.
      assert.deepEqual([...childTurns], [`${CHILD}:turn:1`, `${CHILD}:turn:2`]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the turns and titles of subagents asked again after a restart", () =>
    Effect.gen(function* () {
      const deep = "ses_deep_subagent";
      // The parent asks a subagent of before the restart, which asks one of its own.
      const askedAgain = (sessionID: string, id: string, child: string) => {
        const tool = { sessionID, assistantMessageID: "msg_assistant", id };
        return [
          event("session.tool.input.started", { ...tool, name: "subagent" }),
          event("session.tool.called", {
            ...tool,
            name: "subagent",
            input: { description: "Again", prompt: "again", sessionID: child },
            executed: false,
          }),
          event("session.tool.progress", {
            ...tool,
            metadata: { sessionID: child, status: "running" },
          }),
          // On resume the instructions and rules go out together.
          childInstructions(child)[0]!,
          out("session.update", { sessionID: child, permissions: "<any>" }),
          reply("session.instructions.entry.put", null),
          reply("session.update", null),
          event("session.execution.started", { sessionID: child }),
        ];
      };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        ...askedAgain(SESSION, "call-again", CHILD),
        ...askedAgain(CHILD, "call-deep", deep),
        event("session.execution.succeeded", { sessionID: deep }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const stored = new Map<string, number>();
      yield* runtime.startTurn({
        ...withLineage(thread),
        readLatestProviderTurnOrdinal: (query) =>
          Effect.sync(() => {
            stored.set(query.providerThreadId, (stored.size + 1) * 10);
            return stored.size * 10;
          }),
      });
      const received = [...(yield* Fiber.join(events))];
      const children = received.flatMap((event) =>
        event.type === "app_thread.created" ? [event] : [],
      );
      // Their stored chats keep their titles and models.
      assert.deepEqual(
        children.map(({ createOnly }) => createOnly),
        [true, true],
      );
      assert.deepEqual(
        children.map(({ appThread }) => [
          ...new Set(
            received.flatMap((event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.providerThreadId === appThread.activeProviderThreadId
                ? [event.providerTurn.nativeTurnRef?.nativeId]
                : [],
            ),
          ),
        ]),
        [[`${CHILD}:turn:11`], [`${deep}:turn:21`]],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps 'allow this session' in the session's rules, not OpenCode's saved grants", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          shellAskEvent,
          // The grant goes into this session's rules; the reply is only `once`.
          out("session.update", {
            sessionID: SESSION,
            permissions: [
              ...supervisedRules.slice(0, 3),
              { action: "shell", resource: "echo *", effect: "allow" },
              ...supervisedRules.slice(3),
            ],
          }),
          reply("session.update", null),
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const request = yield* Fiber.join(requested);
      yield* runtime.respondToRuntimeRequest({
        requestId: request!.id,
        decision: "acceptForSession",
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("reads the agents again while a fresh server still lists none", () =>
    Effect.gen(function* () {
      // 2.0.18 answers `/api/agent` with `[]` for a moment after it starts;
      // rules written from that would drop the agents' own paths.
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("agent.list", "<any>"),
        reply("agent.list", { location: { directory: WORK }, data: [] }),
        out("agent.list", "<any>"),
        reply("agent.list", agentList),
        out("session.create", {
          location: { directory: WORK },
          model: { providerID: "opencode", id: "big-pickle" },
          permissions: supervisedRules,
        }),
        replyData("session.create", sessionInfo({ permissions: supervisedRules })),
      ]);
      const created = yield* runtime
        .ensureThread({
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy("approval-required"),
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("250 millis");
      assert.equal((yield* Fiber.join(created)).nativeThreadRef?.nativeId, SESSION);
    }).pipe(Effect.scoped),
  );

  it.effect("a stream reconnect during turn setup still sends the prompt exactly once", () =>
    Effect.gen(function* () {
      const resubscribing = yield* Deferred.make<void>();
      let starting = false;
      let prompts = 0;
      const { runtime, thread } = yield* resumed(
        [
          out("session.update", { sessionID: SESSION, title: "New title" }),
          reply("session.update", null),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        {
          beforeResponse: (path) => {
            // The title update returns while OpenCode is still opening the new stream.
            if (!starting) return Effect.void;
            if (path === "/api/event")
              return Deferred.succeed(resubscribing, undefined).pipe(
                Effect.andThen(Effect.sleep("1 second")),
              );
            if (path === `/api/session/${SESSION}`) return Deferred.await(resubscribing);
            return Effect.void;
          },
          onPrompt: () => {
            prompts += 1;
          },
        },
      );
      starting = true;
      const ended = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const started = yield* runtime
        .startTurn({
          ...turnInput(thread),
          appThread: { title: "New title" } as OrchestrationV2AppThread,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(resubscribing);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(started);
      assert.equal((yield* Fiber.join(ended))?.status, "completed");
      assert.equal(prompts, 1);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "a stream reconnect during turn setup after an unsettled failure still ignores a stale end",
    () =>
      Effect.gen(function* () {
        const resubscribing = yield* Deferred.make<void>();
        let startingSecond = false;
        const { runtime, thread } = yield* resumed(
          [
            // First turn fails on prompt so the session is unsettled.
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            reply("session.prompt", {
              status: 502,
              body: { _tag: "UnknownError", message: "bad gateway" },
            }),
            // Attempt 1 of second turn checks active, updates title while stream drops.
            out("session.active"),
            reply("session.active", { data: {} }),
            out("session.update", { sessionID: SESSION, title: "After unsettled" }),
            reply("session.update", null),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            // Attempt 2 after reconnect: reconcile and prepare both see state.unsettled still set.
            out("session.active"),
            reply("session.active", { data: {} }),
            out("session.active"),
            reply("session.active", { data: {} }),
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            // Stale end from the unsettled first run arrives before the new execution starts.
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.text.started", {
              sessionID: SESSION,
              assistantMessageID: "msg_after_reconnect",
              ordinal: 0,
            }),
            event("session.text.ended", {
              sessionID: SESSION,
              assistantMessageID: "msg_after_reconnect",
              ordinal: 0,
              text: "Real answer after stale end.",
            }),
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          {
            beforeResponse: (path) => {
              if (!startingSecond) return Effect.void;
              if (path === "/api/event")
                return Deferred.succeed(resubscribing, undefined).pipe(
                  Effect.andThen(Effect.sleep("1 second")),
                );
              if (path === `/api/session/${SESSION}`) return Deferred.await(resubscribing);
              return Effect.void;
            },
          },
        );
        const allEvents = yield* runtime.events.pipe(
          Stream.takeUntil((ev) => ev.type === "turn.terminal" && ev.runOrdinal === 2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
        startingSecond = true;
        const started = yield* runtime
          .startTurn({
            ...secondTurn(thread),
            appThread: { title: "After unsettled" } as OrchestrationV2AppThread,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(resubscribing);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(started);
        const collected = Array.from(yield* Fiber.join(allEvents));
        const terminal = collected.findLast((ev) => ev.type === "turn.terminal");
        assert.equal(terminal?.status, "completed");
        assert.isTrue(
          collected.some(
            (ev) =>
              ev.type === "turn_item.updated" &&
              ev.turnItem.type === "assistant_message" &&
              ev.turnItem.text === "Real answer after stale end.",
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("refuses a turn once reconnecting to a lost event stream has given up", () =>
    Effect.gen(function* () {
      // The server goes away with no turn running, and never comes back.
      const { runtime, thread } = yield* resumed([{ type: "runtime_exit", status: "success" }]);
      // Reconnecting retries a few times, seconds apart, then ends the runtime's events.
      const drained = yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(drained);
      const refused = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.flip);
      assert.equal(refused._tag, "ProviderAdapterEventStreamError");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("logs why reconnecting to a lost event stream gave up", () => {
    const logs: Array<{
      readonly message: unknown;
      readonly cause: Cause.Cause<unknown>;
      readonly annotations: Readonly<Record<string, unknown>>;
    }> = [];
    const logger = Logger.make(({ fiber, message, cause }) => {
      logs.push({ message, cause, annotations: fiber.getRef(References.CurrentLogAnnotations) });
    });
    return Effect.gen(function* () {
      const { runtime } = yield* resumed([{ type: "runtime_exit", status: "success" }]);
      const drained = yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(drained);
      const gaveUp = logs.find((entry) =>
        JSON.stringify(entry.message).includes("Could not reconnect to the OpenCode event stream"),
      );
      assert.isDefined(gaveUp);
      // The failure travels with the log entry as its cause, annotated by its tag only.
      assert.isTrue(gaveUp !== undefined && gaveUp.cause.reasons.length > 0);
      assert.isString(gaveUp?.annotations.errorTag);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(TestClock.layer(), Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("fails the session once reconnecting to a lost event stream has given up", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        { type: "runtime_exit", status: "success" },
      ]);
      // The runtime's event stream has one consumer.
      const events = yield* runtime.events.pipe(Stream.runCollect, Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      yield* TestClock.adjust("1 minute");
      const collected = yield* Fiber.join(events);
      const terminal = collected.find((event) => event.type === "turn.terminal");
      assert.deepInclude(terminal, { status: "failed", threadDisposition: "broken" });
      const last = collected.findLast((event) => event.type === "provider_session.updated");
      assert.equal(
        last?.type === "provider_session.updated" ? last.providerSession.status : undefined,
        "error",
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
  // A stream that drops and comes back: what the gap lost is read from the
  // session's history, and the turn ends from the server's own state. Real
  // servers only do this on a network blip, so these are driven here.
  const reconnected = (
    active: Record<string, unknown>,
    ended?: "succeeded" | "failed",
    assistant: Record<string, unknown> = {},
  ) => [
    { type: "runtime_exit", status: "success" } as const,
    out("event.subscribe"),
    out("session.active"),
    replyData("session.active", active),
    out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
    reply("message.list", {
      data: [
        // OpenCode appends an `idle` item after each execution it ends.
        ...(ended === undefined
          ? []
          : [
              {
                id: "msg_idle_gap",
                time: { created: 3 },
                type: "idle",
                outcome: ended,
                error: assistant.error,
              },
            ]),
        {
          id: "msg_assistant_gap",
          time: { created: 2 },
          type: "assistant",
          agent: "build",
          model: { id: "big-pickle", providerID: "opencode", variant: "default" },
          content: [
            { type: "text", text: "Sent while the stream was down." },
            {
              type: "tool",
              id: "call_gap",
              name: "shell",
              executed: true,
              state: {
                status: "completed",
                input: { command: "echo GAP" },
                content: [{ type: "text", text: "GAP" }],
                metadata: {},
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
          ],
          finish: "stop",
          ...assistant,
        },
        {
          id: "msg_0eb735d41001NJee1EvVePJAK5",
          time: { created: 1 },
          text: "hi",
          type: "user",
        },
      ],
      cursor: {},
    }),
  ];
  /** What a reconnect reads back of the requests a still-running session waits on. */
  const openRequests = (
    permissions: ReadonlyArray<unknown>,
    forms: ReadonlyArray<unknown> = [],
  ): ReadonlyArray<ProviderReplayEntry> => [
    out("permission.list", { sessionID: SESSION }),
    replyData("permission.list", permissions),
    out("session.form.list", { sessionID: SESSION }),
    replyData("session.form.list", forms),
  ];

  const turnItems = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    collected.flatMap((event) =>
      event.type === "turn_item.updated" ? [`${event.turnItem.type}:${event.turnItem.status}`] : [],
    );

  it.effect("does not end a turn from an earlier turn's history when its prompt is not there", () =>
    Effect.gen(function* () {
      // The stream drops before the turn's prompt reached the history: what the
      // history holds is the previous turn's, and its `idle` is not this turn's end.
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        { type: "runtime_exit", status: "success" } as const,
        out("event.subscribe"),
        out("session.active"),
        replyData("session.active", {}),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [
            { id: "msg_idle_earlier", time: { created: 3 }, type: "idle", outcome: "succeeded" },
            {
              id: "msg_assistant_earlier",
              time: { created: 2 },
              type: "assistant",
              agent: "build",
              model: { id: "big-pickle", providerID: "opencode", variant: "default" },
              content: [{ type: "text", text: "An earlier turn's answer." }],
              finish: "stop",
            },
            { id: "msg_user_earlier", time: { created: 1 }, text: "earlier", type: "user" },
          ],
          cursor: {},
        }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      assert.notInclude(
        collected.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        ),
        "An earlier turn's answer.",
      );
      // Nobody stopped it: the server lost it.
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "failed" });
    }).pipe(Effect.scoped),
  );

  const partialCatalog = {
    location: { directory: WORK },
    data: [{ ...modelCatalog.data[0]!, id: "other-model", modelID: "other-model" }],
  };
  const coldStartStepEnded = event("session.step.ended", {
    sessionID: SESSION,
    assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
    finish: "stop",
    cost: 0,
    tokens: { input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 0 } },
  });
  const runColdStartTurn = (entries: ReadonlyArray<ProviderReplayEntry>) =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntime(entries);
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const turn = yield* runtime.events.pipe(
        Stream.filter(
          (e) => e.type === "provider_turn.updated" && e.providerTurn.completedAt !== null,
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const settled = Option.getOrUndefined(yield* Fiber.join(turn));
      assert.equal(
        settled?.type === "provider_turn.updated"
          ? settled.providerTurn.tokenUsage?.maxTokens
          : null,
        160_000,
      );
      assert.equal(runtime.getModelContextWindow?.(bigPickle, WORK), 160_000);
    }).pipe(Effect.scoped);

  it.effect(
    "refreshes context windows on model.updated after an unsettled cold-start catalog",
    () => {
      return runColdStartTurn([
        out("event.subscribe"),
        out("model.list", "<any>"),
        reply("model.list", partialCatalog),
        out("session.get", { sessionID: SESSION }),
        replyData("session.get", sessionInfo()),
        ...noOpenRequests,
        ...withInstructions([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          modelUpdated(WORK),
          out("model.list", { "location[directory]": WORK }),
          reply("model.list", modelCatalog),
          // Unrelated directory updates must not trigger an additional model.list call.
          modelUpdated("/work/unrelated"),
          coldStartStepEnded,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]),
      ]);
    },
  );

  it.effect("refreshes an unknown context window before settling a turn after a cold start", () =>
    runColdStartTurn([
      out("event.subscribe"),
      out("model.list", "<any>"),
      reply("model.list", { location: { directory: WORK }, data: [] }),
      // Empty initial snapshots do not poison readModelsOnce on resumeThread.
      out("model.list", { "location[directory]": WORK }),
      reply("model.list", partialCatalog),
      out("session.get", { sessionID: SESSION }),
      replyData("session.get", sessionInfo()),
      ...noOpenRequests,
      ...withInstructions([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        coldStartStepEnded,
        out("model.list", { "location[directory]": WORK }),
        reply("model.list", modelCatalog),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]),
    ]),
  );

  it.effect.each([
    { command: "exit 7", text: "Exit code: 7", metadata: { exit: 7 }, exitCode: 7 },
    {
      command: "sleep 30",
      text: "Command timed out",
      metadata: { timeout: true, status: "timeout", signal: "SIGTERM" },
      exitCode: undefined,
    },
  ])(
    "shows a failed shell command ($command) inside a successful OpenCode turn",
    ({ command, text, metadata, exitCode }) =>
      Effect.gen(function* () {
        const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-shell" };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.tool.input.started", { ...tool, name: "shell" }),
          event("session.tool.called", {
            ...tool,
            name: "shell",
            input: { command },
            executed: false,
          }),
          event(
            "session.tool.success",
            {
              ...tool,
              content: [{ type: "text", text }],
              metadata: { ...metadata, truncated: false },
              executed: true,
            },
            undefined,
            2,
          ),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const collected = yield* Fiber.join(events);
        assert.isTrue(
          collected.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.status === "failed" &&
              event.turnItem.exitCode === exitCode,
          ),
        );
        assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
      }).pipe(Effect.scoped),
  );

  it.effect("shows a shell command that Stop killed as stopped, not as failed", () =>
    Effect.gen(function* () {
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-shell" };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...tool, name: "shell" }),
        event("session.tool.called", {
          ...tool,
          name: "shell",
          input: { command: "sleep 40" },
          executed: false,
        }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.tool.success", {
          ...tool,
          content: [{ type: "text", text: "[no output]" }],
          metadata: { exit: 143, truncated: false },
          executed: true,
        }),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const running = yield* Deferred.make<void>();
      const events = yield* runtime.events.pipe(
        Stream.tap((e) =>
          e.type === "turn_item.updated" && e.turnItem.type === "command_execution"
            ? Deferred.succeed(running, undefined)
            : Effect.void,
        ),
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(running);
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
      });
      const statuses = (yield* Fiber.join(events)).flatMap((e) =>
        e.type === "turn_item.updated" && e.turnItem.type === "command_execution"
          ? [e.turnItem.status]
          : [],
      );
      assert.equal(statuses.at(-1), "interrupted");
      assert.notInclude(statuses, "failed");
    }).pipe(Effect.scoped),
  );

  it.effect("ends a turn that finished while the stream was down with the server's outcome", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        ...reconnected({}, "succeeded"),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      // The reply and the tool call it ran are shown before the turn ends.
      assert.includeMembers(turnItems(collected), [
        "assistant_message:completed",
        "command_execution:completed",
      ]);
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect.each([true, false])(
    "recovers a failed execution from history with error details available (%s)",
    (withError) =>
      Effect.gen(function* () {
        const error = {
          type: "provider.quota",
          status: 429,
          message: "Subscription quota exceeded.",
          response: {
            body: JSON.stringify({ status: "rejected", resetsAt: Date.parse(resetsAt) / 1000 }),
          },
        };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          ...reconnected({}, "failed", {
            content: [],
            finish: "error",
            ...(withError ? { error } : {}),
          }),
        ]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        const ended = yield* Fiber.join(terminal);
        assert.equal(ended?.status, "failed");
        assert.deepInclude(
          ended?.failure,
          withError
            ? { class: "usage_limit", code: error.type, message: error.message, resetAt: resetsAt }
            : { class: "provider_error" },
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each(["ended", "running"] as const)(
    "counts the tokens of steps it missed while the stream was down once (%s)",
    (state) =>
      Effect.gen(function* () {
        const step = (assistantMessageID: string, input: number) =>
          event("session.step.ended", {
            sessionID: SESSION,
            assistantMessageID,
            finish: "stop",
            cost: 0,
            tokens: { input, output: 10, reasoning: 1, cache: { read: 5, write: 2 } },
          });
        const gap = {
          tokens: { input: 200, output: 10, reasoning: 1, cache: { read: 5, write: 2 } },
        };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          step("msg_assistant_before", 100),
          ...(state === "ended"
            ? reconnected({}, "succeeded", gap)
            : [
                ...reconnected({ [SESSION]: { type: "running" } }, undefined, gap),
                ...openRequests([]),
                // The new stream was already open when the history was read, so it carries it too.
                step("msg_assistant_gap", 200),
                event("session.step.ended", {
                  sessionID: SESSION,
                  assistantMessageID: "msg_without_model_request",
                  finish: "stop",
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                }),
                event("session.execution.succeeded", { sessionID: SESSION }),
              ]),
        ]);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const turn = (yield* Fiber.join(events)).findLast(
          (event) => event.type === "provider_turn.updated",
        )?.providerTurn;
        assert.deepInclude(turn?.turnTokenUsage, {
          usageStatus: "complete",
          inputTokens: 314,
          cachedInputTokens: 10,
          cacheCreationTokens: 4,
          outputTokens: 22,
          reasoningTokens: 2,
        });
        // The context holds what the last step read and wrote.
        assert.equal(turn?.tokenUsage?.usedTokens, 217);
      }).pipe(Effect.scoped),
  );

  // Recorded from OpenCode 2.6.7.
  it.effect.each([
    [
      "",
      "Usage: /goal <objective> | pause | resume | clear",
      "No goal is set. Send /goal followed by what “done” means.",
    ],
    [
      "",
      "Goal paused: Make it fast\nStopped by the user\nUsage: /goal <objective> | pause | resume | clear",
      "Goal paused: Make it fast\nStopped by the user",
    ],
    ["clear", "No goal is set.", "No goal is set."],
  ] as const)("/goal %s answered with '%s' is an answer, not a failure", ([text, message, shown]) =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "goal" }] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", { data: [], cursor: {} }),
        out("session.command", { sessionID: SESSION, name: "goal", text }),
        reply("session.command", {
          status: 500,
          body: { _tag: "CommandExecutionError", command: "goal", message },
        }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const input = turnInput(thread);
      yield* runtime.startTurn({
        ...input,
        message: { ...input.message, text: `/goal ${text}`.trim() },
      });
      const seen = yield* Fiber.join(events);
      const notices = seen.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem.message]
          : [],
      );
      assert.deepEqual(notices, [shown]);
      const terminal = seen.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("the thread carries OpenCode's goal until it is cleared", () =>
    Effect.gen(function* () {
      const goal = {
        id: "goal-1",
        objective: "Make it fast",
        status: "active",
        rounds: 0,
        maxRounds: 50,
        boot: "boot-1",
        updatedAt: 1,
      };
      const changed = (next: unknown): ProviderReplayEntry => ({
        type: "emit_inbound",
        frame: {
          type: "sdk.event",
          event: {
            id: "evt_goal0000",
            created: 1,
            type: "rpc.opencode.goal.changed",
            location: { directory: WORK },
            data: { sessionID: SESSION, goal: next },
          },
        },
      });
      const { runtime } = yield* resumed([
        changed(goal),
        changed({ ...goal, rounds: 1, reason: "No test output yet", updatedAt: 2 }),
        changed({ ...goal, status: "paused", rounds: 1, reason: "Stopped by the user" }),
        changed({ ...goal, status: "later than this build" }),
        changed(null),
      ]);
      const updates = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.goal !== undefined,
        ),
        Stream.take(4),
        Stream.runCollect,
      );
      const { objective } = goal;
      assert.deepEqual(
        updates.map((event) =>
          event.type === "provider_thread.updated" ? event.providerThread.goal : undefined,
        ),
        [
          { objective, status: "active" },
          { objective, status: "active", checks: 1, lastCheck: "No test output yet" },
          { objective, status: "paused", checks: 1, lastCheck: "Stopped by the user" },
          null,
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a live OpenCode goal change wins over the snapshot being read at resume", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const objective = "Make it fast";
      const { runtime, thread } = yield* resumed(
        [
          out("rpc.call", { path: "/api/rpc/opencode.goal/get", input: { sessionID: SESSION } }),
          reply("rpc.call", { output: { objective, status: "paused" } }),
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_goal0001",
                created: 1,
                type: "rpc.opencode.goal.changed",
                location: { directory: WORK },
                data: { sessionID: SESSION, goal: null },
              },
            },
          },
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        {
          goal: { objective, status: "active" },
          beforeResponse: (path) =>
            path.endsWith("/opencode.goal/get") ? Deferred.await(release) : Effect.void,
        },
      );
      const cleared = yield* Deferred.make<void>();
      const events = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "provider_thread.updated" && event.providerThread.goal === null
            ? Deferred.succeed(cleared, undefined)
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(cleared);
      yield* Deferred.succeed(release, undefined);
      yield* runtime.startTurn(turnInput(thread));
      const seen = yield* Fiber.join(events);
      const goals = seen.flatMap((event) =>
        event.type === "provider_thread.updated" ? [event.providerThread.goal] : [],
      );
      assert.isTrue(goals.every((goal) => goal === null));
    }).pipe(Effect.scoped),
  );

  it.effect.each(["during the goal read", "after a failed move"] as const)(
    "a second resume %s keeps the paused goal",
    (when) =>
      Effect.gen(function* () {
        const failedMove = when === "after a failed move";
        const cwd = failedMove ? "/work/opencode2-feature" : WORK;
        const objective = "Check the build";
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const get = [
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
        ];
        const move = out("session.move", { sessionID: SESSION, directory: cwd });
        const runtime = yield* openCode2ReplayRuntime(
          [
            ...opening,
            ...(failedMove ? directoryModels(cwd) : []),
            ...get,
            ...noOpenRequests,
            ...(failedMove
              ? [
                  move,
                  reply("session.move", {
                    status: 500,
                    body: { _tag: "UnknownError", message: "move failed" },
                  }),
                  ...get,
                  move,
                  reply("session.move", null),
                ]
              : []),
            out("rpc.call", { path: "/api/rpc/opencode.goal/get", input: { sessionID: SESSION } }),
            reply("rpc.call", { output: { objective, status: "paused" } }),
            ...(failedMove ? [] : get),
            out("session.get", { sessionID: SESSION }),
            replyData("session.get", sessionInfo({ location: { directory: cwd } })),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/opencode.goal/get")
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : Effect.void,
          },
        );
        const input = {
          providerThread: {
            ...providerThread(yield* DateTime.now),
            goal: { objective, status: "active" as const },
          },
          runtimePolicy: { ...policy(), cwd },
        };
        if (failedMove) {
          const failure = yield* runtime.resumeThread(input).pipe(Effect.flip);
          assert.equal(failure._tag, "ProviderAdapterResumeThreadError");
        } else {
          yield* runtime.resumeThread(input);
          yield* Deferred.await(reading);
        }
        yield* runtime.resumeThread(input);
        yield* Deferred.succeed(release, undefined);
        const paused = yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.goal?.status === "paused",
          ),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(paused));
        assert.equal((yield* runtime.resumeThread(input)).goal?.status, "paused");
      }).pipe(Effect.scoped),
  );

  it.effect("a goal OpenCode paused while SSHCode was away shows as paused", () =>
    Effect.gen(function* () {
      const objective = "Make it fast";
      const reason = "The server restarted while the goal was active";
      const { runtime } = yield* resumed(
        [
          out("rpc.call", { path: "/api/rpc/opencode.goal/get", input: { sessionID: SESSION } }),
          reply("rpc.call", { output: { objective, status: "paused", rounds: 2, reason } }),
        ],
        { goal: { objective, status: "active" } },
      );
      const paused = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.goal?.status === "paused",
        ),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
      );
      assert.deepEqual(
        paused?.type === "provider_thread.updated" ? paused.providerThread.goal : undefined,
        { objective, status: "paused", checks: 2, lastCheck: reason },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("does not suggest retrying /goal resume when OpenCode has no paused goal", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "goal" }] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", { data: [], cursor: {} }),
        out("session.command", { sessionID: SESSION, name: "goal", text: "resume" }),
        reply("session.command", {
          status: 500,
          body: {
            _tag: "CommandExecutionError",
            command: "goal",
            message: "No paused goal to resume.",
          },
        }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime
        .startTurn({ ...input, message: { ...input.message, text: "/goal resume" } })
        .pipe(Effect.ignore);
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.failure?.message, "OpenCode has no paused goal to resume.");
    }).pipe(Effect.scoped),
  );

  it.effect("shows OpenCode's goal length limit when it rejects a /goal objective", () =>
    Effect.gen(function* () {
      const objective = "a".repeat(4001);
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "goal" }] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", { data: [], cursor: {} }),
        out("session.command", { sessionID: SESSION, name: "goal", text: objective }),
        reply("session.command", {
          status: 500,
          body: {
            _tag: "CommandExecutionError",
            command: "goal",
            message: "A goal objective is limited to 4000 characters (got 4001).",
          },
        }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime
        .startTurn({ ...input, message: { ...input.message, text: `/goal ${objective}` } })
        .pipe(Effect.ignore);
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.include(ended?.failure?.message ?? "", "4000 characters (got 4001)");
    }).pipe(Effect.scoped),
  );

  it.effect("returns from a plugin command that waits on its own question", () =>
    Effect.gen(function* () {
      // A plugin command that prompts and waits holds the session.command reply until its question is answered.
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "askwait" }] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", { data: [], cursor: {} }),
        out("session.command", { sessionID: SESSION, name: "askwait", text: "" }),
        reply("session.command", "<hang>"),
        event("session.execution.started", { sessionID: SESSION }),
        event("form.created", { form: colorForm }),
      ]);
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const started = yield* runtime
        .startTurn({
          ...turnInput(thread),
          message: { ...turnInput(thread).message, text: "/askwait" },
        })
        .pipe(Effect.forkScoped);
      assert.isDefined(yield* Fiber.join(requested));
      const returned = yield* Fiber.join(started).pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(returned)),
        "startTurn must return once the command is admitted, or the answer queues behind it",
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["idle", "status unavailable", "history unavailable"] as const)(
    "finishes a workspace command with no execution (%s)",
    (outcome) =>
      Effect.gen(function* () {
        // A plugin command whose handler skips the model returns 204 and emits no execution events.
        const unavailable = { status: 503, body: { message: "Temporarily unavailable" } };
        const history = {
          data: [
            { id: "msg_idle_before", time: { created: 1 }, type: "idle", outcome: "succeeded" },
          ],
          cursor: {},
        };
        const { runtime, thread } = yield* resumed([
          out("command.list", "<any>"),
          reply("command.list", { location: { directory: WORK }, data: [{ name: "noop" }] }),
          out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
          reply("message.list", history),
          out("session.command", { sessionID: SESSION, name: "noop", text: "" }),
          reply("session.command", null),
          out("session.active"),
          ...(outcome === "status unavailable"
            ? [reply("session.active", unavailable)]
            : [
                replyData("session.active", {}),
                out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
                reply("message.list", outcome === "idle" ? history : unavailable),
              ]),
        ]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn({
          ...turnInput(thread),
          message: { ...turnInput(thread).message, text: "/noop" },
        });
        assert.notEqual(runtime.providerSession.status, "running");
        const ended = yield* Fiber.join(terminal);
        assert.equal(ended?.status, outcome === "idle" ? "completed" : "failed");
      }).pipe(Effect.scoped),
  );

  it.effect("backs off while a leftover subagent waits and still reads its eventual result", () =>
    Effect.gen(function* () {
      let reads = 0;
      const first = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed(
        [
          ...Array.from({ length: 4 }, () => [
            out("session.active"),
            replyData("session.active", { [CHILD]: { type: "running" } }),
          ]).flat(),
          out("session.active"),
          replyData("session.active", {}),
          out("message.list", { sessionID: CHILD, order: "desc", limit: "100" }),
          reply("message.list", {
            data: [{ id: "msg_idle", time: { created: 3 }, type: "idle", outcome: "succeeded" }],
            cursor: {},
          }),
        ],
        {
          beforeResponse: (path) => {
            if (path !== "/api/session/active") return Effect.void;
            reads++;
            return Deferred.succeed(first, undefined).pipe(Effect.asVoid);
          },
        },
      );
      const outcome = yield* runtime.subagentOutcome!({
        providerThread: thread,
        subagentId: NodeId.make("node:waiting"),
        nativeThreadId: CHILD,
        startedAt: DateTime.makeUnsafe(1),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(first);
      yield* TestClock.adjust("29 seconds");
      assert.equal(reads, 4);
      yield* TestClock.adjust("1 second");
      assert.equal(reads, 5);
      assert.equal((yield* Fiber.join(outcome))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("reads the outcome of a leftover subagent from paginated message history", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.active"),
        replyData("session.active", {}),
        out("message.list", { sessionID: CHILD, order: "desc", limit: "100" }),
        reply("message.list", {
          data: [{ id: "msg_idle_later", time: { created: 9 }, type: "idle", outcome: "failed" }],
          cursor: { next: "older" },
        }),
        out("message.list", { sessionID: CHILD, limit: "100", cursor: "older" }),
        reply("message.list", {
          data: [
            { id: "msg_idle_first", time: { created: 3 }, type: "idle", outcome: "succeeded" },
            {
              id: "msg_answer",
              time: { created: 2 },
              type: "assistant",
              agent: "build",
              model: { id: "gpt-5.3-codex", providerID: "openai", variant: "default" },
              content: [{ type: "text", text: "CHILD_OK" }],
            },
          ],
          cursor: {},
        }),
      ]);
      const outcome = yield* runtime.subagentOutcome!({
        providerThread: thread,
        subagentId: NodeId.make("node:leftover"),
        nativeThreadId: CHILD,
        startedAt: DateTime.makeUnsafe(1),
      });
      assert.deepInclude(outcome, { status: "completed", result: "CHILD_OK" });
    }).pipe(Effect.scoped),
  );

  it.effect("sends an empty-string option value when a form offers it as an option", () =>
    Effect.gen(function* () {
      const form = {
        ...colorForm,
        id: "frm_empty_option",
        fields: [
          {
            key: "tone",
            type: "string" as const,
            required: true,
            custom: true,
            options: [{ value: "", label: "Default" }],
          },
        ],
      };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("form.created", { form }),
        out("session.form.reply", {
          sessionID: SESSION,
          formID: form.id,
          answer: { tone: "" },
        }),
        reply("session.form.reply", null),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const request = yield* Fiber.join(requested);
      yield* runtime.respondToRuntimeRequest({
        requestId: request!.id,
        answers: { tone: "" },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("goes back to the chat's own mode after a command switched the agent", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "planit" }] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", { data: [], cursor: {} }),
        out("session.command", { sessionID: SESSION, name: "planit", text: "" }),
        reply("session.command", null),
        out("session.active"),
        replyData("session.active", { [SESSION]: { type: "running" } }),
        event("session.agent.selected", { sessionID: SESSION, agent: "plan" }),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("session.switchAgent", { sessionID: SESSION, agent: "build" }),
        reply("session.switchAgent", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const command = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        message: { ...turnInput(thread).message, text: "/planit" },
      });
      assert.equal((yield* Fiber.join(command))?.status, "completed");
      const next = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        runId: RunId.make("run:opencode2-adapter:2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
      });
      assert.equal((yield* Fiber.join(next))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("ends a command from execution events that arrive after its reply", () =>
    Effect.gen(function* () {
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "quick" }] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", { data: [], cursor: {} }),
        out("session.command", { sessionID: SESSION, name: "quick", text: "" }),
        reply("session.command", null),
        // The execution already ended, but its events trail the HTTP replies.
        out("session.active"),
        replyData("session.active", {}),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", {
          data: [
            { id: "msg_idle_quick", time: { created: 2 }, type: "idle", outcome: "failed" },
            { id: "msg_user_quick", time: { created: 1 }, text: "Answer quickly", type: "user" },
          ],
          cursor: {},
        }),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { type: "provider", message: "The model failed." },
        }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.never,
        }),
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        message: { ...turnInput(thread).message, text: "/quick" },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "failed");
      assert.lengthOf(offers, 0);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      external: false,
      name: "sends only existing supported images as turn and steer prompt files with path text",
    },
    {
      external: true,
      name: "keeps turn and steer attachment paths without local files for external servers",
    },
  ])("$name", ({ external }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3 oc2 #images-",
      });
      const image = (id: string, name: string, mimeType = "image/png") =>
        ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(`thread-opencode2-adapter-${id}-1234-1234-1234-123456789abc`),
          name,
          mimeType,
          sizeBytes: 4,
        });
      const screenshot = image("12345678", "screen shot.png");
      const chart = image("abcdefab", "chart.webp", "image/webp");
      const missing = image("23456789", "missing.png");
      const unsupported = image("34567890", "diagram.svg", "image/svg+xml");
      const document = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("thread-opencode2-adapter-45678901-1234-1234-1234-123456789abc"),
        name: "requirements.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
      });
      for (const attachment of [screenshot, chart, unsupported, document]) {
        yield* fileSystem.writeFileString(
          resolveAttachmentPath({ attachmentsDir, attachment })!,
          "data",
        );
      }
      const prompts: Array<unknown> = [];
      const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          out("session.prompt", { sessionID: SESSION, id: steerId, delivery: "steer" }),
          replyData("session.prompt", {
            id: steerId,
            sessionID: SESSION,
            time: { created: 1790656601500 },
            type: "user",
            payload: { text: "And this one?" },
            delivery: "steer",
          }),
          event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { attachmentsDir, external, onPrompt: (input) => prompts.push(input) },
      );
      const ids = yield* IdAllocator.IdAllocatorV2;
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime.startTurn({
        ...input,
        message: {
          ...input.message,
          text: "What is in this image?",
          attachments: [screenshot, missing, unsupported, document],
        },
      });
      yield* runtime.steerTurn({
        threadId,
        runId: input.runId,
        providerThread: thread,
        providerTurnId: ids.derive.providerTurn({
          driver: OPENCODE_PROVIDER,
          nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter`,
        }),
        message: {
          ...input.message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "And this one?",
          attachments: [chart, missing, unsupported, document],
        },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      assert.equal(prompts.length, 2);
      for (const [index, attachment] of [screenshot, chart].entries()) {
        const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
        assert.deepInclude(prompts[index], {
          text: [
            index === 0 ? "What is in this image?" : "And this one?",
            `[Attached image "${attachment.name}" is saved at: ${path}]`,
            `[Attached image "missing.png" is saved at: ${attachmentsDir}/${missing.id}.png]`,
            `[Attached image "diagram.svg" is saved at: ${attachmentsDir}/${unsupported.id}.svg]`,
            `[Attached file "requirements.pdf" is saved at: ${attachmentsDir}/${document.id}.pdf]`,
          ].join("\n\n"),
        });
        if (external) {
          assert.notProperty(prompts[index], "files");
        } else {
          assert.deepInclude(prompts[index], {
            files: [
              {
                uri: NodeURL.pathToFileURL(path).href,
                name: attachment.name,
              },
            ],
          });
        }
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer))),
  );

  it.effect("one damaged image is left out of a prompt or steer instead of failing it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-oc2-damaged-image-",
      });
      const image = (id: string, name: string) =>
        ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(`thread-opencode2-adapter-${id}-1234-1234-1234-123456789abc`),
          name,
          mimeType: "image/png",
          sizeBytes: 4,
        });
      const pathOf = (attachment: ChatImageAttachment) =>
        resolveAttachmentPath({ attachmentsDir, attachment })!;
      const good = image("12345678", "good.png");
      const damaged = image("abcdefab", "damaged.png");
      const paste = image("23456789", "image.png");
      const damagedPaste = image("34567890", "image.png");
      for (const attachment of [good, damaged, paste, damagedPaste])
        yield* fileSystem.writeFileString(pathOf(attachment), "data");
      // As OpenCode 2.6.7 answers.
      const refused = (name: string) => [
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          status: 400,
          body: {
            _tag: "InvalidRequestError",
            message: `Image could not be decoded: ${name}`,
            field: "files",
          },
        }),
      ];
      const prompts: Array<{ readonly text: string; readonly files?: ReadonlyArray<object> }> = [];
      const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
      const { runtime, thread } = yield* resumed(
        [
          ...refused("damaged.png"),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          ...refused("image.png"),
          ...refused(pathOf(damagedPaste)),
          out("session.prompt", { sessionID: SESSION, id: steerId, delivery: "steer" }),
          replyData("session.prompt", {
            id: steerId,
            sessionID: SESSION,
            time: { created: 1790656601500 },
            type: "user",
            payload: { text: "And these?" },
            delivery: "steer",
          }),
          event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { attachmentsDir, onPrompt: (input) => prompts.push(input as (typeof prompts)[number]) },
      );
      const ids = yield* IdAllocator.IdAllocatorV2;
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime.startTurn({
        ...input,
        message: { ...input.message, text: "What is here?", attachments: [good, damaged] },
      });
      yield* runtime.steerTurn({
        threadId,
        runId: input.runId,
        providerThread: thread,
        providerTurnId: ids.derive.providerTurn({
          driver: OPENCODE_PROVIDER,
          nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter`,
        }),
        message: {
          ...input.message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "And these?",
          attachments: [paste, damagedPaste],
        },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      assert.lengthOf(prompts, 5);
      const file = (attachment: ChatImageAttachment, name = attachment.name) => ({
        uri: NodeURL.pathToFileURL(pathOf(attachment)).href,
        name,
      });
      assert.deepInclude(prompts[1], { files: [file(good)] });
      // The refusal does not say which image.png is damaged, so the good one must survive it.
      assert.deepInclude(prompts[4], { files: [file(paste, pathOf(paste))] });
      for (const [index, attachment] of [
        [1, damaged],
        [4, damagedPaste],
      ] as const)
        assert.include(
          prompts[index]!.text,
          `[The image at ${pathOf(attachment)} is damaged and could not be attached.]`,
        );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer))),
  );

  it.effect.each([false, true])(
    "rejects an image steer stopped during attachment resolution (held end: %s)",
    (heldEnd) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-oc2-stopped-image-",
        });
        const image = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(
            "thread-opencode2-adapter-12345678-1234-1234-1234-123456789abc",
          ),
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 4,
        });
        const path = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
        yield* fileSystem.writeFileString(path, "data");
        const resolving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["execution-end", "interrupt-reply"]);
        const executionEnded = yield* Deferred.make<void>();
        const prompts: Array<unknown> = [];
        const { runtime, thread } = yield* resumed(
          [
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            ...(heldEnd
              ? [
                  event("session.execution.succeeded", { sessionID: SESSION }, "execution-end"),
                  event("session.text.ended", {
                    sessionID: SESSION,
                    assistantMessageID: "msg_finished_before_stop",
                    ordinal: 0,
                    text: "Finished before Stop.",
                  }),
                ]
              : []),
            out("session.interrupt", { sessionID: SESSION }),
            ...(heldEnd
              ? [event("session.usage.updated", { sessionID: SESSION }, "interrupt-reply")]
              : []),
            reply("session.interrupt", { interrupted: !heldEnd }),
            ...(heldEnd ? [] : [event("session.execution.interrupted", { sessionID: SESSION })]),
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          {
            attachmentsDir,
            replayGate: gate,
            onPrompt: (input) => prompts.push(input),
            fileSystem: {
              ...fileSystem,
              exists: (file) =>
                file === path
                  ? Effect.gen(function* () {
                      yield* Deferred.succeed(resolving, undefined);
                      yield* Deferred.await(release);
                      return yield* fileSystem.exists(file);
                    })
                  : fileSystem.exists(file),
            },
          },
        );
        const stopped = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        const terminals: Array<string> = [];
        yield* runtime.events.pipe(
          Stream.tap((event) => {
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "Finished before Stop."
            ) {
              return Deferred.succeed(executionEnded, undefined);
            }
            if (event.type !== "turn.terminal") return Effect.void;
            terminals.push(event.status);
            return Deferred.succeed(terminals.length === 1 ? stopped : completed, undefined);
          }),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const steer = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make("run:opencode2-adapter"),
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
            message: {
              ...turnInput(thread).message,
              messageId: MessageId.make("message:opencode2-adapter:steer"),
              text: "Do not send this image after Stop.",
              attachments: [image],
            },
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(resolving);
        if (heldEnd) {
          gate.release("execution-end");
          yield* Deferred.await(executionEnded);
        }
        const interrupt = yield* runtime
          .interruptTurn({
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
          })
          .pipe(Effect.forkScoped);
        if (heldEnd) {
          assert.isTrue(yield* Effect.promise(() => gate.waitForReached("interrupt-reply")));
        } else {
          yield* Deferred.await(stopped);
        }
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(steer);
        assert.lengthOf(prompts, 1);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          assert.deepInclude(Cause.squash(result.cause), { _tag: "ProviderAdapterProtocolError" });
        }
        yield* Deferred.await(stopped);
        gate.release("interrupt-reply");
        yield* Fiber.join(interrupt);
        yield* runtime.startTurn(secondTurn(thread));
        yield* Deferred.await(completed);
        assert.lengthOf(prompts, 2);
        assert.deepEqual(terminals, ["interrupted", "completed"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends a $skill named in a message that steers the running turn", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
      const greet = {
        id: "greet",
        name: "greet",
        path: `${WORK}/.opencode/skills/greet/SKILL.md`,
        content: "Say hello.",
      };
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          out("skill.list", { "location[directory]": WORK }),
          reply("skill.list", { location: { directory: WORK }, data: [greet] }),
          out("session.prompt", { sessionID: SESSION, id: steerId, delivery: "steer" }),
          replyData("session.prompt", {
            id: steerId,
            sessionID: SESSION,
            time: { created: 1790656601500 },
            type: "user",
            payload: { text: "$greet first" },
            delivery: "steer",
          }),
          event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime.startTurn(input);
      yield* runtime.steerTurn({
        threadId,
        runId: input.runId,
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        message: {
          ...input.message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "$greet first",
        },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      assert.deepInclude(prompts[1], { delivery: "steer", skills: [{ id: "greet" }] });
    }).pipe(Effect.scoped),
  );

  it.effect("finishes a workspace command whose stream dropped before its inbox event", () =>
    Effect.gen(function* () {
      // `session.command` answers 204 without the inbox item's id, and the
      // stream drops before `session.inbox.enqueued` would have named it.
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", { location: { directory: WORK }, data: [{ name: "git/hello" }] }),
        // Where the history stood before the command.
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", {
          data: [
            { id: "msg_idle_before", time: { created: 1 }, type: "idle", outcome: "succeeded" },
          ],
          cursor: {},
        }),
        out("session.command", { sessionID: SESSION, name: "git/hello", text: "WORLD" }),
        reply("session.command", null),
        out("session.active"),
        replyData("session.active", { [SESSION]: { type: "running" } }),
        { type: "runtime_exit", status: "success" } as const,
        out("event.subscribe"),
        out("session.active"),
        replyData("session.active", {}),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [
            { id: "msg_idle_cmd", time: { created: 4 }, type: "idle", outcome: "succeeded" },
            {
              id: "msg_assistant_cmd",
              time: { created: 3 },
              type: "assistant",
              agent: "build",
              model: { id: "big-pickle", providerID: "opencode", variant: "default" },
              content: [{ type: "text", text: "HELLO WORLD" }],
              finish: "stop",
            },
            // The command's expanded template, the turn's own user item.
            {
              id: "msg_user_cmd",
              time: { created: 2 },
              text: "Reply with exactly: HELLO WORLD",
              type: "user",
            },
            // The previous turn, which already ended before this one started.
            { id: "msg_idle_before", time: { created: 1 }, type: "idle", outcome: "succeeded" },
          ],
          cursor: {},
        }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn({
        ...turnInput(thread),
        message: { ...turnInput(thread).message, text: "/git/hello WORLD" },
      });
      const collected = yield* Fiber.join(events);
      const texts = collected.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem.text]
          : [],
      );
      assert.include(texts, "HELLO WORLD");
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "backfills and ends a subagent's turn whose execution ended while the stream was down",
    () =>
      Effect.gen(function* () {
        const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-sub" };
        // The subagent's own prompt, as OpenCode queues it: its id is the
        // subagent's first history item, where its turn's history begins.
        const SUB_PROMPT = "msg_0f73f91e0002lgRNb7FtMzcoQu";
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.tool.input.started", { ...tool, name: "subagent" }),
          event("session.tool.called", {
            ...tool,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep" },
            executed: false,
          }),
          event("session.created", childCreated(CHILD)),
          ...childInstructions(CHILD),
          event("session.tool.progress", {
            ...tool,
            metadata: { sessionID: CHILD, status: "running" },
          }),
          event("session.inbox.enqueued", {
            inboxID: SUB_PROMPT,
            sessionID: CHILD,
            item: { type: "user", payload: { text: "sleep" }, delivery: "steer" },
          }),
          event("session.execution.started", { sessionID: CHILD }),
          // The stream drops while both run; the subagent ends meanwhile. The
          // subagent's history is read first: its turn ends before its caller's.
          { type: "runtime_exit", status: "success" } as const,
          out("event.subscribe"),
          out("session.active"),
          replyData("session.active", { [SESSION]: { type: "running" } }),
          out("message.list", { sessionID: CHILD, order: "desc", limit: "50" }),
          reply("message.list", {
            data: [
              { id: "msg_idle_sub", time: { created: 4 }, type: "idle", outcome: "succeeded" },
              {
                id: "msg_assistant_sub",
                time: { created: 3 },
                type: "assistant",
                agent: "general",
                model: { id: "big-pickle", providerID: "opencode", variant: "default" },
                content: [{ type: "text", text: "Slept while the stream was down." }],
                finish: "stop",
              },
              { id: SUB_PROMPT, time: { created: 2 }, text: "sleep", type: "user" },
            ],
            cursor: {},
          }),
          out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
          reply("message.list", {
            data: [{ id: PROMPT_ID, time: { created: 1 }, text: "hi", type: "user" }],
            cursor: {},
          }),
          // The parent still runs, so what it waits on is read back too.
          ...openRequests([]),
          // The parent goes on after the reconnect and ends its turn.
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        const collected = yield* Fiber.join(events);
        const childTurn = collected.findLast(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === `${CHILD}:turn:1`,
        );
        // The subagent's missed answer is shown, and its turn ended with its execution.
        assert.isTrue(
          collected.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "Slept while the stream was down.",
          ),
        );
        assert.equal(
          childTurn?.type === "provider_turn.updated" ? childTurn.providerTurn.status : undefined,
          "completed",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("keeps owned work through a stalled reconciliation without releasing its server", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const borrowers = { current: 0 };
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...openRequests([]),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        {
          borrowers,
          processExit: Effect.never,
          beforeResponse: (path) =>
            path.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const ended = yield* runtime.events.pipe(
        Stream.tap((event) => Effect.sync(() => collected.push(event))),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(reading);
      yield* TestClock.adjust("3 minutes");
      assert.isFalse(collected.some((event) => event.type === "turn.terminal"));
      assert.equal(borrowers.current, 1);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(ended);
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps owned work through more than five stalled event subscriptions", () =>
    Effect.gen(function* () {
      let subscriptions = 0;
      const [exit, ...restored] = reconnected({}, "succeeded");
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          exit!,
          ...Array.from({ length: 5 }, () => out("event.subscribe")),
          ...restored,
        ],
        {
          processExit: Effect.never,
          beforeResponse: (path) =>
            path === "/api/event"
              ? Effect.suspend(() => {
                  subscriptions += 1;
                  return subscriptions >= 2 && subscriptions <= 6 ? Effect.never : Effect.void;
                })
              : Effect.void,
        },
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      // Each stalled subscription waits out its 10s deadline before the next attempt.
      for (let attempt = 0; attempt < 8; attempt++) yield* TestClock.adjust("15 seconds");
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      assert.equal(subscriptions, 7);
    }).pipe(Effect.scoped),
  );

  it.effect("reconciles a session deleted after the active snapshot", () =>
    Effect.gen(function* () {
      const otherId = "ses_other_stalled_session";
      const otherPrompt = "msg_other_stalled_prompt";
      const history = (sessionID: string, id: string) => [
        out("message.list", { sessionID, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [{ id, time: { created: 1 }, text: "hi", type: "user" }],
          cursor: {},
        }),
      ];
      const requests = (sessionID: string) => [
        out("permission.list", { sessionID }),
        replyData("permission.list", []),
        out("session.form.list", { sessionID }),
        replyData("session.form.list", []),
      ];
      const { runtime, thread } = yield* resumed([
        out("session.get", { sessionID: otherId }),
        replyData("session.get", sessionInfo({ id: otherId })),
        ...requests(otherId),
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        out("session.instructions.entry.put", {
          sessionID: otherId,
          key: "t3-code",
          value: "<any>",
        }),
        reply("session.instructions.entry.put", null),
        out("session.prompt", { sessionID: otherId, id: otherPrompt, text: "<any>" }),
        replyData("session.prompt", {
          id: otherPrompt,
          sessionID: otherId,
          time: { created: 1 },
          type: "user",
          payload: { text: "hi" },
          delivery: "steer",
        }),
        { type: "runtime_exit", status: "success" },
        out("event.subscribe"),
        out("session.active"),
        replyData("session.active", {
          [SESSION]: { type: "running" },
          [otherId]: { type: "running" },
        }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          status: 404,
          body: {
            _tag: "SessionNotFoundError",
            sessionID: SESSION,
            message: "Deleted during recovery",
          },
        }),
        ...history(otherId, otherPrompt),
        ...requests(otherId),
        event("session.execution.succeeded", { sessionID: otherId }),
      ]);
      const other = yield* runtime.resumeThread({
        providerThread: {
          ...providerThread(yield* DateTime.now),
          id: ProviderThreadId.make("provider-thread:other"),
          nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: otherId, strength: "strong" },
        },
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminals = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.startTurn({
        ...turnInput(other),
        runId: RunId.make("run:other"),
        attemptId: RunAttemptId.make("attempt:other"),
      });
      const ended = yield* Fiber.join(terminals);
      assert.deepEqual(
        ended.map((event) => event.status),
        ["interrupted", "completed"],
      );
      assert.equal(ended[0]?.threadDisposition, "broken");
      assert.sameMembers(
        ended.map((event) => event.providerThreadId),
        [thread.id, other.id],
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([503, 429])(
    "recovers an owned server after more than five HTTP %s reconciliation replies",
    (status) =>
      Effect.gen(function* () {
        const allowRecovery = yield* Deferred.make<void>();
        const attempts = yield* Queue.unbounded<void>();
        let attempt = 0;
        const { runtime, thread } = yield* resumed(
          [
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...Array.from({ length: 6 }, () => [
              out("session.active"),
              reply("session.active", { status, body: { message: "Recovering" } }),
            ]).flat(),
            ...reconnected({ [SESSION]: { type: "running" } }).slice(2),
            ...openRequests([]),
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          {
            processExit: Effect.never,
            beforeResponse: (path) =>
              path === "/api/session/active"
                ? Effect.gen(function* () {
                    attempt += 1;
                    yield* Queue.offer(attempts, undefined);
                    if (attempt === 7) yield* Deferred.await(allowRecovery);
                  })
                : Effect.void,
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        for (let retry = 0; retry < 6; retry += 1) {
          yield* Queue.take(attempts);
          yield* TestClock.adjust("30 seconds");
        }
        yield* Queue.take(attempts);
        yield* Deferred.succeed(allowRecovery, undefined);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }).pipe(Effect.scoped),
  );
  it.effect.each([
    {
      server: "an external server keeps rejecting requests",
      external: true,
      status: 503,
      tries: 5,
    },
    { server: "an owned server rejects its credentials", external: false, status: 401, tries: 1 },
  ])("bounds recovery when $server", ({ external, status, tries }) =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<void>();
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          { type: "runtime_exit", status: "success" },
          ...Array.from({ length: tries }, () => [
            out("event.subscribe"),
            out("session.active"),
            reply("session.active", { status, body: { message: "Unavailable" } }),
          ]).flat(),
        ],
        {
          external,
          processExit: Effect.never,
          beforeResponse: (path) =>
            path === "/api/session/active"
              ? Queue.offer(attempts, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      for (let attempt = 1; attempt < tries; attempt += 1) {
        yield* Queue.take(attempts);
        yield* TestClock.adjust("2 seconds");
      }
      yield* Queue.take(attempts);
      assert.equal((yield* Fiber.join(terminal))?.status, "failed");
    }).pipe(Effect.scoped),
  );

  it.effect.each(["lists", "stream"] as const)(
    "restores approvals and questions from %s after slow recovery",
    (source) =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["late-permission"]);
        let holdReads = false;
        const reading = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const requests = yield* Queue.unbounded<RuntimeRequestId>();
        const { runtime, thread } = yield* resumed(
          [
            out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
            promptAccepted,
            ...reconnected({ [SESSION]: { type: "running" } }),
            ...openRequests(
              source === "lists" ? [shellAsk.data] : [],
              source === "lists" ? [colorForm] : [],
            ),
            ...(source === "stream"
              ? [
                  event("permission.asked", shellAsk.data, "late-permission"),
                  event("form.created", { form: colorForm }),
                ]
              : []),
            out("permission.reply", {
              sessionID: SESSION,
              requestID: shellAsk.data.id,
              decision: "once",
            }),
            reply("permission.reply", null),
            out("session.form.reply", {
              sessionID: SESSION,
              formID: colorForm.id,
              answer: { q0: "Red" },
            }),
            reply("session.form.reply", null),
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          {
            supervised: true,
            replayGate: gate,
            processExit: Effect.never,
            beforeResponse: (path) =>
              holdReads && path.endsWith(source === "stream" ? "/form" : "/message")
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void,
          },
        );
        const ended = yield* Deferred.make<string>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                yield* Queue.offer(requests, event.runtimeRequest.id);
              }
              if (event.type === "turn.terminal") {
                yield* Deferred.succeed(ended, event.status);
              }
            }),
          ),
          Effect.forkScoped,
        );
        holdReads = true;
        yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
        yield* Deferred.await(reading);
        if (source === "stream") {
          yield* Effect.promise(() => gate.waitForReached("late-permission"));
          gate.release("late-permission");
        }
        yield* TestClock.adjust("2 minutes");
        assert.equal(yield* Queue.size(requests), 0);
        yield* Deferred.succeed(resume, undefined);
        yield* runtime.respondToRuntimeRequest({
          requestId: yield* Queue.take(requests),
          decision: "accept",
        });
        yield* runtime.respondToRuntimeRequest({
          requestId: yield* Queue.take(requests),
          answers: { q0: "Red" },
        });
        assert.equal(yield* Deferred.await(ended), "completed");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "recovers through a restarted server when the process exits during a history read",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const cancelled = yield* Deferred.make<void>();
        let restarted = false;
        let held = false;
        const { runtime, thread } = yield* resumed(
          [
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            ...reconnected({ [SESSION]: { type: "running" } }),
            ...reconnected({}).slice(1),
          ],
          {
            // The replay lends one connection; only the first borrow's process exits.
            processExit: Effect.suspend(() =>
              restarted
                ? Effect.never
                : Effect.sleep("1 second").pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        restarted = true;
                      }),
                    ),
                  ),
            ),
            beforeResponse: (path) =>
              path.endsWith("/message") && !held
                ? Effect.sync(() => (held = true)).pipe(
                    Effect.andThen(Deferred.succeed(reading, undefined)),
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
                  )
                : Effect.void,
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        yield* Deferred.await(reading);
        // The exit at 1s cuts the stalled read; the retry 2s later borrows the restarted server.
        yield* TestClock.adjust("3 seconds");
        yield* Deferred.await(cancelled);
        const ended = yield* Fiber.join(terminal);
        assert.equal(ended?.status, "failed");
        assert.include(
          ended?.status === "failed" ? ended.failure.message : "",
          "stopped before it finished this turn",
        );
        assert.equal(runtime.providerSession.status, "ready");
      }).pipe(Effect.scoped),
  );

  it.effect("releases a recovering session on shutdown without waiting for its HTTP read", () =>
    Effect.gen(function* () {
      const sessionScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const reading = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const borrowers = { current: 0 };
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          ...reconnected({ [SESSION]: { type: "running" } }),
        ],
        {
          borrowers,
          processExit: Effect.never,
          beforeResponse: (path) =>
            path.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
                )
              : Effect.void,
        },
      ).pipe(Effect.provideService(Scope.Scope, sessionScope));
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(reading);
      assert.equal(borrowers.current, 1);
      yield* Scope.close(sessionScope, Exit.void);
      yield* Deferred.await(cancelled);
      assert.equal(borrowers.current, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("honors a confirmed Stop during recovery and ignores its late backfill", () =>
    Effect.gen(function* () {
      const recovered = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          ...reconnected({ [SESSION]: { type: "running" } }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          ...openRequests([]),
          event("session.execution.interrupted", { sessionID: SESSION }),
          event("session.model.selected", {
            sessionID: SESSION,
            model: { providerID: "opencode", id: "recovered" },
          }),
        ],
        {
          processExit: Effect.never,
          beforeResponse: (path) =>
            path.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const stopped = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            collected.push(event);
            if (
              event.type === "provider_thread.updated" &&
              event.providerThread.nativeMetadata?.modelSelection?.model === "opencode/recovered"
            ) {
              yield* Deferred.succeed(recovered, undefined);
            }
            if (event.type === "turn.terminal") yield* Deferred.succeed(stopped, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(reading);
      const stopping = yield* runtime
        .interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(stopping);
      assert.equal(runtime.providerSession.status, "ready");
      yield* Deferred.await(stopped);
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(recovered);
      assert.deepEqual(
        collected.filter((event) => event.type === "turn.terminal").map((event) => event.status),
        ["interrupted"],
      );
      assert.isFalse(
        collected.some(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a background child's requests when its parent stops during reconciliation", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const recovered = yield* Deferred.make<void>();
      const permission = { ...shellAsk.data, sessionID: CHILD };
      const form = { ...colorForm, sessionID: CHILD };
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          event("permission.asked", permission),
          event("form.created", { form }),
          ...reconnected({ [SESSION]: { type: "running" }, [CHILD]: { type: "running" } }),
          ...openRequests([]),
          out("permission.list", { sessionID: CHILD }),
          replyData("permission.list", [permission]),
          out("session.form.list", { sessionID: CHILD }),
          replyData("session.form.list", [form]),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          event("session.model.selected", {
            sessionID: SESSION,
            model: { providerID: "opencode", id: "recovered" },
          }),
          out("permission.reply", { sessionID: CHILD, requestID: permission.id, decision: "once" }),
          reply("permission.reply", null),
          out("session.form.reply", { sessionID: CHILD, formID: form.id, answer: { q0: "Red" } }),
          reply("session.form.reply", null),
        ],
        {
          processExit: Effect.never,
          beforeResponse: (path) =>
            path === `/api/session/${CHILD}/form`
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const requests = new Map<
        string,
        { readonly id: RuntimeRequestId; readonly status: string }
      >();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "runtime_request.updated") {
              const nativeId = event.runtimeRequest.nativeRequestRef?.nativeId;
              if (nativeId != null) requests.set(nativeId, event.runtimeRequest);
            }
            if (
              event.type === "provider_thread.updated" &&
              event.providerThread.nativeMetadata?.modelSelection?.model === "opencode/recovered"
            ) {
              yield* Deferred.succeed(recovered, undefined);
            }
          }),
        ),
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(reading);
      const stopping = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(stopping);
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(recovered);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      assert.equal(requests.get(permission.id)?.status, "pending");
      assert.equal(requests.get(form.id)?.status, "pending");
      yield* runtime.respondToRuntimeRequest({
        requestId: requests.get(permission.id)!.id,
        decision: "accept",
      });
      yield* runtime.respondToRuntimeRequest({
        requestId: requests.get(form.id)!.id,
        answers: { q0: "Red" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("attaches the skill named in the user's comment and leaves quoted skills alone", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const data = ["review", "build"].map((id) => ({
        id,
        name: id,
        path: `${WORK}/.opencode/skills/${id}/SKILL.md`,
        content: "Example.",
      }));
      const { runtime, thread } = yield* resumed(
        [
          out("skill.list", { "location[directory]": WORK }),
          reply("skill.list", { location: { directory: WORK }, data }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const quote = "Run $build next.";
      const text = expandAssistantCitationsForProvider(
        serializeAssistantCitation({
          version: 1,
          environmentId: EnvironmentId.make("environment:test"),
          threadId,
          messageId: MessageId.make("message:cited"),
          text: quote,
          start: 0,
          end: quote.length,
          prefix: "",
          suffix: "",
          comment: "$review this suggestion",
        }),
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime.startTurn({ ...input, message: { ...input.message, text } });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      assert.deepInclude(prompts[0], { text, skills: [{ id: "review" }] });
    }).pipe(Effect.scoped),
  );

  it.effect("sends a $skill that appears once OpenCode finishes scanning the directory", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const greet = {
        id: "greet",
        name: "greet",
        path: `${WORK}/.opencode/skills/greet/SKILL.md`,
        content: "Say hello.",
      };
      const { runtime, thread } = yield* resumed(
        [
          out("skill.list", { "location[directory]": WORK }),
          reply("skill.list", { location: { directory: WORK }, data: [] }),
          // OpenCode answers the model list only once the directory scan has ended.
          ...directoryModels(WORK),
          out("skill.list", { "location[directory]": WORK }),
          reply("skill.list", { location: { directory: WORK }, data: [greet] }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const started = yield* runtime
        .startTurn({
          ...turnInput(thread),
          message: { ...turnInput(thread).message, text: "$greet again please" },
        })
        .pipe(Effect.exit);
      assert.deepInclude(prompts[0], { skills: [{ id: "greet" }] });
      assert.isTrue(Exit.isSuccess(started));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a $skill found on the first read when the reread after the scan comes back empty",
    () =>
      Effect.gen(function* () {
        const prompts: Array<unknown> = [];
        const greet = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        const { runtime, thread } = yield* resumed(
          [
            out("skill.list", { "location[directory]": WORK }),
            reply("skill.list", { location: { directory: WORK }, data: [greet] }),
            ...directoryModels(WORK),
            out("skill.list", { "location[directory]": WORK }),
            reply("skill.list", { location: { directory: WORK }, data: [] }),
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          { onPrompt: (input) => prompts.push(input) },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn({
          ...turnInput(thread),
          message: { ...turnInput(thread).message, text: "$greet then echo $HOME" },
        });
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        assert.deepInclude(prompts[0], { skills: [{ id: "greet" }] });
      }).pipe(Effect.scoped),
  );

  it.effect("a reconnect never repeats a reply and command that already finished", () =>
    Effect.gen(function* () {
      const block = { sessionID: SESSION, assistantMessageID: "msg_assistant_gap", ordinal: 0 };
      const tool = {
        sessionID: SESSION,
        assistantMessageID: block.assistantMessageID,
        id: "call_gap",
      };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        event("session.text.ended", { ...block, text: "Sent while the stream was down." }),
        event("session.tool.input.started", { ...tool, name: "shell" }),
        event("session.tool.called", {
          ...tool,
          name: "shell",
          input: { command: "echo GAP" },
          executed: true,
        }),
        event(
          "session.tool.success",
          { ...tool, content: [{ type: "text", text: "GAP" }], metadata: {}, executed: true },
          undefined,
          2,
        ),
        ...reconnected({ [SESSION]: { type: "running" } }),
        ...openRequests([]),
        ...reconnected({}, "succeeded"),
      ]);
      const recorded = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const events = yield* Fiber.join(recorded);
      assert.deepEqual(
        turnItems(events).filter((item) => item.endsWith(":completed")),
        ["assistant_message:completed", "command_execution:completed"],
      );
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["live", "gap"] as const)(
    "a tool interrupted by a retry can finish under the same id (%s)",
    (source) =>
      Effect.gen(function* () {
        const step = { sessionID: SESSION, assistantMessageID: "msg_assistant_gap" };
        const call = { ...step, id: "call_gap", name: "shell" };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          event("session.tool.input.started", call),
          event("session.retry.scheduled", {
            ...step,
            attempt: 2,
            at: 0,
            error: { type: "provider.overloaded", message: "Overloaded" },
          }),
          ...(source === "live"
            ? [
                event("session.tool.input.started", call),
                event("session.tool.called", {
                  ...call,
                  input: { command: "echo GAP" },
                  executed: true,
                }),
                event("session.tool.success", {
                  ...call,
                  content: [{ type: "text", text: "GAP" }],
                  executed: true,
                }),
              ]
            : []),
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...openRequests([]),
          ...reconnected({}, "succeeded"),
        ]);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const tools = (yield* Fiber.join(events)).flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          tools.map((item) => item.status),
          [
            "running",
            "interrupted",
            ...(source === "live" ? ["running", "running"] : []),
            "completed",
          ],
        );
        assert.equal(tools.at(-1)!.id, tools[0]!.id);
        assert.equal(tools.at(-1)!.input, "echo GAP");
        assert.equal(tools.at(-1)!.output, "GAP");
      }).pipe(Effect.scoped),
  );

  it.effect("a reply replaced by a retry during a gap is the one that stays", () =>
    Effect.gen(function* () {
      const block = { sessionID: SESSION, assistantMessageID: "msg_assistant_gap", ordinal: 0 };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        event("session.text.ended", { ...block, text: "First try." }),
        ...reconnected({}, "succeeded", {
          time: { created: 2, streamed: 3 },
          content: [{ type: "text", text: "Second try, complete." }],
        }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const texts = (yield* Fiber.join(events)).flatMap((event) =>
        event.type === "message.updated" ? [[event.message.text, event.message.streaming]] : [],
      );
      assert.deepEqual(texts, [
        ["First try.", false],
        ["Second try, complete.", false],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("a retry after a reconnect still shows its own reply", () =>
    Effect.gen(function* () {
      const block = { sessionID: SESSION, assistantMessageID: "msg_assistant_gap", ordinal: 0 };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
          time: { created: 2, streamed: 3 },
          content: [{ type: "text", text: "First try." }],
        }),
        ...openRequests([]),
        event("session.retry.scheduled", {
          sessionID: SESSION,
          assistantMessageID: block.assistantMessageID,
          attempt: 2,
          at: 0,
          error: { type: "provider.overloaded", message: "Overloaded" },
        }),
        event("session.text.delta", { ...block, delta: "Second try, " }),
        event("session.text.ended", { ...block, text: "Second try, complete." }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const texts = (yield* Fiber.join(events)).flatMap((event) =>
        event.type === "message.updated" ? [event.message.text] : [],
      );
      assert.equal(texts.at(-1), "Second try, complete.");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a turn still running after a reconnect open for its next events", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        ...reconnected({ [SESSION]: { type: "running" } }),
        ...openRequests([]),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant_after",
          ordinal: 0,
          text: "Arrived on the new stream.",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      const texts = collected.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem.text]
          : [],
      );
      assert.includeMembers(texts, [
        "Sent while the stream was down.",
        "Arrived on the new stream.",
      ]);
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect("queued deltas after reconnect never replace a complete reply with a suffix", () =>
    Effect.gen(function* () {
      const block = { sessionID: SESSION, assistantMessageID: "msg_assistant_gap", ordinal: 0 };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
          time: { created: 2, streamed: 3 },
          content: [
            { type: "reasoning", text: "Checked." },
            { type: "text", text: "All done." },
          ],
        }),
        ...openRequests([]),
        event("session.reasoning.delta", { ...block, delta: "ed." }),
        event("session.reasoning.ended", { ...block, text: "Checked." }),
        event("session.text.delta", { ...block, delta: "done." }),
        event("session.text.ended", { ...block, text: "All done." }),
        event("session.text.ended", {
          ...block,
          assistantMessageID: "msg_next",
          text: "Another answer.",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const texts = (yield* Fiber.join(events)).flatMap((event) =>
        event.type === "turn_item.updated" &&
        (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
          ? [[event.turnItem.text, event.turnItem.status]]
          : [],
      );
      assert.deepEqual(texts, [
        ["Checked.", "completed"],
        ["All done.", "completed"],
        ["Another answer.", "completed"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("continues a reply still streaming at reconnect from the text already shown", () =>
    Effect.gen(function* () {
      const delta = (text: string) =>
        event("session.text.delta", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant_gap",
          ordinal: 0,
          delta: text,
        });
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        delta("Sent before the stream dropped"),
        // OpenCode saves a block's text only when the block ends.
        ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
          content: [{ type: "text", text: "" }],
          finish: undefined,
        }),
        ...openRequests([]),
        delta(" and after it came back."),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      const texts = collected.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem.text]
          : [],
      );
      assert.deepEqual(texts, [
        "Sent before the stream dropped",
        "Sent before the stream dropped",
        "Sent before the stream dropped and after it came back.",
        "Sent before the stream dropped and after it came back.",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a tool that a reconnect finds aborted as interrupted", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        ...reconnected({}, "succeeded", {
          content: [
            {
              type: "tool",
              id: "call_gap",
              name: "shell",
              executed: true,
              state: {
                status: "error",
                input: { command: "sleep 60" },
                error: { type: "aborted", message: "The tool was aborted." },
                metadata: {},
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
          ],
        }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      assert.include(turnItems(yield* Fiber.join(events)), "command_execution:interrupted");
    }).pipe(Effect.scoped),
  );

  it.effect("closes every block still streaming when the server died mid-response", () =>
    Effect.gen(function* () {
      const block = { sessionID: SESSION, assistantMessageID: "msg_assistant_gap", ordinal: 0 };
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        event("session.reasoning.delta", { ...block, delta: "Thinking" }),
        event("session.text.delta", { ...block, delta: "Answer" }),
        ...reconnected({}, undefined, {
          content: [
            { type: "reasoning", text: "" },
            { type: "text", text: "" },
          ],
          finish: undefined,
        }),
      ]);
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      const last = (type: "assistant_message" | "reasoning") =>
        collected
          .flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === type
              ? [event.turnItem]
              : [],
          )
          .at(-1);
      assert.deepInclude(last("assistant_message"), { text: "Answer", status: "completed" });
      assert.deepInclude(last("reasoning"), { text: "Thinking", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect("shows a permission asked while the stream was down, and answers it", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          // `permission.asked` went by while the stream was down; the run waits on it.
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...openRequests([shellAsk.data]),
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const request = yield* Fiber.join(requested);
      assert.equal(request?.nativeRequestRef?.nativeId, shellAsk.data.id);
      yield* runtime.respondToRuntimeRequest({ requestId: request!.id, decision: "accept" });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("settles a request OpenCode no longer lists after the stream came back", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          shellAskEvent,
          // Answered in another OpenCode client while the stream was down.
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...openRequests([]),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { supervised: true },
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const collected = yield* Fiber.join(events);
      const statuses = collected.flatMap((event) =>
        event.type === "runtime_request.updated" ? [event.runtimeRequest.status] : [],
      );
      assert.deepEqual(statuses, ["pending", "cancelled"]);
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "registers T3's MCP server for the thread alone and removes it when the thread unloads",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment:opencode2-adapter"),
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
        });
        yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
        const server = "t3-code-thread_opencode2-adapter";
        const { runtime, thread } = yield* resumed([
          // Registered for the session's directory under the thread's own name;
          // the session's rules allow only this name's tools (see `t3Rules`).
          out("mcp.add", {
            server,
            "location[directory]": WORK,
            config: {
              type: "remote",
              url: "http://127.0.0.1:3773/mcp",
              headers: { Authorization: "Bearer thread-credential" },
              oauth: false,
            },
          }),
          reply("mcp.add", null),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("mcp.remove", { server, "location[directory]": WORK }),
          reply("mcp.remove", null),
        ]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
        yield* runtime.unloadThread!({ providerThread: thread });
      }).pipe(Effect.scoped),
  );

  const userMcpName = (server: string) => `t3u-c26f2f1f-${server}`;
  const setUserTools = (servers: ReadonlyArray<string>, disabledSkills: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment:opencode2-adapter"),
        threadId,
        providerSessionId: "mcp:opencode2-adapter",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer thread-credential",
        browserToolsAvailable: false,
        tools: {
          servers: servers.map((name) => ({
            name,
            transport: {
              type: "http" as const,
              url: `https://${name}.example/mcp`,
              headers: [],
              oauth: {
                clientId: "sample-client",
                clientSecret: { value: "fixture-secret", sensitive: true },
              },
            },
          })),
          disabledSkills,
          fingerprint: [...servers, ...disabledSkills].join(","),
        },
      });
    });
  const userToolRules = (
    servers: ReadonlyArray<string>,
    disabledSkills: ReadonlyArray<string>,
    stale: ReadonlyArray<string> = [],
  ) =>
    out("session.update", {
      sessionID: SESSION,
      permissions: [
        ...t3Rules,
        ...[
          ...servers.map((name) => ({
            action: `${userMcpName(name)}_*`,
            resource: "*",
            effect: "allow",
          })),
          ...stale.map((name) => ({
            action: `${userMcpName(name)}_*`,
            resource: "*",
            effect: "deny",
          })),
        ].toSorted((left, right) => left.action.length - right.action.length),
        ...disabledSkills.map((name) => ({ action: "skill", resource: name, effect: "deny" })),
      ],
    });
  const addUserMcp = (server: string) => [
    out("mcp.add", {
      server: userMcpName(server),
      "location[directory]": WORK,
      config: {
        type: "remote",
        url: `https://${server}.example/mcp`,
        oauth: { client_id: "sample-client", client_secret: "fixture-secret" },
      },
    }),
    reply("mcp.add", null),
  ];
  const removeUserMcp = (server: string) =>
    out("mcp.remove", { server: userMcpName(server), "location[directory]": WORK });

  it.effect.each(["approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
    "sets user MCP approvals for %s",
    (mode) =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => sessions.clear(threadId));
        yield* setUserTools(["docs"], []);
        const full = mode === "full-access";
        const permissions = full
          ? t3Rules
          : supervisedRules.map((r) =>
              r.action === "edit" && mode === "auto-accept-edits" ? { ...r, effect: "allow" } : r,
            );
        const runtime = yield* openCode2ReplayRuntime([
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          ...noOpenRequests,
          ...(full ? [] : [out("agent.list", "<any>"), reply("agent.list", agentList)]),
          out("session.update", {
            sessionID: SESSION,
            permissions: [
              ...permissions,
              {
                action: `${userMcpName("docs")}_*`,
                resource: "*",
                effect: full || mode === "auto" ? "allow" : "ask",
              },
            ],
          }),
          reply("session.update", null),
        ]);
        yield* runtime.resumeThread({
          providerThread: providerThread(yield* DateTime.now),
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(mode),
        });
      }),
  );
  it.effect("keeps user MCP registrations and grants off external OpenCode servers", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => sessions.clear(threadId));
      yield* setUserTools(["docs"], []);
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { external: true },
      );
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      yield* runtime.unloadThread!({ providerThread: thread });
    }),
  );
  it.effect("a busy server's slow MCP connection still gives the turn its tools and rules", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment:opencode2-adapter"),
        threadId,
        providerSessionId: "mcp:opencode2-adapter",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer thread-credential",
        browserToolsAvailable: false,
        toolDiscoveryCatalog: Effect.succeed("t3_thread_list — List chats"),
      });
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const server = "t3-code-thread_opencode2-adapter";
      const connecting = yield* Deferred.make<void>();
      const runtime = yield* openCode2ReplayRuntime(
        [
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          ...noOpenRequests,
          out("mcp.add", {
            server,
            "location[directory]": WORK,
            config: {
              type: "remote",
              url: "http://127.0.0.1:3773/mcp",
              headers: { Authorization: "Bearer thread-credential" },
              oauth: false,
            },
          }),
          reply("mcp.add", null),
          out("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: [
              buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
              orchestrationInstructionsFor(threadId),
              // The search only finds every tool by its full path, so the text names the server.
              `Available t3-code MCP tools. Find a deferred tool's definition with Code Mode search({query: "${server}.<name>", limit: 1}).\nt3_thread_list — List chats`,
            ].join("\n\n"),
          }),
          reply("session.instructions.entry.put", null),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("mcp.remove", { server, "location[directory]": WORK }),
          reply("mcp.remove", null),
        ],
        {
          beforeResponse: (path) =>
            Effect.gen(function* () {
              if (!path.includes("/mcp/") || (yield* Deferred.isDone(connecting))) return;
              yield* Deferred.succeed(connecting, undefined);
              yield* Effect.sleep("8 seconds");
            }),
        },
      );
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
      yield* Deferred.await(connecting);
      yield* TestClock.adjust("8 seconds");
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(started);
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect.each(["thread", "user"])(
    "unloading a cancelled start removes the %s MCP server after its add finishes",
    (owner) =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => sessions.clear(threadId));
        const userServer = owner === "user";
        yield* setUserTools(userServer ? ["docs"] : [], []);
        const adding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const changes: string[] = [];
        const server = "t3-code-thread_opencode2-adapter";
        const { runtime, thread } = yield* resumed(
          [
            ...(userServer ? [userToolRules(["docs"], []), reply("session.update", null)] : []),
            out("mcp.add", { server, "location[directory]": WORK, config: "<any>" }),
            reply("mcp.add", null),
            ...(userServer ? addUserMcp("docs") : []),
            out("mcp.remove", { server, "location[directory]": WORK }),
            reply("mcp.remove", null),
            ...(userServer ? [removeUserMcp("docs"), reply("mcp.remove", null)] : []),
          ],
          {
            external: false,
            beforeResponse: (path) =>
              Effect.gen(function* () {
                if (!path.endsWith("/" + (userServer ? userMcpName("docs") : server))) return;
                if (yield* Deferred.succeed(adding, undefined)) {
                  yield* Deferred.await(release);
                  changes.push("added");
                } else {
                  changes.push("removed");
                }
              }),
          },
        );
        const start = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        if (userServer) yield* TestClock.adjust("250 millis");
        yield* Deferred.await(adding);
        yield* Fiber.interrupt(start);
        const unload = yield* runtime.unloadThread!({ providerThread: thread }).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(unload);
        assert.deepEqual(changes, ["added", "removed"]);
      }).pipe(Effect.scoped),
  );

  it.effect("re-registers T3 MCP each turn and drops its instructions when adding fails", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment:opencode2-adapter"),
        threadId,
        providerSessionId: "mcp:opencode2-adapter",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer thread-credential",
        browserToolsAvailable: false,
      });
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const server = "t3-code-thread_opencode2-adapter";
      const add = out("mcp.add", {
        server,
        "location[directory]": WORK,
        config: {
          type: "remote",
          url: "http://127.0.0.1:3773/mcp",
          headers: { Authorization: "Bearer thread-credential" },
          oauth: false,
        },
      });
      const turn = [
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ];
      const prompts: Array<unknown> = [];
      // Idle Location eviction drops OpenCode's runtime MCP servers without a reconnect.
      const { runtime, thread } = yield* resumed(
        [
          add,
          reply("mcp.add", null),
          ...turn,
          add,
          reply("mcp.add", { status: 500, body: { message: "MCP unavailable" } }),
          out("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
          }),
          reply("session.instructions.entry.put", null),
          ...turn,
          out("mcp.remove", { server, "location[directory]": WORK }),
          reply("mcp.remove", null),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      for (let index = 0; index < 2; index++) {
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        // OpenCode before 2.2.6 loads a newly added server's tools after a debounce.
        if (index === 0) {
          yield* TestClock.adjust("249 millis");
          assert.lengthOf(prompts, 0, "prompted before OpenCode loaded the new MCP server's tools");
          yield* TestClock.adjust("1 millis");
        }
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("connects T3 MCP again on the next turn after its connection failed", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment:opencode2-adapter"),
        threadId,
        providerSessionId: "mcp:opencode2-adapter",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer thread-credential",
        browserToolsAvailable: false,
      });
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const target = {
        server: "t3-code-thread_opencode2-adapter",
        "location[directory]": WORK,
      };
      const add = [out("mcp.add", { ...target, config: "<any>" }), reply("mcp.add", null)];
      const list = (status: Record<string, string>) => [
        out("mcp.list", { "location[directory]": WORK }),
        reply("mcp.list", {
          location: { directory: WORK },
          data: [{ name: target.server, status }],
        }),
      ];
      const changed = event("mcp.status.changed", { server: target.server });
      const turn = (...during: ReadonlyArray<ProviderReplayEntry>) => [
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        ...during,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ];
      const { runtime, thread } = yield* resumed([
        ...add,
        ...turn(changed),
        ...add,
        ...list({ status: "failed", error: "refused" }),
        out("mcp.connect", target),
        reply("mcp.connect", null),
        ...turn(changed),
        ...add,
        ...list({ status: "connected" }),
        ...turn(),
        // Nothing changed since it was seen connected, so nothing is asked.
        ...add,
        ...turn(changed),
        // The failure stays put when the status check itself fails. No new change is announced.
        ...add,
        out("mcp.list", { "location[directory]": WORK }),
        reply("mcp.list", { status: 500, body: { message: "Unavailable" } }),
        ...turn(),
        ...add,
        ...list({ status: "failed", error: "refused" }),
        out("mcp.connect", target),
        reply("mcp.connect", null),
        ...turn(),
        out("mcp.remove", target),
        reply("mcp.remove", null),
      ]);
      for (let index = 0; index < 6; index++) {
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a thread's own MCP servers and skill switches in step with settings", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      yield* setUserTools(["docs", "docs_wiki"], ["grill-me"]);
      const prompt = [
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
      ];
      const succeeded = event("session.execution.succeeded", { sessionID: SESSION });
      const addThreadTools = [
        out("mcp.add", {
          server: "t3-code-thread_opencode2-adapter",
          "location[directory]": WORK,
          config: {
            type: "remote",
            url: "http://127.0.0.1:3773/mcp",
            headers: { Authorization: "Bearer thread-credential" },
            oauth: false,
          },
        }),
        reply("mcp.add", null),
      ];
      const runtime = yield* openCode2ReplayRuntime(
        [
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          ...noOpenRequests,
          userToolRules(["docs", "docs_wiki"], ["grill-me"]),
          reply("session.update", null),
          ...addThreadTools,
          ...addUserMcp("docs"),
          ...addUserMcp("docs_wiki"),
          out("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: "<any>",
          }),
          reply("session.instructions.entry.put", null),
          ...prompt,
          succeeded,
          // Settings drop docs_wiki and OpenCode keeps it: a deny outranks the `docs_*` allow.
          userToolRules(["docs"], ["grill-me"], ["docs_wiki"]),
          reply("session.update", null),
          ...addThreadTools,
          removeUserMcp("docs_wiki"),
          reply("mcp.remove", { status: 500, body: { message: "busy" } }),
          ...addUserMcp("docs"),
          ...prompt,
          succeeded,
          ...addThreadTools,
          removeUserMcp("docs_wiki"),
          reply("mcp.remove", null),
          // Idle Location eviction may have dropped an unchanged server.
          ...addUserMcp("docs"),
          ...prompt,
          succeeded,
          out("mcp.remove", {
            server: "t3-code-thread_opencode2-adapter",
            "location[directory]": WORK,
          }),
          reply("mcp.remove", null),
          // A removal that fails on unload is retried when the session closes.
          removeUserMcp("docs"),
          reply("mcp.remove", { status: 500, body: { message: "busy" } }),
          removeUserMcp("docs"),
          reply("mcp.remove", null),
        ],
        { external: false },
      );
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      for (const servers of [["docs", "docs_wiki"], ["docs"], ["docs"]]) {
        yield* setUserTools(servers, ["grill-me"]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        // Before 2.2.6 a turn that adds a server waits for OpenCode to load its tools.
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }
      yield* runtime.unloadThread!({ providerThread: thread });
    }),
  );

  it.effect("names a plugin OpenCode could not load, once", () =>
    Effect.gen(function* () {
      const pluginsUpdated: ProviderReplayEntry = {
        type: "emit_inbound",
        frame: {
          type: "sdk.event",
          event: {
            id: "evt_pluginupdated",
            created: 1,
            type: "plugin.updated",
            location: { directory: WORK },
            data: {},
          },
        },
      };
      const local = (file: string, state: object) => ({
        source: { type: "local", path: `${WORK}/.opencode/plugin/${file}` },
        features: { server: true },
        state,
      });
      const list = [
        out("plugin.list", { "location[directory]": WORK }),
        reply("plugin.list", {
          location: { directory: WORK },
          data: [
            local("fine.js", { status: "active" }),
            local("boom.js", {
              status: "failed",
              error: "Error: boom in my plugin\n    at setup (boom.js:1:61)",
            }),
            local("broken.js", {
              status: "failed",
              error: "Plugin failed to load",
              ref: "err_f3565497",
            }),
          ],
        }),
      ];
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        pluginsUpdated,
        ...list,
        pluginsUpdated,
        ...list,
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((entry) => entry.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const notices = (yield* Fiber.join(collected)).flatMap((entry) =>
        entry.type === "turn_item.updated" && entry.turnItem.type === "system_notice"
          ? [entry.turnItem.message]
          : [],
      );
      assert.deepEqual(notices, [
        "The OpenCode plugin “boom.js” did not load: boom in my plugin",
        "The OpenCode plugin “broken.js” did not load. OpenCode’s log has the reason under err_f3565497.",
      ]);
    }),
  );

  it.effect("names a user's MCP server that OpenCode could not connect, once", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      yield* setUserTools(["docs", "mail"], []);
      // OpenCode answers `mcp.add` at once and connects later, on every turn's re-add too.
      const statusChanged = (server: string): ProviderReplayEntry => ({
        type: "emit_inbound",
        frame: {
          type: "sdk.event",
          event: {
            id: "evt_mcpstatuschanged",
            created: 1,
            type: "mcp.status.changed",
            location: { directory: WORK },
            data: { server: userMcpName(server) },
          },
        },
      });
      const list = [
        out("mcp.list", { "location[directory]": WORK }),
        reply("mcp.list", {
          location: { directory: WORK },
          data: [
            {
              name: userMcpName("docs"),
              status: { status: "failed", error: "Bearer fixture-secret refused: HTTP 401" },
            },
            {
              name: userMcpName("mail"),
              status: { status: "needs_auth", error: "Authentication required" },
            },
          ],
        }),
      ];
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("session.get", { sessionID: SESSION }),
        replyData("session.get", sessionInfo()),
        ...noOpenRequests,
        userToolRules(["docs", "mail"], []),
        reply("session.update", null),
        out("mcp.add", "<any>"),
        reply("mcp.add", null),
        ...addUserMcp("docs"),
        ...addUserMcp("mail"),
        out("session.instructions.entry.put", {
          sessionID: SESSION,
          key: "t3-code",
          value: "<any>",
        }),
        reply("session.instructions.entry.put", null),
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        statusChanged("docs"),
        ...list,
        statusChanged("docs"),
        ...list,
        statusChanged("mail"),
        ...list,
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("mcp.remove", {
          server: "t3-code-thread_opencode2-adapter",
          "location[directory]": WORK,
        }),
        reply("mcp.remove", null),
        removeUserMcp("docs"),
        removeUserMcp("mail"),
        reply("mcp.remove", null),
        reply("mcp.remove", null),
      ]);
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((entry) => entry.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(started);
      const notices = (yield* Fiber.join(collected)).flatMap((entry) =>
        entry.type === "turn_item.updated" && entry.turnItem.type === "system_notice"
          ? [entry.turnItem.message]
          : [],
      );
      assert.deepEqual(notices, [
        "The MCP server “docs” did not start: it did not accept its key (HTTP 401).",
        "The MCP server “mail” wants a sign-in, which SSHCode can’t open. Give it a key in Settings › Skills & tools.",
      ]);
      yield* runtime.unloadThread!({ providerThread: thread });
    }),
  );

  it.effect("registers a long thread id's MCP server under a name OpenCode accepts", () =>
    Effect.gen(function* () {
      // Spelled out, this delegated thread's server name would be 120 characters.
      const child = ThreadId.make(
        "thread:delegated-task:command%3Amcp%3A48bef2bf-6d0e-4f7a-9c3b-2e5d8a1f7c40%3Adelegate-task%3Asubproject-b-round1",
      );
      const server = "t3-code-aa73fa1e03099934";
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment:opencode2-adapter"),
        threadId: child,
        providerSessionId: "mcp:opencode2-adapter",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer thread-credential",
        browserToolsAvailable: false,
      });
      yield* Effect.addFinalizer(() => mcpSessions.clear(child));
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("session.get", { sessionID: SESSION }),
        // The session already has this thread's rules, so they are not rewritten.
        replyData(
          "session.get",
          sessionInfo({
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "t3-code-*", resource: "*", effect: "deny" },
              { action: `${server}_*`, resource: "*", effect: "allow" },
              { action: "t3u-*", resource: "*", effect: "deny" },
            ],
          }),
        ),
        ...noOpenRequests,
        out("mcp.add", {
          server,
          "location[directory]": WORK,
          config: {
            type: "remote",
            url: "http://127.0.0.1:3773/mcp",
            headers: { Authorization: "Bearer thread-credential" },
            oauth: false,
          },
        }),
        reply("mcp.add", null),
        out("session.instructions.entry.put", {
          sessionID: SESSION,
          key: "t3-code",
          value: [
            buildRuntimeInstructions({ harness: "OpenCode" }),
            T3_CODE_ORCHESTRATION_INSTRUCTIONS_SUBAGENT,
          ].join("\n\n"),
        }),
        reply("session.instructions.entry.put", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("mcp.remove", { server, "location[directory]": WORK }),
        reply("mcp.remove", null),
      ]);
      const thread = yield* runtime.resumeThread({
        providerThread: { ...providerThread(yield* DateTime.now), appThreadId: child },
        threadId: child,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      const started = yield* runtime
        .startTurn({
          ...input,
          threadId: child,
          appThread: {
            ...input.appThread,
            id: child,
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: "subagent",
            },
          },
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("250 millis");
      yield* Fiber.join(started);
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      yield* runtime.unloadThread!({ providerThread: thread });
    }).pipe(Effect.scoped),
  );

  it.effect("names each thread's MCP server within OpenCode's limits, one name per thread", () =>
    Effect.gen(function* () {
      const project = "thread:project:ce04e4e2-6c29-4ff0-a1d7-b089dd63e258";
      const ids = [
        `${project}:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c4`,
        `${project}:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c5`,
        "thread:delegated-task:command%3Amcp%3A48bef2bf-6d0e-4f7a-9c3b-2e5d8a1f7c40%3Adelegate-task%3Around1",
        "thread:delegated-task:command%3Amcp%3A48bef2bf-6d0e-4f7a-9c3b-2e5d8a1f7c40%3Adelegate-task%3Around2",
      ];
      const names = yield* Effect.forEach(ids, t3McpServerName);
      for (const name of names) assert.match(name, /^t3-code-[A-Za-z0-9_-]{1,56}$/);
      assert.equal(new Set(names).size, ids.length);
      assert.deepEqual(yield* Effect.forEach(ids, t3McpServerName), names);
      // A digested name is the one the synchronous node:crypto version produced.
      assert.equal(names[0], "t3-code-63abb5df2b188bdd");
      // A name that already fits stays readable.
      assert.equal(yield* t3McpServerName(threadId), "t3-code-thread_opencode2-adapter");
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("reads user and assistant text from the session's message list", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntimeWithInstructions([
        ...opening,
        out("message.list", { sessionID: SESSION, order: "asc", limit: "100" }),
        reply("message.list", history),
      ]);
      const snapshot = yield* runtime.readThreadSnapshot({
        providerThread: providerThread(yield* DateTime.now),
      });
      assert.deepEqual(
        snapshot.messages.map((message) => [message.role, message.text]),
        [
          ["user", history.data[0]!.text],
          ["assistant", "391 is not prime: it's the product 17 × 23."],
        ],
      );
      assert.equal(
        snapshot.providerThread.nativeConversationHeadRef?.nativeId,
        history.data[0]!.id,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("ends a turn before re-reading a model list that never answers", () =>
    Effect.gen(function* () {
      // The session opened before the catalog loaded, so the turn's model has no window.
      const runtime = yield* openCode2ReplayRuntimeWithInstructions([
        out("event.subscribe"),
        out("model.list", "<any>"),
        reply("model.list", partialCatalog),
        out("session.get", { sessionID: SESSION }),
        replyData("session.get", sessionInfo()),
        ...noOpenRequests,
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("model.list", "<any>"),
        reply("model.list", "<hang>"),
      ]);
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      // The terminal did not wait on the re-read, which is still in flight.
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    }).pipe(Effect.scoped),
  );

  it.effect("reports cache writes as cache creation, not only as input", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        // A step from a provider that reports prompt-cache writes.
        event("session.step.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
          finish: "stop",
          cost: 0,
          tokens: { input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 2500 } },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const turn = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.completedAt !== null,
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const settled = Option.getOrUndefined(yield* Fiber.join(turn));
      assert.deepInclude(
        settled?.type === "provider_turn.updated" ? settled.providerTurn.turnTokenUsage : undefined,
        {
          inputTokens: 1200 + 300 + 2500,
          cachedInputTokens: 300,
          cacheCreationTokens: 2500,
          outputTokens: 40,
        },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reports a model's input limit as its context window", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntime([...opening]);
      assert.equal(runtime.getModelContextWindow?.(bigPickle), 160000);
    }).pipe(Effect.scoped),
  );

  it.effect("reports each directory's own limit for a model its project config changed", () =>
    Effect.gen(function* () {
      // 2.0.18 lists big-pickle at 48k input for a project whose opencode.json
      // sets that limit, and at its catalog 160k everywhere else.
      const custom = "/work/opencode2-custom";
      const runtime = yield* openCode2ReplayRuntimeWithInstructions([
        ...opening,
        out("model.list", { "location[directory]": custom }),
        reply("model.list", {
          location: { directory: custom },
          data: modelCatalog.data.map((model) => ({
            ...model,
            limit: { context: 64000, input: 48000, output: 8000 },
          })),
        }),
        out("session.create", {
          location: { directory: custom },
          model: { providerID: "opencode", id: "big-pickle" },
          permissions: t3Rules,
        }),
        replyData("session.create", sessionInfo({ location: { directory: custom } })),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.step.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
          finish: "stop",
          cost: 0,
          tokens: { input: 1200, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const customPolicy = { ...policy(), cwd: custom };
      const thread = yield* runtime.ensureThread({
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: customPolicy,
      });
      assert.deepEqual(thread.nativeMetadata?.modelSelection, {
        ...bigPickle,
        options: [{ id: "variant", value: "default" }],
      });
      // Each directory keeps its own limit, whichever was read last.
      assert.equal(runtime.getModelContextWindow?.(bigPickle, WORK), 160000);
      assert.equal(runtime.getModelContextWindow?.(bigPickle, custom), 48000);
      const settled = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.completedAt !== null,
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* runtime.startTurn({ ...turnInput(thread), runtimePolicy: customPolicy });
      const turn = Option.getOrUndefined(yield* Fiber.join(settled));
      assert.equal(
        turn?.type === "provider_turn.updated" ? turn.providerTurn.tokenUsage?.maxTokens : null,
        48000,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("clears a staged revert whose commit failed, before the next prompt too", () =>
    Effect.gen(function* () {
      const kept = "msg_t3_turn_run-attempt:kept:1";
      const dropped = "msg_t3_turn_run-attempt:dropped:1";
      const { runtime, thread } = yield* resumed([
        out("message.list", "<any>"),
        reply("message.list", {
          data: [
            { id: dropped, time: { created: 2 }, text: "second", type: "user" },
            { id: kept, time: { created: 1 }, text: "first", type: "user" },
          ],
          cursor: {},
        }),
        out("session.revert.stage", { sessionID: SESSION, messageID: dropped, files: false }),
        replyData("session.revert.stage", { messageID: dropped, files: [] }),
        out("session.revert.commit", { sessionID: SESSION }),
        reply("session.revert.commit", {
          status: 500,
          body: { _tag: "UnknownError", message: "disk I/O error" },
        }),
        // Uncleared, OpenCode would commit the stage on the next prompt.
        out("session.revert.clear", { sessionID: SESSION }),
        reply("session.revert.clear", {
          status: 500,
          body: { _tag: "UnknownError", message: "busy" },
        }),
        // The next turn clears it first, then waits out the empty execution `clear` runs.
        out("session.revert.clear", { sessionID: SESSION }),
        reply("session.revert.clear", null),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("session.prompt", { sessionID: SESSION, id: "<any>", text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const now = yield* DateTime.now;
      const turn = (attempt: string, ordinal: number) => ({
        id: ProviderTurnId.make(`provider-turn:${attempt}`),
        providerThreadId: thread.id,
        nodeId: NodeId.make(`node:${attempt}`),
        runAttemptId: RunAttemptId.make(`run-attempt:${attempt}:1`),
        nativeTurnRef: {
          driver: OPENCODE_PROVIDER,
          nativeId: `msg_t3_turn_run-attempt:${attempt}:1`,
          strength: "weak" as const,
        },
        ordinal,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      });
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint:kept"),
            appRunOrdinal: 1,
            providerTurn: turn("kept", 1),
          },
          providerThreadTurns: [turn("kept", 1), turn("dropped", 2)],
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(rollback));
      yield* runtime.startTurn(turnInput(thread));
      assert.equal((yield* terminalOf(runtime))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect("offers no follow-up for the execution a cleared revert starts", () =>
    Effect.gen(function* () {
      const kept = "msg_t3_turn_run-attempt:kept:1";
      const dropped = "msg_t3_turn_run-attempt:dropped:1";
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const { runtime, thread } = yield* resumed([
        out("message.list", "<any>"),
        reply("message.list", {
          data: [
            { id: dropped, time: { created: 2 }, text: "second", type: "user" },
            { id: kept, time: { created: 1 }, text: "first", type: "user" },
          ],
          cursor: {},
        }),
        out("session.revert.stage", { sessionID: SESSION, messageID: dropped, files: false }),
        replyData("session.revert.stage", { messageID: dropped, files: [] }),
        out("session.revert.commit", { sessionID: SESSION }),
        reply("session.revert.commit", {
          status: 500,
          body: { _tag: "UnknownError", message: "disk I/O error" },
        }),
        // Uncleared, OpenCode would commit the stage on the next prompt. The
        // clear wakes the session into an empty execution of its own, with no
        // turn of T3's running: it is no subagent's follow-up.
        out("session.revert.clear", { sessionID: SESSION }),
        reply("session.revert.clear", null),
        event("session.revert.cleared", { sessionID: SESSION }),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.never,
        }),
      );
      const now = yield* DateTime.now;
      const turn = (attempt: string, ordinal: number) => ({
        id: ProviderTurnId.make(`provider-turn:${attempt}`),
        providerThreadId: thread.id,
        nodeId: NodeId.make(`node:${attempt}`),
        runAttemptId: RunAttemptId.make(`run-attempt:${attempt}:1`),
        nativeTurnRef: {
          driver: OPENCODE_PROVIDER,
          nativeId: `msg_t3_turn_run-attempt:${attempt}:1`,
          strength: "weak" as const,
        },
        ordinal,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      });
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint:kept"),
            appRunOrdinal: 1,
            providerTurn: turn("kept", 1),
          },
          providerThreadTurns: [turn("kept", 1), turn("dropped", 2)],
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(rollback));
      assert.lengthOf(offers, 0);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }).pipe(Effect.scoped),
  );

  it.effect("prompts under ids no other session on the server can hold", () =>
    Effect.gen(function* () {
      // Two T3 databases on one external server repeat thread ids and run
      // ordinals, so their turns can share an attempt id and their steers a
      // message id. OpenCode refuses a prompt id another session already
      // holds with 409 ConflictError; the replay refuses a client id it
      // already gave another recorded message.
      const OTHER = "ses_f148ca2deffeOtherSession000";
      const steerInto = (session: string, recorded: string): ReadonlyArray<ProviderReplayEntry> => [
        out("session.prompt", {
          sessionID: session,
          id: recorded,
          text: "<any>",
          delivery: "steer",
        }),
        replyData("session.prompt", {
          id: recorded,
          sessionID: session,
          time: { created: 1790656601500 },
          type: "user",
          payload: { text: "Also say STEERED." },
          delivery: "steer",
        }),
        event("session.inbox.delivered", { sessionID: session, inboxID: recorded }),
        event("session.execution.succeeded", { sessionID: session }),
      ];
      const promptInto = (
        session: string,
        recorded: string,
      ): ReadonlyArray<ProviderReplayEntry> => [
        out("session.prompt", { sessionID: session, id: recorded, text: "<any>" }),
        replyData("session.prompt", {
          id: recorded,
          sessionID: session,
          time: { created: 1790656601410 },
          type: "user",
          payload: { text: "hi" },
          delivery: "steer",
        }),
        event("session.execution.started", { sessionID: session }),
      ];
      const { runtime, thread } = yield* resumed([
        out("session.get", { sessionID: OTHER }),
        replyData("session.get", sessionInfo({ id: OTHER })),
        out("permission.list", { sessionID: OTHER }),
        replyData("permission.list", []),
        out("session.form.list", { sessionID: OTHER }),
        replyData("session.form.list", []),
        ...promptInto(SESSION, "msg_recorded_turn_a"),
        ...steerInto(SESSION, "msg_recorded_steer_a"),
        // The other session gets its own instructions entry before its first prompt.
        out("session.instructions.entry.put", { sessionID: OTHER, key: "t3-code", value: "<any>" }),
        reply("session.instructions.entry.put", null),
        ...promptInto(OTHER, "msg_recorded_turn_b"),
        ...steerInto(OTHER, "msg_recorded_steer_b"),
      ]);
      const other = {
        ...thread,
        id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
        nativeThreadRef: {
          driver: OPENCODE_PROVIDER,
          nativeId: OTHER,
          strength: "strong" as const,
        },
      };
      yield* runtime.resumeThread({
        providerThread: other,
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const ids = yield* IdAllocator.IdAllocatorV2;
      const ended = yield* terminals(runtime, 2);
      for (const [session, providerThread] of [
        [SESSION, thread],
        [OTHER, other],
      ] as const) {
        yield* runtime.startTurn(turnInput(providerThread));
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make("run:opencode2-adapter"),
          providerThread,
          providerTurnId: ids.derive.providerTurn({
            driver: OPENCODE_PROVIDER,
            nativeTurnId: `${session}:attempt:attempt:opencode2-adapter`,
          }),
          message: {
            ...turnInput(providerThread).message,
            messageId: MessageId.make("message:opencode2-adapter:steer"),
            text: "Also say STEERED.",
          },
        });
      }
      const statuses = [...(yield* Fiber.join(ended))].map((terminal) => terminal.status);
      assert.deepEqual(statuses, ["completed", "completed"]);
    }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
  );

  it.effect("reports the shared session's status only when it changes", () =>
    Effect.gen(function* () {
      const OTHER = "ses_f148ca2deffeOtherSession000";
      const promptInto = (
        session: string,
        recorded: string,
      ): ReadonlyArray<ProviderReplayEntry> => [
        out("session.prompt", { sessionID: session, id: recorded, text: "<any>" }),
        replyData("session.prompt", {
          id: recorded,
          sessionID: session,
          time: { created: 1790656601410 },
          type: "user",
          payload: { text: "hi" },
          delivery: "steer",
        }),
      ];
      const { runtime, thread } = yield* resumed([
        out("session.get", { sessionID: OTHER }),
        replyData("session.get", sessionInfo({ id: OTHER })),
        out("permission.list", { sessionID: OTHER }),
        replyData("permission.list", []),
        out("session.form.list", { sessionID: OTHER }),
        replyData("session.form.list", []),
        ...promptInto(SESSION, "msg_recorded_turn_a"),
        out("session.instructions.entry.put", { sessionID: OTHER, key: "t3-code", value: "<any>" }),
        reply("session.instructions.entry.put", null),
        ...promptInto(OTHER, "msg_recorded_turn_b"),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: OTHER }),
      ]);
      const other = {
        ...thread,
        id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
        nativeThreadRef: {
          driver: OPENCODE_PROVIDER,
          nativeId: OTHER,
          strength: "strong" as const,
        },
      };
      yield* runtime.resumeThread({
        providerThread: other,
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      let ended = 0;
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal" && ++ended === 2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.startTurn(turnInput(other));
      // The second turn starts and the first ends while the session stays running.
      assert.deepEqual(
        [...(yield* Fiber.join(collected))].flatMap((event) =>
          event.type === "provider_session.updated" ? [event.providerSession.status] : [],
        ),
        ["running", "ready"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["refuses a rollback while a timed-out Stop's run is still going", true],
    ["rolls back once a timed-out Stop's run has left the server", false],
  ] as const)("%s", ([, running]) =>
    Effect.gen(function* () {
      const prompt = promptIdOf("attempt:opencode2-adapter");
      const { runtime, thread } = yield* resumed([
        ...stopTimedOut,
        // The server says whether the stopped run still goes.
        out("session.active"),
        reply("session.active", { data: running ? { [SESSION]: { type: "running" } } : {} }),
        // Gone: the cut is made. Running: nothing is read or cut meanwhile.
        ...(running
          ? []
          : [
              out("message.list", "<any>"),
              reply("message.list", {
                data: [{ id: prompt, time: { created: 1 }, text: "hi", type: "user" }],
                cursor: {},
              }),
              out("session.revert.stage", {
                sessionID: SESSION,
                messageID: prompt,
                files: false,
              }),
              replyData("session.revert.stage", { messageID: prompt, files: [] }),
              out("session.revert.commit", { sessionID: SESSION }),
              reply("session.revert.commit", null),
              out("message.list", "<any>"),
              reply("message.list", { data: [], cursor: {} }),
            ]),
      ]);
      yield* stopFirstTurn(runtime, thread);
      const now = yield* DateTime.now;
      const first = {
        id: yield* providerTurnId,
        providerThreadId: thread.id,
        nodeId: NodeId.make("node:opencode2-adapter"),
        runAttemptId: RunAttemptId.make("attempt:opencode2-adapter"),
        nativeTurnRef: {
          driver: OPENCODE_PROVIDER,
          nativeId: prompt,
          strength: "weak" as const,
        },
        ordinal: 1,
        status: "interrupted" as const,
        startedAt: now,
        completedAt: now,
      };
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [first],
        })
        .pipe(Effect.exit);
      if (running) {
        assert.isTrue(Exit.isFailure(rollback));
        const error = Exit.isFailure(rollback) ? Cause.squash(rollback.cause) : undefined;
        assert.equal(
          (error as { _tag?: string } | undefined)?._tag,
          "ProviderAdapterProtocolError",
        );
      } else {
        assert.isTrue(Exit.isSuccess(rollback));
      }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  const steerInboxId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
  const reconnectAfterFirstReply = (read: boolean): ReadonlyArray<ProviderReplayEntry> => [
    { type: "runtime_exit", status: "success" },
    out("event.subscribe"),
    out("session.active"),
    replyData("session.active", {}),
    out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
    reply("message.list", {
      data: [
        ...(read
          ? [{ id: steerInboxId, time: { created: 4 }, type: "user", text: "Also say STEERED." }]
          : []),
        { id: "msg_first_idle", time: { created: 3 }, type: "idle", outcome: "succeeded" },
        { id: PROMPT_ID, time: { created: 1 }, type: "user", text: "hi" },
      ],
      cursor: {},
    }),
    // A later cancellation must not turn the old execution's success into an answer.
    ...(read
      ? []
      : [event("session.inbox.cancelled", { sessionID: SESSION, inboxID: steerInboxId })]),
  ];
  it.effect.each([
    {
      until: "the same server cancels it after a dropped stream",
      sameServer: true,
      wire: reconnectAfterFirstReply(false),
      terminal: "completed",
      settled: [{ status: "cancelled" }],
    },
    {
      until: "the server exits after reading the steer but before answering",
      wire: reconnectAfterFirstReply(true),
      terminal: "interrupted",
      settled: [{ status: "completed", atPromptStart: true }],
    },
    {
      until: "the server exits before reading the steer after the first reply",
      wire: reconnectAfterFirstReply(false),
      terminal: "interrupted",
      settled: [],
    },
    {
      until: "OpenCode reads it",
      wire: [
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerInboxId }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ],
      terminal: "completed",
      settled: [{ status: "completed", atPromptStart: true }],
    },
    {
      // OpenCode answers it in an execution of its own, so it is not sent again.
      until: "the turn fails",
      wire: [
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { type: "provider.invalid-request", message: "bad request" },
        }),
      ],
      terminal: "failed",
      settled: [{ status: "completed", unconfirmed: true }],
    },
    {
      // Left unread, so the chat queues it again.
      until: "its server dies",
      wire: [
        { type: "runtime_exit", status: "success" } as const,
        out("event.subscribe"),
        out("session.active"),
        replyData("session.active", {}),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", { data: [], cursor: {} }),
      ],
      terminal: "failed",
      settled: [],
    },
  ] as const)("reports a steer unread until $until", (row) =>
    Effect.gen(function* () {
      const { wire, terminal, settled } = row;
      const gate = makeProviderReplayGate(["after-steer"]);
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          out("session.prompt", { sessionID: SESSION, id: steerInboxId, delivery: "steer" }),
          replyData("session.prompt", {
            id: steerInboxId,
            sessionID: SESSION,
            time: { created: 1790656601500 },
            type: "user",
            payload: { text: "Also say STEERED." },
            delivery: "steer",
          }),
          event("session.usage.updated", { sessionID: SESSION }, "after-steer"),
          ...wire,
        ],
        { replayGate: gate, ...("sameServer" in row ? { processExit: Effect.never } : {}) },
      );
      const collected = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const messageId = MessageId.make("message:opencode2-adapter:steer");
      const runId = RunId.make("run:opencode2-adapter");
      yield* runtime.steerTurn({
        threadId,
        runId,
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        message: { ...turnInput(thread).message, messageId, text: "Also say STEERED." },
      });
      gate.release("after-steer");
      const events = yield* Fiber.join(collected);
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: terminal });
      assert.deepEqual(
        events.filter((event) => event.type === "steer.updated"),
        [{ status: "pending" }, ...settled].map((report) => ({
          type: "steer.updated" as const,
          driver: OPENCODE_PROVIDER,
          threadId,
          runId,
          messageId,
          ...report,
        })),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("takes back a stranded steer again when its first cancel failed", () =>
    Effect.gen(function* () {
      const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
      const cancelOut = out("session.inbox.cancel", { sessionID: SESSION, inboxID: steerId });
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        out("session.prompt", {
          sessionID: SESSION,
          id: steerId,
          text: "<any>",
          delivery: "steer",
        }),
        replyData("session.prompt", {
          id: steerId,
          sessionID: SESSION,
          time: { created: 1790656601500 },
          type: "user",
          payload: { text: "Also say STEERED." },
          delivery: "steer",
        }),
        // Stopped before the steer was read: it stays in OpenCode's inbox.
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        event("session.execution.interrupted", { sessionID: SESSION }),
        // The next turn's cancel fails, so the turn after it tries again.
        cancelOut,
        reply("session.inbox.cancel", {
          status: 500,
          body: { _tag: "UnknownError", message: "busy" },
        }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        cancelOut,
        reply("session.inbox.cancel", null),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const seen: Array<string> = [];
      const ended = yield* Deferred.make<void>();
      const nextEnded = yield* Deferred.make<void>();
      // One consumer reads every terminal; a second reader would race it for the queue.
      const thirdEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (event.type !== "turn.terminal") return;
            seen.push(event.status);
            if (seen.length === 1) yield* Deferred.succeed(ended, undefined);
            if (seen.length === 2) yield* Deferred.succeed(nextEnded, undefined);
            if (seen.length === 3) yield* Deferred.succeed(thirdEnded, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.steerTurn({
        threadId,
        runId: RunId.make("run:opencode2-adapter"),
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        message: {
          ...turnInput(thread).message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "Also say STEERED.",
        },
      });
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
      });
      yield* Deferred.await(ended);
      yield* runtime.startTurn(secondTurn(thread));
      yield* Deferred.await(nextEnded);
      yield* runtime.startTurn({
        ...secondTurn(thread),
        runId: RunId.make("run:opencode2-adapter:3"),
        runOrdinal: 3,
        providerTurnOrdinal: 3,
        attemptId: RunAttemptId.make("attempt:opencode2-adapter:3"),
      });
      yield* Deferred.await(thirdEnded);
    }).pipe(Effect.scoped),
  );

  it.effect("hands back a steer as unsupported when the turn is no longer active", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([]);
      const error = yield* runtime
        .steerTurn({
          threadId,
          runId: RunId.make("run:opencode2-adapter"),
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          message: {
            ...turnInput(thread).message,
            messageId: MessageId.make("message:opencode2-adapter:steer-inactive"),
            text: "Try this next",
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterSteerRunUnsupportedError");
    }).pipe(Effect.scoped),
  );

  // OpenCode answers nothing for an id it already holds, and run ordinals start again from the
  // restored database's, so the id has to name the message too.
  it.effect("prompts under a new id when a restored database repeats a run", () =>
    Effect.gen(function* () {
      const prompted = [
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ];
      const prompts: Array<{ readonly id?: unknown }> = [];
      const { runtime, thread } = yield* resumed([...prompted, ...prompted], {
        onPrompt: (input) => prompts.push(input as { readonly id?: unknown }),
      });
      const turnIds: Array<string | null | undefined> = [];
      for (const name of ["before", "after"]) {
        const input = turnInput(thread);
        const ended = yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_turn.updated" && event.providerTurn.status === "running")
                turnIds.push(event.providerTurn.nativeTurnRef?.nativeId);
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn({
          ...input,
          message: { ...input.message, messageId: MessageId.make(`message:${name}`) },
        });
        yield* Fiber.join(ended);
      }
      assert.lengthOf(prompts, 2);
      assert.notEqual(prompts[0]?.id, prompts[1]?.id);
      // Undo and forks cut at the stored id, so it is the one OpenCode was sent.
      assert.deepEqual(
        [...new Set(turnIds)],
        prompts.map(({ id }) => id as string),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reverts OpenCode at the prompt of the first turn a rollback cuts", () =>
    Effect.gen(function* () {
      const kept = promptIdOf("attempt:opencode2-adapter");
      const dropped = promptIdOf("attempt:opencode2-adapter:2");
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("message.list", "<any>"),
        reply("message.list", {
          data: [
            { id: dropped, time: { created: 2 }, text: "second", type: "user" },
            { id: kept, time: { created: 1 }, text: "first", type: "user" },
          ],
          cursor: {},
        }),
        out("session.revert.stage", { sessionID: SESSION, messageID: dropped, files: false }),
        replyData("session.revert.stage", { messageID: dropped, files: [] }),
        out("session.revert.commit", { sessionID: SESSION }),
        reply("session.revert.commit", null),
        out("message.list", "<any>"),
        reply("message.list", {
          data: [{ id: kept, time: { created: 1 }, text: "first", type: "user" }],
          cursor: {},
        }),
      ]);
      const turns: Array<OrchestrationV2ProviderTurn> = [];
      const bothEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (event.type === "provider_turn.updated" && event.providerTurn.status !== "running") {
              turns.push(event.providerTurn);
              if (turns.length === 2) yield* Deferred.succeed(bothEnded, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Effect.gen(function* () {
        while (turns.length === 0) yield* Effect.yieldNow;
      });
      yield* runtime.startTurn(secondTurn(thread));
      yield* Deferred.await(bothEnded);
      const [first, second] = turns;
      yield* runtime.rollbackThread({
        providerThread: thread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:first"),
          appRunOrdinal: 1,
          providerTurn: first!,
        },
        providerThreadTurns: [first!, second!],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("starts a turn sent during a rollback only once the cut is made", () =>
    Effect.gen(function* () {
      const prompted = `msg_t3_turn_${SESSION}:attempt:earlier`;
      // The replay is strictly ordered: a prompt sent while the rollback still
      // reads or cuts the history fails it.
      const { runtime, thread } = yield* resumed([
        out("message.list", "<any>"),
        reply("message.list", {
          data: [{ id: prompted, time: { created: 1 }, text: "earlier", type: "user" }],
          cursor: {},
        }),
        out("session.revert.stage", { sessionID: SESSION, messageID: prompted, files: false }),
        replyData("session.revert.stage", { messageID: prompted, files: [] }),
        out("session.revert.commit", { sessionID: SESSION }),
        reply("session.revert.commit", null),
        out("message.list", "<any>"),
        reply("message.list", { data: [], cursor: {} }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const now = yield* DateTime.now;
      const earlier = {
        id: ProviderTurnId.make("provider-turn:earlier"),
        providerThreadId: thread.id,
        nodeId: NodeId.make("node:earlier"),
        runAttemptId: RunAttemptId.make("attempt:earlier"),
        nativeTurnRef: { driver: OPENCODE_PROVIDER, nativeId: prompted, strength: "weak" as const },
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [earlier],
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* runtime.startTurn({ ...turnInput(thread), providerTurnOrdinal: 1 });
      yield* Fiber.join(rollback);
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["refuses to roll back a session not loaded yet while the server runs it", true],
    ["reverts a session not loaded yet at the first recorded turn after the target", false],
  ] as const)("%s", ([, running]) =>
    Effect.gen(function* () {
      const first = `msg_t3_turn_${SESSION}:attempt:first`;
      const second = `msg_t3_turn_${SESSION}:attempt:second`;
      // A runtime that never loaded the session, as after a T3 restart
      // against a server that kept running.
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("session.active"),
        reply("session.active", { data: running ? { [SESSION]: { type: "running" } } : {} }),
        ...(running
          ? []
          : [
              out("session.get", { sessionID: SESSION }),
              replyData("session.get", sessionInfo()),
              ...noOpenRequests,
              out("message.list", "<any>"),
              reply("message.list", {
                data: [
                  { id: second, time: { created: 2 }, text: "second", type: "user" },
                  { id: first, time: { created: 1 }, text: "first", type: "user" },
                ],
                cursor: {},
              }),
              out("session.revert.stage", {
                sessionID: SESSION,
                messageID: second,
                files: false,
              }),
              replyData("session.revert.stage", { messageID: second, files: [] }),
              out("session.revert.commit", { sessionID: SESSION }),
              reply("session.revert.commit", null),
              out("message.list", "<any>"),
              reply("message.list", {
                data: [{ id: first, time: { created: 1 }, text: "first", type: "user" }],
                cursor: {},
              }),
            ]),
      ]);
      const thread = providerThread(yield* DateTime.now);
      const now = yield* DateTime.now;
      const recorded = (key: string, ordinal: number, nativeId: string) => ({
        id: ProviderTurnId.make(`provider-turn:${key}`),
        providerThreadId: thread.id,
        nodeId: NodeId.make(`node:${key}`),
        runAttemptId: RunAttemptId.make(`attempt:${key}`),
        nativeTurnRef: { driver: OPENCODE_PROVIDER, nativeId, strength: "weak" as const },
        ordinal,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      });
      const kept = recorded("first", 1, first);
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint:first"),
            appRunOrdinal: 1,
            providerTurn: kept,
          },
          providerThreadTurns: [kept, recorded("second", 2, second)],
        })
        .pipe(Effect.exit);
      if (running) {
        const error = Exit.isFailure(rollback) ? Cause.squash(rollback.cause) : undefined;
        assert.equal(
          (error as { _tag?: string } | undefined)?._tag,
          "ProviderAdapterProtocolError",
        );
      } else {
        assert.isTrue(Exit.isSuccess(rollback));
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to fork a session while OpenCode runs a follow-up on it", () =>
    Effect.gen(function* () {
      // OpenCode starts the thread's session on its own (a background
      // subagent's report). The replay fails on a fork request.
      const offered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        event("session.execution.started", { sessionID: SESSION }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      yield* Deferred.await(offered);
      const refused = yield* runtime
        .forkThread({
          sourceProviderThread: thread,
          targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ProviderAdapterProtocolError");
    }).pipe(Effect.scoped),
  );

  it.effect("asks the server before forking a session this runtime has not loaded", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("session.active"),
        reply("session.active", { data: { [SESSION]: { type: "running" } } }),
      ]);
      const refused = yield* runtime
        .forkThread({
          sourceProviderThread: providerThread(yield* DateTime.now),
          targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ProviderAdapterProtocolError");
    }).pipe(Effect.scoped),
  );

  it.effect("lets the next turn start when a rollback's stage never answers", () =>
    Effect.gen(function* () {
      const prompted = `msg_t3_turn_${SESSION}:attempt:earlier`;
      const { runtime, thread } = yield* resumed([
        out("message.list", "<any>"),
        reply("message.list", {
          data: [{ id: prompted, time: { created: 1 }, text: "earlier", type: "user" }],
          cursor: {},
        }),
        out("session.revert.stage", { sessionID: SESSION, messageID: prompted, files: false }),
        reply("session.revert.stage", "<hang>"),
        // The stalled stage is cleared, which runs its empty execution.
        out("session.revert.clear", { sessionID: SESSION }),
        reply("session.revert.clear", null),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]);
      const now = yield* DateTime.now;
      const earlier = {
        id: ProviderTurnId.make("provider-turn:earlier"),
        providerThreadId: thread.id,
        nodeId: NodeId.make("node:earlier"),
        runAttemptId: RunAttemptId.make("attempt:earlier"),
        nativeTurnRef: { driver: OPENCODE_PROVIDER, nativeId: prompted, strength: "weak" as const },
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [earlier],
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(rollback)));
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("refuses to fork a session while its turn runs", () =>
    Effect.gen(function* () {
      // The replay fails on a fork request: only the running turn's prompt is expected.
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
      ]);
      yield* runtime.startTurn(turnInput(thread));
      const refused = yield* runtime
        .forkThread({
          sourceProviderThread: thread,
          targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ProviderAdapterProtocolError");
    }).pipe(Effect.scoped),
  );

  it.effect("forks a stopped session whose interrupted event never arrived", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        out("session.interrupt", { sessionID: SESSION }),
        reply("session.interrupt", { interrupted: true }),
        out("session.active"),
        reply("session.active", { data: {} }),
        out("session.fork", { sessionID: SESSION }),
        replyData("session.fork", sessionInfo({ id: FORK })),
        out("session.update", { sessionID: FORK, permissions: "<any>" }),
        reply("session.update", null),
        out("session.active"),
        reply("session.active", { data: {} }),
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.interrupted", { sessionID: SESSION }),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { type: "provider", message: "second turn failed" },
        }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
      });
      const forked = yield* runtime.forkThread({
        sourceProviderThread: thread,
        targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
      });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
      // The lost end arriving late must not finish the source's next turn.
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "interrupted");
      assert.equal(second?.failure?.message, "second turn failed");
    }).pipe(Effect.scoped),
  );

  it.effect.each(["still running", "restarted during the check"] as const)(
    "refuses to fork a stopped session (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          out("session.active"),
          ...(scenario === "still running"
            ? [reply("session.active", { data: { [SESSION]: { type: "running" } } })]
            : [
                event("session.execution.started", { sessionID: SESSION }),
                // The model list request proves the stream processed the new start
                // before the stale idle response arrived over HTTP.
                modelUpdated(WORK),
                ...directoryModels(WORK),
                reply("session.active", { data: {} }),
              ]),
        ]);
        yield* runtime.startTurn(turnInput(thread));
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        });
        const refused = yield* runtime
          .forkThread({
            sourceProviderThread: thread,
            targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ProviderAdapterProtocolError");
        assert.include(refused.message, "while it is still working");
      }).pipe(Effect.scoped),
  );

  it.effect("moves a fork into its target thread's worktree before the first prompt", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const target = "/work/opencode2-fork-target";
      const { runtime, thread } = yield* resumed([
        out("session.fork", { sessionID: SESSION }),
        replyData("session.fork", sessionInfo({ id: FORK })),
        // The fork's T3 MCP server is the target thread's.
        out("session.update", {
          sessionID: FORK,
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "t3-code-*", resource: "*", effect: "deny" },
            { action: "t3-code-thread_opencode2-adapter_fork_*", resource: "*", effect: "allow" },
            { action: "t3u-*", resource: "*", effect: "deny" },
          ],
        }),
        reply("session.update", null),
        // OpenCode makes the fork where its source runs; the target thread runs elsewhere.
        out("session.move", { sessionID: FORK, directory: target }),
        reply("session.move", null),
      ]);
      const forked = yield* runtime.forkThread({
        sourceProviderThread: thread,
        targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
        runtimePolicy: { ...policy(), cwd: target },
      });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }).pipe(Effect.scoped),
  );

  /**
   * A turn launches a background subagent; its report wakes the session into
   * a continuation turn. Then `after` runs (a fork or a rollback to the first
   * turn), which must cut before the report the continuation answers.
   */
  const continued = (after: ReadonlyArray<ProviderReplayEntry>) =>
    Effect.gen(function* () {
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.inbox.enqueued", {
          inboxID: "msg_report",
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: CONTINUED_REPORT,
              description: "Sleep",
              metadata: {
                source: "subagent",
                childID: CHILD,
                agent: "General",
                state: "completed",
              },
            },
            delivery: "steer",
          },
        }),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_followup",
          ordinal: 0,
          text: "CHILD_OK",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        ...after,
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.never,
        }),
      );
      const turns: Array<OrchestrationV2ProviderTurn> = [];
      const bothEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (event.type === "provider_turn.updated" && event.providerTurn.status !== "running") {
              turns.push(event.providerTurn);
              if (turns.length === 2) yield* Deferred.succeed(bothEnded, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Effect.gen(function* () {
        while (offers.length === 0) yield* Effect.yieldNow;
      }).pipe(Effect.timeout("30 seconds"), Effect.orDie);
      yield* runtime.startTurn(continuationTurn(thread, offers[0]!));
      yield* Deferred.await(bothEnded);
      const [first, second] = turns;
      return { runtime, thread, first: first!, second: second! };
    });
  const CONTINUED_PROMPT = `msg_t3_turn_${SESSION}:attempt:attempt:opencode2-adapter`;
  const CONTINUED_REPORT = `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`;
  const continuedHistory = {
    data: [
      { id: "msg_report", time: { created: 2 }, text: CONTINUED_REPORT, type: "synthetic" },
      { id: CONTINUED_PROMPT, time: { created: 1 }, text: "hi", type: "user" },
    ],
    cursor: {},
  };

  it.effect("forks before a continuation's report, so the fork leaves out its answer", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const { runtime, thread, first, second } = yield* continued([
        out("message.list", "<any>"),
        reply("message.list", continuedHistory),
        // The replay fails on a fork without this cut.
        out("session.fork", { sessionID: SESSION, before: "msg_report" }),
        replyData("session.fork", sessionInfo({ id: FORK })),
        out("session.update", { sessionID: FORK, permissions: "<any>" }),
        reply("session.update", null),
      ]);
      const forked = yield* runtime.forkThread({
        sourceProviderThread: thread,
        targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
        providerTurnId: first.id,
        sourceProviderTurns: [first, second],
      });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }).pipe(Effect.scoped),
  );

  it.effect("rolls back before a continuation's report, so its answer leaves the history", () =>
    Effect.gen(function* () {
      const { runtime, thread, first, second } = yield* continued([
        out("message.list", "<any>"),
        reply("message.list", continuedHistory),
        // The replay fails on a rollback that makes no cut here.
        out("session.revert.stage", { sessionID: SESSION, messageID: "msg_report", files: false }),
        replyData("session.revert.stage", { messageID: "msg_report", files: [] }),
        out("session.revert.commit", { sessionID: SESSION }),
        reply("session.revert.commit", null),
        out("message.list", "<any>"),
        reply("message.list", { data: [continuedHistory.data[1]], cursor: {} }),
      ]);
      yield* runtime.rollbackThread({
        providerThread: thread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:first"),
          appRunOrdinal: 1,
          providerTurn: first,
        },
        providerThreadTurns: [first, second],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a subagent a stopped background reply started off the next turn", () =>
    Effect.gen(function* () {
      const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
      const SPAWNED = "ses_f1485c529ffeDDDDDDDDDDDDDD";
      const NESTED = "ses_f1485c529ffeNNNNNNNNNNNNNN";
      const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
      const spawn = { sessionID: SESSION, assistantMessageID: "msg_reply", id: "call-spawn" };
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const gate = makeProviderReplayGate(["settled"]);
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          // The same turn starts a second background subagent, which runs on.
          event("session.tool.input.started", { ...toolB, name: "subagent" }),
          event("session.tool.called", {
            ...toolB,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep", background: true },
            executed: false,
          }),
          event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
          ...childInstructions(CHILD_B),
          event("session.tool.progress", {
            ...toolB,
            metadata: { sessionID: CHILD_B, status: "running" },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          event("session.execution.started", { sessionID: CHILD_B }),
          // The first subagent's report wakes the parent into a reply T3 holds
          // for its continuation.
          event("session.execution.succeeded", { sessionID: CHILD }),
          event("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: CHILD,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          // The reply starts a background subagent of its own, named only by
          // the reply's held events.
          event("session.tool.input.started", { ...spawn, name: "subagent" }),
          event("session.tool.called", {
            ...spawn,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep", background: true },
            executed: false,
          }),
          event("session.created", { ...childCreated(SPAWNED), sessionID: SPAWNED }),
          ...childInstructions(SPAWNED),
          event("session.tool.progress", {
            ...spawn,
            metadata: { sessionID: SPAWNED, status: "running" },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          // The second subagent's text, shown live, marks that the reply has ended.
          event("session.text.ended", {
            sessionID: CHILD_B,
            assistantMessageID: "msg_child_b",
            ordinal: 0,
            text: "B_WORKING",
          }),
          // The user's Stop stops the second subagent and drops the held reply.
          out("session.interrupt", { sessionID: CHILD_B }),
          reply("session.interrupt", { interrupted: true }),
          event("session.execution.interrupted", { sessionID: CHILD_B }),
          // The subagent only the dropped reply named is stopped too; that Stop
          // fails, so it runs on.
          out("session.interrupt", { sessionID: SPAWNED }),
          reply("session.interrupt", {
            status: 500,
            body: { _tag: "UnknownError", message: "interrupt failed" },
          }),
          // An unrelated prompt runs while that subagent, and a subagent it
          // starts, ask for permissions, which no turn shows: they are refused.
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("permission.asked", { ...shellAsk.data, id: "per_spawned", sessionID: SPAWNED }),
          out("permission.reply", {
            sessionID: SPAWNED,
            requestID: "per_spawned",
            decision: "reject",
          }),
          reply("permission.reply", null),
          event("session.created", {
            ...childCreated(NESTED),
            sessionID: NESTED,
            parentID: SPAWNED,
          }),
          event("permission.asked", { ...shellAsk.data, id: "per_nested", sessionID: NESTED }),
          out("permission.reply", {
            sessionID: NESTED,
            requestID: "per_nested",
            decision: "reject",
          }),
          reply("permission.reply", null),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_unrelated",
            ordinal: 0,
            text: "UNRELATED",
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          // The next Stop tries the subagent again, and the one it started, and reaches both.
          out("session.interrupt", { sessionID: SPAWNED }),
          reply("session.interrupt", { interrupted: true }),
          out("session.interrupt", { sessionID: NESTED }),
          reply("session.interrupt", { interrupted: true }),
          // OpenCode reports the stopped subagent to the thread's session and
          // wakes it; that execution answers no turn, so it is stopped and no
          // continuation is offered for it.
          event("session.execution.interrupted", { sessionID: SPAWNED }),
          event("session.inbox.enqueued", {
            inboxID: "msg_report_spawned",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${SPAWNED}" state="cancelled" description="Sleep">\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: SPAWNED,
                  agent: "General",
                  state: "cancelled",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          event("session.execution.interrupted", { sessionID: SESSION }, "settled"),
        ],
        { replayGate: gate },
      ).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.never,
        }),
      );
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const replyEnded = yield* Deferred.make<void>();
      const bothEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            collected.push(event);
            if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") {
              if (event.turnItem.text === "B_WORKING")
                yield* Deferred.succeed(replyEnded, undefined);
            }
            if (collected.filter((entry) => entry.type === "turn.terminal").length === 2) {
              yield* Deferred.succeed(bothEnded, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(replyEnded);
      assert.lengthOf(offers, 1);
      // The user stops the thread before the reply's continuation runs.
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* runtime.startTurn({ ...secondTurn(thread), appThread: withLineage(thread).appThread });
      yield* Deferred.await(bothEnded);
      // A later Stop reaches both subagents; once stopped they are not tried
      // again (the replay fails on any further request).
      for (let stops = 0; stops < 2; stops++) {
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          requestRuntimeRestart: true,
        });
      }
      // The stopped subagent's report wakes nothing T3 runs.
      yield* Effect.promise(() => gate.waitForReached("settled"));
      gate.release("settled");
      assert.lengthOf(offers, 1);
      // The unrelated turn shows no request it never made.
      assert.deepEqual(
        collected.flatMap((event) =>
          event.type === "runtime_request.updated"
            ? [`${event.runtimeRequest.nativeRequestRef?.nativeId}:${event.runtimeRequest.status}`]
            : [],
        ),
        [],
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps every subagent a stopped background reply's subagent started off the next turn",
    () =>
      Effect.gen(function* () {
        const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
        const SPAWNED = "ses_f1485c529ffeDDDDDDDDDDDDDD";
        const NESTED = "ses_f1485c529ffeNNNNNNNNNNNNNN";
        const DEEP = "ses_f1485c529ffeEEEEEEEEEEEEEE";
        const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
        const spawn = { sessionID: SESSION, assistantMessageID: "msg_reply", id: "call-spawn" };
        const { runtime, thread } = yield* resumed([
          ...backgroundLaunch(CHILD),
          // The same turn starts a second background subagent, which runs on.
          event("session.tool.input.started", { ...toolB, name: "subagent" }),
          event("session.tool.called", {
            ...toolB,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep", background: true },
            executed: false,
          }),
          event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
          ...childInstructions(CHILD_B),
          event("session.tool.progress", {
            ...toolB,
            metadata: { sessionID: CHILD_B, status: "running" },
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          event("session.execution.started", { sessionID: CHILD_B }),
          // The first subagent's report wakes the parent into a reply T3 holds.
          event("session.execution.succeeded", { sessionID: CHILD }),
          event("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`,
                description: "Sleep",
                metadata: {
                  source: "subagent",
                  childID: CHILD,
                  agent: "General",
                  state: "completed",
                },
              },
              delivery: "steer",
            },
          }),
          event("session.execution.started", { sessionID: SESSION }),
          // The held reply starts a subagent, which starts one, which starts another.
          event("session.tool.input.started", { ...spawn, name: "subagent" }),
          event("session.tool.called", {
            ...spawn,
            name: "subagent",
            input: { description: "Sleep", prompt: "sleep", background: true },
            executed: false,
          }),
          event("session.created", { ...childCreated(SPAWNED), sessionID: SPAWNED }),
          ...childInstructions(SPAWNED),
          event("session.tool.progress", {
            ...spawn,
            metadata: { sessionID: SPAWNED, status: "running" },
          }),
          event("session.created", {
            ...childCreated(NESTED),
            sessionID: NESTED,
            parentID: SPAWNED,
          }),
          ...childInstructions(NESTED),
          event("session.created", { ...childCreated(DEEP), sessionID: DEEP, parentID: NESTED }),
          ...childInstructions(DEEP),
          event("session.execution.succeeded", { sessionID: SESSION }),
          // The second subagent's text, shown live, marks that the reply has ended.
          event("session.text.ended", {
            sessionID: CHILD_B,
            assistantMessageID: "msg_child_b",
            ordinal: 0,
            text: "B_WORKING",
          }),
          // The user's Stop stops the second subagent and drops the held reply,
          // then each subagent under the reply, the deepest of which runs on.
          out("session.interrupt", { sessionID: CHILD_B }),
          reply("session.interrupt", { interrupted: true }),
          event("session.execution.interrupted", { sessionID: CHILD_B }),
          out("session.interrupt", { sessionID: SPAWNED }),
          reply("session.interrupt", { interrupted: true }),
          out("session.interrupt", { sessionID: NESTED }),
          reply("session.interrupt", { interrupted: true }),
          out("session.interrupt", { sessionID: DEEP }),
          reply("session.interrupt", {
            status: 500,
            body: { _tag: "UnknownError", message: "interrupt failed" },
          }),
          // An unrelated prompt runs while the deepest asks for a permission,
          // which no turn shows: it is refused.
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("permission.asked", { ...shellAsk.data, id: "per_deep", sessionID: DEEP }),
          out("permission.reply", { sessionID: DEEP, requestID: "per_deep", decision: "reject" }),
          reply("permission.reply", null),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const replyEnded = yield* Deferred.make<void>();
        const bothEnded = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              collected.push(event);
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === "B_WORKING"
              ) {
                yield* Deferred.succeed(replyEnded, undefined);
              }
              if (collected.filter((entry) => entry.type === "turn.terminal").length === 2) {
                yield* Deferred.succeed(bothEnded, undefined);
              }
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(replyEnded);
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* runtime.startTurn({
          ...secondTurn(thread),
          appThread: withLineage(thread).appThread,
        });
        yield* Deferred.await(bothEnded);
        // The unrelated turn shows no request it never made.
        assert.deepEqual(
          collected.flatMap((event) =>
            event.type === "runtime_request.updated"
              ? [
                  `${event.runtimeRequest.nativeRequestRef?.nativeId}:${event.runtimeRequest.status}`,
                ]
              : [],
          ),
          [],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("ends a continuation while a skipped reply's subagent does not answer its Stop", () =>
    Effect.gen(function* () {
      const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
      const SPAWNED = "ses_f1485c529ffeDDDDDDDDDDDDDD";
      const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
      const spawn = { sessionID: SESSION, assistantMessageID: "msg_reply_a", id: "call-spawn" };
      const report = (inboxID: string, child: string) =>
        event("session.inbox.enqueued", {
          inboxID,
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: `<subagent sessionID="${child}" state="completed" description="Sleep">\nOK\n</subagent>`,
              description: "Sleep",
              metadata: {
                source: "subagent",
                childID: child,
                agent: "General",
                state: "completed",
              },
            },
            delivery: "steer",
          },
        });
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const bothOffered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.tool.input.started", { ...toolB, name: "subagent" }),
        event("session.tool.called", {
          ...toolB,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
        ...childInstructions(CHILD_B),
        event("session.tool.progress", {
          ...toolB,
          metadata: { sessionID: CHILD_B, status: "running" },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // Reply A starts a subagent of its own, named only by its held events.
        event("session.execution.succeeded", { sessionID: CHILD }),
        report("msg_report_a", CHILD),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...spawn, name: "subagent" }),
        event("session.tool.called", {
          ...spawn,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(SPAWNED), sessionID: SPAWNED }),
        ...childInstructions(SPAWNED),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: CHILD_B }),
        report("msg_report_b", CHILD_B),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_reply_b",
          ordinal: 0,
          text: "REPLY_B",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // B's continuation skips reply A and stops its subagent, which never answers.
        out("session.interrupt", { sessionID: SPAWNED }),
        reply("session.interrupt", "<hang>"),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) =>
            Effect.suspend(() =>
              offers.push(request) === 2
                ? Deferred.succeed(bothOffered, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          take: Effect.never,
        }),
      );
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(bothOffered);
      yield* runtime.startTurn(continuationTurn(thread, offers[1]!, "wake-b"));
      // B's reply replays and ends its turn while that Stop still waits.
      assert.deepEqual(
        [...(yield* Fiber.join(ended))].map((terminal) => terminal.status),
        ["completed", "completed"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("replays only its own background reply into a continuation turn", () =>
    Effect.gen(function* () {
      const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
      const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
      const report = (inboxID: string, child: string, text: string) =>
        event("session.inbox.enqueued", {
          inboxID,
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: `<subagent sessionID="${child}" state="completed" description="Sleep">\n${text}\n</subagent>`,
              description: "Sleep",
              metadata: {
                source: "subagent",
                childID: child,
                agent: "General",
                state: "completed",
              },
            },
            delivery: "steer",
          },
        });
      const reply = (assistantMessageID: string, text: string) =>
        event("session.text.ended", { sessionID: SESSION, assistantMessageID, ordinal: 0, text });
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const bothOffered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        // The same turn starts a second background subagent.
        event("session.tool.input.started", { ...toolB, name: "subagent" }),
        event("session.tool.called", {
          ...toolB,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
        ...childInstructions(CHILD_B),
        event("session.tool.progress", {
          ...toolB,
          metadata: { sessionID: CHILD_B, status: "running" },
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
        // Each subagent's report wakes the parent into a reply OpenCode runs on its own.
        event("session.execution.succeeded", { sessionID: CHILD }),
        report("msg_report_a", CHILD, "A_OK"),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report_a" }),
        reply("msg_reply_a", "REPLY_A"),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: CHILD_B }),
        report("msg_report_b", CHILD_B, "B_OK"),
        event("session.execution.started", { sessionID: SESSION }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report_b" }),
        reply("msg_reply_b", "REPLY_B"),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) =>
            Effect.suspend(() =>
              offers.push(request) === 2
                ? Deferred.succeed(bothOffered, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          take: Effect.never,
        }),
      );
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const ended = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            collected.push(event);
            if (collected.filter((entry) => entry.type === "turn.terminal").length === 2) {
              yield* Deferred.succeed(ended, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      yield* Deferred.await(bothOffered);
      // A's continuation was cancelled before it started; B's runs.
      yield* runtime.startTurn(continuationTurn(thread, offers[1]!, "wake-b"));
      yield* Deferred.await(ended);
      const continuationId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: OPENCODE_PROVIDER,
        nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter:wake-b`,
      });
      assert.deepEqual(
        collected.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.providerTurnId === continuationId
            ? [event.turnItem.text]
            : [],
        ),
        ["REPLY_B"],
      );
      // Nothing is left held for a continuation that will never run.
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
  );

  it.effect("shows a question asked while OpenCode wakes for a background reply", () =>
    Effect.gen(function* () {
      const OTHER = "ses_other00000000000000000000";
      const gate = makeProviderReplayGate(["continued"]);
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, thread } = yield* resumed(
        [
          out("session.get", { sessionID: OTHER }),
          replyData("session.get", sessionInfo({ id: OTHER })),
          out("permission.list", { sessionID: OTHER }),
          replyData("permission.list", []),
          out("session.form.list", { sessionID: OTHER }),
          replyData("session.form.list", []),
          ...backgroundLaunch(CHILD),
          event("session.execution.succeeded", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: CHILD }),
          childReport("msg_report", "CHILD_OK"),
          event("session.execution.started", { sessionID: SESSION }),
          event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
          event("form.created", { form: colorForm }),
          // Handled after the form, so its update proves the form reached the adapter.
          event("session.model.selected", {
            sessionID: OTHER,
            model: { providerID: "opencode", id: "big-pickle", variant: "none" },
          }),
          // Released once the continuation started, so its update follows the replay.
          event(
            "session.model.selected",
            {
              sessionID: OTHER,
              model: { providerID: "opencode", id: "big-pickle", variant: "thinking" },
            },
            "continued",
          ),
          out("session.form.reply", {
            sessionID: SESSION,
            formID: colorForm.id,
            answer: { q0: "Red" },
          }),
          reply("session.form.reply", null),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ],
        { replayGate: gate },
      ).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Deferred.succeed(offered, request).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      yield* runtime.resumeThread({
        providerThread: {
          ...thread,
          id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
          nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OTHER, strength: "strong" },
        },
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const formSeen = yield* Deferred.make<void>();
      const replayed = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const otherVariant = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.nativeThreadRef?.nativeId === OTHER
          ? event.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value
          : undefined;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            collected.push(event);
            if (otherVariant(event) === "none") yield* Deferred.succeed(formSeen, undefined);
            if (otherVariant(event) === "thinking") yield* Deferred.succeed(replayed, undefined);
            if (collected.filter((entry) => entry.type === "turn.terminal").length === 2) {
              yield* Deferred.succeed(ended, undefined);
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      const offer = yield* Deferred.await(offered);
      yield* Deferred.await(formSeen);
      yield* runtime.startTurn(continuationTurn(thread, offer));
      gate.release("continued");
      yield* Deferred.await(replayed);
      const requests = collected.flatMap((event) =>
        event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
          ? [event.runtimeRequest]
          : [],
      );
      assert.deepEqual(
        requests.map((request) => request.nativeRequestRef?.nativeId),
        [colorForm.id],
      );
      yield* runtime.respondToRuntimeRequest({
        requestId: requests[0]!.id,
        answers: { q0: "Red" },
      });
      yield* Deferred.await(ended);
      const last = collected.findLast((event) => event.type === "turn.terminal");
      assert.equal(last?.type === "turn.terminal" ? last.status : undefined, "completed");
    }).pipe(Effect.scoped),
  );

  // OpenCode reads a prompt sent into a running execution at its next step. One that is past its
  // last step ends, and OpenCode starts another execution for the prompt.
  it.effect.each(["before it is sent", "before OpenCode reads it"] as const)(
    "answers a message in its own turn when OpenCode's follow-up ends %s",
    (moment) =>
      Effect.gen(function* () {
        const greet = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        const promptId = promptIdOf("attempt:opencode2-adapter:3");
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const offered = yield* Deferred.make<void>();
        const followUpOver = yield* Deferred.make<void>();
        const followUpEnd = [
          event("session.execution.succeeded", { sessionID: SESSION }),
          // Handled after that end, so its update proves the end reached the adapter.
          event("session.model.selected", {
            sessionID: SESSION,
            model: { providerID: "opencode", id: "big-pickle", variant: "thinking" },
          }),
        ];
        const { runtime, thread } = yield* resumed(
          [
            ...backgroundLaunch(CHILD),
            event("session.execution.succeeded", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: CHILD }),
            childReport("msg_report", "CHILD_OK"),
            event("session.execution.started", { sessionID: SESSION }),
            event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
            // The turn looks its $skill up before it sends the prompt.
            out("skill.list", { "location[directory]": WORK }),
            ...(moment === "before it is sent" ? followUpEnd : []),
            reply("skill.list", { location: { directory: WORK }, data: [greet] }),
            out("session.prompt", { sessionID: SESSION, id: promptId, text: "<any>" }),
            ...(moment === "before it is sent" ? [] : followUpEnd),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            event("session.inbox.delivered", { sessionID: SESSION, inboxID: promptId }),
            event("session.text.ended", {
              sessionID: SESSION,
              assistantMessageID: "msg_hello",
              ordinal: 0,
              text: "HELLO",
            }),
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith(moment === "before it is sent" ? "/skill" : "/prompt") &&
              offers.length > 0
                ? Deferred.await(followUpOver)
                : Effect.void,
          },
        ).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) =>
              Effect.sync(() => void offers.push(request)).pipe(
                Effect.andThen(Deferred.succeed(offered, undefined)),
                Effect.asVoid,
              ),
            take: Effect.never,
          }),
        );
        const shown: Array<string> = [];
        const answered = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (
                event.type === "provider_thread.updated" &&
                event.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value ===
                  "thinking"
              ) {
                yield* Deferred.succeed(followUpOver, undefined);
              }
              if (event.type === "turn.terminal") {
                shown.push(`turn ${event.runOrdinal} ${event.status}`);
                if (event.runOrdinal === 3) yield* Deferred.succeed(answered, undefined);
              }
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message"
              ) {
                shown.push(`${event.turnItem.runId?.split(":").at(-1)} ${event.turnItem.text}`);
              }
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(withLineage(thread));
        yield* Deferred.await(offered);
        yield* runtime.startTurn({
          ...withLineage(thread),
          runId: RunId.make("run:opencode2-adapter:3"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
          attemptId: RunAttemptId.make("attempt:opencode2-adapter:3"),
          message: { ...turnInput(thread).message, text: "$greet me" },
        });
        yield* Deferred.await(answered);
        assert.deepEqual(shown, ["turn 1 completed", "3 HELLO", "turn 3 completed"]);
        assert.lengthOf(offers, 1);
      }).pipe(Effect.scoped),
  );

  it.effect("ends a follow-up turn a steer joined exactly once", () =>
    Effect.gen(function* () {
      const reportText = `<subagent sessionID="${CHILD}" state="completed" description="Sleep">\nCHILD_OK\n</subagent>`;
      const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.execution.succeeded", { sessionID: SESSION }),
        event("session.execution.succeeded", { sessionID: CHILD }),
        event("session.inbox.enqueued", {
          inboxID: "msg_report",
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: reportText,
              description: "Sleep",
              metadata: {
                source: "subagent",
                childID: CHILD,
                agent: "General",
                state: "completed",
              },
            },
            delivery: "steer",
          },
        }),
        // OpenCode starts the follow-up on its own; T3 holds it for its turn.
        event("session.execution.started", { sessionID: SESSION }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
        // The user steers into the follow-up turn; its execution reads the steer.
        out("session.prompt", {
          sessionID: SESSION,
          id: steerId,
          text: "<any>",
          delivery: "steer",
        }),
        replyData("session.prompt", {
          id: steerId,
          sessionID: SESSION,
          time: { created: 1790656601500 },
          type: "user",
          payload: { text: "Also say STEERED." },
          delivery: "steer",
        }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_followup",
          ordinal: 0,
          text: "CHILD_OK STEERED",
        }),
        event("session.execution.succeeded", { sessionID: SESSION }),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.never,
        }),
      );
      const terminals: Array<string> = [];
      const followUpEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.gen(function* () {
            if (event.type !== "turn.terminal") return;
            terminals.push(event.status);
            if (terminals.length === 2) yield* Deferred.succeed(followUpEnded, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(withLineage(thread));
      // The launching turn ends; then the held follow-up is offered and taken.
      yield* Effect.gen(function* () {
        while (offers.length === 0) yield* Effect.yieldNow;
      }).pipe(Effect.timeout("30 seconds"), Effect.orDie);
      const followUp = continuationTurn(thread, offers[0]!);
      yield* runtime.startTurn(followUp);
      const followUpTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: OPENCODE_PROVIDER,
        nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter:wake`,
      });
      yield* runtime.steerTurn({
        threadId,
        runId: followUp.runId,
        providerThread: thread,
        providerTurnId: followUpTurnId,
        message: {
          ...turnInput(thread).message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "Also say STEERED.",
        },
      });
      yield* Deferred.await(followUpEnded);
      // The launching turn and the steered follow-up end once each. The
      // replay has no frame after the follow-up's end, so a second end of the
      // follow-up (or another continuation) would show here or fail the replay.
      yield* Effect.yieldNow;
      assert.deepEqual(terminals, ["completed", "completed"]);
      assert.lengthOf(offers, 1);
    }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
  );
});

describe("OpenCode2 adapter server connection", () => {
  it.live("returns the server it reconnected to once the session closes", () =>
    Effect.gen(function* () {
      // A spawned server stops after it has no borrowers for a while, so a
      // session must not keep holding the connection it reconnected with.
      const borrowers = { current: 0 };
      yield* Effect.gen(function* () {
        yield* openCode2ReplayRuntime(
          [
            ...opening,
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            event("server.connected", {}),
          ],
          { borrowers },
        );
        // Reconnected: the dropped connection is returned and the new one is held.
        yield* Effect.sleep("200 millis");
        assert.equal(borrowers.current, 1);
      }).pipe(Effect.scoped);
      assert.equal(borrowers.current, 0);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

/** The provider turn the adapter derives for `turnInput`'s attempt. */
const providerTurnId = Effect.gen(function* () {
  const ids = yield* IdAllocator.IdAllocatorV2;
  return ids.derive.providerTurn({
    driver: OPENCODE_PROVIDER,
    nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter`,
  });
}).pipe(Effect.provide(IdAllocator.layer));

it.layer(McpProviderSessions.layer)("OpenCode reported model variants", (it) => {
  it.effect(
    "updates reported variants from selected-model and step events without duplicate updates",
    () =>
      Effect.gen(function* () {
        const model = { providerID: "opencode", id: "big-pickle", variant: "thinking" };
        const step = {
          sessionID: SESSION,
          assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
          agent: "build",
          model,
          started: 1,
        };
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.model.selected", { sessionID: SESSION, model }),
          event("session.step.started", step),
          event("session.step.started", { ...step, model: { ...model, variant: "none" } }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const collected = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const updates = (yield* Fiber.join(collected)).filter(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          updates.map(
            (event) => event.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value,
          ),
          ["default", "thinking", "none", "none"],
        );
      }).pipe(Effect.scoped),
  );
});
