import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type OrchestrationV2ContextTransfer,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as EventSink from "./EventSink.ts";
import {
  ask,
  bootServer,
  createProject,
  createThread,
  type FaultServer,
  findStuckWork,
  jobPrompts,
  makeFaultFolder,
  userMessage,
} from "./testkit/FaultHarness.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const chat = ThreadId.make("thread:chat");
const forks = [ThreadId.make("thread:fork-a"), ThreadId.make("thread:fork-b")] as const;

/** What a client shows for a refused command. */
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? undefined : userFacingDispatchErrorMessage(Cause.squash(exit.cause));

const send = Effect.fnUntraced(function* (
  server: FaultServer,
  ...message: Parameters<typeof userMessage>
) {
  assert.isUndefined(refusal(yield* server.send(userMessage(...message))));
});

/** Runs until the model read `job` and nothing is left to do. A handoff asks Git, in real time. */
const heard = (server: FaultServer, job: string) =>
  server
    .until(`the prompt ${job}`, () =>
      Effect.sync(() => jobPrompts(server.world.state, job).length > 0),
    )
    .pipe(Effect.andThen(server.settle()));

/** What other chats handed to this one. */
const transfersTo = (server: FaultServer, threadId: ThreadId) =>
  server.projections
    .getThreadRecords(threadId, ["contextTransfers"])
    .pipe(
      Effect.map(({ contextTransfers }) =>
        contextTransfers.filter((transfer) => transfer.targetThreadId === threadId),
      ),
    );

/** A chat with an answer, and forks of it that have not run yet. */
const forkedChat = Effect.gen(function* () {
  const server = yield* bootServer({
    folder: yield* makeFaultFolder,
    jobs: {
      origin: [{ say: "said in the chat" }],
      a: [{ say: "said in fork a" }],
      b: [{ say: "said in fork b" }],
      busy: [{ gate: "busy" }],
      next: [{ say: "next" }],
      later: [{ say: "later" }],
    },
  });
  yield* createProject(server);
  yield* server.send(createThread(chat));
  yield* send(server, chat, ask("origin"));
  yield* server.settle(5);
  for (const target of forks)
    yield* server.send({
      type: "thread.fork",
      commandId: CommandId.make(`fork:${target}`),
      sourceThreadId: chat,
      targetThreadId: target,
      sourcePoint: { type: "latest_stable" },
      createdBy: "user",
      creationSource: "web",
    });
  return server;
});

const mergeBack = (server: FaultServer, source: ThreadId) =>
  server.send({
    type: "thread.merge_back",
    commandId: CommandId.make(`merge:${source}`),
    sourceThreadId: source,
    targetThreadId: chat,
    sourcePoint: { type: "latest_stable" },
    createdBy: "user",
    creationSource: "web",
  });

/** The same chat after both forks answered. */
const answeredForks = Effect.gen(function* () {
  const server = yield* forkedChat;
  yield* send(server, forks[0], ask("a"));
  yield* send(server, forks[1], ask("b"));
  yield* server.settle(5);
  return server;
});

it.effect("a chat two forks were merged into takes the next message, with both forks' work", () =>
  Effect.gen(function* () {
    const server = yield* answeredForks;
    for (const source of forks) yield* mergeBack(server, source);
    yield* send(server, chat, ask("next"));
    yield* heard(server, "next");
    const [prompt] = jobPrompts(server.world.state, "next");
    assert.include(prompt?.text, "said in fork a");
    assert.include(prompt?.text, "said in fork b");
    assert.deepEqual(
      (yield* transfersTo(server, chat)).map((transfer) => transfer.status),
      ["consumed", "consumed"],
    );
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect("a message queued in a busy chat brings what a fork merged back meanwhile", () =>
  Effect.gen(function* () {
    const server = yield* answeredForks;
    yield* send(server, chat, ask("busy"));
    yield* server.settle(2);
    yield* mergeBack(server, forks[0]);
    yield* send(server, chat, ask("next"), "queue");
    yield* send(server, chat, ask("later"), "queue");
    yield* server.openGate("busy");
    yield* heard(server, "later");
    assert.include(jobPrompts(server.world.state, "next")[0]?.text, "said in fork a");
    // Only once: the turn after it already has it in its conversation.
    assert.deepEqual(
      jobPrompts(server.world.state, "later").map((prompt) => prompt.text),
      [ask("later")],
    );
    assert.deepEqual(
      (yield* transfersTo(server, chat)).map((transfer) => transfer.status),
      ["consumed"],
    );
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect.each(["stopped while it started", "could not start"] as const)(
  "a fork whose first turn %s still knows its source when the queue goes on",
  (first) =>
    Effect.gen(function* () {
      const server = yield* forkedChat;
      const [fork] = forks;
      server.world.opening = "waits";
      yield* send(server, fork, ask("a"));
      yield* server.settle(2);
      yield* send(server, fork, ask("b"), "queue");
      if (first === "could not start") server.world.opening = "refused";
      else {
        const { runs } = yield* server.projections.getThreadRecords(fork, ["runs"]);
        assert.deepEqual(
          runs.map((run) => run.status),
          ["starting", "queued"],
        );
        yield* server.send({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId: fork,
          runId: runs[0]!.id,
        });
      }
      yield* server.openGate("opening");
      yield* server.settle();
      server.world.opening = "at once";
      yield* server.send({
        type: "queue.resume",
        commandId: CommandId.make("resume"),
        threadId: fork,
      });
      yield* heard(server, "b");
      const [prompt] = jobPrompts(server.world.state, "b");
      // The fork's own conversation is a copy of its source's.
      assert.isTrue(server.world.native(prompt!.nativeThreadId).jobs.has("origin"));
      assert.deepEqual(
        (yield* transfersTo(server, fork)).map((transfer) => transfer.status),
        ["consumed"],
      );
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("a fork that already talked without its source gets it as text, and keeps its talk", () =>
  Effect.gen(function* () {
    const server = yield* forkedChat;
    const [fork] = forks;
    yield* send(server, fork, ask("a"));
    yield* server.settle(5);
    // As an older server left it, when the first turn never reached the agent.
    const [transfer] = yield* transfersTo(server, fork);
    yield* Context.get(server.context, EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:fork-still-pending"),
          type: "context-transfer.updated",
          threadId: fork,
          occurredAt: yield* DateTime.now,
          payload: {
            ...transfer!,
            status: "pending",
            resolution: null,
            consumedAt: null,
          } satisfies OrchestrationV2ContextTransfer,
        },
      ],
    });
    yield* send(server, fork, ask("next"));
    yield* heard(server, "next");
    const [before] = jobPrompts(server.world.state, "a");
    const [after] = jobPrompts(server.world.state, "next");
    assert.include(after?.text, "said in the chat");
    assert.equal(after?.nativeThreadId, before?.nativeThreadId);
    assert.isTrue(server.world.native(after!.nativeThreadId).jobs.has("a"));
  }).pipe(Effect.scoped),
);
