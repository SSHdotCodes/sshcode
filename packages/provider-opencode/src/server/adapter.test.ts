import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OpencodeClient, ToolPart } from "@opencode-ai/sdk/v2";
import {
  CheckpointId,
  DEFAULT_AGENT_BEHAVIOR,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  MessageId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import { OpenCodeSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { registerAgentBehavior } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";

import {
  advanceOpenCodePromptAdmission,
  cancelOpenCodePromptAdmission,
  openCodeBoundaryAfterProviderTurn,
  openCodeChildPermissionRules,
  openCodePermissionRules,
  openCodePermissionRequestKind,
  openCodeToolProjectionKind,
  makeOpenCodeProtocolLogger,
  makeOpenCodeAdapterV2,
  OPENCODE_PROVIDER,
  reconcileOpenCodePromptAdmissionStatus,
} from "./adapter.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const OPEN_CODE_TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({
  serverUrl: "http://test.invalid",
});

function promiseGate<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function asyncEventStream(connected = true) {
  const values: Array<{ value: unknown; handled: ReturnType<typeof promiseGate<void>> }> = [];
  if (connected) {
    values.push({ value: { type: "server.connected", properties: {} }, handled: promiseGate() });
  }
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  let previousHandled: ReturnType<typeof promiseGate<void>> | undefined;
  let closed = false;
  return {
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
    },
    push(value: unknown) {
      const handled = promiseGate<void>();
      const waiter = waiters.shift();
      if (waiter) {
        previousHandled = handled;
        waiter({ done: false, value });
      } else values.push({ value, handled });
      return handled.promise;
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            previousHandled?.resolve();
            if (closed) return Promise.resolve({ done: true as const, value: undefined });
            const entry = values.shift();
            if (entry !== undefined) {
              previousHandled = entry.handled;
              return Promise.resolve({ done: false as const, value: entry.value });
            }
            return new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve));
          },
        };
      },
    },
  };
}

const OPENCODE_TEST_SETTINGS = Schema.decodeUnknownSync(OpenCodeSettings)({});

function runtimePolicy(
  runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"],
  override: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
): ProviderAdapter.ProviderAdapterV2RuntimePolicy {
  return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: null,
    ...override,
  });
}

function permissionAction(rules: ReturnType<typeof openCodePermissionRules>, permission: string) {
  return rules.findLast((rule) => rule.permission === "*" || rule.permission === permission)
    ?.action;
}

function skillAction(rules: ReturnType<typeof openCodePermissionRules>, skill: string) {
  return rules.findLast(
    (rule) =>
      (rule.permission === "*" || rule.permission === "skill") &&
      (rule.pattern === "*" || rule.pattern === skill),
  )?.action;
}

