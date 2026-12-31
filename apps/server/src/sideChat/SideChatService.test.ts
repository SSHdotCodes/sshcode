import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  SideChatId,
  sideChatKindForDriver,
  ThreadId,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2StoredEvent,
  type RuntimeMode,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type SideChatSubscribeInput,
  type SideChatState,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SideChatService from "./SideChatService.ts";

const threadId = ThreadId.make("side-chat-test");
const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "side-chat-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const snapshot = (
  service: SideChatService.SideChatService["Service"],
  input: SideChatSubscribeInput = { threadId },
) => service.subscribe(input).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
const settled = (service: SideChatService.SideChatService["Service"]) =>
  service.subscribe({ threadId }).pipe(
    Stream.filter((state) => state?.status === "idle"),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const makeHarness = Effect.fnUntraced(function* (
  driver: "antigravity" | "claudeAgent" | "codex",
  stallOpen = false,
  runtimeMode: RuntimeMode = "full-access",
) {
  const questions = yield* Queue.unbounded<{
    readonly prompt: string;
    readonly toolsAvailable: boolean;
    readonly onUpdate: (
      update: ProviderAdapter.ProviderAdapterV2SideChatUpdate,
    ) => Effect.Effect<void>;
    readonly finish: Deferred.Deferred<string, ProviderAdapter.ProviderAdapterProtocolError>;
  }>();
  const interrupted = yield* Deferred.make<void>();
  const modeEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const opening = yield* Deferred.make<void>();
  const sessionId = ProviderSessionId.make("main");
  let runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
  const replaceProgram = () => {
    runtime = {
      instanceId: ProviderInstanceId.make(driver),
      providerSessionId: sessionId,
    } as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  };
  let deleted = false;
  let opens = 0;
  let closes = 0;
  const held = new Set<ThreadId>();
  let heldAtOpen: ReadonlyArray<ThreadId> = [];
  let current: ProviderAdapter.ProviderAdapterV2SideChatInput["current"];
  let transcript: ProviderAdapter.ProviderAdapterV2SideChatInput["transcript"];
  let isSubagent: boolean | undefined;
  const turnItems: Array<OrchestrationV2TurnItem> = [];
  let model = "test";
  let interactionMode: "default" | "plan" = "default";
  const adapterLayer = Layer.mock(ProviderAdapter.ProviderAdapterV2)({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    openSideChat: (input) =>
      Effect.gen(function* () {
        current = input.current;
        transcript = input.transcript;
        isSubagent = input.isSubagent;
        opens++;
        heldAtOpen = [...held];
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closes++;
          }),
        );
        yield* Deferred.succeed(opening, undefined);
        if (stallOpen) return yield* Effect.never;
        return {
          kind: sideChatKindForDriver(driver)!,
          ask: ({ prompt, onUpdate }) =>
            Effect.gen(function* () {
              const finish = yield* Deferred.make<
                string,
                ProviderAdapter.ProviderAdapterProtocolError
              >();
              if (prompt === "looks something up")
                yield* onUpdate({
                  type: "activity",
                  activity: { id: "step", label: "Read a file", status: "completed" },
                });
              else if (prompt !== "quiet") yield* onUpdate({ type: "text", text: "partial" });
              yield* Queue.offer(questions, {
                prompt,
                finish,
                onUpdate,
                toolsAvailable: runtime !== undefined && input.liveRuntime === runtime,
              });
              return yield* Deferred.await(finish);
            }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
        };
      }),
  });
  const registry = Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const adapter = yield* ProviderAdapter.ProviderAdapterV2;
      return {
        get: () => Effect.succeed(adapter),
        list: () => Effect.succeed([ProviderInstanceId.make(driver)]),
      };
    }),
  ).pipe(Layer.provide(adapterLayer));
  const dependencies = Layer.mergeAll(
    registry,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      resolveTurnModelSelection: (selection) =>
        Effect.succeed(
          driver === "antigravity"
            ? selection
            : {
                ...selection,
                options: [
                  { id: driver === "codex" ? "reasoningEffort" : "effort", value: "xhigh" },
                ],
              },
        ),
    }),
    RuntimePolicy.layer,
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      get: () => Effect.succeed(Option.fromNullishOr(runtime)),
      holdThread: (input) =>
        Effect.acquireRelease(
          Effect.sync(() => held.add(input.threadId)),
          () => Effect.sync(() => held.delete(input.threadId)),
        ),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadEventSequence: () => Effect.succeed(10),
      streamStoredEventsFrom: () => Stream.fromEffectRepeat(Queue.take(modeEvents)),
      getThreadRecords: (id) =>
        Effect.succeed({
          turnItems: [...turnItems],
          thread: {
            id,
            deletedAt: deleted && id === threadId ? "2026-01-01T00:00:00Z" : null,
            activeProviderThreadId: ProviderThreadId.make("provider-thread"),
            modelSelection: { instanceId: ProviderInstanceId.make(driver), model },
            runtimeMode,
            interactionMode,
            lineage: { relationshipToParent: "subagent" },
          },
          providerThreads: [
            {
              id: ProviderThreadId.make("provider-thread"),
              providerInstanceId: ProviderInstanceId.make(driver),
              providerSessionId: runtime ? sessionId : null,
              nativeThreadRef: { nativeId: "native-parent" },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection),
    }),
  );
  const openService = Layer.build(SideChatService.layer.pipe(Layer.provide(dependencies))).pipe(
    Effect.map((context) => Context.get(context, SideChatService.SideChatService)),
  );
  return {
    openService,
    deleteParent: () => {
      deleted = true;
    },
    questions,
    modeEvents,
    interrupted,
    opening,
    replaceProgram,
    opens: () => opens,
    closes: () => closes,
    held: () => [...held],
    heldAtOpen: () => heldAtOpen,
    current: () => current!,
    transcript: () => transcript!,
    isSubagent: () => isSubagent,
    addTurnItem: (item: Partial<OrchestrationV2TurnItem>) => {
      turnItems.push({
        threadId,
        runId: null,
        providerThreadId: null,
        status: "completed",
        ...item,
      } as OrchestrationV2TurnItem);
    },
    setSelection: (nextModel: string) => {
      model = nextModel;
      interactionMode = "plan";
    },
  };
});

