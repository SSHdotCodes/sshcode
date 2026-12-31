import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MspError, ProtocolError } from "@muse-code/sdk";
import {
  MUSE_DEFAULT_MODEL,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import { MuseSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  registerBotInstructions,
  registerBotThreadCheck,
  SubagentsEnabled,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { museModelCapabilities } from "./modelCatalog.ts";
import type { MuseItem } from "./protocol.ts";
import type { MuseSdkHost, MuseSdkHostOptions } from "./sdk.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { UNREADABLE_OUTPUT } from "@t3tools/provider-core/server/failure";
import { makeMuseAdapterV2, type MuseAdapterV2Options } from "./adapter.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);
const MUSE_PROVIDER = ProviderDriverKind.make("muse");
const INSTANCE_ID = ProviderInstanceId.make("muse_work");
const THREAD_ID = ThreadId.make("thread-muse-test");
const MODEL = "muse-spark-1.3-contributor";
const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});
const modelSelection = (instanceId = INSTANCE_ID) => ({
  instanceId,
  model: MODEL,
  options: [{ id: "reasoningEffort", value: "max" }],
});

interface NativeCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly commandId?: string;
}

function pendingPromise<A>() {
  let resolve!: (value: A) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<A>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** SDK-shaped transport fake: registration deliberately returns void, as the SDK does. */
const makeFakeMuse = Effect.fnUntraced(function* (idPrefix = "native") {
  const requests = yield* Queue.unbounded<NativeCall>();
  const calls: NativeCall[] = [];
  const closed = pendingPromise<void>();
  const exited = pendingPromise<Awaited<MuseSdkHost["exited"]>>();
  let notify: Parameters<MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let protocolError: Parameters<MuseSdkHost["connection"]["onProtocolError"]>[0] = () => {};
  let sequence = 0;
  let sessionId = "";
  const closing = pendingPromise<void>();
  let closeCount = 0;
  let closeGate: Promise<void> | undefined;
  let onProcessExit: MuseSdkHostOptions["onProcessExit"];
  let history: MuseItem[] = [];
  const responses = new Map<
    string,
    Array<Promise<Record<string, unknown>> | Record<string, unknown> | Error>
  >();
  const respond = async (call: NativeCall): Promise<Record<string, unknown>> => {
    calls.push(call);
    Queue.offerUnsafe(requests, call);
    if (["session/start", "session/resume", "session/read"].includes(call.method)) {
      sessionId = String(call.params.sessionId);
    }
    const queued = responses.get(call.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    switch (call.method) {
      case "session/start":
      case "session/resume":
      case "session/read":
        sessionId = String(call.params.sessionId);
        return {
          session: { sessionId, modelId: MODEL, activeTurnId: null },
          history: { items: history },
        };
      case "turn/start":
      case "goal/set":
      case "goal/resume":
        return { turnId: call.commandId };
      case "turn/steer":
        return { turnId: call.params.expectedTurnId };
      case "session/compact":
        return { status: "accepted" };
      default:
        return {};
    }
  };
  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `${idPrefix}-${++sequence}`,
      command: (method, params, options) =>
        respond({
          method,
          params,
          ...(options?.commandId ? { commandId: options.commandId } : {}),
        }),
      request: (method, params = {}) => respond({ method, params }),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: (handler) => {
        protocolError = handler;
      },
      onServerRequest: () => {},
      closed: closed.promise,
    },
    initializeResult: { grantedCapabilities: [] },
    exited: exited.promise,
    close: async () => {
      closeCount += 1;
      closing.resolve();
      await closeGate;
      closed.resolve();
      exited.resolve({ code: 0, signal: null });
    },
  };
  return {
    host,
    calls,
    closeCount: () => closeCount,
    closing: closing.promise,
    observeProcessExit: (callback: MuseSdkHostOptions["onProcessExit"]) => {
      onProcessExit = callback;
    },
    exitProcess: (signal: NodeJS.Signals | null = null) =>
      Effect.sync(() => onProcessExit?.({ code: signal ? null : 1, signal })),
    /** What the SDK reports for a line it cannot read. */
    unreadable: (line: string) =>
      Effect.sync(() => protocolError(new ProtocolError("Failed to parse frame as JSON", line))),
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    /** `null` for a host whose output ends while its exit stays unknown. */
    disconnect: (exit: Awaited<MuseSdkHost["exited"]> | null = { code: 1, signal: null }) =>
      Effect.sync(() => {
        closed.resolve();
        if (exit !== null) exited.resolve(exit);
      }),
    setHistory: (items: MuseItem[]) => {
      history = items;
    },
    queueResponse: (
      method: string,
      result: Record<string, unknown> | Promise<Record<string, unknown>> | Error,
    ) => {
      responses.set(method, [...(responses.get(method) ?? []), result]);
    },
    emit: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => {
        notify({ jsonrpc: "2.0", method, params: { sessionId, ...params } });
      }),
    takeCall: Effect.fnUntraced(function* (method: string) {
      while (true) {
        const call = yield* Queue.take(requests);
        if (call.method === method) return call;
      }
    }),
  };
});

const makeHarness = Effect.fnUntraced(function* (
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  instanceId = INSTANCE_ID,
  initialNativeThreadId?: string,
  replacement?: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  existingProviderThread?: OrchestrationV2ProviderThread,
  policy = runtimePolicy,
  overrides: Pick<
    MuseAdapterV2Options,
    "createHost" | "nativeEventLogger" | "modelCatalog" | "continuationRequests"
  > = {},
) {
  let hostCount = 0;
  const adapter = yield* makeMuseAdapterV2({
    instanceId,
    settings: museSettings,
    environment: { PATH: "/fake/bin" },
    createHost: async (options) => {
      const selected = hostCount++ === 0 ? fake : (replacement ?? fake);
      selected.observeProcessExit(options.onProcessExit);
      return selected.host;
    },
    ...overrides,
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: ProviderSessionId.make(`session-${instanceId}`),
    modelSelection: modelSelection(instanceId),
    runtimePolicy: policy,
    ...(initialNativeThreadId ? { initialNativeThreadId } : {}),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const allEvents: ProviderAdapter.ProviderAdapterV2Event[] = [];
  const eventsEnded = yield* Deferred.make<Exit.Exit<void, Stream.Error<typeof runtime.events>>>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        allEvents.push(event);
        yield* Queue.offer(emitted, event);
      }),
    ),
    Effect.exit,
    Effect.flatMap((exit) => Deferred.succeed(eventsEnded, exit)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({
    threadId: THREAD_ID,
    modelSelection: modelSelection(instanceId),
    runtimePolicy: policy,
    ...(existingProviderThread ? { existingProviderThread } : {}),
  });
  const takeEvent = Effect.fnUntraced(function* <
    T extends ProviderAdapter.ProviderAdapterV2Event["type"],
  >(
    type: T,
    predicate: (
      event: Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>,
    ) => boolean = () => true,
  ) {
    while (true) {
      const event = yield* Queue.take(emitted);
      if (
        event.type === type &&
        predicate(event as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>)
      ) {
        return event as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>;
      }
    }
  });
  return { adapter, runtime, providerThread, takeEvent, allEvents, policy, eventsEnded };
});

const preallocatedProviderThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    id: ProviderThreadId.make("preallocated-muse-thread"),
    driver: MUSE_PROVIDER,
    providerInstanceId: INSTANCE_ID,
    providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  } satisfies OrchestrationV2ProviderThread;
});

const turnInput = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
  runOrdinal = 1,
  policy = runtimePolicy,
): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2TurnInput> {
  const now = yield* DateTime.now;
  const threadId = providerThread.appThreadId ?? THREAD_ID;
  const selection = modelSelection(providerThread.providerInstanceId);
  const appThread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project-muse-test"),
    title: "Muse test",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: providerThread.providerInstanceId,
    modelSelection: selection,
    runtimeMode: policy.runtimeMode,
    interactionMode: policy.interactionMode,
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
  };
  return {
    appThread,
    threadId,
    runId: RunId.make(`run-${runOrdinal}`),
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`attempt-${runOrdinal}`),
    rootNodeId: NodeId.make(`root-${runOrdinal}`),
    providerThread,
    message: {
      messageId: MessageId.make(`message-${runOrdinal}`),
      text: "Hello Muse",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: selection,
    runtimePolicy: policy,
  };
});

const startConversation = Effect.fnUntraced(function* (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  ordinal = 1,
) {
  yield* harness.runtime.startTurn(
    yield* turnInput(harness.providerThread, ordinal, harness.policy),
  );
  const call = yield* fake.takeCall("turn/start");
  const event = yield* harness.takeEvent(
    "provider_turn.updated",
    (event) => event.providerTurn.status === "running",
  );
  return { nativeId: call.commandId!, providerTurn: event.providerTurn };
});

/** What Muse reports once its model gets words sent into a running turn. */
const steerRead = (turnId: string, commandId: string | undefined) => ({
  item: {
    itemId: `read-${commandId}`,
    kind: "userMessage",
    revision: 1,
    status: "completed",
    steered: true,
    turnId,
    commandId,
  },
});

const approval = (turnId: string) => ({
  approvalId: "approval-1",
  turnId,
  currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
  availableChoices: [
    { choiceId: "once", label: "Allow once", decision: "approved", scope: "once" },
    { choiceId: "deny", label: "Deny", decision: "denied", scope: "once" },
  ],
  subject: { kind: "shell", command: "touch result.txt" },
});