const setUserTools = Effect.fn("setUserTools")(function* (
  threadId: ThreadId,
  tools: Partial<McpProviderSessionTools>,
) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.set({
    environmentId: EnvironmentId.make("environment-opencode-test"),
    threadId,
    providerSessionId: `mcp-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("opencode-test"),
    endpoint: "http://t3.invalid/mcp",
    authorizationHeader: "Bearer test",
    browserToolsAvailable: false,
    tools: { ...EMPTY_MCP_PROVIDER_SESSION_TOOLS, ...tools },
  });
});

function providerTurn(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly nativeId: string | null;
}): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(input.id),
    providerThreadId: ProviderThreadId.make("provider-thread:opencode-test"),
    nodeId: NodeId.make(`node:${input.id}`),
    runAttemptId: null,
    nativeTurnRef:
      input.nativeId === null
        ? null
        : { driver: OPENCODE_PROVIDER, nativeId: input.nativeId, strength: "weak" },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: null,
    completedAt: null,
  };
}

// Read turns from the same event stream the orchestrator consumes.
const trackTurnUpdates = Effect.fnUntraced(function* (
  runtime: Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "events">,
) {
  const first = yield* Deferred.make<OrchestrationV2ProviderTurn>();
  let latest: OrchestrationV2ProviderTurn | undefined;
  const events = runtime.events.pipe(
    Stream.tap((event) =>
      Effect.gen(function* () {
        if (event.type === "provider_turn.updated") {
          latest = event.providerTurn;
          yield* Deferred.succeed(first, latest);
        }
      }),
    ),
  );
  const awaitTurn = (status: OrchestrationV2ProviderTurn["status"]) =>
    Effect.suspend(() =>
      latest?.status === status
        ? Effect.succeed(latest)
        : events.pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.filter((event) => event.providerTurn.status === status),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.map((event) => event.providerTurn),
          ),
    );
  return { events, awaitTurn, firstTurn: Deferred.await(first), latestTurn: () => latest };
});

const makeOpenCodeRuntimeHarness = Effect.fn("makeOpenCodeRuntimeHarness")(function* (
  suffix: string,
  nativeSessionId: string,
  client: object,
  instructions?: {
    readonly hasT3Mcp: boolean;
    readonly tools?: Partial<McpProviderSessionTools>;
    readonly isSubagent: boolean;
    readonly interactionMode?: "plan";
  },
  turnSettings: {
    readonly backgroundCompaction?: boolean | Effect.Effect<boolean>;
    readonly outputLimits?: ReadonlyMap<string, number>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly exitCode?: Effect.Effect<OpenCodeRuntime.OpenCodeServerExit>;
  } = {},
) {
  const instanceId = ProviderInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = {
    instanceId,
    model: "anthropic/claude-sonnet",
    options: [],
  };
  const policy = runtimePolicy("full-access", {
    cwd: "/workspace",
    ...(instructions?.interactionMode ? { interactionMode: instructions.interactionMode } : {}),
  });
  const sdkClientPasswords: Array<string | undefined> = [];
  if (instructions?.tools) {
    yield* setUserTools(threadId, instructions.tools);
  } else if (instructions?.hasT3Mcp) {
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make("opencode-instructions"),
      threadId,
      providerSessionId: "opencode-instructions",
      providerInstanceId: instanceId,
      endpoint: "http://127.0.0.1/mcp",
      authorizationHeader: "Bearer synthetic-token",
      browserToolsAvailable: false,
    });
  }
  let launchLimit: string | undefined;
  const adapter = yield* makeOpenCodeAdapterV2({
    instanceId,
    settings: instructions?.hasT3Mcp ? OPENCODE_TEST_SETTINGS : OPEN_CODE_TEST_SETTINGS,
    environment: turnSettings.environment ?? {},
    outputLimits: turnSettings.outputLimits,
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: ({ environment }: { environment: NodeJS.ProcessEnv }) => {
        launchLimit = environment.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX;
        return Effect.succeed({
          url: "http://test.invalid",
          external: !instructions?.hasT3Mcp && turnSettings.exitCode === undefined,
          ...(instructions?.hasT3Mcp ? { serverPassword: "spawned-password" } : {}),
          exitCode: turnSettings.exitCode ?? null,
        });
      },
      createOpenCodeSdkClient: (input: { readonly serverPassword?: string }) => {
        sdkClientPasswords.push(input.serverPassword);
        return client;
      },
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
    Effect.provideService(ProviderHost.ProviderHost, {
      paths: { cwd: "/workspace" },
      resolveAttachmentPath: () => null,
    } as unknown as ProviderHost.ProviderHost["Service"]),
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy: policy,
    backgroundCompaction: Effect.isEffect(turnSettings.backgroundCompaction)
      ? turnSettings.backgroundCompaction
      : Effect.succeed(turnSettings.backgroundCompaction ?? false),
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: policy,
  });
  const now = yield* DateTime.now;
  const startTurn = (
    text = "hello",
    startProviderThread: OrchestrationV2ProviderThread = providerThread,
    turnPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = policy,
  ) =>
    runtime.startTurn({
      appThread: {
        id: threadId,
        projectId: ProjectId.make(`project-opencode-${suffix}`),
        title: suffix,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: policy.interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: {
          parentThreadId: null,
          relationshipToParent: instructions?.isSubagent ? "subagent" : null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-opencode-${suffix}`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make(`attempt-opencode-${suffix}`),
      rootNodeId: NodeId.make(`node-opencode-${suffix}`),
      providerThread: startProviderThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-opencode-${suffix}`),
        text,
        attachments: [],
      },
      modelSelection,
      runtimePolicy: turnPolicy,
    });
  return {
    ...(yield* trackTurnUpdates(runtime)),
    adapter,
    launchLimit,
    modelSelection,
    nativeSessionId,
    now,
    policy,
    providerThread,
    runId: RunId.make(`run-opencode-${suffix}`),
    runtime,
    sdkClientPasswords,
    startTurn,
    threadId,
  };
});

const NATIVE_MODEL = { providerID: "anthropic", modelID: "claude-sonnet" };

function nativeUser(id: string, text: string, model = NATIVE_MODEL) {
  return {
    info: { id, role: "user", time: { created: 1 }, agent: "build", model },
    parts: [{ type: "text", text }],
  };
}

function nativeAssistant(
  id: string,
  parts: ReadonlyArray<Record<string, unknown>>,
  info: Record<string, unknown> = {},
) {
  return { info: { id, role: "assistant", time: { created: 1, completed: 2 }, ...info }, parts };
}

function compactedCopy(prefix: string, copied: number, keptFrom?: number) {
  return [
    ...BACKGROUND_COMPACTION_SOURCE.slice(0, copied).map(({ info, parts }, index) => ({
      info: { ...info, id: `${prefix}-${index}` },
      parts,
    })),
    {
      info: { id: `${prefix}-compaction`, role: "user", time: { created: 3 }, agent: "build" },
      parts: [
        {
          type: "compaction",
          auto: false,
          ...(keptFrom === undefined ? {} : { tail_start_id: `${prefix}-${keptFrom}` }),
        },
      ],
    },
    nativeAssistant(`${prefix}-summary`, [{ type: "text", text: "summary" }], {
      summary: true,
      finish: "stop",
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  ];
}

// Source with a completed step at msg-4; what follows it is the tail.
const BACKGROUND_COMPACTION_SOURCE = [
  nativeUser("msg-1", "remember the code"),
  nativeAssistant("msg-2", [
    { type: "text", text: "ok" },
    { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" },
  ]),
  nativeUser("msg-3", "run the tests"),
  nativeAssistant("msg-4", [{ type: "text", text: "running them" }]),
];

const makeBackgroundCompactionHarness = Effect.fn("makeBackgroundCompactionHarness")(function* (
  suffix: string,
  fixture: {
    readonly source: ReadonlyArray<unknown>;
    readonly copy: ReadonlyArray<unknown>;
    readonly sourceRevert?: boolean;
    readonly copyHasChild?: boolean;
    onCopyAbort?: (sessions: Map<string, ReadonlyArray<unknown>>, id: string) => void;
    onCopyDelete?: () => void;
    readonly duringTurn?: boolean;
    readonly onPrompt?: (
      events: ReturnType<typeof asyncEventStream>,
      part: { text: string; metadata?: unknown },
    ) => Promise<unknown>;
    readonly limit?: { readonly context: number; readonly output: number } | null;
  },
) {
  const sourceId = `bg-${suffix}`;
  const copyId = `bg-${suffix}-copy`;
  const calls = {
    fork: [] as Array<unknown>,
    summarize: [] as Array<unknown>,
    prompt: [] as Array<{ readonly sessionID: string; readonly [key: string]: unknown }>,
    promptAsync: [] as Array<{ readonly sessionID: string }>,
    abort: 0,
  };
  const sessions = new Map<string, ReadonlyArray<unknown>>([
    [sourceId, fixture.duringTurn ? fixture.source : BACKGROUND_COMPACTION_SOURCE],
    [copyId, fixture.copy.slice(0, -2)],
  ]);
  const nativeEvents = asyncEventStream();
  const harness = yield* makeOpenCodeRuntimeHarness(
    suffix,
    sourceId,
    {
      event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
      config: { get: async () => ({ data: {} }) },
      provider: {
        list: async () => ({
          data: {
            all: [
              {
                id: NATIVE_MODEL.providerID,
                models: {
                  [NATIVE_MODEL.modelID]: {
                    limit:
                      fixture.limit === null
                        ? undefined
                        : (fixture.limit ?? { context: 200_000, output: 32_000 }),
                  },
                },
              },
            ],
          },
        }),
      },
      session: {
        create: async () => ({ data: { id: sourceId, time: { created: 1, updated: 1 } } }),
        get: async ({ sessionID }: { sessionID: string }) => ({
          data: {
            id: sessionID,
            time: { created: 1, updated: 1 },
            ...(sessionID === sourceId && calls.summarize.length > 0 && fixture.sourceRevert
              ? { revert: { messageID: "msg-3" } }
              : {}),
          },
        }),
        update: async () => ({ data: {} }),
        messages: async ({ sessionID }: { sessionID: string }) => ({
          data: sessions.get(sessionID) ?? [],
        }),
        // The first fork is the compaction copy; later ones copy what precedes messageID.
        fork: async (input: { readonly sessionID: string; readonly messageID?: string }) => {
          calls.fork.push(input);
          if (calls.summarize.length === 0) {
            return { data: { id: copyId, time: { created: 1, updated: 1 } } };
          }
          const id = `${sourceId}-fork-${calls.fork.length}`;
          const messages = (sessions.get(input.sessionID) ?? []) as ReadonlyArray<{
            readonly info: { readonly id: string };
          }>;
          const end = messages.findIndex((message) => message.info.id === input.messageID);
          const retained = end < 0 ? messages : messages.slice(0, end);
          sessions.set(
            id,
            retained.map((message, i) => ({
              ...message,
              info: { ...message.info, id: `${id}-msg-${i}` },
            })),
          );
          return { data: { id, time: { created: 1, updated: 1 } } };
        },
        delete: async ({ sessionID }: { sessionID: string }) => {
          if (sessionID === copyId) fixture.onCopyDelete?.();
          return { data: sessions.delete(sessionID) };
        },
        summarize: async (input: unknown) => {
          calls.summarize.push(input);
          sessions.set(copyId, fixture.copy);
          return { data: true };
        },
        prompt: async (input: {
          readonly sessionID: string;
          readonly messageID: string;
          readonly parts: ReadonlyArray<{ text: string; metadata?: unknown }>;
        }) => {
          calls.prompt.push(input);
          await fixture.onPrompt?.(nativeEvents, input.parts[0]!);
          sessions.set(input.sessionID, [
            ...(sessions.get(input.sessionID) ?? []),
            {
              info: { id: input.messageID, role: "user", time: { created: 4 } },
              parts: input.parts,
            },
          ]);
          return { data: {} };
        },
        promptAsync: async (input: { readonly sessionID: string }) => {
          calls.promptAsync.push(input);
          return { data: true };
        },
        abort: async ({ sessionID }: { sessionID: string }) => {
          calls.abort += 1;
          if (sessionID === copyId) fixture.onCopyAbort?.(sessions, copyId);
          return { data: true };
        },
        children: async ({ sessionID }: { sessionID: string }) => ({
          data: sessionID === copyId && fixture.copyHasChild ? [{ id: "child" }] : [],
        }),
      },
    },
    undefined,
    { backgroundCompaction: true },
  );

  if (fixture.duringTurn) yield* harness.startTurn("run the tests");
  const prepared = yield* harness.runtime.prepareCompaction!({
    providerThread: harness.providerThread,
    modelSelection: harness.modelSelection,
  });
  assert.isNotNull(prepared);
  sessions.set(sourceId, fixture.source);
  if (!fixture.duringTurn) calls.fork.length = 0;
  return { ...harness, calls, copyId, nativeEvents, prepared, sessions, sourceId };
});

describe("OpenCodeAdapterV2", () => {
  it.effect(
    "uses the 1.x model's limit for both chat and compaction and resets it across models",
    () =>
      Effect.gen(function* () {
        const outputLimits = new Map([
          ["anthropic/claude-sonnet", 128_000],
          ["cloud/same", 128_000],
        ]);
        const harness = yield* makeOpenCodeRuntimeHarness(
          "output-budget",
          "root",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            config: { get: async () => ({ data: {} }) },
            provider: {
              list: async () => ({
                data: {
                  all: [
                    {
                      id: "anthropic",
                      models: {
                        "claude-sonnet": { limit: { context: 1_000_000, output: 128_000 } },
                      },
                    },
                  ],
                },
              }),
            },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
              promptAsync: async () => ({ data: true }),
              abort: async () => ({ data: true }),
            },
            mcp: { add: async () => ({ data: true }) },
          },
          { hasT3Mcp: true, isSubagent: false },
          { backgroundCompaction: true, outputLimits },
        );
        assert.equal(harness.launchLimit, "128000");
        yield* harness.startTurn();
        assert.equal(yield* harness.runtime.compactionThreshold!("root"), 872_000);
        const sessionCapabilities = yield* harness.adapter.getCapabilities();
        const change = (model: string) =>
          harness.adapter.planSelectionTransition({
            current: harness.modelSelection,
            target: { ...harness.modelSelection, model },
            sessionCapabilities,
          });
        assert.equal((yield* change("cloud/same")).type, "apply_on_next_turn");
        assert.equal((yield* change("custom/unknown")).type, "restart_session");
        outputLimits.clear();
        assert.equal((yield* change("custom/unknown")).type, "restart_session");
        assert.equal((yield* change(harness.modelSelection.model)).type, "apply_on_next_turn");
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each([
    { limit: 0, environment: {}, expected: undefined },
    { limit: 8_192, environment: {}, expected: undefined },
    {
      limit: 128_000,
      environment: { OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: "48000" },
      expected: "48000",
    },
  ] as const)(
    "preserves native or configured ceilings for a $limit-token model",
    ({ limit, environment, expected }) =>
      Effect.gen(function* () {
        const harness = yield* makeOpenCodeRuntimeHarness(
          "output-default",
          "root",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            },
            mcp: { add: async () => ({ data: true }) },
          },
          { hasT3Mcp: true, isSubagent: false },
          { environment, outputLimits: new Map([["anthropic/claude-sonnet", limit]]) },
        );
        assert.equal(harness.launchLimit, expected);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each([true, false])(
    "registers managed MCP servers only on owned sessions (owned %s)",
    (owned) =>
      Effect.gen(function* () {
        const registrations: Array<{ name: string; config: unknown }> = [];
        yield* makeOpenCodeRuntimeHarness(
          "managed-mcp",
          "root",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            },
            mcp: {
              add: async (entry: { name: string; config: unknown }) => {
                registrations.push(entry);
                return { data: { [entry.name]: { status: "connected" } } };
              },
            },
          },
          {
            hasT3Mcp: owned,
            isSubagent: false,
            tools: {
              servers: [
                {
                  name: "docs",
                  transport: {
                    type: "http",
                    url: "https://fixture.invalid",
                    headers: [],
                    oauth: {
                      clientId: "public-client",
                      clientSecret: { value: "fixture-secret", sensitive: true },
                    },
                  },
                },
              ],
            },
          },
        );
        assert.deepEqual(
          registrations.map(({ name }) => name),
          owned ? ["t3-code", "docs"] : [],
        );
        if (owned)
          assert.deepInclude(registrations[1]!.config, {
            oauth: { clientId: "public-client", clientSecret: "fixture-secret" },
          });
        assert.equal(
          skillAction(openCodePermissionRules(runtimePolicy("full-access"), ["sample"]), "sample"),
          "deny",
        );
      }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );
  it.effect.each([false, true])(
    "selects OpenCode system rules from turn lineage (subagent: %s)",
    (isSubagent) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<string>();
        const harness = yield* makeOpenCodeRuntimeHarness(
          `instructions-${isSubagent}`,
          "instructions",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            session: {
              create: async () => ({
                data: { id: "instructions", time: { created: 1, updated: 1 } },
              }),
              promptAsync: (input: { system: string }) => {
                Deferred.doneUnsafe(sent, Effect.succeed(input.system));
                return Promise.resolve({ data: true });
              },
            },
            mcp: { add: async () => ({ data: true }) },
          },
          { hasT3Mcp: true, isSubagent },
        );
        yield* harness.startTurn();
        const system = yield* Deferred.await(sent);
        assert.include(
          system,
          isSubagent ? "You are a subagent" : "The user picked your model to lead",
        );
        if (isSubagent) assert.notInclude(system, "The user picked your model to lead");
        assert.include(system, "qa_sandbox");
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("talks to a server T3 started with that server's password", () =>
    Effect.gen(function* () {
      const harness = yield* makeOpenCodeRuntimeHarness(
        "spawned-password",
        "root",
        {
          event: { subscribe: async () => ({ stream: { async *[Symbol.asyncIterator]() {} } }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          },
          mcp: { add: async () => ({ data: true }) },
        },
        { hasT3Mcp: true, isSubagent: false },
      );
      assert.deepEqual(harness.sdkClientPasswords, ["spawned-password"]);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  // OpenCode 1.19.5 reads the skills during the first turn and reports a broken one this way.
  it.effect("shows an error that belongs to no session without ending the turn", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("no-session-error", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: "root",
          info: { id: promptId, role: "user", time: { created: 1 } },
        },
      });
      const message = "Failed to parse skill /workspace/.claude/skills/broken/SKILL.md";
      yield* push({
        type: "session.error",
        properties: { error: { name: "UnknownError", data: { message } } },
      });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "idle" } },
      });
      const events = yield* Fiber.join(received);
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.message]
            : [],
        ),
        [message],
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "error",
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  // OpenCode 1.19.5 reports a failure or a Stop first, and marks what was running as aborted after.
  it.effect.each(["UnknownError", "MessageAbortedError"] as const)(
    "closes the tools still running when a turn ends with %s",
    (name) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
        const harness = yield* makeOpenCodeRuntimeHarness(`open-tools-${name}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async () => ({ data: true }),
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const tool = (id: string, state: Record<string, unknown>) =>
          push({
            type: "message.part.updated",
            properties: {
              part: {
                id,
                sessionID: "root",
                messageID: "assistant",
                type: "tool",
                tool: "bash",
                callID: `call-${id}`,
                state: { input: { command: `run ${id}` }, ...state },
              },
            },
          });
        yield* tool("done", { status: "running", time: { start: 1 } });
        yield* tool("done", {
          status: "completed",
          output: "ok",
          title: "run done",
          metadata: {},
          time: { start: 1, end: 2 },
        });
        const stopped =
          "(no output)\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>";
        for (const [id, output, exit] of [
          [
            "timed-out",
            "log\n\n<bash_metadata>\nbash tool terminated command after exceeding timeout 500 ms\n</bash_metadata>",
            null,
          ],
          ["stopped", stopped, null],
          ["quoted", stopped, 0],
        ] as const) {
          yield* tool(id, {
            status: "completed",
            output,
            title: id,
            metadata: { exit },
            time: { start: 1, end: 2 },
          });
        }
        yield* tool("open", { status: "running", time: { start: 1 } });
        yield* push({
          type: "session.error",
          properties: { sessionID: "root", error: { name, data: { message: "Connection lost" } } },
        });
        yield* tool("open", {
          status: "error",
          error: "Tool execution aborted",
          metadata: { interrupted: true },
          time: { start: 1, end: 3 },
        });
        const last = new Map(
          (yield* Fiber.join(received)).flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
              ? [[event.turnItem.nativeItemRef?.nativeId, event.turnItem.status] as const]
              : [],
          ),
        );
        assert.deepEqual(
          [...last],
          [
            ["done", "completed"],
            ["timed-out", "failed"],
            ["stopped", "interrupted"],
            ["quoted", "completed"],
            ["open", "interrupted"],
          ],
        );
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("classifies an OpenCode API error from its nested response body", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("account-error", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const ended = yield* harness.runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: {
              name: "APIError",
              data: {
                message: "Request failed",
                statusCode: 429,
                isRetryable: true,
                responseBody: JSON.stringify({
                  error: { code: "insufficient_quota", message: "Insufficient credits" },
                }),
              },
            },
          },
        }),
      );
      const terminal = Option.getOrUndefined(yield* Fiber.join(ended));
      assert.equal(terminal?.failure?.class, "usage_limit");
      assert.equal(terminal?.failure?.retryable, false);
      assert.equal(terminal?.failure?.message, "Insufficient credits");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );
  it.effect.each([
    "message.part.removed",
    "message.removed",
    "empty",
    "reconnect",
    "reconnect-removed",
  ])("does not finish text OpenCode took back (%s)", (withdrawal) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (type: string, data: object) =>
        Effect.promise(() =>
          nativeEvents.push({ type, properties: { sessionID: "root", ...data } }),
        );
      let promptId = "";
      const assistant = {
        id: "draft",
        role: "assistant",
        sessionID: "root",
        time: { created: 2 },
      };
      const part = { sessionID: "root", messageID: "draft", type: "text", time: { start: 2 } };
      const answer = { ...part, id: "answer", text: "The answer.", time: { start: 3, end: 4 } };
      const replacementId = withdrawal === "reconnect-removed" ? "new" : assistant.id;
      const harness = yield* makeOpenCodeRuntimeHarness("withdrawal", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          messages: async () => ({
            data: [
              {
                info: { id: promptId, sessionID: "root", role: "user", time: { created: 1 } },
                parts: [],
              },
              {
                info: {
                  ...assistant,
                  id: replacementId,
                  parentID: promptId,
                  time: { created: 2, completed: 4 },
                },
                parts: [{ ...answer, messageID: replacementId }],
              },
            ],
          }),
          status: async () => ({ data: {} }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        permission: { list: async () => ({ data: [] }) },
        question: { list: async () => ({ data: [] }) },
      });
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* harness.startTurn();
      yield* push("message.updated", {
        info: { id: promptId, sessionID: "root", role: "user", time: { created: 1 } },
      });
      yield* push("session.status", { status: { type: "busy" } });
      yield* push("message.updated", { info: { ...assistant, parentID: promptId } });
      yield* push("message.part.updated", {
        part: { ...part, id: "thinking", type: "reasoning", text: "Try" },
      });
      yield* push("message.part.updated", { part: { ...part, id: "partial", text: "The ans" } });
      if (withdrawal === "reconnect" || withdrawal === "reconnect-removed")
        yield* push("server.connected", {});
      else {
        if (withdrawal === "message.removed") yield* push(withdrawal, { messageID: "draft" });
        else if (withdrawal === "empty") {
          for (const [id, type] of [
            ["partial", "text"],
            ["thinking", "reasoning"],
          ])
            yield* push("message.part.updated", {
              part: { ...part, id, type, text: "", time: { start: 2, end: 3 } },
            });
        } else
          for (const partID of ["partial", "thinking"])
            yield* push(withdrawal, { messageID: "draft", partID });
        yield* push("message.part.updated", { part: { ...answer, messageID: "new" } });
        yield* push("session.status", { status: { type: "idle" } });
      }
      const messages = new Map<string, string>();
      const items = new Map<string, string>();
      for (const event of yield* Fiber.join(received)) {
        if (event.type === "message.updated") messages.set(event.message.id, event.message.text);
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.type === "assistant_message" || item.type === "reasoning")
          items.set(item.id, item.text);
      }
      assert.deepEqual([...messages.values()], ["", "The answer."]);
      assert.deepEqual([...items.values()], ["", "", "The answer."]);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  // The status recorded from OpenCode 1.19.6 with an API that answers 503.
  it.effect.each(["recovered", "failed"] as const)(
    "shows OpenCode's API retries and how they ended (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
        let promptId = "";
        const harness = yield* makeOpenCodeRuntimeHarness(`retry-${outcome}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          provider: { list: async () => ({ data: { all: [] } }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        });
        const status = (value: unknown) => ({
          type: "session.status",
          properties: { sessionID: "root", status: value },
        });
        yield* harness.startTurn();
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { id: promptId, sessionID: "root", role: "user", time: { created: 1 } },
          },
        });
        yield* push(status({ type: "busy" }));
        for (const attempt of [1, 2]) {
          yield* push(
            status({ type: "retry", attempt, message: "overloaded", next: 1798012577879 }),
          );
          // OpenCode is busy again for each try, which is not an answer yet.
          yield* push(status({ type: "busy" }));
        }
        if (outcome === "recovered") {
          yield* push({
            type: "message.updated",
            properties: {
              sessionID: "root",
              info: {
                id: "assistant",
                sessionID: "root",
                role: "assistant",
                parentID: promptId,
                time: { created: 2 },
              },
            },
          });
          yield* push({
            type: "message.part.updated",
            properties: {
              part: {
                type: "text",
                id: "answer",
                sessionID: "root",
                messageID: "assistant",
                text: "Done.",
                time: { start: 2, end: 3 },
              },
            },
          });
        } else {
          yield* push({
            type: "session.error",
            properties: {
              sessionID: "root",
              error: { name: "UnknownError", data: { message: "overloaded" } },
            },
          });
        }
        yield* push(status({ type: "idle" }));
        const events = yield* Fiber.join(received);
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
            ...(outcome === "recovered" ? [["completed", 2, "overloaded"]] : []),
          ],
        );
        assert.equal(new Set(retries.map((item) => item.id)).size, 1);
        const terminal = events.at(-1);
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        assert.equal(terminal.status, outcome === "recovered" ? "completed" : "failed");
        if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 2);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each(["completed", "failed", "unresolved", "unavailable", "reconnect"] as const)(
    "normalizes OpenCode step usage for %s turns",
    (ending) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        let promptId = "";
        const harness = yield* makeOpenCodeRuntimeHarness(`usage-${ending}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          provider: {
            list: async () => ({
              data: {
                all: [
                  {
                    id: "anthropic",
                    models: { "claude-sonnet": { limit: { context: 200_000, output: 8_000 } } },
                  },
                ],
              },
            }),
          },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.updated",
            properties: {
              sessionID: "root",
              info: { id: promptId, role: "user", time: { created: 1 } },
            },
          }),
        );
        const step = (id: string, messageID = "assistant") => ({
          type: "message.part.updated",
          properties: {
            part: {
              type: "step-finish",
              id,
              sessionID: "root",
              messageID,
              reason: "stop",
              cost: 0.01,
              tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } },
            },
          },
        });
        if (ending !== "unavailable") {
          yield* Effect.promise(() => nativeEvents.push(step("one")));
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: "root",
                info: {
                  id: "assistant",
                  role: "assistant",
                  time: { created: 1 },
                  parentID: promptId,
                },
              },
            }),
          );
          yield* Effect.promise(() => nativeEvents.push(step("one")));
          yield* Effect.promise(() => nativeEvents.push(step("two")));
          const noRequest = step("no-request");
          noRequest.properties.part.tokens = {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          };
          yield* Effect.promise(() => nativeEvents.push(noRequest));
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.removed",
              properties: { sessionID: "root", messageID: "assistant", partID: "one" },
            }),
          );
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: "root",
                info: {
                  id: "old-assistant",
                  role: "assistant",
                  time: { created: 1 },
                  parentID: "old-prompt",
                },
              },
            }),
          );
          yield* Effect.promise(() => nativeEvents.push(step("old", "old-assistant")));
        }
        if (ending === "unresolved")
          yield* Effect.promise(() => nativeEvents.push(step("unknown", "unknown-assistant")));
        if (ending === "reconnect") {
          yield* Effect.promise(() =>
            nativeEvents.push({ type: "server.connected", properties: {} }),
          );
        }
        if (ending === "failed") {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "session.error",
              properties: {
                sessionID: "root",
                error: { name: "UnknownError", data: { message: "failed" } },
              },
            }),
          );
        } else {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "session.status",
              properties: { sessionID: "root", status: { type: "busy" } },
            }),
          );
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "session.status",
              properties: { sessionID: "root", status: { type: "idle" } },
            }),
          );
        }
        const events = yield* Fiber.join(received);
        const completed = events.findLast((event) => event.type === "provider_turn.updated");
        assert.deepEqual(
          completed?.providerTurn.turnTokenUsage,
          ending === "unavailable"
            ? { usageStatus: "unavailable", usageScope: "main_agent", hasSubagents: false }
            : {
                usageStatus: ending === "completed" ? "complete" : "partial",
                usageScope: "main_agent",
                inputTokens: 34,
                cachedInputTokens: 6,
                cacheCreationTokens: 8,
                outputTokens: 14,
                reasoningTokens: 4,
                hasSubagents: false,
              },
        );
        // Total spend covers both steps, while context is just the most recent prompt and output.
        if (ending === "completed") {
          assert.equal(completed?.providerTurn.tokenUsage?.usedTokens, 22);
          assert.equal(completed?.providerTurn.tokenUsage?.maxTokens, 200_000);
          assert.equal(
            harness.runtime.getModelContextWindow?.({
              instanceId: harness.providerThread.providerInstanceId,
              model: "anthropic/claude-sonnet",
            }),
            200_000,
          );
        }
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each(["permission", "question"] as const)(
    "cancels an undelivered %s reply at its deadline",
    (kind) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const called = promiseGate<void>();
        let signal: AbortSignal | undefined;
        let deliver = false;
        const harness = yield* makeOpenCodeRuntimeHarness(`reply-${kind}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async () => ({ data: true }),
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
          [kind]: {
            reply: async (_input: unknown, options: { signal: AbortSignal }) => {
              if (deliver) return { data: true };
              signal = options.signal;
              called.resolve();
              return new Promise(() => {});
            },
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.runtime.events.pipe(
          Stream.filter((event) => event.type === "runtime_request.updated"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: `${kind}.asked`,
            properties:
              kind === "permission"
                ? {
                    id: "request",
                    sessionID: "root",
                    permission: "bash",
                    patterns: ["*"],
                    always: [],
                    metadata: {},
                  }
                : {
                    id: "request",
                    sessionID: "root",
                    questions: [
                      {
                        header: "Choice",
                        question: "Which?",
                        options: [{ label: "Yes", description: "Proceed" }],
                      },
                    ],
                  },
          }),
        );
        const request = (yield* Fiber.join(received))[0]!.runtimeRequest;
        const response = {
          requestId: request.id,
          ...(kind === "permission"
            ? { decision: "accept" as const }
            : { answers: { Choice: "Yes" } }),
        };
        const reply = yield* harness.runtime
          .respondToRuntimeRequest(response)
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Effect.promise(() => called.promise);
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(reply)));
        assert.isTrue(signal?.aborted);
        deliver = true;
        // Failed delivery leaves the request available for an explicit retry.
        yield* harness.runtime.respondToRuntimeRequest(response);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("shows whether a question takes several answers or only its own options", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const replies: unknown[] = [];
      const harness = yield* makeOpenCodeRuntimeHarness("question-shape", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        question: {
          reply: async (input: { answers: unknown }) => {
            replies.push(input.answers);
            return { data: true };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const options = [
        { label: "Tests", description: "Run them" },
        { label: "Docs", description: "Write them" },
      ];
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "question.asked",
          properties: {
            id: "request",
            sessionID: "root",
            questions: [
              { header: "Checks", question: "Which?", options, multiple: true },
              { header: "First", question: "Which first?", options, custom: false },
              { header: "Plain", question: "Which one?", options },
            ],
          },
        }),
      );
      const [event] = yield* Fiber.join(received);
      if (event?.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request")
        return assert.fail("expected the question");
      const [checks, first, plain] = event.turnItem.questions;
      assert.isTrue(checks!.multiSelect);
      assert.isUndefined(checks!.allowCustomAnswer);
      assert.isFalse(first!.allowCustomAnswer);
      assert.isUndefined(plain!.multiSelect);
      assert.isUndefined(plain!.allowCustomAnswer);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { [checks!.id]: ["Tests", "Docs"], [first!.id]: "Docs", [plain!.id]: "Tests" },
      });
      assert.deepEqual(replies, [[["Tests", "Docs"], ["Docs"], ["Tests"]]]);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("aborts external root and descendants before closing the event stream", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const nativeEvents = asyncEventStream();
      const calls: string[] = [];
      yield* makeOpenCodeRuntimeHarness("release", "root", {
        event: {
          subscribe: async (_input: unknown, options: { signal: AbortSignal }) => {
            options.signal.addEventListener("abort", () => {
              calls.push("stream.close");
              nativeEvents.close();
            });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          abort: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`abort:${sessionID}`);
            return { data: true };
          },
          children: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`children:${sessionID}`);
            return { data: sessionID === "root" ? [{ id: "child" }] : [] };
          },
        },
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* Scope.close(scope, Exit.void);
      assert.deepEqual(calls, [
        "abort:root",
        "children:root",
        "abort:child",
        "children:child",
        "stream.close",
      ]);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each(["enumeration", "abort", "not-found", "timeout"] as const)(
    "reports descendant cleanup %s",
    (failure) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const called = promiseGate<void>();
        let childSignal: AbortSignal | undefined;
        const harness = yield* makeOpenCodeRuntimeHarness(`cleanup-${failure}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async () => ({ data: true }),
            get: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            messages: async () => ({ data: [] }),
            children: async ({ sessionID }: { sessionID: string }) => {
              if (failure === "enumeration") throw new Error("cannot enumerate");
              return { data: sessionID === "root" ? [{ id: "child" }] : [] };
            },
            abort: async (
              { sessionID }: { sessionID: string },
              options: { signal: AbortSignal },
            ) => {
              if (sessionID === "root") return { data: true };
              if (failure === "timeout" && childSignal?.aborted) return { data: true };
              childSignal = options.signal;
              called.resolve();
              if (failure === "timeout") {
                return new Promise(() => {});
              }
              if (failure === "not-found") throw { status: 404 };
              throw new Error("child abort failed");
            },
          },
        });
        yield* harness.startTurn();
        const turn = yield* harness.awaitTurn("running");
        const stop = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: turn.id,
          })
          .pipe(Effect.exit, Effect.forkScoped);
        if (failure === "timeout") {
          yield* Effect.promise(() => called.promise);
          yield* TestClock.adjust("15 seconds");
        }
        const result = yield* Fiber.join(stop);
        assert.equal(Exit.isSuccess(result), failure === "not-found");
        if (failure === "timeout") assert.isTrue(childSignal?.aborted);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect(
    "preserves tool lifecycle, approval kinds, and late assistant text without cached tool payloads",
    () =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const nativeSessionId = "native-opencode-tool-lifecycle";
        const harness = yield* makeOpenCodeRuntimeHarness("tool-lifecycle", nativeSessionId, {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
            }),
            promptAsync: async () => ({ data: true }),
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
          ),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const states = [
          { status: "pending", input: { command: "pwd" }, raw: "" },
          {
            status: "running",
            input: { command: "pwd" },
            title: "Working directory",
            time: { start: 1 },
          },
          {
            status: "completed",
            input: { command: "pwd" },
            output: "/repo\n",
            title: "Working directory",
            metadata: {},
            time: { start: 1, end: 2 },
          },
          {
            status: "error",
            input: { command: "pwd" },
            error: "Command failed",
            time: { start: 3, end: 4 },
          },
          {
            status: "error",
            input: { command: "sleep 60" },
            error: "Interrupted",
            metadata: { interrupted: true },
            time: { start: 5, end: 6 },
          },
          // OpenCode 1.3 reports a stopped tool only through this message.
          {
            status: "error",
            input: { command: "sleep 90" },
            error: "Tool execution aborted",
            time: { start: 6, end: 7 },
          },
        ] satisfies ReadonlyArray<ToolPart["state"]>;
        for (const state of states) {
          const callID =
            state.status === "error" ? `call-ended-${state.time.start}` : "call-working";
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.updated",
              properties: {
                sessionID: nativeSessionId,
                part: {
                  id: `part-${callID}`,
                  sessionID: nativeSessionId,
                  messageID: "late-assistant",
                  type: "tool",
                  callID,
                  tool: "bash",
                  state,
                },
              },
            }),
          );
        }
        for (const error of ["Task cancelled", "Task failed"]) {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.updated",
              properties: {
                sessionID: nativeSessionId,
                part: {
                  id: `part-${error}`,
                  sessionID: nativeSessionId,
                  messageID: "late-assistant",
                  type: "tool",
                  callID: `call-${error}`,
                  tool: "task",
                  state: {
                    status: "error",
                    input: {
                      description: "Sleep task",
                      prompt: "sleep 120",
                      subagent_type: "general",
                    },
                    error,
                    time: { start: 7, end: 8 },
                  },
                },
              },
            }),
          );
        }
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "part-read",
                sessionID: nativeSessionId,
                messageID: "late-assistant",
                type: "tool",
                callID: "call-read",
                tool: "read",
                state: { status: "pending", input: { filePath: "/outside/file" }, raw: "" },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "permission.asked",
            properties: {
              id: "read-permission",
              sessionID: nativeSessionId,
              permission: "external_directory",
              patterns: ["/outside/*"],
              always: [],
              metadata: {},
              tool: { messageID: "late-assistant", callID: "call-read" },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "part-text",
                sessionID: nativeSessionId,
                messageID: "late-assistant",
                type: "text",
                text: "Tool results received",
                time: { start: 4 },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.updated",
            properties: {
              sessionID: nativeSessionId,
              info: {
                id: "late-assistant",
                sessionID: nativeSessionId,
                role: "assistant",
                time: { created: 1, completed: 4 },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "session.compacted",
            properties: { sessionID: nativeSessionId },
          }),
        );
        const events = yield* Fiber.join(received);
        const items = events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const commands = items.filter((item) => item.type === "command_execution");
        assert.deepEqual(
          commands.map((item) => item.status),
          ["pending", "running", "completed", "failed", "interrupted", "interrupted"],
        );
        assert.deepEqual(
          commands.map((item) => item.input),
          ["pwd", "pwd", "pwd", "pwd", "sleep 60", "sleep 90"],
        );
        assert.equal(commands[2]?.output, "/repo\n");
        assert.deepEqual(
          items.filter((item) => item.type === "subagent").map((item) => item.status),
          ["interrupted", "failed"],
        );
        assert.deepEqual(
          events.flatMap((event) =>
            event.type === "subagent.updated" ? [event.subagent.status] : [],
          ),
          ["interrupted", "failed"],
        );
        assert.equal(commands[3]?.output, "Command failed");
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.kind === "file-read",
          ),
        );
        const assistant = items.filter((item) => item.type === "assistant_message");
        assert.equal(assistant.at(-1)?.text, "Tool results received");
        assert.equal(assistant.at(-1)?.status, "completed");
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  // OpenCode 1.18.32 background tasks complete at launch; children stay busy after root settlement.
  // Event order from a live 1.19.5 run: the child reports busy only after the launch completes.
  it.effect.each([
    { case: "finishes", ending: "idle", outcome: "completed" },
    { case: "is aborted", ending: "abort", outcome: "interrupted" },
    { case: "fails before its first turn", ending: "error", outcome: "failed" },
    { case: "never starts and the thread is stopped", ending: "stop", outcome: "interrupted" },
  ])("keeps a background task's subagent running until its child $case", ({ ending, outcome }) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const root = "ses_root";
      const child = "ses_child";
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("background-child", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async () => ({
            data: { id: child, parentID: root, permission: [], time: { created: 2, updated: 2 } },
          }),
          update: async () => ({ data: { id: child, parentID: root } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      const hasPendingBackgroundWork = harness.runtime.hasPendingBackgroundWork;
      if (hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("OpenCode runtime must expose hasPendingBackgroundWork.");
      }
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status !== "running",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const taskPart = (status: "running" | "completed") => ({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: "prt_task",
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task",
            state: {
              status,
              input: {
                description: "Background sleep task",
                prompt: "sleep",
                subagent_type: "general",
              },
              title: "Background sleep task",
              metadata: { parentSessionId: root, sessionId: child, background: true },
              time: { start: 3, ...(status === "completed" ? { end: 3 } : {}) },
              ...(status === "completed" ? { output: "Background task started" } : {}),
            },
          },
        },
      });
      const status = (sessionID: string, type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID, status: { type } },
      });

      yield* push({
        type: "message.updated",
        properties: {
          sessionID: root,
          info: { id: promptId, sessionID: root, role: "user", time: { created: 1 } },
        },
      });
      yield* push(status(root, "busy"));
      yield* push({
        type: "session.created",
        properties: {
          sessionID: child,
          info: { id: child, parentID: root, time: { created: 2, updated: 2 } },
        },
      });
      yield* push(taskPart("running"));
      const starts = ending !== "stop" && ending !== "error";
      if (starts) {
        yield* push({
          type: "message.updated",
          properties: {
            sessionID: child,
            info: { id: "msg_child_prompt", sessionID: child, role: "user", time: { created: 2 } },
          },
        });
      }
      yield* push(taskPart("completed"));
      if (starts) yield* push(status(child, "busy"));
      yield* push(status(root, "idle"));
      assert.equal(yield* hasPendingBackgroundWork, starts, "a running child pins idle release");

      if (ending === "stop") {
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: ProviderTurnId.make("provider-turn:settled"),
          requestRuntimeRestart: true,
        });
      } else {
        if (ending !== "idle") {
          yield* push({
            type: "session.error",
            properties: {
              sessionID: child,
              error:
                ending === "abort"
                  ? { name: "MessageAbortedError", data: {} }
                  : { name: "UnknownError", data: { message: "model unavailable" } },
            },
          });
        }
        yield* push(status(child, "idle"));
        yield* push({ type: "session.idle", properties: { sessionID: child } });
      }
      assert.isFalse(yield* hasPendingBackgroundWork, "an idle child must not pin idle release");
      const collected = yield* Fiber.join(received);
      assert.deepEqual(
        collected.flatMap((event) =>
          event.type === "subagent.updated"
            ? [`subagent ${event.subagent.status}`]
            : event.type === "turn.terminal"
              ? [`root turn ${event.status}`]
              : [],
        ),
        ["subagent running", "subagent running", "root turn completed", `subagent ${outcome}`],
      );
      assert.equal(
        collected.find((event) => event.type === "subagent.updated")?.subagent.nativeType,
        "general",
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "keeps an approval a background subagent asks for %s the turn ends open until it is answered",
    (asked) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
        const replies: Array<unknown> = [];
        let promptId = "";
        const harness = yield* makeOpenCodeRuntimeHarness(`background-ask-${asked}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            get: async () => ({
              data: { id: "child", parentID: "root", permission: [], time: { created: 2 } },
            }),
            update: async () => ({ data: {} }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
          permission: {
            reply: async (input: unknown) => {
              replies.push(input);
              return { data: true };
            },
          },
        });
        yield* harness.startTurn();
        const seen: Array<string> = [];
        const requested = yield* Deferred.make<ProviderAdapter.ProviderAdapterV2Event>();
        const ended = yield* Deferred.make<void>();
        const resolved = yield* Deferred.make<void>();
        yield* harness.runtime.events.pipe(
          Stream.runForEach((event) => {
            if (event.type === "turn.terminal") {
              seen.push(`turn ${event.status}`);
              return Deferred.succeed(ended, undefined);
            }
            if (event.type !== "runtime_request.updated") return Effect.void;
            seen.push(`request ${event.runtimeRequest.status}`);
            return event.runtimeRequest.status === "pending"
              ? Deferred.succeed(requested, event)
              : Deferred.succeed(resolved, undefined);
          }),
          Effect.forkScoped,
        );
        const status = (sessionID: string, type: "busy" | "idle") => ({
          type: "session.status",
          properties: { sessionID, status: { type } },
        });
        const user = (sessionID: string, id: string) => ({
          type: "message.updated",
          properties: { sessionID, info: { id, sessionID, role: "user", time: { created: 1 } } },
        });
        yield* push(user("root", promptId));
        yield* push(status("root", "busy"));
        yield* push({
          type: "session.created",
          properties: { sessionID: "child", info: { id: "child", parentID: "root" } },
        });
        yield* push({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id: "task",
              sessionID: "root",
              messageID: "assistant",
              type: "tool",
              tool: "task",
              callID: "call",
              state: {
                status: "completed",
                input: { description: "Look around", prompt: "look", subagent_type: "general" },
                title: "Look around",
                metadata: { parentSessionId: "root", sessionId: "child", background: true },
                time: { start: 3, end: 3 },
                output: "Background task started",
              },
            },
          },
        });
        yield* push(status("child", "busy"));
        yield* push(user("child", "child-prompt"));
        const ask = push({
          type: "permission.asked",
          properties: {
            id: "ask",
            sessionID: "child",
            permission: "bash",
            patterns: ["ls"],
            always: [],
            metadata: {},
          },
        });
        if (asked === "before") yield* ask;
        yield* push(status("root", "idle"));
        yield* Deferred.await(ended);
        if (asked === "after") yield* ask;

        const event = yield* Deferred.await(requested);
        if (event.type !== "runtime_request.updated") return;
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: event.runtimeRequest.id,
          decision: "accept",
        } as never);
        assert.deepEqual(replies, [{ requestID: "ask", reply: "once" }]);
        yield* push({
          type: "permission.replied",
          properties: { sessionID: "child", requestID: "ask", reply: "once" },
        });
        yield* Deferred.await(resolved);
        assert.deepEqual(
          seen,
          asked === "before"
            ? ["request pending", "turn completed", "request resolved"]
            : ["turn completed", "request pending", "request resolved"],
        );
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("titles OpenCode reads and searches from their input", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const nativeSessionId = "native-opencode-search";
      const harness = yield* makeOpenCodeRuntimeHarness("search-projection", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          promptAsync: async () => ({ data: true }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const longResult = "🌲".repeat(4_001);
      for (const [tool, input, output] of [
        ["read", { filePath: "src/env.ts" }, "---\nfile body"],
        ["grep", { pattern: "TODO", path: "apps/web" }, "---\nfile body"],
        ["websearch", { query: "OpenCode documentation" }, "---\nfile body"],
        ["glob", { pattern: "missing", path: "apps/web" }, ""],
        ["codesearch", {}, " \n\t"],
        ["webfetch", { url: "https://example.org/notes" }, longResult],
        ["lsp", { query: "symbols" }, longResult],
      ] as const) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: `part-${tool}`,
                sessionID: nativeSessionId,
                messageID: "assistant-search",
                type: "tool",
                callID: `call-${tool}`,
                tool,
                state: {
                  status: "completed",
                  input,
                  output,
                  title: tool,
                  metadata: {},
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.compacted",
          properties: { sessionID: nativeSessionId },
        }),
      );
      const items = (yield* Fiber.join(received)).flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const read = items.find((item) => item.type === "dynamic_tool");
      assert.equal(read?.title, "Read src/env.ts");
      const grep = items.find((item) => item.type === "file_search");
      assert.equal(grep?.title, "Searched TODO in web");
      assert.equal(grep?.type === "file_search" ? grep.pattern : null, "TODO");
      assert.deepEqual(grep?.type === "file_search" ? grep.results : null, [
        { fileName: "apps/web", preview: "---\nfile body" },
      ]);
      const webSearch = items.find((item) => item.type === "web_search");
      assert.deepEqual(webSearch?.type === "web_search" ? webSearch.patterns : null, [
        "OpenCode documentation",
      ]);
      assert.deepEqual(webSearch?.type === "web_search" ? webSearch.results : null, [
        { snippet: "---\nfile body" },
      ]);
      const emptyFileSearch = items.find(
        (item) => item.type === "file_search" && item.pattern === "missing",
      );
      assert.ok(emptyFileSearch?.type === "file_search");
      assert.equal(emptyFileSearch.results, undefined);
      const emptyWebSearch = items.find(
        (item) => item.type === "web_search" && item.patterns === undefined,
      );
      assert.ok(emptyWebSearch?.type === "web_search");
      assert.equal(emptyWebSearch.results, undefined);
      const page = items.find((item) => item.type === "web_search" && item.title === "webfetch");
      const symbols = items.find(
        (item) => item.type === "file_search" && item.pattern === "symbols",
      );
      assert.ok(page?.type === "web_search" && symbols?.type === "file_search");
      for (const text of [page.results?.[0]?.snippet, symbols.results?.[0]?.preview]) {
        assert.ok(text && text.length <= 8_000);
        assert.match(text, /^🌲+\n\[Output shortened\]$/u);
      }
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("presents OpenCode MCP calls without treating remote tools as local edits", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const nativeSessionId = "native-opencode-mcp";
      let statusReads = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("mcp-presentation", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: nativeSessionId, time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
        },
        mcp: {
          status: async () => {
            statusReads++;
            return {
              data: {
                "my.server_with_underscores": { status: "connected" },
                ambiguous: { status: "connected" },
                ambiguous_server: { status: "connected" },
                code: { status: "connected" },
                apply: { status: "connected" },
              },
            };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      for (const status of ["running", "completed", "error"] as const) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "mcp-part",
                sessionID: nativeSessionId,
                messageID: "mcp-assistant",
                type: "tool",
                callID: "mcp-call",
                tool: "my_server_with_underscores_edit_document",
                state: {
                  status,
                  input: { document: "remote-doc" },
                  title: "Edit remote document",
                  metadata: {},
                  output: "saved",
                  error: "failed",
                  attachments: [
                    {
                      id: "picture",
                      sessionID: nativeSessionId,
                      messageID: "mcp-assistant",
                      type: "file",
                      mime: "image/png",
                      url: "data:image/png;base64,c2hvdA==",
                    },
                  ],
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: nativeSessionId,
            part: {
              id: "ambiguous-part",
              sessionID: nativeSessionId,
              messageID: "mcp-assistant",
              type: "tool",
              callID: "ambiguous-call",
              tool: "ambiguous_server_edit_document",
              state: {
                status: "completed",
                input: {},
                title: "Ambiguous tool",
                metadata: {},
                output: "",
                time: { start: 1, end: 2 },
              },
            },
          },
        }),
      );
      for (const tool of ["code_search", "apply_patch"]) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: `native-${tool}`,
                sessionID: nativeSessionId,
                messageID: "mcp-assistant",
                type: "tool",
                callID: `native-${tool}`,
                tool,
                state: {
                  status: "completed",
                  input: { query: "needle", filePath: "local.ts" },
                  title: `Native ${tool}`,
                  metadata: {},
                  output: "done",
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.compacted",
          properties: { sessionID: nativeSessionId },
        }),
      );
      const allItems = (yield* Fiber.join(received)).flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.equal(
        allItems.find((item) => item.title === "Native code_search")?.type,
        "web_search",
      );
      assert.equal(
        allItems.find((item) => item.title === "Native apply_patch")?.type,
        "file_change",
      );
      const items = allItems.filter((item) => item.type === "dynamic_tool");
      assert.deepEqual(
        items.slice(0, 3).map((item) => item.status),
        ["running", "completed", "failed"],
      );
      assert.deepEqual(
        items.slice(0, 3).map((item) => item.title),
        ["Edit remote document", "Edit remote document", "edit document"],
      );
      for (const item of items.slice(0, 3)) {
        assert.deepEqual(item.toolSource, {
          key: "mcp:my.server_with_underscores",
          name: "my.server with underscores",
          kind: "integration",
        });
        assert.deepEqual(item.input, { document: "remote-doc" });
      }
      // A finished tool's picture is kept beside its text, where the chat shows it.
      assert.deepEqual(items[1]?.output, {
        content: [
          { type: "text", text: "saved" },
          { type: "image", mimeType: "image/png", data: "c2hvdA==" },
        ],
      });
      assert.equal(items[3]?.toolName, "ambiguous_server_edit_document");
      assert.isUndefined(items[3]?.toolSource);
      assert.equal(statusReads, 1);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each(["failure", "timeout"] as const)("retries MCP status after %s", (failure) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const called = promiseGate<void>();
      const sessionId = `mcp-status-${failure}`;
      let statusReads = 0;
      let signal: AbortSignal | undefined;
      const harness = yield* makeOpenCodeRuntimeHarness(sessionId, sessionId, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
        },
        mcp: {
          status: async (_input: unknown, options: { signal?: AbortSignal }) => {
            statusReads++;
            if (statusReads === 1) {
              signal = options?.signal;
              called.resolve();
              if (failure === "timeout") return new Promise(() => {});
              throw new Error("MCP status unavailable");
            }
            return { data: { weather: { status: "connected" } } };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      for (const status of ["running", "completed"] as const) {
        const emitted = yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: sessionId,
              part: {
                id: "weather-part",
                sessionID: sessionId,
                messageID: "weather-message",
                type: "tool",
                callID: "weather-call",
                tool: "weather_edit_document",
                state: {
                  status,
                  input: { document: "remote-doc" },
                  title: "Edit remote document",
                  metadata: {},
                  output: "saved",
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        ).pipe(Effect.forkScoped);
        if (status === "running" && failure === "timeout") {
          yield* Effect.promise(() => called.promise);
          yield* TestClock.adjust("1 second");
        }
        yield* Fiber.join(emitted);
      }
      yield* Effect.promise(() =>
        nativeEvents.push({ type: "session.compacted", properties: { sessionID: sessionId } }),
      );
      const completed = (yield* Fiber.join(received)).find(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.status === "completed",
      );
      assert.equal(statusReads, 2);
      assert.equal(
        completed?.type === "turn_item.updated" && completed.turnItem.title,
        "Edit remote document",
      );
      assert.deepEqual(completed?.type === "turn_item.updated" && completed.turnItem.toolSource, {
        key: "mcp:weather",
        name: "weather",
        kind: "integration",
      });
      if (failure === "timeout") assert.isTrue(signal?.aborted);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  // After a restart the adapter no longer holds the child, so its earlier turns come from OpenCode.
  it.effect.each([
    { case: "in memory", restarted: false },
    { case: "after a restart", restarted: true },
  ])("appends a resumed task child's turn after its earlier turns ($case)", ({ restarted }) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const root = "ses_root";
      const child = "ses_child";
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("resumed-child", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async () => ({
            data: { id: child, parentID: root, permission: [], time: { created: 2, updated: 2 } },
          }),
          update: async () => ({ data: { id: child, parentID: root } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
          // OpenCode may have stored the resume prompt before its event reaches the adapter.
          messages: async () => ({
            data: [
              { info: { id: "msg_child_first", role: "user" }, parts: [] },
              { info: { id: "msg_child_resume", role: "user" }, parts: [] },
            ],
          }),
        },
      });
      yield* harness.startTurn();
      const childTurns = yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.status === "running" &&
            event.providerTurn.providerThreadId.includes(child),
        ),
        Stream.take(restarted ? 1 : 2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const taskPart = (partId: string, status: "running" | "completed", taskId?: string) => ({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: partId,
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: `call_${partId}`,
            state: {
              status,
              input: {
                description: "Explore",
                prompt: "look around",
                subagent_type: "general",
                ...(taskId === undefined ? {} : { task_id: taskId }),
              },
              title: "Explore",
              metadata: { parentSessionId: root, sessionId: child },
              time: { start: 3, ...(status === "completed" ? { end: 4 } : {}) },
              ...(status === "completed" ? { output: "done" } : {}),
            },
          },
        },
      });
      const childPrompt = (id: string, created: number) => ({
        type: "message.updated",
        properties: {
          sessionID: child,
          info: { id, sessionID: child, role: "user", time: { created } },
        },
      });
      const status = (sessionID: string, type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID, status: { type } },
      });

      yield* push({
        type: "message.updated",
        properties: {
          sessionID: root,
          info: { id: promptId, sessionID: root, role: "user", time: { created: 1 } },
        },
      });
      yield* push(status(root, "busy"));
      if (!restarted) {
        yield* push(taskPart("prt_task_first", "running"));
        yield* push(childPrompt("msg_child_first", 3));
        yield* push(status(child, "busy"));
        yield* push(status(child, "idle"));
        yield* push({ type: "session.idle", properties: { sessionID: child } });
        yield* push(taskPart("prt_task_first", "completed"));
      }
      // The lead resumes the same child session by passing its task_id.
      yield* push(taskPart("prt_task_resume", "running", child));
      yield* push(childPrompt("msg_child_resume", 5));
      yield* push(status(child, "busy"));

      const turns = Array.from(yield* Fiber.join(childTurns)).flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn] : [],
      );
      assert.equal(new Set(turns.map((turn) => turn.providerThreadId)).size, 1);
      assert.deepEqual(
        turns.map((turn) => turn.ordinal),
        restarted ? [2] : [1, 2],
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("resumes a child written before the marker within a raised policy", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const root = "ses_legacy_root";
      const child = "ses_legacy_child";
      const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
      // Written by a T3 without the marker while the thread was supervised; then T3 restarted.
      const nativePermissions = new Map<string, ReturnType<typeof openCodePermissionRules>>([
        [
          child,
          [
            ...openCodePermissionRules(supervised),
            taskDeny,
            { permission: "webfetch", pattern: "*", action: "deny" },
          ],
        ],
      ]);
      const harness = yield* makeOpenCodeRuntimeHarness("legacy-child", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: "/workspace",
              ...(sessionID === child ? { parentID: root } : {}),
              permission: nativePermissions.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          // OpenCode appends the rules of an update to the session's stored rules.
          update: async (input: {
            sessionID: string;
            permission: ReturnType<typeof openCodePermissionRules>;
          }) => {
            nativePermissions.set(input.sessionID, [
              ...(nativePermissions.get(input.sessionID) ?? []),
              ...input.permission,
            ]);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });

      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      yield* push({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: "prt_task_resume",
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task_resume",
            state: {
              status: "running",
              input: {
                description: "Explore",
                prompt: "continue",
                subagent_type: "general",
                task_id: child,
              },
              title: "Explore",
              metadata: { parentSessionId: root, sessionId: child },
              time: { start: 3 },
            },
          },
        },
      });
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      const rules = nativePermissions.get(child)!;
      // The child itself had an extra deny identical to one inherited from the old mode.
      assert.equal(permissionAction(rules, "webfetch"), "deny");
      assert.equal(permissionAction(rules, "read"), "allow");
      assert.equal(permissionAction(rules, "bash"), "allow");
      assert.equal(permissionAction(rules, "task"), "deny");

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.equal(permissionAction(nativePermissions.get(child)!, "bash"), "ask");
      assert.equal(permissionAction(nativePermissions.get(child)!, "task"), "deny");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
    ),
  );

  it.effect("applies a changed runtime policy to existing subagent sessions", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const updates: Array<{
        sessionID: string;
        permission: ReturnType<typeof openCodePermissionRules>;
      }> = [];
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const root = "ses_root";
      const child = "ses_child";
      const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
      const nativePermissions = new Map<string, (typeof updates)[number]["permission"]>([
        [root, openCodePermissionRules(fullAccess)],
        [child, [taskDeny]],
      ]);
      let failNextChildUpdate = false;
      const harness = yield* makeOpenCodeRuntimeHarness("child-policy-change", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              ...(sessionID === child ? { parentID: root } : {}),
              permission: nativePermissions.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: (typeof updates)[number]) => {
            if (input.sessionID === child && failNextChildUpdate) {
              failNextChildUpdate = false;
              throw new Error("child update failed");
            }
            updates.push(input);
            nativePermissions.set(input.sessionID, input.permission);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });

      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      yield* push({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: "prt_task",
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task",
            state: {
              status: "running",
              input: { description: "Explore", prompt: "look around", subagent_type: "general" },
              title: "Explore",
              metadata: { parentSessionId: root, sessionId: child },
              time: { start: 3 },
            },
          },
        },
      });
      const childUpdates = () => updates.filter((update) => update.sessionID === child);
      assert.equal(permissionAction(childUpdates().at(-1)!.permission, "bash"), "allow");

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      const childRules = childUpdates().at(-1)!.permission;
      assert.equal(childUpdates().length, 2);
      assert.equal(permissionAction(childRules, "bash"), "ask");
      assert.equal(permissionAction(childRules, "task"), "deny");
      assert.deepStrictEqual(
        childRules,
        openCodeChildPermissionRules(openCodePermissionRules(supervised), [taskDeny]),
      );

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      assert.equal(permissionAction(nativePermissions.get(child)!, "bash"), "allow");

      failNextChildUpdate = true;
      const failed = yield* Effect.exit(
        harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          runtimePolicy: supervised,
        }),
      );
      assert.isTrue(Exit.isFailure(failed));
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.equal(permissionAction(nativePermissions.get(child)!, "bash"), "ask");
      assert.equal(permissionAction(nativePermissions.get(child)!, "task"), "deny");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("applies a changed runtime policy to the session on resume and turn start", () =>
    Effect.gen(function* () {
      const updates: Array<{ sessionID: string; permission: unknown }> = [];
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const harness = yield* makeOpenCodeRuntimeHarness("policy-change", "root", {
        event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
        session: {
          create: async (input: { permission: unknown }) => ({
            data: {
              id: "root",
              permission: input.permission,
              time: { created: 1, updated: 1 },
            },
          }),
          get: async () => ({
            data: {
              id: "root",
              permission: openCodePermissionRules(fullAccess),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: { sessionID: string; permission: unknown }) => {
            updates.push(input);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      assert.deepStrictEqual(updates, []);

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.deepStrictEqual(updates, [
        { sessionID: "root", permission: openCodePermissionRules(supervised) },
      ]);

      yield* setUserTools(harness.threadId, { disabledSkills: ["publish"] });
      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      assert.deepStrictEqual(updates.slice(1), [
        { sessionID: "root", permission: openCodePermissionRules(fullAccess, ["publish"]) },
      ]);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("admits a native command on its user receipt before generation completes", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const release = promiseGate<void>();
      const calls = yield* Queue.unbounded<{
        messageID: string;
        command: string;
        arguments: string;
        model: string;
      }>();
      let promptCalls = 0;
      const sessionId = "native-command";
      const harness = yield* makeOpenCodeRuntimeHarness("native-command", sessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        command: { list: async () => ({ data: [{ name: "git/review" }] }) },
        session: {
          create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          command: async (input: {
            messageID: string;
            command: string;
            arguments: string;
            model: string;
          }) => {
            Queue.offerUnsafe(calls, input);
            await release.promise;
            return { data: true };
          },
          promptAsync: async () => {
            promptCalls++;
            return { data: true };
          },
        },
      });
      const start = yield* harness.startTurn("/git/review staged changes").pipe(Effect.forkScoped);
      const call = yield* Queue.take(calls);
      assert.equal(call.command, "git/review");
      assert.equal(call.arguments, "staged changes");
      assert.equal(call.model, "anthropic/claude-sonnet");
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: sessionId,
            info: {
              id: call.messageID,
              sessionID: sessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      yield* Fiber.join(start);
      assert.equal(promptCalls, 0);
      release.resolve();
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("marks a root prompt stopped during command discovery as dropped", () =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const lookupStarted = promiseGate<void>();
      const finishLookup = promiseGate<void>();
      let sent = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("unsent-stop", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        command: {
          list: async () => {
            lookupStarted.resolve();
            await finishLookup.promise;
            return { data: [] };
          },
        },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => {
            sent += 1;
            return { data: true };
          },
          children: async () => ({ data: [] }),
          abort: async () => {
            await events.push({
              type: "session.status",
              properties: { sessionID: "root", status: { type: "idle" } },
            });
            return { data: true };
          },
        },
      });
      const started = yield* harness.startTurn("/skill").pipe(Effect.forkScoped);
      yield* Effect.promise(() => lookupStarted.promise);
      const running = yield* harness.awaitTurn("running");
      const stopped = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId: running.id })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      finishLookup.resolve();
      yield* Fiber.join(stopped);
      yield* Fiber.join(started);
      const turn = yield* harness.awaitTurn("interrupted");
      assert.deepEqual(
        { sent, promptDropped: turn.promptDropped },
        { sent: 0, promptDropped: true },
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("prompts a session bound to the thread's cwd after a worktree handoff", () =>
    Effect.gen(function* () {
      // OpenCode 1.x runs a session in the directory it was created in and publishes its
      // events on that directory's /event stream, not the one the adapter subscribed to.
      const directories = new Map<string, string>();
      const prompted: string[] = [];
      let created = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("worktree-handoff", "root", {
        event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
        session: {
          create: async () => {
            // The first session predates the handoff and lives in the repository root.
            const id = created++ === 0 ? "root" : `ses_worktree_${created}`;
            directories.set(id, id === "root" ? "/repo" : "/workspace");
            return {
              data: { id, directory: directories.get(id), time: { created: 1, updated: 1 } },
            };
          },
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: directories.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: { sessionID: string }) => ({
            data: { id: input.sessionID, time: { created: 1, updated: 2 } },
          }),
          promptAsync: async ({ sessionID }: { sessionID: string }) => {
            prompted.push(sessionID);
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        path: { get: async () => ({ data: { directory: "/workspace" } }) },
        client: {
          post: async (input: {
            url: string;
            body: { sessionID: string; destination: { directory: string } };
          }) => {
            assert.equal(input.url, "/experimental/control-plane/move-session");
            directories.set(input.body.sessionID, input.body.destination.directory);
            return { data: undefined };
          },
        },
      });
      assert.equal(directories.get("root"), "/repo");

      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: harness.policy,
      });
      yield* harness.startTurn("continue in the worktree", resumed);

      assert.equal(prompted.length, 1);
      assert.equal(directories.get(prompted[0]!), harness.policy.cwd);
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("sends unadvertised slash commands as ordinary prompts", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const prompts: unknown[] = [];
      const harness = yield* makeOpenCodeRuntimeHarness("unknown-command", "unknown-command", {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        command: { list: async () => ({ data: [{ name: "review" }] }) },
        session: {
          create: async () => ({
            data: { id: "unknown-command", time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (input: { parts: unknown }) => {
            prompts.push(input.parts);
            return { data: true };
          },
        },
      });
      yield* harness.startTurn("/unknown words");
      assert.deepEqual(prompts, [[{ type: "text", text: "/unknown words" }]]);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("keeps an admitted native command running when its HTTP request times out", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const commandCalled = promiseGate<string>();
      let rejectCommand!: (cause: unknown) => void;
      const commandResponse = new Promise<never>((_, reject) => {
        rejectCommand = reject;
      });
      const sessionId = "native-command-timeout";
      const harness = yield* makeOpenCodeRuntimeHarness("native-command-timeout", sessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        command: { list: async () => ({ data: [{ name: "review" }] }) },
        session: {
          create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          command: (input: { messageID: string }) => {
            commandCalled.resolve(input.messageID);
            return commandResponse;
          },
        },
      });
      const start = yield* harness.startTurn("/review staged changes").pipe(Effect.forkScoped);
      const messageID = yield* Effect.promise(() => commandCalled.promise);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: sessionId,
            info: {
              id: messageID,
              sessionID: sessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      yield* Fiber.join(start);
      const terminal = yield* harness.runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );

      // Node's fetch gives up on a command still running in OpenCode after 300 s.
      rejectCommand(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("Headers Timeout Error"), {
            name: "HeadersTimeoutError",
            code: "UND_ERR_HEADERS_TIMEOUT",
          }),
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: sessionId, status: { type: "busy" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({ type: "session.idle", properties: { sessionID: sessionId } }),
      );

      const [event] = yield* Fiber.join(terminal);
      assert.equal(
        event?.type === "turn.terminal" ? event.status : undefined,
        "completed",
        "a command admitted by its user receipt must not fail when its HTTP request times out",
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("stores no running usage once background compaction is off at the turn's end", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let promptId = "";
      const enabled = yield* Ref.make(true);
      const harness = yield* makeOpenCodeRuntimeHarness(
        "usage-running",
        "root",
        {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          provider: {
            list: async () => ({
              data: {
                all: [
                  {
                    id: "anthropic",
                    models: { "claude-sonnet": { limit: { context: 200_000, output: 8_000 } } },
                  },
                ],
              },
            }),
          },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        },
        undefined,
        { backgroundCompaction: Ref.get(enabled) },
      );
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: "root",
          info: { id: promptId, role: "user", time: { created: 1 } },
        },
      });
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: "root",
          info: { id: "assistant", role: "assistant", time: { created: 1 }, parentID: promptId },
        },
      });
      yield* push({
        type: "message.part.updated",
        properties: {
          part: {
            type: "step-finish",
            id: "one",
            sessionID: "root",
            messageID: "assistant",
            reason: "stop",
            cost: 0.01,
            tokens: { input: 150_000, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      });
      // OpenCode compacts mid-turn, then the setting is turned off before the turn ends.
      yield* push({ type: "session.compacted", properties: { sessionID: "root" } });
      yield* Ref.set(enabled, false);
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "busy" } },
      });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "idle" } },
      });
      const events = yield* Fiber.join(received);
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.status === "running" &&
            event.providerTurn.tokenUsage !== undefined,
        ),
      );
      const completed = events.findLast((event) => event.type === "provider_turn.updated");
      assert.equal(completed?.providerTurn.status, "completed");
      assert.isUndefined(completed?.providerTurn.tokenUsage);
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  // OpenCode 1.18.18 reports a context overflow as session.error, then auto-compacts and continues.
  it.effect("keeps a turn running through a context overflow that OpenCode auto-compacts", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("context-overflow", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const status = (type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID: "root", status: { type } },
      });
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { id: promptId, role: "user", time: { created: 1 } },
          },
        }),
      );
      yield* Effect.promise(() => nativeEvents.push(status("busy")));
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: {
              name: "ContextOverflowError",
              data: {
                message:
                  "This model's maximum context length is 131070 tokens. However, your messages resulted in 140049 tokens.",
              },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({ type: "session.compacted", properties: { sessionID: "root" } }),
      );
      yield* Effect.promise(() => nativeEvents.push(status("busy")));
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id: "post-compaction-text",
              sessionID: "root",
              messageID: "post-compaction-assistant",
              type: "text",
              text: "Post-compaction step",
              time: { start: 2 },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: {
              id: "post-compaction-assistant",
              sessionID: "root",
              role: "assistant",
              time: { created: 2, completed: 3 },
              parentID: promptId,
            },
          },
        }),
      );
      yield* Effect.promise(() => nativeEvents.push(status("idle")));

      const events = Array.from(yield* Fiber.join(received));
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "completed");
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Post-compaction step",
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("fails an explicit compaction that OpenCode reports as a context overflow", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("compact-overflow", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          summarize: async () => {
            await nativeEvents.push({
              type: "session.error",
              properties: {
                sessionID: "root",
                error: {
                  name: "ContextOverflowError",
                  data: { message: "This model's maximum context length is 131070 tokens." },
                },
              },
            });
            return { data: true };
          },
        },
      });
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* harness.startTurn("/compact");

      const events = Array.from(yield* Fiber.join(received));
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      assert.equal(
        terminal?.failure?.message,
        "This model's maximum context length is 131070 tokens.",
      );
      assert.isFalse(
        events.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each(["pending", "timed out"] as const)(
    "Stop reaches a %s compaction and the next prompt uses the same session",
    (request) =>
      Effect.gen(function* () {
        const events = asyncEventStream();
        const started = promiseGate<void>();
        const reply = promiseGate<{ data: boolean }>();
        const sessions: string[] = [];
        const harness = yield* makeOpenCodeRuntimeHarness("stop-compact", "root", {
          event: { subscribe: async () => ({ stream: events.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            summarize: async () => {
              started.resolve();
              if (request === "timed out")
                throw new TypeError("fetch failed", {
                  cause: Object.assign(new Error("Headers Timeout Error"), {
                    code: "UND_ERR_HEADERS_TIMEOUT",
                  }),
                });
              return reply.promise;
            },
            abort: async ({ sessionID }: { sessionID: string }) => {
              sessions.push("abort " + sessionID);
              return { data: true };
            },
            children: async () => ({ data: [] }),
            promptAsync: async ({ sessionID }: { sessionID: string }) => {
              sessions.push("prompt " + sessionID);
              return { data: true };
            },
          },
        });
        const received = yield* harness.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        // Stop runs behind the start on the chat's effect lane.
        const admitted = yield* Deferred.make<void>();
        yield* harness
          .startTurn("/compact")
          .pipe(
            Effect.andThen(Deferred.succeed(admitted, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* Effect.promise(() => started.promise);
        const turn = yield* harness.firstTurn;
        assert.isTrue(yield* Deferred.isDone(admitted), "Stop is still waiting behind /compact");
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: turn.id,
        });
        yield* harness.startTurn("Continue");
        reply.resolve({ data: true });
        const stopped = yield* Fiber.join(received);
        assert.deepInclude(stopped.at(-1), {
          type: "turn.terminal",
          status: "interrupted",
          threadDisposition: "reusable",
        });
        assert.deepEqual(
          stopped.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "compaction"
              ? [event.turnItem.status]
              : [],
          ),
          ["interrupted"],
        );
        assert.deepEqual(sessions, ["abort root", "prompt root"]);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect(
    "rejects steering during manual compaction so a second message queues and Stop still aborts the summary",
    () =>
      Effect.gen(function* () {
        const events = asyncEventStream();
        const started = promiseGate<void>();
        const reply = promiseGate<{ data: boolean }>();
        let summarizeAborted = false;
        let promptCalls = 0;
        const harness = yield* makeOpenCodeRuntimeHarness("steer-compact", "root", {
          event: { subscribe: async () => ({ stream: events.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            summarize: async (_params: unknown, opts?: { signal?: AbortSignal }) =>
              new Promise<{ data: boolean }>((resolve, reject) => {
                opts?.signal?.addEventListener("abort", () => {
                  summarizeAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                });
                started.resolve();
                void reply.promise.then(resolve, reject);
              }),
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
            promptAsync: async () => {
              promptCalls += 1;
              return { data: true };
            },
          },
        });
        const received = yield* harness.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* harness.startTurn("/compact");
        yield* Effect.promise(() => started.promise);
        const turn = yield* harness.firstTurn;
        const steerResult = yield* harness.runtime
          .steerTurn({
            threadId: harness.threadId,
            runId: RunId.make("run:steer-compact"),
            providerThread: harness.providerThread,
            providerTurnId: turn.id,
            message: {
              messageId: MessageId.make("steer-during-compact"),
              text: "Second message while compacting",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          })
          .pipe(Effect.result);
        assert.isTrue(steerResult._tag === "Failure");
        if (steerResult._tag === "Failure") {
          assert.equal(steerResult.failure._tag, "ProviderAdapterSteerRunUnsupportedError");
        }
        assert.equal(promptCalls, 0);
        // Stop must still abort the original summarize request cleanly.
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: turn.id,
        });
        assert.isTrue(summarizeAborted);
        // A second Stop rejects cleanly without mutating state.
        const secondStop = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: turn.id,
          })
          .pipe(Effect.result);
        assert.isTrue(secondStop._tag === "Failure");
        reply.resolve({ data: true });
        const stopped = yield* Fiber.join(received);
        assert.deepInclude(stopped.at(-1), {
          type: "turn.terminal",
          status: "interrupted",
          threadDisposition: "reusable",
        });
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect(
    "an immediate compaction failure emits one failed terminal and leaves the session reusable",
    () =>
      Effect.gen(function* () {
        const events = asyncEventStream();
        const harness = yield* makeOpenCodeRuntimeHarness("fail-compact", "root", {
          event: { subscribe: async () => ({ stream: events.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            summarize: async () => {
              throw new Error("compaction failed immediately");
            },
            children: async () => ({ data: [] }),
            promptAsync: async () => ({ data: true }),
          },
        });
        const received = yield* harness.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* harness.startTurn("/compact");
        const items = yield* Fiber.join(received);
        assert.deepInclude(items.at(-1), {
          type: "turn.terminal",
          status: "failed",
          threadDisposition: "reusable",
        });
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each(["event", "response", "history", "failure", "refusal"] as const)(
    "reconnecting before /compact starts waits for the actual %s",
    (ending) =>
      Effect.gen(function* () {
        const events = asyncEventStream();
        const started = promiseGate<void>();
        const reply = promiseGate<{ data: boolean }>();
        let history = compactedCopy("older", 0);
        const harness = yield* makeOpenCodeRuntimeHarness("compact-reconnect", "root", {
          event: { subscribe: async () => ({ stream: events.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            summarize: async () => {
              started.resolve();
              return reply.promise;
            },
            status: async () => ({ data: {} }),
            messages: async () => ({ data: history }),
            children: async () => ({ data: [] }),
          },
          permission: { list: async () => ({ data: [] }) },
          question: { list: async () => ({ data: [] }) },
        });
        const received = yield* harness.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const push = (type: string, fields: object = {}) =>
          Effect.promise(() => events.push({ type, properties: { sessionID: "root", ...fields } }));
        yield* harness.startTurn("/compact");
        yield* Effect.promise(() => started.promise);
        // The event stream reconnects before OpenCode marks this session busy.
        yield* push("server.connected");
        yield* push("session.idle");
        if (ending === "history") {
          yield* push("message.part.updated", {
            part: {
              type: "compaction",
              sessionID: "root",
              id: "part",
              messageID: "new-compaction",
              auto: false,
            },
          });
          history = [
            compactedCopy("new", 0)[0]!,
            nativeAssistant("summary", [{ type: "text", text: "Finished" }], {
              summary: true,
              finish: "stop",
              parentID: "new-compaction",
            }),
          ];
          yield* push("server.connected");
        } else if (ending === "event") {
          yield* push("session.compacted");
          yield* push("session.status", { status: { type: "idle" } });
        } else if (ending === "failure") {
          yield* push("session.error", {
            error: { name: "UnknownError", data: { message: "Summary failed" } },
          });
        } else reply.resolve({ data: ending !== "refusal" });
        const seen = yield* Fiber.join(received);
        const failed = ending === "failure" || ending === "refusal";
        reply.resolve({ data: true });
        assert.deepInclude(seen.at(-1), {
          type: "turn.terminal",
          status: failed ? "failed" : "completed",
        });
        assert.deepEqual(
          seen.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "compaction"
              ? [event.turnItem.status]
              : [],
          ),
          failed ? [] : ["completed"],
        );
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each([
    { lost: "finished while disconnected", saved: "summary", idle: "reconnect", ends: "completed" },
    { lost: "failed while disconnected", saved: "error", idle: "reconnect", ends: "failed" },
    { lost: "went idle without an event", saved: "summary", idle: "live", ends: "completed" },
    { lost: "stopped with nothing saved", saved: "nothing", idle: "live", ends: "failed" },
    { lost: "cannot read how it ended", saved: "unreadable", idle: "live", ends: "failed" },
    { lost: "was idle before the timeout", saved: "summary", idle: "before", ends: "completed" },
  ] as const)("ends /compact without OpenCode's answer: $lost", ({ saved, idle, ends }) =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const started = promiseGate<void>();
      const answer = promiseGate<void>();
      const asked = promiseGate<void>();
      let busy = true;
      let history: ReadonlyArray<unknown> = [];
      const harness = yield* makeOpenCodeRuntimeHarness("compact-lost-answer", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          summarize: async () => {
            started.resolve();
            await answer.promise;
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("Headers Timeout Error"), {
                code: "UND_ERR_HEADERS_TIMEOUT",
              }),
            });
          },
          status: async () => {
            asked.resolve();
            return { data: busy ? { root: { type: "busy" } } : {} };
          },
          messages: async () => {
            if (saved === "unreadable") throw new Error("disk error");
            return { data: history };
          },
          children: async () => ({ data: [] }),
        },
        permission: { list: async () => ({ data: [] }) },
        question: { list: async () => ({ data: [] }) },
      });
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const push = (type: string, fields: object = {}) =>
        Effect.promise(() => events.push({ type, properties: { sessionID: "root", ...fields } }));
      yield* harness.startTurn("/compact");
      yield* Effect.promise(() => started.promise);
      const end = () => {
        busy = false;
        const [request] = compactedCopy("new", 0);
        history =
          saved === "nothing"
            ? [request]
            : [
                request,
                nativeAssistant(
                  "summary",
                  saved === "error" ? [] : [{ type: "text", text: "Finished" }],
                  {
                    summary: true,
                    parentID: "new-compaction",
                    ...(saved === "error"
                      ? { error: { name: "APIError", data: { message: "Model refused" } } }
                      : { finish: "stop" }),
                  },
                ),
              ];
      };
      if (idle === "before") {
        end();
        yield* push("server.connected");
        answer.resolve();
      } else {
        answer.resolve();
        // It is still summarizing when the request times out.
        yield* Effect.promise(() => asked.promise);
        end();
        if (idle === "reconnect") yield* push("server.connected");
        else yield* push("session.status", { status: { type: "idle" } });
      }
      const seen = yield* Fiber.join(received);
      assert.deepInclude(seen.at(-1), { type: "turn.terminal", status: ends });
      assert.deepEqual(
        seen.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem.status]
            : [],
        ),
        ends === "completed" ? ["completed"] : [],
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("reports a failed summary even though OpenCode answers that it compacted", () =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("compact-failed-summary", "root", {
        event: { subscribe: async () => ({ stream: events.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          // OpenCode 1.19.6 answers `true` here too, just before it sends session.error.
          summarize: async () => ({ data: true }),
          messages: async () => ({
            data: [
              compactedCopy("new", 0)[0],
              nativeAssistant("summary", [], {
                summary: true,
                parentID: "new-compaction",
                error: { name: "APIError", data: { message: "Model refused" } },
              }),
            ],
          }),
          children: async () => ({ data: [] }),
        },
      });
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* harness.startTurn("/compact");
      const seen = yield* Fiber.join(received);
      assert.deepInclude(seen.at(-1), { type: "turn.terminal", status: "failed" });
      assert.include(JSON.stringify(seen.at(-1)), "Model refused");
      assert.isFalse(
        seen.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("keeps a compaction running when its HTTP request times out", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const harness = yield* makeOpenCodeRuntimeHarness("compact-timeout", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          // Node's fetch gives up after 300 s; OpenCode answers only once it has compacted.
          summarize: async () => {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("Headers Timeout Error"), {
                name: "HeadersTimeoutError",
                code: "UND_ERR_HEADERS_TIMEOUT",
              }),
            });
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* harness.startTurn("/compact");
      yield* push({ type: "session.compacted", properties: { sessionID: "root" } });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "idle" } },
      });
      const events = yield* Fiber.join(received);
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
      assert.isTrue(
        events.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("compacts with the native summarize API and emits a completed compaction", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const summarizeCalls: Array<unknown> = [];
      let promptCalls = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("compact", "native-opencode-compact", {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: "native-opencode-compact", time: { created: 1, updated: 1 } },
          }),
          summarize: async (input: unknown) => {
            summarizeCalls.push(input);
            return { data: true };
          },
          promptAsync: async () => {
            promptCalls += 1;
            return { data: true };
          },
        },
      });
      yield* harness.startTurn("/compact");
      const events = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(summarizeCalls, [
        {
          sessionID: "native-opencode-compact",
          providerID: "anthropic",
          modelID: "claude-sonnet",
          auto: false,
        },
      ]);
      assert.equal(promptCalls, 0);
      assert.equal(
        events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed",
        ).length,
        1,
      );
      assert.isTrue(
        events.some((event) => event.type === "turn.terminal" && event.status === "completed"),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("prepares a background compaction on a fork while the turn keeps running", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("prepare", {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          { info: { id: "msg-5", role: "assistant", time: { created: 3 } }, parts: [] },
        ],
        copy: compactedCopy("copy", 4),
        duringTurn: true,
      });
      assert.equal(harness.prepared.nativeThreadId, harness.copyId);
      assert.deepEqual(harness.calls.fork, [{ sessionID: harness.sourceId, messageID: "msg-5" }]);
      assert.deepEqual(harness.calls.summarize, [
        { sessionID: harness.copyId, ...NATIVE_MODEL, auto: false },
      ]);
      assert.equal(harness.calls.abort, 0);
      assert.deepEqual(
        harness.calls.promptAsync.map((call) => call.sessionID),
        [harness.sourceId],
      );
      const again = yield* harness.startTurn("again").pipe(Effect.flip);
      assert.instanceOf(again.cause, ProviderAdapter.ProviderAdapterProtocolError);
      assert.include(again.cause.detail, "already has an active turn");

      const continued = [...harness.sessions.get(harness.copyId)!, nativeUser("msg-7", "keep me")];
      harness.sessions.set(harness.copyId, continued);
      yield* harness.runtime.discardPreparedCompaction!(harness.prepared);
      assert.deepEqual(harness.sessions.get(harness.copyId), continued);

      const edited = yield* makeBackgroundCompactionHarness("edited-at-creation", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: compactedCopy("copy", 4).with(0, nativeUser("copy-0", "edited")),
      }).pipe(Effect.flip);
      assert.propertyVal(edited, "detail", "OpenCode's copy does not match the cut");

      const empty = yield* makeBackgroundCompactionHarness("empty-summary", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: [
          ...compactedCopy("copy", 4).slice(0, -1),
          nativeAssistant("summary", [], { summary: true, finish: "stop" }),
        ],
      }).pipe(Effect.flip);
      assert.propertyVal(empty, "detail", "OpenCode did not compact the copy");
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect.each(["streaming", "completed", "edited", "replaced"])(
    "retries a failed abort on close only for our own summary (%s)",
    (outcome) =>
      Effect.gen(function* () {
        let attempts = 0;
        let sessions: Map<string, ReadonlyArray<unknown>> | undefined;
        const copy = [
          ...compactedCopy("copy", 4).slice(0, -1),
          nativeAssistant("summary", [], {
            summary: true,
            parentID: "copy-compaction",
            time: { created: 4 },
          }),
        ];
        yield* Effect.scoped(
          makeBackgroundCompactionHarness("retry", {
            source: BACKGROUND_COMPACTION_SOURCE,
            copy,
            onCopyAbort: (stored, id) => {
              sessions = stored;
              if (++attempts === 1) {
                if (outcome === "edited") stored.set(id, [...copy, nativeUser("new", "keep this")]);
                else {
                  const completed = outcome === "completed";
                  stored.set(id, [
                    ...compactedCopy("copy", 4, completed ? 2 : undefined).slice(0, -1),
                    nativeAssistant("summary", [{ type: "text", text: "new text" }], {
                      summary: true,
                      parentID: "copy-compaction",
                      time: { created: 4, ...(completed ? { completed: 5 } : {}) },
                    }),
                  ]);
                }
                throw new Error("abort failed");
              }
              if (outcome === "replaced") {
                stored.set(id, [
                  ...copy.slice(0, -1),
                  nativeAssistant("replacement", [], {
                    summary: true,
                    parentID: "copy-compaction",
                  }),
                ]);
              }
            },
          }).pipe(Effect.flip),
        );
        const edited = outcome === "edited";
        assert.equal(attempts, edited ? 1 : 2);
        assert.isTrue(sessions?.has("bg-retry"));
        assert.equal(sessions?.has("bg-retry-copy"), edited || outcome === "replaced");
      }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("releases only unused compaction forks before the provider disconnects", () =>
    Effect.gen(function* () {
      for (const action of ["idle", "discard", "apply", "reject", "retry", "edited"]) {
        const harness = yield* Effect.scoped(
          Effect.gen(function* () {
            let failDelete = action === "retry" || action === "edited";
            const h = yield* makeBackgroundCompactionHarness("idle", {
              source: BACKGROUND_COMPACTION_SOURCE,
              copy: compactedCopy("copy", 4),
              sourceRevert: action === "reject",
              onCopyDelete: () => {
                if (!failDelete) return;
                failDelete = false;
                throw new Error("delete failed");
              },
            });
            if (action === "discard") {
              yield* Effect.forkChild(h.runtime.discardPreparedCompaction!(h.prepared), {
                startImmediately: true,
              });
            } else if (failDelete) {
              yield* h.runtime.discardPreparedCompaction!(h.prepared);
              assert.isTrue(h.sessions.has(h.copyId));
              if (action === "edited")
                h.sessions.set(h.copyId, [
                  ...compactedCopy("copy", 4),
                  nativeUser("new", "keep this"),
                ]);
            }
            if (action === "apply" || action === "reject" || action === "retry") {
              const moved = yield* h.runtime.applyPreparedCompaction!({
                providerThread: h.providerThread,
                prepared: h.prepared,
                modelSelection: h.modelSelection,
              });
              if (action === "apply") assert.equal(moved?.nativeThreadRef?.nativeId, h.copyId);
              else assert.isNull(moved);
            }
            return h;
          }),
        );
        assert.isTrue(harness.sessions.has(harness.sourceId));
        assert.equal(
          harness.sessions.has(harness.copyId),
          action === "apply" || action === "edited",
        );
      }
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("moves the thread to the compacted copy with the work done since the cut", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("apply", {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          nativeAssistant("msg-5", [
            {
              type: "tool",
              tool: "bash",
              callID: "call-1",
              state: {
                status: "completed",
                input: { command: "echo TAIL" },
                output: "TAIL-OUTPUT",
                title: "echo",
                metadata: {},
                time: { start: 1, end: 2 },
              },
            },
          ]),
          nativeAssistant("msg-6", [{ type: "text", text: "The tests print TAIL-OUTPUT." }]),
        ],
        copy: compactedCopy("copy", 4),
      });

      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });

      assert.equal(moved?.id, harness.providerThread.id);
      assert.equal(moved?.nativeThreadRef?.nativeId, harness.copyId);
      assert.equal(harness.calls.prompt.length, 1);
      const [tail] = harness.calls.prompt;
      assert.deepInclude(tail, {
        sessionID: harness.copyId,
        model: NATIVE_MODEL,
        agent: "build",
        noReply: true,
      });
      const [part] = (tail?.["parts"] ?? []) as ReadonlyArray<{
        synthetic?: boolean;
        text: string;
        metadata?: unknown;
      }>;
      assert.isTrue(part?.synthetic);
      assert.include(part?.text ?? "", 'Assistant called bash with {"command":"echo TAIL"}');
      assert.include(part?.text ?? "", "bash returned: TAIL-OUTPUT");
      assert.include(part?.text ?? "", "Assistant: The tests print TAIL-OUTPUT.");
      assert.notInclude(part?.text ?? "", "running them");

      // A late status from the original session must not switch the thread back.
      for (const sessionID of [harness.sourceId, harness.copyId]) {
        yield* Effect.promise(() =>
          harness.nativeEvents.push({
            type: "session.status",
            properties: { sessionID, status: { type: "busy" } },
          }),
        );
      }
      const active = yield* harness.events.pipe(
        Stream.filter((event) => event.type === "provider_thread.updated"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(active.providerThread.nativeThreadRef?.nativeId, harness.copyId);

      // Turns from before the switch name the source's messages; it still holds them uncompacted.
      const turns = [
        providerTurn({ id: "turn-1", ordinal: 1, nativeId: "msg-1" }),
        providerTurn({ id: "turn-2", ordinal: 2, nativeId: "msg-3" }),
      ];
      const original = harness.sessions.get(harness.sourceId)!;
      harness.sessions.set(harness.sourceId, [...original, nativeUser("later", "more work")]);
      const rewound = yield* harness.runtime.rollbackThread({
        providerThread: moved!,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("bg-rewind"),
          appRunOrdinal: 1,
          providerTurn: turns[0]!,
        },
        providerThreadTurns: turns,
      });
      const forked = yield* harness.runtime.forkThread({
        sourceProviderThread: moved!,
        sourceProviderTurns: turns,
        providerTurnId: turns[0]!.id,
        targetThreadId: ThreadId.make("thread-opencode-bg-fork"),
      });
      assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, `${harness.sourceId}-fork-1`);
      assert.equal(forked.nativeThreadRef?.nativeId, `${harness.sourceId}-fork-2`);
      const lost = yield* harness.runtime
        .forkThread({
          sourceProviderThread: moved!,
          sourceProviderTurns: [
            ...turns,
            providerTurn({ id: "turn-3", ordinal: 3, nativeId: "msg-gone" }),
          ],
          providerTurnId: turns[1]!.id,
          targetThreadId: ThreadId.make("thread-opencode-bg-lost"),
        })
        .pipe(Effect.flip);
      assert.equal(lost._tag, "ProviderAdapterForkThreadError");
      assert.deepEqual(harness.calls.fork, [
        { sessionID: harness.sourceId, messageID: "msg-3" },
        { sessionID: harness.sourceId, messageID: "msg-3" },
      ]);

      harness.sessions.set(harness.sourceId, original.with(0, nativeUser("msg-1", "edited")));
      const stale = yield* harness.runtime
        .forkThread({
          sourceProviderThread: moved!,
          sourceProviderTurns: turns,
          providerTurnId: turns[0]!.id,
          targetThreadId: ThreadId.make("thread-opencode-bg-edited"),
        })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "ProviderAdapterForkThreadError");
      harness.sessions.set(harness.sourceId, original);

      // Nine switches later the first source still holds the turn's boundary.
      let head = harness.copyId;
      for (let switches = 2; switches <= 9; switches += 1) {
        const next = `${harness.copyId}-${switches}`;
        const messages = harness.sessions.get(head)!;
        const snapshot = yield* Effect.promise(async () =>
          Hex.encode(
            new Uint8Array(
              await globalThis.crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(encodeUnknownJson(messages)),
              ),
            ),
          ),
        );
        const source = { id: head, count: messages.length, snapshot };
        harness.sessions.set(next, [
          {
            info: { id: `${next}-tail`, role: "user", time: { created: 5 } },
            parts: [
              {
                type: "text",
                text: "since",
                synthetic: true,
                metadata: { t3CompactedFrom: source },
              },
            ],
          },
        ]);
        head = next;
      }
      yield* harness.runtime.forkThread({
        sourceProviderThread: {
          ...moved!,
          nativeThreadRef: { ...moved!.nativeThreadRef!, nativeId: head },
        },
        sourceProviderTurns: turns,
        providerTurnId: turns[0]!.id,
        targetThreadId: ThreadId.make("thread-opencode-bg-deep"),
      });
      assert.deepEqual(harness.calls.fork.at(-1), {
        sessionID: harness.sourceId,
        messageID: "msg-3",
      });

      yield* harness.startTurn("next", moved!);
      assert.deepEqual(
        harness.calls.promptAsync.map((call) => call.sessionID),
        [harness.copyId],
      );
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("forgets an applied copy that turn start did not commit", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("uncommitted", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: compactedCopy("copy", 4),
      });
      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });
      assert.equal(moved?.nativeThreadRef?.nativeId, harness.copyId);
      assert.isDefined(yield* harness.runtime.compactionThreshold!(harness.copyId));

      yield* harness.runtime.discardPreparedCompaction!(harness.prepared);

      assert.isFalse(harness.sessions.has(harness.copyId));
      assert.isUndefined(yield* harness.runtime.compactionThreshold!(harness.copyId));
      yield* harness.startTurn("next");
      assert.deepEqual(
        harness.calls.promptAsync.map((call) => call.sessionID),
        [harness.sourceId],
      );
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect.each([
    "gains a message",
    "rewrites a message",
    "rewinds",
    "rewrites the tail",
    "drops the metadata",
  ] as const)(
    "keeps the source when a client or plugin %s while the copy is being written",
    (change) =>
      Effect.gen(function* () {
        const tailMessage = nativeAssistant("msg-5", [{ type: "text", text: "first answer" }]);
        const source = [...BACKGROUND_COMPACTION_SOURCE, tailMessage];
        let changeSession = () => {};
        const fixture = {
          source,
          copy: compactedCopy("copy", 4),
          sourceRevert: false,
          onPrompt: async (_events: unknown, part: { text: string; metadata?: unknown }) => {
            if (change === "rewrites the tail") part.text = "edited";
            else if (change === "drops the metadata") delete part.metadata;
            else changeSession();
          },
        };
        const harness = yield* makeBackgroundCompactionHarness(
          `late-${change.replaceAll(" ", "-")}`,
          fixture,
        );
        changeSession = () => {
          if (change === "rewinds") fixture.sourceRevert = true;
          else
            harness.sessions.set(
              harness.sourceId,
              change === "gains a message"
                ? [...source, nativeUser("msg-6", "one more thing")]
                : [
                    ...BACKGROUND_COMPACTION_SOURCE,
                    { ...tailMessage, parts: [{ type: "text", text: "rewritten answer" }] },
                  ],
            );
        };

        const moved = yield* harness.runtime.applyPreparedCompaction!({
          providerThread: harness.providerThread,
          prepared: harness.prepared,
          modelSelection: harness.modelSelection,
        });

        assert.equal(harness.calls.prompt.length, 1);
        assert.isNull(moved);
      }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("keeps the source when its work arrives while the copy is being written", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("late-wake", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: compactedCopy("copy", 4),
        onPrompt: (events) =>
          events.push({
            type: "message.updated",
            properties: {
              sessionID: "bg-late-wake",
              info: {
                id: "msg-late",
                sessionID: "bg-late-wake",
                role: "user",
                time: { created: 5 },
              },
            },
          }),
      });

      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });

      assert.isNull(moved);
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect.each([
    ["the source has a pending revert", { sourceRevert: true }],
    ["the cut is gone from the source", { source: BACKGROUND_COMPACTION_SOURCE.slice(0, 3) }],
    [
      "an earlier message was edited in place",
      { source: BACKGROUND_COMPACTION_SOURCE.with(2, nativeUser("msg-3", "cancel the tests")) },
    ],
    [
      "the tail contains an attachment",
      {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          nativeAssistant("msg-5", [
            { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" },
          ]),
        ],
      },
    ],
    [
      "the source compacted itself",
      { source: [...BACKGROUND_COMPACTION_SOURCE, ...compactedCopy("source", 0)] },
    ],
    [
      "the thread changed model since the cut",
      {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          nativeUser("msg-5", "go on", { providerID: "anthropic", modelID: "claude-opus" }),
        ],
      },
    ],
    [
      "the copy was edited",
      { changedCopy: compactedCopy("copy", 4).with(0, nativeUser("copy-0", "edited")) },
    ],
    ["a turn runs on the source", { startTurn: true }],
    ["the copy has a child session", { copyHasChild: true }],
    ["the copy keeps an attachment", { copy: compactedCopy("copy", 4, 0) }],
    // The summary and empty tail fit under 45 tokens. The retained turns do not.
    [
      "the copy's kept turns leave no room",
      { copy: compactedCopy("copy", 4, 2), limit: { context: 55, output: 10 } },
    ],
    ["OpenCode cannot say where it compacts", { limit: null }],
  ] as const)("keeps the source when %s", ([, override]) =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("stale", {
        source: "source" in override ? override.source : BACKGROUND_COMPACTION_SOURCE,
        copy: "copy" in override ? override.copy : compactedCopy("copy", 4),
        sourceRevert: "sourceRevert" in override,
        copyHasChild: "copyHasChild" in override,
        ...("limit" in override ? { limit: override.limit } : {}),
      });
      if ("changedCopy" in override) harness.sessions.set(harness.copyId, override.changedCopy);
      if ("startTurn" in override) yield* harness.startTurn("still working");

      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });

      if ("copyHasChild" in override) {
        yield* harness.runtime.discardPreparedCompaction!(harness.prepared);
        assert.isTrue(harness.sessions.has(harness.copyId));
      }
      assert.isNull(moved);
      assert.deepEqual(harness.calls.prompt, []);
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("ends a turn on the provider thread it started on", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness(
        "forked-row",
        "native-opencode-forked-row",
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: { id: "native-opencode-forked-row", time: { created: 1, updated: 1 } },
            }),
            summarize: async () => ({ data: true }),
          },
        },
      );
      // A forked run starts on its own row for the same native session, while
      // the adapter tracks the session under the id it minted.
      const forkedRow = {
        ...harness.providerThread,
        id: ProviderThreadId.make("provider-thread:opencode-test:forked-run-row"),
      };
      yield* harness.startTurn("/compact", forkedRow);
      const terminal = yield* harness.runtime.events.pipe(
        Stream.filter(
          (event): event is Extract<typeof event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.runHead,
      );
      assert.equal(Option.getOrUndefined(terminal)?.providerThreadId, forkedRow.id);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("does not restore messages beyond OpenCode's persisted revert boundary", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const nativeSessionId = "native-opencode-reverted-snapshot";
      const messages = [
        {
          info: {
            id: "user-kept",
            sessionID: nativeSessionId,
            role: "user",
            time: { created: 1 },
          },
          parts: [{ type: "text", text: "keep this prompt" }],
        },
        {
          info: {
            id: "assistant-kept",
            sessionID: nativeSessionId,
            role: "assistant",
            time: { created: 2, completed: 3 },
          },
          parts: [{ type: "text", text: "keep this answer" }],
        },
        {
          info: {
            id: "user-reverted",
            sessionID: nativeSessionId,
            role: "user",
            time: { created: 4 },
          },
          parts: [{ type: "text", text: "remove this prompt" }],
        },
        {
          info: {
            id: "assistant-reverted",
            sessionID: nativeSessionId,
            role: "assistant",
            time: { created: 5, completed: 6 },
          },
          parts: [{ type: "text", text: "remove this answer" }],
        },
      ];
      const harness = yield* makeOpenCodeRuntimeHarness("reverted-snapshot", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), {
              once: true,
            });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: {
              id: nativeSessionId,
              time: { created: 1, updated: 6 },
              revert: { messageID: "user-reverted" },
            },
          }),
          messages: async () => ({ data: messages }),
        },
      });

      const snapshot = yield* harness.runtime.readThreadSnapshot({
        providerThread: harness.providerThread,
      });

      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["keep this prompt", "keep this answer"],
      );
      const providerPayload = snapshot.providerPayload as ReadonlyArray<{
        readonly info: { readonly id: string };
      }>;
      assert.deepEqual(
        providerPayload.map((entry) => entry.info.id),
        ["user-kept", "assistant-kept"],
      );
      assert.equal(snapshot.providerThread.nativeConversationHeadRef?.nativeId, "user-kept");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("keeps a newly admitted prompt alive across stale idle and delayed busy evidence", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const prompt = promiseGate<void>();
      const promptStarted = promiseGate<void>();
      const steerPrompt = promiseGate<void>();
      const steerPromptStarted = promiseGate<void>();
      const stopPromptStarted = promiseGate<void>();
      const statusCalled = promiseGate<void>();
      const steerStatusCalled = promiseGate<void>();
      const abortCalled = promiseGate<void>();
      let status: "idle" | "busy" = "busy";
      let promptCalls = 0;
      let statusCalls = 0;
      const promptInputs: Array<{ readonly messageID?: string }> = [];
      const client = {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: "native-opencode-race", time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: { id: "native-opencode-race", time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (
            input: { readonly messageID?: string },
            options?: { readonly signal?: AbortSignal },
          ) => {
            promptInputs.push(input);
            promptCalls += 1;
            if (promptCalls === 1) {
              promptStarted.resolve();
              await prompt.promise;
            } else if (promptCalls === 2) {
              steerPromptStarted.resolve();
              await steerPrompt.promise;
            } else {
              stopPromptStarted.resolve();
              await new Promise<void>((_resolve, reject) =>
                options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), {
                  once: true,
                }),
              );
            }
            return { data: true };
          },
          status: async () => ({
            data: (() => {
              statusCalls += 1;
              if (statusCalls === 1) statusCalled.resolve();
              else steerStatusCalled.resolve();
              return { "native-opencode-race": { type: status } };
            })(),
          }),
          messages: async () => ({ data: [] }),
          children: async () => ({ data: [] }),
          abort: async () => {
            abortCalled.resolve();
            return { data: true };
          },
        },
        mcp: { add: async () => ({ data: true }) },
      };
      const adapter = yield* makeOpenCodeAdapterV2({
        instanceId: ProviderInstanceId.make("opencode-test"),
        settings: OPEN_CODE_TEST_SETTINGS,
        environment: {},
      }).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
          connectToOpenCodeServer: () =>
            Effect.succeed({ url: "http://test.invalid", external: true }),
          createOpenCodeSdkClient: () => client,
        } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths: { cwd: "/workspace" },
          resolveAttachmentPath: () => null,
        } as unknown as ProviderHost.ProviderHost["Service"]),
      );
      const threadId = ThreadId.make("thread-opencode-admission-race");
      const providerSessionId = ProviderSessionId.make("session-opencode-admission-race");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("opencode-test"),
        model: "anthropic/claude-sonnet",
        options: [],
      };
      const policy = runtimePolicy("full-access", { cwd: "/workspace" });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: policy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
      });
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make("attempt-opencode-admission-race");
      const runId = RunId.make("run-opencode-admission-race");
      const start = yield* runtime
        .startTurn({
          appThread: {
            id: threadId,
            projectId: ProjectId.make("project-opencode-admission-race"),
            title: "race",
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId: NodeId.make("node-opencode-admission-race"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-opencode-admission-race"),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy: policy,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.promise(() => promptStarted.promise);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      prompt.resolve();
      yield* Fiber.join(start);
      assert.match(promptInputs[0]?.messageID ?? "", /^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "busy" } },
        }),
      );
      status = "busy";
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: "stale-user-message",
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );
      assert.equal(statusCalls, 0, "an unrelated user message must not release prompt admission");
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: promptInputs[0]!.messageID!,
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );

      yield* Effect.promise(() => statusCalled.promise);

      const tracked = yield* trackTurnUpdates(runtime);
      const activeTurn = yield* tracked.awaitTurn("running");
      const steer = yield* runtime
        .steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId: activeTurn.id,
          message: {
            messageId: MessageId.make("message-opencode-steer-race"),
            text: "follow up",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => steerPromptStarted.promise);
      assert.notEqual(promptInputs[1]?.messageID, promptInputs[0]?.messageID);
      steerPrompt.resolve();
      yield* Fiber.join(steer);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "busy" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: promptInputs[0]!.messageID!,
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: promptInputs[1]!.messageID!,
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );
      yield* Effect.promise(() => steerStatusCalled.promise);
      const pendingSteer = yield* runtime
        .steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId: activeTurn.id,
          message: {
            messageId: MessageId.make("message-opencode-stop-pending"),
            text: "pending when stopped",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => stopPromptStarted.promise);
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId: activeTurn.id })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => abortCalled.promise);
      yield* Fiber.join(interrupt);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(pendingSteer)));
      const promptWhileStopping = yield* runtime
        .steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId: activeTurn.id,
          message: {
            messageId: MessageId.make("message-opencode-after-stop"),
            text: "must not pass the pending stop",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.flip);
      assert.equal(promptWhileStopping._tag, "ProviderAdapterSteerRunUnsupportedError");
      assert.equal(promptCalls, 3);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      yield* tracked.awaitTurn("interrupted");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each([
    "during",
    "idle-during-status",
    "busy-during-status",
    "after-refused-connection",
  ] as const)("completes the turn when the session goes idle %s a rejected steer", (idleTiming) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const sessionId = `native-steer-rejected-${idleTiming}`;
      const idle = {
        type: "session.status",
        properties: { sessionID: sessionId, status: { type: "idle" } },
      };
      const promptIds: Array<string> = [];
      const terminal = yield* Deferred.make<void>();
      const statusRead = promiseGate<void>();
      const statusRechecked = promiseGate<void>();
      let statusCalls = 0;
      const harness = yield* makeOpenCodeRuntimeHarness(`steer-rejected-${idleTiming}`, sessionId, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          get: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          messages: async () => ({ data: [] }),
          status: async () => {
            statusCalls++;
            statusRead.resolve();
            if (idleTiming === "busy-during-status") {
              if (statusCalls === 1) {
                await nativeEvents.push({
                  type: "session.status",
                  properties: { sessionID: sessionId, status: { type: "busy" } },
                });
                return { data: { [sessionId]: { type: "idle" } } };
              }
              statusRechecked.resolve();
              return { data: { [sessionId]: { type: statusCalls === 2 ? "busy" : "idle" } } };
            }
            if (idleTiming === "idle-during-status" && statusCalls === 1) {
              await nativeEvents.push(idle);
              return { data: { [sessionId]: { type: "busy" } } };
            }
            return {
              data: {
                [sessionId]: { type: idleTiming === "after-refused-connection" ? "busy" : "idle" },
              },
            };
          },
          promptAsync: async (input: { messageID: string }) => {
            promptIds.push(input.messageID);
            if (promptIds.length === 1) return { data: true };
            if (idleTiming === "during") await nativeEvents.push(idle);
            if (idleTiming === "after-refused-connection") {
              throw new TypeError("fetch failed", {
                cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
              });
            }
            // The SDK wraps an HTTP error reply in an Error with its status on `cause`.
            throw new Error("steer rejected", { cause: { body: "steer rejected", status: 503 } });
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: sessionId,
            info: {
              id: promptIds[0],
              sessionID: sessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      const running = yield* harness.awaitTurn("running");
      yield* harness.events.pipe(
        Stream.tap((event) =>
          event.type === "turn.terminal" ? Deferred.succeed(terminal, undefined) : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const steer = yield* Effect.exit(
        harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: harness.runId,
          providerThread: harness.providerThread,
          providerTurnId: running.id,
          message: {
            messageId: MessageId.make(`message-steer-rejected-${idleTiming}`),
            text: "also cover the README",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        }),
      );
      assert.isTrue(Exit.isFailure(steer));
      yield* Effect.promise(() => statusRead.promise);
      if (idleTiming === "busy-during-status") {
        const outcome = yield* Effect.raceFirst(
          Effect.promise(() => statusRechecked.promise).pipe(Effect.as("rechecked")),
          Deferred.await(terminal).pipe(Effect.as("completed")),
        );
        assert.equal(outcome, "rechecked");
        assert.equal(harness.latestTurn()?.status, "running");
        yield* Effect.promise(() => nativeEvents.push(idle));
      }
      if (idleTiming === "after-refused-connection") {
        assert.equal(harness.latestTurn()?.status, "running");
        yield* Effect.promise(() => nativeEvents.push(idle));
      }
      yield* Deferred.await(terminal);
      if (idleTiming !== "busy-during-status") {
        assert.equal(statusCalls, idleTiming === "idle-during-status" ? 2 : 1);
      }

      assert.equal(harness.latestTurn()?.status, "completed");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect(
    "keeps the turn for a steer whose reply was lost until its output lands, even after a retry is rejected",
    () =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const sessionId = "native-steer-reply-lost";
        const promptIds: Array<string> = [];
        const harness = yield* makeOpenCodeRuntimeHarness(sessionId, sessionId, {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
            get: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
            messages: async () => ({ data: [] }),
            // OpenCode took the steer but has not saved its message yet.
            status: async () => ({ data: { [sessionId]: { type: "idle" } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptIds.push(input.messageID);
              if (promptIds.length === 1) return { data: true };
              if (promptIds.length === 3) {
                throw new Error("Service Unavailable", { cause: { status: 503 } });
              }
              throw new TypeError("fetch failed", {
                cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
              });
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        });
        yield* harness.startTurn();
        const userMessage = (id: string | undefined) =>
          Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: sessionId,
                info: { id, sessionID: sessionId, role: "user", time: { created: 1 } },
              },
            }),
          );
        yield* userMessage(promptIds[0]);
        const running = yield* harness.awaitTurn("running");
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const steer = harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: harness.runId,
          providerThread: harness.providerThread,
          providerTurnId: running.id,
          message: {
            messageId: MessageId.make("message-steer-reply-lost"),
            text: "also cover the README",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(steer)));
        // T3 retries a failed steer; this retry's request is refused outright.
        assert.isTrue(Exit.isFailure(yield* Effect.exit(steer)));
        // A real status read answers before OpenCode saves the steer's message.
        yield* Effect.yieldNow;
        yield* userMessage(promptIds[1]);
        const assistant = (completed?: number) =>
          Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: sessionId,
                info: {
                  id: "steer-answer",
                  sessionID: sessionId,
                  role: "assistant",
                  time: completed === undefined ? { created: 2 } : { created: 2, completed },
                },
              },
            }),
          );
        yield* assistant();
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: sessionId,
              part: {
                id: "steer-answer-text",
                sessionID: sessionId,
                messageID: "steer-answer",
                type: "text",
                text: "README covered",
                time: { start: 2 },
              },
            },
          }),
        );
        yield* assistant(3);
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "session.status",
            properties: { sessionID: sessionId, status: { type: "idle" } },
          }),
        );
        const events = yield* Fiber.join(received);
        const answers = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        );
        assert.include(answers, "README covered");
        const terminal = events.at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("interrupts an initial prompt while its SDK request is pending", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const promptStarted = promiseGate<void>();
      const abortCalled = promiseGate<void>();
      let abortCalls = 0;
      const client = {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: "native-opencode-initial-stop", time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: { id: "native-opencode-initial-stop", time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (_input: unknown, options?: { readonly signal?: AbortSignal }) => {
            promptStarted.resolve();
            await new Promise<void>((_resolve, reject) => {
              const signal = options?.signal;
              if (signal?.aborted) {
                reject(signal.reason);
                return;
              }
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
            return { data: true };
          },
          status: async () => ({
            data: { "native-opencode-initial-stop": { type: "idle" as const } },
          }),
          messages: async () => ({ data: [] }),
          children: async () => ({ data: [] }),
          abort: async () => {
            abortCalls += 1;
            abortCalled.resolve();
            return { data: true };
          },
        },
        mcp: { add: async () => ({ data: true }) },
      };
      const adapter = yield* makeOpenCodeAdapterV2({
        instanceId: ProviderInstanceId.make("opencode-initial-stop-test"),
        settings: OPEN_CODE_TEST_SETTINGS,
        environment: {},
      }).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
          connectToOpenCodeServer: () =>
            Effect.succeed({ url: "http://test.invalid", external: true }),
          createOpenCodeSdkClient: () => client,
        } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths: { cwd: "/workspace" },
          resolveAttachmentPath: () => null,
        } as unknown as ProviderHost.ProviderHost["Service"]),
      );
      const threadId = ThreadId.make("thread-opencode-initial-stop");
      const providerSessionId = ProviderSessionId.make("session-opencode-initial-stop");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("opencode-initial-stop-test"),
        model: "anthropic/claude-sonnet",
        options: [],
      };
      const policy = runtimePolicy("full-access", { cwd: "/workspace" });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: policy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
      });
      const tracked = yield* trackTurnUpdates(runtime);
      const terminalEvents = yield* tracked.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      const start = yield* runtime
        .startTurn({
          appThread: {
            id: threadId,
            projectId: ProjectId.make("project-opencode-initial-stop"),
            title: "initial stop",
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-opencode-initial-stop"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-opencode-initial-stop"),
          rootNodeId: NodeId.make("node-opencode-initial-stop"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-opencode-initial-stop"),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy: policy,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.promise(() => promptStarted.promise);
      const activeTurn = yield* tracked.firstTurn;
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId: activeTurn.id })
        .pipe(Effect.forkScoped);

      yield* Effect.promise(() => abortCalled.promise);
      yield* Fiber.join(start);
      yield* Fiber.join(interrupt);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: {
            sessionID: "native-opencode-initial-stop",
            status: { type: "idle" },
          },
        }),
      );

      const events = Array.from(yield* Fiber.join(terminalEvents));
      const terminals = events.filter((event) => event.type === "turn.terminal");
      assert.equal(abortCalls, 1);
      assert.lengthOf(terminals, 1);
      assert.equal(terminals[0]?.status, "interrupted");
      assert.isNull(terminals[0]?.failure ?? null);
      assert.isFalse(
        events.some(
          (event) =>
            (event.type === "turn.terminal" && event.status === "failed") ||
            (event.type === "provider_session.updated" && event.providerSession.status === "error"),
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("finishes a fast first turn when OpenCode takes time to connect the event stream", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream(false);
      let listening = false;
      const harness = yield* makeOpenCodeRuntimeHarness("late-stream", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async ({ messageID }: { messageID: string }) => {
            // OpenCode sends these only to clients already listening.
            if (listening) {
              await nativeEvents.push({
                type: "message.updated",
                properties: {
                  sessionID: "root",
                  info: { id: messageID, sessionID: "root", role: "user", time: { created: 1 } },
                },
              });
              await nativeEvents.push({
                type: "session.status",
                properties: { sessionID: "root", status: { type: "idle" } },
              });
            }
            return { data: true };
          },
          status: async () => ({ data: {} }),
        },
      });
      const start = yield* harness.startTurn().pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      listening = true;
      yield* Effect.promise(() => nativeEvents.push({ type: "server.connected", properties: {} }));
      yield* Fiber.join(start);
      const terminal = yield* harness.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(terminal.status, "completed");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each(["silent", "closed"])(
    "fails before sending the prompt when the initial event stream is %s",
    (state) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream(false);
        let sent = false;
        const harness = yield* makeOpenCodeRuntimeHarness("missing-stream", "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async () => {
              sent = true;
              return { data: true };
            },
          },
        });
        const start = yield* harness.startTurn().pipe(Effect.forkChild({ startImmediately: true }));
        if (state === "closed") nativeEvents.close();
        else yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.await(start)));
        assert.isFalse(sent);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("fails an active turn when the OpenCode event stream ends cleanly", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness(
        "clean-event-eof",
        "native-opencode-clean-event-eof",
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: { id: "native-opencode-clean-event-eof", time: { created: 1, updated: 1 } },
            }),
            promptAsync: async () => ({ data: true }),
          },
        },
      );
      yield* harness.startTurn();
      const terminalEvents = yield* harness.runtime.events.pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );

      nativeEvents.close();
      const received = Array.from(yield* Fiber.join(terminalEvents));
      assert.isTrue(
        received.some(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "error",
        ),
      );
      const terminal = received.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.class, "transport_error");
      assert.equal(terminal?.threadDisposition, "broken");
      assert.equal((yield* Effect.exit(harness.startTurn()))._tag, "Failure");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each([
    { server: "its own", external: false },
    { server: "another computer's", external: true },
  ])("checks if $server OpenCode saved a silent turn before the restart", ({ external }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1);
      let busy = false;
      let tail: ReadonlyArray<unknown> = [];
      const open = () =>
        makeOpenCodeRuntimeHarness(
          "silent",
          "root",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
              get: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
              promptAsync: async () => ({ data: true }),
              status: async () => ({ data: busy ? { root: { type: "busy" } } : {} }),
              messages: async () => ({ data: tail }),
              abort: async () => ({ data: true }),
              children: async () => ({ data: [] }),
            },
          },
          undefined,
          external ? {} : { exitCode: Effect.never },
        );
      const cut = yield* Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* open();
          yield* harness.startTurn("Again");
          return {
            turn: yield* harness.awaitTurn("running"),
            providerThread: harness.providerThread,
          };
        }),
      );
      const { runtime } = yield* open();
      const resumed = yield* runtime.resumeThread({ providerThread: cut.providerThread });
      const check = (head: string | null) =>
        runtime.hasRestartPrompt!({
          turn: cut.turn,
          text: "Again",
          providerThread: {
            ...resumed,
            nativeConversationHeadRef:
              head === null ? null : { driver: runtime.driver, strength: "weak", nativeId: head },
          },
        });
      assert.isFalse(yield* check(null));
      tail = [nativeAssistant("reply", [], { parentID: "previous" })];
      assert.isFalse(yield* check("previous"));
      busy = true;
      assert.isUndefined(yield* check("previous"));
      busy = false;
      tail = [nativeUser("new", "Again")];
      assert.isTrue(yield* check("previous"));
      tail = [nativeAssistant("reply", [], { parentID: "new" })];
      assert.isTrue(yield* check("previous"));
      // After a steer or a compaction the last message answers something else than the head.
      const before = { time: { created: DateTime.toEpochMillis(cut.turn.startedAt!) - 1 } };
      tail = [nativeAssistant("reply", [], { parentID: "steer", ...before })];
      assert.equal(yield* check("previous"), external);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each(["part", "message"] as const)(
    "does not append queued deltas to a %s already finished in OpenCode's reconnect history",
    (finished) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const push = (type: string, properties: object) =>
          Effect.promise(() =>
            nativeEvents.push({ type, properties: { sessionID: "root", ...properties } }),
          );
        let promptId = "";
        const text = { id: "text", sessionID: "root", messageID: "answer", type: "text" };
        const harness = yield* makeOpenCodeRuntimeHarness("replay-delta", "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            status: async () => ({ data: { root: { type: "busy" } } }),
            messages: async () => ({
              data: [
                nativeUser(promptId, "hello"),
                {
                  info: {
                    id: "answer",
                    sessionID: "root",
                    role: "assistant",
                    parentID: promptId,
                    time: finished === "message" ? { created: 2, completed: 4 } : { created: 2 },
                  },
                  parts: [
                    {
                      ...text,
                      text: "One two",
                      time: finished === "part" ? { start: 2, end: 3 } : { start: 2 },
                    },
                  ],
                },
              ],
            }),
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
          permission: { list: async () => ({ data: [] }) },
          question: { list: async () => ({ data: [] }) },
        });
        const received = yield* harness.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* harness.startTurn();
        yield* push("server.connected", {});
        if (finished === "message")
          yield* push("message.part.updated", { part: { ...text, text: "One" } });
        yield* push("message.part.delta", {
          messageID: "answer",
          partID: "text",
          field: "text",
          delta: " two",
        });
        yield* push("message.part.updated", {
          part: { ...text, id: "more", messageID: "next", text: "Three" },
        });
        yield* push("message.part.delta", {
          messageID: "next",
          partID: "more",
          field: "text",
          delta: " four",
        });
        yield* push("session.idle", {});
        const replies = new Map<string, string>();
        for (const event of yield* Fiber.join(received)) {
          if (event.type === "message.updated") replies.set(event.message.id, event.message.text);
        }
        assert.deepEqual([...replies.values()], ["One two", "Three four"]);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect.each([
    "completed",
    "failed",
    "restarted",
    "idle",
    "missing",
    "retried",
    "unreadable",
  ] as const)(
    "ends a turn whose end OpenCode sent while the event stream reconnected (%s)",
    (ending) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
        let promptId = "";
        let messages: ReadonlyArray<unknown> = [];
        const completed = ending === "completed" || ending === "retried";
        let reads = 0;
        const harness = yield* makeOpenCodeRuntimeHarness(`reconnect-${ending}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            messages: async () => {
              reads++;
              if (ending === "unreadable" || (ending === "retried" && reads === 1))
                throw new Error("fetch failed");
              return { data: ending === "missing" ? messages.slice(0, 1) : messages };
            },
            status: async () => ({ data: ending === "idle" ? { root: { type: "idle" } } : {} }),
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
          permission: { list: async () => ({ data: [] }) },
          question: { list: async () => ({ data: [] }) },
        });
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* harness.startTurn();
        const user = {
          id: promptId,
          sessionID: "root",
          role: "user",
          time: { created: 1 },
        };
        const assistant = {
          id: "assistant",
          sessionID: "root",
          role: "assistant",
          parentID: promptId,
          time: { created: 1 },
        };
        const text = {
          id: "text",
          sessionID: "root",
          messageID: "assistant",
          type: "text",
          text: "The first half",
          time: { start: 1 },
        };
        yield* push({ type: "message.updated", properties: { sessionID: "root", info: user } });
        yield* push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "busy" } },
        });
        yield* push({
          type: "message.updated",
          properties: { sessionID: "root", info: assistant },
        });
        yield* push({ type: "message.part.updated", properties: { part: text } });
        // The rest of the answer and the idle event fall into the gap.
        messages = [
          { info: { ...user, id: "earlier" }, parts: [] },
          { info: user, parts: [] },
          {
            info: {
              ...assistant,
              time:
                ending === "restarted" || ending === "idle"
                  ? { created: 1 }
                  : { created: 1, completed: 3 },
              ...(ending === "failed"
                ? { error: { name: "UnknownError", data: { message: "No more quota" } } }
                : {}),
            },
            parts: [
              completed
                ? { ...text, text: "The first half and the rest", time: { start: 1, end: 2 } }
                : text,
            ],
          },
        ];
        yield* push({ type: "server.connected", properties: {} });
        // The server was idle. Recovery must settle this turn before the stream closes.
        if (ending === "retried" || ending === "unreadable") nativeEvents.close();

        const events = yield* Fiber.join(received);
        const terminal = events.at(-1);
        assert.equal(terminal?.type, "turn.terminal");
        if (terminal?.type !== "turn.terminal") return;
        assert.equal(terminal.status, completed ? "completed" : "failed");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.equal(
          terminal.failure?.message,
          completed
            ? undefined
            : ending === "unreadable"
              ? "SSHCode reconnected to OpenCode but could not read the end of this turn. Check what ran before trying again."
              : ending === "failed"
                ? "No more quota"
                : ending === "missing"
                  ? "OpenCode's saved chat no longer contains this turn. Check what ran before trying again."
                  : "OpenCode stopped before it finished the answer.",
        );
        const answers = events.flatMap((event) =>
          event.type === "message.updated" ? [event.message] : [],
        );
        assert.equal(
          answers.at(-1)?.text,
          completed ? "The first half and the rest" : "The first half",
        );
        assert.equal(answers.at(-1)?.streaming, false);
      }).pipe(
        Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
        Effect.scoped,
      ),
  );

  it.effect("an idle check on reconnect cannot end a prompt sent while it was in flight", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const checking = promiseGate<void>();
      const release = promiseGate<void>();
      let id = "";
      const harness = yield* makeOpenCodeRuntimeHarness("reconnect-before-start", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          status: async () => {
            checking.resolve();
            await release.promise;
            return { data: {} };
          },
          promptAsync: async (input: { messageID: string }) => {
            id = input.messageID;
            return { data: true };
          },
          messages: async () => ({ data: [nativeUser(id, "hello")] }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        permission: { list: async () => ({ data: [] }) },
        question: { list: async () => ({ data: [] }) },
      });
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const reconnect = nativeEvents.push({ type: "server.connected", properties: {} });
      yield* Effect.promise(() => checking.promise);
      yield* harness.startTurn();
      release.resolve();
      yield* Effect.promise(() => reconnect);
      const push = (type: string, fields: object) =>
        Effect.promise(() =>
          nativeEvents.push({ type, properties: { sessionID: "root", ...fields } }),
        );
      yield* push("message.updated", { info: nativeUser(id, "hello").info });
      yield* push("message.part.updated", {
        part: {
          type: "text",
          id: "text",
          sessionID: "root",
          messageID: "answer",
          text: "New reply",
        },
      });
      yield* push("session.idle", {});
      const events = yield* Fiber.join(received);
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
      assert.equal(
        events.findLast((event) => event.type === "message.updated")?.message.text,
        "New reply",
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("an idle check on reconnect cannot end a turn steered while it was in flight", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const reading = promiseGate<void>();
      const release = promiseGate<void>();
      const ids: Array<string> = [];
      let reads = 0;
      const answer = (id: string, parentID: string) =>
        nativeAssistant(id, [], { sessionID: "root", parentID });
      const harness = yield* makeOpenCodeRuntimeHarness("reconnect-steer", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          // The first answer is over when SSHCode asks. The steer arrives after that.
          status: async () => ({ data: {} }),
          promptAsync: async (input: { messageID: string }) => {
            ids.push(input.messageID);
            return { data: true };
          },
          messages: async () => {
            if (reads++ === 0) {
              reading.resolve();
              await release.promise;
            }
            return {
              data: [
                nativeUser(ids[0]!, "hello"),
                answer("one", ids[0]!),
                nativeUser(ids[1]!, "more"),
              ],
            };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        permission: { list: async () => ({ data: [] }) },
        question: { list: async () => ({ data: [] }) },
      });
      const push = (type: string, fields: object) =>
        nativeEvents.push({ type, properties: { sessionID: "root", ...fields } });
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* harness.startTurn();
      yield* Effect.promise(() =>
        push("message.updated", { info: nativeUser(ids[0]!, "hello").info }),
      );
      const running = yield* harness.awaitTurn("running");
      const reconnect = push("server.connected", {});
      yield* Effect.promise(() => reading.promise);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: harness.runId,
        providerThread: harness.providerThread,
        providerTurnId: running.id,
        message: {
          messageId: MessageId.make("message-reconnect-steer"),
          text: "more",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      release.resolve();
      yield* Effect.promise(() => reconnect);
      yield* Effect.promise(() =>
        push("message.part.updated", {
          part: { type: "text", id: "text", sessionID: "root", messageID: "two", text: "Did more" },
        }),
      );
      yield* Effect.promise(() => push("session.idle", {}));
      const events = yield* Fiber.join(received);
      assert.deepInclude(events.at(-1), { type: "turn.terminal", status: "completed" });
      assert.equal(
        events.findLast((event) => event.type === "message.updated")?.message.text,
        "Did more",
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("catches up on questions after the event stream reconnected", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const question = (id: string) => ({
        id,
        sessionID: "root",
        questions: [
          { question: `${id}?`, header: id, options: [{ label: "Yes", description: "" }] },
        ],
      });
      const harness = yield* makeOpenCodeRuntimeHarness("reconnect-question", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          messages: async () => ({ data: [] }),
          status: async () => ({ data: { root: { type: "busy" } } }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        permission: { list: async () => ({ data: [] }) },
        // Another OpenCode window answered the first one meanwhile.
        question: { list: async () => ({ data: [question("second")] }) },
      });
      const received = yield* harness.runtime.events.pipe(
        Stream.filter((event) => event.type === "runtime_request.updated"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* harness.startTurn();
      yield* push({ type: "question.asked", properties: question("first") });
      yield* push({ type: "server.connected", properties: {} });
      assert.deepEqual(
        (yield* Fiber.join(received)).map(({ runtimeRequest }) => [
          runtimeRequest.nativeRequestRef?.nativeId,
          runtimeRequest.status,
        ]),
        [
          ["first", "pending"],
          ["first", "resolved"],
          ["second", "pending"],
        ],
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("aborts a quiet stream even when cancelled as its reader starts", () =>
    Effect.gen(function* () {
      // Let the reader start at successive points after subscribe returns.
      for (let step = 1; step <= 32; step++) {
        const scope = yield* Scope.make();
        const reading = yield* Deferred.make<void>();
        const stopped = promiseGate<void>();
        let aborted = false;
        let subscribed = false;
        let steps = 0;
        const scheduler = new (class extends Scheduler.MixedScheduler {
          override shouldYield() {
            return subscribed && ++steps === step;
          }
        })();
        const opening = yield* makeOpenCodeRuntimeHarness("cancel-open", "root", {
          event: {
            subscribe: async (_: undefined, { signal }: { readonly signal: AbortSignal }) => {
              subscribed = true;
              return {
                stream: (async function* () {
                  signal.addEventListener("abort", () => {
                    aborted = true;
                    stopped.resolve();
                  });
                  Deferred.doneUnsafe(reading, Exit.void);
                  await stopped.promise;
                  yield* [];
                })(),
              };
            },
          },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          },
        }).pipe(
          Scope.provide(scope),
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(reading);
        yield* Fiber.interrupt(opening);
        const closing = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        // Release even a stranded read so a regression cannot hang the test runner's cleanup.
        stopped.resolve();
        yield* Fiber.join(closing);
        assert.isTrue(aborted, `lost the stream at step ${step}`);
      }
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("closes a session at once while OpenCode sends nothing", () =>
    Effect.gen(function* () {
      const reading = promiseGate<void>();
      const scope = yield* Scope.make();
      yield* makeOpenCodeRuntimeHarness("quiet-close", "root", {
        event: {
          subscribe: async (_: undefined, { signal }: { readonly signal: AbortSignal }) => ({
            // As the SDK's stream: a read under way ends with the next event or the request.
            stream: (async function* () {
              reading.resolve();
              await new Promise((resolve) => signal.addEventListener("abort", resolve));
              yield* [];
            })(),
          }),
        },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
        },
      }).pipe(Scope.provide(scope));
      yield* Effect.promise(() => reading.promise);
      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect.each([
    { exit: 137, error: "OpenCode exited unexpectedly with code 137." },
    { exit: "SIGKILL", error: "OpenCode was killed by signal SIGKILL." },
    { exit: null, error: "OpenCode exited unexpectedly." },
  ])("ends the session when the OpenCode server T3 started exits between turns: $error", (ended) =>
    Effect.gen(function* () {
      const exitCode = yield* Deferred.make<OpenCodeRuntime.OpenCodeServerExit>();
      // The SDK keeps trying to reconnect, so the stream itself never ends.
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness(
        "server-exit",
        "root",
        {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async () => ({ data: true }),
          },
        },
        undefined,
        { exitCode: Deferred.await(exitCode) },
      );
      const received = yield* harness.runtime.events.pipe(Stream.runCollect, Effect.forkScoped);
      yield* Deferred.succeed(exitCode, ended.exit);
      const session = (yield* Fiber.join(received)).findLast(
        (event) => event.type === "provider_session.updated",
      );
      assert.equal(session?.providerSession.status, "error");
      assert.equal(session?.providerSession.lastError, ended.error);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(harness.startTurn())));
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("fails compaction when its response races stream termination", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const summarizeStarted = promiseGate<void>();
      const summarizeResult = promiseGate<{ data: boolean }>();
      const baseClock = yield* Clock.Clock;
      const eofClockRead = yield* Deferred.make<void>();
      const releaseEofClockRead = yield* Deferred.make<void>();
      let blockNextClockRead = false;
      const blockingClock: Clock.Clock = {
        ...baseClock,
        currentTimeMillis: Effect.suspend(() => {
          if (!blockNextClockRead) return baseClock.currentTimeMillis;
          blockNextClockRead = false;
          return Deferred.succeed(eofClockRead, undefined).pipe(
            Effect.andThen(Deferred.await(releaseEofClockRead)),
            Effect.andThen(baseClock.currentTimeMillis),
          );
        }),
      };
      const harness = yield* makeOpenCodeRuntimeHarness(
        "compaction-eof-race",
        "native-opencode-compaction-eof-race",
        {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({
              data: { id: "native-opencode-compaction-eof-race", time: { created: 1, updated: 1 } },
            }),
            summarize: () => {
              summarizeStarted.resolve();
              return summarizeResult.promise;
            },
          },
        },
      ).pipe(Effect.provideService(Clock.Clock, blockingClock));
      const events = yield* harness.runtime.events.pipe(Stream.runCollect, Effect.forkScoped);
      const start = yield* harness.startTurn("/compact").pipe(Effect.forkScoped);
      yield* Effect.promise(() => summarizeStarted.promise);
      blockNextClockRead = true;
      nativeEvents.close();
      yield* Deferred.await(eofClockRead);
      summarizeResult.resolve({ data: true });
      yield* Fiber.join(start);
      yield* Deferred.succeed(releaseEofClockRead, undefined);
      const received = Array.from(yield* Fiber.join(events));
      const terminals = received.filter((event) => event.type === "turn.terminal");
      assert.lengthOf(terminals, 1);
      assert.equal(terminals[0]?.status, "failed");
      assert.equal(terminals[0]?.failure?.class, "transport_error");
      assert.isFalse(
        received.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed",
        ),
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("does not register a turn after the OpenCode event stream ends", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let promptCalls = 0;
      const harness = yield* makeOpenCodeRuntimeHarness(
        "event-eof-start-race",
        "native-opencode-event-eof-start-race",
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: {
                id: "native-opencode-event-eof-start-race",
                time: { created: 1, updated: 1 },
              },
            }),
            promptAsync: async () => {
              promptCalls += 1;
              return { data: true };
            },
          },
        },
      );
      const baseClock = yield* Clock.Clock;
      const startClockRead = yield* Deferred.make<void>();
      const releaseStartClockRead = yield* Deferred.make<void>();
      let blockNextClockRead = true;
      const blockingClock: Clock.Clock = {
        ...baseClock,
        currentTimeMillis: Effect.suspend(() => {
          if (!blockNextClockRead) return baseClock.currentTimeMillis;
          blockNextClockRead = false;
          return Deferred.succeed(startClockRead, undefined).pipe(
            Effect.andThen(Deferred.await(releaseStartClockRead)),
            Effect.andThen(baseClock.currentTimeMillis),
          );
        }),
      };
      const start = yield* harness
        .startTurn()
        .pipe(Effect.provideService(Clock.Clock, blockingClock), Effect.exit, Effect.forkScoped);
      yield* Deferred.await(startClockRead);

      const events = yield* harness.runtime.events.pipe(Stream.runCollect, Effect.forkScoped);
      nativeEvents.close();
      yield* Fiber.join(events);
      yield* Deferred.succeed(releaseStartClockRead, undefined);

      assert.isTrue(Exit.isFailure(yield* Fiber.join(start)));
      assert.equal(promptCalls, 0);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it("holds stale idle through prompt admission until the new user message is observed", () => {
    const admission = {
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: false,
    };

    assert.equal(advanceOpenCodePromptAdmission(admission, "idle"), "hold");
    assert.equal(advanceOpenCodePromptAdmission(admission, "accepted"), "hold");
    assert.isTrue(admission.admissionPending);
    assert.equal(advanceOpenCodePromptAdmission(admission, "user-message"), "reconcile-idle");
    assert.isTrue(admission.admissionPending);
  });

  it("releases admission only after prompt acceptance and new-turn evidence", () => {
    const admission = {
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: false,
    };

    assert.equal(advanceOpenCodePromptAdmission(admission, "busy"), "hold");
    assert.equal(advanceOpenCodePromptAdmission(admission, "accepted"), "release");
    assert.isFalse(admission.admissionPending);
  });

  it("releases admission when an assistant completes under a provider-assigned message id", () => {
    const admission = {
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: true,
    };

    assert.equal(advanceOpenCodePromptAdmission(admission, "assistant-completed"), "release");
    assert.isTrue(admission.admissionAccepted);
    assert.isTrue(admission.admissionMessageObserved);
    assert.isFalse(admission.admissionPending);
  });

  it("invalidates pending admission before aborting a turn", () => {
    const admission = {
      admissionGeneration: 4,
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: false,
    };

    cancelOpenCodePromptAdmission(admission, 5);

    assert.equal(admission.admissionGeneration, 5);
    assert.isFalse(admission.admissionPending);
    assert.equal(advanceOpenCodePromptAdmission(admission, "accepted"), "release");
  });

  it.effect("reconciles current idle and busy status replies after prompt admission", () =>
    Effect.gen(function* () {
      for (const expected of ["idle", "busy"] as const) {
        const admission = { admissionGeneration: 4, admissionPending: true };
        const status = yield* Deferred.make<"idle" | "busy" | "unknown">();
        const fiber = yield* reconcileOpenCodePromptAdmissionStatus(
          admission,
          4,
          Deferred.await(status),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.succeed(status, expected);

        assert.equal(yield* Fiber.join(fiber), expected);
        assert.isFalse(admission.admissionPending);
      }
    }),
  );

  it.effect("keeps admission pending after a transient status failure", () =>
    Effect.gen(function* () {
      const admission = { admissionGeneration: 4, admissionPending: true };
      assert.equal(
        yield* reconcileOpenCodePromptAdmissionStatus(admission, 4, Effect.succeed("unknown")),
        "unknown",
      );
      assert.isTrue(admission.admissionPending);
      const stalled = yield* reconcileOpenCodePromptAdmissionStatus(
        admission,
        4,
        Effect.never,
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      assert.isDefined(stalled.pollUnsafe());
      assert.equal(yield* Fiber.join(stalled), "unknown");
      assert.isTrue(admission.admissionPending);
      assert.equal(
        yield* reconcileOpenCodePromptAdmissionStatus(admission, 4, Effect.succeed("idle")),
        "idle",
      );
      assert.isFalse(admission.admissionPending);
    }),
  );

  it.effect("retries a transient status failure without another idle event", () =>
    Effect.gen(function* () {
      const nativeSessionId = "native-opencode-status-retry";
      const nativeEvents = asyncEventStream();
      const promptRelease = promiseGate<void>();
      const promptCalls = yield* Queue.unbounded<string>();
      const statusCalls = yield* Queue.unbounded<number>();
      let statusCallCount = 0;
      const client = {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (input: { readonly messageID?: string }) => {
            Queue.offerUnsafe(promptCalls, input.messageID!);
            await promptRelease.promise;
            return { data: true };
          },
          status: async () => {
            statusCallCount += 1;
            Queue.offerUnsafe(statusCalls, statusCallCount);
            if (statusCallCount === 1) throw new Error("transient status failure");
            return { data: { [nativeSessionId]: { type: "idle" as const } } };
          },
          messages: async () => ({ data: [] }),
          children: async () => ({ data: [] }),
          abort: async () => ({ data: true }),
        },
        mcp: { add: async () => ({ data: true }) },
      };
      const harness = yield* makeOpenCodeRuntimeHarness("status-retry", nativeSessionId, client);
      const terminalEvents = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const start = yield* harness.startTurn().pipe(Effect.forkScoped);
      const admissionMessageId = yield* Queue.take(promptCalls);

      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: nativeSessionId, status: { type: "idle" } },
        }),
      );
      promptRelease.resolve();
      yield* Fiber.join(start);
      const userMessage = {
        type: "message.updated",
        properties: {
          sessionID: nativeSessionId,
          info: {
            id: admissionMessageId,
            sessionID: nativeSessionId,
            role: "user",
            time: { created: DateTime.toEpochMillis(harness.now) },
          },
        },
      };
      yield* Effect.promise(() => nativeEvents.push(userMessage));
      assert.equal(yield* Queue.take(statusCalls), 1);

      yield* Effect.promise(() => nativeEvents.push(userMessage));
      assert.equal(statusCallCount, 1, "duplicate events must share the generation's retry worker");
      yield* TestClock.adjust("250 millis");
      assert.equal(yield* Queue.take(statusCalls), 2);

      const events = Array.from(yield* Fiber.join(terminalEvents));
      const terminals = events.filter((event) => event.type === "turn.terminal");
      assert.equal(statusCallCount, 2);
      assert.lengthOf(terminals, 1);
      assert.equal(terminals[0]?.status, "completed");
      assert.isNull(terminals[0]?.failure ?? null);
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("does not let a queued status retry adopt a newer steer generation", () =>
    Effect.gen(function* () {
      const nativeSessionId = "native-opencode-stale-status-retry";
      const nativeEvents = asyncEventStream();
      const firstPromptRelease = promiseGate<void>();
      const promptCalls = yield* Queue.unbounded<string>();
      const statusCalls = yield* Queue.unbounded<number>();
      let promptCallCount = 0;
      let statusCallCount = 0;
      const client = {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (input: { readonly messageID?: string }) => {
            promptCallCount += 1;
            Queue.offerUnsafe(promptCalls, input.messageID!);
            if (promptCallCount === 1) {
              await firstPromptRelease.promise;
            }
            return { data: true };
          },
          status: async () => {
            statusCallCount += 1;
            Queue.offerUnsafe(statusCalls, statusCallCount);
            if (statusCallCount === 1) throw new Error("transient status failure");
            return { data: { [nativeSessionId]: { type: "idle" as const } } };
          },
          messages: async () => ({ data: [] }),
          children: async () => ({ data: [] }),
          abort: async () => ({ data: true }),
        },
        mcp: { add: async () => ({ data: true }) },
      };
      const harness = yield* makeOpenCodeRuntimeHarness(
        "stale-status-retry",
        nativeSessionId,
        client,
      );
      const start = yield* harness.startTurn().pipe(Effect.forkScoped);
      const firstAdmissionMessageId = yield* Queue.take(promptCalls);

      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: nativeSessionId, status: { type: "idle" } },
        }),
      );
      firstPromptRelease.resolve();
      yield* Fiber.join(start);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: nativeSessionId,
            info: {
              id: firstAdmissionMessageId,
              sessionID: nativeSessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      assert.equal(yield* Queue.take(statusCalls), 1);

      const running = yield* harness.awaitTurn("running");
      const activeTurn = running;
      yield* harness.events.pipe(Stream.runDrain, Effect.forkScoped);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: harness.runId,
        providerThread: harness.providerThread,
        providerTurnId: activeTurn.id,
        message: {
          messageId: MessageId.make("message-opencode-stale-status-retry-steer"),
          text: "new generation",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* Queue.take(promptCalls);
      yield* TestClock.adjust("250 millis");

      assert.equal(statusCallCount, 1);
      assert.equal(harness.latestTurn()?.status, "running");
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it.effect("ignores a delayed status reply after steering starts a newer admission", () =>
    Effect.gen(function* () {
      const admission = { admissionGeneration: 4, admissionPending: true };
      const status = yield* Deferred.make<"idle" | "busy" | "unknown">();
      const fiber = yield* reconcileOpenCodePromptAdmissionStatus(
        admission,
        4,
        Deferred.await(status),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      admission.admissionGeneration = 5;
      admission.admissionPending = true;
      yield* Deferred.succeed(status, "idle");

      assert.equal(yield* Fiber.join(fiber), "stale");
      assert.equal(admission.admissionGeneration, 5);
      assert.isTrue(admission.admissionPending);
    }),
  );

  it.effect("does not revive admission when abort wins a pending status lookup", () =>
    Effect.gen(function* () {
      const admission = { admissionGeneration: 4, admissionPending: true };
      const status = yield* Deferred.make<"idle" | "busy" | "unknown">();
      const fiber = yield* reconcileOpenCodePromptAdmissionStatus(
        admission,
        4,
        Deferred.await(status),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      cancelOpenCodePromptAdmission(admission, 5);
      yield* Deferred.succeed(status, "idle");

      assert.equal(yield* Fiber.join(fiber), "stale");
      assert.isFalse(admission.admissionPending);
    }),
  );

  it.effect("logs bounded structural protocol diagnostics without native payload values", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const records: Array<unknown> = [];
      const nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/provider-native.ndjson",
        write: (event) => Effect.sync(() => void records.push(event)),
        close: () => Effect.void,
      };
      const logProtocolEvent = makeOpenCodeProtocolLogger({
        nativeEventLogger,
        idAllocator,
        providerInstanceId: ProviderInstanceId.make("opencode-test"),
        providerSessionId: ProviderSessionId.make("provider-session-opencode-test"),
        threadId: ThreadId.make("thread-opencode-test"),
      });
      const secret = "secret-opencode-prompt";

      yield* logProtocolEvent({
        direction: "outgoing",
        messageKind: "request",
        method: "session.prompt",
        payload: { prompt: secret, nested: { token: secret } },
      });

      const serialized = encodeUnknownJson(records);
      assert.notInclude(serialized, secret);
      assert.include(serialized, '"protocol":"opencode-sdk.sse"');
      assert.include(serialized, '"method":"session.prompt"');
      assert.include(serialized, '"fieldCount":2');
    }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer))),
  );

  it.effect("adopts the handed-over provider thread identity on session create", () =>
    Effect.gen(function* () {
      let createCount = 0;
      const createInputs: Array<unknown> = [];
      const fakeClient = {
        event: {
          subscribe: async (_input?: unknown, options?: { readonly signal?: AbortSignal }) => ({
            // Emits nothing and ends when the pump's abort signal fires.
            stream: {
              [Symbol.asyncIterator]: () => ({
                next: () =>
                  new Promise<IteratorResult<never>>((resolve) => {
                    const done = () => resolve({ done: true, value: undefined });
                    if (options?.signal?.aborted) return done();
                    options?.signal?.addEventListener("abort", done, { once: true });
                  }),
              }),
            },
          }),
        },
        session: {
          create: async (input: unknown) => {
            createCount += 1;
            createInputs.push(input);
            return { data: { id: `ses_native_${createCount}`, time: { created: 1, updated: 1 } } };
          },
        },
      } as unknown as OpencodeClient;
      const unused = (operation: string) => () => Effect.die(`${operation} is not used`);
      const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
        startOpenCodeServerProcess: unused("startOpenCodeServerProcess"),
        connectToOpenCodeServer: () =>
          Effect.succeed({
            url: "test://opencode",
            version: "test",
            exitCode: null,
            external: true,
          }),
        runOpenCodeCommand: unused("runOpenCodeCommand"),
        createOpenCodeSdkClient: () => fakeClient,
        loadOpenCodeInventory: unused("loadOpenCodeInventory"),
        loadInventoryFromCli: unused("loadInventoryFromCli"),
        loadOpenCodeSkills: unused("loadOpenCodeSkills"),
        loadSkillsFromCli: unused("loadSkillsFromCli"),
      };
      const instanceId = ProviderInstanceId.make("opencode");
      const threadId = ThreadId.make("thread-opencode-adopt");
      const modelSelection = { instanceId, model: "default" };
      const adapter = yield* makeOpenCodeAdapterV2({
        instanceId,
        settings: OPENCODE_TEST_SETTINGS,
        environment: {},
      }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-opencode-adopt"),
        modelSelection,
        runtimePolicy: runtimePolicy("full-access"),
      });
      const now = yield* DateTime.now;
      // The placeholder row the orchestrator creates for a first run: no
      // native identity yet. The adapter must bind the created session to
      // this row instead of minting a second session-keyed row.
      const placeholder: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("thread:provider:opencode:native-thread:pending:run:adopt:1"),
        driver: OPENCODE_PROVIDER,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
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
      const adopted = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: runtimePolicy("full-access"),
        existingProviderThread: placeholder,
      });
      assert.equal(adopted.id, placeholder.id);
      assert.equal(adopted.nativeThreadRef?.nativeId, "ses_native_1");
      // Without a handed-over row the adapter still derives its own id.
      const minted = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: runtimePolicy("full-access"),
      });
      assert.notEqual(minted.id, placeholder.id);
      assert.equal(minted.nativeThreadRef?.nativeId, "ses_native_2");
      // OpenCode names a session from its first prompt only when create
      // leaves the title unset, so the adapter never sends one.
      for (const input of createInputs) {
        assert.notProperty(input, "title");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );

  it("maps native permission families to orchestration request kinds", () => {
    assert.equal(openCodePermissionRequestKind("bash"), "command");
    assert.equal(openCodePermissionRequestKind("read"), "file-read");
    assert.equal(openCodePermissionRequestKind("grep"), "file-read");
    assert.equal(openCodePermissionRequestKind("external_directory"), "file-read");
    assert.equal(openCodePermissionRequestKind("external_directory", "edit"), "file-change");
    assert.equal(openCodePermissionRequestKind("edit"), "file-change");
    assert.equal(openCodePermissionRequestKind("apply_patch"), "file-change");
    assert.equal(openCodePermissionRequestKind("todowrite"), "command");
    assert.equal(openCodePermissionRequestKind("custom", "todowrite"), "command");
  });

  it("maps OpenCode tools to semantic turn-item families", () => {
    assert.equal(openCodeToolProjectionKind("bash"), "command_execution");
    assert.equal(openCodeToolProjectionKind("edit"), "file_change");
    assert.equal(openCodeToolProjectionKind("read"), "dynamic_tool");
    assert.equal(openCodeToolProjectionKind("lsp"), "file_search");
    assert.equal(openCodeToolProjectionKind("websearch"), "web_search");
    assert.equal(openCodeToolProjectionKind("codesearch"), "web_search");
    assert.equal(openCodeToolProjectionKind("todowrite"), "dynamic_tool");
    assert.equal(openCodeToolProjectionKind("custom_tool"), "dynamic_tool");
  });

  it("does not take a tool of an MCP server for one of OpenCode's own", () => {
    for (const name of [
      "github_edit_issue",
      "openviking_search",
      "notes_write",
      "remote_bash",
      "web_page_reader",
    ])
      assert.equal(openCodeToolProjectionKind(name), "dynamic_tool", name);
    assert.equal(openCodeToolProjectionKind("apply_patch"), "file_change");
    assert.equal(openCodeToolProjectionKind("code_search"), "web_search");
    assert.equal(openCodeToolProjectionKind("lsp_diagnostics"), "file_search");
  });

  it("maps runtime modes to safe OpenCode permission rules", () => {
    const approvalRequired = openCodePermissionRules(runtimePolicy("approval-required"));
    assert.equal(permissionAction(approvalRequired, "read"), "allow");
    assert.equal(permissionAction(approvalRequired, "edit"), "ask");
    assert.equal(permissionAction(approvalRequired, "bash"), "ask");
    assert.equal(permissionAction(approvalRequired, "doom_loop"), "ask");
    assert.equal(permissionAction(approvalRequired, "unknown_plugin_tool"), "ask");
    assert.equal(permissionAction(approvalRequired, "question"), "allow");

    const autoAcceptEdits = openCodePermissionRules(runtimePolicy("auto-accept-edits"));
    assert.equal(permissionAction(autoAcceptEdits, "edit"), "allow");
    assert.equal(permissionAction(autoAcceptEdits, "bash"), "ask");

    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    assert.equal(permissionAction(fullAccess, "bash"), "allow");
    assert.equal(permissionAction(fullAccess, "edit"), "allow");
    const fullAccessRulesCopiedToTaskChildren = fullAccess.filter(
      (rule) => rule.permission === "external_directory" || rule.action === "deny",
    );
    assert.equal(
      permissionAction(fullAccessRulesCopiedToTaskChildren, "external_directory"),
      "allow",
    );

    const granularApproval = openCodePermissionRules(
      runtimePolicy("full-access", {
        approvalPolicy: { granular: { request_permissions: true } },
      }),
    );
    assert.equal(permissionAction(granularApproval, "bash"), "ask");
    assert.equal(permissionAction(granularApproval, "read"), "allow");

    const approvalRequiredWorkspaceWrite = openCodePermissionRules(
      runtimePolicy("approval-required", {
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/opencode-workspace"],
          networkAccess: false,
        },
      }),
    );
    assert.equal(permissionAction(approvalRequiredWorkspaceWrite, "edit"), "ask");
  });

  it("enforces non-interactive sandbox policy through OpenCode permissions", () => {
    const readOnly = openCodePermissionRules(
      runtimePolicy("full-access", {
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "readOnly",
          access: { type: "fullAccess" },
          networkAccess: false,
        },
      }),
    );
    assert.equal(permissionAction(readOnly, "read"), "allow");
    assert.equal(permissionAction(readOnly, "edit"), "deny");
    assert.equal(permissionAction(readOnly, "bash"), "deny");
    assert.equal(permissionAction(readOnly, "webfetch"), "deny");
    assert.equal(permissionAction(readOnly, "doom_loop"), "deny");
    assert.equal(permissionAction(readOnly, "unknown_plugin_tool"), "deny");
    assert.equal(permissionAction(readOnly, "external_directory"), "allow");

    const workspaceWrite = openCodePermissionRules(
      runtimePolicy("auto-accept-edits", {
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/opencode-workspace"],
          networkAccess: true,
        },
      }),
    );
    assert.equal(permissionAction(workspaceWrite, "edit"), "allow");
    assert.equal(permissionAction(workspaceWrite, "bash"), "deny");
    assert.equal(permissionAction(workspaceWrite, "webfetch"), "allow");
    assert.deepInclude(workspaceWrite, {
      permission: "external_directory",
      pattern: "/tmp/opencode-workspace/*",
      action: "allow",
    });

    try {
      registerAgentBehavior(() => ({ ...DEFAULT_AGENT_BEHAVIOR, subagents: "none" }));
      assert.equal(
        permissionAction(openCodePermissionRules(runtimePolicy("full-access")), "task"),
        "deny",
      );
      assert.equal(
        permissionAction(openCodePermissionRules(runtimePolicy("auto-accept-edits")), "task"),
        "deny",
      );
    } finally {
      registerAgentBehavior(() => DEFAULT_AGENT_BEHAVIOR);
    }
  });

  it.effect("treats each todo update as a completed snapshot", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("todo-snapshot", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "todo.updated",
          properties: {
            sessionID: "root",
            todos: [
              { content: "Inspect the harness state", status: "in_progress", priority: "high" },
              { content: "Verify the projection", status: "pending", priority: "medium" },
            ],
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: {
              id: "assistant",
              sessionID: "root",
              role: "assistant",
              time: { created: 1, completed: 2 },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "busy" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "idle" } },
        }),
      );
      const events = yield* Fiber.join(received);
      const item = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "todo_list"
          ? [event.turnItem]
          : [],
      )[0];
      assert.equal(item?.status, "completed");
      assert.deepEqual(
        item?.steps.map((step) => step.status),
        ["running", "pending"],
      );
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
  );

  it("preserves OpenCode's recursion guard on task-created child sessions", () => {
    const childRules = openCodeChildPermissionRules(
      openCodePermissionRules(runtimePolicy("full-access")),
      [{ permission: "task", pattern: "*", action: "deny" }],
    );

    assert.equal(permissionAction(childRules, "read"), "allow");
    assert.equal(permissionAction(childRules, "bash"), "allow");
    assert.equal(permissionAction(childRules, "task"), "deny");

    const approvalRequiredPolicy = runtimePolicy("approval-required");
    const parentRules = openCodePermissionRules(approvalRequiredPolicy);
    const childApprovalRules = openCodeChildPermissionRules(
      openCodePermissionRules(approvalRequiredPolicy),
      [
        ...parentRules.filter((rule) => rule.action === "deny"),
        { permission: "task", pattern: "*", action: "deny" },
      ],
    );
    assert.equal(permissionAction(childApprovalRules, "bash"), "ask");
    assert.equal(permissionAction(childApprovalRules, "task"), "deny");

    const fullAccessChildRules = openCodeChildPermissionRules(
      openCodePermissionRules(runtimePolicy("full-access")),
      [{ permission: "task", pattern: "*", action: "deny" }],
    );
    const reappliedRules = openCodeChildPermissionRules(
      parentRules,
      fullAccessChildRules,
      openCodePermissionRules(runtimePolicy("full-access")),
    );
    assert.equal(permissionAction(reappliedRules, "bash"), "ask");
    assert.equal(permissionAction(reappliedRules, "task"), "deny");
  });

  it("keeps a child's own rules from loosening the parent's policy", () => {
    const supervised = openCodePermissionRules(runtimePolicy("approval-required"));
    const readOnly = openCodePermissionRules(
      runtimePolicy("approval-required", {
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      }),
    );
    // OpenCode adds project-configured allows (experimental.primary_tools) to a new child.
    const childAllows = [
      { permission: "bash", pattern: "*", action: "allow" as const },
      { permission: "edit", pattern: "*", action: "allow" as const },
      { permission: "*", pattern: "*", action: "allow" as const },
    ];
    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };

    const supervisedChild = openCodeChildPermissionRules(supervised, [...childAllows, taskDeny]);
    assert.equal(permissionAction(supervisedChild, "bash"), "ask");
    assert.equal(permissionAction(supervisedChild, "edit"), "ask");
    assert.equal(permissionAction(supervisedChild, "unknown_plugin_tool"), "ask");
    assert.equal(permissionAction(supervisedChild, "task"), "deny");

    const readOnlyChild = openCodeChildPermissionRules(readOnly, [...childAllows, taskDeny]);
    assert.equal(permissionAction(readOnlyChild, "bash"), "deny");
    assert.equal(permissionAction(readOnlyChild, "edit"), "deny");
    assert.equal(permissionAction(readOnlyChild, "task"), "deny");
  });

  it("replaces a resumed child's earlier parent rules when the mode changes after a restart", () => {
    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    const supervised = openCodePermissionRules(runtimePolicy("approval-required"));
    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };

    // Read back after a restart, so the parent rules written into the child are unknown.
    const lowered = openCodeChildPermissionRules(
      supervised,
      openCodeChildPermissionRules(fullAccess, [taskDeny]),
    );
    assert.equal(permissionAction(lowered, "bash"), "ask");
    assert.equal(permissionAction(lowered, "edit"), "ask");
    assert.equal(permissionAction(lowered, "external_directory"), "ask");
    assert.equal(permissionAction(lowered, "task"), "deny");

    const raised = openCodeChildPermissionRules(
      fullAccess,
      openCodeChildPermissionRules(supervised, [taskDeny]),
    );
    assert.equal(permissionAction(raised, "read"), "allow");
    assert.equal(permissionAction(raised, "bash"), "allow");
    assert.equal(permissionAction(raised, "edit"), "allow");
    assert.equal(permissionAction(raised, "task"), "deny");
  });

  it("keeps a child written without the marker within the parent's policy", () => {
    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    const supervised = openCodePermissionRules(runtimePolicy("approval-required"));
    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
    const persisted = [...fullAccess, taskDeny];

    for (const previousParentRules of [[], fullAccess]) {
      const resumed = openCodeChildPermissionRules(supervised, persisted, previousParentRules);
      assert.equal(permissionAction(resumed, "bash"), "ask");
      assert.equal(permissionAction(resumed, "external_directory"), "ask");
      assert.equal(permissionAction(resumed, "task"), "deny");
    }
  });

  it("preserves a child deny across a stricter mode and back", () => {
    const full = openCodePermissionRules(runtimePolicy("full-access"));
    const restricted = openCodePermissionRules(runtimePolicy("approval-required"));
    const child = openCodeChildPermissionRules(full, [
      { permission: "bash", pattern: "*", action: "deny" },
    ]);
    const tightened = openCodeChildPermissionRules(restricted, child, full);
    assert.equal(permissionAction(tightened, "bash"), "deny");
    assert.equal(
      permissionAction(openCodeChildPermissionRules(full, tightened, restricted), "bash"),
      "deny",
    );
  });

  it("uses the next native user message as the exclusive fork and revert boundary", () => {
    const first = providerTurn({ id: "turn:first", ordinal: 1, nativeId: "msg-user-1" });
    const synthetic = providerTurn({ id: "turn:synthetic", ordinal: 2, nativeId: null });
    const third = providerTurn({ id: "turn:third", ordinal: 3, nativeId: "msg-user-3" });

    assert.equal(
      openCodeBoundaryAfterProviderTurn([third, first, synthetic], first.id),
      "msg-user-3",
    );
    assert.isUndefined(openCodeBoundaryAfterProviderTurn([first, synthetic, third], third.id));
  });
});