it.effect(
  "a Codex side question keeps tools and history when the same chat gets a new program",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("codex");
      const service = yield* harness.openService;
      harness.replaceProgram();
      const { sideChatId } = yield* service.open({ threadId, prompt: "first" });
      const first = yield* Queue.take(harness.questions);
      expect(first.toolsAvailable).toBe(true);
      yield* Deferred.succeed(first.finish, "earlier answer");
      yield* settled(service);
      harness.replaceProgram();
      yield* service.send({ sideChatId, prompt: "next" });
      const next = yield* Queue.take(harness.questions);
      expect(next.toolsAvailable).toBe(true);
      expect(next.prompt).toContain("earlier answer");
      yield* Deferred.succeed(next.finish, "second answer");
      yield* settled(service);
      yield* service.send({ sideChatId, prompt: "third" });
      const third = yield* Queue.take(harness.questions);
      expect(third.prompt).toBe("third");
      yield* Deferred.succeed(third.finish, "last");
      yield* settled(service);
      yield* service.close({ sideChatId });
      expect(harness.closes()).toBe(2);
      expect(harness.held()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("sends text appends only for unchanged streaming side-chat state", () =>
  Effect.gen(function* () {
    const initial: SideChatState = {
      sideChatId: SideChatId.make("patch-side"),
      threadId,
      kind: "btw",
      status: "running",
      error: null,
      messages: [
        { id: "q", role: "user", text: "question", status: "complete", activities: [] },
        { id: "a", role: "assistant", text: "hello", status: "streaming", activities: [] },
      ],
    };
    const appended: SideChatState = {
      ...initial,
      messages: [initial.messages[0]!, { ...initial.messages[1]!, text: "hello world" }],
    };
    const corrected: SideChatState = {
      ...appended,
      messages: [appended.messages[0]!, { ...appended.messages[1]!, text: "corrected" }],
    };
    const activity: SideChatState = {
      ...corrected,
      messages: [
        corrected.messages[0]!,
        {
          ...corrected.messages[1]!,
          activities: [{ id: "tool", label: "reading", status: "running" }],
        },
      ],
    };
    const complete: SideChatState = {
      ...activity,
      status: "idle",
      messages: [activity.messages[0]!, { ...activity.messages[1]!, status: "complete" }],
    };
    const values = yield* SideChatService.sideChatTextPatches(
      Stream.fromIterable([initial, appended, corrected, activity, complete]),
    ).pipe(Stream.runCollect);
    expect(Array.from(values)).toEqual([
      initial,
      {
        kind: "text-append",
        sideChatId: initial.sideChatId,
        messageId: "a",
        previousLength: 5,
        text: " world",
      },
      corrected,
      activity,
      complete,
    ]);
    expect(
      Array.from(
        yield* SideChatService.sideChatTextPatches(Stream.make(appended)).pipe(Stream.runCollect),
      ),
    ).toEqual([appended]);
  }),
);

const drivers = ["antigravity", "claudeAgent", "codex"] as const;
describe.each(drivers)("SideChatService (%s)", (driver) => {
  it.effect("refreshes the model and policy for later questions", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      yield* service.open({ threadId, prompt: "question" });
      yield* Deferred.await(harness.opening);
      harness.setSelection("new-model");
      const current = yield* harness.current();
      expect(current.modelSelection?.model).toBe("new-model");
      if (driver !== "antigravity")
        expect(current.modelSelection?.options?.[0]?.value).toBe("xhigh");
      expect(current.runtimePolicy?.interactionMode).toBe("plan");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("only Claude requires a running side answer to end on tighter permissions", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver, false, "auto");
      const service = yield* harness.openService;
      yield* service.open({ threadId, prompt: "question" });
      yield* Queue.take(harness.questions);
      const current = yield* harness.current();
      if (driver !== "claudeAgent") {
        expect(current.permissionsTightened).toBeUndefined();
        return;
      }
      expect(current.permissionsTightened).toBeDefined();
      for (const runtimeMode of ["auto", "full-access", "approval-required"] as const) {
        yield* Queue.offer(harness.modeEvents, {
          event: {
            type: "thread.runtime-mode-updated",
            threadId,
            payload: { runtimeMode, interactionMode: "default" },
          },
        } as OrchestrationV2StoredEvent);
      }
      yield* current.permissionsTightened!;
      expect(yield* Queue.size(harness.modeEvents)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("also bounds a harness that never opens", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver, true);
      const service = yield* harness.openService;
      const opened = yield* service.open({ threadId, prompt: "question" });
      yield* Deferred.await(harness.opening);
      yield* TestClock.adjust("2 minutes");
      const failed = yield* service.subscribe({ threadId }).pipe(
        Stream.filter((state) => state?.status === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(failed?.error).toContain("timed out");
      expect(failed?.messages.at(-1)?.status).toBe("failed");
      yield* service.close({ sideChatId: opened.sideChatId });
      expect(harness.closes()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect(
    "finishes after the request and subscription disconnect, and replays exactly one complete exchange",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(driver);
        const service = yield* harness.openService;
        expect(yield* snapshot(service)).toBeNull();
        // Both the RPC scope and the stream scope belong to the disconnected client.
        const opened = yield* Effect.scoped(
          service.open({ threadId, prompt: "question", messageId: "question-1" }),
        );
        const question = yield* Queue.take(harness.questions);
        const observed = yield* Deferred.make<void>();
        const subscription = yield* service.subscribe({ sideChatId: opened.sideChatId }).pipe(
          Stream.tap(() => Deferred.succeed(observed, undefined)),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* Deferred.await(observed);
        yield* Fiber.interrupt(subscription);
        yield* Deferred.succeed(question.finish, "complete answer");
        const complete = yield* settled(service);
        expect(complete?.messages.map(({ text, status }) => ({ text, status }))).toEqual([
          { text: "question", status: "complete" },
          { text: "complete answer", status: "complete" },
        ]);
        expect(yield* snapshot(service)).toEqual(complete);
        expect(yield* snapshot(service, { sideChatId: opened.sideChatId })).toEqual(complete);
        // A lost open acknowledgement can be retried without rerunning the provider.
        const retried = yield* service.open({
          threadId,
          prompt: "question",
          messageId: "question-1",
        });
        expect(retried).toEqual(complete);
        expect(harness.opens()).toBe(1);
        expect(harness.closes()).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("publishes the completed answer and idle chat together", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      yield* service.open({ threadId, prompt: "question" });
      const question = yield* Queue.take(harness.questions);
      const ready = yield* Deferred.make<void>();
      const firstComplete = yield* service.subscribe({ threadId }).pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.filter((state) => state?.messages.at(-1)?.status === "complete"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkChild,
      );
      yield* Deferred.await(ready);
      yield* Deferred.succeed(question.finish, "answer");
      expect((yield* Fiber.join(firstComplete))?.status).toBe("idle");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ignores late updates from a completed question, including during its follow-up", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      const opened = yield* service.open({ threadId, prompt: "first" });
      const first = yield* Queue.take(harness.questions);
      yield* Deferred.succeed(first.finish, "answer");
      yield* settled(service);
      yield* first.onUpdate({ type: "text", text: "late" });
      yield* service.send({ sideChatId: opened.sideChatId, prompt: "second" });
      const next = yield* Queue.take(harness.questions);
      yield* next.onUpdate({ type: "text", text: "second answer" });
      yield* first.onUpdate({ type: "text", text: "later still" });
      yield* Deferred.succeed(next.finish, "");
      const complete = yield* settled(service);
      expect(complete?.messages.map((message) => message.text)).toEqual([
        "first",
        "answer",
        "second",
        "second answer",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reuses the native session for follow-ups and deduplicates concurrent retries", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      const input = { threadId, prompt: "question", messageId: "first" };
      const opened = yield* Effect.all([service.open(input), service.open(input)], {
        concurrency: "unbounded",
      });
      expect(opened[0]?.sideChatId).toBe(opened[1]?.sideChatId);
      const question = yield* Queue.take(harness.questions);
      expect((yield* snapshot(service))?.messages).toHaveLength(2);
      const askedAt = (yield* snapshot(service))?.askedAt;
      expect(askedAt).toBe(yield* Clock.currentTimeMillis);
      yield* Deferred.succeed(question.finish, "first answer");
      yield* settled(service);
      yield* TestClock.adjust("1 second");
      const followup = {
        sideChatId: opened[0]!.sideChatId,
        prompt: "follow-up",
        messageId: "second",
      };
      yield* Effect.all([service.send(followup), service.send(followup)], {
        concurrency: "unbounded",
      });
      const next = yield* Queue.take(harness.questions);
      expect(next.prompt).toBe("follow-up");
      expect((yield* snapshot(service))?.askedAt).toBe(askedAt! + 1_000);
      const busy = yield* service.send({ ...followup, messageId: "third" }).pipe(Effect.flip);
      expect(busy.reason).toBe("busy");
      yield* Deferred.succeed(next.finish, "second answer");
      const complete = yield* settled(service);
      expect(complete?.messages.map((message) => message.text)).toEqual([
        "question",
        "first answer",
        "follow-up",
        "second answer",
      ]);
      expect(new Set(complete?.messages.map((message) => message.id)).size).toBe(4);
      expect(harness.opens()).toBe(1);
      expect(harness.isSubagent()).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops unfinished activities on close and keeps finished ones", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      const opened = yield* service.open({ threadId, prompt: "looks something up" });
      const question = yield* Queue.take(harness.questions);
      yield* question.onUpdate({
        type: "activity",
        activity: { id: "other", label: "Search", status: "running" },
      });
      yield* service.close({ sideChatId: opened.sideChatId });
      for (const chat of [service, yield* harness.openService]) {
        const last = (yield* snapshot(chat))?.messages.at(-1);
        expect(last?.activities.map((activity) => activity.status)).toEqual([
          "completed",
          "failed",
        ]);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "explicit close interrupts the answer, releases its harness, and retains a settled exchange",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(driver);
        const service = yield* harness.openService;
        const opened = yield* service.open({ threadId, prompt: "question" });
        yield* Queue.take(harness.questions);
        yield* service.close({ sideChatId: opened.sideChatId });
        yield* Deferred.await(harness.interrupted);
        const closed = yield* snapshot(service);
        expect(closed?.status).toBe("closed");
        expect(closed?.messages.at(-1)?.status).toBe("failed");
        expect(harness.closes()).toBe(1);
        yield* service.close({ sideChatId: opened.sideChatId });
        expect(harness.closes()).toBe(1);
        const next = yield* service.open({ threadId, prompt: "next question" });
        expect(next.messages.map((message) => message.text)).toEqual([
          "question",
          "partial",
          "next question",
          "",
        ]);
        expect(next.sideChatId).not.toBe(opened.sideChatId);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "keeps answers alive within their deadline, expires idle harnesses, then expires bounded history",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(driver);
        const service = yield* harness.openService;
        yield* service.open({ threadId, prompt: "question" });
        const question = yield* Queue.take(harness.questions);
        yield* TestClock.adjust("1 minute");
        expect(harness.closes()).toBe(0);
        yield* Deferred.succeed(question.finish, "answer");
        yield* settled(service);
        yield* TestClock.adjust("35 minutes");
        yield* service.subscribe({ threadId }).pipe(
          Stream.filter((state) => state?.status === "closed"),
          Stream.runHead,
        );
        expect(harness.closes()).toBe(1);
        expect((yield* snapshot(service))?.messages.at(-1)?.text).toBe("answer");
        expect((yield* snapshot(service))?.status).toBe("closed");
        yield* TestClock.adjust("7 days");
        yield* service.subscribe({ threadId }).pipe(
          Stream.filter((state) => state === null),
          Stream.runHead,
        );
        expect(yield* snapshot(service)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps its chat's tools for as long as it is open, if it can use them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      // Only Codex's side conversation runs tools, with those of the chat.
      const expected = driver === "codex" ? [threadId] : [];
      const { sideChatId } = yield* service.open({ threadId, prompt: "question" });
      const question = yield* Queue.take(harness.questions);
      expect(harness.heldAtOpen()).toEqual(expected);
      yield* Deferred.succeed(question.finish, "answer");
      yield* settled(service);
      yield* TestClock.adjust("20 minutes");
      expect(harness.held()).toEqual(expected);
      yield* service.close({ sideChatId });
      expect(harness.held()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "times out a stalled provider, replays the failure after reconnect, and admits a retry",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(driver);
        const service = yield* harness.openService;
        const opened = yield* service.open({ threadId, prompt: "stalled", messageId: "stalled" });
        const question = yield* Queue.take(harness.questions);
        yield* TestClock.adjust("2 minutes");
        const failure = yield* service.subscribe({ threadId }).pipe(
          Stream.filter((state) => state?.status === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* Deferred.await(harness.interrupted);
        expect(failure?.messages.at(-1)?.status).toBe("failed");
        expect(failure?.error).toContain("timed out");
        expect(yield* snapshot(service)).toEqual(failure);
        // A late provider response cannot replace the failure or a subsequent exchange.
        yield* Deferred.succeed(question.finish, "too late");
        const retry = yield* service.open({ threadId, prompt: "stalled", messageId: "retry" });
        expect(retry.sideChatId).not.toBe(opened.sideChatId);
        const next = yield* Queue.take(harness.questions);
        yield* Deferred.succeed(next.finish, "retry answer");
        const complete = yield* settled(service);
        expect(complete?.messages.map((message) => message.text)).toEqual([
          "stalled",
          "partial",
          "stalled",
          "retry answer",
        ]);
        expect(harness.closes()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("waits longer for an answer that shows nothing before it is complete", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      // Claude and Grok send a side answer in one piece, and Codex may think first, also after
      // it looked something up.
      for (const prompt of ["quiet", "looks something up"]) {
        yield* service.open({ threadId, prompt });
        const question = yield* Queue.take(harness.questions);
        yield* TestClock.adjust("5 minutes");
        yield* Deferred.succeed(question.finish, "long answer");
        const complete = yield* service.subscribe({ threadId }).pipe(
          Stream.filter((state) => state?.status === "idle" || state?.status === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(complete).toMatchObject({ status: "idle", error: null });
        expect(complete?.messages.at(-1)?.text).toBe("long answer");
      }
      yield* service.open({ threadId, prompt: "quiet" });
      yield* Queue.take(harness.questions);
      yield* TestClock.adjust("10 minutes");
      const failure = yield* service.subscribe({ threadId }).pipe(
        Stream.filter((state) => state?.status === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(failure?.error).toContain("10 minutes");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("publishes provider errors and opens a fresh harness for the next question", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const service = yield* harness.openService;
      yield* service.open({ threadId, prompt: "question" });
      const question = yield* Queue.take(harness.questions);
      yield* Deferred.fail(
        question.finish,
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: ProviderDriverKind.make(driver),
          detail: "Provider connection lost",
        }),
      );
      const failure = yield* service.subscribe({ threadId }).pipe(
        Stream.filter((state) => state?.status === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(failure?.error).toContain("Provider connection lost");
      expect(failure?.messages.at(-1)?.status).toBe("failed");
      yield* service.open({ threadId, prompt: "retry" });
      const retry = yield* Queue.take(harness.questions);
      yield* Deferred.succeed(retry.finish, "recovered");
      expect((yield* settled(service))?.messages.at(-1)?.text).toBe("recovered");
      expect(harness.opens()).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("tells a fresh harness the earlier questions the sheet still shows", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      const answered = (service: SideChatService.SideChatService["Service"], answer: string) =>
        Effect.gen(function* () {
          const question = yield* Queue.take(harness.questions);
          yield* Deferred.succeed(question.finish, answer);
          yield* settled(service);
          return question.prompt;
        });
      const service = yield* harness.openService;
      const { sideChatId } = yield* service.open({ threadId, prompt: "Name two editors" });
      yield* answered(service, "Vim and Emacs");
      yield* service.send({ sideChatId, prompt: "And the second one?" });
      const lost = yield* Queue.take(harness.questions);
      expect(lost.prompt).toBe("And the second one?");
      yield* Deferred.fail(
        lost.finish,
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: ProviderDriverKind.make(driver),
          detail: "Provider connection lost",
        }),
      );
      yield* service.subscribe({ threadId }).pipe(
        Stream.filter((state) => state?.status === "failed"),
        Stream.runHead,
      );
      const retried = yield* service.open({ threadId, prompt: "And the second one?" });
      expect(yield* answered(service, "Emacs")).toBe(
        "Earlier side question: Name two editors\n\nYour answer: Vim and Emacs\n\nSide question: And the second one?",
      );
      yield* service.send({ sideChatId: retried.sideChatId, prompt: "Which is older?" });
      expect(yield* answered(service, "Emacs too")).toBe("Which is older?");
      // The same after a restart, and the sheet only ever shows what the person wrote.
      const restored = yield* harness.openService;
      yield* restored.open({ threadId, prompt: "Since when?" });
      expect(yield* answered(restored, "1976")).toContain("Your answer: Emacs too");
      expect((yield* snapshot(restored))?.messages.at(-2)?.text).toBe("Since when?");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("says after a planned restart why the answer under way did not come", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(driver);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.openService;
          yield* service.open({ threadId, prompt: "question" });
          yield* Queue.take(harness.questions);
        }),
      );
      const restored = yield* snapshot(yield* harness.openService);
      expect(restored?.status).toBe("closed");
      expect(restored?.messages.at(-1)?.status).toBe("failed");
      expect(restored?.error).toBe("SSHCode restarted before this answer was done. Ask again.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "restores completed snapshots and marks interrupted answers after restart without opening providers",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness(driver);
        const service = yield* harness.openService;
        yield* service.open({ threadId, prompt: "question", messageId: "saved-question" });
        const question = yield* Queue.take(harness.questions);
        yield* Deferred.succeed(question.finish, "saved answer");
        yield* settled(service);
        // Reading a new service from the same isolated state directory exercises recovery.
        const restored = yield* harness.openService;
        expect((yield* snapshot(restored))?.messages.map((message) => message.text)).toEqual([
          "question",
          "saved answer",
        ]);
        expect((yield* snapshot(restored))?.status).toBe("closed");
        expect(harness.opens()).toBe(1);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const contents = JSON.parse(
          yield* fs.readFileString(path.join(config.stateDir, "side-chats.json")),
        );
        contents.chats[0].state.status = "running";
        // Older servers saved the full answer before saving the idle chat.
        yield* fs.writeFileString(
          path.join(config.stateDir, "side-chats.json"),
          JSON.stringify(contents),
        );
        const answered = yield* snapshot(yield* harness.openService);
        expect(answered?.messages.at(-1)?.text).toBe("saved answer");
        expect(answered?.error).toBeNull();
        contents.chats[0].state.messages[1].status = "streaming";
        contents.chats[0].state.messages[1].activities = [
          { id: "step", label: "Search", status: "running" },
        ];
        yield* fs.writeFileString(
          path.join(config.stateDir, "side-chats.json"),
          JSON.stringify(contents),
        );
        const interrupted = yield* snapshot(yield* harness.openService);
        expect(interrupted?.status).toBe("closed");
        expect(interrupted?.messages.at(-1)?.status).toBe("failed");
        expect(interrupted?.messages.at(-1)?.activities[0]?.status).toBe("failed");
        expect(interrupted?.error).toContain("restarted");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

it.effect(
  "hands an Antigravity side chat the thread's transcript as it stands at each question",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("antigravity");
      const service = yield* harness.openService;
      harness.addTurnItem({
        id: "u1",
        type: "user_message",
        text: "Remember KESTREL-19.",
      } as never);
      harness.addTurnItem({ id: "a1", type: "assistant_message", text: "OK" } as never);
      // Only conversation items reach the side session; reasoning and the like stay out.
      harness.addTurnItem({ id: "r1", type: "reasoning", text: "thinking" } as never);
      const opened = yield* service.open({ threadId, prompt: "What is the codeword?" });
      expect(opened.kind).toBe("btw");
      yield* Deferred.await(harness.opening);
      const summary = (messages: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
        messages.map(
          (message) => `${message.role}:${message.kind}:${message.status}:${message.text}`,
        );
      expect(summary(yield* harness.transcript())).toEqual([
        "user:user_message:completed:Remember KESTREL-19.",
        "assistant:assistant_message:completed:OK",
      ]);
      // The main turn keeps going; the next read includes its work in flight.
      harness.addTurnItem({
        id: "c1",
        type: "command_execution",
        input: "sleep 45",
        exitCode: null,
        output: null,
        status: "inProgress",
      } as never);
      expect(summary(yield* harness.transcript()).at(-1)).toBe(
        "assistant:command_execution:inProgress:Command: sleep 45\nExit code: unknown\n",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("a side chat whose agent goes away while it answers fails instead of waiting", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness("claudeAgent");
    const service = yield* harness.openService;
    yield* service.open({ threadId, prompt: "question" });
    const question = yield* Queue.take(harness.questions);
    // The session the answer comes from ends: whoever waits for it is interrupted, not told why.
    yield* Deferred.interrupt(question.finish);
    const failure = yield* service.subscribe({ threadId }).pipe(
      Stream.filter((state) => state?.status === "failed"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    expect(failure?.messages.at(-1)?.status).toBe("failed");
    expect(failure?.error).toContain("Ask again");
    yield* service.open({ threadId, prompt: "again" });
    const again = yield* Queue.take(harness.questions);
    yield* Deferred.succeed(again.finish, "recovered");
    expect((yield* settled(service))?.messages.at(-1)?.text).toBe("recovered");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "deleting the parent removes a live side chat and its saved answer, including after restart",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness("codex");
      const service = yield* harness.openService;
      const keep = ThreadId.make("keep");
      const other = yield* service.open({ threadId: keep, prompt: "keep this" });
      yield* Queue.take(harness.questions);
      yield* service.close(other);
      const opened = yield* service.open({ threadId, prompt: "erase this" });
      const question = yield* Queue.take(harness.questions);
      harness.deleteParent();
      yield* service.removeDeleted(threadId);
      expect(yield* snapshot(service)).toBeNull();
      expect(harness.closes()).toBe(2);
      yield* question.onUpdate({ type: "text", text: "late reply" });
      yield* TestClock.adjust("1 second");
      expect(yield* snapshot(service)).toBeNull();
      expect((yield* service.open({ threadId, prompt: "again" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(
        (yield* service
          .send({ sideChatId: opened.sideChatId, prompt: "again" })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      const restored = yield* harness.openService;
      expect(yield* snapshot(restored)).toBeNull();
      expect((yield* snapshot(restored, { threadId: keep }))?.messages[0]?.text).toBe("keep this");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), testLayer)),
    ),
);

it.effect(
  "storage cleanup finds a deletion missed during a restart and preserves archived parents",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const harness = yield* makeHarness("claudeAgent");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.openService;
          for (const id of [threadId, ThreadId.make("archive")]) {
            const opened = yield* service.open({ threadId: id, prompt: "question" });
            yield* Queue.take(harness.questions);
            yield* service.close(opened);
          }
        }),
      );
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,deleted_at TEXT,archived_at TEXT)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,deleted_at,archived_at) VALUES(${threadId},'gone',NULL),('archive',NULL,'archived')`;
      const restored = yield* harness.openService;
      yield* restored.removeDeleted();
      expect(yield* snapshot(restored)).toBeNull();
      expect(yield* snapshot(restored, { threadId: ThreadId.make("archive") })).not.toBeNull();
      expect(yield* snapshot(yield* harness.openService)).toBeNull();
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), testLayer)),
    ),
);

it.effect("one saved side chat with an unknown word does not cost the others", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness("claudeAgent");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const file = path.join(stateDir, "side-chats.json");
    const now = yield* Clock.currentTimeMillis;
    const chat = (id: string, kind: string) => ({
      state: {
        sideChatId: `side-${id}`,
        threadId: id,
        kind,
        status: "closed",
        messages: [
          { id: "q", role: "user", text: "question", status: "complete", activities: [] },
          { id: "a", role: "assistant", text: "answer", status: "complete", activities: [] },
        ],
        error: null,
      },
      lastUsedAt: now,
    });
    yield* fs.writeFileString(
      file,
      JSON.stringify({ version: 1, chats: [chat("newer", "aside"), chat(threadId, "btw")] }),
    );
    const service = yield* harness.openService;
    expect((yield* snapshot(service))?.messages.at(-1)?.text).toBe("answer");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("saved side chats that cannot be read are not saved over", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness("claudeAgent");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const file = path.join(stateDir, "side-chats.json");
    const askOnce = Effect.gen(function* () {
      const service = yield* harness.openService;
      yield* service.open({ threadId, prompt: "question" });
      const question = yield* Queue.take(harness.questions);
      yield* Deferred.succeed(question.finish, "answer");
      expect((yield* settled(service))?.messages.at(-1)?.text).toBe("answer");
    }).pipe(Effect.scoped);
    const damaged = `{"version":1,"chats":[{"state":`;
    yield* fs.writeFileString(file, damaged);
    yield* fs.chmod(file, 0o000);
    yield* askOnce;
    yield* fs.chmod(file, 0o600);
    expect(yield* fs.readFileString(file)).toBe(damaged);
    yield* askOnce;
    const kept = (yield* fs.readDirectory(stateDir)).find((name) =>
      name.startsWith("side-chats.json.unreadable-"),
    );
    expect(yield* fs.readFileString(path.join(stateDir, kept ?? "missing"))).toBe(damaged);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
