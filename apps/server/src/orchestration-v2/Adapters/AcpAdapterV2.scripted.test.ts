/** Turns against an agent played by the test itself, without a process: what it sends, when. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@t3tools/provider-acp/server/adapter";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import { AcpRegistryAdapterV2Driver } from "@t3tools/provider-acp-registry/server";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { makeAcpRegistryAdapterV2 } from "@t3tools/provider-acp-registry/testing";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { GrokSettings } from "@t3tools/provider-grok/settings";
import { makeGrokAcpAdapterFlavor } from "@t3tools/provider-grok/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import { vi } from "vite-plus/test";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);
const firstInstanceId = ProviderInstanceId.make("acp-scripted");
const threadId = ThreadId.make("thread-acp-scripted");
const sessionId = "scripted-session";
const grokSettings = Schema.decodeSync(GrokSettings)({});
const registrySettings = Schema.decodeUnknownEffect(AcpRegistryAdapterV2Driver.configSchema);

/** One opened session of an agent whose every message the test sends. */
const openAgent = Effect.fnUntraced(function* (
  options: {
    readonly program?: string;
    readonly flavor?: Partial<AcpAdapterV2Flavor>;
    readonly runtime?: Partial<Runtime>;
    readonly protocolVersion?: number;
    readonly steeringExtension?: boolean;
    readonly imagePrompts?: boolean;
    readonly clientTerminals?: boolean;
    readonly setup?: Partial<AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"]>;
    readonly policy?: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>;
    readonly modelOptions?: NonNullable<ModelSelection["options"]>;
    /** Another account of the same program. */
    readonly instanceId?: ProviderInstanceId;
    /** The thread of an earlier opening, to go on with. */
    readonly resume?: OrchestrationV2ProviderThread;
  } = {},
) {
  const instanceId = options.instanceId ?? firstInstanceId;
  const modelSelection: ModelSelection = {
    instanceId,
    model: options.program === "antigravity" ? ANTIGRAVITY_DEFAULT_MODEL : "default",
    ...(options.modelOptions === undefined ? {} : { options: options.modelOptions }),
  };
  const handlers: { -readonly [K in keyof Runtime]?: unknown } = {};
  const keep = (name: keyof Runtime) => (handler: unknown) =>
    Effect.sync(() => {
      handlers[name] = handler;
    });
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const updates: Array<Parameters<Runtime["handleSessionUpdate"]>[0]> = [];
  let prompt = yield* Deferred.make<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>();
  const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
    sessionId,
    initializeResult: {
      protocolVersion: options.protocolVersion ?? 1,
      agentCapabilities: {
        loadSession: true,
        ...(options.imagePrompts ? { promptCapabilities: { image: true } } : {}),
      },
      ...(options.steeringExtension ? { _meta: { steering: { supported: true } } } : {}),
    },
    sessionSetupResult: { sessionId, ...options.setup },
    modelConfigId: undefined,
  };
  const prompts = yield* Queue.unbounded<void>();
  const fake = new Proxy(
    {
      start: () => Effect.succeed(started),
      loadSession: () => Effect.succeed(started),
      getEvents: () => Stream.never,
      drainEvents: Effect.void,
      getModeState: Effect.succeed(undefined),
      getConfigOptions: Effect.succeed([]),
      handleRequestPermission: keep("handleRequestPermission"),
      handleElicitation: keep("handleElicitation"),
      handleReadTextFile: keep("handleReadTextFile"),
      handleSessionUpdate: (handler) =>
        Effect.sync(() => {
          updates.push(handler);
          handlers.handleSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
            Effect.forEach(updates, (update) => update(notification), { discard: true });
        }),
      isPromptActive: Effect.suspend(() => Effect.map(Deferred.isDone(prompt), (done) => !done)),
      cancel: Effect.suspend(() => Deferred.succeed(prompt, { stopReason: "cancelled" })).pipe(
        Effect.asVoid,
      ),
      closeSession: () => Effect.succeed({}),
      processContainment: "none",
      prompt: (_payload, promptOptions) =>
        Effect.gen(function* () {
          prompt = yield* Deferred.make<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>();
          if (promptOptions?.dispatched)
            yield* Deferred.succeed(promptOptions.dispatched, undefined);
          yield* Queue.offer(prompts, undefined);
          return yield* Deferred.await(prompt);
        }),
      ...options.runtime,
    } satisfies Partial<Runtime> as unknown as Runtime,
    {
      get: (target, name: keyof Runtime) =>
        target[name] ?? (String(name).startsWith("handle") ? keep(name) : undefined),
    },
  );
  let runtimeInput: AcpAdapterV2RuntimeInput;
  const makeRuntime = (input: AcpAdapterV2RuntimeInput) => {
    runtimeInput = input;
    return Effect.succeed(fake);
  };
  const common = {
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: {
      offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
        Effect.sync(() => void offers.push(request)),
    },
  };
  const adapter = yield* options.program === undefined
    ? makeAcpAdapterV2({
        ...common,
        ...(options.clientTerminals ? { clientTerminals: {} } : {}),
        flavor: {
          driver: ProviderDriverKind.make("acp-test"),
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
          ...options.flavor,
        },
      })
    : options.program === "antigravity"
      ? makeAntigravityAdapterV2({
          ...common,
          makeRuntime: () => Effect.succeed(fake),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        })
      : makeAcpRegistryAdapterV2({
          ...common,
          environment: {},
          settings: yield* registrySettings({ agentId: options.program }),
          makeRuntime,
        }).pipe(
          Effect.provide(
            Layer.mock(AcpRegistryCatalog)({
              resolve: () => Effect.die("the runtime is injected"),
            }),
          ),
        );
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
    ...options.policy,
  });
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-scripted"),
    modelSelection,
    runtimePolicy,
    ...(options.resume === undefined
      ? {}
      : { initialNativeThreadId: sessionId, initialProviderItemIdentityVersion: 2 as const }),
  });
  const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
  yield* session.events.pipe(
    Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
    Effect.ignore,
    Effect.forkScoped,
  );
  const providerThread =
    options.resume === undefined
      ? yield* session.ensureThread({ threadId, modelSelection, runtimePolicy })
      : yield* session.resumeThread({
          providerThread: options.resume,
          modelSelection,
          runtimePolicy,
        });
  const now = yield* DateTime.now;
  const turn = (
    ordinal: number,
    message: Partial<ProviderAdapter.ProviderAdapterV2TurnInput["message"]> = {},
    policy: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
  ): ProviderAdapter.ProviderAdapterV2TurnInput => ({
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project-acp-scripted"),
      title: "Scripted agent",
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
    threadId,
    runId: RunId.make(`run-${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-${ordinal}`),
    rootNodeId: NodeId.make(`node-${ordinal}`),
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${ordinal}`),
      text: "Do it.",
      attachments: [],
      ...message,
    },
    modelSelection,
    runtimePolicy: { ...runtimePolicy, ...policy },
  });
  const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
  return {
    session,
    providerThread,
    events,
    prompted: Queue.take(prompts),
    offers,
    turn,
    settle,
    runtimeInput: () => runtimeInput,
    steerFirstTurn: (
      messageId: MessageId,
      attachments: ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"] = [],
    ) => {
      const running = events.findLast((event) => event.type === "provider_turn.updated")!;
      return session.steerTurn({
        threadId,
        runId: turn(1).runId,
        providerThread,
        providerTurnId: running.providerTurn.id,
        message: turn(1, { messageId, text: "Also test.", attachments }).message,
      });
    },
    dialogue: () =>
      events.flatMap((event) =>
        event.type === "steer.updated" && event.status === "completed" && event.atPromptStart
          ? [event.messageId]
          : event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              !event.turnItem.streaming
            ? [event.turnItem.text]
            : [],
      ),
    handler: <K extends keyof Runtime>(name: K) =>
      handlers[name] as Runtime[K] extends (handler: infer H) => unknown ? H : never,
    send: (update: EffectAcpSchema.SessionUpdate, session = sessionId) =>
      (handlers.handleSessionUpdate as Parameters<Runtime["handleSessionUpdate"]>[0])({
        sessionId: session,
        update,
      }),
    say: (text: string) =>
      (handlers.handleSessionUpdate as Parameters<Runtime["handleSessionUpdate"]>[0])({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      }),
    endPrompt: (result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" }) =>
      Effect.suspend(() => Deferred.succeed(prompt, result)).pipe(Effect.andThen(settle)),
    failPrompt: (error: EffectAcpErrors.AcpError) =>
      Effect.suspend(() => Deferred.fail(prompt, error)).pipe(Effect.andThen(settle)),
    /** The last state of every item, in the order they first appeared. */
    items: () => {
      const items = new Map<string, OrchestrationV2TurnItem>();
      for (const event of events)
        if (event.type === "turn_item.updated") items.set(event.turnItem.id, event.turnItem);
      return [...items.values()];
    },
  };
});

const messages = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.flatMap((item) => (item.type === "assistant_message" ? [item.text] : []));

it.effect.each(["hermes", "antigravity"])(
  "%s releases the opening ACP paragraph before the next text batch",
  (program) =>
    Effect.gen(function* () {
      const agent = yield* openAgent({
        program,
        runtime: { setSessionModel: () => Effect.succeed({}), setMode: () => Effect.succeed({}) },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      const replies = () =>
        agent.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        );
      yield* agent.say("One");
      yield* agent.say(" two");
      yield* TestClock.adjust(20);
      yield* agent.say(".\n");
      yield* agent.say("\n");
      yield* agent.settle;
      const paragraph = "One two.\n\n";
      assert.deepEqual(replies(), ["One", paragraph]);
      yield* agent.say("Three.\n\n");
      yield* TestClock.adjust(30);
      assert.deepEqual(replies(), ["One", paragraph]);
      yield* TestClock.adjust(20);
      assert.deepEqual(replies(), ["One", paragraph, paragraph + "Three.\n\n"]);
      yield* agent.say("Done.");
      yield* agent.endPrompt();
      yield* TestClock.adjust(50);
      assert.deepEqual(replies().slice(3), [paragraph + "Three.\n\nDone."]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("shows Kimi Code session warnings once on the next turn, without waking the agent", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({ program: "kimi-code" });
    // Kimi Code 2.12 reports configuration and MCP failures after session/new returns.
    const warning = (title: string, description: string) =>
      ({ sessionUpdate: "notice", severity: "warning", title, description }) as const;
    const config = warning("Configuration", "Ignored invalid config section [model].");
    yield* agent.send(config);
    yield* agent.send(config);
    yield* agent.send(warning("Other", "Other session"), "other");
    yield* agent.handler("handleSessionUpdate")({
      sessionId,
      _meta: { isReplay: true },
      update: warning("Old", "From history"),
    });
    yield* agent.send(warning("Model request failed; retrying (attempt 2)", "in 2s · timeout"));
    yield* agent.send(warning("MCP server not connected", "Project search is unavailable."));
    const notices = () =>
      agent
        .items()
        .flatMap((item) => (item.type === "system_notice" ? [[item.runId, item.message]] : []));
    assert.deepEqual(agent.offers, []);
    for (const n of [1, 2]) {
      yield* agent.session.startTurn(agent.turn(n));
      yield* agent.settle;
      yield* agent.say("Done.");
      yield* agent.endPrompt();
      if (n === 1) yield* agent.send(warning("Model replaced", "Using a different model."));
    }
    assert.deepEqual(notices(), [
      ["run-1", "Configuration\n\nIgnored invalid config section [model]."],
      ["run-1", "MCP server not connected\n\nProject search is unavailable."],
      ["run-2", "Model replaced\n\nUsing a different model."],
    ]);
    assert.deepEqual(messages(agent.items()), ["Done.", "Done."]);
    assert.deepEqual(agent.offers, []);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["before", "after"])(
  "a session warning just %s a prompt starts cannot make an empty answer succeed",
  (timing) =>
    Effect.gen(function* () {
      const agent = yield* openAgent({ program: "kimi-code" });
      const warn = agent.send({
        sessionUpdate: "notice",
        severity: "warning",
        title: "Model unavailable",
      });
      if (timing === "before") yield* warn;
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      if (timing === "after") yield* warn;
      yield* agent.endPrompt();
      assert.deepEqual(
        agent.events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
        ["failed"],
      );
      assert.lengthOf(
        agent.items().filter((item) => item.type === "system_notice"),
        1,
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["preparing", "queueing"] as const)(
  "a steer cannot overtake a prompt while %s",
  (stage) =>
    Effect.gen(function* () {
      const preparing = yield* Deferred.make<void>();
      const queued = yield* Deferred.make<void>();
      const send = yield* Deferred.make<void>();
      const order: string[] = [];
      const agent = yield* openAgent({
        steeringExtension: true,
        runtime: {
          awaitPromptQueued: stage === "queueing" ? Deferred.await(queued) : Effect.void,
          prompt: (_payload, options) =>
            Effect.gen(function* () {
              if (stage === "queueing") yield* Deferred.succeed(options!.dispatched!, undefined);
              yield* Deferred.succeed(preparing, undefined);
              yield* Deferred.await(send);
              order.push("session/prompt");
              if (stage === "preparing") yield* Deferred.succeed(options!.dispatched!, undefined);
              yield* Deferred.succeed(queued, undefined);
              return yield* Effect.never;
            }),
          request: (method) =>
            Effect.sync(() => {
              order.push(method);
              return { outcome: "injected" };
            }),
        },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* Deferred.await(preparing);
      const steer = yield* agent
        .steerFirstTurn(MessageId.make("early"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(send, undefined);
      yield* Fiber.join(steer);
      assert.deepEqual(order, ["session/prompt", "_session/steering"]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each([
  ["preparing", "Stop"],
  ["queueing", "Stop"],
  ["preparing", "a dead agent"],
] as const)("a steer waiting behind a prompt that is %s is handed back by %s", ([stage, end]) =>
  Effect.gen(function* () {
    const preparing = yield* Deferred.make<void>();
    const dead = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
    const sent: string[] = [];
    const agent = yield* openAgent({
      steeringExtension: true,
      runtime: {
        awaitPromptQueued: Deferred.await(dead).pipe(Effect.ignore),
        prompt: (_payload, options) =>
          Effect.gen(function* () {
            if (stage === "queueing") yield* Deferred.succeed(options!.dispatched!, undefined);
            yield* Deferred.succeed(preparing, undefined);
            return yield* Deferred.await(dead);
          }),
        cancel: Effect.void,
        request: (method) => Effect.sync(() => void sent.push(method)),
      },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* Deferred.await(preparing);
    const steer = yield* agent
      .steerFirstTurn(MessageId.make("early"))
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    if (end === "Stop") {
      const running = agent.events.findLast((event) => event.type === "provider_turn.updated")!;
      yield* agent.session
        .interruptTurn({
          providerThread: agent.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
    } else
      yield* Deferred.fail(
        dead,
        new EffectAcpErrors.AcpTransportError({ detail: "gone", cause: undefined }),
      );
    for (let step = 0; step < 40; step += 1) yield* TestClock.adjust("1 second");
    const refused = yield* Fiber.join(steer);
    assert.equal(refused._tag, "ProviderAdapterSteerRunUnsupportedError");
    assert.deepEqual(sent, []);
    assert.deepEqual(
      agent.events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
      [end === "Stop" ? "interrupted" : "failed"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("places a steer read before its acknowledgement between the two replies only once", () =>
  Effect.gen(function* () {
    let extension: AcpAdapterV2ExtensionContext;
    const messageId = MessageId.make("also");
    const delivered = Effect.suspend(() => extension.steerRead({ sessionId, messageId }));
    const agent = yield* openAgent({
      flavor: {
        steerReportsRead: true,
        registerExtensions: (context) =>
          Effect.sync(() => {
            extension = context;
          }),
        // Qwen can drain the queue before its midTurnSendNow request returns.
        steer: () => delivered,
      },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("Working.");
    yield* agent.steerFirstTurn(messageId);
    yield* agent.say("Test ");
    yield* delivered;
    yield* agent.say("passed.");
    yield* agent.endPrompt();
    assert.deepEqual(agent.dialogue(), ["Working.", messageId, "Test passed."]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("prepares the eight command servers once for an ACP session, across prompts", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const registrations: string[][] = [];
    const names = Array.from({ length: 8 }, (_, index) => `files-${index}`);
    yield* sessions.set({
      environmentId: EnvironmentId.make("fixture"),
      threadId,
      providerInstanceId: firstInstanceId,
      providerSessionId: "scripted",
      endpoint: "https://example.invalid/mcp",
      authorizationHeader: "fixture",
      browserToolsAvailable: false,
      tools: {
        fingerprint: "eight",
        disabledSkills: [],
        servers: names.map((name) => ({
          name,
          transport: { type: "stdio", command: process.execPath, args: [], env: [] },
        })),
      },
      relayCommands: (session) =>
        Effect.sync(() => {
          registrations.push(session.tools!.servers.map((server) => server.name));
          return session;
        }),
    });
    const agent = yield* openAgent();
    for (const ordinal of [1, 2]) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      yield* agent.say("Here it is.");
      yield* agent.endPrompt();
    }
    assert.deepEqual(registrations, [names]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a question after the chat was opened again keeps the earlier question's card", () =>
  Effect.gen(function* () {
    const ask = Effect.fnUntraced(function* (
      agent: Effect.Success<ReturnType<typeof openAgent>>,
      ordinal: number,
      question: string,
    ) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      const handler = agent.handler("handleElicitation") as Parameters<
        Runtime["handleElicitation"]
      >[0];
      yield* handler(
        {
          sessionId,
          mode: "form",
          message: question,
          requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
        },
        { requestId: "0", method: "session/elicitation" } as never,
      ).pipe(Effect.ignore, Effect.forkScoped);
      yield* agent.settle;
      return agent.items().filter((item) => item.type === "user_input_request");
    });
    const first = yield* openAgent();
    const [before] = yield* ask(first, 1, "Which colour?");
    const again = yield* openAgent({ resume: first.providerThread });
    const [after] = yield* ask(again, 2, "Which size?");
    assert.isDefined(before);
    assert.isDefined(after);
    assert.notEqual(after!.id, before!.id);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a question that comes as a permission request keeps its own card as well", () =>
  Effect.gen(function* () {
    // As Antigravity, which numbers its questions.
    const flavor: Partial<AcpAdapterV2Flavor> = {
      extractPermissionQuestion: ({ toolCall }) => ({
        question: {
          id: toolCall.toolCallId,
          header: "Question",
          question: toolCall.title ?? "",
          options: [{ label: "Yes", description: "Yes" }],
        },
        respond: () => ({ outcome: { outcome: "cancelled" } }),
      }),
    };
    const ask = Effect.fnUntraced(function* (
      agent: Effect.Success<ReturnType<typeof openAgent>>,
      ordinal: number,
      title: string,
    ) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      yield* agent
        .handler("handleRequestPermission")(
          {
            sessionId,
            toolCall: { toolCallId: "interaction_1", title },
            options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
          },
          { requestId: "0", method: "session/request_permission" } as never,
        )
        .pipe(Effect.ignore, Effect.forkScoped);
      yield* agent.settle;
      return agent.items().find((item) => item.type === "user_input_request");
    });
    const first = yield* openAgent({ flavor });
    const before = yield* ask(first, 1, "Which port?");
    const again = yield* openAgent({ flavor, resume: first.providerThread });
    const after = yield* ask(again, 2, "Which name?");
    assert.isDefined(before);
    assert.isDefined(after);
    assert.notEqual(after!.id, before!.id);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a tool id counted from the start again keeps the earlier turn's card", () =>
  Effect.gen(function* () {
    const read = Effect.fnUntraced(function* (
      agent: Effect.Success<ReturnType<typeof openAgent>>,
      ordinal: number,
      title: string,
    ) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      yield* agent.send({ sessionUpdate: "tool_call", toolCallId: "call_1", title, kind: "read" });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "completed",
      });
      yield* agent.endPrompt();
      return agent.items().filter((item) => item.nativeItemRef?.nativeId === "call_1");
    });
    const first = yield* openAgent();
    const before = yield* read(first, 1, "Read alpha.txt");
    // The program was started again and numbers its tools from 1, as it did the first time.
    const again = yield* openAgent({ resume: first.providerThread });
    const after = yield* read(again, 2, "Read beta.txt");
    assert.lengthOf(before, 1);
    assert.lengthOf(after, 1);
    assert.notEqual(after[0]!.id, before[0]!.id);
    assert.notEqual(after[0]!.nodeId, before[0]!.nodeId);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["ordinary", "background", "timer", "monitor", "detached shell"] as const)(
  "a late %s tool update stays on its original card",
  (kind) =>
    Effect.gen(function* () {
      const grok = kind === "monitor" || kind === "detached shell";
      const { makeRuntime: _, ...grokFlavor } = makeGrokAcpAdapterFlavor(
        {
          instanceId: firstInstanceId,
          settings: grokSettings,
          environment: {},
          hostPlatform: "linux",
          selfInvocation: yield* resolveSelfInvocation(),
        },
        "/workspace",
      );
      const agent = yield* openAgent({
        flavor: grok
          ? grokFlavor
          : {
              enablePostSettleContinuation: true,
              steer: () => Effect.void,
              ...(kind === "background"
                ? {
                    isBackgroundCommand: (tool) =>
                      tool.kind === "execute" && tool.status === "inProgress",
                  }
                : {}),
              ...(kind === "timer"
                ? {
                    promptHoldsBackgroundWork: () => false,
                    extractBackgroundTaskId: (tool) => tool.toolCallId,
                    isPersistentBackgroundTool: () => true,
                  }
                : {}),
            },
        runtime: { setSessionModel: () => Effect.succeed({}) },
      });
      const toolCallId = "build";
      const taskId = "00000000-0000-4000-8000-000000000001";
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId,
        title: kind === "monitor" ? "monitor" : "build",
        kind: "execute",
        status: grok ? "completed" : "in_progress",
        rawInput:
          kind === "monitor"
            ? { command: "build", variant: "Monitor", persistent: true }
            : { command: "build" },
        ...(kind === "monitor"
          ? { rawOutput: { type: "Monitor", taskId, persistent: true } }
          : kind === "detached shell"
            ? { rawOutput: { type: "BackgroundTaskStarted", task_id: taskId } }
            : {}),
      });
      if (kind === "ordinary") {
        yield* agent.settle;
        const running = agent.events.findLast((event) => event.type === "provider_turn.updated")!;
        yield* agent.session.steerTurn({
          threadId,
          runId: agent.turn(1).runId,
          providerThread: agent.providerThread,
          providerTurnId: running.providerTurn.id,
          message: agent.turn(1, { messageId: MessageId.make("also"), text: "Also test." }).message,
        });
      }
      yield* agent.say("Started.");
      yield* agent.endPrompt();
      yield* TestClock.adjust("2 seconds");
      const command = () =>
        agent.items().filter((item) => item.nativeItemRef?.nativeId === toolCallId);
      const original = command()[0]!;
      assert.equal(original.runId, "run-1");
      assert.isTrue(agent.events.some((event) => event.type === "turn.terminal"));
      yield* agent.session.startTurn(agent.turn(2));
      yield* agent.settle;
      yield* agent.handler("handleSessionUpdate")({
        sessionId,
        _meta: { isReplay: true },
        update: { sessionUpdate: "tool_call", toolCallId, title: "old", status: "failed" },
      });
      yield* agent.send({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId,
        content: { type: "content", content: { type: "text", text: "progress" } },
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "in_progress",
        rawOutput: "building",
      });
      yield* agent.settle;
      assert.lengthOf(command(), 1);
      if (kind === "ordinary") assert.equal(command()[0]?.status, "completed");
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawOutput: { type: "Bash", exit_code: 0, output: "built" },
      });
      yield* agent.endPrompt();
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(
        command().map((item) => [
          item.id,
          item.nodeId,
          item.runId,
          item.status,
          item.type === "command_execution" ? item.output : null,
        ]),
        [[original.id, original.nodeId, original.runId, "completed", "built"]],
      );
      if (kind === "monitor") assert.isFalse(yield* agent.session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["devin", "kimi", "mistral-vibe", "qwen-code", "hermes", "antigravity"])(
  "%s sends a late tool result back to its first turn",
  (program) =>
    Effect.gen(function* () {
      const agent = yield* openAgent({
        program,
        runtime: { setSessionModel: () => Effect.succeed({}), setMode: () => Effect.succeed({}) },
      });
      const toolCallId = "read1";
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.prompted;
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Read",
        kind: "read",
        status: "in_progress",
      });
      yield* agent.say("Checking.");
      yield* agent.endPrompt();
      yield* TestClock.adjust("2 seconds");
      assert.isTrue(agent.events.some((event) => event.type === "turn.terminal"));
      yield* agent.session.startTurn(agent.turn(2));
      yield* agent.prompted;
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        rawOutput: "missing",
      });
      yield* agent.endPrompt();
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(
        agent
          .items()
          .filter((item) => item.nativeItemRef?.nativeId === toolCallId)
          .map((item) => [item.runId, item.status]),
        [[RunId.make("run-1"), "failed"]],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("one busy turn cannot evict its own first call before its late result", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    const busy = Effect.fnUntraced(function* (turn: number) {
      yield* agent.session.startTurn(agent.turn(turn));
      yield* agent.settle;
      for (let index = 0; index < (turn === 1 ? 20 : 1); index++) {
        yield* agent.send({
          sessionUpdate: "tool_call",
          toolCallId: `check-${turn}-${index}`,
          title: "Check",
          kind: "execute",
          status: "in_progress",
        });
      }
      yield* agent.endPrompt();
    });
    const received = Effect.fnUntraced(function* (turn: number) {
      yield* agent.session.startTurn(agent.turn(turn));
      yield* agent.settle;
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "check-1-0",
        status: "completed",
        rawOutput: "passed",
      });
      yield* agent.endPrompt();
      assert.deepEqual(
        agent
          .items()
          .filter((item) => item.nativeItemRef?.nativeId === "check-1-0")
          .map((item) => [item.runId, item.type === "command_execution" ? item.output : null]),
        [["run-1", "passed"]],
      );
    });
    yield* busy(1);
    yield* busy(2);
    yield* received(3);
    // A repeated end is still no new call once the earlier turn's outputs are gone.
    for (let turn = 4; turn < 24; turn++) yield* busy(turn);
    yield* received(24);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a fresh tool_call in the same session can reuse a finished id", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    for (const ordinal of [1, 2]) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId: "read",
        title: "Read",
        kind: "read",
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "read",
        status: "completed",
      });
      yield* agent.endPrompt();
    }
    assert.deepEqual(
      agent
        .items()
        .filter((item) => item.nativeItemRef?.nativeId === "read")
        .map((item) => [item.runId, item.status]),
      [
        [RunId.make("run-1"), "completed"],
        [RunId.make("run-2"), "completed"],
      ],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each([
  {
    case: "repeats a continued answer after reporting usage for each part",
    chunks: ["Trying ", "again", null, "Done", null, "\n\nTrying again\nDone"],
    expected: "Trying again\nDone",
  },
  {
    case: "can repeat text inside a single completion",
    chunks: ["one", "two", "\n\none\ntwo"],
    expected: "onetwo\n\none\ntwo",
  },
  {
    case: "can start another paragraph with similar text",
    chunks: ["one", null, "two", null, "\n\none\ntwo more"],
    expected: "onetwo\n\none\ntwo more",
  },
])("Hermes $case", ({ chunks, expected }) =>
  Effect.gen(function* () {
    const agent = yield* openAgent({ program: "hermes" });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    for (const text of chunks) {
      yield* agent.send(
        text === null
          ? { sessionUpdate: "usage_update", used: 1, size: 100 }
          : {
              sessionUpdate: "agent_message_chunk",
              messageId: "reply",
              content: { type: "text", text },
            },
      );
    }
    yield* agent.endPrompt();
    assert.deepEqual(messages(agent.items()), [expected]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("keeps output from a new terminal attached to a reused ACP call id", () =>
  Effect.gen(function* () {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    yield* Effect.addFinalizer(() => Effect.sync(() => kill.mockRestore()));
    const output = yield* Deferred.make<Uint8Array>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(4194300),
          exitCode: Deferred.await(output).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          isRunning: Deferred.isDone(output).pipe(Effect.map((done) => !done)),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.fromEffect(Deferred.await(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      ),
    );
    const agent = yield* openAgent({ clientTerminals: true }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    const call = {
      sessionUpdate: "tool_call" as const,
      toolCallId: "terminal",
      kind: "execute" as const,
      status: "in_progress" as const,
      title: "Run command",
    };
    yield* agent.send({ ...call, rawInput: { command: "first" } });
    yield* agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId: call.toolCallId,
      status: "completed",
      rawOutput: "first output",
    });
    const terminal = yield* agent.handler("handleCreateTerminal")(
      { sessionId, command: "second" },
      { requestId: "create", method: "terminal/create" },
    );
    yield* agent.send({
      ...call,
      rawInput: { command: "second" },
      content: [{ type: "terminal", terminalId: terminal.terminalId }],
    });
    yield* Deferred.succeed(output, new TextEncoder().encode("second output"));
    yield* agent.handler("handleTerminalWaitForExit")(
      { sessionId, ...terminal },
      { requestId: "wait", method: "terminal/wait_for_exit" },
    );
    yield* agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId: call.toolCallId,
      status: "completed",
    });
    yield* agent.send({ ...call, rawInput: { command: "third" } });
    yield* agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId: call.toolCallId,
      status: "completed",
    });
    yield* agent.endPrompt();
    assert.deepEqual(
      agent
        .items()
        .flatMap((item) => (item.type === "command_execution" ? [[item.input, item.output]] : [])),
      [
        ["first", "first output"],
        ["second", "second output"],
        ["third", undefined],
      ],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("keeps a read when a later command starts with the same ACP id", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    const toolCallId = "same";
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Read notes",
      kind: "read",
    });
    yield* agent.send({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
    yield* agent.send({ sessionUpdate: "tool_call", toolCallId, title: "Run" });
    yield* agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      kind: "execute",
      rawInput: { command: "pwd" },
      status: "completed",
      rawOutput: "here",
    });
    yield* agent.endPrompt();
    assert.deepEqual(
      agent
        .items()
        .filter((item) => item.nativeItemRef?.nativeId === toolCallId)
        .map((item) => [item.type, item.status]),
      [
        ["dynamic_tool", "completed"],
        ["command_execution", "completed"],
      ],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each([
  ["kimi-code", true, true],
  ["kimi", false, false],
  ["mistral-vibe", true, false],
] as const)(
  "sends native images with a follow-up only where supported (%s, images %s)",
  ([program, imagePrompts, inline]) =>
    Effect.gen(function* () {
      const requests: unknown[] = [];
      const agent = yield* openAgent({
        program,
        steeringExtension: true,
        imagePrompts,
        runtime: {
          request: (method, payload) =>
            Effect.sync(() => {
              requests.push({ method, payload });
              return { outcome: "injected" };
            }),
        },
      });
      const image = ChatImageAttachment.make({
        id: ChatAttachmentId.make("screen"),
        type: "image",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      const file = ChatFileAttachment.make({
        id: ChatAttachmentId.make("spec"),
        type: "file",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const host = yield* ProviderHost.ProviderHost;
      const path = host.resolveAttachmentPath(image)!;
      yield* (yield* FileSystem.FileSystem).writeFile(path, new Uint8Array([137, 80, 78, 71]));
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* agent.steerFirstTurn(MessageId.make("screenshot"), [image, file]);
      assert.lengthOf(requests, 1);
      assert.deepInclude(requests[0], {
        method: "_session/steering",
        payload: {
          sessionId,
          prompt: [
            {
              type: "text",
              text:
                'Also test.\n\n[Attached image "screen.png" is saved at: ' +
                path +
                ']\n\n[Attached file "spec.pdf" is saved at: ' +
                host.resolveAttachmentPath(file) +
                "]",
            },
            ...(inline ? [{ type: "image", mimeType: "image/png", data: "iVBORw==" }] : []),
          ],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        },
      });
      yield* agent.say("Done.");
      yield* agent.endPrompt();
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each([
  { program: "minimax-code", mode: "refused" },
  { program: "minimax-code", mode: "steered" },
  { program: "mistral-vibe", mode: "refused" },
  { program: "mistral-vibe", mode: "steered" },
])(
  "$program keeps the follow-up pending if a reply starts before the request is $mode",
  ({ program, mode }) =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const agent = yield* openAgent({
        program,
        steeringExtension: program === "mistral-vibe",
        runtime: {
          request: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sent, undefined);
              yield* Deferred.await(answer);
              return program === "mistral-vibe"
                ? { outcome: mode === "steered" ? "injected" : "promptRequired" }
                : { mode };
            }),
        },
      });
      const say = (messageId: string, text: string) =>
        agent.send({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text },
        });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* say("reply-1", "First reply.");
      const messageId = MessageId.make("also");
      const steer = yield* agent.steerFirstTurn(messageId).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(sent);
      yield* say("reply-2", "Second ");
      yield* agent.settle;
      const receipts = () =>
        agent.events.flatMap((e) =>
          e.type === "steer.updated" && e.messageId === messageId
            ? [[e.status, !!e.atPromptStart]]
            : [],
        );
      assert.deepEqual(receipts(), [["pending", true]]);
      yield* Deferred.succeed(answer, undefined);
      const result = yield* Fiber.join(steer);
      assert.equal(result._tag, mode === "steered" ? "Success" : "Failure");
      yield* say("reply-2", "reply.");
      yield* agent.endPrompt();
      assert.deepEqual(
        receipts(),
        mode === "steered"
          ? [
              ["pending", true],
              ["completed", false],
            ]
          : [["pending", true]],
      );
      assert.deepEqual(messages(agent.items()), ["First reply.", "Second reply."]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["exit", "reply", "tools"] as const)(
  "Devin keeps a follow-up pending past its acceptance timer until the next step (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const agent = yield* openAgent({
        program: "devin",
        runtime: {
          request: (method) =>
            method === "session/prompt"
              ? Deferred.succeed(sent, undefined).pipe(
                  Effect.andThen(Deferred.await(answer)),
                  Effect.as({ stopReason: "end_turn" }),
                )
              : Effect.succeed({}),
        },
      });
      const say = (messageId: string, text: string) =>
        agent.send({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text },
        });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* say("first", "First ");
      const id = MessageId.make("follow-up");
      const steer = yield* agent.steerFirstTurn(id).pipe(Effect.forkChild);
      yield* Deferred.await(sent);
      // Devin takes a second session/prompt but returns both results at the end of the turn.
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(steer);
      yield* say("first", "reply.");
      const statuses = () =>
        agent.events.flatMap((event) =>
          event.type === "steer.updated" && event.messageId === id ? [event.status] : [],
        );
      if (outcome === "tools") {
        const read = (toolCallId: string) =>
          agent.send({
            sessionUpdate: "tool_call",
            toolCallId,
            kind: "read",
            title: "Read a file",
            status: "in_progress",
          });
        const step = (parentAgentId: string) =>
          agent.send({
            sessionUpdate: "usage_update",
            used: 100,
            size: 1000,
            _meta: {
              "cognition.ai/subagent_context": { parentAgentId },
              "cognition.ai/inputTokens": 80,
              "cognition.ai/outputTokens": 20,
            },
          });
        yield* step("child");
        yield* read("first-call");
        yield* step("root");
        yield* agent.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "first-call",
          status: "completed",
        });
        yield* agent.settle;
        assert.deepEqual(statuses(), ["pending"]);
        yield* read("next-call");
        yield* agent.settle;
        assert.deepEqual(statuses(), ["pending", "completed"]);
        yield* agent.endPrompt();
      } else if (outcome === "exit") {
        yield* agent
          .runtimeInput()
          .onTermination(new EffectAcpErrors.AcpProcessExitedError({ code: 7 }));
      } else {
        yield* say("second", "Second reply.");
        yield* agent.endPrompt();
      }
      yield* Deferred.succeed(answer, undefined);
      yield* agent.settle;
      assert.deepEqual(statuses(), outcome === "exit" ? ["pending"] : ["pending", "completed"]);
      if (outcome === "reply")
        assert.deepEqual(agent.dialogue(), ["First reply.", id, "Second reply."]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("MiniMax reads a follow-up at the start of its next named reply", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      program: "minimax-code",
      runtime: { request: () => Effect.succeed({ mode: "steered" }) },
    });
    const say = (messageId: string, text: string) =>
      agent.send({
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text },
      });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* say("reply-1", "First ");
    const messageId = MessageId.make("also");
    yield* agent.steerFirstTurn(messageId);
    yield* say("reply-1", "reply.");
    yield* say("reply-2", "Second reply.");
    yield* agent.endPrompt();
    assert.deepEqual(agent.dialogue(), ["First reply.", messageId, "Second reply."]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("Grok 2 separates the reply to a delivered steer without response_completed", () =>
  Effect.gen(function* () {
    const { makeRuntime: _, ...flavor } = makeGrokAcpAdapterFlavor(
      {
        instanceId: firstInstanceId,
        settings: grokSettings,
        environment: {},
        hostPlatform: "linux",
        selfInvocation: yield* resolveSelfInvocation(),
      },
      "/workspace",
    );
    const messageId = MessageId.make("also");
    let settle: (state: string) => Effect.Effect<void, EffectAcpErrors.AcpError> = () =>
      Effect.void;
    const agent = yield* openAgent({
      flavor,
      runtime: {
        setSessionModel: () => Effect.succeed({}),
        request: () => Effect.succeed({ status: "queued" }),
        handleExtNotification: (method, schema, handler) =>
          Effect.sync(() => {
            if (method === "_x.ai/session/steer_settled")
              settle = (state) =>
                handler(
                  Schema.decodeUnknownSync(schema)({ sessionId, interjectionId: messageId, state }),
                );
          }),
      },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("First ");
    yield* agent.steerFirstTurn(messageId);
    yield* settle("queued");
    yield* agent.say("reply.");
    yield* settle("delivered");
    yield* agent.say("Second reply.");
    yield* agent.endPrompt();
    assert.deepEqual(messages(agent.items()), ["First reply.", "Second reply."]);
    assert.deepEqual(agent.dialogue(), ["First reply.", messageId, "Second reply."]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("Grok can start another command with the same id in one answer", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    for (const output of ["first", "second", "third"]) {
      const toolCallId = "call_repeat";
      const rawInput = { command: `printf ${output}` };
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "run_terminal_command",
        rawInput,
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        kind: "execute",
        title: `Execute ${rawInput.command}`,
        rawInput,
      });
      for (const rawOutput of ["", output]) {
        yield* agent.send({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          rawOutput,
        });
      }
    }
    yield* agent.endPrompt();
    assert.deepEqual(
      agent
        .items()
        .flatMap((item) =>
          item.type === "command_execution"
            ? [[item.nativeItemRef?.nativeId, item.status, item.output]]
            : [],
        ),
      ["first", "second", "third"].map((output) => ["call_repeat", "completed", output]),
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live(
  "Grok keeps a second command whose initial tool_call omits rawInput and does not leak the first command into its approval",
  () =>
    Effect.gen(function* () {
      const agent = yield* openAgent({ policy: { runtimeMode: "approval-required" } });
      yield* agent.session.startTurn(agent.turn(1, {}, { runtimeMode: "approval-required" }));
      yield* agent.settle;
      // First command completes under call_repeat.
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId: "call_repeat",
        title: "run_terminal_command",
        rawInput: { command: "printf first" },
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_repeat",
        kind: "execute",
        title: "Execute printf first",
        rawInput: { command: "printf first" },
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_repeat",
        status: "completed",
        rawOutput: "first",
      });
      // Second command asks for permission before its tool_call arrives, without rawInput;
      // the completed first command must not leak into its approval prompt.
      const permission = yield* agent
        .handler("handleRequestPermission")(
          {
            sessionId,
            toolCall: {
              toolCallId: "call_repeat",
              kind: "execute",
              title: "Execute printf second",
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
          { requestId: "perm-second", method: "session/request_permission" },
        )
        .pipe(Effect.forkScoped);
      yield* agent.settle;
      const approval = agent.items().find((item) => item.type === "approval_request");
      if (approval?.type !== "approval_request") return yield* Effect.die("Missing approval");
      assert.notInclude(approval.prompt ?? "", "printf first");
      const response = yield* agent.session
        .respondToRuntimeRequest({
          requestId: approval.requestId,
          decision: "accept",
        })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(permission);
      yield* agent.runtimeInput().onOutgoingResponse!("perm-second");
      yield* Fiber.join(response);
      // Second command opens with tool_call carrying no rawInput yet; rawInput arrives on update.
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId: "call_repeat",
        title: "run_terminal_command",
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_repeat",
        kind: "execute",
        title: "Execute printf second",
        rawInput: { command: "printf second" },
      });
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_repeat",
        status: "completed",
        rawOutput: "second",
      });
      yield* agent.endPrompt();
      assert.deepEqual(
        agent
          .items()
          .flatMap((item) =>
            item.type === "command_execution" ? [[item.input, item.status, item.output]] : [],
          ),
        [
          ["printf first", "completed", "first"],
          ["printf second", "completed", "second"],
        ],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("ACP v2 opens a new call with an update, also under an id that was used before", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({ protocolVersion: 2 });
    const read = (output: string) =>
      agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "read",
        title: "Read",
        kind: "read",
        status: "completed",
        rawOutput: output,
      });
    const cards = () =>
      agent
        .items()
        .filter((item) => item.nativeItemRef?.nativeId === "read")
        .map((item) => [item.runId, item.status]);
    for (const ordinal of [1, 2]) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      yield* read(`turn ${ordinal}`);
      yield* agent.endPrompt();
    }
    assert.deepEqual(cards(), [
      [RunId.make("run-1"), "completed"],
      [RunId.make("run-2"), "completed"],
    ]);
    // Without a name it is still the earlier call's.
    yield* agent.session.startTurn(agent.turn(3));
    yield* agent.settle;
    yield* agent.send({ sessionUpdate: "tool_call_update", toolCallId: "read", rawOutput: "more" });
    yield* agent.endPrompt();
    assert.lengthOf(cards(), 2);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["completion", "steering restart"] as const)(
  "a subagent's sparse result after %s finishes its original card",
  (after) =>
    Effect.gen(function* () {
      const agent = yield* openAgent({
        flavor: {
          extractSubagentUpdate: (tool) =>
            tool.title === "Agent"
              ? {
                  nativeTaskId: tool.toolCallId,
                  prompt: "Check",
                  title: "Check",
                  model: null,
                  status: tool.status === "completed" ? "completed" : "running",
                  childSessionId: null,
                  result: tool.status === "completed" ? "Done." : null,
                }
              : undefined,
        },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId: "task",
        title: "Agent",
        status: "in_progress",
      });
      if (after === "steering restart") {
        const running = agent.events.findLast((event) => event.type === "provider_turn.updated")!;
        yield* agent.session.interruptTurn({
          providerThread: agent.providerThread,
          providerTurnId: running.providerTurn.id,
          requestRuntimeRestart: false,
        });
        yield* agent.settle;
      } else {
        yield* agent.endPrompt();
      }
      yield* agent.session.startTurn(agent.turn(2));
      yield* agent.settle;
      yield* agent.say("Still waiting.");
      yield* agent.endPrompt();
      yield* agent.session.startTurn(agent.turn(3));
      yield* agent.settle;
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "task",
        status: "completed",
      });
      yield* agent.endPrompt();
      assert.deepEqual(
        agent
          .items()
          .filter(
            (item) =>
              item.threadId === threadId &&
              (item.type === "subagent" || item.type === "dynamic_tool"),
          )
          .map((item) => [item.type, item.runId, item.status]),
        [["subagent", RunId.make("run-1"), "completed"]],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a terminal that ends during a later turn finishes the card of the turn it began in", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    const print = (text: string) =>
      agent.send({
        sessionUpdate: "terminal_output_chunk",
        terminalId: "build",
        data: Buffer.from(text).toString("base64"),
      });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.send({
      sessionUpdate: "terminal_update",
      terminalId: "build",
      command: "npm run build",
    });
    yield* print("started\n");
    yield* agent.endPrompt();
    yield* agent.session.startTurn(agent.turn(2));
    yield* agent.settle;
    yield* print("finished in 9s");
    yield* agent.send({
      sessionUpdate: "terminal_update",
      terminalId: "build",
      exitStatus: { exitCode: 0 },
    });
    yield* agent.endPrompt();
    const commands = agent
      .items()
      .flatMap((item) =>
        item.type === "command_execution"
          ? [{ run: item.runId, status: item.status, output: item.output }]
          : [],
      );
    assert.deepEqual(commands, [
      { run: RunId.make("run-1"), status: "completed", output: "started\nfinished in 9s" },
    ]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a reply that goes on while its start is being taken over keeps its order", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      flavor: { enablePostSettleContinuation: true, deferFinalizeForBackgroundWork: true },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("Started.");
    yield* agent.endPrompt();
    const words = Array.from({ length: 1200 }, (_, index) => `${index} `);
    for (const word of words.slice(0, 1000)) yield* agent.say(word);
    assert.lengthOf(agent.offers, 1);
    yield* Effect.forEach(
      words.slice(1000),
      (word) => agent.say(word).pipe(Effect.andThen(Effect.yieldNow)),
      {
        discard: true,
      },
    ).pipe(Effect.forkScoped);
    yield* agent.session.startTurn(
      agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
    );
    yield* Effect.sleep("300 millis");
    const reply = messages(agent.items()).slice(1).join("");
    assert.equal(reply, words.join(""));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a background command's output does not cut the reply in two", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    const output = (text: string) =>
      agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "server",
        status: "in_progress",
        rawOutput: text,
      });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: "server",
      title: "npm run dev",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "npm run dev" },
    });
    yield* agent.say("The server is st");
    yield* output("ready in 300 ms");
    yield* agent.say("arting, open it n");
    yield* output("ready in 300 ms\nGET /");
    yield* agent.say("ow.");
    yield* agent.endPrompt();
    assert.deepEqual(messages(agent.items()), ["The server is starting, open it now."]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each([false, true])(
  "a run for a late reply ends, also when the agent never says that it is done (late tool %s)",
  (lateTool) =>
    Effect.gen(function* () {
      // As Copilot is set up. Versions without its event feed only send the text.
      const agent = yield* openAgent({ flavor: { enablePostSettleContinuation: true } });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      if (lateTool)
        yield* agent.send({
          sessionUpdate: "tool_call",
          toolCallId: "build",
          kind: "execute",
          title: "Build",
          status: "in_progress",
        });
      yield* agent.say("Started.");
      yield* agent.endPrompt();
      if (lateTool)
        yield* agent.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "build",
          status: "completed",
          rawOutput: "done",
        });
      yield* agent.say("The build ");
      assert.lengthOf(agent.offers, 1);
      yield* agent.session.startTurn(
        agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
      );
      yield* TestClock.adjust("1 second");
      yield* agent.say("is done.");
      const ends = () => agent.events.filter((event) => event.type === "turn.terminal");
      assert.lengthOf(ends(), 1);
      yield* TestClock.adjust("1 minute");
      yield* agent.settle;
      assert.lengthOf(ends(), 2);
      assert.deepEqual(messages(agent.items()), ["Started.", "The build is done."]);
      assert.deepEqual(
        agent
          .items()
          .flatMap((item) =>
            item.type === "command_execution" ? [[item.runId, item.output]] : [],
          ),
        lateTool ? [["run-1", "done"]] : [],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

/** An agent with a Code and a Plan mode that opens in Plan; reads the mode it ends up in. */
const planAgent = () => {
  let mode = "plan";
  const availableModes = [
    { id: "code", name: "Code" },
    { id: "plan", name: "Plan" },
  ];
  return {
    mode: () => mode,
    runtime: {
      getModeState: Effect.sync(() => ({ currentModeId: mode, availableModes })),
      setMode: (id: string) =>
        Effect.sync(() => {
          mode = id;
          return {};
        }),
    },
  };
};

it.live("a chat opened again in plan mode can still leave it", () =>
  Effect.gen(function* () {
    const { mode, runtime } = planAgent();
    const agent = yield* openAgent({ policy: { interactionMode: "plan" }, runtime });
    yield* agent.session.startTurn(agent.turn(1, {}, { interactionMode: "default" }));
    assert.equal(mode(), "code");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a chat opened again for a Build turn leaves the plan mode of its last turn", () =>
  Effect.gen(function* () {
    const { providerThread } = yield* openAgent();
    const { mode, runtime } = planAgent();
    yield* openAgent({ resume: providerThread, runtime });
    assert.equal(mode(), "code");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a new chat keeps the mode its agent starts in, and a plan mode picked by hand stays", () =>
  Effect.gen(function* () {
    const fresh = planAgent();
    const { providerThread } = yield* openAgent({ runtime: fresh.runtime });
    assert.equal(fresh.mode(), "plan");
    const picked = planAgent();
    yield* openAgent({
      resume: providerThread,
      runtime: picked.runtime,
      modelOptions: [{ id: ACP_SESSION_MODE_OPTION_ID, value: "plan" }],
    });
    assert.equal(picked.mode(), "plan");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a command's error output is shown beside its normal output", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: "build",
      title: "npm run build",
      kind: "execute",
      status: "failed",
      rawInput: { command: "npm run build" },
      rawOutput: { stdout: "building\n", stderr: "error: no such module\n", exitCode: 1 },
    });
    yield* agent.settle;
    const item = agent.items().find((candidate) => candidate.type === "command_execution");
    const output = item?.type === "command_execution" ? (item.output ?? "") : "";
    assert.include(output, "building");
    assert.include(output, "error: no such module");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a command that only its title names keeps that title", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: "command",
      kind: "execute",
      title: "rm -rf `cat list.txt`",
      status: "in_progress",
    });
    yield* agent.settle;
    const command = agent.items().find((item) => item.type === "command_execution");
    assert.equal(command?.title, "rm -rf `cat list.txt`");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a child's words stay around the tools it used, and its last message is its result", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      flavor: {
        extractSubagentUpdate: (tool) =>
          tool.toolCallId === "task"
            ? {
                nativeTaskId: "task",
                prompt: "Look around",
                title: "Look",
                model: null,
                status: tool.status === "completed" ? "completed" : "running",
                childSessionId: "child",
                result: null,
              }
            : undefined,
      },
    });
    const task = (status: "in_progress" | "completed") =>
      agent.send({ sessionUpdate: "tool_call", toolCallId: "task", title: "Task", status });
    const child = (update: EffectAcpSchema.SessionUpdate) => agent.send(update, "child");
    const say = (text: string) =>
      child({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* task("in_progress");
    yield* say("Let me ");
    yield* say("look.");
    yield* child({ sessionUpdate: "tool_call", toolCallId: "grep", title: "grep" });
    yield* child({ sessionUpdate: "tool_call_update", toolCallId: "grep", status: "completed" });
    yield* say("Found ");
    yield* say("it.");
    yield* task("completed");
    yield* agent.endPrompt();
    const rows = agent
      .items()
      .filter((item) => item.threadId !== threadId)
      .sort((left, right) => left.ordinal - right.ordinal);
    assert.deepEqual(
      rows.map((item) => ("text" in item ? item.text : item.title)),
      ["Look around", "Let me look.", "grep", "Found it."],
    );
    const card = agent.items().find((item) => item.type === "subagent");
    assert.equal(card?.type === "subagent" ? card.result : null, "Found it.");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("Stop ends a late reply at once, also for an agent that says when it is done", () =>
  Effect.gen(function* () {
    let report: AcpAdapterV2ExtensionContext | undefined;
    let cancels = 0;
    // As Copilot is set up. No prompt waits for this reply, so none can confirm the Stop.
    const agent = yield* openAgent({
      flavor: {
        enablePostSettleContinuation: true,
        registerExtensions: (context) =>
          Effect.sync(() => {
            report = context;
          }),
      },
      runtime: { cancel: Effect.sync(() => void (cancels += 1)) },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("Started.");
    yield* agent.endPrompt();
    yield* report!.reportForegroundWork({ sessionId, state: "running" });
    yield* agent.say("The build ");
    yield* agent.session.startTurn(
      agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
    );
    yield* agent.settle;
    const running = agent.events.findLast((event) => event.type === "provider_turn.updated")!;
    yield* agent.session.interruptTurn({
      providerThread: agent.providerThread,
      providerTurnId: running.providerTurn.id,
      requestRuntimeRestart: true,
    });
    yield* agent.settle;
    const ends = agent.events.flatMap((event) =>
      event.type === "turn.terminal" ? [event.status] : [],
    );
    assert.deepEqual(ends, ["completed", "interrupted"]);
    assert.equal(cancels, 1);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a very long reply sent in one piece keeps its beginning", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent();
    const reply = `First line.\n${"x".repeat(80_000)}\nLast line.`;
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say(reply);
    yield* agent.endPrompt();
    const [shown] = messages(agent.items());
    assert.equal(shown?.length, reply.length);
    assert.isTrue(shown?.startsWith("First line."));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live.each(["agent_message_chunk", "agent_message"] as const)(
  "keeps the start of a long text resource in %s",
  (sessionUpdate) =>
    Effect.gen(function* () {
      const agent = yield* openAgent();
      const text = `Summary\n${"x".repeat(80_000)}\nEnd`;
      const content = {
        type: "resource" as const,
        resource: { uri: "file:///workspace/report.txt", text },
      };
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* agent.send(
        sessionUpdate === "agent_message_chunk"
          ? { sessionUpdate, content }
          : { sessionUpdate, messageId: "report", content: [content] },
      );
      yield* agent.endPrompt();
      const [shown] = messages(agent.items());
      assert.equal(shown?.length, text.length);
      assert.isTrue(shown === text);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a child that takes thousands of steps keeps showing its new ones", () =>
  Effect.gen(function* () {
    // As Antigravity: a child's work is read from its record, only the newest part each time.
    let steps = 0;
    const agent = yield* openAgent({
      flavor: {
        extractSubagentUpdate: (tool) => ({
          nativeTaskId: tool.toolCallId,
          prompt: "Fix every file",
          title: "Fix",
          model: null,
          status: tool.status === "completed" ? "completed" : "running",
          childSessionId: null,
          result: null,
        }),
        readSubagentTranscript: () =>
          Effect.sync(() => ({
            entries: Array.from({ length: Math.min(steps, 1500) }, (_, index) => {
              const step = Math.max(steps - 1500, 0) + index + 1;
              return { id: `${step}`, kind: "assistant" as const, text: `Step ${step}` };
            }),
          })),
      },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: "task",
      title: "Task",
      status: "in_progress",
    });
    for (const seen of [1500, 3000, 4500, 6000]) {
      steps = seen;
      yield* TestClock.adjust("2 seconds");
      yield* agent.settle;
    }
    const written = () => agent.events.filter((event) => event.type === "message.updated").length;
    const before = written();
    yield* TestClock.adjust("1 minute");
    yield* agent.settle;
    assert.equal(written(), before);
    const shown = messages(agent.items());
    assert.lengthOf(shown, 6000);
    assert.equal(shown.at(-1), "Step 6000");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a plan and a /compact row belong to one account, like every other row", () =>
  Effect.gen(function* () {
    // Two accounts of one program can hold the same conversation.
    const rows = Effect.fnUntraced(function* (name: string) {
      let extension: AcpAdapterV2ExtensionContext | undefined;
      const agent = yield* openAgent({
        instanceId: ProviderInstanceId.make(name),
        flavor: {
          supportsCompaction: true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              extension = context;
            }),
        },
      });
      yield* agent.session.startTurn(agent.turn(1, { text: "/compact" }));
      yield* agent.settle;
      yield* extension!.captureProposedPlan({ planMarkdown: "Do this, then that." });
      yield* agent.endPrompt();
      const items = agent.items();
      const plan = items.find((item) => item.type === "proposed_plan");
      const compaction = items.find((item) => item.type === "compaction");
      assert.isDefined(plan);
      assert.isDefined(compaction);
      return [plan!.id, plan!.nodeId, compaction!.id];
    });
    const ids = [...(yield* rows("work")), ...(yield* rows("home"))];
    assert.lengthOf(new Set(ids), 6);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live(
  "puts the agent back into the picked mode on the next turn after it leaves it by itself",
  () =>
    Effect.gen(function* () {
      let mode = "ask";
      const sent: Array<string> = [];
      const availableModes = [
        { id: "ask", name: "Ask" },
        { id: "auto", name: "Auto" },
      ];
      const agent = yield* openAgent({
        policy: { runtimeMode: "approval-required" },
        flavor: {
          sessionModeForPolicy: (policy) =>
            policy.runtimeMode === "approval-required" ? "ask" : "auto",
        },
        runtime: {
          getModeState: Effect.sync(() => ({ currentModeId: mode, availableModes })),
          setMode: (id: string) =>
            Effect.sync(() => {
              if (mode !== id) {
                sent.push(id);
                mode = id;
              }
              return {};
            }),
        },
      });
      yield* agent.session.startTurn(agent.turn(1, {}, { runtimeMode: "approval-required" }));
      yield* agent.settle;
      mode = "auto";
      yield* agent.send({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
      yield* agent.endPrompt();
      yield* agent.session.startTurn(agent.turn(2, {}, { runtimeMode: "approval-required" }));
      yield* agent.settle;
      yield* agent.endPrompt();
      assert.equal(mode, "ask");
      assert.deepEqual(sent, ["ask"]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each([
  { saved: "plan", interactionMode: "default", expected: "bypassPermissions" },
  { saved: "plan", interactionMode: "plan", expected: "plan" },
  { saved: "ask", interactionMode: "default", expected: "ask" },
] as const)(
  "restores saved $saved in $interactionMode interaction mode as $expected",
  ({ saved, interactionMode, expected }) =>
    Effect.gen(function* () {
      const sent: string[] = [];
      const options = ["code", "smart", "ask", "plan", "bypassPermissions"].map((value) => ({
        value,
        name: value,
      }));
      const agent = yield* openAgent({
        modelOptions: [{ id: "mode", value: saved }],
        policy: { interactionMode },
        runtime: {
          getConfigOptions: Effect.sync(() => [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select" as const,
              currentValue: sent.at(-1) ?? "code",
              options,
            },
          ]),
          setMode: (id) =>
            Effect.sync(() => {
              sent.push(id);
              return {};
            }),
        },
      });
      yield* agent.session.startTurn(agent.turn(1));
      assert.deepEqual(sent, [expected]);
      yield* agent.endPrompt();
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("restores the turn's approval mode after a live mode change moved the agent", () =>
  Effect.gen(function* () {
    let mode = "default";
    const configOptions = () => [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select" as const,
        currentValue: mode,
        options: [
          { value: "default", name: "Ask" },
          { value: "yolo", name: "Full access" },
        ],
      },
    ];
    const agent = yield* openAgent({
      policy: { runtimeMode: "approval-required" },
      runtime: {
        getConfigOptions: Effect.sync(configOptions),
        getModeState: Effect.sync(() => ({
          currentModeId: mode,
          availableModes: [
            { id: "default", name: "Ask" },
            { id: "yolo", name: "Full access" },
          ],
        })),
        setMode: (id: string) =>
          Effect.sync(() => {
            mode = id;
            return {};
          }),
      },
    });
    yield* agent.session.startTurn(agent.turn(1, {}, { runtimeMode: "approval-required" }));
    yield* agent.settle;
    yield* agent.endPrompt();
    assert.isDefined(agent.session.setRuntimeMode);
    yield* agent.session.setRuntimeMode!({
      providerThreadId: agent.providerThread.id,
      runtimeMode: "full-access",
    });
    assert.equal(mode, "yolo");
    yield* agent.session.startTurn(agent.turn(2, {}, { runtimeMode: "approval-required" }));
    yield* agent.settle;
    yield* agent.endPrompt();
    assert.equal(mode, "default");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("Qwen keeps the command on the row for a declined shell call", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      program: "qwen-code",
      policy: { runtimeMode: "approval-required" },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    const shell = { toolCallId: "call", kind: "execute", status: "pending" } as const;
    yield* agent.send({
      ...shell,
      sessionUpdate: "tool_call",
      title: "Shell",
      rawInput: {},
      _meta: { toolName: "run_shell_command", phase: "preparing" },
    });
    const permission = yield* agent
      .handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: { ...shell, rawInput: { command: "pnpm build" } },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "1", method: "session/request_permission" },
      )
      .pipe(Effect.forkScoped);
    yield* agent.settle;
    const approval = agent.items().find((item) => item.type === "approval_request")!;
    const response = yield* agent.session
      .respondToRuntimeRequest({ requestId: approval.requestId, decision: "decline" })
      .pipe(Effect.forkScoped);
    yield* Fiber.join(permission);
    yield* agent.runtimeInput().onOutgoingResponse!("1");
    yield* Fiber.join(response);
    yield* agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId: "call",
      status: "failed",
    });
    yield* agent.endPrompt();
    assert.deepEqual(
      agent
        .items()
        .flatMap((item) => (item.type === "command_execution" ? [[item.status, item.input]] : [])),
      [["failed", "pnpm build"]],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["approval", "question", "answer in transit"])(
  "a process exit closes the pending %s before ending the turn",
  (kind) =>
    Effect.gen(function* () {
      const agent = yield* openAgent({ policy: { runtimeMode: "approval-required" } });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      const ask = agent.handler("handleElicitation") as Parameters<Runtime["handleElicitation"]>[0];
      if (kind !== "question") {
        yield* agent
          .handler("handleRequestPermission")(
            {
              sessionId,
              toolCall: { toolCallId: "build", title: "pnpm build", kind: "execute" },
              options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }],
            },
            { requestId: "0", method: "session/request_permission" },
          )
          .pipe(Effect.ignore, Effect.forkScoped);
      } else {
        yield* ask(
          {
            sessionId,
            mode: "form",
            message: "Which checks?",
            requestedSchema: { type: "object", properties: { checks: { type: "string" } } },
          },
          { requestId: "0", method: "session/elicitation" },
        ).pipe(Effect.ignore, Effect.forkScoped);
      }
      yield* agent.settle;
      const card = () =>
        agent
          .items()
          .find((item) => item.type === "approval_request" || item.type === "user_input_request");
      assert.equal(card()?.status, "waiting");
      const request = card()!;
      const exit = agent
        .runtimeInput()
        .onTermination(new EffectAcpErrors.AcpProcessExitedError({ code: 1 }));
      if (kind === "answer in transit") {
        const sending = yield* agent.session
          .respondToRuntimeRequest({
            requestId: request.requestId,
            decision: "accept",
          })
          .pipe(Effect.result, Effect.forkChild);
        yield* agent.settle;
        yield* exit;
        yield* agent.runtimeInput().onOutgoingResponse!("0");
        assert.equal((yield* Fiber.join(sending))._tag, "Failure");
        return;
      }
      yield* exit;
      yield* agent.settle;
      assert.deepEqual(
        agent.events.flatMap((event) =>
          event.type === "runtime_request.updated"
            ? [event.runtimeRequest.status]
            : event.type === "turn.terminal"
              ? [event.status]
              : [],
        ),
        ["pending", "cancelled", "failed"],
      );
      assert.equal(card()?.status, "cancelled");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("an agent that exits between turns takes its listed background commands along", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({ protocolVersion: 2 });
    const roster = () =>
      agent.events
        .findLast((event) => event.type === "provider_thread.updated")
        ?.providerThread.pendingBackgroundTasks?.map((task) => task.taskId);
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.send({
      sessionUpdate: "terminal_update",
      terminalId: "server",
      command: "pnpm dev",
    });
    yield* agent.send({
      sessionUpdate: "state_update",
      state: "running",
      background: [{ type: "terminal", terminalId: "server" }],
    });
    yield* agent.endPrompt();
    assert.deepEqual(roster(), ["server"]);
    yield* agent
      .runtimeInput()
      .onTermination(new EffectAcpErrors.AcpProcessExitedError({ code: 1 }));
    yield* agent.settle;
    assert.deepEqual(roster(), []);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a snapshot cannot switch sessions under a running prompt", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      runtime: {
        loadSession: (sessionId) =>
          Effect.succeed({
            sessionId,
            initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            sessionSetupResult: { sessionId },
            modelConfigId: undefined,
          }),
      },
    });
    const { session, providerThread } = agent;
    yield* session.startTurn(agent.turn(1));
    yield* agent.prompted;
    const other = {
      ...providerThread,
      nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "other" },
    };
    const read = yield* session.readThreadSnapshot({ providerThread: other }).pipe(Effect.result);
    yield* agent.say("Still here");
    yield* agent.endPrompt();
    assert.deepEqual(agent.dialogue(), ["Still here"]);
    assert.equal(read._tag, "Failure");
    yield* session.readThreadSnapshot({ providerThread: other });
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a history read leaves a live background command able to finish", () =>
  Effect.gen(function* () {
    let finish: Effect.Effect<void, EffectAcpErrors.AcpError>;
    const agent = yield* openAgent({
      runtime: {
        loadSession: () =>
          finish.pipe(
            Effect.as({
              sessionId,
              initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              sessionSetupResult: { sessionId },
              modelConfigId: undefined,
            }),
          ),
      },
      flavor: {
        enablePostSettleContinuation: true,
        isBackgroundCommand: (tool) => tool.kind === "execute" && tool.status === "inProgress",
      },
    });
    const { session, providerThread } = agent;
    yield* session.startTurn(agent.turn(1));
    yield* agent.prompted;
    yield* agent.say("First");
    yield* agent.endPrompt();
    yield* session.startTurn(agent.turn(2));
    yield* agent.prompted;
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: "watch",
      title: "watch",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "watch" },
    });
    yield* agent.say("Watching");
    yield* agent.endPrompt();
    assert.isTrue(yield* session.hasPendingBackgroundWork!);
    finish = agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId: "watch",
      status: "completed",
      rawOutput: { exit_code: 0, output: "finished" },
    });
    const read = yield* session.readThreadSnapshot({ providerThread }).pipe(Effect.result);
    if (read._tag === "Failure") yield* finish;
    yield* agent.settle;
    assert.equal(
      agent.items().find((item) => item.nativeItemRef?.nativeId === "watch")?.status,
      "completed",
    );
    assert.equal(read._tag, "Failure");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["resume", "start"])(
  "a failed session switch on %s keeps the other chat's replay out of the snapshot",
  (action) =>
    Effect.gen(function* () {
      let partial: Effect.Effect<void, EffectAcpErrors.AcpError>;
      const agent = yield* openAgent({
        runtime: {
          loadSession: () =>
            partial.pipe(
              Effect.andThen(
                Effect.fail(
                  new EffectAcpErrors.AcpTransportError({
                    method: "session/load",
                    detail: "cut",
                    cause: undefined,
                  }),
                ),
              ),
            ),
        },
      });
      const { session, providerThread } = agent;
      yield* agent.say("Original history");
      const other = {
        ...providerThread,
        nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "other" },
      };
      partial = agent.send(
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Another chat" },
        },
        "other",
      );
      if (action === "resume")
        yield* session.resumeThread({ providerThread: other }).pipe(Effect.flip);
      else yield* session.startTurn({ ...agent.turn(1), providerThread: other }).pipe(Effect.flip);
      const own = yield* session.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        own.messages.map((message) => message.text),
        ["Original history"],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a failed history read cannot wake the chat with its replay tail", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      flavor: { enablePostSettleContinuation: true },
      runtime: {
        loadSession: () =>
          Effect.fail(
            new EffectAcpErrors.AcpTransportError({
              method: "session/load",
              detail: "session/load timed out",
              cause: undefined,
            }),
          ),
      },
    });
    const { session, providerThread } = agent;
    for (const ordinal of [1, 2]) {
      yield* session.startTurn(agent.turn(ordinal));
      yield* agent.prompted;
      yield* agent.say("Reply");
      yield* agent.endPrompt();
    }
    yield* session.readThreadSnapshot({ providerThread }).pipe(Effect.flip);
    yield* agent.say("Late old answer");
    assert.isFalse(yield* session.hasPendingBackgroundWork!);
    assert.isEmpty(agent.offers);
    yield* session.startTurn(agent.turn(3));
    yield* agent.prompted;
    yield* agent.say("Fresh answer");
    yield* agent.endPrompt();
    assert.deepEqual(agent.dialogue(), ["Reply", "Reply", "Fresh answer"]);
    assert.isEmpty(agent.offers);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a load-only agent keeps the request replayed by a replacement process", () =>
  Effect.gen(function* () {
    let opening: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
    const agent = yield* openAgent({
      flavor: { driver: ProviderDriverKind.make("grok"), enablePostSettleContinuation: true },
      runtime: {
        start: () =>
          opening.pipe(
            Effect.as({
              sessionId,
              initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              sessionSetupResult: { sessionId },
              modelConfigId: undefined,
            }),
          ),
      },
    });
    const { session, providerThread } = agent;
    yield* session.startTurn(agent.turn(1));
    yield* agent.prompted;
    yield* agent.say("Previous answer");
    yield* agent.endPrompt();
    yield* agent
      .runtimeInput()
      .onTermination(new EffectAcpErrors.AcpProcessExitedError({ code: 1 }));
    opening = agent.say("Saved answer").pipe(
      Effect.andThen(
        agent.send({
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Pending request" },
        }),
      ),
    );
    yield* session.resumeThread({ providerThread });
    const snapshot = yield* session.readThreadSnapshot({ providerThread });
    assert.deepEqual(
      snapshot.messages.map((message) => message.text),
      ["Saved answer", "Pending request"],
    );
    assert.isTrue(
      yield* session.hasRestartPrompt!({
        providerThread,
        text: "Pending request",
        turn: {} as never,
      }),
    );
    assert.isFalse(yield* session.hasPendingBackgroundWork!);
    assert.isEmpty(agent.offers);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("Stop during an approval lets the replacement process finish its next turn", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      policy: { runtimeMode: "approval-required" },
      flavor: {
        enablePostSettleContinuation: true,
        wakeOnDetachedRequest: true,
        deferFinalizeForBackgroundWork: true,
        terminateRuntimeProcessGroupOnInterrupt: true,
      },
      runtime: { terminateProcessGroup: Effect.void },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    const before = agent.runtimeInput();
    yield* agent
      .handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: { toolCallId: "build", title: "pnpm build", kind: "execute" },
          options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "0", method: "session/request_permission" } as never,
      )
      .pipe(Effect.ignore, Effect.forkScoped);
    yield* agent.settle;
    const approval = agent.items().find((item) => item.type === "approval_request");
    assert.equal(approval?.status, "waiting");
    const running = agent.events.findLast((event) => event.type === "provider_turn.updated")!;
    const stop = yield* agent.session
      .interruptTurn({
        providerThread: agent.providerThread,
        providerTurnId: running.providerTurn.id,
        requestRuntimeRestart: true,
      })
      .pipe(Effect.forkScoped);
    // The unanswered request cannot acknowledge the outgoing response before teardown.
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(stop);
    yield* agent.session.startTurn(agent.turn(2));
    yield* agent.settle;
    assert.notEqual(agent.runtimeInput(), before);
    yield* agent.say("Done.");
    yield* agent.endPrompt();
    assert.deepEqual(
      agent.events.filter((event) => event.type === "turn.terminal").map((event) => event.status),
      ["interrupted", "completed"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a prompt ending cannot close the next turn while it waits for permission", () =>
  Effect.gen(function* () {
    let report: AcpAdapterV2ExtensionContext;
    const agent = yield* openAgent({
      policy: { runtimeMode: "approval-required" },
      flavor: {
        enablePostSettleContinuation: true,
        wakeOnDetachedRequest: true,
        registerExtensions: (context) => {
          report = context;
          return Effect.void;
        },
      },
    });
    const work = (state: "running" | "idle") =>
      report.reportForegroundWork({ sessionId, state, ownTurn: true });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* work("running");
    yield* agent.say("Scheduled.");
    yield* work("idle");
    yield* agent.endPrompt();

    // The permission request arrives before any tool or message announces the new turn.
    const permission = yield* agent
      .handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: { toolCallId: "build", title: "pnpm build", kind: "execute" },
          options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "0", method: "session/request_permission" } as never,
      )
      .pipe(Effect.forkScoped);
    yield* agent.settle;
    assert.lengthOf(agent.offers, 1);
    yield* agent.session.startTurn(
      agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
    );
    yield* agent.settle;
    const ends = () => agent.events.filter((event) => event.type === "turn.terminal");
    assert.lengthOf(ends(), 1);
    const approval = agent.items().find((item) => item.type === "approval_request");
    assert.isDefined(approval);
    const response = yield* agent.session
      .respondToRuntimeRequest({
        requestId: approval!.requestId,
        decision: "accept",
      })
      .pipe(Effect.forkScoped);
    assert.deepEqual((yield* Fiber.join(permission)).outcome, {
      outcome: "selected",
      optionId: "yes",
    });
    yield* agent.runtimeInput().onOutgoingResponse!("0");
    yield* Fiber.join(response);
    yield* work("running");
    yield* agent.say("Built.");
    yield* work("idle");
    yield* agent.settle;
    assert.deepEqual(
      ends().map((event) => event.status),
      ["completed", "completed"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("an approval in a turn the agent starts by itself names the command", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      policy: { runtimeMode: "approval-required" },
      flavor: { enablePostSettleContinuation: true, wakeOnDetachedRequest: true },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("Scheduled.");
    yield* agent.endPrompt();
    // As Mistral Vibe: the request names only a call it sent before the run for it began.
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: "call",
      title: "bash: pnpm build",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "pnpm build" },
    });
    yield* agent
      .handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: { toolCallId: "call" },
          options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
        },
        { requestId: "0", method: "session/request_permission" } as never,
      )
      .pipe(Effect.ignore, Effect.forkScoped);
    yield* agent.settle;
    assert.lengthOf(agent.offers, 1);
    yield* agent.session.startTurn(
      agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
    );
    yield* agent.settle;
    const approval = agent.items().find((item) => item.type === "approval_request");
    assert.equal(approval?.prompt, "pnpm build");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("a form in a later turn keeps the descriptions from its buffered tool call", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      flavor: { enablePostSettleContinuation: true, wakeOnDetachedRequest: true },
    });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("Scheduled.");
    yield* agent.endPrompt();

    const ask = agent.handler("handleElicitation") as Parameters<Runtime["handleElicitation"]>[0];
    const form = { sessionId, toolCallId: "ask", mode: "form", message: "Which checks?" } as const;
    const request = { requestId: "0", method: "elicitation/create" } as never;
    const schema = (choices: string[]) => ({
      type: "object" as const,
      properties: { checks: { type: "string" as const, enum: choices } },
    });
    // An unanswerable form must not start a turn.
    assert.deepEqual(yield* ask({ ...form, requestedSchema: schema([]) }, request), {
      action: "decline",
    });
    assert.isEmpty(agent.offers);

    const options = [
      { label: "Fast", description: "Skips slow checks" },
      { label: "All", description: "Includes integration tests" },
    ];
    yield* agent.send({
      sessionUpdate: "tool_call",
      toolCallId: form.toolCallId,
      title: "Asking: Which checks?",
      status: "in_progress",
      rawInput: { questions: [{ question: form.message, options }] },
    });
    yield* ask({ ...form, requestedSchema: schema(["Fast", "All"]) }, request).pipe(
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* agent.settle;
    assert.lengthOf(agent.offers, 1);
    yield* agent.session.startTurn(
      agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
    );
    yield* agent.settle;
    const question = agent.items().find((item) => item.type === "user_input_request");
    assert.deepEqual(
      question?.questions[0]?.options,
      options.map((option) => ({ ...option, value: option.label })),
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["Stop", "process exit"])("an active goal stays paused after %s", (end) =>
  Effect.gen(function* () {
    let extension: AcpAdapterV2ExtensionContext;
    const agent = yield* openAgent({
      flavor: {
        deferFinalizeForBackgroundWork: true,
        terminateRuntimeProcessGroupOnInterrupt: true,
        registerExtensions: (context) => {
          extension = context;
          return Effect.void;
        },
      },
      runtime: { terminateProcessGroup: Effect.void },
    });
    const latest = () =>
      agent.events.findLast((event) => event.type === "provider_thread.updated")!.providerThread;
    const goal = { objective: "Build the app", tokensUsed: 120 };
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* extension!.reportGoal({ sessionId, goal: { ...goal, status: "active" } });
    yield* agent.settle;
    assert.equal(latest().goal?.status, "active");
    const runtime = agent.runtimeInput();
    if (end === "process exit") {
      yield* runtime.onTermination(
        new EffectAcpErrors.AcpTransportError({ detail: "Agent exited", cause: "exit" }),
      );
    } else {
      const running = agent.events.findLast((event) => event.type === "provider_turn.updated")!;
      yield* agent.session.interruptTurn({
        providerThread: latest(),
        providerTurnId: running.providerTurn.id,
        requestRuntimeRestart: true,
      });
    }
    yield* agent.settle;
    assert.deepEqual(latest().goal, { ...goal, status: "paused" });
    if (end === "process exit") return;
    // The saved thread has a newer count than the stopped process reported.
    const paused = { ...goal, status: "paused" as const, tokensUsed: 135 };
    yield* agent.session.startTurn({
      ...agent.turn(2),
      providerThread: { ...latest(), goal: paused },
    });
    yield* agent.settle;
    assert.notEqual(agent.runtimeInput(), runtime);
    yield* agent.say("Hello.");
    yield* agent.endPrompt();
    assert.deepEqual(latest().goal, paused);
    // A plain reply finishes without waiting out the three seconds for another goal round.
    assert.deepEqual(
      agent.events.flatMap((event) => (event.type === "turn.terminal" ? [event.status] : [])),
      ["interrupted", "completed"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a plan Grok hands in is a card of its own, and waits for the next message", () =>
  Effect.gen(function* () {
    const { makeRuntime: _, ...flavor } = makeGrokAcpAdapterFlavor(
      {
        instanceId: firstInstanceId,
        settings: grokSettings,
        environment: {},
        hostPlatform: "linux",
        selfInvocation: yield* resolveSelfInvocation(),
      },
      "/home/ada",
    );
    const requests = new Map<
      string,
      (params: unknown, context: unknown) => Effect.Effect<unknown>
    >();
    const sent: Array<unknown> = [];
    const agent = yield* openAgent({
      flavor,
      runtime: {
        setSessionModel: () => Effect.succeed({}),
        handleExtRequest: (method, _schema, handler) =>
          Effect.sync(() => void requests.set(method, handler as never)),
        request: (method, params) => Effect.sync(() => void sent.push({ method, params })),
      },
    });
    // Grok went into plan mode by itself. The front matter and the refused call are Grok 2's.
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    const write = {
      toolCallId: "write",
      title: "write",
      rawInput: { file_path: "/home/ada/.grok/sessions/work/1/plan.md", content: "# Greet" },
    };
    yield* agent.send({ sessionUpdate: "tool_call", ...write });
    yield* agent.send({ sessionUpdate: "tool_call_update", ...write, status: "completed" });
    yield* agent.send({ sessionUpdate: "tool_call", toolCallId: "plan", title: "CreatePlan" });
    const answer = yield* requests.get("_x.ai/exit_plan_mode")!(
      {
        sessionId,
        toolCallId: "plan",
        planContent: "---\nname: Greet\ntodos:\n  - id: t1\n---\n\n# Greet\n\n1. Write b.txt\n",
      },
      { requestId: "0" },
    );
    yield* agent.send({
      sessionUpdate: "tool_call_update",
      toolCallId: "plan",
      title: "CreatePlan (The user wants to revise the plan.)",
      status: "failed",
    });
    yield* agent.say("Here is the plan.");
    yield* agent.endPrompt();
    assert.deepEqual(
      agent
        .items()
        .map((item) =>
          item.type === "proposed_plan"
            ? item.markdown
            : item.type === "assistant_message"
              ? item.text
              : item.type,
        ),
      ["# Greet\n\n1. Write b.txt", "Here is the plan."],
    );
    // Not "abandoned": Grok would tell its model that the person dropped the plan.
    assert.propertyVal(answer, "outcome", "cancelled");
    // Out of plan mode, where it would refuse the edits of "go ahead".
    assert.deepEqual(sent, [
      { method: "session/set_mode", params: { sessionId, modeId: "default" } },
    ]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live(
  "enters plan mode directly without flip-flopping sessionModeForPolicy, denies workspace edits, and restores build mode",
  () =>
    Effect.gen(function* () {
      let mode = "default";
      const sent: Array<string> = [];
      const availableModes = [
        { id: "default", name: "Default" },
        { id: "auto_edit", name: "Auto edit" },
        { id: "plan", name: "Plan" },
      ];
      const agent = yield* openAgent({
        policy: { runtimeMode: "full-access", interactionMode: "plan" },
        flavor: {
          sessionModeForPolicy: (policy) =>
            policy.runtimeMode === "auto-accept-edits" ? "auto_edit" : "default",
        },
        runtime: {
          getModeState: Effect.sync(() => ({ currentModeId: mode, availableModes })),
          setMode: (id: string) =>
            Effect.sync(() => {
              sent.push(id);
              mode = id;
              return {};
            }),
        },
      });
      assert.deepEqual(sent, ["plan"]);
      yield* agent.session.startTurn(
        agent.turn(1, {}, { runtimeMode: "full-access", interactionMode: "plan" }),
      );
      yield* agent.settle;
      const editPermission = yield* agent.handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: { toolCallId: "edit-1", title: "Write b.txt", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "1", method: "session/request_permission" } as never,
      );
      assert.deepEqual(editPermission.outcome, { outcome: "selected", optionId: "deny" });
      yield* agent.endPrompt();

      yield* agent.session.startTurn(
        agent.turn(2, {}, { runtimeMode: "auto-accept-edits", interactionMode: "default" }),
      );
      yield* agent.settle;
      yield* agent.endPrompt();
      assert.deepEqual(sent, ["plan", "auto_edit"]);
      assert.equal(mode, "auto_edit");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("an agent entering and leaving Plan cannot change the chat mode", () =>
  Effect.gen(function* () {
    let ext!: AcpAdapterV2ExtensionContext;
    const agent = yield* openAgent({
      policy: { runtimeMode: "full-access", interactionMode: "default" },
      flavor: {
        registerExtensions: (context) => {
          ext = context;
          return Effect.void;
        },
      },
      runtime: {
        getModeState: Effect.sync(() => ({
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Agent" },
            { id: "plan", name: "Plan" },
          ],
        })),
        request: () => Effect.succeed({}),
      },
    });
    yield* agent.session.startTurn(
      agent.turn(1, {}, { runtimeMode: "full-access", interactionMode: "default" }),
    );
    yield* agent.settle;
    yield* agent.send({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
    yield* ext.captureProposedPlan({ planMarkdown: "# Plan\n\n1. Do it" });
    yield* agent.send({ sessionUpdate: "current_mode_update", currentModeId: "default" });
    yield* agent.endPrompt();

    const reported = agent.events.flatMap((event) =>
      event.type === "provider_thread.updated" && "reportedInteractionMode" in event
        ? [event.reportedInteractionMode]
        : [],
    );
    assert.deepEqual(reported, []);
    assert.deepEqual(
      agent
        .items()
        .filter((item) => item.type === "proposed_plan")
        .map((item) => item.markdown),
      ["# Plan\n\n1. Do it"],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live.each(["web", "mobile", "server", "mcp"] as const)(
  "a native plan cannot block a subsequent %s message in Build",
  (creationSource) =>
    Effect.gen(function* () {
      let ext!: AcpAdapterV2ExtensionContext;
      const native = planAgent();
      yield* native.runtime.setMode("code");
      const agent = yield* openAgent({
        runtime: native.runtime,
        flavor: {
          registerExtensions: (context) => {
            ext = context;
            return Effect.void;
          },
        },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* native.runtime.setMode("plan");
      yield* agent.send({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
      if (creationSource !== "web") yield* ext.captureProposedPlan({ planMarkdown: "Write b.txt" });
      else yield* agent.say("I need a plan.");
      yield* agent.endPrompt();

      const next = agent.turn(2, {
        creationSource,
        ...(creationSource === "server"
          ? { scheduledTaskId: ScheduledTaskId.make("schedule") }
          : {}),
        ...(creationSource === "mcp"
          ? { createdBy: "agent" as const, senderThreadId: ThreadId.make("lead") }
          : {}),
      });
      yield* agent.session.startTurn(next);
      yield* agent.settle;
      assert.equal(native.mode(), "code");
      const answer = yield* agent.handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: { toolCallId: "write", title: "Write b.txt", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "follow-up", method: "session/request_permission" },
      );
      assert.deepEqual(answer.outcome, { outcome: "selected", optionId: "allow" });
      yield* agent.say("Done.");
      yield* agent.endPrompt();
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live(
  "Grok can request its plan file before tool_call, but cannot reuse it for a workspace edit",
  () =>
    Effect.gen(function* () {
      const { makeRuntime: _, ...flavor } = makeGrokAcpAdapterFlavor(
        {
          instanceId: firstInstanceId,
          settings: grokSettings,
          environment: {},
          hostPlatform: "linux",
          selfInvocation: yield* resolveSelfInvocation(),
        },
        "/home/ada",
      );
      const agent = yield* openAgent({
        flavor,
        policy: { interactionMode: "plan" },
        runtime: { setSessionModel: () => Effect.succeed({}) },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      const write = {
        toolCallId: "write",
        title: "write",
        kind: "edit" as const,
        rawInput: { file_path: "/home/ada/.grok/sessions/work/1/plan.md", content: "# Greet" },
      };
      const ask = (
        toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
        requestId: string,
      ) =>
        agent.handler("handleRequestPermission")(
          {
            sessionId,
            toolCall,
            options: [
              { optionId: "approve", kind: "allow_once", name: "Yes" },
              { optionId: "refuse", kind: "reject_once", name: "No" },
            ],
          },
          { requestId, method: "session/request_permission" },
        );
      assert.deepEqual((yield* ask(write, "1")).outcome, {
        outcome: "selected",
        optionId: "approve",
      });
      yield* agent.send({ sessionUpdate: "tool_call", ...write });
      assert.deepEqual(
        (yield* ask(
          { ...write, rawInput: { file_path: "src/plan.md", content: "overwrite" } },
          "2",
        )).outcome,
        { outcome: "selected", optionId: "refuse" },
      );
      yield* agent.send({
        sessionUpdate: "tool_call",
        ...write,
        toolCallId: "project",
        rawInput: { file_path: "src/plan.md", content: "overwrite" },
      });
      assert.deepEqual((yield* ask({ toolCallId: "project" }, "3")).outcome, {
        outcome: "selected",
        optionId: "refuse",
      });
      yield* agent.endPrompt();
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["silent", "intervening prompt", "retried"] as const)(
  "a failed goal round with no text or tools still reports its failure once (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const interleaved = scenario === "intervening prompt";
      let report!: AcpAdapterV2ExtensionContext;
      const agent = yield* openAgent({
        flavor: {
          enablePostSettleContinuation: true,
          wakeOnProviderRetry: true,
          registerExtensions: (context) => {
            report = context;
            return Effect.void;
          },
        },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* agent.say("Goal set.");
      yield* agent.endPrompt();
      if (scenario === "retried") {
        yield* report.reportForegroundWork({ sessionId, state: "running", ownTurn: true });
        yield* report.reportProviderRetry({
          sessionId,
          failure: makeProviderFailure({ class: "provider_error", message: "Retrying." }),
          attempt: 3,
        });
      }
      yield* report.reportForegroundWork({
        sessionId,
        state: "idle",
        ownTurn: true,
        failure: makeProviderFailure({ class: "provider_error", message: "No answer." }),
      });
      assert.lengthOf(agent.offers, 1);
      if (interleaved) {
        yield* agent.session.startTurn(agent.turn(2));
        yield* agent.settle;
        yield* agent.say("Unrelated answer");
        yield* agent.endPrompt();
      }
      yield* agent.session.startTurn(
        agent.turn(interleaved ? 3 : 2, { createdBy: "agent", creationSource: "provider" }),
      );
      yield* agent.settle;
      assert.deepEqual(
        agent.events.flatMap((e) => (e.type === "turn.terminal" ? [e.status] : [])),
        interleaved ? ["completed", "completed", "failed"] : ["completed", "failed"],
      );
      assert.deepEqual(
        agent.events.flatMap((e) =>
          e.type === "turn.terminal" && e.status === "failed"
            ? [[e.failure.message, e.retry?.attempt]]
            : [],
        ),
        [["No answer.", scenario === "retried" ? 3 : undefined]],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("ACP v2 can start another background command with an ended id", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({
      protocolVersion: 2,
      flavor: {
        enablePostSettleContinuation: true,
        isBackgroundCommand: (tool) => tool.kind === "execute" && tool.status === "inProgress",
      },
    });
    const patch = { sessionUpdate: "tool_call_update", toolCallId: "job" } as const;
    for (const ordinal of [1, 2]) {
      yield* agent.session.startTurn(agent.turn(ordinal));
      yield* agent.settle;
      if (ordinal === 2) {
        yield* agent.send({
          ...patch,
          title: "Build",
          status: "completed",
          rawOutput: "late output",
        });
        yield* agent.settle;
        const first = agent.items().find((item) => item.type === "command_execution");
        assert.equal(first?.output, "late output");
        yield* agent.send({ ...patch, status: "in_progress" });
        yield* agent.send({ ...patch, title: "Build", rawOutput: "trailing" });
        assert.isFalse(yield* agent.session.hasPendingBackgroundWork!);
      }
      yield* agent.send({
        ...patch,
        title: "Build",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: `build ${ordinal}` },
      });
      yield* agent.say("Building.");
      yield* agent.endPrompt();
      assert.isTrue(yield* agent.session.hasPendingBackgroundWork!, `turn ${ordinal}`);
      yield* agent.send({ ...patch, status: "completed", rawOutput: `output ${ordinal}` });
      yield* agent.settle;
      assert.isFalse(yield* agent.session.hasPendingBackgroundWork!);
    }
    assert.deepEqual(
      agent
        .items()
        .flatMap((item) =>
          item.type === "command_execution" ? [[item.runId, item.status, item.output]] : [],
        ),
      [
        ["run-1", "completed", "trailing"],
        ["run-2", "completed", "output 2"],
      ],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["before", "during", "late start", "pending", "duplicate"] as const)(
  "a background command keeps its output on the original run (%s follow-up)",
  (when) =>
    Effect.gen(function* () {
      const agent = yield* openAgent({
        flavor: {
          enablePostSettleContinuation: true,
          isBackgroundCommand: (tool) => tool.kind === "execute" && tool.status === "inProgress",
        },
      });
      const launch = {
        sessionUpdate: "tool_call",
        toolCallId: "server",
        title: "npm run dev",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "npm run dev" },
      } as const;
      const progress = {
        sessionUpdate: "tool_call_update",
        toolCallId: "server",
        status: "in_progress",
        rawOutput: "ready",
      } as const;
      const finish = {
        sessionUpdate: "tool_call_update",
        toolCallId: "server",
        status: "completed",
      } as const;
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      if (when !== "late start" && when !== "pending") yield* agent.send(launch);
      yield* agent.say("Started.");
      yield* agent.endPrompt();
      if (when === "late start") yield* agent.send(launch);
      if (when === "pending") yield* agent.send({ ...launch, status: "pending" });
      if (when === "during") {
        yield* agent.session.startTurn(agent.turn(2));
        yield* agent.settle;
        yield* agent.say("The result ");
      }
      yield* agent.send(progress);
      yield* agent.send(finish);
      if (when === "duplicate") yield* agent.send(finish);
      assert.isEmpty(agent.offers);
      if (when === "during") {
        yield* agent.say("is here.");
        yield* agent.send({
          ...launch,
          toolCallId: "next",
          title: "date",
          rawInput: { command: "date" },
          status: "completed",
        });
        yield* agent.endPrompt();
      } else {
        yield* agent.say("The result is here.");
        assert.lengthOf(agent.offers, 1);
        yield* agent.session.startTurn(
          agent.turn(2, { createdBy: "agent", creationSource: "provider" }),
        );
        yield* TestClock.adjust("1 minute");
        yield* agent.settle;
      }
      if (when === "duplicate") {
        yield* agent.send(finish);
        assert.lengthOf(agent.offers, 1);
        yield* agent.send({ ...finish, rawOutput: "ready and done" });
        yield* agent.settle;
        assert.lengthOf(agent.offers, 1);
      }
      const commands = agent.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === "server"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual([...new Set(commands.map((item) => item.runId))], ["run-1"]);
      assert.deepEqual(
        commands
          .filter((item) => item.status === "completed")
          .map((item) => (item.type === "command_execution" ? item.output : item.type)),
        when === "duplicate" ? ["ready", "ready and done"] : ["ready"],
      );
      assert.equal(commands.at(-1)?.status, "completed");
      assert.deepEqual(messages(agent.items()), ["Started.", "The result is here."]);
      assert.equal(
        agent.items().filter((i) => i.type === "command_execution").length,
        when === "during" ? 2 : 1,
      );
      assert.isFalse(yield* agent.session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect.each(["end only", "usage only", "reply"] as const)(
  "a queued prompt supersedes a command end only when it has no reply (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const hasReply = scenario === "reply";
      const agent = yield* openAgent({
        flavor: {
          enablePostSettleContinuation: true,
          isBackgroundCommand: (tool) => tool.kind === "execute" && tool.status === "inProgress",
          wakeOnBackgroundCommandEnd: true,
          replyEndsWithUsageUpdate: true,
          deferFinalizeForBackgroundWork: true,
        },
      });
      yield* agent.session.startTurn(agent.turn(1));
      yield* agent.settle;
      yield* agent.send({
        sessionUpdate: "tool_call",
        toolCallId: "build",
        title: "Build",
        kind: "execute",
        status: "in_progress",
      });
      yield* agent.say("Started.");
      yield* agent.endPrompt();
      yield* agent.send({
        sessionUpdate: "tool_call_update",
        toolCallId: "build",
        status: "completed",
      });
      if (hasReply) yield* agent.say("Built.");
      if (scenario !== "end only")
        yield* agent.send({ sessionUpdate: "usage_update", used: 1, size: 100 });
      assert.lengthOf(agent.offers, 1);
      yield* agent.session.startTurn(agent.turn(2));
      yield* agent.settle;
      yield* agent.say("Other answer.");
      yield* agent.endPrompt();
      assert.equal(yield* agent.session.hasPendingBackgroundWork!, hasReply);
      // Even a continuation dispatched before the prompt should end immediately if empty.
      yield* agent.session.startTurn(
        agent.turn(3, { createdBy: "agent", creationSource: "provider" }),
      );
      if (hasReply) yield* TestClock.adjust("1 minute");
      yield* agent.settle;
      assert.lengthOf(
        agent.events.filter((event) => event.type === "turn.terminal"),
        3,
      );
      assert.deepEqual(messages(agent.items()), [
        "Started.",
        "Other answer.",
        ...(hasReply ? ["Built."] : []),
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("an approval the agent gave up on closes with its turn", () =>
  Effect.gen(function* () {
    const agent = yield* openAgent({ policy: { runtimeMode: "approval-required" } });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    const call = { toolCallId: "call", title: "pnpm build", kind: "execute" as const };
    yield* agent.send({ sessionUpdate: "tool_call", ...call, status: "pending" });
    const permission = yield* agent
      .handler("handleRequestPermission")(
        {
          sessionId,
          toolCall: call,
          options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
        },
        { requestId: "0", method: "session/request_permission" } as never,
      )
      .pipe(Effect.forkScoped);
    yield* agent.settle;
    // As Hermes: nobody answered in time, so it refuses the call itself and goes on.
    yield* agent.send({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "failed" });
    yield* agent.say("Nobody answered, so I left the build out.");
    yield* agent.endPrompt();
    const ends = agent.events.flatMap((event) =>
      event.type === "turn.terminal" ? [event.status] : [],
    );
    const requests = agent.events.flatMap((event) =>
      event.type === "runtime_request.updated" ? [event.runtimeRequest.status] : [],
    );
    const card = agent.items().find((item) => item.type === "approval_request");
    assert.deepEqual(
      { ends, requests, card: card?.status },
      { ends: ["completed"], requests: ["pending", "cancelled"], card: "cancelled" },
    );
    assert.deepEqual((yield* Fiber.join(permission)).outcome, { outcome: "cancelled" });
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