it.effect.each([false, true])(
  "OpenCode rewind forks history and validates the retained boundary, invalid=%s",
  (invalid) =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const nativeSessionId = "rewind-source";
      const forkId = "rewind-fork";
      const calls: string[] = [];
      const removed = {
        info: { id: "first-user", sessionID: nativeSessionId, role: "user", time: { created: 1 } },
        parts: [],
      };
      const harness = yield* makeOpenCodeRuntimeHarness("rewind-fork", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => events.close(), { once: true });
            return { stream: events.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: nativeSessionId, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: { id: sessionID, time: { created: 1, updated: 2 } },
          }),
          messages: async ({ sessionID }: { sessionID: string }) => ({
            data: sessionID === nativeSessionId || invalid ? [removed] : [],
          }),
          fork: async ({ sessionID, messageID }: { sessionID: string; messageID: string }) => {
            assert.equal(sessionID, nativeSessionId);
            assert.equal(messageID, "first-user");
            calls.push("fork");
            return { data: { id: forkId, time: { created: 1, updated: 2 } } };
          },
          update: async () => {
            calls.push("permissions");
            return { data: {} };
          },
          delete: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`delete:${sessionID}`);
            return { data: true };
          },
          revert: async () => {
            throw new Error("Native revert would change workspace files");
          },
        },
      });
      const effect = harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("rewind-checkpoint"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [],
      });
      if (invalid) {
        const error = yield* effect.pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterRollbackThreadError");
        // The rejected fork is not left behind with a copy of the history.
        assert.deepEqual(calls, ["fork", `delete:${forkId}`]);
      } else {
        const result = yield* effect;
        assert.equal(result.providerThread.nativeThreadRef?.nativeId, forkId);
        assert.equal(result.messages.length, 0);
        assert.deepEqual(calls, ["fork", "permissions"]);
      }
    }).pipe(
      Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)),
      Effect.scoped,
    ),
);

