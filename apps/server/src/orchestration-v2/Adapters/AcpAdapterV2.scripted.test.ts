/** Turns against an agent played by the test itself, without a process: what it sends, when. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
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
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { GrokSettings } from "@t3tools/provider-grok/settings";
import { makeGrokAcpAdapterFlavor } from "@t3tools/provider-grok/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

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

/** One opened session of an agent whose every message the test sends. */
const openAgent = Effect.fnUntraced(function* (
  options: {
    readonly flavor?: Partial<AcpAdapterV2Flavor>;
    readonly runtime?: Partial<Runtime>;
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
    model: "default",
    ...(options.modelOptions === undefined ? {} : { options: options.modelOptions }),
  };
  const handlers: { -readonly [K in keyof Runtime]?: unknown } = {};
  const keep = (name: keyof Runtime) => (handler: unknown) =>
    Effect.sync(() => {
      handlers[name] = handler;
    });
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  let prompt = yield* Deferred.make<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>();
  const started: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
    sessionId,
    initializeResult: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
    },
    sessionSetupResult: { sessionId, ...options.setup },
    modelConfigId: undefined,
  };
  const fake = new Proxy(
    {
      start: () => Effect.succeed(started),
      loadSession: () => Effect.succeed(started),
      getEvents: () => Stream.never,
      drainEvents: Effect.void,
      getModeState: Effect.succeed(undefined),
      getConfigOptions: Effect.succeed([]),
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
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    flavor: {
      driver: ProviderDriverKind.make("acp-test"),
      capabilities: AcpProviderCapabilitiesV2,
      makeRuntime: (input) => {
        runtimeInput = input;
        return Effect.succeed(fake);
      },
      ...options.flavor,
    },
  });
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
    offers,
    turn,
    settle,
    runtimeInput: () => runtimeInput,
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

it.effect("a run for a late reply ends, also when the agent never says that it is done", () =>
  Effect.gen(function* () {
    // As Copilot is set up. Versions without its event feed only send the text.
    const agent = yield* openAgent({ flavor: { enablePostSettleContinuation: true } });
    yield* agent.session.startTurn(agent.turn(1));
    yield* agent.settle;
    yield* agent.say("Started.");
    yield* agent.endPrompt();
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
