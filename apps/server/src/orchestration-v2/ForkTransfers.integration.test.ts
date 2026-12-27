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

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EventSink from "./EventSink.ts";
import {
  accountA,
  accountB,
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

it.effect.each([accountA, accountB])(
  "continues a chat whose provider thread is missing on $instanceId",
  (modelSelection) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        separateChats: true,
        jobs: {
          first: [{ say: "first answer" }],
          second: [{ say: "second answer" }],
          third: [{ say: "third answer" }],
          next: [{ say: "next answer" }],
          later: [{ say: "later answer" }],
        },
      });
      yield* createProject(server);
      yield* server.dispatch(createThread(chat));
      for (const job of ["first", "second", "third"]) {
        yield* send(server, chat, ask(job));
        yield* heard(server, job);
      }
      // Put the first two turns beyond the recent runs kept for ordinary sends.
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      yield* Context.get(server.context, EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:later-ordinal"),
            type: "run.updated",
            threadId: chat,
            runId: runs[2]!.id,
            occurredAt: yield* DateTime.now,
            payload: { ...runs[2]!, ordinal: 40 },
          },
        ],
      });
      yield* server.sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE thread_id = ${chat}`;
      const next = { ...userMessage(chat, ask("next")), modelSelection };
      yield* server.dispatch(next);
      yield* server.dispatch(next);
      yield* heard(server, "next");
      const prompts = jobPrompts(server.world.state, "next");
      assert.lengthOf(prompts, 1);
      assert.deepEqual(prompts[0]!.text.match(/\[\[\w+\]\]|\w+ answer/g), [
        ask("first"),
        "first answer",
        ask("second"),
        "second answer",
        ask("third"),
        "third answer",
        ask("next"),
      ]);
      yield* send(server, chat, ask("later"));
      yield* heard(server, "later");
      assert.equal(jobPrompts(server.world.state, "later")[0]?.text, ask("later"));
    }).pipe(Effect.scoped),
);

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
      update: [{ say: "new work in fork a" }],
      b: [{ say: "said in fork b" }],
      busy: [{ gate: "busy" }, { say: "free again" }],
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

const mergeBack = (server: FaultServer, source: ThreadId, key = "merge") =>
  server.send({
    type: "thread.merge_back",
    commandId: CommandId.make(`${key}:${source}`),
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

const undoFork = Effect.fnUntraced(function* (
  server: FaultServer,
  threadId: ThreadId,
  key: string,
) {
  const { checkpoints } = yield* server.projections.getThreadRecords(threadId, ["checkpoints"]);
  const target = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0)!;
  yield* server.dispatch({
    type: "checkpoint.rollback",
    commandId: CommandId.make(key),
    threadId,
    scopeId: target.scopeId,
    checkpointId: target.id,
    restoreFiles: false,
  });
  yield* server.settle();
  const { runs } = yield* server.projections.getThreadRecords(threadId, ["runs"]);
  assert.isTrue(runs.every((run) => run.status === "rolled_back" || run.status === "queued"));
});

it.effect.each(["switch", "same agent", "nested fork", "missing parent", "switch back"] as const)(
  "a fork with all its own turns undone keeps just its inherited history (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const first = yield* forkedChat;
      const nested = scenario === "nested fork";
      const target = nested ? ThreadId.make("thread:nested") : forks[0];
      if (nested) {
        yield* send(first, forks[0], ask("a"));
        yield* heard(first, "a");
        yield* first.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("nested"),
          sourceThreadId: forks[0],
          targetThreadId: target,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* send(first, target, ask("b"));
      yield* heard(first, "b");
      yield* undoFork(first, target, "undo");
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: first.world.jobs,
        from: yield* first.stop,
        separateChats: true,
      });
      if (scenario === "missing parent")
        yield* server.sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${chat}`;
      const next = {
        ...userMessage(target, ask("next")),
        modelSelection: scenario === "same agent" ? accountA : accountB,
      };
      yield* server.dispatch(next);
      yield* server.dispatch(next);
      yield* heard(server, "next");
      const prompts = jobPrompts(server.world.state, "next");
      assert.lengthOf(prompts, 1);
      const text = prompts[0]!.text;
      if (scenario === "missing parent") assert.equal(text, ask("next"));
      else {
        assert.deepEqual(text.match(/\[\[\w+\]\]/g), [
          ask("origin"),
          ...(nested ? [ask("a")] : []),
          ask("next"),
        ]);
        assert.deepEqual(text.match(/said in (?:the chat|fork [ab])/g), [
          "said in the chat",
          ...(nested ? ["said in fork a"] : []),
        ]);
      }
      if (scenario === "switch back") {
        yield* undoFork(server, target, "undo-again");
        yield* server.dispatch({ ...userMessage(target, ask("back")), modelSelection: accountA });
        yield* heard(server, "back");
        const [back] = jobPrompts(server.world.state, "back");
        assert.deepEqual(back!.text.match(/\[\[\w+\]\]/g), [ask("origin"), ask("back")]);
        assert.lengthOf(back!.text.split("said in the chat"), 2);
      }
      yield* send(server, target, ask("later"));
      yield* heard(server, "later");
      assert.equal(jobPrompts(server.world.state, "later")[0]?.text, ask("later"));
    }).pipe(Effect.scoped),
);

