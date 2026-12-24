import { assert, it } from "@effect/vitest";
import { CommandId, type RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  ask,
  bootServer,
  createProject,
  createThread,
  findStuckWork,
  jobPrompts,
  makeFaultFolder,
  userMessage,
} from "./testkit/FaultHarness.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const chat = ThreadId.make("thread:chat");

/** What a client shows for a refused command. */
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? undefined : userFacingDispatchErrorMessage(Cause.squash(exit.cause));

/** A chat whose agent is busy with job one, until the gate "mid" opens. */
const busyChat = Effect.gen(function* () {
  const server = yield* bootServer({
    folder: yield* makeFaultFolder,
    jobs: {
      one: [{ say: "hello" }, { gate: "mid" }, { say: "bye" }],
      two: [{ say: "two" }],
      three: [{ say: "three" }],
    },
  });
  yield* createProject(server);
  yield* server.send(createThread(chat));
  yield* server.send(userMessage(chat, ask("one")));
  yield* server.settle(2);
  const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
  return { server, run: runs[0]! };
});

it.effect("a steer sent while Stop is still landing goes out after it, with the held queue", () =>
  Effect.gen(function* () {
    const { server, run } = yield* busyChat;
    yield* server.send(userMessage(chat, ask("three"), "queue"));
    server.world.stopping = "slowly";
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: run.id,
      holdQueue: true,
    });
    // The client chose Steer before it saw the Stop.
    const sent = yield* server.send(userMessage(chat, ask("two"), "steer"));
    assert.isTrue(Exit.isSuccess(sent));
    yield* server.settle();
    assert.deepEqual(
      server.world.state.prompts.map((prompt) => prompt.text),
      [ask("one"), ask("three"), ask("two")],
    );
    assert.lengthOf(jobPrompts(server.world.state, "two"), 1);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect("an approval answered on two devices at once takes one answer and says so plainly", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { one: [{ approval: "rm" }, { say: "done" }], two: [{ approval: "mv" }] },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    const open = Effect.gen(function* () {
      yield* server.settle(2);
      const { runs, runtimeRequests } = yield* server.projections.getThreadRecords(chat, [
        "runs",
        "runtimeRequests",
      ]);
      return {
        run: runs.find((run) => run.status === "running" || run.status === "waiting")!,
        request: runtimeRequests.find((request) => request.status === "pending")!,
      };
    });
    const answer = (device: string, requestId: RuntimeRequestId) =>
      server.send({
        type: "runtime-request.respond",
        commandId: CommandId.make(`answer:${device}:${requestId}`),
        threadId: chat,
        requestId,
        decision: "accept",
      });
    yield* server.send(userMessage(chat, ask("one")));
    const first = yield* open;
    const answers = yield* Effect.all(
      [answer("mac", first.request.id), answer("phone", first.request.id)],
      { concurrency: "unbounded" },
    );
    assert.sameMembers(answers.map(refusal), [undefined, "This was already answered."]);
    yield* server.settle();

    yield* server.send(userMessage(chat, ask("two")));
    const second = yield* open;
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: second.run.id,
    });
    yield* server.settle();
    assert.equal(
      refusal(yield* answer("mac", second.request.id)),
      "This no longer needs an answer.",
    );
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);
