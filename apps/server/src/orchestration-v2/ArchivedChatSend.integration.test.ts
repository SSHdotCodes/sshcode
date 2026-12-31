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

it.effect(
  "an answer still on the wire when the phone archives the chat leaves the question open",
  () =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: { ask: [{ card: "one" }, { say: "asked" }] },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("ask")));
      yield* server.settle();
      const answer = {
        type: "runtime-request.respond",
        threadId: chat,
        requestId: RuntimeRequestId.make("card:one"),
        answers: { q: "Red" },
      } as const;
      yield* server.send({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId: chat,
      });
      const delayed = yield* server
        .send({
          ...answer,
          commandId: CommandId.make("delayed"),
          requireUnarchived: true,
        })
        .pipe(Effect.provideService(UserClientCommand, true));
      assert.isTrue(Exit.isFailure(delayed));
      const { thread, runtimeRequests, runs } = yield* server.projections.getThreadRecords(chat, [
        "runtimeRequests",
        "runs",
      ]);
      assert.isNotNull(thread.archivedAt);
      assert.equal(runtimeRequests[0]?.status, "pending");
      assert.lengthOf(runs, 1);
      const retry = yield* server
        .send({ ...answer, commandId: CommandId.make("from-archive") })
        .pipe(Effect.provideService(UserClientCommand, true));
      assert.isTrue(Exit.isSuccess(retry));
      yield* server.settle();
      assert.isNull((yield* server.projections.getThread(chat)).archivedAt);
    }).pipe(Effect.scoped),
);

it.effect("archiving a chat also ends the tools of a process it settled away from", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { one: [{ say: "one" }] },
    });
    const send = Effect.fn(function* (command: Parameters<typeof server.send>[0]) {
      assert.isTrue(Exit.isSuccess(yield* server.send(command)));
      yield* server.settle(5);
    });
    const detaches = (commandId: CommandId) =>
      server.sql<{ readonly request: string }>`
        SELECT payload_json AS request FROM orchestration_v2_effect_outbox
        WHERE command_id = ${commandId} AND effect_type = 'provider-session.detach'
      `.pipe(Effect.map((rows) => rows.map(({ request }) => JSON.parse(request))));
    yield* createProject(server);
    yield* send(createThread(chat));
    yield* send(userMessage(chat, ask("one")));
    const [providerThread] = (yield* server.projections.getThreadRecords(chat, ["providerThreads"]))
      .providerThreads;
    const providerSessionId = providerThread!.providerSessionId;
    assert.isNotNull(providerSessionId);
    const [settle, archive] = [CommandId.make("settle"), CommandId.make("archive")];
    // Settled, the chat leaves its process, which can go on with what the chat left running.
    yield* send({ type: "thread.settle", commandId: settle, threadId: chat });
    assert.deepEqual(yield* detaches(settle), [
      { type: "provider-session.detach", providerSessionId, detail: "Thread settled." },
    ]);
    yield* send({ type: "thread.archive", commandId: archive, threadId: chat });
    assert.deepEqual(yield* detaches(archive), [
      {
        type: "provider-session.detach",
        providerSessionId,
        detail: "Thread archived.",
        revokeMcpCredential: true,
      },
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each(["error", "stopped"])(
  "archiving a chat also ends its tools in a process whose record says %s",
  (status) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: { one: [{ say: "one" }] },
      });
      yield* createProject(server);
      for (const command of [createThread(chat), userMessage(chat, ask("one"))]) {
        assert.isTrue(Exit.isSuccess(yield* server.send(command)));
        yield* server.settle(5);
      }
      const { providerThreads } = yield* server.projections.getThreadRecords(chat, [
        "providerThreads",
      ]);
      const providerSessionId = providerThreads[0]!.providerSessionId;
      yield* server.sql`
        UPDATE orchestration_v2_projection_provider_sessions
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE provider_session_id = ${providerSessionId}
      `;
      const archive = CommandId.make("archive");
      assert.isTrue(
        Exit.isSuccess(
          yield* server.send({ type: "thread.archive", commandId: archive, threadId: chat }),
        ),
      );
      const detaches = yield* server.sql<{ readonly request: string }>`
        SELECT payload_json AS request FROM orchestration_v2_effect_outbox
        WHERE command_id = ${archive} AND effect_type = 'provider-session.detach'
      `;
      assert.deepEqual(
        detaches.map(({ request }) => JSON.parse(request)),
        [
          {
            type: "provider-session.detach",
            providerSessionId,
            detail: "Thread archived.",
            revokeMcpCredential: true,
          },
        ],
      );
    }).pipe(Effect.scoped),
);