it.effect("OpenCode keeps a fork's copied history when its first prompt is rewound", () =>
  Effect.gen(function* () {
    const events = asyncEventStream();
    const nativeSessionId = "fork-source";
    const forkId = "fork-rewound";
    const boundaries: Array<string> = [];
    const message = (id: string, role: "user" | "assistant") => ({
      info: { id, sessionID: nativeSessionId, role, time: { created: 1 } },
      parts: [],
    });
    const copied = [message("copied-user", "user"), message("copied-answer", "assistant")];
    const harness = yield* makeOpenCodeRuntimeHarness("fork-rewind", nativeSessionId, {
      event: {
        subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
          options.signal?.addEventListener("abort", () => events.close(), { once: true });
          return { stream: events.stream };
        },
      },
      session: {
        create: async () => ({ data: { id: nativeSessionId, time: { created: 1, updated: 1 } } }),
        get: async ({ sessionID }: { sessionID: string }) => ({
          data: { id: sessionID, time: { created: 1, updated: 2 } },
        }),
        messages: async ({ sessionID }: { sessionID: string }) => ({
          data: sessionID === nativeSessionId ? [...copied, message("own-user", "user")] : copied,
        }),
        fork: async ({ messageID }: { messageID: string }) => {
          boundaries.push(messageID);
          return { data: { id: forkId, time: { created: 1, updated: 2 } } };
        },
        update: async () => ({ data: {} }),
        delete: async () => ({ data: true }),
      },
    });
    const result = yield* harness.runtime.rollbackThread({
      providerThread: {
        ...harness.providerThread,
        forkedFrom: { providerThreadId: harness.providerThread.id },
      },
      target: {
        type: "thread_start",
        checkpointId: CheckpointId.make("fork-rewind-checkpoint"),
        appRunOrdinal: 0,
      },
      providerThreadTurns: [providerTurn({ id: "turn:own", ordinal: 1, nativeId: "own-user" })],
    });
    // Cut before the fork's own first prompt, not the first prompt it copied.
    assert.deepEqual(boundaries, ["own-user"]);
    assert.equal(result.providerThread.nativeThreadRef?.nativeId, forkId);
  }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)), Effect.scoped),
);