describe("MuseAdapterV2", () => {
  it.effect("bootstraps runtime context once and restores it after compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      for (const ordinal of [1, 2]) {
        yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, ordinal));
        const call = yield* fake.takeCall("turn/start");
        assert.equal(JSON.stringify(call.params.input).includes("<runtime_info>"), ordinal === 1);
        yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 3));
      yield* fake.takeCall("session/compact");
      yield* fake.emit("item/completed", {
        item: {
          itemId: "compact-3",
          kind: "compaction",
          revision: 1,
          status: "completed",
          outcome: "compacted",
        },
      });
      yield* harness.takeEvent("turn.terminal");
      yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 4));
      const restarted = yield* fake.takeCall("turn/start");
      assert.include(JSON.stringify(restarted.params.input), "<runtime_info>");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps runtime context and the user's words apart once Muse joins the parts", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 1));
      const call = yield* fake.takeCall("turn/start");
      // Muse joins text parts in order with nothing between them.
      const joined = (call.params.input as ReadonlyArray<{ type: string; text?: string }>)
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      assert.match(joined, /<\/runtime_info>\n\nHello Muse$/);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Muse never answers a message with half an emoji, and the turn would end after 30 seconds.
  it.effect("sends a message that a limit cut through an emoji without the half character", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const input = yield* turnInput(harness.providerThread, 1);
      yield* harness.runtime.startTurn({
        ...input,
        message: { ...input.message, text: `whole \u{1F600}, cut ${"\u{1F600}".slice(0, 1)}` },
      });
      const sent = JSON.stringify((yield* fake.takeCall("turn/start")).params.input);
      assert.include(sent, "whole \u{1F600}, cut \uFFFD");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends T3's rules with its tools, once, and not to a session without them", () =>
    Effect.gen(function* () {
      const bare = yield* makeFakeMuse();
      const bareHarness = yield* makeHarness(bare);
      yield* bareHarness.runtime.startTurn(yield* turnInput(bareHarness.providerThread, 1));
      const without = JSON.stringify((yield* bare.takeCall("turn/start")).params.input);
      assert.notInclude(without, "<t3_code_orchestration_instructions>");
      assert.include(without, "<runtime_info>");

      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakeMuse();
      fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
      const harness = yield* makeHarness(fake);
      for (const ordinal of [1, 2]) {
        yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, ordinal));
        const call = yield* fake.takeCall("turn/start");
        const joined = (call.params.input as ReadonlyArray<{ type: string; text?: string }>)
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        if (ordinal === 1) {
          // The rules name the monitor tool; they come before the runtime note and the words.
          assert.match(
            joined,
            /^<t3_code_orchestration_instructions>[\s\S]*monitor_start[\s\S]*<\/t3_code_orchestration_instructions>\n\n<runtime_info>[\s\S]*<\/runtime_info>\n\nHello Muse$/,
          );
        } else {
          assert.notInclude(joined, "<t3_code_orchestration_instructions>");
        }
        yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("connects the thread's MCP credential on native start and resume", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session",
        providerInstanceId: INSTANCE_ID,
        tools: {
          disabledSkills: [],
          fingerprint: "fixture",
          servers: [
            { name: "docs", transport: { type: "stdio", command: "docs-mcp", args: [], env: [] } },
            {
              name: "remote",
              transport: { type: "http", url: "https://example.invalid/mcp", headers: [] },
            },
          ],
        },
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: true,
      });
      for (const nativeId of [undefined, "saved-native-session"]) {
        const fake = yield* makeFakeMuse();
        fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        yield* makeHarness(fake, INSTANCE_ID, nativeId);
        const call = yield* fake.takeCall(nativeId ? "session/resume" : "session/start");
        assert.deepStrictEqual(call.params.config, {
          mcpServers: {
            docs: { transport: "stdio", mode: "optional", command: "docs-mcp", args: [], env: {} },
            remote: {
              transport: "streamableHttp",
              mode: "optional",
              url: "https://example.invalid/mcp",
              headers: {},
            },
            "t3-code": {
              transport: "streamableHttp",
              mode: "optional",
              url: "http://127.0.0.1:43210/mcp",
              headers: { Authorization: "Bearer thread-scoped-test-token" },
            },
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("selects the runtime mode's permission profile on native start and resume", () =>
    Effect.gen(function* () {
      for (const [runtimeMode, profile, approvalMode] of [
        ["approval-required", ":ask-me", "promptUnmatched"],
        ["full-access", ":unrestricted", "allowAll"],
      ] as const) {
        const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...runtimePolicy,
          runtimeMode,
        });
        const fresh = yield* makeFakeMuse();
        yield* makeHarness(fresh, INSTANCE_ID, undefined, undefined, undefined, policy);
        const started = yield* fresh.takeCall("session/start");
        assert.strictEqual(started.params.permissionProfile, profile);
        assert.strictEqual(started.params.approvalMode, approvalMode);

        const saved = yield* makeFakeMuse();
        yield* makeHarness(saved, INSTANCE_ID, "saved-session", undefined, undefined, policy);
        const resumed = yield* saved.takeCall("session/resume");
        assert.strictEqual(resumed.params.permissionProfile, profile);
        const mode = yield* saved.takeCall("session/setApprovalMode");
        assert.strictEqual(mode.params.mode, approvalMode);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects a host without session MCP support before opening a native session", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: false,
      });
      const fake = yield* makeFakeMuse();
      const outcome = yield* makeHarness(fake).pipe(Effect.result);
      assert.strictEqual(outcome._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "session/start"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "starts fresh after recovery clears a native ref instead of reusing the startup hint",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const cleared = yield* preallocatedProviderThread();
        const harness = yield* makeHarness(
          fake,
          INSTANCE_ID,
          "failed-old-session",
          undefined,
          cleared,
        );
        const started = yield* fake.takeCall("session/start");
        assert.isFalse(fake.calls.some((call) => call.method === "session/resume"));
        assert.notStrictEqual(started.params.sessionId, "failed-old-session");
        assert.strictEqual(harness.providerThread.id, cleared.id);
        yield* startConversation(harness, fake);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries a missing native session with a cleared ref on the same healthy host", () =>
    Effect.gen(function* () {
      for (const kind of ["sessionNotFound", "notFound"] as const) {
        const fake = yield* makeFakeMuse();
        const allocated = yield* preallocatedProviderThread();
        const adapter = yield* makeMuseAdapterV2({
          instanceId: INSTANCE_ID,
          settings: museSettings,
          environment: { PATH: "/fake/bin" },
          createHost: async () => fake.host,
        });
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make(`missing-${kind}`),
          modelSelection: modelSelection(),
          runtimePolicy,
          initialNativeThreadId: "missing-session",
        });
        fake.queueResponse(
          "session/resume",
          new MspError({ code: -32000, message: "Saved session is absent", data: { kind } }),
        );
        const failed = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection(),
            runtimePolicy,
            existingProviderThread: {
              ...allocated,
              nativeThreadRef: {
                driver: MUSE_PROVIDER,
                nativeId: "missing-session",
                strength: "strong",
              },
            },
          })
          .pipe(Effect.exit);
        assert.strictEqual(failed._tag, "Failure");
        assert.strictEqual(fake.closeCount(), 0);
        const fresh = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: allocated,
        });
        assert.strictEqual(fresh.id, allocated.id);
        assert.notStrictEqual(fresh.nativeThreadRef?.nativeId, "missing-session");
        assert.strictEqual(fake.closeCount(), 0);
        yield* runtime.startTurn(yield* turnInput(fresh));
        const admitted = yield* fake.takeCall("turn/start");
        assert.strictEqual(admitted.params.reasoningEffort, "max");
        yield* fake.emit("turn/completed", { turnId: admitted.commandId, terminal: "completed" });
        yield* Stream.runDrain(
          runtime.events.pipe(Stream.takeUntil((event) => event.type === "turn.terminal")),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects cross-instance ensure requests without closing the current valid host", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const rejected = yield* harness.runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: {
            ...harness.providerThread,
            providerInstanceId: ProviderInstanceId.make("other-account"),
          },
        })
        .pipe(Effect.exit);
      assert.strictEqual(rejected._tag, "Failure");
      assert.strictEqual(fake.closeCount(), 0);
      yield* startConversation(harness, fake);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("pins Windows turns to Muse's verbatim root and starts Muse in the plain path", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      let hostCwd: string | undefined;
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        cwd: "C:\\work\\repo",
      });
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        policy,
        {
          createHost: async (options) => {
            hostCwd = options.cwd;
            return fake.host;
          },
        },
      );
      yield* startConversation(harness, fake);
      const turnStart = fake.calls.find((call) => call.method === "turn/start");
      // Muse 1.4.3 rejects any other form: "expected a canonical path (resolves to \\?\C:\…)".
      assert.deepStrictEqual(turnStart?.params.workspaceRoots, ["\\\\?\\C:\\work\\repo"]);
      // The muse.cmd launcher runs under cmd.exe, which cannot start in a verbatim directory.
      assert.strictEqual(hostCwd, "C:\\work\\repo");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.scoped,
      Effect.provide(testLayer),
    ),
  );

  it.effect("keeps the caption and images returned by a Muse tool, in order", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      // MSP 1.5.5 ModelVisibleContent and ItemReadOutputResult. A page needn't
      // end on a multiple of three bytes, so its base64 can have padding.
      const image = (id: string, availability = "available") => ({
        type: "image",
        path: "snapshot.png",
        sourceToolName: "screenshot",
        mediaType: "image/png",
        outputRef: { id, kind: "tool_image", availability, byteLen: 4, uri: `muse:${id}` },
      });
      const page = { encoding: "base64", byteLen: 2, mediaType: "image/png" };
      fake.queueResponse("item/readOutput", {
        ...page,
        offsetBytes: 0,
        eof: false,
        content: "iVA=",
      });
      fake.queueResponse("item/readOutput", {
        ...page,
        offsetBytes: 2,
        eof: true,
        content: "Tkc=",
      });
      fake.queueResponse("item/readOutput", {
        ...page,
        offsetBytes: 1,
        eof: true,
        content: "iVA=",
      });
      fake.queueResponse("item/readOutput", new Error("Output disappeared"));
      fake.queueResponse("item/readOutput", pendingPromise<Record<string, unknown>>().promise);
      const item = {
        itemId: "snapshots",
        kind: "toolCall",
        tool: "screenshot",
        turnId: nativeId,
        revision: 2,
        status: "completed",
        visibleOutput: "Window",
        modelVisibleContent: [
          image("first"),
          image("stale", "missing"),
          image("partial"),
          image("gone"),
          image("stalled"),
          { ...image("other"), mediaType: "text/html" },
        ],
      };
      yield* fake.emit("item/completed", { item });
      yield* fake.emit("item/completed", { item });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* fake.takeCall("item/readOutput");
      yield* TestClock.adjust("2 seconds");
      const { turnItem } = yield* harness.takeEvent("turn_item.updated");
      assert.equal(turnItem.type, "dynamic_tool");
      if (turnItem.type !== "dynamic_tool") return;
      assert.deepStrictEqual(toolOutputImages(turnItem.output), [
        { mimeType: "image/png", data: "iVBORw==" },
        ...Array.from({ length: 4 }, () => ({ mimeType: "image/png", unavailable: true })),
      ]);
      assert.include(JSON.stringify(turnItem.output), "Window");
      assert.equal((yield* harness.takeEvent("turn.terminal")).status, "completed");
      assert.deepStrictEqual(
        fake.calls
          .filter((c) => c.method === "item/readOutput")
          .map((c) => [c.params.outputRef, c.params.offsetBytes]),
        [
          ["first", 0],
          ["first", 2],
          ["partial", 0],
          ["gone", 0],
          ["stalled", 0],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reads the native patch for a completed edit and projects its hunks", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const content = JSON.stringify({
        files: [
          {
            path: "toy.txt",
            hunks: [
              {
                oldStart: 1,
                oldLines: 2,
                newStart: 1,
                newLines: 2,
                lines: [" keep", "-before", "+after"],
              },
            ],
          },
        ],
      });
      fake.queueResponse("item/readOutput", {
        offsetBytes: 0,
        eof: true,
        encoding: "utf8",
        content,
      });
      yield* fake.emit("item/completed", {
        item: {
          itemId: "edit-1",
          kind: "toolCall",
          tool: "edit_file",
          turnId: nativeId,
          revision: 2,
          status: "completed",
          patchRef: {
            id: "patch-1",
            availability: "available",
            byteLen: Buffer.byteLength(content),
          },
        },
      });
      const request = yield* fake.takeCall("item/readOutput");
      assert.equal(request.params.itemId, "edit-1");
      assert.equal(request.params.outputRef, "patch-1");
      const { turnItem } = yield* harness.takeEvent("turn_item.updated");
      assert.equal(turnItem.type, "file_change");
      if (turnItem.type !== "file_change") return;
      assert.equal(turnItem.fileName, "toy.txt");
      assert.equal(turnItem.additions, 1);
      assert.equal(turnItem.deletions, 1);
      assert.include(turnItem.diffStr ?? "", "@@ -1,2 +1,2 @@\n keep\n-before\n+after\n");
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      assert.equal((yield* harness.takeEvent("turn.terminal")).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("skips an unreadable usage notification without ending the turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("session/tokenUsage", { turnId: nativeId, usage: "not usage" });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
      assert.strictEqual(fake.closeCount(), 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["tierLimit", "otherWindow"])(
    "keeps the reset when only Muse's quota detail identifies a %s failure",
    (limitKind) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId } = yield* startConversation(harness, fake);
        const resetAt = "2027-01-05T19:24:30.000Z";
        yield* fake.emit("turn/completed", {
          turnId: nativeId,
          terminal: "failed",
          error: {
            kind: "modelError",
            message: "Try again later.",
            quota: { limitKind, resetsAtMs: Date.parse(resetAt) },
            retryable: false,
          },
        });
        const terminal = yield* harness.takeEvent("turn.terminal");
        assert.equal(terminal.failure?.class, "usage_limit");
        assert.equal(terminal.failure?.resetAt, resetAt);
        assert.equal(terminal.failure?.retryable, false);
        assert.equal(terminal.threadDisposition, "reusable");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the original turn failure when a Muse quota detail is unreadable", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: { message: "HTTP 429", quota: { resetsAtMs: "unknown" } },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.equal(terminal.failure?.message, "HTTP 429");
      assert.isUndefined(terminal.failure?.resetAt);
      assert.equal(terminal.threadDisposition, "reusable");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    ["length", "reply length limit"],
    ["content_filter", "content filter"],
    ["futureReason", undefined],
  ] as const)(
    "reports a cut-off reply only for a known stop reason (%s)",
    ([finishReason, words]) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId } = yield* startConversation(harness, fake);
        yield* fake.emit("item/completed", {
          turnId: nativeId,
          item: {
            itemId: "answer",
            kind: "agentMessage",
            turnId: nativeId,
            status: "completed",
            revision: 1,
            text: "First part",
          },
        });
        yield* fake.emit("turn/completed", {
          turnId: nativeId,
          terminal: "completed",
          finishReason,
        });
        assert.equal((yield* harness.takeEvent("turn.terminal")).status, "completed");
        const rows = harness.allEvents.flatMap((event) => {
          if (event.type !== "turn_item.updated") return [];
          const item = event.turnItem;
          if (item.type === "assistant_message") return [item.text];
          return item.type === "system_notice" ? [item.message] : [];
        });
        assert.equal(rows[0], "First part");
        assert.lengthOf(rows, words ? 2 : 1);
        if (words) assert.include(rows[1], words);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("counts a turn Muse refused for its sign-in as a sign-in failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      // Muse's words name no sign-in; only its kind does.
      const message = "your API key from META_API_KEY was rejected — update or unset it";
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        reason: message,
        error: { kind: "authRequired", message, retryable: false },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.equal(terminal.failure?.class, "authentication_error");
      assert.equal(terminal.failure?.message, message);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends the first words and paragraph before the next stream flush", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "answer",
          turnId: nativeId,
          status: "inProgress",
          revision: 1,
          kind: "agentMessage",
          text: "",
        },
      });
      for (const delta of ["First", " words.", "\n", "\n", "Next."]) {
        yield* fake.emit("item/delta", { turnId: nativeId, itemId: "answer", delta });
      }
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      assert.deepEqual(
        harness.allEvents.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text
            ? [[event.turnItem.text, event.turnItem.streaming]]
            : [],
        ),
        [
          ["First", true],
          ["First words.\n\n", true],
          ["First words.\n\nNext.", false],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("says that Muse's model sent nothing for a minute, and when it answered", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const nextRow = Effect.map(
        harness.takeEvent("turn_item.updated", (event) => event.turnItem.type === "error"),
        ({ turnItem }) => turnItem,
      );
      yield* TestClock.adjust("90 seconds");
      const waiting = yield* nextRow;
      assert.equal(waiting.status, "running");
      assert.equal(waiting.title, "Waiting for the provider");
      if (waiting.type === "error") assert.isUndefined(waiting.retry);
      const answer = { itemId: "answer", turnId: nativeId, status: "inProgress", revision: 1 };
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: { ...answer, kind: "agentMessage", text: "Half an" },
      });
      const answered = yield* nextRow;
      assert.equal(answered.id, waiting.id);
      assert.equal(answered.status, "completed");
      if (answered.type === "error")
        assert.equal(answered.failure.message, "The provider answered after 1m 30s.");
      // It stops again halfway, and goes on with the same message.
      yield* TestClock.adjust("90 seconds");
      assert.equal((yield* nextRow).status, "running");
      yield* fake.emit("item/delta", { turnId: nativeId, itemId: "answer", delta: " answer" });
      assert.equal((yield* nextRow).status, "completed");
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      assert.equal((yield* harness.takeEvent("turn.terminal")).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("leaves a Muse turn alone whose own command runs in silence", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "build",
          turnId: nativeId,
          status: "inProgress",
          revision: 1,
          kind: "toolCall",
          tool: "bash",
        },
      });
      yield* harness.takeEvent("turn_item.updated");
      yield* TestClock.adjust("3 hours");
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      assert.equal((yield* harness.takeEvent("turn.terminal")).status, "completed");
      assert.isFalse(
        harness.allEvents.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["turn/modelRetryScheduled", "turn/retryScheduled"])(
    "withdraws unfinished Muse items once the replacement arrives after %s",
    (method) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId: turnId } = yield* startConversation(harness, fake);
        const start = (itemId: string, kind: string, text: string) =>
          fake.emit("item/started", {
            item: { itemId, turnId, status: "inProgress", revision: 1, kind, text },
          });
        yield* start("draft", "agentMessage", "The ans");
        yield* fake.emit("item/delta", { itemId: "draft", delta: "w" });
        yield* start("thought", "reasoning", "Trying");
        yield* fake.emit(method, {
          turnId,
          attempt: 1,
          nextAttempt: 2,
          maxAttempts: 3,
          retryDelayMs: 500,
          errorKind: "transport",
          reason: "Connection reset.",
        });
        yield* start("answer", "agentMessage", "The answer.");
        yield* fake.emit("turn/completed", { turnId, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
        const messages = new Map<string, string>();
        const items = new Map<string, [string, string]>();
        for (const event of harness.allEvents) {
          if (event.type === "message.updated" && event.message.role === "assistant")
            messages.set(event.message.id, event.message.text);
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          if (item.type === "assistant_message" || item.type === "reasoning")
            items.set(item.id, [item.text, item.status]);
        }
        assert.deepEqual([...messages.values()], ["", "The answer."]);
        assert.deepEqual(
          [...items.values()],
          [
            ["", "cancelled"],
            ["", "cancelled"],
            ["The answer.", "completed"],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["immediately", "after backoff"])(
    "withdraws a failed Muse draft when the replacement arrives %s",
    (when) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId: turnId } = yield* startConversation(harness, fake);
        const draft = { itemId: "draft", turnId, kind: "agentMessage" };
        yield* fake.emit("item/started", {
          item: { ...draft, status: "inProgress", revision: 1, text: "" },
        });
        yield* fake.emit("turn/retryScheduled", {
          turnId,
          attempt: 1,
          nextAttempt: 2,
          maxAttempts: 10,
          retryDelayMs: 1_000,
          reason: "Response body ended before completion.",
        });
        yield* fake.emit("item/completed", {
          item: { ...draft, status: "failed", revision: 2, text: "Half an ans" },
        });
        if (when === "after backoff") {
          yield* fake.emit("turn/modelRetryScheduled", {
            turnId,
            attempt: 1,
            nextAttempt: 2,
            maxAttempts: 3,
            retryDelayMs: 500,
            httpStatus: 503,
          });
        }
        yield* fake.emit("item/completed", {
          item: {
            itemId: "reply",
            turnId,
            kind: "agentMessage",
            status: "completed",
            revision: 1,
            text: "Whole answer.",
          },
        });
        yield* fake.emit("turn/completed", { turnId, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
        const messages = new Map<string, string>();
        for (const event of harness.allEvents) {
          if (event.type === "message.updated" && event.message.role === "assistant")
            messages.set(event.message.id, event.message.text);
        }
        assert.deepEqual([...messages.values()].filter(Boolean), ["Whole answer."]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Muse 1.5 reports the backoff of one model request apart from a retry of the whole turn.
  it.effect.each([
    {
      method: "turn/modelRetryScheduled",
      details: { httpStatus: 503, errorKind: "server_overloaded" },
      ending: "completed",
      answer: { kind: "agentMessage", text: "Here it is" },
      message: "Muse's model request failed (HTTP 503): server overloaded.",
    },
    {
      method: "turn/modelRetryScheduled",
      details: { httpStatus: 503, errorKind: "server" },
      ending: "completed",
      answer: { kind: "toolCall", tool: "read_file" },
      message: "Muse's model request failed (HTTP 503): server.",
    },
    {
      method: "turn/modelRetryScheduled",
      details: { errorKind: "transport" },
      ending: "completed",
      answer: { kind: "agentMessage", text: "Here it is" },
      message: "Connection error.",
    },
    {
      method: "turn/retryScheduled",
      details: { reason: "connection reset by peer" },
      ending: "failed",
      message: "connection reset by peer",
    },
  ] as const)("keeps one row for $method and shows how it ended ($message)", (scenario) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const rows: Array<string> = [];
      for (const nextAttempt of [2, 3]) {
        yield* fake.emit(scenario.method, {
          turnId: nativeId,
          attempt: nextAttempt - 1,
          nextAttempt,
          maxAttempts: 5,
          retryDelayMs: 2_000,
          ...scenario.details,
        });
        const { turnItem } = yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.type === "error",
        );
        if (turnItem.type !== "error") return;
        rows.push(turnItem.id);
        assert.equal(turnItem.status, "running");
        assert.equal(turnItem.failure.message, scenario.message);
        assert.deepEqual(turnItem.retry, {
          attempt: nextAttempt,
          maxAttempts: 5,
          retryDelayMs: 2_000,
        });
      }
      assert.equal(rows[0], rows[1]);
      if (scenario.ending === "completed") {
        yield* fake.emit("item/started", {
          turnId: nativeId,
          item: {
            itemId: "answer",
            turnId: nativeId,
            status: "inProgress",
            revision: 1,
            ...scenario.answer,
          },
        });
        const { turnItem } = yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.type === "error",
        );
        assert.equal(turnItem.status, "completed");
        assert.equal(turnItem.id, rows[0]);
      }
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: scenario.ending,
        ...(scenario.ending === "failed" ? { error: { message: "connection reset by peer" } } : {}),
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.equal(terminal.status, scenario.ending);
      if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 3);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("marks post-turn session/contextUsage thread updates as sessionScoped", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("session/contextUsage", { usedTokens: 12_000, windowTokens: 200_000 });
      const inTurnThread = yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 12_000,
      );
      assert.notStrictEqual(inTurnThread.sessionScoped, true);

      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");

      yield* fake.emit("session/contextUsage", { usedTokens: 42_000, windowTokens: 200_000 });
      const postTurnThread = yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 42_000,
      );
      assert.strictEqual(postTurnThread.sessionScoped, true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("moves a resumed session on another model back to the catalog default", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      // The saved session last ran MODEL; the catalog's default is another model.
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        "saved-session",
        undefined,
        undefined,
        runtimePolicy,
        {
          modelCatalog: Effect.succeed([
            {
              slug: "account-default",
              name: "Default",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
            { slug: MODEL, name: "Other", isCustom: false, isDefault: false, capabilities: null },
          ]),
        },
      );
      const input = yield* turnInput(harness.providerThread, 1);
      const selection = { ...input.modelSelection, model: MUSE_DEFAULT_MODEL };
      yield* harness.runtime.startTurn({
        ...input,
        modelSelection: selection,
        appThread: { ...input.appThread, modelSelection: selection },
      });
      const setModel = yield* fake.takeCall("session/setModel");
      assert.deepStrictEqual(setModel.params.model, {
        modelId: "account-default",
        providerId: "meta",
      });
      yield* fake.takeCall("turn/start");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the chosen effort, or Muse's own default, while the catalog is unread", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      // A pending or failed provider check lists no Muse models yet.
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { modelCatalog: Effect.succeed([]) },
      );
      for (const [ordinal, options] of [
        [1, [{ id: "reasoningEffort", value: "minimal" }]],
        [2, []],
      ] as const) {
        const input = yield* turnInput(harness.providerThread, ordinal);
        yield* harness.runtime.startTurn({
          ...input,
          modelSelection: { ...input.modelSelection, options },
        });
        const call = yield* fake.takeCall("turn/start");
        assert.strictEqual(call.params.reasoningEffort, ordinal === 1 ? "minimal" : undefined);
        yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("makes the chosen effort the session's standing default for turns Muse starts", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      for (const ordinal of [1, 2]) {
        yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, ordinal));
        const call = yield* fake.takeCall("turn/start");
        yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }
      // Set once, before the first turn; unchanged efforts send nothing more.
      const methods = fake.calls.map((call) => call.method);
      assert.deepStrictEqual(
        fake.calls
          .filter((call) => call.method === "session/setReasoningEffort")
          .map((call) => call.params.reasoningEffort),
        ["max"],
      );
      assert.isBelow(methods.indexOf("session/setReasoningEffort"), methods.indexOf("turn/start"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reapplies the standing effort after changing the session model", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      for (const [index, model] of [MODEL, "muse-another-model"].entries()) {
        const input = yield* turnInput(harness.providerThread, index + 1);
        yield* harness.runtime.startTurn({
          ...input,
          modelSelection: { ...input.modelSelection, model },
        });
        const call = yield* fake.takeCall("turn/start");
        assert.equal(call.params.reasoningEffort, "max");
        yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }
      assert.deepEqual(
        fake.calls
          .filter((call) => call.method === "session/setReasoningEffort")
          .map((call) => call.params.reasoningEffort),
        ["max", "max"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("applies the selected model when the resumed session omits its model", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      fake.queueResponse("session/resume", { session: { sessionId: "saved-session" } });
      const harness = yield* makeHarness(fake, INSTANCE_ID, "saved-session");
      yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 1));
      yield* fake.takeCall("turn/start");
      const model = fake.calls.find((call) => call.method === "session/setModel");
      assert.deepEqual(model?.params.model, { modelId: MODEL, providerId: "meta" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses the next lower advertised effort and reports a repeated mismatch once", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        {
          modelCatalog: Effect.succeed([
            {
              slug: MODEL,
              name: MODEL,
              isCustom: false,
              capabilities: museModelCapabilities({ variants: ["low", "high"] }),
            },
          ]),
        },
      );
      for (const [index, value] of ["high", "medium", "medium", "high"].entries()) {
        if (index === 3)
          fake.queueResponse(
            "session/setReasoningEffort",
            new MspError({ code: -32602, message: "Unavailable", data: { kind: "invalidParams" } }),
          );
        const input = yield* turnInput(harness.providerThread, index + 1);
        yield* harness.runtime.startTurn({
          ...input,
          modelSelection: { ...input.modelSelection, options: [{ id: "reasoningEffort", value }] },
        });
        const call = yield* fake.takeCall("turn/start");
        assert.equal(call.params.reasoningEffort, index === 0 ? "high" : "low");
        yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
        assert.lengthOf(
          harness.allEvents.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
          ),
          index === 0 ? 0 : index === 3 ? 2 : 1,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts a turn with the session default for an unknown saved reasoning level", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const input = yield* turnInput(harness.providerThread, 1);
      const result = yield* Effect.result(
        harness.runtime.startTurn({
          ...input,
          modelSelection: {
            ...input.modelSelection,
            options: [{ id: "reasoningEffort", value: "unsupported-tier" }],
          },
        }),
      );
      assert.equal(result._tag, "Success");
      assert.isUndefined((yield* fake.takeCall("turn/start")).params.reasoningEffort);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts the turn when Muse never answers the standing effort", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      fake.queueResponse(
        "session/setReasoningEffort",
        pendingPromise<Record<string, unknown>>().promise,
      );
      const starting = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread, 1))
        .pipe(Effect.forkScoped);
      yield* fake.takeCall("session/setReasoningEffort");
      // Well short of the 30 second request timeout that would close the host.
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(starting);
      const call = yield* fake.takeCall("turn/start");
      assert.strictEqual(call.params.reasoningEffort, "max");
      yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
      assert.strictEqual(fake.closeCount(), 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles partial messages and pending approvals before a provider failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "partial",
          turnId: nativeId,
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Partial answer",
        },
      });
      yield* fake.emit("approval/requested", approval(nativeId));
      yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: { message: "HTTP 429: Subscription quota exhausted" },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      assert.equal(terminal.failure?.class, "usage_limit");
      assert.equal(terminal.failure?.retryable, false);
      // The orchestrator projects the error from the failed terminal.
      assert.isFalse(
        harness.allEvents.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
        ),
      );
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "message.updated" &&
            !event.message.streaming &&
            event.message.text === "Partial answer",
        ),
      );
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
        ),
      );
      yield* startConversation(harness, fake, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["normal", "inherited pipe"] as const)(
    "closes its SDK host exactly once on session teardown with %s shutdown",
    (shutdown) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const pipeClosed = pendingPromise<void>();
        if (shutdown === "inherited pipe") fake.holdClose(pipeClosed.promise);
        let hostExited = false;
        void fake.host.exited.then(() => {
          hostExited = true;
        });
        const stopped: Array<{ unit: string; hostExited: boolean }> = [];
        const release = makeHarness(fake).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-test.scope" }),
            stop: (unit) =>
              Effect.sync(() => {
                stopped.push({ unit, hostExited });
                pipeClosed.resolve();
              }),
          }),
        );
        if (shutdown === "inherited pipe") {
          yield* Effect.gen(function* () {
            const releasing = yield* release.pipe(Effect.forkChild({ startImmediately: true }));
            yield* Effect.promise(() => fake.closing);
            yield* TestClock.adjust("12999 millis");
            assert.strictEqual(fake.closeCount(), 1);
            assert.deepStrictEqual(stopped, []);
            yield* TestClock.adjust("1 millis");
            assert.deepStrictEqual(
              [...stopped],
              [{ unit: "t3code-muse-test.scope", hostExited: false }],
            );
            yield* Fiber.join(releasing);
          }).pipe(Effect.ensuring(Effect.sync(() => pipeClosed.resolve())));
        } else {
          yield* release;
        }
        assert.strictEqual(fake.closeCount(), 1);
        assert.deepStrictEqual(stopped, [
          { unit: "t3code-muse-test.scope", hostExited: shutdown === "normal" },
        ]);
        yield* Effect.promise(() => fake.host.exited);
        assert.isTrue(hostExited);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "closes a newly opened host when native session registration returns another identity",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        fake.queueResponse("session/start", {
          session: { sessionId: "unexpected-session", modelId: MODEL, activeTurnId: null },
          history: { items: [] },
        });
        const result = yield* makeHarness(fake).pipe(Effect.exit);
        assert.strictEqual(result._tag, "Failure");
        // A failed host closes in the background so the failure shows at once.
        yield* Effect.promise(() => fake.host.exited);
        assert.strictEqual(fake.closeCount(), 1);
        assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "settles an active turn and reaps its scope on raw exit before inherited stdio closes",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const pipeClosed = pendingPromise<void>();
        fake.holdClose(pipeClosed.promise);
        const stopped = yield* Deferred.make<void>();
        const units: string[] = [];
        let hostExited = false;
        let connectionClosed = false;
        void fake.host.exited.then(() => {
          hostExited = true;
        });
        void fake.host.connection.closed.then(() => {
          connectionClosed = true;
        });
        yield* Effect.gen(function* () {
          const harness = yield* makeHarness(fake);
          const { nativeId } = yield* startConversation(harness, fake);
          yield* fake.emit("approval/requested", approval(nativeId));
          yield* harness.takeEvent(
            "runtime_request.updated",
            (event) => event.runtimeRequest.status === "pending",
          );
          yield* fake.exitProcess();
          yield* Deferred.await(stopped);
          assert.deepStrictEqual(units, ["t3code-muse-exit.scope"]);
          const terminal = yield* harness.takeEvent("turn.terminal");
          assert.strictEqual(terminal.status, "failed");
          assert.strictEqual(terminal.threadDisposition, "broken");
          assert.isFalse(hostExited);
          assert.isFalse(connectionClosed);
          assert.isTrue(
            harness.allEvents.some(
              (event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "cancelled",
            ),
          );
          pipeClosed.resolve();
          yield* fake.disconnect();
          yield* Deferred.await(harness.eventsEnded);
          const result = yield* harness.runtime
            .startTurn(yield* turnInput(harness.providerThread, 2))
            .pipe(Effect.exit);
          assert.strictEqual(result._tag, "Failure");
          assert.strictEqual(
            harness.allEvents.filter((event) => event.type === "turn.terminal").length,
            1,
          );
          assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 1);
        }).pipe(
          Effect.ensuring(Effect.sync(() => pipeClosed.resolve())),
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-exit.scope" }),
            stop: (unit) =>
              Effect.gen(function* () {
                units.push(unit);
                yield* Deferred.succeed(stopped, undefined);
              }),
          }),
        );
        assert.deepStrictEqual(units, ["t3code-muse-exit.scope"]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("settles an active turn once when both the connection and host exit unexpectedly", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval(nativeId));
      yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* fake.disconnect();
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "broken");
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
        ),
      );
      const result = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread, 2))
        .pipe(Effect.exit);
      assert.strictEqual(result._tag, "Failure");
      assert.strictEqual(
        harness.allEvents.filter((event) => event.type === "turn.terminal").length,
        1,
      );
      assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { exit: { code: null, signal: "SIGKILL" }, message: "Muse was killed by signal SIGKILL." },
    { exit: { code: 0, signal: null }, message: "Muse exited unexpectedly with code 0." },
    { exit: null, message: "Muse stopped sending responses." },
  ] as const)("says how Muse ended, not only that its output closed: $message", (ended) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* startConversation(harness, fake);
      yield* fake.disconnect(ended.exit);
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.failure?.message, ended.message);
      assert.isNotTrue(terminal.failure?.retryable, "no outage of the network");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("skips stray output lines and still ends a turn on a broken message", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.unreadable("(node:12) Warning: something is deprecated");
      yield* fake.emit("approval/requested", approval(nativeId));
      yield* fake.unreadable('{"jsonrpc":"2.0","method":"item/upd');
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.failure?.message, UNREADABLE_OUTPUT);
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        ),
        "the warning ended the turn",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("turns a delivery gap into a broken terminal and rejects subsequent work", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* startConversation(harness, fake);
      yield* fake.emit("view/gap", {});
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "broken");
      yield* Effect.promise(() => fake.host.exited);
      assert.strictEqual(fake.closeCount(), 1);
      yield* Deferred.await(harness.eventsEnded);
      const result = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread, 2))
        .pipe(Effect.exit);
      assert.strictEqual(result._tag, "Failure");
      assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses the latest native approval requirement and waits for its resolution event", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval(nativeId));
      const first = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* fake.emit("approval/updated", {
        ...approval(nativeId),
        currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 },
      });
      const refreshed = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      assert.strictEqual(refreshed.runtimeRequest.id, first.runtimeRequest.id);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: first.runtimeRequest.id,
        decision: "accept",
      });
      const decision = yield* fake.takeCall("approval/decide");
      assert.deepStrictEqual(decision.params.requirementId, {
        approvalId: "approval-1",
        sourceIndex: 1,
      });
      assert.strictEqual(decision.params.choiceId, "once");
      assert.isFalse(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "resolved",
        ),
      );
      yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: nativeId });
      const resolved = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "resolved",
      );
      assert.strictEqual(resolved.runtimeRequest.id, first.runtimeRequest.id);
      const repeated = yield* harness.runtime
        .respondToRuntimeRequest({ requestId: first.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit);
      assert.strictEqual(repeated._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the user's decision when Muse settles before acknowledging it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval(nativeId));
      const pending = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      const acknowledgement = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("approval/decide", acknowledgement.promise);
      const responding = yield* harness.runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "decline" })
        .pipe(Effect.forkScoped);
      yield* fake.takeCall("approval/decide");
      // Muse's native decision for this choice maps to decline too; "cancel" proves it was ours.
      yield* fake.emit("approval/resolved", {
        approvalId: "approval-1",
        turnId: nativeId,
        decision: "abort",
      });
      const resolved = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "resolved",
      );
      assert.strictEqual(resolved.runtimeRequest.decision, "decline");
      acknowledgement.resolve({});
      yield* Fiber.join(responding);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("lets a user turn take a held Muse report turn, approvals included", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Effect.sync(() => offers.push(request)) } },
      );
      // A finished workflow's report turn starts while T3 runs nothing: it is held.
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Effect.yieldNow;
      assert.lengthOf(offers, 1);
      // The user sends a message first; Muse runs the report before it.
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval("report-1"));
      const asked = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: asked.runtimeRequest.id,
        decision: "accept",
      });
      yield* fake.takeCall("approval/decide");
      yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: "report-1" });
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
      // The user turn took it, so the continuation is not dispatched.
      const dispatched = yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("run"));
      assert.isTrue(Option.isNone(dispatched));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  /** A turn T3 opens for one Muse started on its own; it sends no prompt. */
  const continuationInput = Effect.fnUntraced(function* (
    providerThread: OrchestrationV2ProviderThread,
    ordinal: number,
  ) {
    const input = yield* turnInput(providerThread, ordinal);
    return {
      ...input,
      message: {
        ...input.message,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
      },
    };
  });
  const agentMessage = (turnId: string, text: string) => ({
    turnId,
    item: {
      itemId: `${turnId}-message`,
      kind: "agentMessage",
      revision: 1,
      status: "completed",
      turnId,
      text,
    },
  });
  const workflow = (turnId: string, name: string, status: string, revision = 1) => ({
    turnId,
    item: { itemId: name, kind: "workflow", entryId: name, revision, status, turnId },
  });

  it.effect("shows the second report turn Muse starts before the first one has its run", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Queue.offer(offers, request) } },
      );
      // Two workflows end while T3 runs nothing. Muse reports on both, one after the other.
      for (const report of ["report-1", "report-2"]) {
        yield* fake.emit("turn/started", { turnId: report });
        yield* fake.emit("item/completed", agentMessage(report, `Text of ${report}`));
        yield* fake.emit("turn/completed", { turnId: report, terminal: "completed" });
      }
      for (const [index, report] of ["report-1", "report-2"].entries()) {
        yield* Queue.take(offers);
        yield* harness.runtime.startTurn(
          yield* continuationInput(harness.providerThread, index + 1),
        );
        const shown = yield* harness.takeEvent("message.updated");
        assert.strictEqual(shown.message.text, `Text of ${report}`);
        assert.strictEqual(shown.message.runId, `run-${index + 1}`);
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      }
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("finishes work started by a Muse report that joined a user turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/started", { turnId: "report" });
      yield* fake.emit("item/started", workflow("report", "build", "inProgress"));
      yield* fake.emit("turn/completed", { turnId: "report", terminal: "completed" });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);

      const next = yield* startConversation(harness, fake, 2);
      yield* fake.emit("item/completed", workflow("report", "build", "completed", 2));
      yield* fake.emit("item/completed", agentMessage(next.nativeId, "Done"));
      yield* harness.takeEvent("message.updated");
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("names only the work a report turn is about, not work an earlier run reported", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Queue.offer(offers, request) } },
      );
      const finishTurn = (turnId: string) =>
        fake
          .emit("turn/completed", { turnId, terminal: "completed" })
          .pipe(Effect.andThen(harness.takeEvent("turn.terminal")));
      const first = yield* startConversation(harness, fake, 1);
      yield* fake.emit("item/started", workflow(first.nativeId, "nightly", "inProgress"));
      yield* finishTurn(first.nativeId);
      // It ends during the user's next turn, and Muse reports on it there.
      const second = yield* startConversation(harness, fake, 2);
      yield* fake.emit("item/completed", workflow(first.nativeId, "nightly", "completed", 2));
      yield* fake.emit("turn/started", { turnId: "report-nightly" });
      yield* fake.emit("item/completed", agentMessage("report-nightly", "Nightly is done."));
      yield* fake.emit("turn/completed", { turnId: "report-nightly", terminal: "completed" });
      yield* finishTurn(second.nativeId);
      const third = yield* startConversation(harness, fake, 3);
      yield* fake.emit("item/started", workflow(third.nativeId, "release", "inProgress"));
      yield* finishTurn(third.nativeId);
      yield* fake.emit("item/completed", workflow(third.nativeId, "release", "completed", 2));
      yield* fake.emit("turn/started", { turnId: "report-release" });
      const offer = yield* Queue.take(offers);
      assert.include(JSON.stringify(offer.notification), "release");
      assert.notInclude(JSON.stringify(offer.notification), "nightly");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("approves a workflow child's approval in full access after its turn ended", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      // Muse runs workflow children without the session's allowAll mode.
      const childApproval = { ...approval("child-run-1"), subagentOrigin: { subagentId: "a7" } };
      yield* fake.emit("approval/requested", childApproval);
      const asked = yield* harness.takeEvent("runtime_request.updated");
      assert.strictEqual(asked.runtimeRequest.status, "pending");
      assert.isNull(asked.runtimeRequest.providerTurnId);
      const decision = yield* fake.takeCall("approval/decide");
      assert.strictEqual(decision.params.choiceId, "once");
      yield* fake.emit("approval/resolved", childApproval);
      const resolved = yield* harness.takeEvent("runtime_request.updated");
      assert.strictEqual(resolved.runtimeRequest.status, "resolved");
      assert.strictEqual(resolved.runtimeRequest.decision, "accept");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "shows the current Muse workflow attempt and its model even if an older failure comes last",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId } = yield* startConversation(harness, fake);
        // MSP 1.5.5 WorkflowChild is keyed by (childId, attempt).
        const previous = {
          childId: "check",
          attempt: 1,
          status: "finished",
          terminal: "failed",
          failureKind: "budget_exhausted",
          modelId: "old-model",
        };
        const current = { childId: "check", attempt: 2, status: "started", modelId: "new-model" };
        const item = {
          itemId: "run",
          kind: "workflow",
          status: "inProgress",
          turnId: nativeId,
          revision: 1,
          children: [current, previous],
        };
        yield* fake.emit("item/started", { item });
        const active = yield* harness.takeEvent("subagent.updated");
        assert.deepInclude(active.subagent, {
          status: "running",
          model: "new-model",
          result: null,
        });
        yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
        yield* fake.emit("item/completed", {
          item: {
            ...item,
            revision: 2,
            status: "completed",
            children: [previous, { ...current, status: "finished", terminal: "completed" }],
          },
        });
        const done = yield* harness.takeEvent("subagent.updated");
        assert.deepInclude(done.subagent, {
          id: active.subagent.id,
          status: "completed",
          model: "new-model",
          result: null,
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("marks Muse usage as main-agent only when a workflow launched a child", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/completed", {
        item: {
          itemId: "run",
          kind: "workflow",
          status: "completed",
          turnId: nativeId,
          revision: 1,
          children: [
            {
              childId: "check",
              attempt: 1,
              status: "finished",
              terminal: "completed",
              totalTokens: 450,
            },
          ],
        },
      });
      const usage = { inputTokens: 30, cachedTokens: 0, outputTokens: 10, reasoningTokens: 0 };
      yield* fake.emit("session/tokenUsage", {
        turnId: nativeId,
        usage,
        promptTokens: 30,
        totalTokens: 40,
      });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed", usage });
      yield* harness.takeEvent("turn.terminal");
      assert.deepEqual(
        harness.allEvents.flatMap((event) => {
          if (event.type !== "provider_turn.updated") return [];
          const sample = event.providerTurn.turnTokenUsage;
          return sample
            ? [[sample.usageStatus, sample.hasSubagents, sample.inputTokens, sample.outputTokens]]
            : [];
        }),
        [
          ["partial", true, 30, 10],
          ["complete", true, 30, 10],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a workflow child's approval pending for the user past the turn's end", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        runtimeMode: "approval-required",
      });
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        policy,
      );
      const { nativeId } = yield* startConversation(harness, fake);
      const childApproval = { ...approval("child-run-1"), subagentOrigin: { subagentId: "a7" } };
      yield* fake.emit("approval/requested", childApproval);
      const asked = yield* harness.takeEvent("runtime_request.updated");
      assert.isNull(asked.runtimeRequest.providerTurnId);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      assert.isFalse(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status !== "pending",
        ),
      );
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: asked.runtimeRequest.id,
        decision: "decline",
      });
      const decision = yield* fake.takeCall("approval/decide");
      assert.strictEqual(decision.params.choiceId, "deny");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("validates structured answers and preserves selected labels with a custom note", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("userInput/requested", {
        userInputId: "question-1",
        turnId: nativeId,
        questions: [
          {
            id: "approach",
            header: "Approach",
            question: "Which approach?",
            options: [{ label: "Small" }, { label: "Large" }],
            selection: { mode: "single" },
          },
        ],
      });
      const pending = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.kind === "user_input",
      );
      const invalid = yield* harness.runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { approach: ["Small", "Large"] },
        })
        .pipe(Effect.exit);
      assert.strictEqual(invalid._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "userInput/answer"));
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        answers: { approach: ["Small", "Keep tests focused"] },
      });
      const response = yield* fake.takeCall("userInput/answer");
      assert.deepStrictEqual(response.params.answers, [
        { questionId: "approach", selectedLabel: "Small", note: "Keep tests focused" },
      ]);
      yield* fake.emit("userInput/settled", {
        userInputId: "question-1",
        turnId: nativeId,
        answers: response.params.answers,
      });
      yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "resolved",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("delivers an answer longer than Muse takes, and picks outside its limits", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("userInput/requested", {
        userInputId: "question-long",
        turnId: nativeId,
        questions: [
          {
            id: "approach",
            header: "Approach",
            question: "Which approach?",
            options: [{ label: "Small" }, { label: "Large" }],
            selection: { mode: "single" },
          },
          {
            id: "checks",
            header: "Checks",
            question: "Which checks?",
            options: [{ label: "Tests" }, { label: "Types" }],
            selection: { mode: "multiple", minSelections: 2 },
          },
        ],
      });
      const pending = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.kind === "user_input",
      );
      const long = "Keep the old parser. ".repeat(60);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        answers: { approach: long, checks: ["Tests"] },
      });
      const steer = yield* fake.takeCall("turn/steer");
      assert.strictEqual(steer.params.expectedTurnId, nativeId);
      assert.deepStrictEqual(steer.params.input, [
        { type: "text", text: `My full answer to "Which approach?":\n${long}` },
      ]);
      const [approach, checks] = (yield* fake.takeCall("userInput/answer")).params
        .answers as ReadonlyArray<{ readonly questionId: string; readonly freeText: string }>;
      assert.isAtMost(approach!.freeText.length, 500);
      assert.isTrue(approach!.freeText.startsWith("Keep the old parser."));
      assert.include(approach!.freeText, "my full answer is in the message I just sent");
      assert.deepStrictEqual(checks, { questionId: "checks", freeText: "Tests" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("steers only the active native turn and waits for confirmed interruption", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const turn = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      const invalid = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: ProviderTurnId.make("unrelated-turn"),
        message: input.message,
      }).pipe(Effect.flip);
      assert.strictEqual(invalid._tag, "ProviderAdapterSteerRunUnsupportedError");
      assert.isFalse(fake.calls.some((call) => call.method === "turn/steer"));
      yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: turn.providerTurn.id,
        message: { ...input.message, text: "Focus on the parser" },
      });
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, turn.nativeId);
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: turn.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, turn.nativeId);
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
      yield* Fiber.join(interrupt);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const steered = Effect.fnUntraced(function* () {
    const fake = yield* makeFakeMuse();
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
    const harness = yield* makeHarness(
      fake,
      INSTANCE_ID,
      undefined,
      undefined,
      undefined,
      runtimePolicy,
      { continuationRequests: { offer: (request) => Effect.sync(() => offers.push(request)) } },
    );
    const turn = yield* startConversation(harness, fake);
    const input = yield* turnInput(harness.providerThread);
    const messageId = MessageId.make("steer-1");
    yield* harness.runtime.steerTurn!({
      threadId: THREAD_ID,
      runId: input.runId,
      providerThread: harness.providerThread,
      providerTurnId: turn.providerTurn.id,
      message: { ...input.message, messageId, text: "Also tidy up" },
    });
    const { commandId } = yield* fake.takeCall("turn/steer");
    assert.strictEqual((yield* harness.takeEvent("steer.updated")).status, "pending");
    const stop = harness.runtime.interruptTurn({
      providerThread: harness.providerThread,
      providerTurnId: turn.providerTurn.id,
    });
    const read = (turnId: string) => fake.emit("item/completed", steerRead(turnId, commandId));
    return { fake, harness, offers, turn, steerId: commandId!, stop, read };
  });

  it.effect("shows a message as waiting and places it where Muse reads it", () =>
    Effect.gen(function* () {
      const { fake, harness, turn, read } = yield* steered();
      yield* fake.emit("item/completed", agentMessage(turn.nativeId, "Working."));
      assert.strictEqual((yield* harness.takeEvent("message.updated")).message.text, "Working.");
      yield* read(turn.nativeId);
      const event = yield* harness.takeEvent("steer.updated");
      assert.deepStrictEqual(
        [event.messageId, event.status, event.unconfirmed, event.atPromptStart],
        ["steer-1", "completed", undefined, true],
      );
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "completed" });
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("answers a message that came after Muse's last model call in the same run", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, turn, steerId, read } = yield* steered();
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "completed" });
      yield* fake.emit("turn/started", { turnId: steerId });
      yield* read(steerId);
      yield* fake.emit("item/completed", agentMessage(steerId, "Tidied up"));
      yield* fake.emit("turn/completed", { turnId: steerId, terminal: "completed" });
      assert.strictEqual((yield* harness.takeEvent("steer.updated")).status, "completed");
      assert.strictEqual((yield* harness.takeEvent("message.updated")).message.text, "Tidied up");
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      assert.lengthOf(offers, 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("takes back at Stop what Muse has not read, so that it does not go on", () =>
    Effect.gen(function* () {
      const { fake, harness, turn, steerId, stop } = yield* steered();
      const stopping = yield* stop.pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/unqueue")).params.turnId, steerId);
      yield* fake.takeCall("turn/interrupt");
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
      yield* Fiber.join(stopping);
      // The chat sends a cancelled message along with the next one.
      assert.strictEqual((yield* harness.takeEvent("steer.updated")).status, "cancelled");
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops a queued message that starts before Muse refuses to give it back", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, turn, steerId, stop } = yield* steered();
      const reclaim = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/unqueue", reclaim.promise);
      const stopping = yield* stop.pipe(Effect.forkScoped);
      yield* fake.takeCall("turn/unqueue");
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
      yield* harness.takeEvent("turn.terminal");
      yield* fake.emit("turn/started", { turnId: steerId });
      yield* fake.emit("session/contextUsage", { usedTokens: 42_000, windowTokens: 200_000 });
      yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 42_000,
      );
      reclaim.reject(new Error("already launched"));
      yield* Fiber.join(stopping);
      assert.lengthOf(offers, 0);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, steerId);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["starts during Stop", "has not started"] as const)(
    "Stop between turns skips the grace period when a refused steer %s",
    (fate) =>
      Effect.gen(function* () {
        const { fake, harness, offers, turn, steerId, stop } = yield* steered();
        yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "completed" });
        // Confirm the first turn ended and the adapter is waiting for the next one.
        yield* fake.emit("session/contextUsage", { usedTokens: 42_000, windowTokens: 200_000 });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (event) => event.providerThread.contextUsage?.usedTokens === 42_000,
        );
        const reclaim = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("turn/unqueue", reclaim.promise);
        const requested = yield* DateTime.now;
        const stopping = yield* stop.pipe(Effect.andThen(DateTime.now), Effect.forkScoped);
        yield* fake.takeCall("turn/unqueue");
        if (fate === "starts during Stop") {
          yield* fake.emit("turn/started", { turnId: steerId });
          assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, steerId);
        }
        reclaim.reject(new Error("refused"));
        yield* TestClock.adjust("2 seconds");
        assert.deepStrictEqual(yield* Fiber.join(stopping), requested);
        const receipt = yield* harness.takeEvent("steer.updated");
        assert.deepStrictEqual([receipt.status, receipt.unconfirmed], ["completed", true]);
        assert.isNotTrue(receipt.atPromptStart);
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
        if (fate === "has not started") {
          // A delayed start after Stop returns must still be caught.
          yield* fake.emit("turn/started", { turnId: steerId });
          assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, steerId);
        }
        assert.lengthOf(offers, 0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops the turn Muse makes of a message it would not give back", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, turn, steerId, stop } = yield* steered();
      fake.queueResponse("turn/unqueue", new Error("refused"));
      const stopping = yield* stop.pipe(Effect.forkScoped);
      yield* fake.takeCall("turn/interrupt");
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
      yield* Fiber.join(stopping);
      yield* fake.emit("turn/started", { turnId: steerId });
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, steerId);
      yield* fake.emit("turn/completed", { turnId: steerId, terminal: "cancelled" });
      // The next message is a turn like any other, and nothing of the stopped one shows in it.
      const next = yield* startConversation(harness, fake, 2);
      yield* fake.emit("turn/completed", { turnId: next.nativeId, terminal: "completed" });
      assert.strictEqual(
        (yield* harness.takeEvent("turn.terminal", (event) => event.runOrdinal === 2)).status,
        "completed",
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const goalHarness = Effect.fnUntraced(function* (
    existing: Partial<OrchestrationV2ProviderThread> | undefined = undefined,
  ) {
    const fake = yield* makeFakeMuse();
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
    const harness = yield* makeHarness(
      fake,
      INSTANCE_ID,
      undefined,
      undefined,
      existing && { ...(yield* preallocatedProviderThread()), ...existing },
      runtimePolicy,
      { continuationRequests: { offer: (request) => Effect.sync(() => offers.push(request)) } },
    );
    const send = Effect.fnUntraced(function* (text: string, ordinal = 1, messageId?: string) {
      const input = yield* turnInput(harness.providerThread, ordinal);
      yield* harness.runtime.startTurn({
        ...input,
        message: {
          ...input.message,
          text,
          ...(messageId ? { messageId: MessageId.make(messageId) } : {}),
        },
      });
    });
    const goal = (status: string) =>
      fake.emit("session/goalChanged", {
        goal: { objective: "Make it fast", status, percentComplete: 0 },
      });
    const goalShown = (status: string) =>
      goal(status).pipe(
        Effect.andThen(
          harness.takeEvent(
            "provider_thread.updated",
            (event) => event.providerThread.goal?.status === status,
          ),
        ),
      );
    const round = Effect.fnUntraced(function* (turnId: string, text: string) {
      yield* fake.emit("turn/started", { turnId });
      yield* fake.emit("item/completed", agentMessage(turnId, text));
    });
    const calls = () => fake.calls.map((call) => call.method);
    const answer = () =>
      harness.takeEvent("message.updated").pipe(Effect.map((event) => event.message.text));
    return { fake, harness, offers, send, goal, goalShown, round, calls, answer };
  });

  it.effect("shows a goal and keeps all of its rounds in one run", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, send, goal, round, calls } = yield* goalHarness();
      yield* send("/goal Make it fast");
      const set = yield* fake.takeCall("goal/set");
      assert.strictEqual(set.params.objective, "Make it fast");
      // A goal call takes no other words, so T3's own rules follow it.
      const rules = yield* fake.takeCall("turn/steer");
      assert.strictEqual(rules.params.expectedTurnId, set.commandId);
      assert.include(JSON.stringify(rules.params.input), "<runtime_info>");
      assert.notInclude(calls(), "turn/start");
      yield* goal("active");
      yield* fake.emit("item/completed", steerRead(set.commandId!, rules.commandId));
      yield* round(set.commandId!, "First round");
      yield* fake.emit("turn/completed", { turnId: set.commandId!, terminal: "completed" });
      yield* round("round-2", "Second round");
      yield* goal("complete");
      yield* fake.emit("turn/completed", { turnId: "round-2", terminal: "completed" });
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      const shown = harness.allEvents.flatMap((event) =>
        event.type === "message.updated" ? [[event.message.text, event.message.runId]] : [],
      );
      assert.deepStrictEqual(shown, [
        ["First round", "run-1"],
        ["Second round", "run-1"],
      ]);
      const goals = harness.allEvents.flatMap((event) =>
        event.type === "provider_thread.updated" && event.providerThread.goal
          ? [event.providerThread.goal]
          : [],
      );
      assert.deepStrictEqual(
        [...new Set(goals.map(({ objective, status }) => `${status}: ${objective}`))],
        ["active: Make it fast", "complete: Make it fast"],
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends the run of a goal that takes a break, and opens one when it goes on", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, send, goal, calls, answer } = yield* goalHarness();
      yield* send("/goal Make it fast");
      const { commandId } = yield* fake.takeCall("goal/set");
      yield* goal("active");
      yield* fake.emit("turn/completed", { turnId: commandId!, terminal: "completed" });
      yield* Effect.yieldNow;
      assert.isFalse(harness.allEvents.some((event) => event.type === "turn.terminal"));
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      // The program must stay: it goes on by itself.
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
      yield* fake.emit("turn/started", { turnId: "later-round" });
      yield* Effect.yieldNow;
      assert.strictEqual(offers[0]?.notification?.summary, "Goal continues");
      // Muse works now, and a goal call would spoil its log.
      for (const [index, command] of ["Something else", "pause", "clear"].entries()) {
        yield* send(`/goal ${command}`, index + 2);
        assert.strictEqual(
          yield* answer(),
          "Muse Code is still working. Send this again when it is done.",
        );
      }
      assert.deepStrictEqual(
        calls().filter((method) => method.startsWith("goal/")),
        ["goal/set"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops a goal between two rounds", () =>
    Effect.gen(function* () {
      const { fake, harness, send, goal, calls } = yield* goalHarness();
      yield* send("/goal Make it fast");
      const { commandId } = yield* fake.takeCall("goal/set");
      yield* goal("active");
      yield* fake.emit("turn/completed", { turnId: commandId!, terminal: "completed" });
      const running = yield* harness.takeEvent("provider_turn.updated");
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      yield* fake.takeCall("goal/pause");
      yield* goal("paused");
      yield* Fiber.join(interrupt);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
      assert.notInclude(calls(), "turn/interrupt");
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("answers goal commands that start no work", () =>
    Effect.gen(function* () {
      const { fake, send, goalShown, calls, answer } = yield* goalHarness();
      yield* send("/goal", 1);
      assert.strictEqual(yield* answer(), "No goal is set.");
      yield* send("/goal clear", 2);
      assert.strictEqual(yield* answer(), "No goal is set.");
      yield* goalShown("active");
      yield* send("/goal pause", 3);
      assert.strictEqual(yield* answer(), "Goal paused. Send /goal resume to continue.");
      yield* goalShown("paused");
      yield* send("/goal", 4);
      assert.strictEqual(yield* answer(), "Goal paused: Make it fast");
      // Muse says no to a goal that ended meanwhile, and it is gone all the same.
      fake.queueResponse(
        "goal/clear",
        new MspError({ code: -32030, message: "missing_goal", data: { kind: "commandRejected" } }),
      );
      yield* send("/goal clear", 5);
      assert.strictEqual(yield* answer(), "Goal cleared.");
      yield* send("/goal", 6);
      assert.strictEqual(yield* answer(), "No goal is set.");
      assert.notInclude(calls(), "turn/start");
      assert.notInclude(calls(), "goal/set");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const rejectedGoal = (reason: string) =>
    new MspError({
      code: -32030,
      message: "Command rejected",
      data: { kind: "commandRejected", reason },
    });

  it.effect.each([
    { command: "clear", reason: "missing_goal", shown: null },
    { command: "pause", reason: "missing_goal", shown: null },
    {
      command: "pause",
      reason: "invalid_goal_state",
      shown: { objective: "Make it fast", status: "paused" },
    },
  ])(
    "reconciles /goal $command after $reason without a goal change notification",
    ({ command, reason, shown }) =>
      Effect.gen(function* () {
        const { fake, harness, send, goalShown, answer } = yield* goalHarness();
        yield* goalShown("active");
        fake.queueResponse(`goal/${command}`, rejectedGoal(reason));
        yield* send(`/goal ${command}`);
        assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
        assert.deepStrictEqual(
          (yield* harness.takeEvent("provider_thread.updated")).providerThread.goal,
          shown,
        );
        if (command === "pause" && !shown) assert.strictEqual(yield* answer(), "No goal is set.");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { command: "clear", reason: "invalid_goal_state" },
    { command: "pause", reason: "runtime_busy" },
  ])("keeps the active goal when Muse refuses /goal $command with $reason", ({ command, reason }) =>
    Effect.gen(function* () {
      const { fake, harness, send, goalShown } = yield* goalHarness();
      yield* goalShown("active");
      fake.queueResponse(`goal/${command}`, rejectedGoal(reason));
      const error = yield* send(`/goal ${command}`).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ProviderAdapterTurnStartError");
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const activeGoal = { goal: { objective: "Make it fast", status: "active" as const } };

  it.effect("pauses the goal if the Muse host exits between rounds", () =>
    Effect.gen(function* () {
      const { fake, harness, goalShown } = yield* goalHarness();
      yield* goalShown("active");
      yield* fake.disconnect();
      yield* Deferred.await(harness.eventsEnded);
      const update = harness.allEvents.findLast(
        (event) => event.type === "provider_thread.updated",
      );
      assert.strictEqual(update?.providerThread.status, "error");
      assert.deepStrictEqual(update?.providerThread.goal, {
        objective: "Make it fast",
        status: "paused",
      });
      assert.isTrue(update?.sessionScoped);
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a goal as paused after a restart, and resumes it", () =>
    Effect.gen(function* () {
      const { fake, harness, send, calls } = yield* goalHarness({
        ...activeGoal,
        nativeThreadRef: { driver: MUSE_PROVIDER, nativeId: "saved", strength: "strong" },
      });
      assert.strictEqual(harness.providerThread.goal?.status, "paused");
      yield* send("/goal resume");
      yield* fake.takeCall("goal/resume");
      assert.notInclude(calls(), "turn/start");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not start a goal in the folder that the chat has left", () =>
    Effect.gen(function* () {
      const { fake, send, answer, calls } = yield* goalHarness({
        nativeThreadRef: { driver: MUSE_PROVIDER, nativeId: "saved", strength: "strong" },
        nativeMetadata: { museFolder: "/folder/before" },
      });
      yield* send("/goal Make it fast");
      assert.include(yield* answer(), "This chat works in another folder now.");
      assert.notInclude(calls(), "goal/set");
      // Any message brings Muse to the new folder.
      yield* send("Hello", 2);
      const { commandId } = yield* fake.takeCall("turn/start");
      yield* fake.emit("turn/completed", { turnId: commandId!, terminal: "completed" });
      yield* Effect.yieldNow;
      yield* send("/goal Make it fast", 3);
      yield* fake.takeCall("goal/set");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("takes up a goal that a failed turn blocked when SSHCode tries again", () =>
    Effect.gen(function* () {
      const { fake, harness, send, goal, calls } = yield* goalHarness();
      yield* send("/goal Make it fast");
      const { commandId } = yield* fake.takeCall("goal/set");
      yield* goal("active");
      yield* fake.emit("turn/completed", {
        turnId: commandId!,
        terminal: "failed",
        error: { message: "Overloaded" },
      });
      yield* goal("blocked");
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "failed");
      yield* fake.takeCall("turn/steer");
      yield* send("Continue where you left off", 2, "provider-retry:run-1");
      const resumed = yield* fake.takeCall("goal/resume");
      const words = yield* fake.takeCall("turn/steer");
      assert.strictEqual(words.params.expectedTurnId, resumed.commandId);
      assert.include(JSON.stringify(words.params.input), "Continue where you left off");
      assert.notInclude(calls(), "turn/start");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("says what to do about a Muse without goals", () =>
    Effect.gen(function* () {
      const { fake, harness, send } = yield* goalHarness();
      fake.queueResponse(
        "goal/set",
        new MspError({
          code: -32601,
          message: "method not found",
          data: { kind: "methodNotFound" },
        }),
      );
      const error = yield* send("/goal Make it fast").pipe(Effect.flip);
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(
        terminal.status === "failed" ? terminal.failure.message : undefined,
        "This version of Muse Code has no goals. Update Muse Code.",
      );
      assert.strictEqual(error._tag, "ProviderAdapterTurnStartError");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a subagent once, without its launch and result as tools", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const emit = (itemId: string, kind: string, status: string, more: object) =>
        fake.emit("item/completed", {
          turnId: nativeId,
          item: { itemId, turnId: nativeId, kind, revision: 1, status, ...more },
        });
      const spawn = { tool: "subagent_spawn", args: JSON.stringify({ objective: "Count" }) };
      yield* emit("spawn-1", "toolCall", "completed", {
        ...spawn,
        visibleOutput: '{"status":"accepted","subagent_id":"subagent-1"}',
      });
      yield* emit("sub-1", "subagent", "completed", {
        subagentId: "subagent-1",
        objective: "Count",
        result: { summary: "42" },
      });
      yield* emit("result-1", "subagentResult", "completed", { text: "42" });
      yield* emit("spawn-2", "toolCall", "rejected", {
        ...spawn,
        failureReason: "invalid arguments",
      });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      assert.deepEqual(
        harness.allEvents.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === harness.providerThread.appThreadId
            ? [[event.turnItem.type, event.turnItem.status]]
            : [],
        ),
        [
          ["subagent", "completed"],
          ["dynamic_tool", "failed"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { tool: "bash", args: { command: "make", description: "build" }, label: "make" },
    { tool: "monitor", args: { command: "tail -f log", description: "the log" }, label: "the log" },
  ])("follows a $tool call that goes on after its turn until it ends", ({ tool, args, label }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const call = (revision: number, status: string, visibleOutput: string) => ({
        turnId: nativeId,
        item: {
          itemId: "call-1",
          turnId: nativeId,
          kind: "toolCall",
          tool,
          args: JSON.stringify(args),
          revision,
          status,
          visibleOutput,
        },
      });
      yield* fake.emit("item/started", call(1, "inProgress", "one\n"));
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      const rows = () =>
        harness.allEvents.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
      const waitingFor = () =>
        harness.allEvents
          .flatMap((event) => (event.type === "provider_thread.updated" ? [event] : []))
          .at(-1)?.providerThread.pendingBackgroundTasks;
      assert.equal(rows().at(-1)?.status, "running");
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
      assert.deepEqual(
        waitingFor()?.map(({ kind, description }) => [kind, description]),
        [[tool === "bash" ? "command" : "monitor", label]],
      );

      yield* fake.emit("item/completed", {
        turnId: nativeId,
        item: {
          itemId: "end-1",
          turnId: nativeId,
          kind: "backgroundTerminalCompletion",
          revision: 1,
          status: "completed",
          fallbackText: "Finished build",
        },
      });
      yield* fake.emit("item/completed", call(2, "completed", "one\ntwo\n"));
      const ended = yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.status === "completed",
      );
      assert.include(ended.turnItem, { output: "one\ntwo\n" });
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
      assert.isEmpty(waitingFor());
      assert.lengthOf(new Set(rows().map((row) => row.id)), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["active", "completed"] as const)(
    "stops Muse background work and its pending approval when the parent is %s",
    (parent) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const stopped = yield* Deferred.make<boolean>();
        const harness = yield* makeHarness(fake).pipe(
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-test.scope" }),
            stop: (_, killed) => Deferred.succeed(stopped, killed === true).pipe(Effect.asVoid),
          }),
        );
        const turn = yield* startConversation(harness, fake);
        yield* fake.emit("item/started", {
          turnId: turn.nativeId,
          item: {
            itemId: "sub-1",
            kind: "subagent",
            revision: 1,
            status: "inProgress",
            turnId: turn.nativeId,
            subagentId: "subagent-1",
            controlStatus: "running",
            childSessionId: "child-session-1",
            objective: "Work",
          },
        });
        yield* harness.takeEvent(
          "subagent.updated",
          (event) => event.subagent.status === "running",
        );
        if (parent === "completed") {
          yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "completed" });
          yield* harness.takeEvent("turn.terminal");
        }
        yield* fake.emit("approval/requested", {
          ...approval("child-run-1"),
          subagentOrigin: { subagentId: "subagent-1" },
        });
        const asked = yield* harness.takeEvent(
          "runtime_request.updated",
          (event) => event.runtimeRequest.status === "pending",
        );
        assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
        assert.deepEqual(yield* harness.runtime.backgroundJobs!, [{ startedAtMs: 0 }]);
        const release = pendingPromise<void>();
        fake.holdClose(release.promise);
        const stop = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: turn.providerTurn.id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        if (parent === "active") {
          assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, turn.nativeId);
          yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
        }
        yield* Effect.promise(() => fake.closing);
        yield* fake.exitProcess("SIGKILL");
        release.resolve();
        assert.isFalse(yield* Deferred.await(stopped));
        yield* Fiber.join(stop);
        assert.isAbove(fake.closeCount(), 0);
        assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
        assert.isEmpty(yield* harness.runtime.backgroundJobs!);
        const cancelled = yield* harness.takeEvent(
          "runtime_request.updated",
          (event) =>
            event.runtimeRequest.id === asked.runtimeRequest.id &&
            event.runtimeRequest.status === "cancelled",
        );
        assert.strictEqual(cancelled.runtimeRequest.id, asked.runtimeRequest.id);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("resumes the requested native session and reads the same session snapshot", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const nativeItem: MuseItem = {
        itemId: "prior-message",
        turnId: "prior-turn",
        kind: "agentMessage",
        status: "completed",
        revision: 1,
        text: "Previous answer",
      };
      fake.setHistory([nativeItem]);
      const harness = yield* makeHarness(fake, INSTANCE_ID, "saved-session");
      const resumed = yield* fake.takeCall("session/resume");
      assert.strictEqual(resumed.params.sessionId, "saved-session");
      assert.strictEqual(resumed.params.excludeItems, true);
      assert.isFalse(fake.calls.some((call) => call.method === "session/start"));
      assert.strictEqual(harness.providerThread.nativeThreadRef?.nativeId, "saved-session");
      const snapshot = yield* harness.runtime.readThreadSnapshot!({
        providerThread: harness.providerThread,
      });
      assert.strictEqual(snapshot.providerThread.nativeThreadRef?.nativeId, "saved-session");
      assert.deepStrictEqual(snapshot.providerPayload, [nativeItem]);
      assert.strictEqual(snapshot.messages[0]?.text, "Previous answer");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("serializes interruption behind pending turn admission without losing the target", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const admission = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/start", admission.promise);
      const starting = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread))
        .pipe(Effect.forkScoped);
      const call = yield* fake.takeCall("turn/start");
      const running = yield* harness.takeEvent(
        "provider_turn.updated",
        (event) => event.providerTurn.status === "running",
      );
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      admission.resolve({ turnId: call.commandId });
      yield* Fiber.join(starting);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, call.commandId);
      yield* fake.emit("turn/completed", { turnId: call.commandId, terminal: "cancelled" });
      yield* Fiber.join(stopping);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports a no-op compaction as a visible failure and permits another turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      fake.queueResponse("session/compact", { status: "noop", reason: "no_compactable_history" });
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread));
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      yield* startConversation(harness, fake, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("projects native todos with stable identity and removes cancelled steps", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      // Neither the tool call that wrote the list nor Muse's per-step reminder
      // child may show as a generic tool row.
      yield* fake.emit("item/completed", {
        turnId: nativeId,
        item: {
          itemId: "todo-tool",
          turnId: nativeId,
          kind: "toolCall",
          tool: "write_todos",
          revision: 1,
          status: "completed",
        },
      });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "reminder",
          turnId: nativeId,
          kind: "reminderChild",
          revision: 1,
          status: "inProgress",
          fallbackText: "Reminder child session",
        },
      });
      yield* fake.emit("session/todoListChanged", {
        items: [
          { text: " Investigate ", status: "completed" },
          { text: "Fix", status: "inProgress" },
          { text: "Discarded", status: "cancelled" },
          { text: "  ", status: "pending" },
        ],
      });
      const first = yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.type === "todo_list",
      );
      assert.strictEqual(first.turnItem.type, "todo_list");
      if (first.turnItem.type !== "todo_list") return;
      assert.deepStrictEqual(
        first.turnItem.steps.map(({ text, status }) => ({ text, status })),
        [
          { text: "Investigate", status: "completed" },
          { text: "Fix", status: "running" },
        ],
      );
      const planId = first.turnItem.planId;
      yield* fake.emit("session/todoListChanged", {
        items: [
          { text: "Investigate", status: "completed" },
          { text: "Fix", status: "completed" },
        ],
      });
      const next = yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.type === "todo_list",
      );
      assert.strictEqual(next.turnItem.id, first.turnItem.id);
      assert.strictEqual(next.turnItem.nodeId, first.turnItem.nodeId);
      if (next.turnItem.type !== "todo_list") return;
      assert.strictEqual(next.turnItem.planId, first.turnItem.planId);
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "plan.updated" &&
            event.plan.id === planId &&
            event.plan.status === "completed",
        ),
      );
      assert.isFalse(
        harness.allEvents.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        ),
      );
      assert.isTrue((yield* harness.adapter.getCapabilities()).planning.emitsPlanUpdated);
      assert.isTrue((yield* harness.adapter.getCapabilities()).planning.emitsTodoList);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a superseded Muse result out of a later attempt and reports its failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const item = {
        itemId: "sub",
        kind: "subagent",
        subagentId: "child",
        childSessionId: "session",
        turnId: nativeId,
        status: "inProgress",
        objective: "Check the build",
      };
      yield* fake.emit("item/updated", {
        item: {
          ...item,
          revision: 2,
          controlStatus: "running",
          result: { summary: "An earlier answer", superseded: true },
        },
      });
      const running = yield* harness.takeEvent("subagent.updated");
      assert.deepInclude(running.subagent, { status: "running", result: null });
      yield* fake.emit("item/updated", {
        item: {
          ...item,
          revision: 3,
          controlStatus: "resultReady",
          result: { summary: "Build failed", errorKind: "step_limit" },
        },
      });
      const failed = yield* harness.takeEvent("subagent.updated");
      assert.deepInclude(failed.subagent, {
        id: running.subagent.id,
        status: "failed",
        result: "Build failed",
      });
      const reply = yield* harness.takeEvent(
        "message.updated",
        (e) => e.message.role === "assistant",
      );
      assert.equal(reply.message.text, "Build failed");
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("opens a prompt-and-result child thread for a native subagent", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "sub-1",
          kind: "subagent",
          revision: 1,
          status: "inProgress",
          turnId: nativeId,
          subagentId: "subagent-1",
          controlStatus: "running",
          childSessionId: "child-session-1",
          objective: "Check the thing",
          role: "general-purpose",
        },
      });
      const created = yield* harness.takeEvent("app_thread.created");
      const childThreadId = created.appThread.id;
      yield* fake.emit("item/updated", {
        turnId: nativeId,
        item: {
          itemId: "sub-1",
          kind: "subagent",
          revision: 2,
          status: "inProgress",
          turnId: nativeId,
          subagentId: "subagent-1",
          controlStatus: "resultReady",
          childSessionId: "child-session-1",
          objective: "Check the thing",
          result: { summary: "All done" },
        },
      });
      // The revision without a role keeps the title the child thread opened with.
      const completed = yield* harness.takeEvent(
        "subagent.updated",
        (event) => event.subagent.status === "completed",
      );
      assert.strictEqual(completed.subagent.title, created.appThread.title);
      const result = yield* harness.takeEvent(
        "message.updated",
        (event) => event.message.threadId === childThreadId && event.message.role === "assistant",
      );
      assert.strictEqual(result.message.text, "All done");
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a workflow child's first label after later revisions drop it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const workflowItem = (revision: number, children: unknown) => ({
        itemId: "wf-1",
        kind: "workflow",
        revision,
        status: "inProgress",
        turnId: nativeId,
        entryId: "Probe workflow",
        children,
      });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: workflowItem(1, [{ childId: "c1", attempt: 1, status: "scheduled", label: "ping" }]),
      });
      const scheduled = yield* harness.takeEvent("subagent.updated");
      assert.strictEqual(scheduled.subagent.title, "ping");
      yield* fake.emit("item/updated", {
        turnId: nativeId,
        item: workflowItem(2, [{ childId: "c1", attempt: 1, status: "started" }]),
      });
      const started = yield* harness.takeEvent(
        "subagent.updated",
        (event) => event.subagent.status === "running",
      );
      assert.strictEqual(started.subagent.title, "ping");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a workflow child that completed with a failure kind as failed", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "wf-1",
          kind: "workflow",
          revision: 1,
          status: "inProgress",
          turnId: nativeId,
          children: [
            {
              childId: "c1",
              attempt: 1,
              status: "finished",
              terminal: "completed",
              failureKind: "budget_exhausted",
            },
          ],
        },
      });
      const child = yield* harness.takeEvent("subagent.updated");
      assert.strictEqual(child.subagent.status, "failed");
      assert.strictEqual(child.subagent.result, "budget_exhausted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "Muse does not re-send standing orchestration instructions after re-attach (restart / idle release)",
    () =>
      Effect.gen(function* () {
        // After the cut-off, so only the record (never adoption) can explain a skipped send.
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-01T00:00:00Z")),
        );
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test-environment"),
          threadId: THREAD_ID,
          providerSessionId: "test-session-reattach",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer thread-scoped-test-token",
          browserToolsAvailable: true,
        });
        const firstFake = yield* makeFakeMuse("first");
        firstFake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        const firstHarness = yield* makeHarness(firstFake);
        yield* firstHarness.runtime.startTurn(yield* turnInput(firstHarness.providerThread, 1));
        const firstCall = yield* firstFake.takeCall("turn/start");
        assert.include(
          JSON.stringify(firstCall.params.input),
          "<t3_code_orchestration_instructions>",
        );
        yield* firstFake.emit("turn/completed", {
          turnId: firstCall.commandId!,
          terminal: "completed",
        });
        yield* firstHarness.takeEvent("turn.terminal");
        const persistedThread =
          firstHarness.allEvents.findLast((event) => event.type === "provider_thread.updated")
            ?.providerThread ?? firstHarness.providerThread;

        // Fresh session runtime (simulating app restart or 30-min idle release) resuming the same native Muse session.
        const secondFake = yield* makeFakeMuse("second");
        secondFake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        const secondHarness = yield* makeHarness(
          secondFake,
          INSTANCE_ID,
          persistedThread.nativeThreadRef?.nativeId ?? undefined,
          undefined,
          persistedThread,
        );
        const resumed = yield* secondHarness.runtime.resumeThread({
          providerThread: persistedThread,
        });
        yield* secondHarness.runtime.startTurn({
          ...(yield* turnInput(resumed, 2)),
          nativeThreadHasTurns: true,
        });
        const secondCall = yield* secondFake.takeCall("turn/start");
        const secondInput = JSON.stringify(secondCall.params.input);
        assert.notInclude(
          secondInput,
          "<t3_code_orchestration_instructions>",
          "re-attaching to the same native Muse conversation must not re-send standing instructions",
        );
        assert.notInclude(
          secondInput,
          "<runtime_info>",
          "re-attaching to the same native Muse conversation must not re-send runtime_info",
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "Muse re-sends standing orchestration instructions after harness auto-compaction during a normal turn",
    () =>
      Effect.gen(function* () {
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test-environment"),
          threadId: THREAD_ID,
          providerSessionId: "test-session-autocompact",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer thread-scoped-test-token",
          browserToolsAvailable: true,
        });
        const fake = yield* makeFakeMuse();
        fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        const harness = yield* makeHarness(fake);

        yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 1));
        const turn1 = yield* fake.takeCall("turn/start");
        assert.include(JSON.stringify(turn1.params.input), "<t3_code_orchestration_instructions>");
        yield* fake.emit("turn/completed", { turnId: turn1.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");

        // Turn 2: Muse compacts autonomously mid-turn (not via compactThread / session/compact).
        yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 2));
        const turn2 = yield* fake.takeCall("turn/start");
        assert.notInclude(
          JSON.stringify(turn2.params.input),
          "<t3_code_orchestration_instructions>",
        );
        yield* fake.emit("item/completed", {
          turnId: turn2.commandId!,
          item: {
            itemId: "auto-compact-2",
            kind: "compaction",
            revision: 1,
            status: "completed",
            turnId: turn2.commandId!,
            outcome: "compacted",
            text: "Summary of earlier conversation",
          },
        });
        yield* fake.emit("turn/completed", { turnId: turn2.commandId!, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");

        // Turn 3 after autonomous compaction must restore standing instructions and runtime_info.
        yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 3));
        const turn3 = yield* fake.takeCall("turn/start");
        const turn3Input = JSON.stringify(turn3.params.input);
        assert.include(
          turn3Input,
          "<t3_code_orchestration_instructions>",
          "Muse must restore standing instructions after harness auto-compaction",
        );
        assert.include(
          turn3Input,
          "<runtime_info>",
          "Muse must restore runtime_info after harness auto-compaction",
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // A /compact is marked before it is sent, so even a noop costs one extra copy (accepted).
  it.effect("a noop session/compact still resends the instructions once", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session-noop-compact",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakeMuse();
      fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
      const harness = yield* makeHarness(fake);

      yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 1));
      const turn1 = yield* fake.takeCall("turn/start");
      assert.include(JSON.stringify(turn1.params.input), "<t3_code_orchestration_instructions>");
      yield* fake.emit("turn/completed", { turnId: turn1.commandId!, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");

      fake.queueResponse("session/compact", {
        status: "noop",
        reason: "Muse has no context to compact.",
      });
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 2));
      yield* fake.takeCall("session/compact");
      const compactTerminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(compactTerminal.status, "failed");

      yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 3));
      const turn3 = yield* fake.takeCall("turn/start");
      assert.include(JSON.stringify(turn3.params.input), "<t3_code_orchestration_instructions>");
      yield* fake.emit("turn/completed", { turnId: turn3.commandId!, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      yield* harness.runtime.startTurn(yield* turnInput(harness.providerThread, 4));
      const turn4 = yield* fake.takeCall("turn/start");
      assert.notInclude(JSON.stringify(turn4.params.input), "<t3_code_orchestration_instructions>");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  describe("standing instructions across runtimes", () => {
    type Fake = Effect.Success<ReturnType<typeof makeFakeMuse>>;
    type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
    const lastThread = (harness: Harness) =>
      harness.allEvents.findLast((event) => event.type === "provider_thread.updated")
        ?.providerThread ?? harness.providerThread;
    const record = (thread: OrchestrationV2ProviderThread) =>
      thread.nativeMetadata?.museInstructions;
    /** A fresh runtime (app restart, idle release) built from the thread an earlier one emitted. */
    const reattach = Effect.fnUntraced(function* (
      persisted: OrchestrationV2ProviderThread,
      prefix: string,
    ) {
      const fake = yield* makeFakeMuse(prefix);
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        persisted.nativeThreadRef?.nativeId ?? undefined,
        undefined,
        persisted,
      );
      return { fake, harness };
    });
    const sendTurn = Effect.fnUntraced(function* (
      harness: Harness,
      fake: Fake,
      ordinal: number,
      nativeThreadHasTurns = ordinal > 1,
      providerThread = harness.providerThread,
    ) {
      yield* harness.runtime.startTurn({
        ...(yield* turnInput(providerThread, ordinal)),
        nativeThreadHasTurns,
      });
      const call = yield* fake.takeCall("turn/start");
      return { call, sent: JSON.stringify(call.params.input).includes("<runtime_info>") };
    });
    const complete = Effect.fnUntraced(function* (harness: Harness, fake: Fake, call: NativeCall) {
      yield* fake.emit("turn/completed", { turnId: call.commandId!, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
    });
    const compactionItem = (itemId: string, turnId?: string) => ({
      item: {
        itemId,
        kind: "compaction",
        revision: 1,
        status: "completed",
        outcome: "compacted",
        trigger: "auto",
        ...(turnId ? { turnId } : {}),
      },
    });

    it.effect("a second runtime on the same session reads the first one's record", () =>
      Effect.gen(function* () {
        // After the cut-off, so only the record (never adoption) can explain a skipped send.
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-01T00:00:00Z")),
        );
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        // A new session is marked known before any prompt.
        assert.deepStrictEqual(record(harness.providerThread), { sessionId: "first-1" });
        const turn1 = yield* sendTurn(harness, fake, 1);
        assert.isTrue(turn1.sent);
        yield* complete(harness, fake, turn1.call);
        const persisted = lastThread(harness);
        assert.strictEqual(record(persisted)?.sessionId, "first-1");
        assert.match(record(persisted)?.digest ?? "", /^[0-9a-f]{32}$/);
        assert.isUndefined(record(persisted)?.compacted);

        const second = yield* reattach(persisted, "second");
        const turn2 = yield* sendTurn(second.harness, second.fake, 2);
        assert.isFalse(turn2.sent);
        yield* complete(second.harness, second.fake, turn2.call);
        // Nothing new was sent, so the record stays as delivered.
        assert.deepStrictEqual(record(lastThread(second.harness)), record(persisted));
        const turn3 = yield* sendTurn(second.harness, second.fake, 3);
        assert.isFalse(turn3.sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("a conversation without the instructions always gets them", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* complete(harness, fake, turn1.call);
        const persisted = lastThread(harness);

        // A record for another native session.
        const foreign = yield* reattach(
          {
            ...persisted,
            nativeMetadata: { museInstructions: { ...record(persisted)!, sessionId: "other" } },
          },
          "foreign",
        );
        assert.isTrue((yield* sendTurn(foreign.harness, foreign.fake, 2)).sent);

        // A record that says no text was delivered yet.
        const undelivered = yield* reattach(
          { ...persisted, nativeMetadata: { museInstructions: { sessionId: "first-1" } } },
          "undelivered",
        );
        assert.isTrue((yield* sendTurn(undelivered.harness, undelivered.fake, 2)).sent);

        // A replacement session after a failed resume keeps the old row and record.
        const replacementFake = yield* makeFakeMuse("replacement");
        const replacement = yield* makeHarness(replacementFake, INSTANCE_ID, undefined, undefined, {
          ...persisted,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
        });
        assert.deepStrictEqual(record(replacement.providerThread), {
          sessionId: "replacement-1",
        });
        // Even if the turn count were wrong, the seeded record forbids adopting.
        assert.isTrue((yield* sendTurn(replacement, replacementFake, 2, true)).sent);

        // No record on a thread from after the cut-off: it only lost its record.
        const recent = yield* reattach(
          {
            ...persisted,
            nativeMetadata: {},
            createdAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
          },
          "recent",
        );
        assert.isTrue((yield* sendTurn(recent.harness, recent.fake, 2)).sent);

        // Text that changed since delivery, here T3's tools arriving later.
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test-environment"),
          threadId: THREAD_ID,
          providerSessionId: "test-session-later-tools",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer thread-scoped-test-token",
          browserToolsAvailable: true,
        });
        const toolsFake = yield* makeFakeMuse("tools");
        toolsFake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        const tools = yield* makeHarness(toolsFake, INSTANCE_ID, "first-1", undefined, persisted);
        const withTools = yield* sendTurn(tools, toolsFake, 2);
        assert.include(
          JSON.stringify(withTools.call.params.input),
          "<t3_code_orchestration_instructions>",
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("adopts a conversation from before the record and records it", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* complete(harness, fake, turn1.call);
        // An older build's thread: no record, earlier turns, created before the cut-off.
        const legacy = { ...lastThread(harness), nativeMetadata: {} };
        assert.isTrue(DateTime.isLessThan(legacy.createdAt, DateTime.makeUnsafe("2026-11-29")));

        const adopted = yield* reattach(legacy, "adopted");
        const turn2 = yield* sendTurn(adopted.harness, adopted.fake, 2);
        assert.isFalse(turn2.sent);
        const running = yield* adopted.harness.takeEvent(
          "provider_thread.updated",
          (event) => record(event.providerThread)?.digest !== undefined,
        );
        assert.strictEqual(
          record(running.providerThread)?.digest,
          record(lastThread(harness))?.digest,
        );
        yield* complete(adopted.harness, adopted.fake, turn2.call);

        const later = yield* reattach(lastThread(adopted.harness), "later");
        assert.isFalse((yield* sendTurn(later.harness, later.fake, 3)).sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("Muse's own compaction mid-turn survives a restart before the next prompt", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* complete(harness, fake, turn1.call);

        const second = yield* reattach(lastThread(harness), "second");
        const turn2 = yield* sendTurn(second.harness, second.fake, 2);
        assert.isFalse(turn2.sent);
        yield* second.fake.emit("item/completed", compactionItem("auto-1", turn2.call.commandId));
        // Published at once through the live turn's run, not around it.
        const marked = yield* second.harness.takeEvent(
          "provider_thread.updated",
          (event) => record(event.providerThread)?.compacted === true,
        );
        assert.isUndefined(marked.sessionScoped);
        // The runtime goes away mid-turn; the next one starts from the marked thread.
        const third = yield* reattach(marked.providerThread, "third");
        const turn3 = yield* sendTurn(third.harness, third.fake, 3);
        assert.isTrue(turn3.sent);
        yield* complete(third.harness, third.fake, turn3.call);
        const delivered = record(lastThread(third.harness));
        assert.isDefined(delivered?.digest);
        assert.isUndefined(delivered?.compacted);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("T3's compaction is marked before it is sent, even one that fails", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* complete(harness, fake, turn1.call);

        yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 2));
        yield* fake.takeCall("session/compact");
        yield* fake.emit("item/completed", {
          item: { ...compactionItem("failed-1").item, outcome: "failed", status: "failed" },
        });
        assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "failed");
        assert.isTrue(record(lastThread(harness))?.compacted);

        yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 3));
        yield* fake.takeCall("session/compact");
        yield* fake.emit("item/completed", compactionItem("compact-1"));
        yield* harness.takeEvent("turn.terminal");
        const persisted = lastThread(harness);
        assert.isTrue(record(persisted)?.compacted);

        const second = yield* reattach(persisted, "second");
        assert.isTrue((yield* sendTurn(second.harness, second.fake, 4)).sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("a sharp drop in reported context counts as a compaction", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        // Small contexts, zero placeholders and mild drops do not fire.
        for (const usedTokens of [10_000, 2_000, 100_000, 0, 80_000])
          yield* fake.emit("session/contextUsage", { usedTokens, windowTokens: 400_000 });
        yield* complete(harness, fake, turn1.call);
        const turn2 = yield* sendTurn(harness, fake, 2);
        assert.isFalse(turn2.sent);
        yield* complete(harness, fake, turn2.call);
        assert.isUndefined(record(lastThread(harness))?.compacted);

        // Below 75% of the previous reading, between turns: persisted session-scoped.
        yield* fake.emit("session/contextUsage", { usedTokens: 59_000, windowTokens: 400_000 });
        const marked = yield* harness.takeEvent(
          "provider_thread.updated",
          (event) => record(event.providerThread)?.compacted === true,
        );
        assert.isTrue(marked.sessionScoped);
        const second = yield* reattach(marked.providerThread, "second");
        assert.isTrue((yield* sendTurn(second.harness, second.fake, 3)).sent);
        // The same runtime resends too.
        assert.isTrue((yield* sendTurn(harness, fake, 3)).sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("the drop is measured against the reading persisted before a restart", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* fake.emit("session/contextUsage", { usedTokens: 300_000, windowTokens: 400_000 });
        yield* complete(harness, fake, turn1.call);
        const persisted = lastThread(harness);
        assert.strictEqual(persisted.contextUsage?.usedTokens, 300_000);

        const second = yield* reattach(persisted, "second");
        const turn2 = yield* sendTurn(second.harness, second.fake, 2);
        assert.isFalse(turn2.sent);
        yield* second.fake.emit("session/contextUsage", { usedTokens: 40_000 });
        yield* complete(second.harness, second.fake, turn2.call);
        assert.isTrue(record(lastThread(second.harness))?.compacted);
        assert.isTrue((yield* sendTurn(second.harness, second.fake, 3)).sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("the reading after a reported compaction does not fire again", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* fake.emit("session/contextUsage", { usedTokens: 300_000 });
        yield* fake.emit("item/completed", compactionItem("auto-1", turn1.call.commandId));
        yield* complete(harness, fake, turn1.call);
        const turn2 = yield* sendTurn(harness, fake, 2);
        assert.isTrue(turn2.sent);
        yield* fake.emit("session/contextUsage", { usedTokens: 45_000 });
        yield* complete(harness, fake, turn2.call);
        assert.isUndefined(record(lastThread(harness))?.compacted);
        assert.isFalse((yield* sendTurn(harness, fake, 3)).sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "a compaction that lands while the instructions are being admitted keeps its mark",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeMuse("first");
          const harness = yield* makeHarness(fake);
          const admitted = pendingPromise<Record<string, unknown>>();
          fake.queueResponse("turn/start", admitted.promise);
          const starting = yield* harness.runtime
            .startTurn(yield* turnInput(harness.providerThread, 1))
            .pipe(Effect.forkScoped);
          const call = yield* fake.takeCall("turn/start");
          assert.include(JSON.stringify(call.params.input), "<runtime_info>");
          yield* fake.emit("item/completed", compactionItem("race-1", call.commandId));
          yield* harness.takeEvent(
            "provider_thread.updated",
            (event) => record(event.providerThread)?.compacted === true,
          );
          admitted.resolve({ turnId: call.commandId });
          yield* Fiber.join(starting);
          const delivered = yield* harness.takeEvent(
            "provider_thread.updated",
            (event) => record(event.providerThread)?.digest !== undefined,
          );
          const after = record(delivered.providerThread);
          assert.isDefined(after?.digest);
          assert.isTrue(after?.compacted);
          yield* complete(harness, fake, call);
          assert.isTrue((yield* sendTurn(harness, fake, 2)).sent);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("a refused prompt is not a delivery", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        fake.queueResponse("turn/start", new Error("Muse rejected the turn"));
        const refused = yield* harness.runtime
          .startTurn(yield* turnInput(harness.providerThread, 1))
          .pipe(Effect.exit);
        assert.strictEqual(refused._tag, "Failure");
        yield* harness.takeEvent("turn.terminal");
        assert.isUndefined(record(lastThread(harness))?.digest);
        const retry = yield* sendTurn(harness, fake, 2, false);
        assert.isTrue(retry.sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    const providerTurnOf = (harness: Harness, ordinal: number) =>
      harness.allEvents.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.ordinal === ordinal
          ? [event.providerTurn]
          : [],
      );

    it.effect("a steer after a compaction in the turn carries the text", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* complete(harness, fake, turn1.call);
        const turn2 = yield* sendTurn(harness, fake, 2);
        assert.isFalse(turn2.sent);
        yield* fake.emit("item/completed", compactionItem("auto-1", turn2.call.commandId));
        yield* harness.takeEvent(
          "provider_thread.updated",
          (event) => record(event.providerThread)?.compacted === true,
        );
        const input = yield* turnInput(harness.providerThread, 2);
        yield* harness.runtime.steerTurn!({
          threadId: THREAD_ID,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: providerTurnOf(harness, 2)[0]!.id,
          message: { ...input.message, text: "Also check the parser" },
        });
        const steer = yield* fake.takeCall("turn/steer");
        assert.include(JSON.stringify(steer.params.input), "<runtime_info>");
        yield* fake.emit("item/completed", steerRead(turn2.call.commandId!, steer.commandId));
        yield* complete(harness, fake, turn2.call);
        assert.isUndefined(record(lastThread(harness))?.compacted);
        assert.isFalse((yield* sendTurn(harness, fake, 3)).sent);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("a bot's own memory edit is not resent live, but is after a re-attach", () =>
      Effect.gen(function* () {
        let memory = "Remember: tea";
        registerBotThreadCheck(() => true);
        registerBotInstructions(() => `<bot_memory>${memory}</bot_memory>`);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registerBotThreadCheck(() => false);
            registerBotInstructions(() => null);
          }),
        );
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test-environment"),
          threadId: THREAD_ID,
          providerSessionId: "test-session-bot",
          providerInstanceId: INSTANCE_ID,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer thread-scoped-test-token",
          browserToolsAvailable: true,
        });
        const withTools = Effect.fnUntraced(function* (prefix: string) {
          const fake = yield* makeFakeMuse(prefix);
          fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
          return fake;
        });
        const fake = yield* withTools("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        assert.include(JSON.stringify(turn1.call.params.input), "Remember: tea");
        yield* complete(harness, fake, turn1.call);

        // The bot wrote this memory in this conversation; the live session has it.
        memory = "Remember: coffee";
        const turn2 = yield* sendTurn(harness, fake, 2);
        assert.isFalse(turn2.sent);
        yield* complete(harness, fake, turn2.call);

        // A fresh runtime cannot tell, so it sends the current text.
        const persisted = lastThread(harness);
        const secondFake = yield* withTools("second");
        const second = yield* makeHarness(
          secondFake,
          INSTANCE_ID,
          persisted.nativeThreadRef?.nativeId ?? undefined,
          undefined,
          persisted,
        );
        const turn3 = yield* sendTurn(second, secondFake, 3);
        assert.include(JSON.stringify(turn3.call.params.input), "Remember: coffee");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("a notification for the turn before Muse answers turn/start marks it taken", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const admitted = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("turn/start", admitted.promise);
        const starting = yield* harness.runtime
          .startTurn(yield* turnInput(harness.providerThread, 1))
          .pipe(Effect.forkScoped);
        const call = yield* fake.takeCall("turn/start");
        yield* fake.emit("turn/started", { turnId: call.commandId });
        const taken = yield* harness.takeEvent(
          "provider_turn.updated",
          (event) => event.providerTurn.ordinal === 1 && event.providerTurn.promptDropped !== true,
        );
        assert.strictEqual(taken.providerTurn.status, "running");
        admitted.resolve({ turnId: call.commandId });
        yield* Fiber.join(starting);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("a prompt counts as taken only once Muse accepts it", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("first");
        const harness = yield* makeHarness(fake);
        const turn1 = yield* sendTurn(harness, fake, 1);
        yield* complete(harness, fake, turn1.call);
        const updates = providerTurnOf(harness, 1);
        assert.isTrue(updates[0]?.promptDropped);
        assert.isUndefined(updates.at(-1)?.promptDropped);
        assert.strictEqual(updates.at(-1)?.status, "completed");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    describe("instruction holes found in review", () => {
      it.effect(
        "a zero session/contextUsage after re-attach does not erase the persisted baseline and hide a drop",
        () =>
          Effect.gen(function* () {
            const fake = yield* makeFakeMuse("first");
            const harness = yield* makeHarness(fake);
            const turn1 = yield* sendTurn(harness, fake, 1);
            yield* fake.emit("session/contextUsage", {
              usedTokens: 300_000,
              windowTokens: 400_000,
            });
            yield* complete(harness, fake, turn1.call);
            const persisted = lastThread(harness);
            assert.strictEqual(persisted.contextUsage?.usedTokens, 300_000);

            const second = yield* reattach(persisted, "second");
            const turn2 = yield* sendTurn(second.harness, second.fake, 2);
            assert.isFalse(turn2.sent);
            // Placeholder zero reading emitted at turn start before any positive reading.
            yield* second.fake.emit("session/contextUsage", {
              usedTokens: 0,
              windowTokens: 400_000,
            });
            // Real silent compaction: 300,000 -> 40,000.
            yield* second.fake.emit("session/contextUsage", {
              usedTokens: 40_000,
              windowTokens: 400_000,
            });
            yield* complete(second.harness, second.fake, turn2.call);
            assert.isTrue(
              record(lastThread(second.harness))?.compacted,
              "zero reading must not overwrite persisted contextUsage and blind drop detection",
            );
            assert.isTrue((yield* sendTurn(second.harness, second.fake, 3)).sent);
          }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );

      it.effect(
        "standing instruction changes in the same live runtime are sent on the next turn",
        () =>
          Effect.gen(function* () {
            let subagentsAllowed = true;
            yield* (yield* McpProviderSessions.McpProviderSessions).set({
              environmentId: EnvironmentId.make("test-environment"),
              threadId: THREAD_ID,
              providerSessionId: "test-session-live-change",
              providerInstanceId: INSTANCE_ID,
              endpoint: "http://127.0.0.1:43210/mcp",
              authorizationHeader: "Bearer thread-scoped-test-token",
              browserToolsAvailable: true,
            });
            const fake = yield* makeFakeMuse("live");
            fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
            const harness = yield* makeHarness(fake).pipe(
              Effect.provideService(SubagentsEnabled, () => subagentsAllowed),
            );
            const turn1 = yield* sendTurn(harness, fake, 1).pipe(
              Effect.provideService(SubagentsEnabled, () => subagentsAllowed),
            );
            assert.include(JSON.stringify(turn1.call.params.input), "delegate_task");
            yield* complete(harness, fake, turn1.call);

            // Toggle per-chat Subagents off while the same Muse runtime stays alive.
            subagentsAllowed = false;
            const turn2 = yield* sendTurn(harness, fake, 2).pipe(
              Effect.provideService(SubagentsEnabled, () => subagentsAllowed),
            );
            const turn2Input = JSON.stringify(turn2.call.params.input);
            assert.include(
              turn2Input,
              "<t3_code_orchestration_instructions>",
              "changed standing instructions must be sent even without a runtime restart",
            );
            assert.notInclude(turn2Input, "delegate_task");
          }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );

      it.effect(
        "the first context reading after a reported compaction does not false-fire across a restart",
        () =>
          Effect.gen(function* () {
            const fake = yield* makeFakeMuse("first");
            const harness = yield* makeHarness(fake);
            const turn1 = yield* sendTurn(harness, fake, 1);
            yield* fake.emit("session/contextUsage", {
              usedTokens: 300_000,
              windowTokens: 400_000,
            });
            yield* fake.emit("item/completed", compactionItem("auto-1", turn1.call.commandId));
            yield* complete(harness, fake, turn1.call);
            const persisted = lastThread(harness);
            assert.isTrue(record(persisted)?.compacted);

            // Restart between the reported compaction and the next prompt's context reading.
            const second = yield* reattach(persisted, "second");
            const turn2 = yield* sendTurn(second.harness, second.fake, 2);
            assert.isTrue(turn2.sent);
            yield* second.fake.emit("session/contextUsage", {
              usedTokens: 45_000,
              windowTokens: 400_000,
            });
            yield* complete(second.harness, second.fake, turn2.call);
            assert.isUndefined(
              record(lastThread(second.harness))?.compacted,
              "first post-compaction reading after restart must not fire a second compaction",
            );
            assert.isFalse((yield* sendTurn(second.harness, second.fake, 3)).sent);
          }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );

      it.effect(
        "a refused turn/start marks the provider turn promptDropped so legacy adoption never counts it",
        () =>
          Effect.gen(function* () {
            const fake = yield* makeFakeMuse("first");
            const harness = yield* makeHarness(fake);
            fake.queueResponse("turn/start", new Error("Muse rejected the turn"));
            const refused = yield* harness.runtime
              .startTurn(yield* turnInput(harness.providerThread, 1))
              .pipe(Effect.exit);
            assert.strictEqual(refused._tag, "Failure");
            yield* harness.takeEvent("turn.terminal");
            const failedTurn = harness.allEvents.findLast(
              (event) =>
                event.type === "provider_turn.updated" && event.providerTurn.status === "failed",
            );
            assert.isDefined(failedTurn);
            assert.strictEqual(
              failedTurn?.type === "provider_turn.updated"
                ? failedTurn.providerTurn.promptDropped
                : undefined,
              true,
              "a turn Muse refused must be marked promptDropped so nativeContextState does not treat it as accepted",
            );
          }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );

      it.effect(
        "a drop first seen in the first turn after resume is measured against the stored reading",
        () =>
          Effect.gen(function* () {
            yield* TestClock.setTime(
              DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-01T00:00:00Z")),
            );
            const fake = yield* makeFakeMuse("first");
            const harness = yield* makeHarness(fake);
            const turn1 = yield* sendTurn(harness, fake, 1);
            yield* fake.emit("session/contextUsage", {
              usedTokens: 300_000,
              windowTokens: 400_000,
            });
            yield* complete(harness, fake, turn1.call);
            const persisted = lastThread(harness);
            assert.strictEqual(persisted.contextUsage?.usedTokens, 300_000);
            assert.isUndefined(record(persisted)?.compacted);

            // Second runtime resumes; Muse pushes a post-compaction contextUsage while session/resume is in flight.
            const secondFake = yield* makeFakeMuse("second");
            const resumeReply = pendingPromise<Record<string, unknown>>();
            secondFake.queueResponse("session/resume", resumeReply.promise);
            const adapter = yield* makeMuseAdapterV2({
              instanceId: INSTANCE_ID,
              settings: museSettings,
              environment: { PATH: "/fake/bin" },
              createHost: async () => secondFake.host,
            });
            const runtime = yield* adapter.openSession({
              threadId: THREAD_ID,
              providerSessionId: ProviderSessionId.make("session-resume-drop"),
              modelSelection: modelSelection(INSTANCE_ID),
              runtimePolicy,
              initialNativeThreadId: persisted.nativeThreadRef!.nativeId!,
            });
            const events: ProviderAdapter.ProviderAdapterV2Event[] = [];
            yield* runtime.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event))),
              Effect.forkScoped,
            );
            const resuming = yield* runtime
              .resumeThread({ providerThread: persisted })
              .pipe(Effect.forkScoped);
            const resumeCall = yield* secondFake.takeCall("session/resume");
            assert.strictEqual(resumeCall.params.sessionId, persisted.nativeThreadRef!.nativeId);
            // Muse reports the compacted context size during session/resume before returning.
            yield* secondFake.emit("session/contextUsage", {
              usedTokens: 40_000,
              windowTokens: 400_000,
            });
            yield* Effect.yieldNow;
            resumeReply.resolve({
              session: {
                sessionId: persisted.nativeThreadRef!.nativeId,
                modelId: MODEL,
                activeTurnId: null,
              },
              history: { items: [] },
            });
            const resumed = yield* Fiber.join(resuming);

            yield* runtime.startTurn({
              ...(yield* turnInput(resumed, 2)),
              nativeThreadHasTurns: true,
            });
            // The resume-time reading changed nothing, so the session still holds the text.
            const turn2Call = yield* secondFake.takeCall("turn/start");
            assert.notInclude(JSON.stringify(turn2Call.params.input), "<runtime_info>");
            // The first live reading, against the stored 300,000, is the drop.
            yield* secondFake.emit("session/contextUsage", {
              usedTokens: 40_000,
              windowTokens: 400_000,
            });
            yield* secondFake.emit("turn/completed", {
              turnId: turn2Call.commandId!,
              terminal: "completed",
            });
            while (!events.some((event) => event.type === "turn.terminal")) {
              yield* Effect.yieldNow;
            }
            yield* runtime.startTurn({
              ...(yield* turnInput(resumed, 3)),
              nativeThreadHasTurns: true,
            });
            const turn3Call = yield* secondFake.takeCall("turn/start");
            assert.include(
              JSON.stringify(turn3Call.params.input),
              "<runtime_info>",
              "a 300k -> 40k drop seen in the first turn after resume must resend the instructions",
            );
          }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );

      it.effect(
        "a reading during resume changes nothing; the first turn's readings set the baseline",
        () =>
          Effect.gen(function* () {
            yield* TestClock.setTime(
              DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-01T00:00:00Z")),
            );
            const fake = yield* makeFakeMuse("first");
            const harness = yield* makeHarness(fake);
            const turn1 = yield* sendTurn(harness, fake, 1);
            yield* fake.emit("session/contextUsage", {
              usedTokens: 300_000,
              windowTokens: 400_000,
            });
            yield* fake.emit("item/completed", compactionItem("auto-1", turn1.call.commandId));
            yield* complete(harness, fake, turn1.call);
            const persisted = lastThread(harness);
            assert.isTrue(record(persisted)?.compacted);

            const secondFake = yield* makeFakeMuse("second");
            const resumeReply = pendingPromise<Record<string, unknown>>();
            secondFake.queueResponse("session/resume", resumeReply.promise);
            const adapter = yield* makeMuseAdapterV2({
              instanceId: INSTANCE_ID,
              settings: museSettings,
              environment: { PATH: "/fake/bin" },
              createHost: async () => secondFake.host,
            });
            const runtime = yield* adapter.openSession({
              threadId: THREAD_ID,
              providerSessionId: ProviderSessionId.make("session-resume-compacted-baseline"),
              modelSelection: modelSelection(INSTANCE_ID),
              runtimePolicy,
              initialNativeThreadId: persisted.nativeThreadRef!.nativeId!,
            });
            const events: ProviderAdapter.ProviderAdapterV2Event[] = [];
            yield* runtime.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event))),
              Effect.forkScoped,
            );
            const resuming = yield* runtime
              .resumeThread({ providerThread: persisted })
              .pipe(Effect.forkScoped);
            yield* secondFake.takeCall("session/resume");
            // A reading during session/resume is not live: it is neither stored nor a baseline.
            yield* secondFake.emit("session/contextUsage", {
              usedTokens: 200_000,
              windowTokens: 400_000,
            });
            yield* Effect.yieldNow;
            resumeReply.resolve({
              session: {
                sessionId: persisted.nativeThreadRef!.nativeId,
                modelId: MODEL,
                activeTurnId: null,
              },
              history: { items: [] },
            });
            const resumed = yield* Fiber.join(resuming);

            yield* runtime.startTurn({
              ...(yield* turnInput(resumed, 2)),
              nativeThreadHasTurns: true,
            });
            const turn2Call = yield* secondFake.takeCall("turn/start");
            assert.include(JSON.stringify(turn2Call.params.input), "<runtime_info>");
            assert.isFalse(
              events.some(
                (event) =>
                  event.type === "provider_thread.updated" &&
                  event.providerThread.contextUsage?.usedTokens === 200_000,
              ),
            );
            // During turn 2 the live size is 200,000, then Muse silently compacts to 40,000.
            yield* secondFake.emit("session/contextUsage", {
              usedTokens: 200_000,
              windowTokens: 400_000,
            });
            yield* secondFake.emit("session/contextUsage", {
              usedTokens: 40_000,
              windowTokens: 400_000,
            });
            yield* secondFake.emit("turn/completed", {
              turnId: turn2Call.commandId!,
              terminal: "completed",
            });
            while (!events.some((event) => event.type === "turn.terminal")) {
              yield* Effect.yieldNow;
            }
            const afterTurn2 = events.findLast((event) => event.type === "provider_thread.updated");
            assert.strictEqual(
              afterTurn2?.type === "provider_thread.updated"
                ? record(afterTurn2.providerThread)?.compacted
                : undefined,
              true,
              "a 200k -> 40k drop within the first turn marks the compaction",
            );
          }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );
    });
  });
});
