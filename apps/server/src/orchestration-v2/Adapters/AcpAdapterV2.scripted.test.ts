/** Turns against an agent played by the test itself, without a process: what it sends, when. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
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
  ThreadId,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@t3tools/provider-acp/server/adapter";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpErrors from "effect-acp/errors";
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
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    flavor: {
      driver: ProviderDriverKind.make("acp-test"),
      capabilities: AcpProviderCapabilitiesV2,
      makeRuntime: () => Effect.succeed(fake),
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