it.effect("OpenCode v1 steerTurn preserves system prompt and plan agent", () =>
  Effect.gen(function* () {
    const nativeSessionId = "native-opencode-steer-system";
    const nativeEvents = asyncEventStream();
    const prompts: Array<{ readonly system?: string; readonly agent?: string }> = [];
    const client = {
      event: {
        subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
          options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
          return { stream: nativeEvents.stream };
        },
      },
      session: {
        create: async () => ({
          data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
        }),
        get: async () => ({
          data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
        }),
        promptAsync: async (input: { readonly system?: string; readonly agent?: string }) => {
          prompts.push({
            ...(input.system === undefined ? {} : { system: input.system }),
            ...(input.agent === undefined ? {} : { agent: input.agent }),
          });
          return { data: true };
        },
        status: async () => ({ data: { [nativeSessionId]: { type: "busy" as const } } }),
        messages: async () => ({ data: [] }),
        children: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
      },
      mcp: { add: async () => ({ data: true }) },
    };
    const harness = yield* makeOpenCodeRuntimeHarness("steer-system", nativeSessionId, client, {
      hasT3Mcp: true,
      isSubagent: false,
      interactionMode: "plan",
    });
    yield* harness.startTurn();
    const running = yield* harness.awaitTurn("running");
    assert.include(prompts[0]?.system ?? "", "SSHCode orchestration");
    assert.strictEqual(prompts[0]?.agent, "plan");

    yield* harness.runtime.steerTurn({
      threadId: harness.threadId,
      runId: harness.runId,
      providerThread: harness.providerThread,
      providerTurnId: running.id,
      message: {
        messageId: MessageId.make("message-opencode-steer-system"),
        text: "Adjust the plan",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    });
    assert.lengthOf(prompts, 2);
    assert.include(
      prompts[1]?.system ?? "",
      "SSHCode orchestration",
      "OpenCode v1 steerTurn must include the system prompt on session.promptAsync",
    );
    assert.strictEqual(prompts[1]?.system, prompts[0]?.system);
    assert.strictEqual(prompts[1]?.agent, "plan");
  }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)), Effect.scoped),
);

