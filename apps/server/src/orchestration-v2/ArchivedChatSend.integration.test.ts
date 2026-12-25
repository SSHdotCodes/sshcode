import { assert, it } from "@effect/vitest";
import { CommandId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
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
import { UserClientCommand } from "./userClientCommand.ts";

const chat = ThreadId.make("thread:archived");

it.effect("the user's message brings an archived chat back, and its queue goes on", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        one: [{ gate: "one" }],
        old: [{ say: "old" }],
        busy: [{ gate: "busy" }, { say: "bye" }],
        next: [{ say: "next" }],
      },
    });
    const state = Effect.map(
      server.projections.getThreadRecords(chat, ["runs"]),
      ({ thread, runs }) => ({
        archived: thread.archivedAt !== null,
        runs: runs.map((run) => `${run.status}${run.queueHeld ? " held" : ""}`),
      }),
    );
    const send = Effect.fn(function* (command: Parameters<typeof server.send>[0]) {
      assert.isTrue(Exit.isSuccess(yield* server.send(command)));
      yield* server.settle(5);
    });
    yield* createProject(server);
    yield* send(createThread(chat));
    yield* send(userMessage(chat, ask("one")));
    yield* send(userMessage(chat, ask("old"), "queue"));
    yield* send({ type: "thread.archive", commandId: CommandId.make("archive"), threadId: chat });
    assert.isTrue((yield* state).archived);

    yield* send(userMessage(chat, ask("busy")));
    // What waited when the chat was archived is back as well, and still waits for the user.
    assert.deepEqual(yield* state, {
      archived: false,
      runs: ["failed", "queued held", "running"],
    });
    yield* send({
      type: "queued-run.cancel",
      commandId: CommandId.make("remove"),
      threadId: chat,
      runId: (yield* server.projections.getThreadRecords(chat, ["runs"])).runs[1]!.id,
    });
    yield* send(userMessage(chat, ask("next"), "queue"));
    yield* server.openGate("busy");
    yield* server.settle();
    assert.lengthOf(jobPrompts(server.world.state, "old"), 0);
    assert.lengthOf(jobPrompts(server.world.state, "next"), 1);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect("the user's answer to an old question card brings an archived chat back too", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { ask: [{ card: "one" }, { card: "two" }, { say: "asked" }] },
    });
    const send = Effect.fn(function* (command: Parameters<typeof server.send>[0]) {
      assert.isTrue(Exit.isSuccess(yield* server.send(command)));
      yield* server.settle(5);
    });
    const archived = Effect.map(
      server.projections.getThread(chat),
      (thread) => thread.archivedAt !== null,
    );
    const runs = Effect.map(
      server.projections.getThreadRecords(chat, ["runs"]),
      (records) => records.runs.length,
    );
    const answer = (card: string) =>
      send({
        type: "runtime-request.respond",
        commandId: CommandId.make(`answer:${card}`),
        threadId: chat,
        requestId: RuntimeRequestId.make(`card:${card}`),
        answers: { q: "Red" },
      });
    yield* createProject(server);
    yield* send(createThread(chat));
    yield* send(userMessage(chat, ask("ask")));
    yield* send({ type: "thread.archive", commandId: CommandId.make("archive"), threadId: chat });
    assert.isTrue(yield* archived);

    // One that did not come from the user's own window or phone leaves it where it is.
    yield* answer("one");
    assert.deepEqual([yield* archived, yield* runs], [true, 2]);

    yield* answer("two").pipe(Effect.provideService(UserClientCommand, true));
    assert.deepEqual([yield* archived, yield* runs], [false, 3]);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);