it.effect.each(["queued after undo", "resuming a dropped prompt"] as const)(
  "a fork keeps the original history when changing agents with no turns to hand over (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const first = yield* forkedChat;
      const [fork] = forks;
      const queued = scenario === "queued after undo";
      first.world.taking = "never";
      yield* send(first, fork, ask("a"));
      yield* first.settle(2);
      const { runs } = yield* first.projections.getThreadRecords(fork, ["runs"]);
      const runId = runs[0]!.id;
      if (queued)
        yield* first.dispatch({
          ...userMessage(fork, ask("next"), "queue"),
          modelSelection: accountB,
        });
      yield* first.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId: fork,
        runId,
        holdQueue: true,
      });
      yield* first.settle();
      if (queued) {
        yield* undoFork(first, fork, "undo");
        assert.equal(
          (yield* first.projections.getThreadRecords(fork, ["runs"])).runs.at(-1)?.status,
          "queued",
        );
      } else {
        const { providerTurns } = yield* first.projections.getThreadRecords(fork, [
          "providerTurns",
        ]);
        yield* Context.get(first.context, EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:prompt-dropped"),
              type: "provider-turn.updated",
              threadId: fork,
              runId,
              occurredAt: yield* DateTime.now,
              payload: { ...providerTurns[0]!, promptDropped: true },
            },
          ],
        });
      }
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: first.world.jobs,
        from: yield* first.stop,
        separateChats: true,
      });
      if (queued)
        yield* server.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId: fork,
        });
      else
        yield* server.dispatch({
          ...userMessage(fork, "Resume"),
          manualContinuationOfRunId: runId,
          modelSelection: accountB,
        });
      const job = queued ? "next" : "a";
      yield* heard(server, job);
      const [prompt] = jobPrompts(server.world.state, job);
      assert.include(prompt!.nativeThreadId, accountB.instanceId);
      assert.deepEqual(prompt!.text.match(/\[\[\w+\]\]/g), [ask("origin"), ask(job)]);
      assert.lengthOf(prompt!.text.split("said in the chat"), 2);
      yield* send(server, fork, ask("later"));
      yield* heard(server, "later");
      assert.equal(jobPrompts(server.world.state, "later")[0]?.text, ask("later"));
    }).pipe(Effect.scoped),
);

it.effect.each(["switch", "queued switch", "another fork", "lost session"] as const)(
  "a fork keeps its original conversation after %s",
  (scenario) =>
    Effect.gen(function* () {
      const first = yield* forkedChat;
      const [fork] = forks;
      yield* send(first, fork, ask("a"));
      yield* heard(first, "a");
      yield* send(first, chat, ask("b"));
      yield* heard(first, "b");
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: first.world.jobs,
        from: yield* first.stop,
        separateChats: true,
      });
      const target = scenario === "another fork" ? ThreadId.make("thread:nested") : fork;
      if (target !== fork)
        yield* server.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("nested"),
          sourceThreadId: fork,
          targetThreadId: target,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        });
      if (scenario === "queued switch") {
        yield* send(server, target, ask("busy"));
        yield* server.settle(2);
        yield* server.dispatch({
          ...userMessage(target, ask("next"), "queue"),
          modelSelection: accountB,
        });
        assert.equal(
          (yield* server.projections.getThreadRecords(target, ["runs"])).runs.at(-1)?.status,
          "queued",
        );
        yield* server.openGate("busy");
      } else {
        if (scenario === "lost session") server.world.resuming = "refused";
        else
          yield* server.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("change"),
            threadId: target,
            modelSelection: accountB,
          });
        yield* send(server, target, ask("next"));
      }
      yield* heard(server, "next");
      const [prompt] = jobPrompts(server.world.state, "next");
      server.world.resuming = "at once";
      assert.deepEqual(prompt!.text.match(/said in (?:the chat|fork [ab])/g), [
        "said in the chat",
        "said in fork a",
      ]);
      yield* send(server, target, ask("later"));
      yield* heard(server, "later");
      assert.equal(jobPrompts(server.world.state, "later")[0]?.text, ask("later"));
    }).pipe(Effect.scoped),
);

