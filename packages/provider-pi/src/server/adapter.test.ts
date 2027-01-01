import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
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
  type ChatAttachment,
  type ModelSelection,
  OrchestrationV2UserInputQuestion,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import {
  PI_T3_COMPACTION_POINT_COMMAND,
  PI_T3_COMPACTION_POINT_STATUS,
  PI_T3_PREPARED_COMPACTION_COMMAND,
  PI_T3_SKILL_RANGE_COMMAND,
} from "./mcpExtensionSource.ts";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { makeProviderFailure, UNREADABLE_OUTPUT } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import {
  registerBotInstructions,
  registerBotThreadCheck,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { toolOutputImages, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import {
  makePiAdapterV2,
  PiAdapterV2Driver,
  PI_PROVIDER,
  type PiAdapterV2Options,
} from "./adapter.ts";
import { STEP_CODE_FLAVOR } from "./flavor.ts";
import { makePiRpcConnection, type PiRpcRecord } from "./rpc.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";
import { turnItemOutputText } from "../../../client-runtime/src/work-log/itemDetail.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const decodeJsonLine = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUserInputQuestions = Schema.decodeUnknownSync(
  Schema.Array(OrchestrationV2UserInputQuestion),
);

const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const PI_INSTANCE_ID = ProviderInstanceId.make("pi");
const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = ProviderSessionId.make("provider-session-pi-test");
const FAKE_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/0001_abc.jsonl";
/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;

const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);

const sessionMessage = (
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  seconds: number,
) => ({
  type: "message",
  id,
  parentId,
  timestamp: DateTime.formatIso(at(seconds)),
  message: { role, content: [] },
});

const TURN_ONE_ENTRIES = [
  sessionMessage("u1", null, "user", 10),
  sessionMessage("a1", "u1", "assistant", 20),
  sessionMessage("steer1", "a1", "user", 30),
  sessionMessage("a1b", "steer1", "assistant", 40),
];
const UNCAPTURED_TURN_TREE = {
  entries: [
    ...TURN_ONE_ENTRIES,
    sessionMessage("u2", "a1b", "user", 110),
    sessionMessage("a2", "u2", "assistant", 120),
    sessionMessage("steer2", "a2", "user", 130),
    sessionMessage("a2b", "steer2", "assistant", 140),
  ],
  leafId: "a2b",
};

function uncapturedTurns(
  providerThreadId: ProviderThreadId,
  window = { startedAt: 150, completedAt: 200 },
): ReadonlyArray<OrchestrationV2ProviderTurn> {
  const turn = (
    ordinal: number,
    nativeTurnRef: OrchestrationV2ProviderTurn["nativeTurnRef"],
    status: OrchestrationV2ProviderTurn["status"],
    startedAt: number,
    completedAt: number,
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(`turn-${ordinal}`),
    providerThreadId,
    nodeId: NodeId.make(`node-${ordinal}`),
    runAttemptId: null,
    nativeTurnRef,
    ordinal,
    status,
    startedAt: at(startedAt),
    completedAt: at(completedAt),
  });
  return [
    turn(1, { driver: PI_PROVIDER, nativeId: "u1", strength: "strong" }, "completed", 0, 50),
    turn(
      2,
      { driver: PI_PROVIDER, nativeId: "synthetic-2", strength: "weak" },
      "cancelled",
      window.startedAt,
      window.completedAt,
    ),
  ];
}

const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});

const modelSelection = (model: string): ModelSelection => ({
  instanceId: PI_INSTANCE_ID,
  model,
});

interface FakePi {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly emit: (record: PiRpcRecord, chunkBytes?: number) => Effect.Effect<void>;
  readonly takeRequest: (type: string) => Effect.Effect<PiRpcRecord>;
  /** Data returned by the next `get_entries` acks, consumed in order. */
  readonly queueEntries: (data: unknown) => void;
  readonly setSessionEntries: (
    entries: ReadonlyArray<ReturnType<typeof sessionMessage>>,
    forkFile: string,
  ) => void;
  /** Data returned by the next active-branch `get_messages` acks. */
  readonly queueMessages: (data: unknown) => void;
  /** Make the next `switch_session` ack report an extension veto. */
  readonly vetoNextSwitch: () => void;
  readonly failNextFork: () => void;
  /** Fields overriding the recorded idle state in the next `get_state` acks, in order. */
  readonly queueState: (data: Record<string, unknown>) => void;
  /** Change Pi's streaming state before its agent_start event reaches T3. */
  readonly setStreaming: (streaming: boolean) => void;
  /** Hold the next `get_state` response until the test resolves it. */
  readonly deferNextState: (started?: Deferred.Deferred<void>) => void;
  /** Resolve the held `get_state` request. */
  readonly resolveDeferredState: (data: unknown) => Effect.Effect<void>;
  /** Reject the next `get_state` request. */
  readonly rejectQueueClear: () => void;
  readonly failNextState: () => void;
  readonly deferNextLifecycle: (type: "switch_session" | "new_session" | "fork") => void;
  /** Hold a model-select extension hook until its UI request is answered. */
  readonly deferNextModelSelection: () => void;
  readonly deferNextPrompt: () => void;
  readonly queueModels: (models: ReadonlyArray<unknown>) => void;
  readonly switchSessionFile: (path: string) => void;
  readonly vetoNextNewSession: () => void;
  /** Every request received by the fake process. */
  readonly allRequests: () => ReadonlyArray<PiRpcRecord>;
  /** Data returned by the next `get_session_stats` acks, consumed in order. */
  readonly queueStats: (data: unknown) => void;
  /** A line on the fake process stdout that is no whole record. */
  readonly emitLine: (line: string) => Effect.Effect<void>;
  /** End the fake process: its stdout closes, and its exit names neither code nor signal. */
  readonly closeStdout: Effect.Effect<void>;
  readonly lastSpawn: () => {
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  };
}

/**
 * Pi 1.0.0's idle `get_state` reply, taken from the `simple` replay fixture
 * (fixtures/simple/pi_transcript.ndjson) minus the model object. Pi omits
 * `model` when none is selected and `sessionName` until one is set.
 */
const recordedIdleState = (sessionFile: string) => ({
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  sessionFile,
  sessionId: "00000000-0000-4000-8000-000000000002",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
});

/**
 * In-process fake `pi --mode rpc` for races and failures a live Pi cannot
 * produce on demand: captures every stdin record, auto-acks requests, and lets
 * tests push protocol events to stdout. Behaviour a real Pi can show belongs
 * in a replay fixture instead (see PiAdapterV2.testkit.ts).
 */