it.effect("publishes a text part only once it holds more than whitespace", () =>
  Effect.gen(function* () {
    const nativeEvents = asyncEventStream();
    const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
    const nativeSessionId = "ses_whitespace_text";
    let promptId = "";
    const harness = yield* makeOpenCodeRuntimeHarness("whitespace-text", nativeSessionId, {
      event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
      session: {
        create: async () => ({
          data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
        }),
        promptAsync: async (input: { readonly messageID?: string }) => {
          promptId = input.messageID ?? "";
          return { data: true };
        },
        status: async () => ({ data: { [nativeSessionId]: { type: "idle" as const } } }),
        messages: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
        children: async () => ({ data: [] }),
      },
    });
    yield* harness.startTurn();
    const received = yield* harness.runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* push({
      type: "message.updated",
      properties: {
        sessionID: nativeSessionId,
        info: {
          id: promptId,
          role: "user",
          time: { created: 1 },
        },
      },
    });
    yield* push({
      type: "message.updated",
      properties: {
        sessionID: nativeSessionId,
        info: {
          id: "msg-assistant",
          role: "assistant",
          time: { created: 1 },
          parentID: promptId,
        },
      },
    });
    const textPart = (id: string, text: string, end?: number) =>
      push({
        type: "message.part.updated",
        properties: {
          part: {
            id,
            sessionID: nativeSessionId,
            messageID: "msg-assistant",
            type: "text",
            text,
            time: { start: 1, ...(end === undefined ? {} : { end }) },
          },
        },
      });
    yield* textPart("part-blank", "\n\n");
    yield* textPart("part-blank", "\n\n", 2);
    yield* textPart("part-real", "\n\n");
    yield* textPart("part-real", "\n\nHello");
    yield* textPart("part-real", "\n\nHello", 3);
    yield* textPart("part-shown", "Draft");
    yield* textPart("part-shown", " ", 4);
    yield* push({
      type: "session.status",
      properties: { sessionID: nativeSessionId, status: { type: "idle" } },
    });
    const events = Array.from(yield* Fiber.join(received));
    const texts = (id: string) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.nativeItemRef?.nativeId === id
          ? [[event.turnItem.text, event.turnItem.status]]
          : [],
      );
    assert.deepEqual(texts("part-blank"), []);
    assert.deepEqual(texts("part-real")[0], ["\n\nHello", "running"]);
    assert.deepEqual(texts("part-real").at(-1), ["\n\nHello", "completed"]);
    assert.deepEqual(texts("part-shown")[0], ["Draft", "running"]);
    assert.deepEqual(texts("part-shown").at(-1), [" ", "completed"]);
    const nodeIds = events.flatMap((event) =>
      event.type === "node.updated" && event.node.kind === "assistant_message"
        ? [event.node.nativeItemRef?.nativeId]
        : [],
    );
    assert.deepEqual([...new Set(nodeIds)], ["part-real", "part-shown"]);
    const messages = events.flatMap((event) =>
      event.type === "message.updated" && event.message.role === "assistant"
        ? [event.message.text]
        : [],
    );
    assert.notInclude(messages, "\n\n");
  }).pipe(Effect.provide(Layer.merge(IdAllocator.layer, McpProviderSessions.layer)), Effect.scoped),
);