it.effect("a fork whose original chat is gone from this computer can still change agents", () =>
  Effect.gen(function* () {
    const first = yield* forkedChat;
    const [fork] = forks;
    yield* send(first, fork, ask("a"));
    yield* heard(first, "a");
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: first.world.jobs,
      from: yield* first.stop,
      separateChats: true,
    });
    yield* server.sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${chat}`;
    yield* server.dispatch({
      type: "provider.switch",
      commandId: CommandId.make("change"),
      threadId: fork,
      modelSelection: accountB,
    });
    yield* send(server, fork, ask("next"));
    yield* heard(server, "next");
    const [prompt] = jobPrompts(server.world.state, "next");
    assert.deepEqual(prompt!.text.match(/said in (?:the chat|fork [ab])/g), ["said in fork a"]);
  }).pipe(Effect.scoped),
);

it.effect("a fork opened after its source was rewound keeps only the work at the fork point", () =>
  Effect.gen(function* () {
    const server = yield* forkedChat;
    const undo = Effect.fnUntraced(function* (keep: number) {
      const { checkpoints } = yield* server.projections.getThreadRecords(chat, ["checkpoints"]);
      const target = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === keep)!;
      yield* server.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make(`undo:${keep}`),
        threadId: chat,
        scopeId: target.scopeId,
        checkpointId: target.id,
        restoreFiles: false,
      });
      yield* server.settle();
    });
    yield* send(server, chat, ask("a"));
    yield* heard(server, "a");
    yield* undo(1);
    yield* send(server, chat, ask("b"));
    yield* heard(server, "b");
    const target = ThreadId.make("thread:before-rewind");
    yield* server.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork-before-rewind"),
      sourceThreadId: chat,
      targetThreadId: target,
      sourcePoint: { type: "latest_stable" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* undo(0);
    yield* send(server, target, ask("next"));
    yield* heard(server, "next");
    const [prompt] = jobPrompts(server.world.state, "next");
    assert.notInclude(prompt!.text, "run-status=rolled_back");
    assert.deepEqual(prompt!.text.match(/said in (?:the chat|fork [ab])/g), [
      "said in the chat",
      "said in fork b",
    ]);
  }).pipe(Effect.scoped),
);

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

it.effect.each(["switch", "lost session", "another merge and switch"] as const)(
  "a new session still knows the work merged into an earlier turn after %s",
  (scenario) =>
    Effect.gen(function* () {
      const first = yield* answeredForks;
      for (const source of forks) yield* mergeBack(first, source);
      yield* send(first, chat, ask("next"));
      yield* heard(first, "next");
      yield* send(first, forks[0], ask("update"));
      yield* heard(first, "update");
      const updated = scenario === "another merge and switch";
      if (updated) {
        yield* mergeBack(first, forks[0], "new-work");
        yield* send(first, chat, ask("again"));
        yield* heard(first, "again");
      }
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: first.world.jobs,
        from: yield* first.stop,
        separateChats: true,
      });
      if (scenario === "lost session") server.world.resuming = "refused";
      yield* server.dispatch({
        ...userMessage(chat, ask("later")),
        ...(scenario === "lost session" ? {} : { modelSelection: accountB }),
      });
      yield* heard(server, "later");
      const [prompt] = jobPrompts(server.world.state, "later");
      assert.deepEqual(prompt!.text.match(/\[\[\w+\]\]/g), [
        ask("origin"),
        ask("a"),
        ask("b"),
        ask("next"),
        ...(updated ? [ask("update"), ask("again")] : []),
        ask("later"),
      ]);
      for (const source of forks) assert.include(prompt!.text, `thread=${source}`);
    }).pipe(Effect.scoped),
);

it.effect.each(["filtered", "missing"] as const)(
  "a merge stays in order when its turn's first item is %s",
  (scenario) =>
    Effect.gen(function* () {
      const server = yield* answeredForks;
      for (const source of forks) yield* mergeBack(server, source);
      yield* send(server, chat, ask("next"));
      yield* heard(server, "next");
      yield* send(server, chat, ask("later"));
      yield* heard(server, "later");
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      const merged = runs[1]!.id;
      // Only the user message remains, or the entire turn's items have gone.
      yield* server.sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${chat} AND run_id = ${merged}
          AND (${scenario} = 'missing' OR type <> 'user_message')`;
      if (scenario === "filtered") {
        // A steer already included in the next live prompt is left out of history.
        const next = IdAllocator.derive.run({ threadId: chat, ordinal: 4 });
        yield* server.sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = json_set(payload_json, '$.steerDeliveryRunId', ${next})
          WHERE thread_id = ${chat} AND run_id = ${merged} AND type = 'user_message'`;
      }
      const restarted = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: server.world.jobs,
        from: yield* server.stop,
      });
      restarted.world.resuming = "refused";
      yield* send(restarted, chat, ask("again"));
      yield* heard(restarted, "again");
      const [prompt] = jobPrompts(restarted.world.state, "again");
      assert.deepEqual(prompt!.text.match(/said in fork [ab]/g), [
        "said in fork a",
        "said in fork b",
      ]);
      assert.deepEqual(prompt!.text.match(/\[\[\w+\]\]/g), [
        ask("origin"),
        ask("a"),
        ask("b"),
        ask("later"),
        ask("again"),
      ]);
    }).pipe(Effect.scoped),
);

it.effect.each(["pending", "consumed"] as const)(
  "two windows merging the same answer hand it over only once (%s)",
  (when) =>
    Effect.gen(function* () {
      const server = yield* answeredForks;
      const fork = forks[0];
      assert.isUndefined(refusal(yield* mergeBack(server, fork)));
      if (when === "pending")
        assert.isUndefined(refusal(yield* mergeBack(server, fork, "other-window")));
      yield* send(server, chat, ask("next"));
      yield* heard(server, "next");
      assert.include(jobPrompts(server.world.state, "next")[0]?.text, "said in fork a");
      if (when === "consumed")
        assert.isUndefined(refusal(yield* mergeBack(server, fork, "other-window")));
      yield* send(server, chat, ask("later"));
      yield* heard(server, "later");
      assert.equal(jobPrompts(server.world.state, "later")[0]?.text, ask("later"));
      assert.lengthOf(yield* transfersTo(server, chat), 1);

      yield* send(server, fork, ask("update"));
      yield* heard(server, "update");
      assert.isUndefined(refusal(yield* mergeBack(server, fork, "updated")));
      assert.deepEqual(
        (yield* transfersTo(server, chat)).map(({ status }) => status),
        ["consumed", "pending"],
      );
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

it.effect.each(["fork", "merge back", "switch during undo"] as const)(
  "a message sent during undo still takes the history the undone turn carried (%s)",
  (source) =>
    Effect.gen(function* () {
      const merged = source !== "fork";
      const first = yield* merged ? answeredForks : forkedChat;
      const threadId = merged ? chat : forks[0];
      const history = merged ? "said in fork a" : "said in the chat";
      if (merged) yield* mergeBack(first, forks[0]);
      else
        yield* first.send({
          type: "provider.switch",
          commandId: CommandId.make("switch"),
          threadId,
          modelSelection: accountB,
        });
      yield* send(first, threadId, ask("next"));
      yield* heard(first, "next");
      assert.include(jobPrompts(first.world.state, "next")[0]?.text, history);
      const { checkpoints } = yield* first.projections.getThreadRecords(threadId, ["checkpoints"]);
      const target = checkpoints.find(
        (checkpoint) => checkpoint.ordinalWithinScope === (merged ? 1 : 0),
      )!;
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: first.world.jobs,
        from: yield* first.stop,
      });
      server.world.opening = "waits";
      const undo = yield* server.send({
        type: "checkpoint.rollback",
        commandId: CommandId.make("undo-merge"),
        threadId,
        scopeId: target.scopeId,
        checkpointId: target.id,
        restoreFiles: false,
      });
      assert.isUndefined(refusal(undo));
      yield* server.settle(2);
      if (source === "switch during undo")
        assert.isUndefined(
          refusal(
            yield* server.send({
              type: "provider.switch",
              commandId: CommandId.make("switch-before-retry"),
              threadId,
              modelSelection: accountB,
            }),
          ),
        );
      yield* send(server, threadId, ask("later"));
      yield* server.openGate("opening");
      yield* heard(server, "later");
      if (source === "switch during undo") {
        const [transfer] = yield* transfersTo(server, threadId);
        assert.equal(transfer?.targetProviderInstanceId, accountB.instanceId);
        const { contextHandoffs, runs } = yield* server.projections.getThreadRecords(threadId, [
          "contextHandoffs",
          "runs",
        ]);
        const resolution = transfer?.resolution;
        if (!resolution || resolution.strategy === "native_fork")
          return assert.fail("Expected portable history");
        const handoff = contextHandoffs.find((entry) => entry.id === resolution.contextHandoffId);
        const run = runs.find((entry) => entry.id === transfer?.targetRunId);
        assert.isDefined(run?.providerThreadId);
        assert.equal(run?.providerInstanceId, accountB.instanceId);
        assert.equal(handoff?.toProviderThreadId, run?.providerThreadId);
      }
      assert.lengthOf(jobPrompts(server.world.state, "later")[0]!.text.split(history), 2);
      assert.deepEqual(
        (yield* transfersTo(server, threadId)).map((transfer) => transfer.status),
        ["consumed"],
      );
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);