const makeFakePiWithResponses = Effect.fnUntraced(function* (
  override?: (request: PiRpcRecord, response: PiRpcRecord) => Effect.Effect<PiRpcRecord>,
) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const ended = yield* Deferred.make<never, PlatformError.PlatformError>();
  const requests = yield* Queue.unbounded<PiRpcRecord>();
  const entriesQueue: Array<unknown> = [];
  let sessionEntries: ReadonlyArray<ReturnType<typeof sessionMessage>> | undefined;
  let forkFile: string | undefined;
  const messagesQueue: Array<unknown> = [];
  const stateQueue: Array<Record<string, unknown>> = [];
  const statsQueue: Array<unknown> = [];
  const allRequests: Array<PiRpcRecord> = [];
  let deferState = false;
  let stateStarted: Deferred.Deferred<void> | undefined;
  let deferredStateRequest: PiRpcRecord | undefined;
  let rejectQueueClear = false;
  let failState = false;
  let vetoSwitch = false;
  let failFork = false;
  let vetoNewSession = false;
  let deferredLifecycle: string | undefined;
  let sessionFile = FAKE_SESSION_FILE;
  let sessionGeneration = 0;
  let models: ReadonlyArray<unknown> = [];
  let isStreaming: boolean | null = null;
  let stdinBuffer = "";
  const extensionCommand = (message: unknown) =>
    [
      `/${PI_T3_PREPARED_COMPACTION_COMMAND}`,
      `/${PI_T3_COMPACTION_POINT_COMMAND}`,
      `/${PI_T3_SKILL_RANGE_COMMAND}`,
    ].some((command) => String(message).startsWith(command));

  const emit = (record: PiRpcRecord, chunkBytes?: number) =>
    Effect.gen(function* () {
      const bytes = new TextEncoder().encode(`${encodeJsonLine(record)}\n`);
      const size = chunkBytes ?? bytes.byteLength;
      for (let offset = 0; offset < bytes.byteLength; offset += size) {
        yield* Queue.offer(stdout, bytes.subarray(offset, offset + size));
      }
    });

  const respondTo = (record: PiRpcRecord): PiRpcRecord | null => {
    if (typeof record["id"] !== "string" && !(record["type"] === "prompt" && isStreaming !== null))
      return null;
    const base = {
      type: "response",
      id: record["id"],
      command: String(record["type"]),
      success: true,
    };
    switch (record["type"]) {
      case "get_state":
        if (failState) {
          failState = false;
          return { ...base, success: false, error: "state unavailable" };
        }
        // Queued data overrides fields of the recorded idle state, so a test
        // that only cares about the session file still gets a real shape.
        return {
          ...base,
          data: {
            ...recordedIdleState(sessionFile),
            isStreaming: isStreaming ?? false,
            ...stateQueue.shift(),
          },
        };
      case "prompt":
        if (extensionCommand(record["message"])) {
          return { ...base, data: { disposition: "handled" } };
        }
        if (isStreaming && record["streamingBehavior"] === undefined) {
          return {
            ...base,
            success: false,
            error:
              "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          };
        }
        return isStreaming && record["streamingBehavior"] === "steer"
          ? { ...base, data: { disposition: "queued" } }
          : base;
      case "clear_queue":
        return rejectQueueClear
          ? { ...base, success: false, error: "Unknown command: clear_queue" }
          : { ...base, data: { steering: ["Do more work"], followUp: [] } };
      case "get_available_models":
        return { ...base, data: { models } };
      case "new_session": {
        const cancelled = vetoNewSession;
        vetoNewSession = false;
        if (!cancelled) sessionFile = `/fake/new-${++sessionGeneration}.jsonl`;
        return { ...base, data: { cancelled } };
      }
      case "switch_session": {
        const cancelled = vetoSwitch;
        vetoSwitch = false;
        return { ...base, data: { cancelled } };
      }
      case "get_entries":
        return {
          ...base,
          data: entriesQueue.shift() ?? {
            entries: sessionEntries ?? [],
            leafId: sessionEntries?.at(-1)?.id ?? null,
          },
        };
      case "get_messages":
        return { ...base, data: messagesQueue.shift() ?? { messages: [] } };
      case "get_session_stats":
        return { ...base, data: statsQueue.shift() ?? {} };
      case "fork":
        if (failFork) {
          failFork = false;
          return { ...base, success: false, error: "Invalid entry ID for forking" };
        }
        if (sessionEntries !== undefined && forkFile !== undefined) {
          const index = sessionEntries.findIndex((entry) => entry.id === record["entryId"]);
          if (index === -1)
            return { ...base, success: false, error: "Invalid entry ID for forking" };
          sessionEntries = sessionEntries.slice(0, index);
          sessionFile = forkFile;
        }
        return { ...base, data: { text: "Hello pi", cancelled: false } };
      default:
        return base;
    }
  };

  const handleStdinChunk = (chunk: Uint8Array) =>
    Effect.gen(function* () {
      stdinBuffer += new TextDecoder().decode(chunk);
      while (true) {
        const newline = stdinBuffer.indexOf("\n");
        if (newline === -1) return;
        const line = stdinBuffer.slice(0, newline);
        stdinBuffer = stdinBuffer.slice(newline + 1);
        if (line.length === 0) continue;
        const record = decodeJsonLine(line) as PiRpcRecord;
        allRequests.push(record);
        yield* Queue.offer(requests, record);
        if (record["type"] === "get_state" && deferState) {
          deferState = false;
          deferredStateRequest = record;
          if (stateStarted !== undefined) {
            yield* Deferred.succeed(stateStarted, undefined);
            stateStarted = undefined;
          }
          continue;
        }
        if (record["type"] === deferredLifecycle) {
          deferredLifecycle = undefined;
          continue;
        }
        const response = respondTo(record);
        if (response !== null)
          yield* emit(override === undefined ? response : yield* override(record, response));
      }
    });

  let lastSpawn: { readonly args: ReadonlyArray<string>; readonly env: NodeJS.ProcessEnv } = {
    args: [],
    env: {},
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (ChildProcess.isStandardCommand(command)) {
        lastSpawn = {
          args: command.args,
          env: command.options.env ?? {},
        };
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(FAKE_PID),
        exitCode: Deferred.await(ended),
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(handleStdinChunk),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const takeRequest = (type: string): Effect.Effect<PiRpcRecord> =>
    Effect.gen(function* () {
      while (true) {
        const record = yield* Queue.take(requests);
        if (record["type"] === type) return record;
      }
    });

  return {
    spawner,
    emit,
    takeRequest,
    switchSessionFile: (path) => {
      sessionFile = path;
    },
    queueEntries: (data) => entriesQueue.push(data),
    setSessionEntries: (entries, file) => {
      sessionEntries = entries;
      forkFile = file;
    },
    queueMessages: (data) => messagesQueue.push(data),
    deferNextState: (started) => {
      stateStarted = started;
      deferState = true;
    },
    resolveDeferredState: (data) =>
      Effect.gen(function* () {
        const record = deferredStateRequest;
        assert.isDefined(record);
        deferredStateRequest = undefined;
        yield* emit({
          type: "response",
          id: record!["id"],
          command: "get_state",
          success: true,
          data,
        });
      }),
    rejectQueueClear: () => {
      rejectQueueClear = true;
    },
    failNextState: () => {
      failState = true;
    },
    deferNextLifecycle: (type) => {
      deferredLifecycle = type;
    },
    deferNextPrompt: () => {
      deferredLifecycle = "prompt";
    },
    deferNextModelSelection: () => {
      deferredLifecycle = "set_model";
    },
    queueModels: (value) => {
      models = value;
    },
    vetoNextNewSession: () => {
      vetoNewSession = true;
    },
    allRequests: () => allRequests,
    vetoNextSwitch: () => {
      vetoSwitch = true;
    },
    failNextFork: () => {
      failFork = true;
    },
    queueState: (data) => stateQueue.push(data),
    setStreaming: (streaming) => {
      isStreaming = streaming;
    },
    queueStats: (data) => statsQueue.push(data),
    emitLine: (line) =>
      Queue.offer(stdout, new TextEncoder().encode(`${line}\n`)).pipe(Effect.asVoid),
    closeStdout: Effect.andThen(
      Queue.end(stdout),
      Deferred.fail(
        ended,
        PlatformError.systemError({
          _tag: "Unknown",
          module: "ChildProcess",
          method: "exitCode",
        }),
      ),
    ).pipe(Effect.asVoid),
    lastSpawn: () => lastSpawn,
  } satisfies FakePi;
});

const makeFakePi: Effect.Effect<FakePi> = makeFakePiWithResponses();

const makeAdapter = Effect.fnUntraced(function* (
  fake: FakePi,
  launchArgs = "",
  forkFake?: FakePi,
  continuationRequests?: PiAdapterV2Options["continuationRequests"],
  flavor?: PiAdapterV2Options["flavor"],
  environment: NodeJS.ProcessEnv = {},
) {
  const spawner =
    forkFake === undefined
      ? fake.spawner
      : ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--fork")
            ? forkFake.spawner.spawn(command)
            : fake.spawner.spawn(command),
        );
  // Continuation cases go through the driver, which wires the offer from the
  // environment the way production does.
  if (continuationRequests !== undefined) {
    return yield* PiAdapterV2Driver.create({
      instanceId: PI_INSTANCE_ID,
      displayName: undefined,
      enabled: true,
      environment: [],
      config: { enabled: true, binaryPath: "pi", launchArgs, customModels: [] },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
        ...continuationRequests,
        take: Effect.never,
      }),
    );
  }
  return yield* makePiAdapterV2({
    instanceId: flavor ? ProviderInstanceId.make(flavor.kind) : PI_INSTANCE_ID,
    settings: { enabled: true, binaryPath: flavor?.command ?? "pi", launchArgs, customModels: [] },
    ...(flavor ? { flavor } : {}),
    environment,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
});

const openRuntime = Effect.fnUntraced(function* (
  fake: FakePi,
  model = "default",
  threadId = THREAD_ID,
  providerSessionId = SESSION_ID,
  forkFake?: FakePi,
  continuationRequests?: PiAdapterV2Options["continuationRequests"],
  stepCode?: { policy: typeof runtimePolicy },
  initialNativeThreadId?: string,
  backgroundCompaction: Effect.Effect<boolean> = Effect.succeed(false),
) {
  const adapter = yield* makeAdapter(
    fake,
    "",
    forkFake,
    continuationRequests,
    stepCode ? STEP_CODE_FLAVOR : undefined,
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId,
    modelSelection: { instanceId: adapter.instanceId, model },
    backgroundCompaction,
    ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
    runtimePolicy: stepCode?.policy ?? runtimePolicy,
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  return { runtime, takeEvent };
});

const makeAppThread = Effect.fnUntraced(function* (model: string, threadId = THREAD_ID) {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: "project:fixture:pi" as OrchestrationV2AppThread["projectId"],
    title: "Pi test thread",
    providerInstanceId: PI_INSTANCE_ID,
    modelSelection: modelSelection(model),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  model = "default",
  attachments: ReadonlyArray<ChatAttachment> = [],
  text = "Hello pi",
  selection?: ModelSelection,
  runOrdinal = 1,
  threadId = THREAD_ID,
  continuation = false,
  policy = runtimePolicy,
  requestLength?: number,
) {
  const appThread = yield* makeAppThread(model, threadId);
  const runId = RunId.make(`run:${threadId}:${runOrdinal}`);
  yield* runtime.startTurn({
    appThread,
    threadId,
    runId,
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread,
    message: {
      messageId: `message:${threadId}:${runOrdinal}` as never,
      text,
      ...(requestLength === undefined ? {} : { requestLength }),
      attachments,
      createdBy: continuation ? "agent" : "user",
      creationSource: continuation ? "provider" : "web",
    },
    modelSelection: selection ?? modelSelection(model),
    runtimePolicy: policy,
  });
});

const expectModelFailure = (errorMessage: string, expectedClass = "provider_error") =>
  Effect.gen(function* () {
    const fake = yield* makeFakePi;
    const { runtime, takeEvent } = yield* openRuntime(fake);
    const providerThread = yield* runtime.ensureThread({
      threadId: THREAD_ID,
      modelSelection: modelSelection("default"),
      runtimePolicy,
    });
    yield* startTurn(runtime, providerThread);
    yield* fake.takeRequest("prompt");
    yield* fake.emit({ type: "agent_start" });
    yield* fake.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage,
      },
    });
    yield* fake.emit({ type: "agent_settled" });

    const sessionError = yield* takeEvent(
      (event) =>
        event.type === "provider_session.updated" && event.providerSession.status === "error",
    );
    assert.isTrue(
      sessionError.type === "provider_session.updated" &&
        sessionError.providerSession.lastError === errorMessage,
    );
    const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
    assert.isTrue(
      terminal.type === "turn.terminal" &&
        terminal.status === "failed" &&
        terminal.failure.message === errorMessage &&
        terminal.failure.class === expectedClass,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest));

describe("PiAdapterV2", () => {
  it.effect(
    "sums final assistant usage across steps without double-counting streaming samples",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const usage = {
          input: 7,
          output: 3,
          cacheRead: 10,
          cacheWrite: 2,
          reasoning: 1,
          totalTokens: 22,
        };
        for (let step = 0; step < 2; step++) {
          yield* fake.emit({ type: "message_update", usage });
          yield* fake.emit({ type: "message_end", message: { role: "assistant", usage } });
        }
        yield* fake.emit({ type: "agent_settled" });
        const event = yield* takeEvent(
          (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "completed",
        );
        assert.deepEqual(
          event.type === "provider_turn.updated" && event.providerTurn.turnTokenUsage,
          {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 38,
            outputTokens: 6,
            cachedInputTokens: 20,
            cacheCreationTokens: 4,
            reasoningTokens: 2,
          },
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
  it.effect.each([false, true])(
    "completes a resumed user turn before native wake events arrive, Pi streaming=%s",
    (streaming) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.setStreaming(streaming);
        yield* runtime.resumeThread({ providerThread });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Resumed prompt completed" }],
            stopReason: "stop",
          },
        });
        fake.queueState({ isStreaming: false });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("identifies the current request to the skill hook without editing the prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const text = "$old\n$new";
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        text,
        undefined,
        1,
        THREAD_ID,
        false,
        runtimePolicy,
        4,
      );
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "/t3-skill-range 5 9 9");
      assert.equal((yield* fake.takeRequest("prompt"))["message"], text);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends the session as stopped when Pi exits while no turn is running", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake, "");
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const statuses: Array<{ status: string; lastError: string | null | undefined }> = [];
      const drained = yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "provider_session.updated")
              statuses.push({
                status: event.providerSession.status,
                lastError: event.providerSession.lastError,
              });
          }),
        ),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.closeStdout;
      const exit = yield* Fiber.join(drained);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepEqual(statuses.at(-1), { status: "stopped", lastError: null });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "serializes rollback fork hooks with native wake ownership, wake=%s",
    (nativeWake) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.deferNextLifecycle("fork");
        const rollingBack = yield* runtime
          .rollbackThread({
            providerThread,
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint-start"),
              appRunOrdinal: 0,
            },
            providerThreadTurns: [
              {
                id: ProviderTurnId.make("previous-turn"),
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("previous-node"),
                runAttemptId: null,
                nativeTurnRef: {
                  driver: PI_PROVIDER,
                  nativeId: "user-before-wake",
                  strength: "strong",
                },
                ordinal: 1,
                status: "completed",
                startedAt: providerThread.createdAt,
                completedAt: providerThread.createdAt,
              },
            ],
          })
          .pipe(Effect.result, Effect.forkScoped);
        const fork = yield* fake.takeRequest("fork");
        const overlappingTurn = yield* startTurn(runtime, providerThread).pipe(Effect.result);
        assert.equal(overlappingTurn._tag, "Failure");
        const overlappingRegistration = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
          })
          .pipe(Effect.result);
        assert.equal(overlappingRegistration._tag, "Failure");
        yield* fake.emit({
          type: "extension_ui_request",
          id: "fork-hook-dialog",
          method: "confirm",
          title: "Restore this branch?",
        });
        const forkDialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(forkDialog.type === "runtime_request.updated");
        if (forkDialog.type !== "runtime_request.updated") return;
        assert.isNull(forkDialog.runtimeRequest.providerTurnId);
        yield* runtime.respondToRuntimeRequest({
          requestId: forkDialog.runtimeRequest.id,
          decision: "accept",
        });
        yield* fake.takeRequest("extension_ui_response");
        if (nativeWake) {
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
          yield* fake.emit({
            type: "message_update",
            assistantMessageEvent: {
              type: "text_end",
              contentIndex: 0,
              content: "Discarded branch wake output",
            },
          });
          yield* fake.emit({ type: "agent_settled" });
          const retired = yield* takeEvent(
            (event) =>
              event.type === "provider_session.updated" &&
              event.providerSession.status === "stopped",
          ).pipe(Effect.as(true), Effect.raceFirst(Queue.take(offers).pipe(Effect.as(false))));
          assert.isTrue(retired, "Pi offered native work while rollback was changing its binding");
          const result = yield* Fiber.join(rollingBack);
          assert.equal(result._tag, "Failure");
          assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
          const staleTurn = yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Synthetic wake",
            undefined,
            1,
            THREAD_ID,
            true,
          ).pipe(Effect.result);
          assert.equal(staleTurn._tag, "Failure");
          assert.isFalse(fake.allRequests().some((request) => request["type"] === "prompt"));
          return;
        }
        fake.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
        yield* fake.emit({
          type: "response",
          id: fork["id"],
          command: "fork",
          success: true,
          data: { cancelled: false },
        });
        const result = yield* Fiber.join(rollingBack);
        assert.equal(result._tag, "Success");
        if (result._tag !== "Success") return;
        assert.equal(
          result.success.providerThread.nativeThreadRef?.nativeId,
          "/fake/rolled-back-session.jsonl",
        );
        yield* startTurn(runtime, result.success.providerThread);
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], "Hello pi");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "retains native wake ownership after a rejected joining prompt, compaction aborted=%s",
    (aborted) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.takeRequest("get_state");
        yield* fake.emit({ type: "agent_start" });
        yield* Queue.take(offers);
        yield* fake.emit({ type: "agent_settled" });
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const rejection = "Cannot submit a prompt while compaction is in progress.";
        yield* fake.emit({ type: "response", command: "prompt", success: false, error: rejection });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "native-compaction-dialog",
          method: "confirm",
          title: "Continue native work?",
        });
        const dialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(dialog.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNotNull(dialog.runtimeRequest.providerTurnId);
        yield* runtime.respondToRuntimeRequest({
          requestId: dialog.runtimeRequest.id,
          decision: "accept",
        });
        yield* fake.takeRequest("extension_ui_response");
        if (aborted) {
          yield* fake.emit({ type: "compaction_end", result: null, aborted: true });
          const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
          assert.isTrue(
            terminal.type === "turn.terminal" &&
              terminal.status === "failed" &&
              terminal.failure.message === rejection,
          );
          return;
        }
        fake.queueState({ isStreaming: true });
        yield* fake.emit({
          type: "compaction_end",
          result: { summary: "Native compaction finished" },
          willRetry: true,
        });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_end",
            contentIndex: 0,
            content: "Native work completed",
          },
        });
        const message = yield* takeEvent((event) => event.type === "message.updated");
        assert.isTrue(message.type === "message.updated" && message.message.runId !== null);
        yield* fake.takeRequest("get_state");
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(
          terminal.type === "turn.terminal" &&
            terminal.status === "failed" &&
            terminal.failure.message === rejection,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects rollback while native wake output is awaiting ownership", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* Queue.take(offers);
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Current branch wake output",
        },
      });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "ready",
      );
      const rolledBack = yield* runtime
        .rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              id: ProviderTurnId.make("previous-turn"),
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("previous-node"),
              runAttemptId: null,
              nativeTurnRef: {
                driver: PI_PROVIDER,
                nativeId: "user-before-wake",
                strength: "strong",
              },
              ordinal: 1,
              status: "completed",
              startedAt: providerThread.createdAt,
              completedAt: providerThread.createdAt,
            },
          ],
        })
        .pipe(Effect.result);
      assert.equal(
        rolledBack._tag,
        "Failure",
        "Rollback changed the native session while its wake was still buffered",
      );
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "fork"));
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Synthetic wake",
        undefined,
        1,
        THREAD_ID,
        true,
      );
      const message = yield* takeEvent((event) => event.type === "message.updated");
      assert.equal(
        message.type === "message.updated" && message.message.text,
        "Current branch wake output",
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers model-selection dialogs before a user turn claims a native wake", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        { offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid) },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* Queue.take(offers);
      const requests: Array<
        Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "runtime_request.updated" }>
      > = [];
      fake.deferNextModelSelection();
      const starting = yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Continue the review",
        modelSelection("xai/grok-4.6"),
      ).pipe(Effect.forkScoped);
      const modelRequest = yield* fake.takeRequest("set_model");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "model-selection-dialog",
        method: "confirm",
        title: "Use this model?",
      });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => {
        if (event.type === "runtime_request.updated") requests.push(event);
        return (
          event.type === "provider_session.updated" && event.providerSession.status === "ready"
        );
      });
      const dialog = requests[0]?.runtimeRequest;
      assert.isDefined(dialog, "Pi buffered the dialog needed to finish model selection");
      assert.equal(requests[0]?.threadId, THREAD_ID);
      assert.isNull(dialog!.providerTurnId);
      yield* runtime.respondToRuntimeRequest({ requestId: dialog!.id, decision: "accept" });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["id"], "model-selection-dialog");
      assert.isTrue(response["confirmed"]);
      yield* fake.emit({
        type: "response",
        id: modelRequest["id"],
        command: "set_model",
        success: true,
        data: { provider: "xai", id: "grok-4.6" },
      });
      yield* Fiber.join(starting);
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(prompt["message"], "Continue the review");
      assert.equal(prompt["streamingBehavior"], "steer");
      const resolved = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.id === dialog!.id,
      );
      assert.isTrue(
        resolved.type === "runtime_request.updated" &&
          resolved.runtimeRequest.status === "resolved",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts a wake during same-file registration without a prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers).pipe(
        Effect.raceFirst(
          takeEvent(
            (event) =>
              event.type === "provider_session.updated" && event.providerSession.status === "error",
          ).pipe(
            Effect.andThen(Effect.sync(() => assert.fail("Pi killed a routable native wake"))),
          ),
        ),
      );
      assert.equal(offer.threadId, THREAD_ID);
      assert.equal(offer.providerThreadId, providerThread.id);
      assert.equal(offer.delivery, "adapter_buffered");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      yield* Fiber.join(registering);
      let dispatchCommitted = false;
      yield* offer.dispatchIfCurrent!(
        Effect.sync(() => {
          dispatchCommitted = true;
        }),
      );
      assert.isTrue(dispatchCommitted);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "Background review finished",
        },
      });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "ready",
      );
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Synthetic wake",
        undefined,
        1,
        THREAD_ID,
        true,
      );
      const message = yield* takeEvent((event) => event.type === "message.updated");
      assert.equal(
        message.type === "message.updated" && message.message.text,
        "Background review finished",
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
      assert.equal(fake.allRequests().filter((request) => request["type"] === "prompt").length, 0);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      let dispatched = false;
      yield* offer.dispatchIfCurrent!(
        Effect.sync(() => {
          dispatched = true;
        }),
      );
      assert.isFalse(dispatched);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "a user prompt takes the wake without premature settlement, native wake settled=%s",
    (settled) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        if (settled) {
          yield* fake.emit({ type: "agent_settled" });
          yield* takeEvent(
            (event) =>
              event.type === "provider_session.updated" && event.providerSession.status === "ready",
          );
        }
        yield* startTurn(runtime, providerThread);
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], "Hello pi");
        assert.equal(prompt["streamingBehavior"], "steer");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "owned-dialog",
          method: "confirm",
          title: "Continue?",
        });
        const dialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(dialog.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNotNull(dialog.runtimeRequest.providerTurnId);
        yield* offer.clearIfCurrent!();
        yield* runtime.respondToRuntimeRequest({
          requestId: dialog.runtimeRequest.id,
          decision: "accept",
        });
        const response = yield* fake.takeRequest("extension_ui_response");
        assert.isTrue(response["confirmed"]);
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_end",
            contentIndex: 0,
            content: "User prompt completed",
          },
        });
        yield* fake.emit({ type: "agent_settled" });
        const message = yield* takeEvent(
          (event) =>
            event.type === "message.updated" && event.message.text === "User prompt completed",
        );
        assert.isTrue(message.type === "message.updated" && message.message.runId !== null);
        yield* takeEvent((event) => event.type === "turn.terminal");
        let dispatched = false;
        yield* offer.dispatchIfCurrent!(
          Effect.sync(() => {
            dispatched = true;
          }),
        );
        assert.isFalse(dispatched);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "defers a wake's late settlement until the joined user prompt is acknowledged, aborted=%s",
    (aborted) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        yield* Queue.take(offers);
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_settled", aborted });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "notify",
          message: "Ordering barrier",
        });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "notify",
        );
        assert.equal(runtime.providerSession.status, "running");
        fake.queueState({ isStreaming: true });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.takeRequest("get_state");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { aborted: false, resumes: false, expected: "completed" },
    { aborted: true, resumes: false, expected: "interrupted" },
    { aborted: true, resumes: true, expected: "completed" },
  ])(
    "settles a completed wake, aborted=$aborted, resumes=$resumes",
    ({ aborted, resumes, expected }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        yield* Queue.take(offers);
        yield* fake.emit({ type: "agent_settled", aborted });
        yield* takeEvent(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "ready",
        );
        yield* startTurn(runtime, providerThread, "default", [], "/hello");
        yield* fake.takeRequest("prompt");
        if (resumes) yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        if (resumes) yield* fake.emit({ type: "agent_settled", aborted: false });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === expected);
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Stale continuation",
          undefined,
          2,
          THREAD_ID,
          true,
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "prompt").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a pending wake on its thread and lets Stop retire its process", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const otherThread = {
        ...providerThread,
        appThreadId: ThreadId.make("other-thread"),
        id: ProviderThreadId.make("other-provider-thread"),
      };
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime
        .resumeThread({ providerThread: otherThread })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(reading);
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers);
      yield* fake.resolveDeferredState(recordedIdleState("/fake/other-session.jsonl"));
      assert.equal((yield* Fiber.join(registering))._tag, "Failure");
      assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(otherThread));
      const failure = yield* runtime
        .resumeThread({ providerThread: otherThread })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterResumeThreadError");
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: ProviderTurnId.make("settled-turn"),
        requestRuntimeRestart: true,
      });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "stopped",
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      let dispatched = false;
      yield* offer.dispatchIfCurrent!(
        Effect.sync(() => {
          dispatched = true;
        }),
      );
      assert.isFalse(dispatched);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["archive", "stop", "transport death"] as const)(
    "retiring a wake by %s cancels visible dialogs and invalidates its offer",
    (retirement) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        yield* fake.emit({
          type: "extension_ui_request",
          id: "wake-dialog",
          method: "confirm",
          title: "Continue background work?",
        });
        const dialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(dialog.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNull(dialog.runtimeRequest.providerTurnId);
        if (retirement === "archive") yield* offer.clearIfCurrent!();
        else if (retirement === "stop") {
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: ProviderTurnId.make("settled-turn"),
            requestRuntimeRestart: true,
          });
        } else yield* fake.closeStdout;
        let requestCancelled = false;
        let nodeCancelled = false;
        let itemCancelled = false;
        yield* takeEvent((event) => {
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.id === dialog.runtimeRequest.id
          )
            requestCancelled = event.runtimeRequest.status === "cancelled";
          if (event.type === "node.updated" && event.node.id === dialog.runtimeRequest.nodeId)
            nodeCancelled = event.node.status === "cancelled";
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nodeId === dialog.runtimeRequest.nodeId
          )
            itemCancelled = event.turnItem.status === "cancelled";
          return (
            event.type === "provider_session.updated" &&
            event.providerSession.status ===
              (retirement === "transport death" ? "error" : "stopped")
          );
        });
        assert.isTrue(requestCancelled, "Retired wake left a pending runtime request");
        assert.isTrue(nodeCancelled);
        assert.isTrue(itemCancelled);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        let dispatched = false;
        yield* offer.dispatchIfCurrent!(
          Effect.sync(() => {
            dispatched = true;
          }),
        );
        assert.isFalse(dispatched);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops provider-initiated work that has no SSHCode turn owner", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      yield* fake.emit({ type: "agent_start" });

      const sessionError = yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "error",
      );
      assert.isTrue(
        sessionError.type === "provider_session.updated" &&
          sessionError.providerSession.lastError?.includes("invisible tool execution") === true,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["session", "process"] as const)("cleans up detached work on Pi %s exit", (exit) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const scopeStopped = yield* Deferred.make<void>();
      let processReleased = false;
      const stopped: Array<{ unit: string; processReleased: boolean }> = [];
      yield* Effect.gen(function* () {
        yield* openRuntime({
          ...fake,
          spawner: ChildProcessSpawner.make((command) =>
            Effect.acquireRelease(
              fake.spawner
                .spawn(command)
                .pipe(
                  Effect.map((child) =>
                    ChildProcessSpawner.makeHandle({ ...child, exitCode: Deferred.await(exited) }),
                  ),
                ),
              () =>
                Effect.sync(() => {
                  processReleased = true;
                }),
            ),
          ),
        });
        assert.deepStrictEqual(stopped, []);
        if (exit === "process") {
          // Stdout stays open as it would for a child holding the inherited pipe.
          yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(19));
          yield* Deferred.await(scopeStopped);
          assert.isFalse(processReleased);
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t3code-pi-test.scope" }),
          stop: (unit) =>
            Effect.sync(() => void stopped.push({ unit, processReleased })).pipe(
              Effect.andThen(Deferred.succeed(scopeStopped, undefined)),
              Effect.asVoid,
            ),
        }),
      );
      assert.deepStrictEqual(stopped, [
        { unit: "t3code-pi-test.scope", processReleased: exit === "session" },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { ending: "a kill", signal: "SIGKILL", message: "Pi was killed by signal SIGKILL." },
    { ending: "code 0", code: 0, message: "Pi process exited unexpectedly with code 0." },
  ])("says how Pi ended when a turn is lost to $ending", ({ signal, code, message }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const exited = yield* Deferred.make<
        ChildProcessSpawner.ExitCode,
        PlatformError.PlatformError
      >();
      const { runtime, takeEvent } = yield* openRuntime({
        ...fake,
        spawner: ChildProcessSpawner.make((command) =>
          fake.spawner
            .spawn(command)
            .pipe(
              Effect.map((child) =>
                ChildProcessSpawner.makeHandle({ ...child, exitCode: Deferred.await(exited) }),
              ),
            ),
        ),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* signal === undefined
        ? Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code))
        : Deferred.fail(
            exited,
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "exitCode",
              cause: new Error(`Process interrupted due to receipt of signal: '${signal}'`),
            }),
          );
      yield* fake.closeStdout;
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.failure?.message, message);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("skips stray output of an extension and ends the turn on a broken record", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const exited = yield* Deferred.make<
        ChildProcessSpawner.ExitCode,
        PlatformError.PlatformError
      >();
      const stopped = yield* Deferred.make<boolean>();
      const { runtime, takeEvent } = yield* openRuntime({
        ...fake,
        spawner: ChildProcessSpawner.make((command) =>
          fake.spawner.spawn(command).pipe(
            Effect.map((child) =>
              ChildProcessSpawner.makeHandle({
                ...child,
                exitCode: Deferred.await(exited),
                kill: () =>
                  Deferred.fail(
                    exited,
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "ChildProcess",
                      method: "exitCode",
                      cause: new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
                    }),
                  ).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      }).pipe(
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t3code-pi-test.scope" }),
          stop: (_, killed) => Deferred.succeed(stopped, killed === true).pipe(Effect.asVoid),
        }),
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      for (const line of [
        "[my-extension] loaded",
        // An object printed over several lines, and an update whose text comes again.
        "{\n  port: 1\n}",
        '{"type":"message_update","assistantMessageEvent":{"type":"text_de',
      ])
        yield* fake.emitLine(line);
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "bash",
        args: { command: "pnpm build" },
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      yield* fake.emitLine('{"type":"tool_execution_end","toolCallId":"call-1","resu');
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert(terminal.type === "turn.terminal");
      assert.equal(terminal.failure?.message, UNREADABLE_OUTPUT);
      // The transport escalated its own stop. This SIGKILL cannot be an OOM.
      assert.isFalse(yield* Deferred.await(stopped));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("injects the T3 MCP extension and bearer when a session exists", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-pi-mcp"),
        threadId: THREAD_ID,
        providerSessionId: "mcp-session-pi",
        providerInstanceId: PI_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-pi-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakePi;
      yield* openRuntime(fake);
      const spawn = fake.lastSpawn();
      assert.isTrue(spawn.args.includes("--extension"));
      const extensions = spawn.args.flatMap((arg, index) =>
        arg === "--extension" ? [spawn.args[index + 1]] : [],
      );
      assert.isFalse(spawn.args.includes("--no-extensions"));
      assert.isTrue(extensions.some((path) => path?.endsWith("pi-t3-mcp-extension.ts")));
      assert.equal(spawn.env.T3_MCP_URL, "http://127.0.0.1:43123/mcp");
      assert.equal(spawn.env.T3_MCP_BEARER_TOKEN, "secret-pi-token");
      assert.equal(spawn.env.T3_PI_RUNTIME_MODE, "full-access");
      assert.equal(spawn.env.T3CODE_THREAD_ID, THREAD_ID);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "resumes a persisted session at spawn without replacing it or clearing model selection",
    () =>
      Effect.gen(function* () {
        const original = yield* openRuntime(yield* makeFakePi);
        const persisted = yield* original.runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          undefined,
          FAKE_SESSION_FILE,
        );
        const args = fake.lastSpawn().args;
        assert.include(args, "--session");
        assert.equal(args[args.indexOf("--session") + 1], FAKE_SESSION_FILE);
        assert.notInclude(args, "--no-session");
        assert.notInclude(args, "--no-extensions");
        assert.include(args, "--extension");

        // Startup extensions can hold Pi's first reply past the ordinary request deadline.
        const reading = yield* Deferred.make<void>();
        fake.deferNextState(reading);
        const registering = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
            existingProviderThread: persisted,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        yield* TestClock.adjust(Duration.millis(16_820));
        yield* fake.resolveDeferredState({
          ...recordedIdleState(FAKE_SESSION_FILE.replace("/--workspace--/", "/--workspace--/./")),
        });
        const providerThread = yield* Fiber.join(registering);
        assert.equal(providerThread.id, persisted.id);
        assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
        yield* startTurn(runtime, providerThread, "anthropic/claude-sonnet");
        assert.equal((yield* fake.takeRequest("prompt"))["message"], "Hello pi");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        const resumed = yield* runtime.resumeThread({ providerThread });
        fake.queueState({ model: { provider: "anthropic", id: "claude-sonnet" } });
        yield* startTurn(runtime, resumed, "anthropic/claude-sonnet", [], "Continue", undefined, 2);
        assert.equal((yield* fake.takeRequest("prompt"))["message"], "Continue");
        assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
        assert.equal(
          fake.allRequests().filter((request) => request.type === "set_model").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("creates a fresh session when cold resume is bypassed before registration", () =>
    Effect.gen(function* () {
      const original = yield* openRuntime(yield* makeFakePi);
      const persisted = yield* original.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        undefined,
        undefined,
        FAKE_SESSION_FILE,
      );
      const fresh = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...persisted, nativeThreadRef: null },
      });
      assert.equal(fresh.id, persisted.id);
      assert.notEqual(fresh.nativeThreadRef?.nativeId, persisted.nativeThreadRef?.nativeId);
      assert.equal(
        fake.allRequests().filter((request) => request.type === "new_session").length,
        1,
      );
      assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reserves registration during its state read and releases it on interruption", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "anthropic/claude-sonnet");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      const overlappingTurn = yield* startTurn(runtime, providerThread).pipe(Effect.result);
      assert.equal(overlappingTurn._tag, "Failure", "A turn was accepted during registration");
      const overlappingResume = yield* runtime.resumeThread({ providerThread }).pipe(Effect.result);
      assert.equal(overlappingResume._tag, "Failure");
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      const resumed = yield* Fiber.join(registering);

      const interruptedRead = yield* Deferred.make<void>();
      fake.deferNextState(interruptedRead);
      const interrupted = yield* runtime
        .resumeThread({ providerThread: resumed })
        .pipe(Effect.forkChild);
      yield* Deferred.await(interruptedRead);
      yield* Fiber.interrupt(interrupted);
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      fake.failNextState();
      const failedRead = yield* runtime
        .resumeThread({ providerThread: resumed })
        .pipe(Effect.result);
      assert.equal(failedRead._tag, "Failure");

      fake.queueState({ model: { provider: "anthropic", id: "claude-sonnet" } });
      yield* startTurn(runtime, resumed, "anthropic/claude-sonnet", [], "Continue", undefined, 2);
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Continue");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
      assert.equal(fake.allRequests().filter((request) => request.type === "set_model").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("respawns without the session when Pi exits on an unusable spawn session", () =>
    Effect.gen(function* () {
      const original = yield* openRuntime(yield* makeFakePi);
      const persisted = yield* original.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // A cleared ref takes the new_session path, which must also run the recovery.
      for (const providerThread of [persisted, { ...persisted, nativeThreadRef: null }]) {
        const failed = yield* makeFakePi;
        const replacement = yield* makeFakePi;
        // The transport fails stdin and events together; awaiting this orders registration after both.
        const transportDown = yield* Deferred.make<void>();
        let spawnCount = 0;
        const fake = {
          ...replacement,
          spawner: ChildProcessSpawner.make((command) => {
            spawnCount++;
            if (spawnCount > 1) return replacement.spawner.spawn(command);
            // Exits at once so the transport is already down before registration runs.
            return failed.spawner.spawn(command).pipe(
              Effect.map((child) =>
                ChildProcessSpawner.makeHandle({
                  ...child,
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                  stdin: child.stdin.pipe(
                    Sink.ensuring(Deferred.succeed(transportDown, undefined)),
                  ),
                }),
              ),
            );
          }),
        };
        yield* failed.closeStdout;
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          undefined,
          FAKE_SESSION_FILE,
        );
        assert.include(failed.lastSpawn().args, "--session");
        yield* Deferred.await(transportDown);
        replacement.queueState({ sessionFile: "/fake/default-session.jsonl" });
        const resumed = yield* runtime.resumeThread({ providerThread });
        assert.equal(spawnCount, 2);
        assert.notInclude(replacement.lastSpawn().args, "--session");
        assert.include(replacement.lastSpawn().args, "--extension");
        const switched = replacement.allRequests().find((r) => r.type === "switch_session");
        if (providerThread.nativeThreadRef === null) {
          assert.isUndefined(switched);
          assert.notEqual(resumed.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
        } else {
          assert.equal(switched?.sessionPath, FAKE_SESSION_FILE);
          assert.equal(resumed.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
        }
        yield* startTurn(runtime, resumed);
        yield* replacement.takeRequest("prompt");
        yield* replacement.emit({ type: "agent_start" });
        yield* replacement.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects a resume while a turn is active", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const error = yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterResumeThreadError");
      assert.match(String(error.cause), /while a turn is active/);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("waits for a slow Pi resume without starting a replacement", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.deferNextLifecycle("switch_session");
      const resumed = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      const request = yield* fake.takeRequest("switch_session");
      yield* TestClock.adjust(Duration.millis(16_820));
      yield* fake.emit({
        type: "response",
        id: request.id,
        command: "switch_session",
        success: true,
        data: { cancelled: false },
      });
      assert.equal((yield* Fiber.join(resumed)).nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      assert.isFalse(fake.allRequests().some((request) => request.type === "new_session"));
      yield* startTurn(runtime, providerThread, "default");
      yield* fake.takeRequest("prompt");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a cancelled Pi session switch leaves no wake for the next registration", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: () => Effect.void,
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.deferNextLifecycle("switch_session");
      const resumed = yield* runtime
        .resumeThread({ providerThread })
        .pipe(Effect.flip, Effect.forkChild);
      const request = yield* fake.takeRequest("switch_session");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.emit({
        type: "response",
        id: request.id,
        command: "switch_session",
        success: true,
        data: { cancelled: true },
      });
      assert.match(String((yield* Fiber.join(resumed)).cause), /cancelled/);
      // The original file is still open. No new switch clears the cancelled attempt's frames.
      yield* runtime.resumeThread({ providerThread });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.emit({ type: "agent_start" });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "running",
      );
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a run Pi begins while its session opens joins the turn it was opened for", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers = yield* Queue.unbounded<string>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        { offer: ({ threadId }) => Queue.offer(offers, threadId).pipe(Effect.asVoid) },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.deferNextLifecycle("switch_session");
      const resumed = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      const request = yield* fake.takeRequest("switch_session");
      // Step Code goes on with an open goal before it answers.
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "response",
        id: request.id,
        command: "switch_session",
        success: true,
        data: { cancelled: false },
      });
      yield* Fiber.join(resumed);
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Went on" }],
          stopReason: "stop",
        },
      });
      fake.queueState({ isStreaming: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      // No empty run of its own follows.
      yield* TestClock.adjust(Duration.seconds(10));
      assert.equal(yield* Queue.size(offers), 0);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("Stop aborts a run Pi began by itself after the first one settled", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
      if (running.type !== "provider_turn.updated") return assert.fail("Missing turn");
      fake.setStreaming(true);
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: "round-two",
        args: { command: "make" },
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      yield* runtime.interruptTurn({ providerThread, providerTurnId: running.providerTurn.id });
      yield* fake.takeRequest("abort");
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("forks a resumed session recorded in another cwd into the runtime cwd", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fileSystem = yield* FileSystem.FileSystem;
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked-into-worktree.jsonl";
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const dir = yield* fileSystem.makeTempDirectoryScoped();
      const sessionAt = (sessionCwd: string) =>
        Effect.gen(function* () {
          const file = `${dir}/${sessionCwd.length}.jsonl`;
          yield* fileSystem.writeFileString(
            file,
            `${JSON.stringify({ type: "session", version: 3, id: "s", cwd: sessionCwd })}\n{}\n`,
          );
          return {
            ...providerThread,
            nativeThreadRef: { driver: PI_PROVIDER, nativeId: file, strength: "strong" as const },
          };
        });
      const lastSwitch = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "switch_session")
          .at(-1)?.sessionPath;

      const runtimeCwd = runtimePolicy.cwd ?? host.paths.cwd;
      const sameCwd = yield* sessionAt(runtimeCwd);
      yield* runtime.resumeThread({ providerThread: sameCwd });
      assert.equal(lastSwitch(), sameCwd.nativeThreadRef?.nativeId);
      assert.isFalse(forkFake.allRequests().some((request) => request.type === "get_state"));

      const otherCwd = yield* sessionAt(`${runtimeCwd}-original-checkout`);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: FAKE_SESSION_FILE });
      fake.queueState({ sessionFile: forkFile });
      const resumed = yield* runtime.resumeThread({ providerThread: otherCwd });
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], otherCwd.nativeThreadRef?.nativeId);
      assert.equal(lastSwitch(), forkFile);
      assert.equal(resumed.nativeThreadRef?.nativeId, forkFile);

      // A cold start may attach only a session recorded in this cwd; others take the fork above.
      for (const thread of [sameCwd, otherCwd]) {
        const coldFake = yield* makeFakePi;
        yield* openRuntime(
          coldFake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          undefined,
          thread.nativeThreadRef?.nativeId,
        );
        const coldArgs = coldFake.lastSpawn().args;
        assert.equal(
          coldArgs.includes("--session") ? coldArgs[coldArgs.indexOf("--session") + 1] : undefined,
          thread === sameCwd ? sameCwd.nativeThreadRef?.nativeId : undefined,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("recovers a fresh session when Pi exits during a switch", () =>
    Effect.gen(function* () {
      const first = yield* makeFakePi;
      const replacement = yield* makeFakePi;
      let launches = 0;
      const { runtime, takeEvent } = yield* openRuntime({
        ...first,
        spawner: ChildProcessSpawner.make((command) =>
          ++launches === 1 ? first.spawner.spawn(command) : replacement.spawner.spawn(command),
        ),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      first.queueState({ sessionFile: "/fake/other-session.jsonl" });
      first.deferNextLifecycle("switch_session");
      const resumed = yield* runtime
        .resumeThread({ providerThread })
        .pipe(Effect.result, Effect.forkChild);
      yield* first.takeRequest("switch_session");
      yield* first.closeStdout;
      yield* TestClock.adjust("1 second");
      assert.equal((yield* Fiber.join(resumed))._tag, "Failure");
      const fresh = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
        })
        .pipe(Effect.result);
      if (fresh._tag === "Failure") return assert.fail(String(fresh.failure.cause));
      assert.equal(launches, 2);
      assert.notEqual(
        fresh.success.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
      yield* startTurn(runtime, fresh.success);
      yield* replacement.takeRequest("prompt");
      yield* replacement.emit({ type: "agent_start" });
      yield* replacement.emit({ type: "agent_settled" });
      const ended = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(ended.type === "turn.terminal" && ended.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses a chat it answered in once its file is gone, so its history goes along", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/session.jsonl`;
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        undefined,
        undefined,
        file,
      );
      // As Pi does when it is started on a file that is gone.
      yield* fileSystem.writeFileString(file, "");
      const ref = (nativeId: string) => ({
        driver: PI_PROVIDER,
        nativeId,
        strength: "strong" as const,
      });
      const fresh = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const answered = {
        ...fresh,
        nativeThreadRef: ref(file),
        nativeConversationHeadRef: ref("last-entry"),
      };
      const switches = () =>
        fake.allRequests().filter((request) => request.type === "switch_session").length;
      const gone = yield* runtime.resumeThread({ providerThread: answered }).pipe(Effect.flip);
      assert.include(String(gone.cause), "record of this chat is gone");
      assert.equal(switches(), 0);
      const other = { ...answered, nativeThreadRef: ref(`${file}.other`) };
      yield* runtime.resumeThread({ providerThread: other }).pipe(Effect.flip);
      assert.equal(switches(), 0);
      // One without an answer yet has no file and nothing to lose.
      yield* runtime.resumeThread({
        providerThread: { ...answered, nativeConversationHeadRef: null },
      });
      assert.equal(switches(), 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("creates a distinct native session after a failed resume", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.vetoNextSwitch();
      yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);
      const replacement = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(replacement.id, providerThread.id);
      assert.notEqual(
        replacement.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
      assert.equal(
        fake.allRequests().filter((request) => request.type === "new_session").length,
        1,
      );
      yield* startTurn(runtime, replacement, "default");
      yield* fake.takeRequest("prompt");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["veto", "same identity"] as const)(
    "rejects a replacement with %s",
    (invalidReplacement) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        if (invalidReplacement === "veto") fake.vetoNextNewSession();
        else fake.queueState({ sessionFile: FAKE_SESSION_FILE });
        const error = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
            existingProviderThread: { ...providerThread, nativeThreadRef: null },
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterEnsureThreadError");
        assert.match(
          String(error.cause),
          invalidReplacement === "veto" ? /cancelled/ : /distinct session/,
        );
        yield* startTurn(runtime, providerThread, "default").pipe(Effect.flip);
        assert.isFalse(fake.allRequests().some((request) => request.type === "prompt"));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("retires a timed-out lifecycle process before a late switch can race replacement", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.deferNextLifecycle("switch_session");
      const resumed = yield* runtime
        .resumeThread({ providerThread })
        .pipe(Effect.flip, Effect.forkChild);
      const request = yield* fake.takeRequest("switch_session");
      yield* TestClock.adjust(Duration.seconds(60));
      const error = yield* Fiber.join(resumed);
      assert.match(String(error.cause), /timed out after 60000ms/);
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "error",
      );
      yield* fake.emit({
        type: "response",
        id: request.id,
        command: "switch_session",
        success: true,
        data: { cancelled: false },
      });
      yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
        })
        .pipe(Effect.flip);
      assert.isFalse(
        fake
          .allRequests()
          .some((request) => request.type === "new_session" || request.type === "prompt"),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "uses the lifecycle deadline for fresh sessions and drops replaced native metadata",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.deferNextLifecycle("new_session");
        fake.queueState({ sessionFile: "/fake/fresh-after-delay.jsonl" });
        const replacing = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
            existingProviderThread: {
              ...providerThread,
              nativeThreadRef: null,
              nativeConversationHeadRef: {
                driver: PI_PROVIDER,
                nativeId: "old-leaf",
                strength: "strong",
              },
              contextUsage: { usedTokens: 314_551, maxTokens: 1_000_000 },
            },
          })
          .pipe(Effect.forkChild);
        const request = yield* fake.takeRequest("new_session");
        yield* TestClock.adjust(Duration.millis(16_820));
        yield* fake.emit({
          type: "response",
          id: request.id,
          command: "new_session",
          success: true,
          data: { cancelled: false },
        });
        const replacement = yield* Fiber.join(replacing);
        assert.equal(replacement.nativeThreadRef?.nativeId, "/fake/fresh-after-delay.jsonl");
        assert.isNull(replacement.contextUsage);
        assert.isNull(replacement.nativeConversationHeadRef);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("replaces a native session when the first resume's state refresh fails", () =>
    Effect.gen(function* () {
      const original = yield* makeFakePi;
      const originalRuntime = yield* openRuntime(original);
      const providerThread = yield* originalRuntime.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      fake.failNextState();
      yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);
      const replacement = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.notEqual(
        replacement.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
      yield* startTurn(runtime, replacement, "default");
      yield* fake.takeRequest("prompt");
      assert.isTrue(fake.allRequests().some((request) => request.type === "new_session"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("retires an interrupted switch before accepting further requests", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.deferNextLifecycle("switch_session");
      const resumed = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* fake.takeRequest("switch_session");
      yield* Fiber.interrupt(resumed);
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "error",
      );
      yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
        })
        .pipe(Effect.flip);
      assert.isFalse(fake.allRequests().some((request) => request.type === "new_session"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("budgets legacy native history with Pi's selected model capacity", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({
        sessionFile: FAKE_SESSION_FILE,
        model: { provider: "anthropic", id: "large", contextWindow: 1_000_000 },
      });
      fake.queueModels([{ provider: "anthropic", id: "small", contextWindow: 32_000 }]);
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const budget = (model: string) =>
        handoffBudget({
          tokenCap: 16_000,
          userText: "$handoff",
          attachments: [],
          providerThread,
          nativeContextEstimate: 307_543,
          modelContextWindow: runtime.getModelContextWindow?.(modelSelection(model)),
        });
      assert.equal(budget("default"), 16_000);
      assert.equal(budget("anthropic/large"), 16_000);
      assert.equal(runtime.getModelContextWindow?.(modelSelection("anthropic/small")), 32_000);
      assert.equal(budget("anthropic/small"), 0);
      assert.isUndefined(runtime.getModelContextWindow?.(modelSelection("anthropic/unknown")));
      assert.isUndefined(
        runtime.getModelContextWindow?.({
          instanceId: ProviderInstanceId.make("other-pi"),
          model: "anthropic/large",
        }),
      );
      // New native sessions have their own default, even within one process.
      fake.queueState({
        sessionFile: "/fake/replacement.jsonl",
        model: { provider: "anthropic", id: "small", contextWindow: 32_000 },
      });
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(runtime.getModelContextWindow?.(modelSelection("default")), 32_000);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts the run's provider thread identity instead of minting a second row", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const now = yield* DateTime.now;
      // The placeholder row the orchestrator creates for a first run: no
      // native identity yet. The adapter must bind the pi session to this
      // row instead of registering a second session-file-keyed row, or the
      // projection ends up with two live rows per app thread.
      const placeholder: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("thread:provider:pi:native-thread:pending:run:thread-pi-test:1"),
        driver: PI_PROVIDER,
        providerInstanceId: PI_INSTANCE_ID,
        providerSessionId: SESSION_ID,
        appThreadId: THREAD_ID,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: placeholder,
      });
      assert.equal(providerThread.id, placeholder.id);
      assert.equal(providerThread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      assert.isFalse(fake.allRequests().some((request) => request.type === "new_session"));
      const updated = yield* takeEvent((event) => event.type === "provider_thread.updated");
      assert.isTrue(
        updated.type === "provider_thread.updated" && updated.providerThread.id === placeholder.id,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends the closest lower thinking level and reports the mismatch once", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({ model: { provider: "test", id: "model", reasoning: true } });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      for (const [index, value] of ["low", "ultra", "ultra"].entries()) {
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Hello",
          { instanceId: PI_INSTANCE_ID, model: "default", options: [{ id: "thinking", value }] },
          index + 1,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const notices: string[] = [];
        yield* takeEvent((event) => {
          if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice")
            notices.push(event.turnItem.message);
          return event.type === "turn.terminal";
        });
        assert.lengthOf(notices, index === 1 ? 1 : 0);
      }
      assert.deepEqual(
        fake
          .allRequests()
          .filter((r) => r.type === "set_thinking_level")
          .map((r) => r.level),
        ["low", "high"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends the same thinking level again when switching models", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      for (const [ordinal, model] of ["anthropic/model-a", "openai/model-b"].entries()) {
        fake.queueState({
          model: { provider: "anthropic", id: "model-a" },
          thinkingLevel: "high",
        });
        yield* startTurn(
          runtime,
          providerThread,
          model,
          [],
          "Hello",
          {
            instanceId: PI_INSTANCE_ID,
            model,
            options: [{ id: "thinking", value: "high" }],
          },
          ordinal + 1,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
      }
      assert.deepEqual(
        fake
          .allRequests()
          .filter(
            (request) => request.type === "set_model" || request.type === "set_thinking_level",
          )
          .map((request) => request.modelId ?? request.level),
        ["model-a", "high", "model-b", "high"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("resets applied thinking when returning to Pi default", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({
        model: { provider: "xai", id: "grok-4.6" },
        thinkingLevel: "medium",
        sessionFile: FAKE_SESSION_FILE,
        sessionId: "abc",
      });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      // An explicit effort on a concrete model.
      yield* startTurn(runtime, providerThread, "default", [], "Hello pi", {
        instanceId: PI_INSTANCE_ID,
        model: "xai/grok-4.6",
        options: [{ id: "thinking", value: "high" }],
      });
      const modelRequest = yield* fake.takeRequest("set_model");
      assert.equal(modelRequest["provider"], "xai");
      assert.equal(modelRequest["modelId"], "grok-4.6");
      const levelRequest = yield* fake.takeRequest("set_thinking_level");
      assert.equal(levelRequest["level"], "high");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      // A model without a saved thinking value still leaves the native
      // level to Pi. Returning to the default has to restore its baseline.
      yield* startTurn(
        runtime,
        providerThread,
        "openai/model-b",
        [],
        "Hello",
        {
          instanceId: PI_INSTANCE_ID,
          model: "openai/model-b",
        },
        2,
      );
      yield* fake.takeRequest("set_model");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      // Back to Pi default with no explicit thinking choice of its own.
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Hello pi",
        {
          instanceId: PI_INSTANCE_ID,
          model: "default",
        },
        3,
      );
      const replayModel = yield* fake.takeRequest("set_model");
      assert.equal(replayModel["provider"], "xai");
      assert.equal(replayModel["modelId"], "grok-4.6");
      yield* fake.takeRequest("prompt");
      assert.deepEqual(
        fake
          .allRequests()
          .filter((request) => request.type === "set_thinking_level")
          .map((request) => request.level),
        ["high", "medium"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves selected skill references for the Pi extension to expand", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Review this change please $repo-review",
      );
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(prompt["message"], "Review this change please $repo-review");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { historical: false, moved: false, split: false, label: "the latest turn" },
    { historical: true, moved: false, split: false, label: "a historical turn" },
    {
      historical: true,
      moved: true,
      split: false,
      label: "a historical turn after a session switch",
    },
    {
      historical: true,
      moved: true,
      split: true,
      label: "the last turn before a switch to a fresh session",
    },
  ])("natively forks $label into an independent session", ({ historical, moved, split }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        forkFake,
      );
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const freshSession = {
        driver: PI_PROVIDER,
        nativeId: "/fake/new-session.jsonl",
        strength: "strong",
      } as const;
      const turn = (ordinal: number): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: source.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef: { driver: PI_PROVIDER, nativeId: `u${ordinal}`, strength: "strong" },
        ...(split && ordinal === 2
          ? { nativeThreadRef: freshSession }
          : moved && source.nativeThreadRef !== null
            ? { nativeThreadRef: source.nativeThreadRef }
            : {}),
        ordinal,
        status: "completed",
        startedAt: null,
        completedAt: null,
      });
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });
      const target = ThreadId.make("fork-target");
      const forked = yield* runtime.forkThread({
        sourceProviderThread: moved ? { ...source, nativeThreadRef: freshSession } : source,
        sourceProviderTurns: historical ? [turn(1), turn(2)] : [turn(1)],
        providerTurnId: turn(1).id,
        targetThreadId: target,
      });
      assert.equal(forked.appThreadId, target);
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
      assert.notEqual(forked.id, source.id);
      assert.equal(source.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], FAKE_SESSION_FILE);
      assert.include(args, "--no-extensions");
      assert.include(args, "--no-tools");
      assert.notInclude(args, "--no-session");
      assert.deepEqual(
        forkFake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId),
        historical && !split ? ["u2"] : [],
      );
      assert.isFalse(
        fake.allRequests().some((request) => request.type === "fork" || request.type === "clone"),
      );
      // ProviderTurnStartService adopts the fork into its pending row.
      const adopted = { ...forked, id: ProviderThreadId.make("pending-fork-row") };
      yield* startTurn(runtime, adopted, "default", [], "Continue", undefined, 1, target);
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const updated = yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" && event.providerThread.appThreadId === target,
      );
      assert.isTrue(
        updated.type === "provider_thread.updated" && updated.providerThread.id === adopted.id,
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
      yield* runtime.resumeThread({ providerThread: adopted });
      assert.equal(
        fake.allRequests().findLast((request) => request.type === "switch_session")?.sessionPath,
        forkFile,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("recovers a historical Pi fork recorded before turns stored the session file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const oldFile = `${dir}/original.jsonl`;
      const unrelatedFile = `${dir}/unrelated.jsonl`;
      const currentFile = `${dir}/current.jsonl`;
      const header = { type: "session", version: 3 };
      const writeSession = (file: string, entries: ReadonlyArray<unknown>) =>
        fs.writeFileString(
          file,
          [header, ...entries].map((entry) => encodeJsonLine(entry)).join("\n") + "\n",
        );
      const sessionMessage = (id: string, parentId: string | null, ms: number) => ({
        id,
        parentId,
        type: "message",
        timestamp: DateTime.formatIso(DateTime.makeUnsafe(ms)),
        message: { role: "user", content: [] },
      });
      yield* writeSession(oldFile, [
        sessionMessage("u1", null, 10),
        sessionMessage("u2", "u1", 110),
      ]);
      yield* writeSession(unrelatedFile, [
        sessionMessage("u1", null, 10),
        sessionMessage("u2", null, 110),
      ]);
      yield* writeSession(currentFile, [sessionMessage("new", null, 120)]);

      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const forkFile = `${dir}/forked.jsonl`;
      forkFake.failNextFork();
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });
      const makeTurn = (
        ordinal: number,
        start: number,
        end: number,
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: source.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef: { driver: PI_PROVIDER, nativeId: `u${ordinal}`, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: DateTime.makeUnsafe(start),
        completedAt: DateTime.makeUnsafe(end),
      });
      const target = makeTurn(1, 0, 70);
      const boundary = makeTurn(2, 70, 145);
      const forked = yield* runtime.forkThread({
        sourceProviderThread: {
          ...source,
          nativeThreadRef: { driver: PI_PROVIDER, nativeId: currentFile, strength: "strong" },
        },
        sourceProviderTurns: [target, boundary],
        providerTurnId: target.id,
        targetThreadId: ThreadId.make("fork-target"),
      });
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], oldFile);
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("selects the provider and id Pi reported when either contains a slash", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const hub = "hub=https://hub.example:8318/v1";
      fake.queueModels([{ provider: "openrouter", id: "openrouter/auto" }]);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "First",
        modelSelection("openrouter/openrouter/auto"),
      );
      const openRouterRequest = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: openRouterRequest["provider"], modelId: openRouterRequest["modelId"] },
        { provider: "openrouter", modelId: "openrouter/auto" },
      );
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      // A provider registered after the session started, e.g. by an extension reload.
      fake.queueModels([
        { provider: "openrouter", id: "openrouter/auto" },
        { provider: hub, id: "claude-haiku-4-5" },
      ]);
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Second",
        modelSelection(`${hub}/claude-haiku-4-5`),
        2,
      );
      const hubRequest = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: hubRequest["provider"], modelId: hubRequest["modelId"] },
        { provider: hub, modelId: "claude-haiku-4-5" },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("natively forks before a running turn whose start entry was not captured yet", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // Turn 2 is still in flight, so it has no end to bound the session-tree search.
      const turns = uncapturedTurns(source.id, { startedAt: 100, completedAt: 200 }).map((turn) =>
        turn.ordinal === 2 ? { ...turn, status: "running" as const, completedAt: null } : turn,
      );
      forkFake.queueEntries(UNCAPTURED_TURN_TREE);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });

      const result = yield* runtime
        .forkThread({
          sourceProviderThread: source,
          sourceProviderTurns: turns,
          providerTurnId: turns[0]!.id,
          targetThreadId: ThreadId.make("fork-target"),
        })
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(result),
        `forking turn 1 while turn 2 runs must locate turn 2's prompt in the session tree, got: ${
          Exit.isFailure(result) ? Cause.pretty(result.cause) : ""
        }`,
      );
      if (!Exit.isSuccess(result)) return;
      assert.equal(result.value.nativeThreadRef?.nativeId, forkFile);

      const forkedEntries = forkFake
        .allRequests()
        .filter((request) => request.type === "fork")
        .map((request) => request.entryId);
      // Pi keeps only the fork entry's ancestors, so u2 (not steer2) drops all of turn 2.
      assert.deepEqual(forkedEntries, ["u2"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("natively forks before a turn whose start entry was never captured", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const forkAtFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        runtime.forkThread({
          sourceProviderThread: source,
          sourceProviderTurns: turns,
          providerTurnId: turns[0]!.id,
          targetThreadId: ThreadId.make("fork-target"),
        });
      const forkedEntries = () =>
        forkFake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      // A later prompt cannot stand in for a cancelled turn that ended before it landed.
      forkFake.queueEntries(UNCAPTURED_TURN_TREE);
      const unresolved = yield* forkAtFirst(
        uncapturedTurns(source.id, { startedAt: 60, completedAt: 100 }),
      ).pipe(Effect.result);
      assert.deepEqual(forkedEntries(), []);
      assert.equal(unresolved._tag, "Failure");

      forkFake.queueEntries(UNCAPTURED_TURN_TREE);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });
      const forked = yield* forkAtFirst(
        uncapturedTurns(source.id, { startedAt: 100, completedAt: 200 }),
      );
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
      assert.deepEqual(forkedEntries(), ["u2"]);
      assert.isFalse(fake.allRequests().some((request) => request.type === "fork"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("presents explicitly namespaced MCP extension tools", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      for (const type of ["tool_execution_start", "tool_execution_end"]) {
        yield* fake.emit({
          type,
          toolCallId: "weather-call",
          toolName: "mcp__weather__get_weather",
          args: { city: "Berlin" },
          result: { content: [{ type: "text", text: "Sunny" }] },
          isError: false,
        });
        const event = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
          return yield* Effect.die("Expected an MCP tool item");
        assert.equal(event.turnItem.title, "get weather");
        assert.equal(
          event.turnItem.status,
          type === "tool_execution_start" ? "running" : "completed",
        );
        assert.deepEqual(event.turnItem.toolSource, {
          key: "mcp:weather",
          name: "weather",
          kind: "integration",
        });
        assert.deepEqual(event.turnItem.input, { city: "Berlin" });
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps native and MCP images available to the shared asset reader with typed results",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const image = {
          type: "image",
          mimeType: "image/png",
          data: Buffer.alloc(64 * 1024, 0x61).toString("base64"),
        };
        const note = "Read image file [image/png]";
        const content = [{ type: "text", text: note }, image];
        const structured = { count: 2, ready: true, paths: ["one.png", "two.png"] };
        const scriptResult = { content, structuredContent: { threadId: "child-thread" } };
        const cases = [
          {
            toolName: "read",
            args: { path: "@/workspace/screens/shot.png" },
            result: { content, structuredContent: { ...image, note } },
            expected: { content },
          },
          {
            toolName: "image_generate",
            result: { content, structuredContent: structured },
            expected: { content, structuredContent: structured },
          },
          {
            toolName: "mcp__t3-code__preview_snapshot",
            result: {
              content,
              structuredContent: scriptResult,
              details: { server: "t3-code", tool: "preview_snapshot" },
            },
            expected: { content, structuredContent: { threadId: "child-thread" } },
          },
          {
            toolName: "structured_tool",
            result: { content: [], structuredContent: [false, 2, null, { ready: true }] },
            expected: { content: [], structuredContent: [false, 2, null, { ready: true }] },
          },
          {
            toolName: "mcp__custom__extension",
            result: { content, structuredContent: { content: ["domain content"], ready: true } },
            expected: { content, structuredContent: { content: ["domain content"], ready: true } },
          },
          {
            toolName: "mcp__t3-code__preview_snapshot",
            result: {
              content: [
                { type: "text", text: "first" },
                { type: "text", text: "second" },
              ],
              structuredContent: {
                content: [
                  { type: "text", text: "first" },
                  { type: "text", text: "second" },
                ],
              },
              details: { server: "t3-code", tool: "preview_snapshot" },
            },
            expected: {
              content: [
                { type: "text", text: "first" },
                { type: "text", text: "second" },
              ],
            },
          },
        ];
        for (const [index, test] of cases.entries()) {
          for (const phase of ["update", "end"] as const) {
            yield* fake.emit({
              type: `tool_execution_${phase}`,
              toolCallId: `image-${index}`,
              toolName: test.toolName,
              ...("args" in test ? { args: test.args } : {}),
              ...(phase === "end" ? { result: test.result } : { partialResult: test.result }),
              isError: false,
            });
            const event = yield* takeEvent(
              (event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
            );
            if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
              return yield* Effect.die("Expected an image tool item");
            assert.equal(event.turnItem.status, phase === "end" ? "completed" : "running");
            assert.deepEqual(event.turnItem.output, test.expected);
            assert.deepEqual(
              toolOutputImages(event.turnItem.output),
              test.expected.content.some((block) => block.type === "image")
                ? [{ mimeType: "image/png", data: image.data }]
                : [],
            );
            if (index === 0) {
              assert.equal(turnItemOutputText(event.turnItem), note);
              assert.equal(event.turnItem.viewedImagePath, "/workspace/screens/shot.png");
            }
            if (index === 5) assert.equal(turnItemOutputText(event.turnItem), "first\nsecond");
            if (index === 2) {
              assert.deepEqual(compactDynamicToolOutput(event.turnItem.output), {
                threadId: "child-thread",
              });
              assert.equal(JSON.stringify(event.turnItem.output).split(image.data).length - 1, 1);
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps large tool text readable, drops identical read mirrors, and bounds structured values",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const text = "hello\nworld\n" + "🙂".repeat(40_000);
        const content = [{ type: "text", text }];
        const cases = [
          { content, structuredContent: text },
          { content, structuredContent: { oversized: "x".repeat(128 * 1024) } },
          { content, structuredContent: Array.from({ length: 10_000 }, () => 1) },
          {
            content,
            structuredContent: Array.from({ length: 40 }).reduce<unknown>(
              (nested) => ({ nested }),
              null,
            ),
          },
        ];
        for (const [index, result] of cases.entries()) {
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: `structured-${index}`,
            toolName: "read",
            result,
            isError: true,
          });
          const event = yield* takeEvent(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          );
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
            return yield* Effect.die("Expected a tool item");
          assert.equal(event.turnItem.status, "failed");
          assert.notProperty(event.turnItem.output, "structuredContent");
          const displayed = turnItemOutputText(event.turnItem);
          if (index === 0) {
            assert.equal(event.turnItem.output, text);
            assert.equal(displayed, text);
          } else {
            assert.equal(
              displayed,
              text + "\nStructured output omitted because it exceeds the stored result limit.",
            );
            assert.deepEqual(Object.keys(event.turnItem.output as object), ["content"]);
          }
        }
        // Distinct typed metadata remains stored even when readable text exists.
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "distinct-metadata",
          toolName: "read",
          result: { content, structuredContent: { path: "read.ts", ready: true } },
        });
        const event = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
          return yield* Effect.die("Expected a tool item");
        assert.deepEqual(event.turnItem.output, {
          content,
          structuredContent: { path: "read.ts", ready: true },
        });
        assert.equal(turnItemOutputText(event.turnItem), text);
        const note = "Read image file [image/png]";
        const image = { type: "image", data: "AAAA", mimeType: "image/png" };
        const imageContent = [{ type: "text", text: note }, image];
        // An extension can attach distinct typed metadata to a read result.
        for (const structuredContent of [
          { ...image, note, width: 1200 },
          { ...image, note: "A distinct note" },
          { ...image, note, data: "AQID" },
        ]) {
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: "distinct-image-metadata",
            toolName: "read",
            result: { content: imageContent, structuredContent },
          });
          const event = yield* takeEvent(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          );
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
            return yield* Effect.die("Expected a read image tool item");
          assert.deepEqual(event.turnItem.output, { content: imageContent, structuredContent });
          assert.equal(turnItemOutputText(event.turnItem), note);
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "delivers realistic MCP screenshots through the bridge, JSONL transport, and adapter",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        for (const size of [3.25 * 1024 * 1024, 10 * 1024 * 1024]) {
          const pixels = Buffer.alloc(size, 0x61);
          const data = pixels.toString("base64");
          const content = [
            { type: "text", text: "Screenshot captured" },
            { type: "image", data, mimeType: "image/png" },
          ];
          const metadata = { screenshot: { width: 1200, height: 800 }, ready: true };
          const bridge = yield* Effect.promise(() =>
            loadMcpBridge({ modern: true, result: { content, structuredContent: metadata } }),
          );
          const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
          const result = yield* Effect.promise(() => tool.execute("screenshot", {}));
          assert.deepEqual(result.structuredContent, { content, structuredContent: metadata });
          yield* fake.emit(
            {
              type: "tool_execution_end",
              toolCallId: "screenshot",
              toolName: tool.name,
              result,
              isError: false,
            },
            64 * 1024,
          );
          // A following small completion proves a dropped screenshot immediately,
          // without waiting for a timeout when framing loses the large event.
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: "after-screenshot",
            toolName: "marker",
            result: { content: [{ type: "text", text: "after" }] },
          });
          const event = yield* takeEvent(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          );
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
            return yield* Effect.die("Expected a screenshot tool item");
          assert.equal(event.turnItem.toolName, tool.name);
          assert.equal(event.turnItem.status, "completed");
          assert.deepEqual(event.turnItem.output, { content, structuredContent: metadata });
          assert.equal(turnItemOutputText(event.turnItem), "Screenshot captured");
          const image = toolOutputImages(event.turnItem.output)[0];
          assert.equal(image?.mimeType, "image/png");
          assert.deepEqual(Buffer.from(image!.data!, "base64"), pixels);
          yield* takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.toolName === "marker",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps each command when the model reuses a call id within and across turns", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const commands = new Map<string, string>();
      const nodes = new Set<string>();
      for (const round of [1, 2]) {
        yield* startTurn(runtime, thread, "default", [], "Run", undefined, round);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        for (const name of round === 1 ? ["first", "second"] : ["third"]) {
          const call = { toolName: "bash", toolCallId: "same" };
          yield* fake.emit({ type: "tool_execution_start", ...call, args: { command: name } });
          yield* fake.emit({
            type: "tool_execution_end",
            ...call,
            result: { content: [{ type: "text", text: name }] },
          });
          for (const status of ["running", "completed"]) {
            const event = yield* takeEvent(
              (e) => e.type === "turn_item.updated" && e.turnItem.type === "command_execution",
            );
            if (event.type !== "turn_item.updated" || event.turnItem.type !== "command_execution")
              return yield* Effect.die("Missing command");
            const item = event.turnItem;
            assert.equal(item.status, status);
            assert.equal(item.nativeItemRef?.nativeId, "same");
            if (item.nodeId === null) return yield* Effect.die("Missing command node");
            nodes.add(item.nodeId);
            commands.set(item.id, `${item.input}:${item.output}`);
          }
        }
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((e) => e.type === "turn.terminal");
      }
      assert.deepEqual([...commands.values()], ["first:first", "second:second", "third:third"]);
      assert.equal(nodes.size, 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("clears previous tool args and isolates subagent cards when Pi reuses a call id", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, thread, "default", [], "Run", undefined, 1);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // First call: bash with args.command = "first"
      yield* fake.emit({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: "same",
        args: { command: "first" },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: "same",
        result: { content: [{ type: "text", text: "one" }] },
      });
      // Second call: bash reusing toolCallId "same" without args on start/end must NOT inherit "first".
      yield* fake.emit({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: "same",
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: "same",
        result: { content: [{ type: "text", text: "two" }] },
      });
      // Two subagent calls reusing toolCallId "sub_same" must produce two distinct subagent rows.
      for (const label of ["alpha", "beta"]) {
        yield* fake.emit({
          type: "tool_execution_start",
          toolName: "subagent",
          toolCallId: "sub_same",
          args: { task: label },
        });
        yield* fake.emit({
          type: "tool_execution_end",
          toolName: "subagent",
          toolCallId: "sub_same",
          result: {
            content: [{ type: "text", text: label }],
            details: {
              results: [{ agent: "worker", task: label, finished: true, exitCode: 0 }],
            },
          },
        });
      }
      yield* fake.emit({ type: "agent_settled" });
      const commands = new Map<string, string>();
      const subagents = new Map<string, string>();
      while (true) {
        const event = yield* takeEvent(
          (e) => e.type === "turn_item.updated" || e.type === "turn.terminal",
        );
        if (event.type === "turn.terminal") break;
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.type === "command_execution") {
          commands.set(item.id, `${item.input}:${item.output ?? ""}`);
        } else if (item.type === "subagent") {
          subagents.set(item.id, item.prompt);
        }
      }
      assert.deepEqual([...commands.values()], ["first:one", ":two"]);
      assert.deepEqual([...subagents.values()], ["alpha", "beta"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("nests tools called through another tool under their caller", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const takeToolEvents = Effect.fnUntraced(function* (toolCallId: string) {
        const node = yield* takeEvent(
          (event) =>
            event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolCallId,
        );
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === toolCallId,
        );
        if (node.type !== "node.updated" || item.type !== "turn_item.updated")
          return yield* Effect.die("Expected tool node and item events");
        return { node: node.node, item: item.turnItem };
      });

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code",
        toolName: "codemode",
        args: { code: "await read({ path: 'a.ts' })" },
      });
      const caller = yield* takeToolEvents("call_code");
      assert.equal(caller.node.parentNodeId, caller.node.rootNodeId);
      assert.isNull(caller.item.parentItemId);

      // Pi tags every phase, so an update that arrives before its start still nests.
      const phases = [
        { type: "tool_execution_update", partialResult: { content: [] }, status: "running" },
        { type: "tool_execution_start", args: { path: "a.ts" }, status: "running" },
        {
          type: "tool_execution_end",
          isError: true,
          result: { content: [{ type: "text", text: "ENOENT" }] },
          status: "failed",
        },
      ] as const;
      for (const { status, ...phase } of phases) {
        yield* fake.emit({
          ...phase,
          toolCallId: "call_code/1",
          toolName: "read",
          parentToolCallId: "call_code",
        });
        const nested = yield* takeToolEvents("call_code/1");
        assert.equal(nested.node.status, status);
        assert.equal(nested.node.parentNodeId, caller.node.id);
        assert.equal(nested.item.parentItemId, caller.item.id);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "a lost connection leaves only background calls running (nested=%s)",
    (nested) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const command = {
          toolName: "bash",
          toolCallId: "check",
          args: { command: "check" },
          ...(nested ? { parentToolCallId: "parent" } : {}),
        };
        yield* fake.emit({ ...command, type: "tool_execution_start" });
        yield* fake.emit({
          ...command,
          type: "tool_execution_update",
          partialResult: { content: [{ type: "text", text: "already built" }] },
        });
        yield* fake.emit({
          type: "message_end",
          message: { role: "assistant", stopReason: "error", errorMessage: "Connection error." },
        });
        yield* fake.emit({ type: "agent_settled" });
        const statuses: string[] = [];
        const terminal = yield* takeEvent((event) => {
          if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
            statuses.push(event.turnItem.status);
            if (event.turnItem.status === "interrupted")
              assert.equal(event.turnItem.output, "already built");
          }
          return event.type === "turn.terminal";
        });
        if (terminal.type !== "turn.terminal" || terminal.status !== "failed")
          return assert.fail("Expected a failed prompt");
        assert.equal(terminal.childTurnsContinue === true, nested);
        assert.equal(yield* runtime.hasPendingBackgroundWork!, nested);
        assert.deepEqual(
          statuses,
          nested ? ["running", "running"] : ["running", "running", "interrupted"],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "closes non-command foreground tools on transport error and keeps late results out of the retry turn",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "tool_execution_start",
          toolName: "read",
          toolCallId: "read-1",
          args: { path: "README.md" },
        });
        yield* fake.emit({
          type: "tool_execution_start",
          toolName: "bash",
          toolCallId: "cmd-1",
          args: { command: "sleep 10" },
        });
        yield* fake.emit({
          type: "message_end",
          message: { role: "assistant", stopReason: "error", errorMessage: "Connection error." },
        });
        yield* fake.emit({ type: "agent_settled" });
        const closed: Record<string, string[]> = {};
        const terminal = yield* takeEvent((event) => {
          if (event.type === "turn_item.updated" && event.turnItem.nativeItemRef) {
            const id = event.turnItem.title ?? event.turnItem.type;
            (closed[id] ??= []).push(event.turnItem.status);
          }
          return event.type === "turn.terminal";
        });
        if (terminal.type !== "turn.terminal" || terminal.status !== "failed")
          return assert.fail("Expected a failed prompt");
        assert.equal(terminal.childTurnsContinue === true, false);
        assert.equal(yield* runtime.hasPendingBackgroundWork!, false);
        assert.deepEqual(closed["read"], ["running", "interrupted"]);
        assert.deepEqual(closed["bash"], ["running", "interrupted"]);

        // Start the retry turn; a late result for Turn 1's interrupted tools must not land in Turn 2.
        const retryRun = RunId.make(`run:${THREAD_ID}:2`);
        yield* startTurn(runtime, providerThread, "default", [], "Continue", undefined, 2);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId: "cmd-1",
          result: { content: [{ type: "text", text: "late output from turn 1" }] },
        });
        yield* fake.emit({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "Continued." }] },
        });
        yield* fake.emit({ type: "agent_settled" });
        const retryToolItems: Array<{ runId: string | null; title: string | null }> = [];
        yield* takeEvent((event) => {
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.runId === retryRun &&
            (event.turnItem.type === "command_execution" || event.turnItem.type === "dynamic_tool")
          ) {
            retryToolItems.push({ runId: event.turnItem.runId, title: event.turnItem.title });
          }
          return event.type === "turn.terminal";
        });
        assert.deepEqual(retryToolItems, []);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles nested tool calls that finish after their turn settles", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const takeToolEvents = Effect.fnUntraced(function* (toolCallId: string) {
        const node = yield* takeEvent(
          (event) =>
            event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolCallId,
        );
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === toolCallId,
        );
        if (node.type !== "node.updated" || item.type !== "turn_item.updated")
          return yield* Effect.die("Expected tool node and item events");
        return { node: node.node, item: item.turnItem };
      });

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code",
        toolName: "codemode",
        args: { code: 'background("audit", () => tools.subagent({ prompt: "check" }))' },
      });
      const caller = yield* takeToolEvents("call_code");

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code/1",
        toolName: "subagent",
        parentToolCallId: "call_code",
        args: { prompt: "check" },
      });
      const started = yield* takeToolEvents("call_code/1");
      assert.equal(started.item.status, "running");
      // While turn 1 is still active, an in-turn tool is not yet outlived background work.
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_code",
        toolName: "codemode",
        isError: false,
        result: { content: [{ type: "text", text: "Script completed" }] },
      });
      yield* takeToolEvents("call_code");

      // The model reuses the caller id before its background child has ended.
      const repeated = { toolCallId: "call_code", toolName: "codemode" };
      yield* fake.emit({ ...repeated, type: "tool_execution_start", args: { code: "check()" } });
      const next = yield* takeToolEvents("call_code");
      assert.notEqual(next.item.id, caller.item.id);
      yield* fake.emit({
        ...repeated,
        type: "tool_execution_end",
        result: { content: [{ type: "text", text: "Checked" }] },
      });
      yield* takeToolEvents("call_code");

      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");

      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(otherThread));
      assert.deepEqual(yield* runtime.backgroundJobs!, [
        { startedAtMs: DateTime.toEpochMillis(started.item.startedAt!) },
      ]);

      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_code/1",
        toolName: "subagent",
        parentToolCallId: "call_code",
        partialResult: { content: [{ type: "text", text: "halfway" }] },
      });
      const updated = yield* takeToolEvents("call_code/1");
      assert.equal(updated.item.parentItemId, caller.item.id);
      assert.equal(updated.node.parentNodeId, caller.node.id);
      assert.equal(updated.item.status, "running");
      assert.equal(updated.item.runId, started.item.runId);
      assert.equal(updated.item.providerTurnId, started.item.providerTurnId);

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_code/1",
        toolName: "subagent",
        parentToolCallId: "call_code",
        isError: false,
        result: { content: [{ type: "text", text: "all good" }] },
      });
      const finished = yield* takeToolEvents("call_code/1");
      assert.equal(finished.node.status, "completed");
      assert.equal(finished.item.status, "completed");
      assert.equal(finished.item.id, started.item.id);
      assert.equal(finished.item.runId, started.item.runId);
      assert.equal(finished.item.providerTurnId, started.item.providerTurnId);
      assert.equal(finished.item.parentItemId, caller.item.id);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "routes late tool_execution_end to its originating turn during a buffered wake or newer turn",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const takeToolItem = (toolCallId: string) =>
          takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === toolCallId,
          ).pipe(
            Effect.flatMap((event) =>
              event.type === "turn_item.updated"
                ? Effect.succeed(event.turnItem)
                : Effect.die("Expected turn_item.updated"),
            ),
          );

        yield* startTurn(runtime, providerThread, "default", [], "first", undefined, 1);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "call_code",
          toolName: "codemode",
          args: { code: "background()" },
        });
        yield* takeToolItem("call_code");
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "call_code/1",
          toolName: "subagent",
          parentToolCallId: "call_code",
          args: { prompt: "one" },
        });
        const firstStarted = yield* takeToolItem("call_code/1");
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "call_code/2",
          toolName: "subagent",
          parentToolCallId: "call_code",
          args: { prompt: "two" },
        });
        const secondStarted = yield* takeToolItem("call_code/2");
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_code",
          toolName: "codemode",
          isError: false,
          result: { content: [{ type: "text", text: "ok" }] },
        });
        yield* takeToolItem("call_code");
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        // A native wake begins buffering before the second turn adopts it.
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        assert.equal(offer.delivery, "adapter_buffered");

        // call_code/1 finishes while pendingWake is buffered: it must settle immediately on turn 1.
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_code/1",
          toolName: "subagent",
          parentToolCallId: "call_code",
          isError: false,
          result: { content: [{ type: "text", text: "done 1" }] },
        });
        const firstFinished = yield* takeToolItem("call_code/1");
        assert.equal(firstFinished.status, "completed");
        assert.equal(firstFinished.runId, firstStarted.runId);
        assert.equal(firstFinished.providerTurnId, firstStarted.providerTurnId);

        // Now turn 2 adopts the wake; call_code/2 finishing during turn 2 must still settle on turn 1.
        yield* offer.dispatchIfCurrent!(Effect.void);
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "wake",
          undefined,
          2,
          THREAD_ID,
          true,
        );
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_code/2",
          toolName: "subagent",
          parentToolCallId: "call_code",
          isError: false,
          result: { content: [{ type: "text", text: "done 2" }] },
        });
        const secondFinished = yield* takeToolItem("call_code/2");
        assert.equal(secondFinished.status, "completed");
        assert.equal(secondFinished.runId, secondStarted.runId);
        assert.equal(secondFinished.providerTurnId, secondStarted.providerTurnId);

        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails a subagent whose launch the provider refuses", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Frames as pi 1.8.0 with pi-subagents 0.90.0 sent them when OpenRouter refused the
      // subagent's key for being over its spend limit, cut to the fields that carry state.
      const providerError =
        '403 {"type":"error","error":{"type":"permission_error","message":"Key limit exceeded (total limit)."}}';
      const call = {
        toolCallId: "tool_subagent_refused",
        toolName: "subagent",
        args: { agent: "main-reviewer", async: false, task: "Reply with the word ready." },
      };
      const member = {
        index: 0,
        agent: "main-reviewer",
        task: "Reply with the word ready.",
        model: "openrouter/anthropic/claude-opus-5.5:high",
      };
      yield* fake.emit({
        type: "tool_execution_update",
        ...call,
        partialResult: {
          content: [{ type: "text", text: "(running...)" }],
          details: { mode: "single", context: "fresh", results: [{ ...member, exitCode: 0 }] },
        },
      });
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      // The member's last update carries the error without `finished`, so it still reads running.
      yield* fake.emit({
        type: "tool_execution_update",
        ...call,
        partialResult: {
          content: [{ type: "text", text: providerError }],
          details: {
            mode: "single",
            context: "fresh",
            results: [{ ...member, exitCode: 1, error: providerError }],
          },
        },
      });
      // Pi answers a tool that throws with the message alone: `details` is empty.
      const toolError = `Run fan-out: 1/64 used, 63 remaining\n${providerError}`;
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        isError: true,
        durationMs: 871,
        result: { content: [{ type: "text", text: toolError }], details: {} },
      });
      yield* fake.emit({ type: "agent_settled" });
      const failed = yield* takeEvent(
        (event) =>
          event.type === "turn.terminal" ||
          (event.type === "subagent.updated" && event.subagent.status !== "running"),
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          failed.type === "subagent.updated" &&
          failed.subagent.id === running.subagent.id &&
          failed.subagent.title === "main-reviewer" &&
          failed.subagent.status === "failed" &&
          failed.subagent.result === toolError &&
          failed.subagent.completedAt !== null,
      );
      const failedItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status !== "running",
      );
      assert.isTrue(
        failedItem.type === "turn_item.updated" &&
          failedItem.turnItem.type === "subagent" &&
          failedItem.turnItem.status === "failed" &&
          failedItem.turnItem.result === toolError,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Pi leaves out models whose provider is signed out, so a sign-in that ended ends here too.
  it.effect("names the model when Pi does not offer it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePiWithResponses((request, response) =>
        Effect.succeed(
          request["type"] === "set_model"
            ? { ...response, success: false, error: "Model not found: anthropic/claude-sonnet" }
            : response,
        ),
      );
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const cause = yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Hello pi",
        modelSelection("anthropic/claude-sonnet"),
      ).pipe(Effect.flip);
      const failure = makeProviderFailure({ cause, class: "provider_error" });
      assert.equal(
        failure.message,
        'Pi does not offer the model "anthropic/claude-sonnet". Check that its provider is signed in, or choose another model, then retry.',
      );
      assert.equal(failure.class, "validation_error");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Step Code's first start downloads its page tool before it answers.
  it.effect("starts a new chat whose program needs half a minute before its first answer", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const asked = yield* Deferred.make<void>();
      fake.deferNextState(asked);
      const opening = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust(Duration.seconds(30));
      yield* fake.resolveDeferredState({ sessionFile: "/fake/session.jsonl" });
      assert.equal((yield* Fiber.join(opening))._tag, "Success");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Extensions such as pi-claude-code run `claude auth status` (allowed 20 s) inside set_model.
  it.effect("starts the turn when Pi answers set_model after a slow extension hook", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      fake.deferNextModelSelection();
      const starting = yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Hello pi",
        modelSelection("anthropic/claude-sonnet"),
      ).pipe(Effect.exit, Effect.forkChild);
      const modelRequest = yield* fake.takeRequest("set_model");
      yield* TestClock.adjust(Duration.seconds(20));
      yield* fake.emit({
        type: "response",
        id: modelRequest["id"],
        command: "set_model",
        success: true,
        data: { provider: "anthropic", id: "claude-sonnet" },
      });

      const started = yield* Fiber.join(starting);
      assert.equal(started._tag, "Success");
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Hello pi");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses Pi's final message to correct and fill in streamed blocks exactly once", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const start = () => fake.emit({ type: "message_start", message: { role: "assistant" } });
      const update = (contentIndex: number, event: Record<string, unknown>) =>
        fake.emit({ type: "message_update", assistantMessageEvent: { contentIndex, ...event } });
      yield* start();
      yield* update(0, { type: "text_end", content: "Checking." });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Checking." },
            { type: "toolCall", id: "a", name: "read", arguments: {} },
          ],
        },
      });
      yield* start();
      yield* update(0, { type: "thinking_delta", delta: "Considering" });
      yield* update(1, { type: "text_end", content: "The draft." });
      yield* update(2, { type: "text_delta", delta: "More" });
      yield* update(4, { type: "text_end", content: "After." });
      yield* update(5, { type: "text_delta", delta: "Withdrawn" });
      // A restarted stream can end with no replacement delta or text_end.
      yield* update(6, { type: "text_delta", delta: "Old draft" });
      yield* update(6, { type: "text_start" });
      // Pi 1.12 docs/json.md: message_end.message replaces the partial message.
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "Considered." },
            { type: "text", text: "The answer." },
            { type: "text", text: "More detail." },
            { type: "text", text: "Last line." },
            { type: "text", text: "After." },
            { type: "thinking", thinking: "", redacted: true },
          ],
        },
      });
      yield* fake.emit({ type: "agent_settled", aborted: false });
      const messages = new Map<string, string>();
      const reasoning = new Map<string, string>();
      const rows = new Map<string, { text: string; ordinal: number }>();
      const written: string[] = [];
      while (true) {
        const event = yield* takeEvent(() => true);
        if (event.type === "turn.terminal") {
          assert.equal(event.status, "completed");
          break;
        }
        if (event.type === "message.updated") {
          messages.set(event.message.id, event.message.text);
          if (!event.message.streaming) written.push(event.message.text);
        }
        if (event.type === "turn_item.updated" && event.turnItem.type === "reasoning")
          reasoning.set(event.turnItem.id, event.turnItem.text);
        if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message")
          rows.set(event.turnItem.id, event.turnItem);
      }
      const expected = ["Checking.", "The answer.", "More detail.", "Last line.", "After."];
      assert.deepEqual([...messages.values()].filter(Boolean), expected);
      assert.deepEqual(
        [...rows.values()]
          .sort((a, b) => a.ordinal - b.ordinal)
          .map((r) => r.text)
          .filter(Boolean),
        expected,
      );
      assert.deepEqual([...reasoning.values()], ["Considered."]);
      assert.equal(written.filter((text) => text === "Checking.").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends the first words and paragraph before the next stream flush", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      const update = (contentIndex: number, event: Record<string, unknown>) =>
        fake.emit({
          type: "message_update",
          assistantMessageEvent: { contentIndex, ...event },
        });
      for (const delta of ["First", " words.", "\n", "\n", "Next."]) {
        yield* update(0, { type: "text_delta", delta });
      }
      yield* update(0, { type: "text_end", content: "First words.\n\nNext." });

      // On reconnect a new block can restart with just a blank line.
      yield* update(1, { type: "text_delta", delta: "Draft" });
      yield* update(1, { type: "text_start" });
      yield* update(1, { type: "text_delta", delta: "\n\n" });
      yield* update(1, { type: "text_delta", delta: "Again" });
      yield* update(1, { type: "text_end", content: "\n\nAgain." });
      const nextMessage = takeEvent((event) => event.type === "message.updated");
      for (const [text, streaming] of [
        ["First", true],
        ["First words.\n\n", true],
        ["First words.\n\nNext.", false],
        ["Draft", true],
        ["\n\nAgain", true],
        ["\n\nAgain.", false],
      ] as const) {
        const event = yield* nextMessage;
        assert.deepInclude(event.type === "message.updated" && event.message, { text, streaming });
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "does not publish a whitespace-only text block (completes after a stream flush: %s)",
    (outlivesFlush) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_start", contentIndex: 0 },
        });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "\n\n" },
        });
        if (outlivesFlush) yield* TestClock.adjust(Duration.millis(120));
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "\n\n" },
        });
        yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Answer" },
        });
        yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
        yield* fake.emit({ type: "agent_settled" });
        const message = yield* takeEvent((event) => event.type === "message.updated");
        assert.equal(message.type === "message.updated" && message.message.text, "Answer");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows the members of an async pi-subagents workflow as running subagents", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Frames as pi-subagents 0.88.1 sends them for an async `runs.all([alpha, beta])` workflow.
      const step = (key: string, state: string) => ({
        id: key,
        kind: "step",
        label: key,
        state,
        startedAt: 1_000,
        updatedAt: 2_000,
        activity: { currentTool: "bash", turnCount: 1, toolCount: 1 },
        agent: "scout",
        model: "anthropic/claude-haiku-5-5",
      });
      const emitSnapshot = (state: string, alpha: string, beta: string) =>
        fake.emit({
          type: "extension_ui_request",
          id: `widget-${state}`,
          method: "setWidget",
          widgetKey: "subagent-async",
          widgetLines: [
            `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
              kind: "pi-subagents.async-status-snapshot",
              version: 1,
              generatedAt: 2_000,
              runs: [
                {
                  id: "wf-1",
                  kind: "workflow",
                  label: "scout, scout",
                  state,
                  startedAt: 1_000,
                  updatedAt: 2_000,
                  children: [step("alpha", alpha), step("beta", beta)],
                },
              ],
            })}`,
          ],
        });
      const collect = (marker: string) =>
        Effect.gen(function* () {
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: marker,
            toolName: marker,
            result: { content: [{ type: "text", text: "after" }] },
          });
          const statuses = new Map<string, string>();
          while (true) {
            const event = yield* takeEvent(
              (event) =>
                event.type === "subagent.updated" ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.type === "dynamic_tool" &&
                  event.turnItem.toolName === marker),
            );
            if (event.type === "subagent.updated")
              statuses.set(event.subagent.id, event.subagent.status);
            else break;
          }
          return [...statuses.values()].toSorted();
        });
      // The launch snapshot precedes the tool result that names the run.
      yield* emitSnapshot("running", "running", "running");
      assert.deepEqual(yield* collect("unowned"), []);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_wf",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Async workflow started: wf-1" }],
          details: {
            mode: "workflow",
            runId: "wf-1",
            asyncId: "wf-1",
            results: [],
            workflowChildren: {
              version: 1,
              parentToolCallId: "call_wf",
              workflowRunId: "wf-1",
              inventoryComplete: false,
              workflowState: "running",
              children: [],
            },
          },
        },
      });
      assert.deepEqual(yield* collect("marker-1"), ["running", "running"]);
      yield* emitSnapshot("running", "running", "running");
      assert.deepEqual(yield* collect("duplicate"), []);
      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(otherThread));
      // The run can finish one snapshot before its last member.
      yield* emitSnapshot("failed", "running", "failed");
      yield* emitSnapshot("failed", "complete", "failed");
      assert.deepEqual(yield* collect("marker-2"), ["completed", "failed"]);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports that a Pi workflow continues after its coordinator fails", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "extension_ui_request",
        method: "setWidget",
        widgetKey: "subagent-async",
        widgetLines: [
          `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
            kind: "pi-subagents.async-status-snapshot",
            version: 1,
            runs: [
              {
                id: "wf-1",
                kind: "workflow",
                state: "running",
                children: [{ id: "alpha", kind: "step", agent: "scout", state: "running" }],
              },
            ],
          })}`,
        ],
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_wf",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Async workflow started: wf-1" }],
          details: { mode: "workflow", runId: "wf-1", asyncId: "wf-1", results: [] },
        },
      });
      yield* fake.emit({ type: "tool_execution_end", toolName: "marker", toolCallId: "marker" });
      const running = yield* takeEvent(
        (event) =>
          event.type === "subagent.updated" ||
          (event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "marker"),
      );
      assert.isTrue(running.type === "subagent.updated" && running.subagent.status === "running");

      yield* fake.emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "Rate limited" },
      });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(
        terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.childTurnsContinue === true,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const settleAsyncRunAfterTurn = Effect.fnUntraced(function* (
    fake: FakePi,
    continuationRequests?: PiAdapterV2Options["continuationRequests"],
  ) {
    const { runtime, takeEvent } = yield* openRuntime(
      fake,
      "default",
      THREAD_ID,
      SESSION_ID,
      undefined,
      continuationRequests,
    );
    const providerThread = yield* runtime.ensureThread({
      threadId: THREAD_ID,
      modelSelection: modelSelection("default"),
      runtimePolicy,
    });
    yield* startTurn(runtime, providerThread);
    yield* fake.takeRequest("prompt");
    yield* fake.emit({ type: "agent_start" });
    const emitSnapshot = (state: string) =>
      fake.emit({
        type: "extension_ui_request",
        id: `widget-${state}`,
        method: "setWidget",
        widgetKey: "subagent-async",
        widgetLines: [
          `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
            kind: "pi-subagents.async-status-snapshot",
            version: 1,
            generatedAt: 2_000,
            runs: [
              {
                id: "run-1",
                kind: "single",
                state,
                children: [{ id: "step-1", kind: "step", state, agent: "delegate" }],
              },
            ],
          })}`,
        ],
      });
    yield* emitSnapshot("running");
    yield* fake.emit({
      type: "tool_execution_end",
      toolCallId: "call_async",
      toolName: "subagent",
      isError: false,
      result: {
        content: [{ type: "text", text: "Async run started: run-1" }],
        details: { asyncId: "run-1", results: [] },
      },
    });
    const started = yield* takeEvent((event) => event.type === "subagent.updated");
    assert.isTrue(started.type === "subagent.updated" && started.subagent.status === "running");
    yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
    yield* fake.emit({ type: "agent_settled" });
    const held = yield* takeEvent(
      (event) =>
        (event.type === "provider_thread.updated" && event.providerThread.status === "idle") ||
        event.type === "turn.terminal",
    );
    assert.deepEqual(
      held.type === "provider_thread.updated"
        ? held.providerThread.pendingBackgroundTasks?.map((task) => task.taskId)
        : undefined,
      [started.type === "subagent.updated" ? started.subagent.nativeTaskRef?.nativeId : "missing"],
    );
    yield* takeEvent((event) => event.type === "turn.terminal");
    yield* emitSnapshot("complete");
    yield* takeEvent(
      (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
    );
    return { runtime, takeEvent };
  });

  it.effect("keeps an idle session's settled async run pending until Pi's completion wake", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* settleAsyncRunAfterTurn(fake, {
        offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
      });
      // pi-subagents delivers the result to an idle parent as a wake shortly after it settles.
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers);
      const next = yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" ||
          (event.type === "provider_session.updated" && event.providerSession.status === "running"),
      );
      assert.equal(next.type, "provider_session.updated", "released before the wake started");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* offer.dispatchIfCurrent!(Effect.void);
      const released = yield* takeEvent((event) => event.type === "provider_thread.updated");
      assert.deepEqual(
        released.type === "provider_thread.updated"
          ? released.providerThread.pendingBackgroundTasks
          : undefined,
        [],
      );
      assert.isTrue(released.type === "provider_thread.updated" && released.sessionScoped === true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("releases a settled async run when Pi never wakes the idle session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* settleAsyncRunAfterTurn(fake);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* TestClock.adjust(Duration.seconds(5));
      const released = yield* takeEvent((event) => event.type === "provider_thread.updated");
      assert.deepEqual(
        released.type === "provider_thread.updated"
          ? released.providerThread.pendingBackgroundTasks
          : undefined,
        [],
      );
      assert.isTrue(released.type === "provider_thread.updated" && released.sessionScoped === true);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // pi-subagents 0.91 leaves the later steps of a chain queued when an earlier one fails or pauses.
  it.effect.each([
    { state: "failed", first: "failed" },
    { state: "paused", first: "idle" },
  ])("releases an async run that $state before its last step started", ({ state, first }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const emitSnapshot = (state: string) =>
        fake.emit({
          type: "extension_ui_request",
          id: `widget-${state}`,
          method: "setWidget",
          widgetKey: "subagent-async",
          widgetLines: [
            `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
              kind: "pi-subagents.async-status-snapshot",
              version: 1,
              generatedAt: 2_000,
              runs: [
                {
                  id: "run-1",
                  kind: "subagent",
                  state,
                  children: [
                    { id: "step:0", kind: "step", state, agent: "scout" },
                    { id: "step:1", kind: "step", state: "queued", agent: "writer" },
                  ],
                },
              ],
            })}`,
          ],
        });
      yield* emitSnapshot("running");
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_async",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Async chain started: run-1" }],
          details: { asyncId: "run-1", results: [] },
        },
      });
      const takeSubagent = (id: string, status: string) =>
        takeEvent(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === `call_async:subagent:${id}` &&
            event.subagent.status === status,
        );
      yield* takeSubagent("step:1", "pending");
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      yield* emitSnapshot(state);
      yield* takeSubagent("step:0", first);
      yield* takeSubagent("step:1", "cancelled");
      yield* TestClock.adjust(Duration.seconds(5));
      yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.pendingBackgroundTasks?.length === 0,
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["tool", "async run"] as const)(
    "Stop retires a settled Pi turn with a live %s",
    (kind) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        if (kind === "tool") {
          yield* fake.emit({
            type: "tool_execution_start",
            toolCallId: "nested",
            toolName: "bash",
            args: {},
          });
        } else {
          yield* fake.emit({
            type: "extension_ui_request",
            method: "setWidget",
            widgetKey: "subagent-async",
            widgetLines: [
              `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
                kind: "pi-subagents.async-status-snapshot",
                version: 1,
                runs: [
                  {
                    id: "wf",
                    state: "running",
                    children: [{ id: "working", kind: "step", agent: "worker", state: "running" }],
                  },
                ],
              })}`,
            ],
          });
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: "launch",
            toolName: "subagent",
            result: { details: { asyncId: "wf", results: [] } },
          });
        }
        yield* fake.emit({ type: "agent_settled" });
        const done = yield* takeEvent((event) => event.type === "turn.terminal");
        if (done.type !== "turn.terminal") return yield* Effect.die("missing terminal");
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: done.providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* takeEvent(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "stopped",
        );
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "does not pin Pi indefinitely for an unknown async launch with no usable status widget",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setWidget",
          widgetKey: "subagent-async",
          widgetLines: [
            `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({ kind: "pi-subagents.async-status-snapshot", version: 1, runs: [{ id: "unknown", state: "unknown" }] })}`,
          ],
        });
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "launch",
          toolName: "subagent",
          result: { details: { asyncId: "unknown", results: [] } },
        });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        yield* TestClock.adjust(Duration.seconds(5));
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("observes official subagent results without inventing child threads", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_sub",
        toolName: "subagent",
        partialResult: {
          content: [{ type: "text", text: "(running...)" }],
          details: {
            mode: "single",
            results: [
              {
                agent: "scout",
                task: "map the repo",
                exitCode: 0,
                stderr: "",
                sessionFile: "/ignored/custom-extension-session.jsonl",
                messages: [
                  { role: "assistant", content: [{ type: "text", text: "scanning files" }] },
                ],
              },
            ],
          },
        },
      });
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          running.subagent.title === "scout" &&
          running.subagent.prompt === "map the repo" &&
          running.subagent.progress === "scanning files" &&
          running.subagent.childThreadId === null,
      );

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_sub",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "done" }],
          details: {
            mode: "single",
            results: [
              {
                agent: "scout",
                task: "map the repo",
                exitCode: 0,
                stopReason: "stop",
                stderr: "",
                messages: [
                  { role: "assistant", content: [{ type: "text", text: "repo has one file" }] },
                ],
              },
            ],
          },
        },
      });
      const doneCard = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        doneCard.type === "subagent.updated" &&
          doneCard.subagent.result === "repo has one file" &&
          doneCard.subagent.childThreadId === null,
      );
      const subagentItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        subagentItem.type === "turn_item.updated" &&
          subagentItem.turnItem.type === "subagent" &&
          subagentItem.turnItem.childThreadId === null,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a running Step Code subagent's own words, not its startup note", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Step Code's extension: `exitCode: -1` while the task runs; Pi's session note on stderr.
      const notice =
        "Warning: No project session found with id 'subagent-79db0eef-c734-467a-aa0e-456d6873e803'; creating a new session with that id.\n";
      const task = (overrides: Record<string, unknown>) => ({
        agent: "general",
        task: "research preprints",
        exitCode: -1,
        stderr: notice,
        messages: [],
        ...overrides,
      });
      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_step",
        toolName: "subagent",
        partialResult: { content: [], details: { mode: "parallel", results: [task({})] } },
      });
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      assert.isTrue(running.type === "subagent.updated" && running.subagent.progress === undefined);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_step",
        toolName: "subagent",
        isError: true,
        result: {
          content: [],
          details: {
            mode: "parallel",
            results: [
              task({ exitCode: 1, stopReason: "error", stderr: `${notice}model overloaded\n` }),
            ],
          },
        },
      });
      const failed = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "failed",
      );
      assert.isTrue(
        failed.type === "subagent.updated" && failed.subagent.result === "model overloaded",
      );
      // Its words are in `activeText`; `messages` stays empty.
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_step_2",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "There are 42." }],
          details: {
            mode: "single",
            results: [
              task({
                description: "count preprints",
                status: "completed",
                exitCode: 0,
                stopReason: "stop",
                activeText: "There are 42.",
              }),
            ],
          },
        },
      });
      const completed = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        completed.type === "subagent.updated" &&
          completed.subagent.title === "count preprints" &&
          completed.subagent.nativeType === "general" &&
          completed.subagent.result === "There are 42.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("persists edit patches and write content on file change items", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const patch = "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n";
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_edit",
        toolName: "edit",
        args: { path: "a.ts", edits: [{ oldText: "old", newText: "new" }] },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_edit",
        toolName: "edit",
        isError: false,
        result: {
          content: [{ type: "text", text: "Successfully replaced 1 block(s) in a.ts." }],
          details: { diff: "-1 old\n+1 new", patch, firstChangedLine: 1 },
        },
      });
      const edit = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        edit.type === "turn_item.updated" &&
          edit.turnItem.type === "file_change" &&
          edit.turnItem.fileName === "a.ts" &&
          edit.turnItem.diffStr === patch,
      );

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_write",
        toolName: "write",
        args: { path: "b.ts", content: "export {};\n" },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_write",
        toolName: "write",
        isError: false,
        result: { content: [{ type: "text", text: "Successfully wrote to b.ts" }] },
      });
      const write = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        write.type === "turn_item.updated" &&
          write.turnItem.type === "file_change" &&
          write.turnItem.fileName === "b.ts" &&
          write.turnItem.newStr === "export {};\n",
      );

      // A failed edit has no patch, so it keeps the error to show when expanded.
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_edit_failed",
        toolName: "edit",
        args: { path: "c.ts", edits: [{ oldText: "missing", newText: "new" }] },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_edit_failed",
        toolName: "edit",
        isError: true,
        result: { content: [{ type: "text", text: "Could not find the text in c.ts." }] },
      });
      const failedEdit = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "failed",
      );
      assert.isTrue(
        failedEdit.type === "turn_item.updated" &&
          failedEdit.turnItem.type === "file_change" &&
          failedEdit.turnItem.diffStr === "Could not find the text in c.ts.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])("follows an extension rewind with summarize=%s", (summarize) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const root = { type: "model_change", id: "root", parentId: null };
      const user = (id: string, parentId: string) => ({
        type: "message",
        id,
        parentId,
        message: { role: "user", content: [{ type: "text", text: id }] },
      });
      const reply = (id: string, parentId: string) => ({
        type: "message",
        id,
        parentId,
        message: { role: "assistant", content: [] },
      });
      fake.queueEntries({ entries: [root], leafId: "root" });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // Runs one turn to its terminal. `listings` answer the turn's
      // get_entries requests in order.
      const settle = Effect.fnUntraced(function* (
        text: string,
        runOrdinal: number,
        ...listings: ReadonlyArray<unknown>
      ) {
        yield* startTurn(runtime, providerThread, "default", [], text, undefined, runOrdinal);
        yield* fake.takeRequest("prompt");
        for (const listing of listings) fake.queueEntries(listing);
        // Pi acks every prompt; a command-only prompt then settles from
        // an idle probe instead of agent events.
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        if (!text.startsWith("/")) {
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "agent_settled" });
        }
        const turn = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        const thread = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        return {
          turnRef:
            turn.type === "provider_turn.updated" ? turn.providerTurn.nativeTurnRef : undefined,
          head:
            thread.type === "provider_thread.updated"
              ? thread.providerThread.nativeConversationHeadRef?.nativeId
              : undefined,
          retained:
            thread.type === "provider_thread.updated" ? thread.retainedNativeTurnIds : undefined,
        };
      });

      yield* settle("prompt A", 1, {
        entries: [user("uA", "root"), reply("aA", "uA")],
        leafId: "aA",
      });
      const promptB = yield* settle("prompt B", 2, {
        entries: [user("uB", "aA"), reply("aB", "uB")],
        leafId: "aB",
      });
      assert.equal(promptB.turnRef?.nativeId, "uB");
      assert.isUndefined(promptB.retained);

      // The extension moves the leaf back to A's reply. With a summary,
      // pi appends a branch_summary child of that reply as the new leaf.
      const rewoundLeaf = summarize ? "summary" : "aA";
      const summary = summarize ? [{ type: "branch_summary", id: "summary", parentId: "aA" }] : [];
      const rewind = yield* settle(
        "/rewind",
        3,
        { entries: summary, leafId: rewoundLeaf },
        {
          entries: [
            root,
            user("uA", "root"),
            reply("aA", "uA"),
            user("uB", "aA"),
            reply("aB", "uB"),
            ...summary,
          ],
          leafId: rewoundLeaf,
        },
      );
      assert.deepEqual(rewind.retained, ["uA"]);
      assert.equal(rewind.head, rewoundLeaf);
      if (summarize) {
        // The summary is this turn's only entry, and fork cannot re-root
        // before a non-user entry, so rollback may not pass it.
        assert.equal(rewind.turnRef?.strength, "weak");
      } else {
        // Nothing of this turn is on the branch; rollback can pass it.
        assert.isNull(rewind.turnRef);
      }

      // get_entries is append-ordered: after a rewind to an older leaf,
      // the abandoned branch still comes first in the next window.
      const promptC = yield* settle("prompt C", 4, {
        entries: [
          ...(summarize ? [] : [user("uB", "aA"), reply("aB", "uB")]),
          user("uC", rewoundLeaf),
          reply("aC", "uC"),
        ],
        leafId: "aC",
      });
      assert.deepEqual(promptC.turnRef, {
        driver: PI_PROVIDER,
        nativeId: "uC",
        strength: "strong",
      });
      assert.isUndefined(promptC.retained);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Corrupted session data can loop its parentId chain. Finalizing the turn
  // must still finish, and must not report a branch to roll runs back to.
  it.effect.each(["turn window", "full tree"] as const)(
    "finishes a turn whose %s has a parentId cycle",
    (cycleIn) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const root = { type: "model_change", id: "root", parentId: null };
        const cycle = [
          { type: "message", id: "x", parentId: "y", message: { role: "user", content: [] } },
          { type: "message", id: "y", parentId: "x", message: { role: "assistant", content: [] } },
        ];
        fake.queueEntries({ entries: [root], leafId: "root" });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread, "default", [], "prompt", undefined, 1);
        yield* fake.takeRequest("prompt");
        if (cycleIn === "turn window") {
          fake.queueEntries({ entries: cycle, leafId: "x" });
        } else {
          // The leaf is outside the `since` window, so this reads as a rewind
          // and the full tree is walked for the surviving branch.
          fake.queueEntries({ entries: [], leafId: "x" });
          fake.queueEntries({ entries: [root, ...cycle], leafId: "x" });
        }
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        const thread = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        assert.isUndefined(
          thread.type === "provider_thread.updated" ? thread.retainedNativeTurnIds : null,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["missing parent", "invalid parent", "duplicate id"] as const)(
    "does not reconcile malformed session entries: %s",
    (malformed) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const root = { type: "model_change", id: "root", parentId: null };
        fake.queueEntries({ entries: [root], leafId: "root" });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const entry = {
          type: "message",
          id: "x",
          message: { role: "user", content: [] },
          ...(malformed === "missing parent"
            ? {}
            : { parentId: malformed === "invalid parent" ? 42 : null }),
        };
        fake.queueEntries({ entries: [], leafId: "x" });
        fake.queueEntries({
          entries: [
            root,
            entry,
            ...(malformed === "duplicate id" ? [{ ...entry, parentId: "root" }] : []),
          ],
          leafId: "x",
        });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        const thread = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        assert.isUndefined(
          thread.type === "provider_thread.updated" ? thread.retainedNativeTurnIds : null,
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not reconcile a replacement session tree as a native rewind", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueEntries({
        entries: [{ type: "model_change", id: "old-leaf", parentId: null }],
        leafId: "old-leaf",
      });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const finish = Effect.fnUntraced(function* () {
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const update = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isUndefined(
          update.type === "provider_thread.updated" ? update.retainedNativeTurnIds : null,
        );
      });
      // A failed cursor read is followed by a full listing from a new session.
      fake.queueEntries({ entries: [] });
      yield* finish();
      fake.queueEntries({
        entries: [
          {
            type: "message",
            id: "new-user",
            parentId: null,
            message: { role: "user", content: [] },
          },
        ],
        leafId: "new-user",
      });
      yield* finish();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back past turns that left nothing in the session tree", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const turn = (ordinal: number, entryId: string | null): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef:
          entryId === null ? null : { driver: PI_PROVIDER, nativeId: entryId, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: null,
        completedAt: null,
      });
      const rollBackToFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        runtime.rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-1"),
            appRunOrdinal: 1,
            providerTurn: turns[0]!,
          },
          providerThreadTurns: turns,
        });
      const forkedEntries = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      // Only a turn that left nothing follows the target: already there.
      yield* rollBackToFirst([turn(1, "u1"), turn(2, null)]);
      assert.deepEqual(forkedEntries(), []);
      // Pi re-roots before the first later turn that left entries.
      yield* rollBackToFirst([turn(1, "u1"), turn(2, null), turn(3, "u3")]);
      assert.deepEqual(forkedEntries(), ["u3"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back a persisted thread on a fresh runtime after its session was released", () =>
    Effect.gen(function* () {
      const previousFake = yield* makeFakePi;
      const { runtime: previousRuntime } = yield* openRuntime(previousFake);
      const providerThread = yield* previousRuntime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const sessionFile = providerThread.nativeThreadRef?.nativeId;
      assert.isDefined(sessionFile);
      const turn = (ordinal: number, entryId: string): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef: { driver: PI_PROVIDER, nativeId: entryId, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: null,
        completedAt: null,
      });
      const turns = [turn(1, "u1"), turn(2, "u2")];

      // Rollback opens the session the way CheckpointRollbackService does, without resumeThread.
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        initialNativeThreadId: sessionFile!,
      });
      yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
      fake.queueState({ sessionFile: sessionFile! });
      fake.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
      const result = yield* runtime
        .rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-1"),
            appRunOrdinal: 1,
            providerTurn: turns[0]!,
          },
          providerThreadTurns: turns,
        })
        .pipe(Effect.result);

      assert.equal(
        result._tag,
        "Success",
        `rollback on a fresh Pi runtime failed: ${result._tag === "Failure" ? String(result.failure.cause) : ""}`,
      );
      const requests = fake.allRequests();
      const args = fake.lastSpawn().args;
      assert.equal(args[args.indexOf("--session") + 1], sessionFile);
      assert.isFalse(requests.some((request) => request.type === "switch_session"));
      assert.equal(requests.find((request) => request.type === "fork")?.entryId, "u2");
      if (result._tag !== "Success") return;
      assert.equal(
        result.success.providerThread.nativeThreadRef?.nativeId,
        "/fake/rolled-back-session.jsonl",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    "captured handoff",
    "command-only handoff",
    "legacy uncaptured boundary",
    "adopted prompt",
    "retry after creating a recovery fork",
    "label before the discarded prompt",
    "conflicting prior fork",
    "captured boundary on a sibling branch",
    "dangling checkpoint parent",
    "different branch attached after recovery",
  ] as const)("restores a legacy checkpoint after a %s", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const original = `${dir}/z-original.jsonl`;
      const switched = `${dir}/current.jsonl`;
      const priorFork = `${dir}/fork.jsonl`;
      const retained = TURN_ONE_ENTRIES;
      const labelled = scenario === "label before the discarded prompt";
      const retry = labelled || scenario === "retry after creating a recovery fork";
      const conflicting = scenario === "conflicting prior fork";
      const sibling = scenario === "captured boundary on a sibling branch";
      const changedBranch = scenario === "different branch attached after recovery";
      const handoff = sessionMessage(
        "u3",
        sibling || scenario === "dangling checkpoint parent" ? "a1b" : null,
        "user",
        180,
      );
      type Entry = { readonly id: string; readonly parentId: string | null; readonly type: string };
      const sessions = new Map<string, ReadonlyArray<Entry>>();
      const write = (file: string, entries: ReadonlyArray<Entry>) =>
        fs
          .writeFileString(
            file,
            [{ type: "session", version: 3 }, ...entries]
              .map((entry) => encodeJsonLine(entry))
              .join("\n") + "\n",
          )
          .pipe(Effect.tap(() => Effect.sync(() => sessions.set(file, entries))));
      const extra = sessionMessage("other", "a1b", "assistant", 45);
      const discarded = sessionMessage("discarded", labelled ? "label" : "a1b", "user", 160);
      const label = { type: "label", id: "label", parentId: "a1b", targetId: "a1", label: "keep" };
      yield* write(
        original,
        changedBranch
          ? [...retained, extra, discarded]
          : retry
            ? [...retained, ...(labelled ? [label] : []), discarded]
            : retained,
      );
      yield* write(
        switched,
        sibling
          ? [...retained, handoff, sessionMessage("sibling", null, "assistant", 28)]
          : scenario === "dangling checkpoint parent"
            ? [...retained.slice(1), handoff]
            : [handoff],
      );
      if (conflicting) yield* write(priorFork, [...retained, extra]);

      let liveFile = switched;
      const fake = yield* makeFakePiWithResponses((request, response) =>
        Effect.gen(function* () {
          const entries = sessions.get(liveFile) ?? [];
          switch (request.type) {
            case "get_state":
              return { ...response, data: recordedIdleState(liveFile) };
            case "get_entries":
              return {
                ...response,
                data: {
                  entries,
                  leafId:
                    changedBranch && liveFile === original ? "other" : (entries.at(-1)?.id ?? null),
                },
              };
            case "switch_session": {
              const file = request.sessionPath;
              if (typeof file !== "string" || !sessions.has(file))
                throw new Error("Pi switch requested an unknown fixture session");
              liveFile = file;
              return response;
            }
            case "fork": {
              let parentId = entries.find(({ id }) => id === request.entryId)?.parentId;
              assert.isDefined(parentId);
              const path: Array<Entry> = [];
              while (parentId !== null) {
                const entry = entries.find(({ id }) => id === parentId);
                assert.isDefined(entry);
                path.unshift(entry);
                parentId = entry.parentId;
              }
              // Like Pi, drop labels from the path and re-add them with new ids at the leaf.
              const branch: Array<Entry> = [];
              for (const entry of path.filter(({ type }) => type !== "label"))
                branch.push({ ...entry, parentId: branch.at(-1)?.id ?? null });
              for (const entry of path.filter(({ type }) => type === "label"))
                branch.push({
                  ...entry,
                  id: `${entry.id}-copy`,
                  parentId: branch.at(-1)?.id ?? null,
                });
              yield* write(priorFork, branch).pipe(Effect.orDie);
              liveFile = priorFork;
              return response;
            }
            default:
              return response;
          }
        }),
      );
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const [first, next] = uncapturedTurns(providerThread.id);
      assert.isDefined(first);
      assert.isDefined(next);
      const target = { ...first, startedAt: at(scenario === "adopted prompt" ? 20 : 0) };
      const boundary: OrchestrationV2ProviderTurn = {
        ...next,
        nativeTurnRef:
          scenario === "command-only handoff"
            ? null
            : scenario === "legacy uncaptured boundary"
              ? next.nativeTurnRef
              : { driver: PI_PROVIDER, strength: "strong", nativeId: "u3" },
        ...(scenario === "legacy uncaptured boundary"
          ? {}
          : {
              nativeThreadRef: { driver: PI_PROVIDER, strength: "strong", nativeId: switched },
            }),
      };
      const rewind = runtime.rollbackThread({
        providerThread: { ...providerThread, createdAt: at(0) },
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("legacy-checkpoint"),
          appRunOrdinal: target.ordinal,
          providerTurn: target,
        },
        providerThreadTurns: [target, boundary],
      });
      const requests = () =>
        fake.allRequests().flatMap((request) => {
          if (request.type === "switch_session")
            return [{ type: request.type, value: request.sessionPath }];
          if (request.type === "fork") return [{ type: request.type, value: request.entryId }];
          return [];
        });
      if (conflicting || changedBranch) {
        assert.equal((yield* rewind.pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(
          requests(),
          changedBranch ? [{ type: "switch_session", value: original }] : [],
        );
        return;
      }
      const expected = retry || sibling ? priorFork : original;
      const assertRestored = ({ providerThread: restored }: Effect.Success<typeof rewind>) => {
        assert.equal(restored.nativeThreadRef?.nativeId, expected);
        assert.equal(restored.nativeConversationHeadRef?.nativeId, labelled ? "label-copy" : "a1b");
        assert.equal(liveFile, expected);
        assert.deepEqual(
          sessions.get(liveFile)?.filter(({ type }) => type !== "label"),
          retained,
        );
      };
      const expectedRequests = [
        ...(sibling ? [] : [{ type: "switch_session", value: original }]),
        ...(retry || sibling ? [{ type: "fork", value: sibling ? "u3" : "discarded" }] : []),
      ];
      assertRestored(yield* rewind);
      assert.deepEqual(requests(), expectedRequests);
      if (retry) {
        assertRestored(yield* rewind);
        assert.deepEqual(requests(), expectedRequests);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      checkpoint: "strong",
      ordinal: 2,
      handoff: "command",
      returnedPrompt: false,
      discarded: true,
    },
    { checkpoint: "strong", ordinal: 2, handoff: "prompt", returnedPrompt: true, discarded: true },
    {
      checkpoint: "command",
      ordinal: 2,
      handoff: "prompt",
      returnedPrompt: false,
      discarded: false,
    },
    { checkpoint: "weak", ordinal: 2, handoff: "prompt", returnedPrompt: false, discarded: false },
    {
      checkpoint: "command",
      ordinal: 1,
      handoff: "prompt",
      returnedPrompt: false,
      discarded: false,
    },
    { checkpoint: "weak", ordinal: 1, handoff: "prompt", returnedPrompt: true, discarded: true },
  ] as const)("restores the Pi checkpoint after a session round trip %j", (scenario) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const ref = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
        driver: PI_PROVIDER,
        nativeId,
        strength,
      });
      const sessionFile = providerThread.nativeThreadRef!.nativeId!;
      const forkFile = "/fake/rewound.jsonl";
      const turn = (
        ordinal: number,
        nativeTurnRef: OrchestrationV2ProviderTurn["nativeTurnRef"],
        file = sessionFile,
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef,
        nativeThreadRef: ref(file),
        ordinal,
        status: "completed",
        startedAt: at(ordinal * 50 - 50),
        completedAt: at(ordinal * 50),
      });
      const target = turn(
        scenario.ordinal,
        scenario.checkpoint === "strong"
          ? ref("u2")
          : scenario.checkpoint === "weak"
            ? ref("uncaptured", "weak")
            : null,
      );
      const retained =
        scenario.ordinal === 1 || scenario.checkpoint === "command"
          ? TURN_ONE_ENTRIES
          : [
              ...TURN_ONE_ENTRIES,
              sessionMessage("u2", "a1b", "user", 60),
              sessionMessage("a2", "u2", "assistant", 80),
            ];
      const retainedHead = retained.at(-1)!.id;
      const entries = [
        ...retained,
        ...(scenario.discarded
          ? [
              sessionMessage("discarded", retainedHead, "user", 110),
              sessionMessage("discarded-answer", "discarded", "assistant", 120),
            ]
          : []),
        ...(scenario.returnedPrompt ? [sessionMessage("u5", "discarded-answer", "user", 210)] : []),
      ];
      fake.setSessionEntries(entries, forkFile);
      const restored = yield* runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-1"),
          appRunOrdinal: target.ordinal,
          providerTurn: target,
        },
        providerThreadTurns: [
          ...(target.ordinal === 2 ? [turn(1, ref("u1"))] : []),
          target,
          turn(
            target.ordinal + 1,
            scenario.handoff === "prompt" ? ref("away") : null,
            "/fake/other.jsonl",
          ),
          turn(target.ordinal + 2, null, "/fake/clone.jsonl"),
          turn(target.ordinal + 3, null),
          ...(scenario.returnedPrompt ? [turn(target.ordinal + 4, ref("u5"))] : []),
        ],
      });
      const requests = fake.allRequests();
      assert.isFalse(requests.some((request) => request.type === "switch_session"));
      assert.deepEqual(
        requests.filter((request) => request.type === "fork").map((request) => request.entryId),
        scenario.discarded ? ["discarded"] : [],
      );
      assert.equal(
        restored.providerThread.nativeThreadRef?.nativeId,
        scenario.discarded ? forkFile : sessionFile,
      );
      assert.equal(restored.providerThread.nativeConversationHeadRef?.nativeId, retainedHead);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back past a turn whose start entry was never captured", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const rollBackToFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        runtime.rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-1"),
            appRunOrdinal: 1,
            providerTurn: turns[0]!,
          },
          providerThreadTurns: turns,
        });
      const forkedEntries = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      fake.queueEntries(UNCAPTURED_TURN_TREE);
      const unresolved = yield* rollBackToFirst(
        uncapturedTurns(providerThread.id, { startedAt: 60, completedAt: 100 }),
      ).pipe(Effect.result);
      assert.deepEqual(forkedEntries(), []);
      assert.equal(unresolved._tag, "Failure");

      fake.queueEntries({ entries: TURN_ONE_ENTRIES, leafId: "a1b" });
      const missing = yield* rollBackToFirst(uncapturedTurns(providerThread.id)).pipe(
        Effect.result,
      );
      assert.deepEqual(forkedEntries(), []);
      assert.equal(missing._tag, "Failure");

      // An adopted wake precedes its T3 turn, but follows turn 1 and its steer.
      fake.queueEntries(UNCAPTURED_TURN_TREE);
      yield* rollBackToFirst(uncapturedTurns(providerThread.id));
      assert.deepEqual(forkedEntries(), ["u2"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves inherited history when rolling back an uncaptured first turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const rollBackToStart = (startedAt: number) =>
        runtime.rollbackThread({
          providerThread: { ...providerThread, createdAt: at(50) },
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              ...uncapturedTurns(providerThread.id)[1]!,
              ordinal: 1,
              startedAt: at(startedAt),
            },
          ],
        });
      const forkedEntries = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      const entries = {
        entries: [
          ...TURN_ONE_ENTRIES,
          sessionMessage("u2", "a1b", "user", 100),
          sessionMessage("a2", "u2", "assistant", 120),
          sessionMessage("u3", "a2", "user", 160),
          sessionMessage("a3", "u3", "assistant", 180),
        ],
        leafId: "a3",
      };

      // The adopted wake precedes T3's first turn; its steer must be discarded with it.
      fake.queueEntries(entries);
      yield* rollBackToStart(150);
      assert.deepEqual(forkedEntries(), ["u2"]);

      fake.queueEntries(entries);
      yield* rollBackToStart(100);
      assert.deepEqual(forkedEntries(), ["u2", "u2"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a prompt starting with a file path open until Pi answers", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "/workspace/file.ts:12 explain this",
      );
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      // An extension reports progress before the agent starts. Its acknowledgement
      // while Pi still looks idle must not finish a normal prompt.
      for (const message of ["Preparing", "Ready"]) {
        yield* fake.emit({
          type: "extension_ui_request",
          id: message,
          method: "notify",
          notifyType: "info",
          message,
        });
        const notice = yield* takeEvent(
          (event) =>
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"),
        );
        assert.equal(notice.type, "turn_item.updated");
      }
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Here it is" },
      });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      const reply = yield* takeEvent(
        (event) => event.type === "turn.terminal" || event.type === "message.updated",
      );
      assert.isTrue(reply.type === "message.updated" && reply.message.text === "Here it is");
      assert.deepInclude(yield* takeEvent((event) => event.type === "turn.terminal"), {
        status: "completed",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles a command-only prompt from its deferred ack and idle probe", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/command-only");
      yield* fake.takeRequest("prompt");
      // A pure extension command: dialog + notify, then the deferred ack —
      // pi emits no agent_start/agent_settled at all.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-cmd",
        method: "notify",
        message: "done",
        notifyType: "info",
      });
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      // The adapter probes get_state (auto-acked idle by the fake), then
      // settles the turn as completed.
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { change: { model: "openai/model-b", thinking: "minimal" }, setModels: 2 },
    { change: { model: undefined, thinking: "minimal" }, setModels: 1 },
  ])(
    "reapplies the selection after an extension changes it natively (%o)",
    ({ change, setModels }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const selection: ModelSelection = {
          instanceId: PI_INSTANCE_ID,
          model: "anthropic/model-a",
          options: [{ id: "thinking", value: "high" }],
        };
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* startTurn(
          runtime,
          providerThread,
          "anthropic/model-a",
          [],
          "/preset fast",
          selection,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        fake.queueState({
          model:
            change.model === undefined
              ? { provider: "anthropic", id: "model-a" }
              : { provider: "openai", id: "model-b" },
          thinkingLevel: change.thinking,
        });
        yield* startTurn(runtime, providerThread, "anthropic/model-a", [], "Next", selection, 2);
        yield* fake.takeRequest("prompt");
        assert.deepEqual(
          fake
            .allRequests()
            .filter((request) => request["type"] === "set_thinking_level")
            .map((request) => request["level"]),
          ["high", "high"],
        );
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "set_model").length,
          setModels,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["abort", "runtime restart"] as const)(
    "keeps the extension's session file when its handoff turn is stopped (%s)",
    (stop) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread, "default", [], "/handoff");
        yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") return yield* Effect.die("Missing turn");
        if (stop === "abort") fake.rejectQueueClear();
        const childFile = "/fake/extension-child.jsonl";
        fake.switchSessionFile(childFile);
        fake.setStreaming(true);
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: running.providerTurn.id,
          requestRuntimeRestart: stop === "runtime restart",
        });
        assert.deepEqual(
          fake
            .allRequests()
            .map((request) => request["type"])
            .filter((type) => type === "clear_queue" || type === "abort"),
          ["clear_queue", "abort"],
        );
        if (stop === "abort") {
          fake.setStreaming(false);
          yield* fake.emit({ type: "agent_settled", aborted: true });
        }
        const idle = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.equal(
          terminal.type === "turn.terminal" ? terminal.status : undefined,
          "interrupted",
        );
        assert.equal(
          idle.type === "provider_thread.updated"
            ? idle.providerThread.nativeThreadRef?.nativeId
            : undefined,
          childFile,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tracks the session file a user extension switches to during a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.equal(providerThread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      const childFile = "/fake/extension-child.jsonl";

      // An extension command such as /handoff calls ctx.newSession(); later prompts go to its file.
      yield* startTurn(runtime, providerThread, "default", [], "/handoff", undefined, 1);
      yield* fake.takeRequest("prompt");
      fake.switchSessionFile(childFile);
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* takeEvent((event) => event.type === "turn.terminal");

      yield* startTurn(runtime, providerThread, "default", [], "prompt B", undefined, 2);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      const completed = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        completed.type === "provider_turn.updated"
          ? completed.providerTurn.nativeThreadRef?.nativeId
          : undefined,
        childFile,
      );
      const idle = yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" && event.providerThread.status === "idle",
      );
      yield* takeEvent((event) => event.type === "turn.terminal");

      // The persisted ref is what a later resume passes to switch_session.
      assert.equal(
        idle.type === "provider_thread.updated"
          ? idle.providerThread.nativeThreadRef?.nativeId
          : undefined,
        childFile,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves /compacted as an ordinary prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/compacted please");
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(prompt["message"], "/compacted please");
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "compact"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a displayable extension custom message sent during a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "Run");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Pi's live record for pi.sendMessage({ display: true }) carries no id.
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "custom",
          customType: "probe-in-turn",
          content: "Turn summary",
          display: true,
          timestamp: 1796974417674,
        },
      });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      const next = yield* takeEvent(
        (event) =>
          (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") ||
          event.type === "turn.terminal",
      );
      assert.isTrue(
        next.type === "turn_item.updated" &&
          next.turnItem.type === "system_notice" &&
          next.turnItem.message.includes("Turn summary") &&
          next.sessionScoped !== true,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows an extension's startup error in the first turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const notify = (notifyType: string, message: string) =>
        fake.emit({
          type: "extension_ui_request",
          id: message,
          method: "notify",
          notifyType,
          message,
        });
      yield* notify("info", "Loaded 3 snippets");
      yield* notify("error", "No search key: web search is off");
      yield* startTurn(runtime, providerThread);
      yield* notify("info", "Working");
      const takeNotice = () =>
        takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "notify",
        ).pipe(
          Effect.map((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
              ? event.turnItem.input
              : undefined,
          ),
        );
      assert.deepEqual(yield* takeNotice(), {
        message: "No search key: web search is off",
        notifyType: "error",
      });
      assert.deepEqual(yield* takeNotice(), { message: "Working", notifyType: "info" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("names failed MCP servers in the first turn, though Pi reports them before it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // Recorded from Pi 1.10.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "mcp-report",
        method: "notify",
        message:
          "MCP servers need attention:\n  docs: failed: spawn docs-mcp ENOENT\n  mail: needs sign-in\nRun /mcp to fix.",
        notifyType: "warning",
      });
      yield* startTurn(runtime, providerThread);
      const messages: Array<string> = [];
      while (messages.length < 2) {
        const event = yield* takeEvent(
          (entry) => entry.type === "turn_item.updated" && entry.turnItem.type === "system_notice",
        );
        if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice")
          messages.push(event.turnItem.message);
      }
      assert.deepStrictEqual(messages, [
        "The MCP server “docs” did not start: its command is not installed on this computer.",
        "The MCP server “mail” needs you to sign in. Run pi mcp login mail in a terminal.",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["notify", "custom"] as const)(
    "keeps late extension %s output on its settled turn",
    (kind) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread, "default", [], "First");
        yield* fake.takeRequest("prompt");
        const running = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        const firstTurnId =
          running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        // Display is opt-in. Never surface hidden extension bookkeeping.
        yield* fake.emit({
          type: "message_end",
          message: { role: "custom", display: false, content: "Hidden note" },
        });
        yield* fake.emit(
          kind === "notify"
            ? {
                type: "extension_ui_request",
                id: "ui-late",
                method: "notify",
                message: "Late notice",
                notifyType: "warning",
              }
            : {
                type: "message_end",
                message: {
                  role: "custom",
                  display: true,
                  content: [{ type: "text", text: "Late notice" }],
                },
              },
        );
        // The dialog gives an ordered barrier even if the adapter dropped the output.
        yield* fake.emit({
          type: "extension_ui_request",
          id: "barrier",
          method: "confirm",
          title: "Continue?",
        });
        const next = yield* takeEvent(
          (event) => event.type === "turn_item.updated" || event.type === "runtime_request.updated",
        );
        if (next.type !== "turn_item.updated") return assert.fail("Missing late extension output");
        assert.isTrue(next.sessionScoped);
        assert.equal(next.turnItem.providerTurnId, firstTurnId);
        assert.isNull(next.turnItem.nodeId);
        if (kind === "custom") {
          assert.isTrue(
            next.turnItem.type === "system_notice" && next.turnItem.message === "Late notice",
          );
        } else {
          if (next.turnItem.type !== "dynamic_tool") return assert.fail("Missing notification");
          assert.equal(next.turnItem.toolName, "notify");
          assert.deepStrictEqual(next.turnItem.input, {
            message: "Late notice",
            notifyType: "warning",
          });
        }
        assert.equal(runtime.providerSession.status, "ready");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // A failed compact can respond before starting or after compaction_start/end.
  it.effect.each([
    {
      name: "fails a compact Pi rejects before starting",
      compactionEnd: null,
      error: "Nothing to compact (session too small)",
      status: "failed",
    },
    {
      name: "fails a compact after compaction starts",
      compactionEnd: { aborted: false, errorMessage: "Compaction failed: model request failed" },
      error: "model request failed",
      status: "failed",
    },
    {
      name: "completes a compact an extension cancelled",
      compactionEnd: { aborted: true },
      error: "Compaction cancelled",
      status: "completed",
    },
  ])("$name", ({ compactionEnd, error, status }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/compact");
      yield* fake.takeRequest("compact");
      if (compactionEnd !== null) {
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* fake.emit({
          type: "compaction_end",
          reason: "manual",
          result: null,
          ...compactionEnd,
        });
      }
      yield* fake.emit({ type: "response", command: "compact", success: false, error });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.deepEqual(
        terminal.type === "turn.terminal"
          ? { status: terminal.status, failure: terminal.failure?.message }
          : null,
        { status, failure: status === "failed" ? error : undefined },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("restarts Pi when Stop interrupts a user compact", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/compact");
      yield* fake.takeRequest("compact");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "abort"));
      yield* fake.closeStdout;
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { afterTimeout: false, text: "Continue with the tests" },
    { afterTimeout: true, text: "Continue with the tests" },
    { afterTimeout: false, text: "  /workspace/check.ts review this" },
  ])(
    "keeps a text steer's refusal separate from its original prompt, after timeout=$afterTimeout ($text)",
    ({ afterTimeout, text }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        const prompt = yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") assert.fail("missing running turn");
        fake.deferNextPrompt();
        const steering = yield* runtime
          .steerTurn({
            threadId: THREAD_ID,
            runId: RunId.make("run:thread-pi-test:1"),
            providerThread,
            providerTurnId: running.providerTurn.id,
            message: {
              messageId: "message:thread-pi-test:refused" as never,
              text,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          })
          .pipe(Effect.result, Effect.forkScoped);
        const steer = yield* fake.takeRequest("prompt");
        if (afterTimeout) yield* TestClock.adjust("16 seconds");
        yield* fake.emit({
          type: "response",
          id: steer["id"],
          command: "prompt",
          success: false,
          error: "Cannot submit a prompt while compaction is in progress.",
        });
        const delivery = yield* Fiber.join(steering);
        // Without an answer in time it stays unread, and the late refusal leaves it to the chat.
        assert.equal(
          delivery._tag === "Failure" ? delivery.failure._tag : "unread",
          afterTimeout ? "unread" : "ProviderAdapterSteerRunUnsupportedError",
        );
        yield* fake.emit({ type: "response", id: prompt["id"], command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const steerStatuses: Array<string> = [];
        const terminal = yield* takeEvent((event) => {
          if (event.type === "steer.updated") steerStatuses.push(event.status);
          return event.type === "turn.terminal";
        });
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        assert.deepEqual(steerStatuses, afterTimeout ? ["pending"] : []);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("hands back a steer as unsupported when the turn is no longer active", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const error = yield* runtime
        .steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:thread-pi-test:ended"),
          providerThread,
          providerTurnId: "provider-turn:ended" as never,
          message: {
            messageId: "message:thread-pi-test:ended" as never,
            text: "Try this next",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterSteerRunUnsupportedError");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("steers /compact as RPC compact instead of a prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      yield* fake.emit({ type: "agent_start" });
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId: "message:thread-pi-test:steer-compact" as never,
          text: "/compact keep the tests",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const compact = yield* fake.takeRequest("compact");
      assert.equal(compact["customInstructions"], "keep the tests");
      assert.isUndefined(compact["streamingBehavior"]);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.emit({ type: "response", command: "compact", success: true });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("classifies a 429 model error at settlement", () =>
    expectModelFailure("429 Resource exhausted. Please try again later.", "usage_limit"),
  );

  it.effect("persists current xAI capacity text for the thread error banner", () =>
    expectModelFailure("The model is currently at capacity due to high demand."),
  );

  it.effect("persists extension-normalized xAI capacity text for the thread error banner", () =>
    expectModelFailure(
      "Provider overloaded: The model is currently at capacity due to high demand.",
    ),
  );

  // Streamed text is published on a real timer, so this runs on the live clock.
  it.live("shows only the new reasoning when Pi starts a streaming block again", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      // A provider that reconnects mid-reasoning streams the same block from its start.
      const thinking = (event: Record<string, unknown>) =>
        fake.emit({
          type: "message_update",
          assistantMessageEvent: { contentIndex: 0, ...event },
        });
      const reasoningUpdate = Effect.fnUntraced(function* (
        wanted: (item: { readonly status: string; readonly text: string }) => boolean,
      ) {
        const update = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "reasoning" &&
            wanted(event.turnItem),
        );
        return update.type === "turn_item.updated" && update.turnItem.type === "reasoning"
          ? { status: update.turnItem.status, text: update.turnItem.text }
          : null;
      });
      yield* thinking({ type: "thinking_start" });
      yield* thinking({ type: "thinking_delta", delta: "Abandoned attempt" });
      yield* thinking({ type: "thinking_start" });
      yield* thinking({ type: "thinking_delta", delta: "Replacement attempt" });
      assert.deepEqual(
        yield* reasoningUpdate((item) => item.text.endsWith("Replacement attempt")),
        {
          status: "running",
          text: "Replacement attempt",
        },
      );
      // A third attempt that ends with no reasoning leaves nothing of the second on screen.
      yield* thinking({ type: "thinking_start" });
      yield* thinking({ type: "thinking_end" });
      assert.deepEqual(yield* reasoningUpdate((item) => item.status === "completed"), {
        status: "completed",
        text: "",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { toolName: "bash", exitCode: 0, legacy: false },
    { toolName: "powershell", exitCode: 2, legacy: false },
    { toolName: "bash", exitCode: 1, legacy: true },
    { toolName: "powershell", exitCode: 0, legacy: true },
  ])(
    "normalizes $toolName command results, exit=$exitCode legacy=$legacy",
    ({ toolName, exitCode, legacy }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "shell-call",
          toolName,
          args: { command: "echo hello" },
        });
        const running = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        assert.isTrue(
          running.type === "turn_item.updated" &&
            running.turnItem.type === "command_execution" &&
            running.turnItem.status === "running" &&
            running.turnItem.input === "echo hello",
        );
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "shell-call",
          toolName,
          isError: exitCode !== 0,
          result: {
            content: [{ type: "text", text: "hello" }],
            details: { exitCode: legacy ? exitCode : 99 },
            ...(legacy ? {} : { structuredContent: { exit_code: exitCode } }),
          },
        });
        const completed = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        assert.isTrue(
          completed.type === "turn_item.updated" &&
            completed.turnItem.type === "command_execution" &&
            completed.turnItem.title === toolName &&
            completed.turnItem.input === "echo hello" &&
            completed.turnItem.output === "hello" &&
            completed.turnItem.exitCode === exitCode &&
            completed.turnItem.status === (exitCode === 0 ? "completed" : "failed"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("emits session-start dialogs before a turn exists", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // Project-trust style prompt before any turn exists.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      const requestId =
        pending.type === "runtime_request.updated" ? pending.runtimeRequest.id : undefined;
      yield* runtime.respondToRuntimeRequest({ requestId: requestId!, decision: "accept" });
      const uiResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(uiResponse["id"], "ui-trust");
      assert.equal(uiResponse["confirmed"], true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("renders an ask_user_question select from the tool call's structured question", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        args: {
          questions: [
            {
              header: "Area",
              question: "Which area should we work on?",
              options: [
                {
                  label: "Docker/Compose",
                  description: "Review or edit Compose projects",
                  preview: "services:\n  web: {}",
                },
                { label: "Home Assistant", description: "Automations, dashboards or YAML" },
              ],
            },
          ],
        },
      });
      const dockerLine = "1. Docker/Compose — Review or edit Compose projects";
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-ask",
        method: "select",
        title:
          "[Area] Which area should we work on?\n\n--- 1. Docker/Compose preview ---\nservices:\n  web: {}",
        options: [
          dockerLine,
          "2. Home Assistant — Automations, dashboards or YAML",
          "3. Type something.",
        ],
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        return assert.fail("expected a user input request");
      }
      const question = event.turnItem.questions[0];
      assert.deepEqual(
        {
          header: question?.header,
          question: question?.question,
          options: question?.options.map(({ label, description }) => ({ label, description })),
        },
        {
          header: "Area",
          question:
            "Which area should we work on?\n\n--- 1. Docker/Compose preview ---\nservices:\n  web: {}",
          options: [
            { label: "Docker/Compose", description: "Review or edit Compose projects" },
            { label: "Home Assistant", description: "Automations, dashboards or YAML" },
          ],
        },
      );
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { [question!.id]: question!.options[0]!.value },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["id"], "ui-ask");
      assert.equal(response["value"], dockerLine);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("matches an ask_user_question select to the question with the same full title", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const options = [
        { label: "Yes", description: "Go ahead" },
        { label: "No", description: "Stop here" },
      ];
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        // Some models JSON-encode `questions`; the extension decodes it before asking.
        args: {
          questions: JSON.stringify([
            { header: "Deploy", question: "Proceed?", options },
            { header: "Deploy", question: "Proceed? Only for staging?", options },
          ]),
        },
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-ask",
        method: "select",
        title: "[Deploy] Proceed? Only for staging?",
        options: ["1. Yes — Go ahead", "2. No — Stop here", "3. Type something."],
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        return assert.fail("expected a user input request");
      }
      const question = event.turnItem.questions[0];
      assert.equal(question?.question, "Proceed? Only for staging?");
      // Option lines that differ from the recorded call keep the raw select.
      const unmatchedLines = ["1. Yes — Go", "2. No — Stop here", "3. Type something."];
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-unmatched",
        method: "select",
        title: "[Deploy] Proceed?",
        options: unmatchedLines,
      });
      const unmatched = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (
        unmatched.type !== "turn_item.updated" ||
        unmatched.turnItem.type !== "user_input_request"
      ) {
        return assert.fail("expected a user input request");
      }
      const unmatchedQuestion = unmatched.turnItem.questions[0];
      assert.deepEqual(
        {
          header: unmatchedQuestion?.header,
          question: unmatchedQuestion?.question,
          options: unmatchedQuestion?.options.map(({ label, value }) => [label, value]),
        },
        {
          header: "Question",
          question: "[Deploy] Proceed?",
          options: unmatchedLines.map((line) => [line, line]),
        },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers each ask_user_question custom text through its follow-up input", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const args = {
        questions: [
          {
            question: "How many replicas?",
            options: [
              { label: "One", description: "Single instance" },
              { label: "Three", description: "High availability" },
            ],
          },
        ],
      };
      // Parallel questionnaires can ask the same question.
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        args,
      });
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call-parallel",
        toolName: "ask_user_question",
        args,
      });
      const lines = ["1. One — Single instance", "2. Three — High availability"];
      const followUpTitle = `How many replicas?\n\n${lines.join("\n")}\n\nType your answer:`;
      const takeWaitingRequest = Effect.fnUntraced(function* () {
        const event = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
          return assert.fail("expected a user input request");
        }
        return event.turnItem;
      });
      const answerWithCustomText = Effect.fnUntraced(function* (id: string, text: string) {
        yield* fake.emit({
          type: "extension_ui_request",
          id,
          method: "select",
          title: "How many replicas?",
          options: [...lines, "3. Type something."],
        });
        const request = yield* takeWaitingRequest();
        yield* runtime.respondToRuntimeRequest({
          requestId: request.requestId,
          answers: { [request.questions[0]!.id]: text },
        });
        const selectResponse = yield* fake.takeRequest("extension_ui_response");
        assert.equal(selectResponse["value"], "3. Type something.");
      });
      // The extension reads a bare number sent as the select's value as that option.
      yield* answerWithCustomText("ui-ask", "2");
      yield* answerWithCustomText("ui-ask-parallel", "3. Type something.");
      // Parallel dialogs can arrive before the follow-up input, including a multi-select of the
      // same question, which the extension asks as an input with a non-empty placeholder.
      const multiSelectTitle = `How many replicas?\n\n${lines.join("\n")}\n\nEnter the numbers of all that apply.`;
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-multi",
        method: "input",
        title: multiSelectTitle,
        placeholder: "1,3; custom answer",
      });
      // Another extension's blank-placeholder input that only shares the question is asked.
      const unrelatedTitle = "How many replicas?\n\nEnter the release note:";
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-unrelated",
        method: "input",
        title: unrelatedTitle,
        placeholder: "",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-other",
        method: "input",
        title: "Anything else?",
      });
      assert.equal((yield* takeWaitingRequest()).title, multiSelectTitle);
      assert.equal((yield* takeWaitingRequest()).title, unrelatedTitle);
      assert.equal((yield* takeWaitingRequest()).title, "Anything else?");
      for (const [id, value] of [
        ["ui-custom", "2"],
        ["ui-custom-parallel", "3. Type something."],
      ]) {
        yield* fake.emit({
          type: "extension_ui_request",
          id,
          method: "input",
          title: followUpTitle,
          placeholder: "",
        });
        const nextTitle = `Next question after ${id}?`;
        yield* fake.emit({
          type: "extension_ui_request",
          id: `next-${id}`,
          method: "input",
          title: nextTitle,
        });
        assert.equal((yield* takeWaitingRequest()).questions[0]?.id, `next-${id}`);
        const inputResponse = yield* fake.takeRequest("extension_ui_response");
        assert.deepEqual({ id: inputResponse["id"], value: inputResponse["value"] }, { id, value });
      }
      // An answer staged when the turn ends is dropped, so a later matching input is asked.
      yield* answerWithCustomText("ui-ask-late", "7");
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-custom-late",
        method: "input",
        title: followUpTitle,
        placeholder: "",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-after",
        method: "input",
        title: "Anything else?",
      });
      assert.equal((yield* takeWaitingRequest()).title, followUpTitle);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("expires native dialogs and rejects stale answers without caching approval", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const dialog = {
        type: "extension_ui_request",
        method: "confirm",
        title: "Allow extension?",
        message: "Approve this operation",
      };
      yield* fake.emit({ ...dialog, id: "timed-dialog", timeout: 1000 });
      const pending = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
      );
      assert.isTrue(
        pending.type === "turn_item.updated" && pending.turnItem.type === "approval_request",
      );
      if (pending.type !== "turn_item.updated" || pending.turnItem.type !== "approval_request")
        return;
      const requestId = pending.turnItem.requestId;
      yield* TestClock.adjust(Duration.seconds(1));
      yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.id === requestId &&
          event.runtimeRequest.status === "cancelled",
      );
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["cancelled"], true);
      const late = yield* Effect.result(
        runtime.respondToRuntimeRequest({
          requestId: pending.turnItem.requestId,
          decision: "acceptForSession",
        }),
      );
      assert.equal(late._tag, "Failure");
      yield* fake.emit({ ...dialog, id: "fresh-dialog", timeout: 1000 });
      const fresh = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.status === "pending" &&
          event.runtimeRequest.nativeRequestRef?.nativeId === "fresh-dialog",
      );
      if (fresh.type !== "runtime_request.updated") return;
      yield* runtime.respondToRuntimeRequest({
        requestId: fresh.runtimeRequest.id,
        decision: "accept",
      });
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["id"], "fresh-dialog");
      // The old expiry must not cancel an already answered request, and zero disables expiry.
      yield* fake.emit({ ...dialog, id: "zero-timeout", timeout: 0 });
      const zero = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.status === "pending" &&
          event.runtimeRequest.nativeRequestRef?.nativeId === "zero-timeout",
      );
      yield* TestClock.adjust(Duration.seconds(60));
      if (zero.type !== "runtime_request.updated") return;
      yield* runtime.respondToRuntimeRequest({
        requestId: zero.runtimeRequest.id,
        decision: "decline",
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["id"], "zero-timeout");
      assert.equal(response["confirmed"], false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels startup dialogs when Pi exits before a turn exists", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "startup",
        method: "confirm",
        title: "Trust project?",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      if (pending.type !== "runtime_request.updated") return;
      yield* fake.closeStdout;
      const cancelled = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.id === pending.runtimeRequest.id &&
          event.runtimeRequest.status === "cancelled",
      );
      assert.isTrue(cancelled.type === "runtime_request.updated");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("remembers session approvals only for identical confirmation content", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // Project-trust style prompt before any turn exists.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      const requestId =
        pending.type === "runtime_request.updated" ? pending.runtimeRequest.id : undefined;
      yield* runtime.respondToRuntimeRequest({
        requestId: requestId!,
        decision: "acceptForSession",
      });
      const uiResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(uiResponse["id"], "ui-trust");
      assert.equal(uiResponse["confirmed"], true);
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust-again",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["id"], "ui-trust-again");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-other",
        method: "confirm",
        title: "Run project extensions?",
        message: "A different project.",
      });
      const other = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      assert.isTrue(
        other.type === "runtime_request.updated" &&
          other.runtimeRequest.nativeRequestRef?.nativeId === "ui-other",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("emits a valid empty select option and returns its original value", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-select",
        method: "select",
        title: "Pick a tag",
        options: ["stable", "", "   "],
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        return assert.fail("expected a user input request");
      }
      const questions = decodeUserInputQuestions(event.turnItem.questions);
      assert.equal(questions[0]?.header, "Question");
      assert.equal(questions[0]?.question, "Pick a tag");
      assert.deepEqual(
        questions[0]?.options.map((option) => [option.label, option.value]),
        [
          ["stable", "stable"],
          ["Empty value", ""],
          ["Empty value", "   "],
        ],
      );
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { "ui-select": "" },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["value"], "");
      assert.isUndefined(response["cancelled"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { title: "Name", placeholder: "  ", expectedHeader: "Question", expectedQuestion: "Name" },
    {
      title: "   ",
      placeholder: "Your name",
      expectedHeader: "Question",
      expectedQuestion: "Your name",
    },
    { title: "", placeholder: "", expectedHeader: "Question", expectedQuestion: "Enter a value." },
    { title: "Name", placeholder: "Name", expectedHeader: "Question", expectedQuestion: "Name" },
    {
      title: "Name",
      placeholder: "Your full name",
      expectedHeader: "Name",
      expectedQuestion: "Your full name",
    },
  ])(
    "keeps an input dialog answerable with title '$title' and placeholder '$placeholder'",
    (sample) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "ui-blank",
          method: "input",
          title: sample.title,
          placeholder: sample.placeholder,
        });
        const event = yield* takeEvent(
          (item) =>
            item.type === "turn_item.updated" && item.turnItem.type === "user_input_request",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request")
          return assert.fail("expected a user input request");
        const [question] = decodeUserInputQuestions(event.turnItem.questions);
        assert.equal(question?.header, sample.expectedHeader);
        assert.equal(question?.question, sample.expectedQuestion);
        yield* runtime.respondToRuntimeRequest({
          requestId: event.turnItem.requestId,
          answers: { "ui-blank": "Ada" },
        });
        const response = yield* fake.takeRequest("extension_ui_response");
        assert.equal(response["value"], "Ada");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("offers an explicit empty value for extension input dialogs", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-input",
        method: "input",
        title: "Optional value",
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      assert.isTrue(
        event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request")
        return;
      assert.equal(event.turnItem.questions[0]?.options[0]?.value, "");
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { "ui-input": "" },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["value"], "");
      assert.isUndefined(response["cancelled"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the complete editor prefill editable and returns exact edited text", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const prefill = `  fix(server): retain full editor content\n\n${"detail\n".repeat(500)}  `;
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-editor",
        method: "editor",
        title: "Commit message",
        prefill,
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request")
        return;
      assert.equal(event.turnItem.questions[0]?.initialAnswer, prefill);
      assert.deepEqual(event.turnItem.questions[0]?.options, []);
      assert.equal(event.turnItem.questions[0]?.header, "Question");
      assert.equal(event.turnItem.questions[0]?.question, "Commit message");
      const edited = "  fix(server): edited commit message\n\n";
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { "ui-editor": edited },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["value"], edited);
      assert.isUndefined(response["cancelled"]);
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-editor-cleared",
        method: "editor",
        title: "Commit message",
        prefill,
      });
      const cleared = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "user_input_request" &&
          event.turnItem.questions.some((question) => question.id === "ui-editor-cleared"),
      );
      if (cleared.type !== "turn_item.updated" || cleared.turnItem.type !== "user_input_request")
        return;
      yield* runtime.respondToRuntimeRequest({
        requestId: cleared.turnItem.requestId,
        answers: { "ui-editor-cleared": "" },
      });
      const emptyResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(emptyResponse["value"], "");
      assert.isUndefined(emptyResponse["cancelled"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a Pi session approval specific to the entire long tool input", () =>
    Effect.gen(function* () {
      const bridge = yield* Effect.promise(() =>
        loadMcpBridge({ runtimeMode: "approval-required" }),
      );
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { ui: { confirm: (title: string, message: string) => Promise<boolean> } },
      ) => Promise<unknown>;
      const confirm = (input: unknown, toolName = "bash") =>
        Effect.promise(async () => {
          const prompts: { title: string; message: string }[] = [];
          await hook(
            { toolName, input },
            {
              ui: {
                confirm: async (title, message) => {
                  prompts.push({ title, message });
                  return true;
                },
              },
            },
          );
          assert.lengthOf(prompts, 1);
          return prompts[0]!;
        });
      const filler = "a".repeat(4100);
      const command = filler + "\necho one";
      const first = yield* confirm({ command });
      const second = yield* confirm({ command: filler + "\necho two" });
      assert.notEqual(first.message, second.message);
      const write = yield* confirm({ content: filler, path: "src/main.ts" }, "write");
      const other = yield* confirm({ content: filler + "!", path: "src/main.ts" }, "write");
      assert.notEqual(write.message, other.message);

      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const send = (id: string, prompt: typeof first) =>
        fake.emit({ type: "extension_ui_request", id, method: "confirm", ...prompt });
      const takeApproval = (expected: string) =>
        Effect.gen(function* () {
          const item = yield* takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "approval_request" &&
              event.turnItem.status === "waiting",
          );
          if (item.type !== "turn_item.updated" || item.turnItem.type !== "approval_request")
            return assert.fail("Missing approval request");
          assert.equal(item.turnItem.prompt, expected);
          return item.turnItem.requestId;
        });
      yield* send("one", first);
      const requestId = yield* takeApproval(command);
      yield* runtime.respondToRuntimeRequest({ requestId, decision: "acceptForSession" });
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["id"], "one");
      yield* send("same", yield* confirm({ command }));
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["id"], "same");
      yield* send("two", second);
      assert.notEqual(yield* takeApproval(filler + "\necho two"), requestId);
      yield* send("write", write);
      yield* takeApproval("src/main.ts");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("raises bridge edit confirmations as file-change approvals", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      for (const [id, title, requestKind] of [
        ["ui-edit", "Allow edit?", "file-change"],
        ["ui-bash", "Allow bash?", "command"],
        ["ui-ext", "Deploy to staging?", "command"],
      ] as const) {
        yield* fake.emit({ type: "extension_ui_request", id, method: "confirm", title });
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.isTrue(
          item.type === "turn_item.updated" &&
            item.turnItem.type === "approval_request" &&
            item.turnItem.requestKind === requestKind,
          `${title} should be ${requestKind}`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["pi", "stepCode"])(
    "recovers a silent %s turn only when its prompt is missing from the resumed branch",
    (driver) =>
      Effect.gen(function* () {
        const open = (fake: FakePi) =>
          openRuntime(
            fake,
            "default",
            THREAD_ID,
            SESSION_ID,
            undefined,
            undefined,
            driver === "stepCode" ? { policy: runtimePolicy } : undefined,
          );
        const cut = yield* Effect.scoped(
          Effect.gen(function* () {
            const fake = yield* makeFakePi;
            const { runtime, takeEvent } = yield* open(fake);
            const selection = { instanceId: runtime.instanceId, model: "default" };
            const providerThread = yield* runtime.ensureThread({
              threadId: THREAD_ID,
              modelSelection: selection,
              runtimePolicy,
            });
            yield* startTurn(runtime, providerThread, "default", [], "Look", selection);
            const first = yield* fake.takeRequest("prompt");
            const prompt =
              first.message === "/plan off" ? yield* fake.takeRequest("prompt") : first;
            assert.equal(prompt.message, "Look");
            const event = yield* takeEvent((event) => event.type === "provider_turn.updated");
            if (event.type !== "provider_turn.updated") throw new Error("Missing turn");
            return { providerThread, turn: event.providerTurn, text: "Look" };
          }),
        );
        const fake = yield* makeFakePi;
        const { runtime } = yield* open(fake);
        const resumed = yield* runtime.resumeThread({ providerThread: cut.providerThread });
        const check = (head: string | null) =>
          runtime.hasRestartPrompt!({
            ...cut,
            providerThread: {
              ...resumed,
              nativeConversationHeadRef:
                head === null
                  ? null
                  : {
                      driver: runtime.driver,
                      nativeId: head,
                      strength: "strong",
                    },
            },
          });
        fake.queueEntries({ entries: [], leafId: null });
        assert.isFalse(yield* check(null));
        // A prompt from an abandoned branch does not count.
        fake.queueEntries({ entries: TURN_ONE_ENTRIES, leafId: "a1" });
        assert.isFalse(yield* check("a1"));
        fake.queueEntries({ entries: TURN_ONE_ENTRIES, leafId: "a1b" });
        assert.isTrue(yield* check("a1"));
        fake.queueEntries({ entries: TURN_ONE_ENTRIES, leafId: "a1b" });
        assert.isUndefined(yield* check("another-branch"));
        fake.queueEntries({ entries: [] });
        assert.isUndefined(yield* check(null));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads a thread snapshot from pi's active branch", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueMessages({
        messages: [
          {
            role: "user",
            content: "hello pi",
            timestamp: 1700000000000,
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "hello back" }],
            timestamp: 1700000001000,
          },
          { role: "toolResult", content: [] },
        ],
      });
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.equal(snapshot.messages.length, 2);
      assert.equal(snapshot.messages[0]!.role, "user");
      assert.equal(snapshot.messages[0]!.text, "hello pi");
      assert.equal(snapshot.messages[1]!.role, "assistant");
      assert.equal(snapshot.messages[1]!.text, "hello back");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps snapshot message identities distinct across native sessions", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const first = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const messages = {
        messages: [{ role: "user", content: "same text", timestamp: 1700000000000 }],
      };
      fake.queueMessages(messages);
      const a = yield* runtime.readThreadSnapshot({ providerThread: first });
      fake.queueState({ sessionFile: "/fake/another-session.jsonl" });
      const second = yield* runtime.ensureThread({
        threadId: ThreadId.make("second-thread"),
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: {
          ...first,
          nativeThreadRef: {
            driver: PI_PROVIDER,
            nativeId: "/fake/another-session.jsonl",
            strength: "strong",
          },
        },
      });
      fake.queueMessages(messages);
      const b = yield* runtime.readThreadSnapshot({ providerThread: second });
      assert.notEqual(a.messages[0]!.id, b.messages[0]!.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects a nonpersistent session UUID instead of treating it as a resumable path", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      // A --no-session Pi keeps its session in memory and reports no file.
      fake.queueState({ sessionFile: undefined });
      const result = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.result);
      assert.equal(result._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a settled turn's late prompt rejection off the next turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // An extension command can hold its prompt ack open past settlement.
      yield* startTurn(runtime, providerThread, "default", [], "/my-command");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const firstTerminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(firstTerminal.type === "turn.terminal" && firstTerminal.status === "completed");

      yield* startTurn(runtime, providerThread, "default", [], "Second turn", undefined, 2);
      yield* fake.takeRequest("prompt");
      // The rejection answers the first turn's prompt. It must not consume or
      // fail the second turn's prompt acknowledgement.
      yield* fake.emit({
        type: "response",
        command: "prompt",
        success: false,
        error: "late command rejection",
      });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const secondTerminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(
        secondTerminal.type === "turn.terminal" && secondTerminal.status === "completed",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows compaction progress and completes the same activity row", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "compaction_start", reason: "threshold" });

      const runningNode = yield* takeEvent(
        (event) => event.type === "node.updated" && event.node.kind === "system",
      );
      const runningItem = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.isTrue(
        runningNode.type === "node.updated" &&
          runningNode.node.status === "running" &&
          runningItem.type === "turn_item.updated" &&
          runningItem.turnItem.type === "compaction" &&
          runningItem.turnItem.status === "running" &&
          runningItem.turnItem.title === "Compacting context...",
      );

      yield* fake.emit({
        type: "compaction_end",
        reason: "threshold",
        result: { summary: "smaller", tokensBefore: 200_000, estimatedTokensAfter: 3_400 },
        aborted: false,
        willRetry: false,
      });
      const completedNode = yield* takeEvent(
        (event) => event.type === "node.updated" && event.node.kind === "system",
      );
      const completedItem = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.isTrue(
        runningNode.type === "node.updated" &&
          completedNode.type === "node.updated" &&
          runningItem.type === "turn_item.updated" &&
          runningItem.turnItem.type === "compaction" &&
          completedItem.type === "turn_item.updated" &&
          completedItem.turnItem.type === "compaction" &&
          completedNode.node.id === runningNode.node.id &&
          completedNode.node.status === "completed" &&
          completedItem.turnItem.id === runningItem.turnItem.id &&
          completedItem.turnItem.ordinal === runningItem.turnItem.ordinal &&
          completedItem.turnItem.startedAt === runningItem.turnItem.startedAt &&
          completedItem.turnItem.status === "completed" &&
          completedItem.turnItem.title === "Context compacted" &&
          completedItem.turnItem.beforeTokenCount === 200_000 &&
          completedItem.turnItem.afterTokenCount === 3_400,
      );

      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses distinct compaction IDs for first turns in separate threads", () =>
    Effect.gen(function* () {
      const firstFake = yield* makeFakePi;
      const { runtime: firstRuntime, takeEvent: takeFirstEvent } = yield* openRuntime(firstFake);
      const firstProviderThread = yield* firstRuntime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(firstRuntime, firstProviderThread);
      yield* firstFake.takeRequest("prompt");
      yield* firstFake.emit({ type: "agent_start" });
      yield* firstFake.emit({ type: "compaction_start", reason: "threshold" });
      const first = yield* takeFirstEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      const secondThreadId = ThreadId.make("thread-pi-test-second");
      const secondFake = yield* makeFakePi;
      const { runtime: secondRuntime, takeEvent: takeSecondEvent } = yield* openRuntime(
        secondFake,
        "default",
        secondThreadId,
        ProviderSessionId.make("provider-session-pi-test-second"),
      );
      const secondProviderThread = yield* secondRuntime.ensureThread({
        threadId: secondThreadId,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(
        secondRuntime,
        secondProviderThread,
        "default",
        [],
        "Hello from another thread",
        undefined,
        1,
        secondThreadId,
      );
      yield* secondFake.takeRequest("prompt");
      yield* secondFake.emit({ type: "agent_start" });
      yield* secondFake.emit({ type: "compaction_start", reason: "threshold" });
      const second = yield* takeSecondEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      assert.isTrue(
        first.type === "turn_item.updated" &&
          first.turnItem.type === "compaction" &&
          second.type === "turn_item.updated" &&
          second.turnItem.type === "compaction" &&
          first.turnItem.ordinal === second.turnItem.ordinal &&
          first.turnItem.id !== second.turnItem.id,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows aborted compactions as stopped", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      const running = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        aborted: true,
        willRetry: false,
      });
      const stopped = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.isTrue(
        running.type === "turn_item.updated" &&
          running.turnItem.type === "compaction" &&
          stopped.type === "turn_item.updated" &&
          stopped.turnItem.type === "compaction" &&
          stopped.turnItem.id === running.turnItem.id &&
          stopped.turnItem.status === "cancelled" &&
          stopped.turnItem.title === "Context compaction stopped",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "compacts a copy of the live session in another Pi and hands the result to the live one",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const dir = yield* fileSystem.makeTempDirectoryScoped();
        const sessionFile = `${dir}/live.jsonl`;
        // Pi is mid-append: the torn last line must stay out of the copy and the live file.
        const live = [
          JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir }),
          JSON.stringify(sessionMessage("u1", null, "user", 1)),
          JSON.stringify(sessionMessage("a1", "u1", "assistant", 2)),
          '{"type":"message","id":"a2","parentId":"a1","mess',
        ].join("\n");
        yield* fileSystem.writeFileString(sessionFile, live);
        let rejectHandOff = false;
        const fake = yield* makeFakePiWithResponses((request, response) =>
          Effect.succeed(
            rejectHandOff &&
              String(request["message"]).startsWith(`/${PI_T3_PREPARED_COMPACTION_COMMAND} `)
              ? { ...response, data: { disposition: "ignored" } }
              : // Reporting is best effort: a failure must not fail the turn.
                request["message"] === `/${PI_T3_COMPACTION_POINT_COMMAND}`
                ? { ...response, success: false, error: "busy" }
                : response,
          ),
        );
        const compactionUsage = { input: 90_000, output: 2_000, cost: { total: 0.4 } };
        let compactGate: Deferred.Deferred<void> | undefined;
        const forkFake = yield* makeFakePiWithResponses((request, response) =>
          (request["type"] === "compact" && compactGate !== undefined
            ? Deferred.await(compactGate)
            : Effect.void
          ).pipe(
            Effect.as(
              request["type"] === "compact"
                ? {
                    ...response,
                    data: {
                      summary: "Earlier work",
                      firstKeptEntryId: "a1",
                      tokensBefore: 120_000,
                      estimatedTokensAfter: 30_000,
                      usage: compactionUsage,
                      details: { readFiles: ["a.ts"], modifiedFiles: [] },
                    },
                  }
                : request["type"] === "set_model" && request["provider"] === "extension"
                  ? { ...response, success: false, error: "Model not found: extension/model-x" }
                  : response,
            ),
          ),
        );
        const { runtime: plain } = yield* openRuntime(yield* makeFakePi);
        const enabled = yield* Ref.make(true);
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          forkFake,
          undefined,
          undefined,
          undefined,
          Ref.get(enabled),
        );
        const model = { provider: "openai", id: "model-a", contextWindow: 200_000 };
        fake.queueState({ sessionFile, model });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.queueState({ sessionFile, model, thinkingLevel: "medium" });
        fake.queueState({ sessionFile, model });
        const off = yield* plain.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        }).pipe(Effect.flip);
        assert.deepInclude(off, { detail: "Background compaction is off" });

        const prepared = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        });
        assert.isNotNull(prepared);
        assert.isTrue(prepared.isInstalled?.());
        assert.deepInclude(prepared, {
          nativeThreadId: sessionFile,
          sourceNativeThreadId: sessionFile,
          cutPoint: "a1",
          afterTokenCount: 30_000,
        });
        const copyArgs = forkFake.lastSpawn().args;
        assert.notEqual(copyArgs[copyArgs.indexOf("--fork") + 1], sessionFile);
        assert.isTrue(copyArgs.includes("--session-dir") && copyArgs.includes("--no-extensions"));
        assert.deepEqual(
          forkFake.allRequests().map((request) => request["type"]),
          ["set_model", "set_thinking_level", "compact"],
        );
        assert.equal(forkFake.allRequests()[1]?.["level"], "medium");
        // The summary stands in for Pi's own at its compaction point: Pi's prompt, no shorter focus.
        assert.notProperty(forkFake.allRequests()[2] ?? {}, "customInstructions");
        assert.equal(yield* fileSystem.readFileString(sessionFile), live);
        const handed = fake
          .allRequests()
          .map((request) => String(request["message"]))
          .filter((message) => message.startsWith(`/${PI_T3_PREPARED_COMPACTION_COMMAND}`));
        assert.deepEqual(
          JSON.parse(Buffer.from(handed[0]!.split(" ")[1]!, "base64").toString("utf8")),
          {
            sessionFile,
            model: "openai/model-a",
            leafId: "a1",
            summary: "Earlier work",
            firstKeptEntryId: "a1",
            tokensBefore: 120_000,
            estimatedTokensAfter: 30_000,
            usage: compactionUsage,
            details: { readFiles: ["a.ts"], modifiedFiles: [] },
          },
        );

        yield* runtime.discardPreparedCompaction!(prepared);
        assert.equal(
          fake.allRequests().at(-1)?.["message"],
          `/${PI_T3_PREPARED_COMPACTION_COMMAND}`,
        );

        // Pi's compaction point reaches the scheduler only, never stored usage.
        assert.isUndefined(yield* runtime.compactionThreshold!(sessionFile));
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const reportPoint = (point: { model: string; tokens: number; cleared?: boolean }) =>
          fake.emit({
            type: "extension_ui_request",
            method: "setStatus",
            statusKey: PI_T3_COMPACTION_POINT_STATUS,
            statusText: JSON.stringify(point),
          });
        const reportUsage = (totalTokens: number) =>
          Effect.gen(function* () {
            yield* fake.emit({
              type: "message_end",
              message: { role: "assistant", content: [], usage: { input: 1, totalTokens } },
            });
            return yield* takeEvent(
              (event) =>
                event.type === "provider_turn.updated" &&
                event.providerTurn.tokenUsage?.usedTokens === totalTokens,
            );
          });
        yield* reportPoint({ model: "openai/model-a", tokens: 200_000 - 16_384 });
        // Providers behind some proxies stream zero usage and report it on the finished message.
        yield* fake.emit({ type: "message_update", usage: { totalTokens: 0 } });
        const usage = yield* reportUsage(150_000);
        assert.isTrue(
          usage.type === "provider_turn.updated" &&
            usage.providerTurn.status === "running" &&
            usage.providerTurn.tokenUsage?.autoCompactThreshold === undefined,
        );
        assert.equal(yield* runtime.compactionThreshold!(sessionFile), 200_000 - 16_384);
        assert.isUndefined(yield* runtime.compactionThreshold!(`${dir}/other.jsonl`));
        // The extension reports its compaction point only once T3 asks, before each turn.
        assert.isTrue(
          fake
            .allRequests()
            .some((request) => request["message"] === `/${PI_T3_COMPACTION_POINT_COMMAND}`),
        );

        // A model an extension registers: the copy runs without extensions, so it is tried once.
        fake.queueState({ sessionFile, model });
        fake.queueState({ sessionFile, model });
        const installed = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        });
        assert.isNotNull(installed);
        yield* reportPoint({ model: "extension/model-x", tokens: 32_000 - 16_384, cleared: true });
        yield* reportUsage(12_000);
        assert.isFalse(installed.isInstalled?.());
        assert.equal(yield* runtime.compactionThreshold!(sessionFile), 32_000 - 16_384);
        const extensionModel = { provider: "extension", id: "model-x", contextWindow: 32_000 };
        fake.queueState({ sessionFile, model: extensionModel });
        yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        }).pipe(Effect.flip);
        assert.isUndefined(yield* runtime.compactionThreshold!(sessionFile));
        fake.queueState({ sessionFile, model: extensionModel });
        yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        }).pipe(Effect.flip);
        assert.equal(
          forkFake
            .allRequests()
            .filter(
              (request) => request["provider"] === "extension" && request["type"] === "set_model",
            ).length,
          1,
        );
        yield* reportPoint({ model: "openai/model-a", tokens: 200_000 - 16_384 });
        yield* reportUsage(13_000);
        assert.equal(yield* runtime.compactionThreshold!(sessionFile), 200_000 - 16_384);

        // A native /model while the copy compacted: its summary never reaches the live Pi.
        const handOffs = () =>
          fake
            .allRequests()
            .filter((request) =>
              String(request["message"]).startsWith(`/${PI_T3_PREPARED_COMPACTION_COMMAND} `),
            ).length;
        const handedBefore = handOffs();
        fake.queueState({ sessionFile, model });
        fake.queueState({ sessionFile, model: { ...model, id: "model-b" } });
        const moved = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        }).pipe(Effect.flip);
        assert.deepInclude(moved, {
          detail: "Pi changed session or model while the copy compacted",
        });
        assert.equal(handOffs(), handedBefore);

        // A hand-off that does not finish clears whatever the live Pi may already hold.
        rejectHandOff = true;
        fake.queueState({ sessionFile, model });
        fake.queueState({ sessionFile, model });
        yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        }).pipe(Effect.flip);
        assert.equal(
          fake.allRequests().at(-1)?.["message"],
          `/${PI_T3_PREPARED_COMPACTION_COMMAND}`,
        );

        // Mid-compaction the summary may still be unread, so a clear waits for compaction_end,
        // which clears even a failed compaction's summary the scheduler no longer tracks.
        rejectHandOff = false;
        fake.queueState({ sessionFile, model });
        fake.queueState({ sessionFile, model });
        yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        });
        yield* fake.emit({ type: "compaction_start", reason: "threshold" });
        yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        );
        const sentBefore = fake.allRequests().length;
        yield* runtime.discardPreparedCompaction!(prepared);
        assert.equal(fake.allRequests().length, sentBefore);
        yield* fake.emit({ type: "compaction_end", reason: "threshold", aborted: true });
        while (true) {
          const sent = yield* fake.takeRequest("prompt");
          if (
            sent["message"] === `/${PI_T3_PREPARED_COMPACTION_COMMAND}` &&
            fake.allRequests().indexOf(sent) >= sentBefore
          )
            break;
        }

        // Pi compacting by itself while the copy compacts makes the copy stale; it is not handed over.
        compactGate = yield* Deferred.make<void>();
        fake.queueState({ sessionFile, model });
        fake.queueState({ sessionFile, model });
        const handedBeforeStale = handOffs();
        const compactsBefore = forkFake.allRequests().length;
        const stale = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: modelSelection("default"),
        }).pipe(Effect.flip, Effect.forkChild);
        while (true) {
          const sent = yield* forkFake.takeRequest("compact");
          if (forkFake.allRequests().indexOf(sent) >= compactsBefore) break;
        }
        yield* fake.emit({ type: "compaction_start", reason: "threshold" });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "running",
        );
        yield* fake.emit({ type: "compaction_end", reason: "threshold", aborted: true });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "cancelled",
        );
        yield* Deferred.succeed(compactGate, undefined);
        assert.deepInclude(yield* Fiber.join(stale), {
          detail: "Pi compacted by itself since the copy was taken",
        });
        assert.equal(handOffs(), handedBeforeStale);

        yield* Ref.set(enabled, false);
        assert.isUndefined(yield* runtime.compactionThreshold!(sessionFile));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the turn open and updates one retry row through final failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");

      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: true });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 3_000,
        errorMessage: "529 overloaded",
      });
      const firstRetry = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          firstRetry.turnItem.status === "running" &&
          firstRetry.turnItem.title === "Provider retry" &&
          firstRetry.turnItem.failure.retryable === true &&
          firstRetry.turnItem.retry?.attempt === 1 &&
          firstRetry.turnItem.retry.maxAttempts === 3 &&
          firstRetry.turnItem.retry.retryDelayMs === 3_000,
      );

      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 3,
        maxAttempts: 3,
        delayMs: 12_000,
        errorMessage: "529 still overloaded",
      });
      const lastRetry = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          lastRetry.type === "turn_item.updated" &&
          lastRetry.turnItem.type === "error" &&
          lastRetry.turnItem.id === firstRetry.turnItem.id &&
          lastRetry.turnItem.startedAt === firstRetry.turnItem.startedAt &&
          lastRetry.turnItem.retry?.attempt === 3,
      );

      yield* fake.emit({
        type: "auto_retry_end",
        success: false,
        attempt: 3,
        finalError: "529 overloaded",
      });
      const failedRetry = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "failed",
      );
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          failedRetry.type === "turn_item.updated" &&
          failedRetry.turnItem.type === "error" &&
          failedRetry.turnItem.id === firstRetry.turnItem.id &&
          failedRetry.turnItem.title === "Provider busy. Try again in a moment." &&
          failedRetry.turnItem.failure.retryable === false &&
          failedRetry.turnItem.retry?.attempt === 3 &&
          failedRetry.turnItem.retry.maxAttempts === 3,
      );
      yield* fake.emit({ type: "agent_settled" });

      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "failed");
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.failure.message.includes("overloaded") &&
          terminal.retry?.attempt === 3 &&
          terminal.retry.maxAttempts === 3 &&
          terminal.retryStartedAt === firstRetry.turnItem.startedAt,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves exhausted retry failure through non-retrying compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 5,
        maxAttempts: 5,
        delayMs: 48_000,
        errorMessage: "socket timed out",
      });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      yield* fake.emit({
        type: "auto_retry_end",
        success: false,
        attempt: 5,
        finalError: "socket timed out",
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "failed",
      );
      yield* fake.emit({ type: "compaction_start", reason: "threshold" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* fake.emit({
        type: "compaction_end",
        reason: "threshold",
        result: { summary: "smaller", tokensBefore: 200_000, estimatedTokensAfter: 3_400 },
        aborted: false,
        willRetry: false,
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.emit({ type: "agent_settled" });

      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(
        terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.failure.message === "socket timed out" &&
          terminal.retry?.attempt === 5 &&
          terminal.retry.maxAttempts === 5,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Recorded from Pi 1.11.0, whose summary request met an overloaded server.
  it.effect.each([
    {
      name: "failed",
      end: {
        errorMessage:
          'Compaction failed: Summarization failed: 503: {"code":503,"message":"The server is overloaded"}',
      },
      summary: "The provider is temporarily unavailable, so try again in a moment.",
    },
    {
      name: "completed",
      end: { result: { summary: "smaller", tokensBefore: 90_000, estimatedTokensAfter: 2_000 } },
      summary: "smaller",
    },
  ] as const)(
    "shows a compaction's own retries and how they ended ($name)",
    ({ name, end, summary }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "compaction_start", reason: "threshold" });
        const retryRow = (attempt: number, status: string) =>
          takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.status === status &&
              event.turnItem.retry?.attempt === attempt &&
              event.turnItem.retry.maxAttempts === 3,
          );
        for (const [attempt, delayMs] of [
          [1, 2_000],
          [2, 4_000],
        ] as const) {
          yield* fake.emit({
            type: "summarization_retry_scheduled",
            attempt,
            maxAttempts: 3,
            delayMs,
            errorMessage: '503: {"code":503,"message":"The server is overloaded"}',
          });
          yield* retryRow(attempt, "running");
          yield* fake.emit({
            type: "summarization_retry_attempt_start",
            source: "compaction",
            reason: "threshold",
          });
        }
        yield* fake.emit({ type: "summarization_retry_finished" });
        yield* fake.emit({
          type: "compaction_end",
          reason: "threshold",
          aborted: false,
          willRetry: false,
          ...end,
        });
        yield* retryRow(2, name);
        const compaction = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === name,
        );
        assert.isTrue(
          compaction.type === "turn_item.updated" &&
            compaction.turnItem.type === "compaction" &&
            compaction.turnItem.summary === summary,
        );
        // The chat goes on either way.
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.equal(terminal.type === "turn.terminal" && terminal.status, "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Recorded from Step Code 0.2.0.
  it.effect("shows Step Code's tasks as a to-do list, and a failed task call as a row", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        undefined,
        { policy: runtimePolicy },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const call = (toolName: string, args: unknown, details: unknown, isError = false) =>
        Effect.gen(function* () {
          const toolCallId = `call-${toolName}-${JSON.stringify(details)}`;
          yield* fake.emit({ type: "tool_execution_start", toolCallId, toolName, args });
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId,
            toolName,
            result: { content: [{ type: "text", text: "{}" }], details, isError },
            isError,
          });
          const { turnItem } = (yield* takeEvent(
            (event) => event.type === "turn_item.updated",
          )) as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "turn_item.updated" }
          >;
          return turnItem.type === "todo_list"
            ? turnItem.steps.map((step) => `${step.status}: ${step.text}`)
            : `${turnItem.type} ${turnItem.status}`;
        });
      const parser = { id: "1", subject: "Write the parser", status: "pending" };
      assert.deepEqual(yield* call("task_create", { subject: parser.subject }, parser), [
        "pending: Write the parser",
      ]);
      const tests = { id: "2", subject: "Test it", status: "pending" };
      assert.deepEqual(yield* call("task_create", { subject: tests.subject }, tests), [
        "pending: Write the parser",
        "pending: Test it",
      ]);
      const working = { ...parser, status: "in_progress" };
      assert.deepEqual(
        yield* call(
          "task_update",
          { taskId: "1", status: "in_progress" },
          { ...working, plan: [working, tests] },
        ),
        ["running: Write the parser", "pending: Test it"],
      );
      assert.equal(yield* call("task_create", { tasks: [] }, {}, true), "dynamic_tool failed");
      const release = { id: "3", subject: "Ship it", status: "pending" };
      assert.deepEqual(
        yield* call("task_create", { subject: release.subject, newPlan: "Release" }, release),
        ["pending: Ship it"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Recorded from Step Code 0.2.0, which had already streamed a reply.
  it.effect("fails a turn Step Code's own verdict says gave no usable answer", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "word word word" }],
          stopReason: "stop",
        },
      });
      yield* fake.emit({ type: "agent_end", willRetry: false, messageCount: 2 });
      yield* fake.emit({ type: "task_stop", reason: "single_turn_loop" });
      yield* fake.emit({
        type: "agent_settled",
        failure: {
          kind: "guard_stop",
          reason: "single_turn_loop",
          message:
            "The task was stopped because the assistant repeated one turn without making progress.",
        },
      });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "failed");
      if (terminal.type !== "turn.terminal") return;
      assert.deepInclude(terminal.failure, {
        code: "single_turn_loop",
        message:
          "The task was stopped because the assistant repeated one turn without making progress.",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives no limit for a retry Step Code never gives up on", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 2,
        maxAttempts: 0,
        delayMs: 4_670,
        errorMessage: '503: {"code":503,"message":"The server is overloaded"}',
      });
      const row = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.deepEqual(
        row.type === "turn_item.updated" && row.turnItem.type === "error" && row.turnItem.retry,
        { attempt: 2, maxAttempts: null, retryDelayMs: 4_670 },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "flags a cut-off Pi answer only if compaction didn't replace it (recovered: %s)",
    (recovered) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const reply = (text: string, stopReason: string) =>
          Effect.gen(function* () {
            yield* fake.emit({ type: "agent_start" });
            yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
            yield* fake.emit({
              type: "message_update",
              assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text },
            });
            yield* fake.emit({
              type: "message_end",
              message: {
                role: "assistant",
                stopReason,
                content: [{ type: "text", text }],
              },
            });
          });
        yield* reply("It was", "length");
        if (recovered) {
          yield* fake.emit({ type: "compaction_start", reason: "overflow" });
          yield* fake.emit({
            type: "compaction_end",
            reason: "overflow",
            result: { summary: "Shorter" },
            willRetry: true,
          });
          yield* reply("It was fixed.", "stop");
        }
        yield* fake.emit({ type: "agent_settled", aborted: false });
        const messages = new Map<string, string>();
        const notices: string[] = [];
        while (true) {
          const event = yield* takeEvent(() => true);
          if (event.type === "turn.terminal") {
            assert.equal(event.status, "completed");
            break;
          }
          if (event.type === "message.updated") messages.set(event.message.id, event.message.text);
          if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice")
            notices.push(event.turnItem.message);
        }
        assert.deepEqual([...messages.values()].filter(Boolean), [
          recovered ? "It was fixed." : "It was",
        ]);
        assert.deepEqual(notices, recovered ? [] : ["Pi reached the reply length limit."]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["pi", "stepCode", "pi after compaction", "pi without message_end"])(
    "withdraws only the failed reply when %s retries a model request",
    (driver) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          driver === "stepCode" ? { policy: runtimePolicy } : undefined,
        );
        const selection = { instanceId: runtime.instanceId, model: "default" };
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread, "default", [], "Look", selection);
        yield* fake.takeRequest("prompt");
        const start = () => fake.emit({ type: "message_start", message: { role: "assistant" } });
        const block = (type: string, delta: string, contentIndex = 0) =>
          fake.emit({
            type: "message_update",
            assistantMessageEvent: { type, delta, content: delta, contentIndex },
          });
        const end = (stopReason: string) =>
          fake.emit({ type: "message_end", message: { role: "assistant", stopReason } });
        yield* fake.emit({ type: "agent_start" });
        yield* start();
        yield* block("text_end", "Looking.");
        yield* end("toolUse");
        yield* start();
        yield* block("thinking_end", "Try this.");
        yield* block("text_delta", "The ans", 1);
        if (driver !== "pi without message_end") yield* end("error");
        yield* fake.emit({ type: "agent_end", willRetry: true });
        if (driver === "pi after compaction") {
          yield* fake.emit({ type: "compaction_start" });
          yield* fake.emit({
            type: "compaction_end",
            result: { summary: "Shorter" },
            willRetry: true,
          });
        } else yield* fake.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3 });
        yield* fake.emit({ type: "agent_start" });
        yield* start();
        yield* block("text_end", "The answer.");
        yield* end("stop");
        if (driver !== "pi after compaction")
          yield* fake.emit({ type: "auto_retry_end", success: true, attempt: 1 });
        yield* fake.emit({ type: "agent_settled" });
        const messages = new Map<string, string>();
        const items = new Map<string, [string, string]>();
        while (true) {
          const event = yield* takeEvent(() => true);
          if (event.type === "turn.terminal") {
            assert.equal(event.status, "completed");
            break;
          }
          if (event.type === "message.updated") messages.set(event.message.id, event.message.text);
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          if (item.type === "assistant_message" || item.type === "reasoning")
            items.set(item.id, [item.text, item.status]);
        }
        assert.deepEqual([...messages.values()], ["Looking.", "", "The answer."]);
        assert.deepEqual(
          [...items.values()],
          [
            ["Looking.", "completed"],
            ["", "cancelled"],
            ["", "cancelled"],
            ["The answer.", "completed"],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("marks retry progress recovered when Pi succeeds", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "temporary network failure",
        },
      });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 5,
        delayMs: 3_000,
        errorMessage: "temporary network failure",
      });
      const running = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      // Streamed tool input settles the retry; Pi sends auto_retry_end only after the message ends.
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{" },
      });
      const recovered = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        running.type === "turn_item.updated" &&
          running.turnItem.type === "error" &&
          recovered.type === "turn_item.updated" &&
          recovered.turnItem.type === "error" &&
          recovered.turnItem.id === running.turnItem.id &&
          recovered.turnItem.status === "completed" &&
          recovered.turnItem.title === "Provider recovered",
      );
      yield* fake.emit({ type: "auto_retry_end", success: true, attempt: 1 });

      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([undefined, false, true])(
    "preserves the native settlement outcome, aborted=%s",
    (aborted) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "agent_settled",
          ...(aborted === undefined ? {} : { aborted }),
        });
        const completed = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status !== "running",
        );
        const status = aborted === true ? "interrupted" : "completed";
        assert.isTrue(
          completed.type === "provider_turn.updated" && completed.providerTurn.status === status,
        );
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(
          terminal.type === "turn.terminal" &&
            terminal.status === status &&
            terminal.failure === null,
        );
        assert.equal(runtime.providerSession.status, "ready");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not show an empty text block that outlives the stream flush", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const text = (event: Record<string, unknown>) =>
        fake.emit({ type: "message_update", assistantMessageEvent: event });
      // Gemini sends an empty text part on tool-use steps; it stays open past one flush.
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* text({ type: "text_start", contentIndex: 0 });
      yield* text({ type: "text_delta", contentIndex: 0, delta: "" });
      yield* fake.emit({ type: "tool_execution_start", toolCallId: "read-call", toolName: "read" });
      yield* takeEvent((event) => event.type === "turn_item.updated");
      yield* TestClock.adjust(Duration.millis(120));
      yield* text({ type: "text_end", contentIndex: 0, content: "" });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* text({ type: "text_end", contentIndex: 0, content: "Answer" });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      const texts: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) => event.type === "message.updated" || event.type === "turn.terminal",
        );
        if (event.type !== "message.updated") break;
        texts.push(event.message.text);
      }
      assert.deepEqual(texts, ["Answer"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops retry progress when Pi aborts the native run", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 2,
        maxAttempts: 5,
        delayMs: 6_000,
        errorMessage: "temporary network failure",
      });
      const retrying = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      yield* fake.emit({ type: "agent_settled", aborted: true });
      const stopped = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        retrying.type === "turn_item.updated" &&
          stopped.type === "turn_item.updated" &&
          stopped.turnItem.id === retrying.turnItem.id &&
          stopped.turnItem.status === "interrupted",
      );
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops active retry progress when the turn is interrupted", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const runningTurn = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        runningTurn.type === "provider_turn.updated" ? runningTurn.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);

      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 2,
        maxAttempts: 5,
        delayMs: 6_000,
        errorMessage: "temporary network failure",
      });
      const retrying = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
      yield* fake.takeRequest("abort");
      yield* fake.emit({ type: "agent_settled" });

      const stopped = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        retrying.type === "turn_item.updated" &&
          retrying.turnItem.type === "error" &&
          stopped.type === "turn_item.updated" &&
          stopped.turnItem.type === "error" &&
          stopped.turnItem.id === retrying.turnItem.id &&
          stopped.turnItem.status === "interrupted" &&
          stopped.turnItem.title === "Provider retry stopped",
      );
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps extension-started compaction and recovery in the settled turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });

      // Extension ctx.compact() waits for this first settlement, then starts
      // compaction in a detached continuation.
      fake.queueState({ isStreaming: false, isCompacting: true, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      fake.queueState({ isStreaming: true, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.takeRequest("get_state");

      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps working after a settle probe fails before detached compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });

      fake.failNextState();
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("restarts Pi when Stop interrupts detached compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      assert.equal(running.type, "provider_turn.updated");
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      yield* fake.emit({ type: "agent_start" });

      fake.queueState({ isStreaming: false, isCompacting: true, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "abort"));
      yield* fake.closeStdout;
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { outcome: "Pi reads it", status: "completed", text: "Steer behind a command" },
    { outcome: "Pi reads a queued slash command", status: "completed", text: "/handoff" },
    { outcome: "Stop clears it unread", status: "cancelled", text: "Steer behind a command" },
    // Left unread, so the chat queues it again.
    { outcome: "Pi dies", status: "pending", text: "Steer behind a command" },
    { outcome: "Step Code reads it", status: "completed", text: "Steer", step: true },
    { outcome: "Step Code dies", status: "pending", text: "Steer", step: true },
  ] as const)("reports a queued steer unread until $outcome", ({ status, text, ...program }) =>
    Effect.gen(function* () {
      // Step Code's reply does not say that the message waits, only its `queue_update` does.
      const fake = yield* makeFakePiWithResponses((request, response) =>
        Effect.succeed(
          "step" in program && request["streamingBehavior"] === "steer"
            ? { ...response, data: undefined }
            : response,
        ),
      );
      fake.setStreaming(false);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      fake.setStreaming(true);
      yield* fake.emit({ type: "agent_start" });

      if (text.startsWith("/")) fake.deferNextPrompt();
      const messageId = MessageId.make("message:thread-pi-test:queued-steer");
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId,
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      if (text.startsWith("/")) {
        const request = yield* fake.takeRequest("prompt");
        assert.isUndefined(request["id"]);
        yield* fake.emit({
          type: "response",
          command: "prompt",
          success: true,
          data: { disposition: "queued" },
        });
      }
      if ("step" in program) {
        yield* fake.emit({ type: "queue_update", steering: [text], followUp: [] });
      }
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "before-steer",
        toolName: "read",
      });
      const queued = yield* takeEvent(
        (event) =>
          event.type === "steer.updated" ||
          (event.type === "turn_item.updated" && event.turnItem.status === "running"),
      );
      assert.deepInclude(queued, { messageId, status: "pending" });

      if (status === "pending") {
        yield* fake.closeStdout;
        const next = yield* takeEvent(
          (event) => event.type === "steer.updated" || event.type === "turn.terminal",
        );
        assert.equal(next.type, "turn.terminal");
        return;
      }
      if (status === "completed") {
        yield* fake.emit({ type: "message_start", message: { role: "user" } });
      } else {
        yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
        yield* fake.takeRequest("abort");
        fake.setStreaming(false);
        yield* fake.emit({ type: "agent_settled", aborted: true });
      }
      const settled = yield* takeEvent((event) => event.type === "steer.updated");
      assert.deepInclude(settled, { messageId, status });
      assert.equal(
        settled.type === "steer.updated" ? settled.atPromptStart : undefined,
        status === "completed" ? true : undefined,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "does not mark a Pi steer unread when it started before the queue acknowledgement",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        fake.setStreaming(false);
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const running = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        const providerTurnId =
          running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
        assert.isDefined(providerTurnId);
        fake.setStreaming(true);
        yield* fake.emit({ type: "agent_start" });

        const messageId = MessageId.make("message:thread-pi-test:queued-steer");
        fake.deferNextPrompt();
        const delivering = yield* runtime
          .steerTurn({
            threadId: THREAD_ID,
            runId: RunId.make("run:thread-pi-test:1"),
            providerThread,
            providerTurnId: providerTurnId!,
            message: {
              messageId,
              text: "Continue.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          })
          .pipe(Effect.forkScoped);
        const request = yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "message_start", message: { role: "user" } });
        // A following tool event is a receipt for message_start processing.
        yield* fake.emit({ type: "tool_execution_start", toolCallId: "race", toolName: "read" });
        yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.status === "running",
        );
        yield* fake.emit({
          type: "response",
          id: request["id"],
          command: "prompt",
          success: true,
          data: { disposition: "queued" },
        });
        yield* Fiber.join(delivering);
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "race",
          toolName: "read",
          isError: false,
          result: { content: [] },
        });
        const reported = yield* takeEvent(
          (event) =>
            event.type === "steer.updated" ||
            (event.type === "turn_item.updated" && event.turnItem.status === "completed"),
        );
        assert.equal(reported.type, "turn_item.updated");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Pi 1.11 answers a prompt its extension's `input` hook took with "handled" and starts no run.
  it.effect("settles a plain prompt that an extension answered itself", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "?quick what is this");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const startSteerableTurn = Effect.fnUntraced(function* (fake: FakePi) {
    fake.setStreaming(false);
    const { runtime, takeEvent } = yield* openRuntime(fake);
    const providerThread = yield* runtime.ensureThread({
      threadId: THREAD_ID,
      modelSelection: modelSelection("default"),
      runtimePolicy,
    });
    yield* startTurn(runtime, providerThread);
    yield* fake.takeRequest("prompt");
    const running = yield* takeEvent(
      (event) => event.type === "provider_turn.updated" && event.providerTurn.status === "running",
    );
    if (running.type !== "provider_turn.updated") return yield* Effect.die("Missing turn");
    fake.setStreaming(true);
    yield* fake.emit({ type: "agent_start" });
    const messageId = MessageId.make("message:thread-pi-test:queued-steer");
    const steer = (text: string) =>
      runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: running.providerTurn.id,
        message: {
          messageId,
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
    return { runtime, takeEvent, providerThread, messageId, steer };
  });

  it.effect("completes a turn whose queued message Pi answered after a model error", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent, steer } = yield* startSteerableTurn(fake);
      yield* steer("Try once more");
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Overloaded",
        },
      });
      // Pi goes on with a queued message even after an error it does not retry.
      yield* fake.emit({ type: "agent_end" });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "user" } });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done" }],
          stopReason: "stop",
        },
      });
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled", aborted: false });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.deepInclude(terminal, { status: "completed", failure: null });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a steer unread while Pi reads the prompt before it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent, messageId, steer } = yield* startSteerableTurn(fake);
      // Pi can compact or wait for extensions before it reads the turn's own prompt.
      yield* steer("Also check the tests");
      const userMessage = (text: string) =>
        fake.emit({
          type: "message_start",
          message: { role: "user", content: [{ type: "text", text }] },
        });
      const next = () =>
        takeEvent(
          (event) =>
            event.type === "steer.updated" ||
            (event.type === "turn_item.updated" && event.turnItem.status === "running"),
        );
      assert.deepInclude(yield* next(), { type: "steer.updated", messageId, status: "pending" });
      yield* userMessage("Hello pi");
      yield* fake.emit({ type: "tool_execution_start", toolCallId: "first", toolName: "read" });
      assert.equal((yield* next()).type, "turn_item.updated");
      yield* userMessage("Also check the tests");
      assert.deepInclude(yield* next(), { type: "steer.updated", messageId, status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { outcome: "handled by an extension", disposition: "handled" },
    { outcome: "refused", disposition: undefined },
  ])("settles after a late steer that is $outcome", ({ disposition }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent, steer } = yield* startSteerableTurn(fake);
      fake.setStreaming(false);
      fake.deferNextState();
      yield* fake.emit({ type: "agent_settled", aborted: false });
      yield* fake.takeRequest("get_state");
      fake.deferNextPrompt();
      const steering = yield* steer("Continue").pipe(Effect.result, Effect.forkScoped);
      const request = yield* fake.takeRequest("prompt");
      // This answer was overtaken by the steer, so it cannot end the turn.
      yield* fake.resolveDeferredState({
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
      });
      yield* fake.emit({
        type: "response",
        id: request["id"],
        command: "prompt",
        ...(disposition === undefined
          ? { success: false, error: "No API key found." }
          : { success: true, data: { disposition } }),
      });
      yield* Fiber.join(steering);
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.deepInclude(terminal, { status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles when a second extension command overtakes the first idle check", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/first");
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
      if (running.type !== "provider_turn.updated") assert.fail("missing running turn");
      const handled = {
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      };
      fake.deferNextState();
      yield* fake.emit(handled);
      yield* fake.takeRequest("get_state");
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: running.providerTurn.id,
        message: {
          messageId: MessageId.make("message:second"),
          text: "/second",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* fake.takeRequest("prompt");
      yield* fake.resolveDeferredState({ isStreaming: false });
      yield* fake.emit(handled);
      // Neither command starts an agent run, so there is no agent_settled to follow.
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.deepInclude(terminal, { status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves a slash command Pi refused mid-turn unread for the chat", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent, messageId, steer } = yield* startSteerableTurn(fake);
      fake.deferNextPrompt();
      yield* steer("/skill:review the diff");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "response",
        command: "prompt",
        success: false,
        error: "Cannot submit a prompt while compaction is in progress.",
      });
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled", aborted: false });
      const takeUpdate = () =>
        takeEvent((event) => event.type === "steer.updated" || event.type === "turn.terminal");
      assert.deepInclude(yield* takeUpdate(), {
        type: "steer.updated",
        messageId,
        status: "pending",
      });
      assert.deepInclude(yield* takeUpdate(), { type: "turn.terminal", status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not have a message sent again that Pi is slow to confirm", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent, messageId, steer } = yield* startSteerableTurn(fake);
      fake.deferNextPrompt();
      const steering = yield* steer("Also check the tests").pipe(Effect.exit, Effect.forkScoped);
      yield* fake.takeRequest("prompt");
      yield* TestClock.adjust("15 seconds");
      // A failure here makes the chat send the message to Pi once more.
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(steering)));
      const takeSteer = () => takeEvent((event) => event.type === "steer.updated");
      assert.deepInclude(yield* takeSteer(), { messageId, status: "pending" });
      yield* fake.emit({ type: "message_start", message: { role: "user" } });
      assert.deepInclude(yield* takeSteer(), { messageId, status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("ends an extension-aborted turn and leaves its queued message to the chat", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent, messageId, steer } = yield* startSteerableTurn(fake);
      yield* steer("And then this");
      assert.deepInclude(yield* takeEvent((event) => event.type === "steer.updated"), {
        messageId,
        status: "pending",
      });
      // `ctx.abort()` stops the run and leaves Pi's queue as it is.
      fake.setStreaming(false);
      for (let probe = 0; probe < 3; probe++) fake.queueState({ pendingMessageCount: 1 });
      yield* fake.emit({ type: "agent_settled", aborted: true });
      const next = yield* takeEvent(
        (event) => event.type === "steer.updated" || event.type === "turn.terminal",
      );
      assert.deepInclude(next, { type: "turn.terminal", status: "interrupted" });
      // Or Pi would read it again beside the chat's own copy.
      assert.isTrue(fake.allRequests().some((request) => request["type"] === "clear_queue"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ignores an idle snapshot made stale by a steer", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      assert.equal(running.type, "provider_turn.updated");
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      yield* fake.emit({ type: "agent_start" });

      fake.deferNextState();
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId: "message:thread-pi-test:late-steer" as never,
          text: "Continue after settlement",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* fake.takeRequest("prompt");
      yield* fake.resolveDeferredState({
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
      });

      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Recovered" },
      });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Recovered" }],
          stopReason: "stop",
        },
      });
      const assistantItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.streaming === false,
      );
      assert.isTrue(
        assistantItem.type === "turn_item.updated" &&
          assistantItem.turnItem.type === "assistant_message" &&
          assistantItem.turnItem.text === "Recovered",
      );

      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("Pi includes bot instructions for a bot home chat", () =>
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("thread:bot:pi-audit");
      const botBlock = "## Bot identity\nYou are Pip, a helpful bot.";
      registerBotThreadCheck((id) => id === botThreadId);
      registerBotInstructions((id) => (id === botThreadId ? botBlock : null));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          registerBotThreadCheck(() => false);
          registerBotInstructions(() => null);
        }),
      );
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-env"),
        threadId: botThreadId,
        providerSessionId: "pi-bot-mcp",
        providerInstanceId: PI_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer pi-bot-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakePi;
      yield* openRuntime(fake, "default", botThreadId);
      const instructions = fake.lastSpawn().env?.T3_PI_INSTRUCTIONS ?? "";
      assert.include(
        instructions,
        botBlock,
        "Pi must include botInstructionsFor(threadId) for a bot home chat instead of passing withBot=false and dropping it",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("Pi includes runtime_info instructions", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-env"),
        threadId: THREAD_ID,
        providerSessionId: "pi-runtime-info-mcp",
        providerInstanceId: PI_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer pi-runtime-info-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakePi;
      yield* openRuntime(fake, "default", THREAD_ID);
      const instructions = fake.lastSpawn().env?.T3_PI_INSTRUCTIONS ?? "";
      assert.include(
        instructions,
        "<runtime_info>",
        "Pi must deliver buildRuntimeInstructions (<runtime_info>) like other harnesses",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("PiRpc framing", () => {
  it.effect("reassembles records across chunk boundaries and strips CR", () =>
    Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(FAKE_PID),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.fromQueue(stdout),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const push = (text: string) =>
        Queue.offer(stdout, new TextEncoder().encode(text)).pipe(Effect.asVoid);
      yield* push('{"type":"agent_');
      yield* push('start"}\r\n{"type":"agent_settled"}\nnot json\n{"type":"queue_update"}\n');

      yield* push('{"type":"must_not_emit","text":"');
      const chunk = new TextEncoder().encode("x".repeat(8 * 1024 * 1024));
      for (let index = 0; index < 32; index++) yield* Queue.offer(stdout, chunk);
      yield* push('"}\n{"type":"after_oversized"}\n');

      const first = yield* Queue.take(connection.events);
      assert.equal(first["type"], "agent_start");
      const second = yield* Queue.take(connection.events);
      assert.equal(second["type"], "agent_settled");
      const third = yield* Queue.take(connection.events);
      assert.equal(third["type"], "queue_update");
      assert.equal((yield* Queue.take(connection.events))["type"], "after_oversized");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// This fails before a provider transcript exists, so a replay fixture is not
// an honest fit. The boundary is the stdio transport and raw process exit.
describe("PiRpc early process exit", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reaps a TERM-ignoring child after the Pi group leader exits",
    () =>
      Effect.gen(function* () {
        const connection = yield* makePiRpcConnection({
          command: "/bin/sh",
          args: [
            "-c",
            `trap 'exit 0' TERM; /bin/sh -c 'trap "" TERM; echo "{\\"type\\":\\"ready\\",\\"pid\\":$$}"; exec sleep 30' & wait`,
          ],
          cwd: undefined,
          env: {},
        });
        const ready = yield* Queue.take(connection.events);
        assert.equal(ready.type, "ready");
        const pid = Number(ready.pid);
        assert.isTrue(Number.isSafeInteger(pid) && pid > 1);
        yield* Effect.addFinalizer((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) process.kill(pid, "SIGKILL");
          }),
        );
        yield* connection.terminate;
        assert.equal(yield* connection.exited, 0);
        // A killed process keeps its number until the system has collected it.
        const running = yield* Effect.sync(() => {
          try {
            return process.kill(pid, 0);
          } catch {
            return false;
          }
        }).pipe(
          Effect.repeat({
            while: (alive: boolean) => alive,
            schedule: Schedule.spaced("20 millis"),
            times: 250,
          }),
        );
        assert.isFalse(running);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  const makeHandle = (options: {
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
    readonly stderr: Stream.Stream<Uint8Array>;
    readonly stdout?: Stream.Stream<Uint8Array>;
  }) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(FAKE_PID),
      exitCode: options.exitCode,
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: options.stdout ?? Stream.empty,
      stderr: options.stderr,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });

  it.effect.each([0, 19])(
    "fails transport after exit %s even if a descendant holds stdout open",
    (code) =>
      Effect.gen(function* () {
        const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const stdout = yield* Queue.unbounded<Uint8Array>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeHandle({
              exitCode: Deferred.await(exited),
              stdout: Stream.fromQueue(stdout),
              stderr: Stream.empty,
            }),
          ),
        );
        const connection = yield* makePiRpcConnection({
          command: "pi",
          args: ["--mode", "rpc"],
          cwd: undefined,
          env: {},
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        const pending = yield* connection
          .request({ type: "get_state" })
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code));
        assert.equal(yield* connection.exited, code);
        // Final protocol output still reaches the consumer during the drain grace.
        yield* Queue.offer(stdout, new TextEncoder().encode('{"type":"agent_end"}\n'));
        assert.equal((yield* Queue.take(connection.events))["type"], "agent_end");
        yield* TestClock.adjust("2 seconds");
        assert.isDefined(pending.pollUnsafe(), "pending requests must fail on raw exit");
        const result = yield* Fiber.join(pending);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "PiRpcError");
        }
        const error = yield* Queue.take(connection.events).pipe(Effect.flip);
        assert.equal(error.detail, `pi process exited with code ${code}`);
        assert.equal(
          (yield* connection.send({ type: "abort" }).pipe(Effect.flip))._tag,
          "PiRpcError",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "at its start", stdout: "", rejected: true },
    { name: "later, quoting a command", stdout: '{"type":"agent_start"}\n', rejected: undefined },
  ])("knows an option Pi rejected $name", ({ stdout, rejected }) =>
    Effect.gen(function* () {
      const bytes = (text: string) =>
        text === "" ? Stream.empty : Stream.make(new TextEncoder().encode(text));
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            stdout: bytes(stdout),
            stderr: bytes("Error: Unknown option: --mode\n"),
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const error = yield* connection
        .request({ type: "get_state" })
        .pipe(Effect.asVoid, Effect.flip);
      assert.equal(error._tag === "PiRpcError" ? error.rejectedLaunch : null, rejected);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a nonzero exit code instead of an unexplained stdout close", () =>
    Effect.gen(function* () {
      const secret = "API_KEY=super-secret\n";
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            stderr: Stream.fromIterable([new TextEncoder().encode(secret)]),
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.equal(error._tag, "PiRpcError");
      assert.equal(error.operation, "read");
      assert.equal(error.detail, "pi process exited with code 1");
      assert.isFalse((error.detail ?? "").includes("API_KEY"));
      assert.isFalse((error.detail ?? "").includes("super-secret"));
      assert.isFalse(error.message.includes("API_KEY"));
      assert.isFalse(error.message.includes("super-secret"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the unexplained stdout-close message when the process has not exited", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.never,
            stderr: Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const fiber = yield* Effect.forkChild(Queue.take(connection.events).pipe(Effect.flip));
      yield* TestClock.adjust(Duration.millis(300));
      const error = yield* Fiber.join(fiber);
      assert.equal(error._tag, "PiRpcError");
      assert.equal(error.operation, "read");
      assert.equal(error.detail, "pi process closed stdout");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the exit-code diagnosis when stdin breaks while exit is still pending", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(FAKE_PID),
            exitCode: Effect.sleep(Duration.millis(50)).pipe(
              Effect.andThen(Effect.succeed(ChildProcessSpawner.ExitCode(1))),
            ),
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "stdin",
                description: "broken pipe",
              }),
            ),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const fiber = yield* Effect.forkChild(Queue.take(connection.events).pipe(Effect.flip));
      yield* TestClock.adjust(Duration.millis(300));
      const error = yield* Fiber.join(fiber);
      assert.equal(error._tag, "PiRpcError");
      assert.equal(error.operation, "read");
      assert.equal(error.detail, "pi process exited with code 1");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "exit code", signal: false, detail: "pi process exited with code 1" },
    { name: "signal", signal: true, detail: "pi process was killed by SIGKILL" },
  ])("reports the $name when stdin breaks before stdout closes", ({ signal, detail }) =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<
        ChildProcessSpawner.ExitCode,
        PlatformError.PlatformError
      >();
      const stdinBroke = yield* Deferred.make<void>();
      const broken = (method: string, cause: Error) =>
        PlatformError.systemError({ _tag: "Unknown", module: "ChildProcess", method, cause });
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            ...makeHandle({
              exitCode: Deferred.await(exited),
              stdout: Stream.never,
              stderr: Stream.empty,
            }),
            stdin: Sink.forEach(() =>
              Deferred.succeed(stdinBroke, undefined).pipe(
                Effect.andThen(Effect.fail(broken("stdin", new Error("write EPIPE")))),
              ),
            ),
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const pending = yield* connection
        .request({ type: "get_state" })
        .pipe(
          Effect.match({ onFailure: (error) => error.message, onSuccess: () => "answered" }),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(stdinBroke);
      yield* Effect.yieldNow;
      yield* signal
        ? Deferred.fail(
            exited,
            broken(
              "exitCode",
              new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
            ),
          )
        : Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1));
      assert.equal(yield* Fiber.join(pending), `Pi RPC read failed: ${detail}.`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Step Code RPC", () => {
  it.effect("sends images, switches Step model and effort, steers and persists context usage", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const host = yield* ProviderHost.ProviderHost;
      const fs = yield* FileSystem.FileSystem;
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        undefined,
        { policy: runtimePolicy },
      );
      const selection = {
        instanceId: runtime.instanceId,
        model: "step-3.7-flash",
        options: [{ id: "thinking", value: "low" }],
      };
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: selection,
        runtimePolicy,
      });
      const image = {
        type: "image",
        id: "step-image",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 2,
      } satisfies ChatAttachment;
      // No model takes an SVG as a picture; the agent opens the saved file instead.
      const logo = {
        type: "file",
        id: "step-logo-svg",
        name: "logo.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 6,
      } satisfies ChatAttachment;
      yield* fs.writeFile(host.resolveAttachmentPath(image)!, new Uint8Array([1, 2]));
      yield* fs.writeFileString(host.resolveAttachmentPath(logo)!, "<svg/>");
      yield* startTurn(
        runtime,
        providerThread,
        selection.model,
        [image, logo],
        "Image check",
        selection,
      );
      const firstPrompt = yield* fake.takeRequest("prompt");
      const prompt =
        firstPrompt["message"] === "/plan off" ? yield* fake.takeRequest("prompt") : firstPrompt;
      assert.equal(
        prompt["message"],
        [
          "Image check",
          `[Attached image "image.png" is saved at: ${host.resolveAttachmentPath(image)}]`,
          `[Attached file "logo.svg" is saved at: ${host.resolveAttachmentPath(logo)}]`,
        ].join("\n\n"),
      );
      assert.deepEqual(prompt["images"], [{ type: "image", data: "AQI=", mimeType: "image/png" }]);
      assert.include(
        fake.allRequests().find((record) => record["type"] === "set_model"),
        { provider: "step", modelId: "step-3.7-flash" },
      );
      assert.include(
        fake.allRequests().find((record) => record["type"] === "set_thinking_level"),
        { level: "low" },
      );
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      if (running.type !== "provider_turn.updated") return assert.fail("Missing running turn");
      fake.setStreaming(true);
      yield* fake.emit({ type: "agent_start" });
      const runId = RunId.make("run:thread-pi-test:1");
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId,
        providerThread,
        providerTurnId: running.providerTurn.id,
        message: {
          messageId: "message:step-steer" as never,
          text: "Reply with done",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.include(
        fake.allRequests().find((record) => record["message"] === "Reply with done"),
        {
          type: "prompt",
          streamingBehavior: "steer",
        },
      );
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Checking." },
      });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Done" },
      });
      const reasoning = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
      );
      const text = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      assert.equal(reasoning.driver, "stepCode");
      assert.equal(text.driver, "stepCode");
      fake.queueStats({ contextUsage: { contextWindow: 262_144, tokens: 27 } });
      fake.setStreaming(false);
      yield* fake.emit({ type: "agent_settled" });
      const settled = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      if (settled.type !== "provider_turn.updated") return assert.fail("Missing settled turn");
      assert.include(settled.providerTurn.tokenUsage, { usedTokens: 27, maxTokens: 262_144 });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([true, false])(
    "keeps Step Code's own folder and writes in Full access (existing login %s)",
    (signedIn) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "step-profile-" });
        const root = signedIn ? home + "/custom" : home + "/.stepcode";
        const agent = root + "/agent";
        yield* fs.makeDirectory(agent, { recursive: true });
        if (signedIn) yield* fs.writeFileString(root + "/.credentials.json", "original");
        const config = [
          "# StepCode configuration",
          "fullAccessAcknowledged = false",
          'defaultProvider = "step"',
          "[approval]",
          'preset = "ask"',
          "fullAccessAcknowledged = false",
        ].join("\n");
        yield* fs.writeFileString(root + "/config.toml", config);
        yield* fs.writeFileString(agent + "/models.json", '{"providers":{}}');
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fake = yield* makeFakePi;
            const adapter = yield* makeAdapter(fake, "", undefined, undefined, STEP_CODE_FLAVOR, {
              HOME: home,
              ...(signedIn ? { STEP_CODING_AGENT_DIR: agent } : {}),
            });
            yield* adapter.openSession({
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              modelSelection: { instanceId: adapter.instanceId, model: "default" },
              runtimePolicy,
            });
            const { env } = fake.lastSpawn();
            const dir = env.STEP_CODING_AGENT_DIR ?? env.HOME + "/.stepcode/agent";
            const used = dir.slice(0, dir.lastIndexOf("/"));
            assert.equal(yield* fs.readFileString(dir + "/models.json"), '{"providers":{}}');
            yield* fs.writeFileString(used + "/.credentials.json", "renewed");
            yield* fs.writeFileString(used + "/new-setting", "saved");
            assert.equal(used, root);
            assert.isUndefined(env.STEPCODE_AUTH_PATH);
          }),
        );
        assert.equal(yield* fs.readFileString(root + "/.credentials.json"), "renewed");
        assert.equal(yield* fs.readFileString(root + "/new-setting"), "saved");
        assert.equal(yield* fs.readFileString(root + "/config.toml"), config);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("acknowledges Step Code full access for this session only", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, undefined, undefined, {
        policy: runtimePolicy,
      });
      const sessionOnly = "Yes, continue anyway — apply full access for this session";
      yield* fake.emit({
        type: "extension_ui_request",
        id: "step-full-access",
        method: "select",
        title: "Enable full access?\n\nConfirm this startup choice.",
        options: [sessionOnly, "Remember this choice", "Cancel"],
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["id"], "step-full-access");
      assert.equal(response["value"], sessionOnly);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const openStepTurn = Effect.fnUntraced(function* () {
    const fake = yield* makeFakePi;
    const { runtime, takeEvent } = yield* openRuntime(
      fake,
      "default",
      THREAD_ID,
      SESSION_ID,
      undefined,
      undefined,
      { policy: runtimePolicy },
    );
    const selection = { instanceId: runtime.instanceId, model: "default" };
    const providerThread = yield* runtime.ensureThread({
      threadId: THREAD_ID,
      modelSelection: selection,
      runtimePolicy,
    });
    yield* startTurn(runtime, providerThread, "default", [], "Go", selection);
    yield* fake.takeRequest("prompt");
    yield* fake.emit({ type: "agent_start" });
    return { fake, runtime, takeEvent };
  });

  // Recorded from Step Code 0.3.0.
  it.effect("a Step Code subagent in the background works until its lane reports the end", () =>
    Effect.gen(function* () {
      const { fake, runtime, takeEvent } = yield* openStepTurn();
      const takeSubagent = Effect.fnUntraced(function* (index: number) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === `call_lane:subagent:${index}`,
        );
        if (event.type !== "subagent.updated") return assert.fail("Missing subagent");
        const { title, status, result } = event.subagent;
        return { title, status, result };
      });
      const queued = { status: "queued", exitCode: -1, messages: [], agent: "general" };
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_lane",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Started background lane lane_1 (chain, 3 tasks)." }],
          details: {
            mode: "chain",
            agentId: "lane_1",
            status: "running",
            results: [
              { ...queued, step: 1, task: "Look", description: "Look around" },
              { ...queued, step: 2, task: "Write {previous}", description: "Write it" },
              { ...queued, step: 3, task: "Check {previous}", description: "Check it" },
            ],
          },
        },
      });
      for (const [index, title] of ["Look around", "Write it", "Check it"].entries())
        assert.deepEqual(yield* takeSubagent(index), { title, status: "running", result: null });
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

      yield* fake.emit({
        type: "entry_appended",
        entry: {
          type: "custom",
          customType: "step-subagent-response",
          data: {
            laneId: "lane_1",
            taskIndex: 0,
            agent: "general",
            task: "Look",
            output: "Two files",
          },
        },
      });
      assert.deepEqual(yield* takeSubagent(0), {
        title: "Look around",
        status: "completed",
        result: "Two files",
      });

      const detail =
        "Current outcome: failed\n\nFailure reasons:\n- task 2 (general): disk full\n\nMode: chain; elapsed 1s";
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "custom",
          customType: "agent-notification",
          display: true,
          content: `<agent-notification lane="lane_1" tasks="3">Lane lane_1 finished: 1 completed, 1 failed, 1 skipped.\n${detail}</agent-notification>`,
          details: {
            agentId: "lane_1",
            event: "background_failed",
            status: "failed",
            detail,
            results: [
              { agent: "general", status: "completed" },
              { agent: "general", status: "failed" },
              { agent: "general", status: "skipped" },
            ],
          },
        },
      });
      assert.deepEqual(yield* takeSubagent(0), {
        title: "Look around",
        status: "completed",
        result: "Two files",
      });
      assert.deepEqual(yield* takeSubagent(1), {
        title: "Write it",
        status: "failed",
        result: "disk full",
      });
      assert.deepEqual(yield* takeSubagent(2), {
        title: "Check it",
        status: "cancelled",
        result: null,
      });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["sparse answers", "no answers"])(
    "ends every reported Step Code chain task with %s",
    (scenario) =>
      Effect.gen(function* () {
        const { fake, runtime, takeEvent } = yield* openStepTurn();
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "chain",
          toolName: "subagent",
          isError: false,
          result: {
            details: {
              mode: "chain",
              agentId: "lane",
              status: "running",
              results: [{ agent: "first", status: "queued" }],
            },
          },
        });
        yield* takeEvent(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
        );
        for (const taskIndex of [-1, 1.5, ...(scenario === "sparse answers" ? [2] : [])]) {
          yield* fake.emit({
            type: "entry_appended",
            entry: {
              type: "custom",
              customType: "step-subagent-response",
              data: { laneId: "lane", taskIndex, agent: "third", output: "Done" },
            },
          });
        }
        yield* fake.emit({
          type: "message_end",
          message: {
            role: "custom",
            display: true,
            customType: "agent-notification",
            details: {
              agentId: "lane",
              status: "failed",
              detail: "Failure reasons:\n- task 2 (second): disk full",
              results: [
                { agent: "first", status: "completed" },
                { agent: "second", description: "Write it", status: "failed" },
                { agent: "third", status: "completed" },
              ],
            },
          },
        });
        yield* fake.emit({
          type: "message_end",
          message: { role: "custom", display: true, content: "After the lane" },
        });
        const rows = [];
        while (true) {
          const next = yield* takeEvent(
            (event) =>
              event.type === "subagent.updated" ||
              event.type === "turn.terminal" ||
              (event.type === "turn_item.updated" && event.turnItem.type === "system_notice"),
          );
          if (next.type !== "subagent.updated") {
            assert.equal(next.type, "turn_item.updated");
            break;
          }
          rows.push([next.subagent.title, next.subagent.status, next.subagent.result]);
        }
        assert.deepEqual(rows, [
          ["first", "completed", null],
          ["Write it", "failed", "disk full"],
          ["third", "completed", scenario === "sparse answers" ? "Done" : null],
        ]);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("the thread carries Step Code's goal until it is cleared", () =>
    Effect.gen(function* () {
      const { fake, takeEvent } = yield* openStepTurn();
      const report = Effect.fnUntraced(function* (data: Record<string, unknown>) {
        yield* fake.emit({
          type: "entry_appended",
          entry: { type: "custom", customType: "step-goal", data: { sessionId: "s", ...data } },
        });
        const event = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.goal !== undefined,
        );
        return event.type === "provider_thread.updated" ? event.providerThread.goal : undefined;
      });
      const goal = { objective: "Make it fast", status: "active", tokensUsed: 0 } as const;
      assert.deepEqual(yield* report({ ...goal, iteration: 0 }), goal);
      const blocked = {
        ...goal,
        status: "blocked",
        tokensUsed: 820,
        tokenBudget: 5_000,
        timeUsedSeconds: 61,
      } as const;
      assert.deepEqual(yield* report({ ...blocked, iteration: 1 }), blocked);
      assert.isNull(yield* report({ cleared: true }));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("Step Code patches show as file changes and its notices as plain words", () =>
    Effect.gen(function* () {
      const { fake, takeEvent } = yield* openStepTurn();
      const patches = [
        "--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-one\n+two\n",
        "--- /dev/null\n+++ c.txt\n",
      ];
      yield* fake.emit({
        type: "tool_execution_start",
        toolName: "apply_patch",
        toolCallId: "patch",
        args: {
          input:
            "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-one\n+two\n*** Add File: c.txt\n+*** Delete File: d.txt\n*** End Patch",
        },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolName: "apply_patch",
        toolCallId: "patch",
        result: {
          content: [{ type: "text", text: "Applied the patch to 2 file(s)" }],
          details: { changed: true, operations: patches.map((patch) => ({ change: { patch } })) },
        },
      });
      const patched = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.status === "completed",
      );
      if (patched.type !== "turn_item.updated" || patched.turnItem.type !== "file_change")
        return assert.fail("Missing file change");
      assert.equal(patched.turnItem.fileName, "b.txt");
      assert.equal(patched.turnItem.diffStr, patches.join(""));
      assert.deepEqual(patched.turnItem.changes, [
        { operation: "update", path: "b.txt", oldPath: "a.txt" },
        { operation: "add", path: "c.txt" },
      ]);

      const orders =
        "This notice is that command's result: do not poll its log.\n</background-command-notice>";
      for (const [content, message] of [
        [
          `<background-command-notice pid="12">\nBackground command finished: echo &quot;&lt;b&gt;&quot;\nExit status: 0 (completed)\nDirectory: /work\nLog: /tmp/12.log\nLast output:\n&lt;b&gt;\n${orders}`,
          'Background command finished: echo "<b>"\n\n<b>',
        ],
        [
          `<background-command-notice pid="13">\nBackground command finished: make\nExit status: 2 (failed)\nDirectory: /work\nLog: /tmp/13.log\nLast output: (nothing captured yet — read the log if you need it)\n${orders}`,
          "Background command failed with exit code 2: make",
        ],
        [
          '<agent-notification lane="lane_9" tasks="1">Lane lane_9 requests input.\nWhich &amp; why?\n\nMode: single; elapsed 1s; turns 1</agent-notification>',
          "Lane lane_9 requests input.\nWhich & why?",
        ],
        ["[cron] check it", "[cron] check it"],
      ]) {
        yield* fake.emit({
          type: "message_end",
          message: { role: "custom", display: true, content },
        });
        const notice = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        );
        if (notice.type !== "turn_item.updated" || notice.turnItem.type !== "system_notice")
          return assert.fail("Missing notice");
        assert.equal(notice.turnItem.message, message);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "surfaces native approval, writes, shell calls and proposed plans with Step Code identity",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const policy = {
          ...runtimePolicy,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        } as const;
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          { policy },
        );
        const selection = { instanceId: runtime.instanceId, model: "default" };
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: selection,
          runtimePolicy: policy,
        });
        assert.equal(providerThread.nativeThreadRef?.driver, "stepCode");
        assert.includeMembers(
          [...fake.lastSpawn().args],
          ["--no-update-check", "--include-live-events", "--plan-review-surface"],
        );
        assert.equal(fake.lastSpawn().env.STEP_PERMISSION_PRESET, "ask");
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Plan a test file",
          selection,
          1,
          THREAD_ID,
          false,
          policy,
        );
        assert.equal((yield* fake.takeRequest("prompt"))["message"], "/plan on");
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "status-update",
          method: "setStatus",
          statusKey: "step-goal",
          statusText: "active",
        });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "write-approval",
          method: "confirm",
          title: "Approve write_file [12345678]",
          message: "Write a.txt",
        });
        const approval = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        if (approval.type !== "turn_item.updated" || approval.turnItem.type !== "approval_request")
          return assert.fail("Missing approval");
        assert.equal(approval.turnItem.requestKind, "file-change");
        yield* runtime.respondToRuntimeRequest({
          requestId: approval.turnItem.requestId,
          decision: "accept",
        });
        const reply = yield* fake.takeRequest("extension_ui_response");
        assert.equal(reply["id"], "write-approval");
        assert.equal(reply["confirmed"], true);

        // Recorded from the real program: the input is clipped and stands between internal details.
        const command = `echo ${"long ".repeat(60)}`;
        for (const [title, reason, prompt] of [
          ["Approve", "run_command can modify the workspace or execute a command", command],
          ["Dangerous", "Deletes files", `Deletes files\n\n${command}`],
        ] as const) {
          const toolCallId = `call_${title}`;
          const toolName = "run_command";
          yield* fake.emit({
            type: "tool_execution_start",
            toolName,
            toolCallId,
            args: { command },
          });
          yield* fake.emit({
            type: "extension_ui_request",
            id: toolCallId,
            method: "confirm",
            title: `${title} run_command [${toolCallId.slice(-8)}]`,
            message: `Call: ${toolCallId}\n${reason}\n\nrun_command command=${command.slice(0, 237)}...\n\nBatch calls may ask separately\nbefore approved tools begin running.`,
          });
          const asked = yield* takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "approval_request" &&
              event.turnItem.status === "waiting" &&
              event.turnItem.nativeItemRef?.nativeId === toolCallId,
          );
          if (asked.type !== "turn_item.updated" || asked.turnItem.type !== "approval_request")
            return assert.fail("Missing approval");
          assert.equal(asked.turnItem.prompt, prompt);
          assert.equal(asked.turnItem.title, `${title} run_command`);
          assert.equal(asked.turnItem.requestKind, "command");
          yield* runtime.respondToRuntimeRequest({
            requestId: asked.turnItem.requestId,
            decision: "accept",
          });
          yield* fake.takeRequest("extension_ui_response");
          yield* fake.emit({
            type: "tool_execution_end",
            toolName,
            toolCallId,
            result: { content: [{ type: "text", text: "ok" }] },
          });
        }

        for (const [toolName, args, itemType] of [
          ["write_file", { path: "a.txt", content: "hi" }, "file_change"],
          ["run_command", { command: "pwd" }, "command_execution"],
          ["mcp__t3-code__t3_tool", { name: "list_scheduled_tasks" }, "dynamic_tool"],
        ] as const) {
          yield* fake.emit({ type: "tool_execution_start", toolName, toolCallId: toolName, args });
          yield* fake.emit({
            type: "tool_execution_end",
            toolName,
            toolCallId: toolName,
            result: { content: [{ type: "text", text: "ok" }] },
          });
          const event = yield* takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === itemType &&
              event.turnItem.status === "completed",
          );
          assert.equal(event.driver, "stepCode");
        }
        yield* fake.emit({
          type: "tool_execution_end",
          toolName: "exit_plan_mode",
          toolCallId: "plan-1",
          result: {
            details: { outcome: "external_approval_required", planContents: "Create a.txt." },
          },
        });
        const plan = yield* takeEvent((event) => event.type === "plan.updated");
        assert.equal(plan.driver, "stepCode");
        // Anything else would leave the user without the button to carry it out.
        assert.equal(plan.type === "plan.updated" && plan.plan.status, "active");
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
