import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MonitorService } from "../monitors/MonitorService.ts";
import {
  accountB,
  answerRequests,
  ask,
  bootServer,
  createProject,
  createThread,
  type FaultServer,
  findStuckWork,
  jobPrompts,
  makeFaultFolder,
  promptsWith,
  resultOf,
  userMessage,
} from "./testkit/FaultHarness.ts";
import * as EventSink from "./EventSink.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

const chat = ThreadId.make("thread:chat");

/** What a client shows for a refused command. */
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? undefined : userFacingDispatchErrorMessage(Cause.squash(exit.cause));

/** A chat whose agent is busy with job one, until the gate "mid" opens. */
const busyChat = Effect.gen(function* () {
  const folder = yield* makeFaultFolder;
  const server = yield* bootServer({
    folder,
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
  return { server, folder, run: runs[0]! };
});

it.effect("after Stop only the unread of two identical answers from one subagent comes along", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        one: [
          { delegate: "near", wake: "settled_only" },
          { wait: "near" },
          { tell: "near", job: "more" },
          { gate: "end" },
        ],
        near: [{ say: "same answer" }],
        more: [{ say: "same answer" }, { gate: "late" }],
        next: [{ say: "finished" }],
      },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(10);
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    server.world.stopping = "at once";
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: runs[0]!.id,
      holdQueue: true,
    });
    yield* server.settle(3);
    const { subagents } = yield* server.projections.getThreadRecords(chat, ["subagents"]);
    assert.deepEqual(
      subagents.map((t) => [t.result, t.completionDelivery?.state]),
      [
        ["same answer", "acknowledged"],
        ["same answer", "pending"],
      ],
    );
    yield* server.send(userMessage(chat, ask("next")));
    yield* server.settle(5);
    const text = jobPrompts(server.world.state, "next")[0]!.text;
    assert.lengthOf(text.match(/same answer/g) ?? [], 1, text);
    assert.match(text, /^Subagent "near" \S+ interrupted /);
  }).pipe(Effect.scoped),
);

it.effect.each(["busy", "waiting for them"] as const)(
  "a lead that Stop reached while %s reads once, by name, which subagents it ended",
  (lead) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          one: [
            { delegate: "manager" },
            { delegate: "worker" },
            { say: "Two work for me." },
            ...(lead === "busy" ? [{ gate: "never" }] : []),
          ],
          worker: [{ say: "Reading the code." }, { gate: "never" }],
          manager: [{ delegate: "deep" }, { say: "I wait for one more." }],
          deep: [{ say: "Digging." }, { gate: "never" }],
          next: [{ say: "finished" }],
          last: [{ say: "finished" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(10);
      server.world.stopping = "at once";
      yield* server.send({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: chat,
      });
      yield* server.settle(10);
      // Stop starts nothing by itself.
      assert.lengthOf(
        server.world.state.prompts.filter((prompt) => prompt.threadId === chat),
        1,
      );

      yield* server.send(userMessage(chat, ask("next")));
      yield* server.settle(5);
      yield* server.send(userMessage(chat, ask("last")));
      yield* server.settle(5);
      const { subagents } = yield* server.projections.getThreadRecords(chat, ["subagents"]);
      assert.deepEqual(
        subagents.map((task) => [task.title, task.status]),
        [
          // Its turn was over, but not its work.
          ["manager", "interrupted"],
          ["worker", "interrupted"],
        ],
      );
      const [next] = jobPrompts(server.world.state, "next");
      const lines = next!.text.split("\n").filter((line) => !line.startsWith("App saw:"));
      assert.deepEqual(
        lines.map((line) => line.replace(/\(\S+\)/g, "()")),
        [
          'Subagent "manager" () interrupted ()',
          "I wait for one more.",
          "",
          'Subagent "worker" () interrupted ()',
          "Reading the code.",
          "",
          ask("next"),
        ],
      );
      assert.equal(jobPrompts(server.world.state, "last")[0]!.text, ask("last"));
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect.each(["at once", "slowly"] as const)(
  "a message right behind Stop already says which subagents end, though they end %s",
  (stopping) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          one: [{ delegate: "worker" }, { say: "It works for me." }],
          worker: [{ say: "Reading the code." }, { gate: "never" }],
          next: [{ say: "finished" }],
          last: [{ say: "finished" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(10);
      server.world.stopping = stopping;
      yield* server.send({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: chat,
      });
      yield* server.send(userMessage(chat, ask("next")));
      yield* server.settle(20);
      assert.match(
        jobPrompts(server.world.state, "next")[0]!.text,
        /^Subagent "worker" \(\S+\) interrupted \(\S+\)\nStopped before it reported\.\n\n\[\[next\]\]$/,
      );

      const { subagents } = yield* server.projections.getThreadRecords(chat, ["subagents"]);
      assert.deepEqual(
        subagents.map(({ status, completionDelivery }) => [status, completionDelivery?.state]),
        [["interrupted", "acknowledged"]],
      );
      yield* server.send(userMessage(chat, ask("last")));
      yield* server.settle(5);
      assert.equal(jobPrompts(server.world.state, "last")[0]!.text, ask("last"));
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

/** A stopped lead whose subagent "far" runs on another computer that has not answered yet. */
const stoppedFar = Effect.gen(function* () {
  const server = yield* bootServer({
    folder: yield* makeFaultFolder,
    jobs: {
      one: [{ delegate: "near" }, { say: "It works for me." }],
      near: [{ say: "Reading the code." }],
      next: [{ say: "One moment." }, { gate: "next" }, { say: "finished" }],
      last: [{ say: "finished" }],
      again: [{ say: "finished" }],
    },
  });
  yield* createProject(server);
  yield* server.send(createThread(chat));
  yield* server.send(userMessage(chat, ask("one")));
  yield* server.settle(10);
  const cards = Effect.map(
    server.projections.getThreadRecords(chat, ["subagents"]),
    ({ subagents }) => subagents,
  );
  const near = (yield* cards)[0]!;
  const far = NodeId.make("node:far");
  /** The other computer says how it stands there. */
  const hear = (status: "running" | "cancelled" | "completed") =>
    Effect.flatMap(DateTime.now, (now) =>
      server.send({
        type: "delegated_task.remote.sync",
        commandId: CommandId.make(`far:${status}`),
        threadId: chat,
        task: {
          ...near,
          id: far,
          title: "far",
          remote: { environmentId: EnvironmentId.make("other") },
          childThreadId: ThreadId.make("thread:far"),
          completionWake: "always",
          completionDelivery: undefined,
          status,
          result: status === "running" ? null : "All nine tests pass.",
          completedAt: status === "running" ? null : now,
        },
      }),
    );
  yield* hear("running");
  yield* server.send({
    type: "thread.stop",
    commandId: CommandId.make("stop"),
    threadId: chat,
  });
  yield* server.settle(5);
  const delivery = Effect.map(
    cards,
    (tasks) => tasks.find((task) => task.id === far)?.completionDelivery?.state,
  );
  const say = (job: string) =>
    server.send(userMessage(chat, ask(job))).pipe(Effect.andThen(server.settle(5)));
  const told = (job: string) =>
    jobPrompts(server.world.state, job)[0]!.text.replace(/\(\S+\)/g, "()");
  return { server, hear, delivery, say, told };
});
const stoppedLine = 'Subagent "far" () interrupted ()\nStopped before it reported.\n\n';

it.effect.each([
  { ended: "cancelled", when: "during the next turn" },
  { ended: "cancelled", when: "after it" },
  { ended: "completed", when: "during the next turn" },
  { ended: "completed", when: "after it" },
] as const)(
  "Stop is told of a subagent whose computer is away, which turns out $ended $when",
  ({ ended, when }) =>
    Effect.gen(function* () {
      const { server, hear, delivery, say, told } = yield* stoppedFar;
      // The other computer reads this as the Stop, however long it stays away.
      assert.equal(yield* delivery, "disposed");
      yield* say("next");
      if (when === "during the next turn") yield* hear(ended);
      yield* server.openGate("next");
      yield* server.settle(5);
      if (when === "after it") {
        assert.equal(yield* delivery, "disposed");
        yield* hear(ended);
      }
      yield* server.settle(5);
      yield* say("last");
      yield* say("again");
      assert.equal(told("next"), stoppedLine + ask("next"));
      // One that had finished its work before the Stop reached it still has a result to tell.
      assert.equal(
        told("last"),
        ended === "completed"
          ? `Subagent "far" () completed ()\nAll nine tests pass.\n\n${ask("last")}`
          : ask("last"),
      );
      assert.equal(told("again"), ask("again"));
      assert.equal(yield* delivery, "acknowledged");
    }).pipe(Effect.scoped),
);

it.effect("a result that arrived while the lead's next session opened still reaches it", () =>
  Effect.gen(function* () {
    const { server, hear, say } = yield* stoppedFar;
    yield* server.send({
      type: "provider.switch",
      commandId: CommandId.make("switch"),
      threadId: chat,
      modelSelection: accountB,
    });
    server.world.opening = "waits";
    yield* say("next");
    assert.isEmpty(jobPrompts(server.world.state, "next"));
    yield* hear("completed");
    yield* server.openGate("opening");
    yield* server.openGate("next");
    yield* server.settle(10);
    yield* server.orchestrator.recoverDelegatedTasks;
    yield* say("last");
    yield* say("again");
    const next = jobPrompts(server.world.state, "next")[0]!.text;
    assert.include(next, "Stopped before it reported.");
    assert.include(jobPrompts(server.world.state, "last")[0]!.text, "All nine tests pass.");
    assert.lengthOf(promptsWith(server.world.state, "All nine tests pass."), 1);
  }).pipe(Effect.scoped),
);

it.effect.each(["carried", "read"] as const)(
  "a late result reaches a turn that %s news of the Stop",
  (how) =>
    Effect.gen(function* () {
      const { server, hear, say, told } = yield* stoppedFar;
      yield* say("next");
      const taskId = NodeId.make("node:far");
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      const run = runs.find((r) => r.carriedTaskIds?.includes(taskId))!;
      // The result beats the turn's automatic acknowledgement to the parent lock.
      // Reading the actual report with task_status in that turn does count.
      yield* hear("completed");
      const ack = yield* server.send({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(
          how === "carried" ? `server:carried-result:${run.id}:${taskId}` : "task-status",
        ),
        parentThreadId: chat,
        taskId,
        observedByRunId: run.id,
      });
      assert.isTrue(Exit.isSuccess(ack));
      yield* server.openGate("next");
      yield* server.settle(5);
      yield* say("last");
      assert.equal(told("last").includes("All nine tests pass."), how === "carried");
    }).pipe(Effect.scoped),
);

it.effect("a lead hears again of the Stop when the turn that told it is undone", () =>
  Effect.gen(function* () {
    const { server, hear, delivery, say, told } = yield* stoppedFar;
    yield* server.openGate("next");
    yield* say("next");
    assert.equal(told("next"), stoppedLine + ask("next"));
    // The turns before it: "one", and the wake with the report of "near".
    yield* takeBackTo(server, 2);
    assert.equal(yield* delivery, "disposed");
    yield* say("last");
    assert.equal(told("last"), stoppedLine + ask("last"));
    yield* hear("cancelled");
    yield* server.settle(5);
    yield* say("again");
    assert.equal(told("again"), ask("again"));
  }).pipe(Effect.scoped),
);

it.effect("Undo of the result after the Stop leaves the result for the next turn", () =>
  Effect.gen(function* () {
    const { server, hear, delivery, say, told } = yield* stoppedFar;
    yield* server.openGate("next");
    yield* say("next");
    assert.equal(told("next"), stoppedLine + ask("next"));
    yield* hear("completed");
    yield* server.settle(5);
    yield* say("last");
    const result = 'Subagent "far" () completed ()\nAll nine tests pass.\n\n';
    assert.equal(told("last"), result + ask("last"));
    // Keep the turn that announced the Stop. Undo only the turn that read the report.
    yield* takeBackTo(server, 3);
    assert.equal(yield* delivery, "pending");
    yield* say("again");
    assert.equal(told("again"), result + ask("again"));
    assert.equal(yield* delivery, "acknowledged");
  }).pipe(Effect.scoped),
);

// Seeds 1503 and 1612.
it.effect("the notice of a question answered before the lead read it leaves no open row", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        one: [{ delegate: "child" }, { gate: "lead" }, { say: "done" }],
        child: [{ card: "choice" }, { gate: "child" }, { say: resultOf("child") }],
      },
    });
    server.world.reading = "later";
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(10);
    const notice = Effect.map(
      server.projections.getThreadRecords(chat, ["turnItems"], {
        turnItemTypes: ["notification"],
      }),
      ({ turnItems }) => turnItems.map((item) => item.status),
    );
    assert.deepEqual(yield* notice, ["pending"]);
    assert.equal(yield* answerRequests(server), 1);
    yield* server.openGate("lead");
    yield* server.settle(10);
    assert.deepEqual(yield* notice, ["cancelled"]);
    // No turn for a question that nobody can answer any more.
    assert.lengthOf(
      server.world.state.prompts.filter((prompt) => prompt.threadId === chat),
      1,
    );
    yield* server.openGate("child");
    yield* server.settle(20);
    assert.lengthOf(promptsWith(server.world.state, resultOf("child")), 1);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

// Stop is team seed 312, with a program that never heeds it.
it.effect.each(
  (["later", "refuses at the end"] as const).flatMap((reading) =>
    (["Send now", "Stop reply", "Stop", "Stop after Stop reply"] as const).map((cutBy) => ({
      cutBy,
      reading,
    })),
  ),
)(
  "a subagent's question that $cutBy cut is told if it still counts, with news read $reading",
  ({ cutBy, reading }) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          one: [{ delegate: "child" }, { gate: "lead" }, { say: "done" }],
          next: [{ say: "next" }],
          child: [{ card: "choice" }, { gate: "child" }, { say: resultOf("child") }],
        },
      });
      server.world.reading = reading;
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(10);
      if (cutBy === "Send now") yield* server.send(userMessage(chat, ask("next"), "queue"));
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      const stopped = cutBy.startsWith("Stop") && cutBy !== "Stop reply";
      if (stopped) server.world.stopping = "never";
      const cut = (
        extra: Pick<
          Extract<OrchestrationV2Command, { type: "run.interrupt" }>,
          "holdQueue" | "keepHelpers" | "sendQueuedRunId"
        >,
      ) =>
        server.send({
          type: "run.interrupt",
          commandId: CommandId.make(`cut:${JSON.stringify(extra)}`),
          threadId: chat,
          runId: runs[0]!.id,
          ...extra,
        });
      if (cutBy === "Send now") yield* cut({ keepHelpers: true, sendQueuedRunId: runs[1]!.id });
      if (cutBy.endsWith("Stop reply")) yield* cut({ keepHelpers: true });
      if (stopped) yield* cut({ holdQueue: true });
      server.world.reading = "at once";
      yield* server.settle(60);
      assert.lengthOf(promptsWith(server.world.state, "Which one for choice?"), stopped ? 0 : 1);
      const { turnItems } = yield* server.projections.getThreadRecords(chat, ["turnItems"], {
        turnItemTypes: ["notification"],
      });
      assert.deepEqual(
        turnItems.map((item) => item.status),
        [stopped && reading === "later" ? "interrupted" : "completed"],
      );
      if (stopped) return;
      assert.equal(yield* answerRequests(server), 1);
      yield* server.openGate("child");
      yield* server.settle(20);
      assert.lengthOf(promptsWith(server.world.state, resultOf("child")), 1);
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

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

it.effect.each([
  ["Stop", "later"],
  ["Stop", "refuses at the end"],
  ["archiving the chat", "later"],
] as const)(
  "a message %s cut before the agent read it (%s) goes along with the next one, once",
  ([cutBy, reading]) =>
    Effect.gen(function* () {
      const { server, run } = yield* busyChat;
      server.world.reading = reading;
      yield* server.send(userMessage(chat, ask("two"), "steer"));
      yield* server.settle(2);
      yield* server.send(
        cutBy === "Stop"
          ? {
              type: "run.interrupt",
              commandId: CommandId.make("cut"),
              threadId: chat,
              runId: run.id,
              holdQueue: true,
            }
          : { type: "thread.archive", commandId: CommandId.make("cut"), threadId: chat },
      );
      yield* server.settle();
      assert.lengthOf(server.world.state.prompts, 1, "nothing starts by itself");
      for (const text of [ask("three"), "Thanks"]) {
        yield* server.send(userMessage(chat, text));
        yield* server.settle();
      }
      assert.deepEqual(
        server.world.state.prompts.map((prompt) => prompt.text),
        [
          ask("one"),
          `Sent while you were working, possibly unread:\n${ask("two")}\n\n${ask("three")}`,
          "Thanks",
        ],
      );
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect(
  "a message that begins with a path is no command, so a message Stop cut goes with it",
  () =>
    Effect.gen(function* () {
      const { server, run } = yield* busyChat;
      server.world.reading = "later";
      yield* server.send(userMessage(chat, ask("two"), "steer"));
      yield* server.settle(2);
      yield* server.send({
        type: "run.interrupt",
        commandId: CommandId.make("cut"),
        threadId: chat,
        runId: run.id,
        holdQueue: true,
      });
      yield* server.settle();
      yield* server.send(userMessage(chat, "/home/me/app.log:12 shows why"));
      yield* server.settle();
      assert.equal(
        server.world.state.prompts.at(-1)!.text,
        `Sent while you were working, possibly unread:\n${ask("two")}\n\n/home/me/app.log:12 shows why`,
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "a message Stop cut still goes along after two commands, with the next real message",
  () =>
    Effect.gen(function* () {
      const { server, run } = yield* busyChat;
      server.world.reading = "later";
      yield* server.send(userMessage(chat, ask("two"), "steer"));
      yield* server.settle(2);
      yield* server.send({
        type: "run.interrupt",
        commandId: CommandId.make("cut"),
        threadId: chat,
        runId: run.id,
        holdQueue: true,
      });
      yield* server.settle();
      // A command works only at the start of a prompt, so it takes nothing along.
      for (const text of [
        "/review the change",
        "/apps/web:review it again",
        ask("three"),
        "Thanks",
      ]) {
        yield* server.send(userMessage(chat, text));
        yield* server.settle();
      }
      assert.deepEqual(
        server.world.state.prompts.map((prompt) => prompt.text),
        [
          ask("one"),
          "/review the change",
          "/apps/web:review it again",
          `Sent while you were working, possibly unread:\n${ask("two")}\n\n${ask("three")}`,
          "Thanks",
        ],
      );
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("a message stays to be told however many prompts the agent drops in a row", () =>
  Effect.gen(function* () {
    const { server } = yield* busyChat;
    yield* server.openGate("mid");
    yield* server.settle();
    server.world.taking = "never";
    for (const text of [ask("two"), ask("three")]) {
      yield* server.send(userMessage(chat, text));
      yield* server.settle(2);
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      yield* server.send({
        type: "run.interrupt",
        commandId: CommandId.make(`stop:${text}`),
        threadId: chat,
        runId: runs.at(-1)!.id,
        holdQueue: true,
      });
      yield* server.settle();
    }
    server.world.taking = "at once";
    for (const text of ["Go on", "Thanks"]) {
      yield* server.send(userMessage(chat, text));
      yield* server.settle();
    }
    const [, next, last] = server.world.state.prompts;
    assert.include(next!.text, ask("two"));
    assert.include(next!.text, ask("three"));
    assert.equal(last!.text, "Thanks");
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect.each(["Go on", "/review the change"])(
  "a message sent into a turn whose prompt was dropped is told once, also with %s next",
  (first) =>
    Effect.gen(function* () {
      const { server } = yield* busyChat;
      yield* server.openGate("mid");
      yield* server.settle();
      server.world.taking = "never";
      yield* server.send(userMessage(chat, ask("two")));
      yield* server.settle(2);
      yield* server.send(userMessage(chat, ask("three"), "steer"));
      yield* server.settle(2);
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      yield* server.send({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId: chat,
        runId: runs.at(-1)!.id,
        holdQueue: true,
      });
      yield* server.settle();
      server.world.taking = "at once";
      for (const text of [first, "Thanks", "Bye"]) {
        yield* server.send(userMessage(chat, text));
        yield* server.settle();
      }
      const told = server.world.state.prompts.slice(1).map((prompt) => prompt.text);
      // A command works only at the start of a prompt, so it goes as it is.
      if (first.startsWith("/")) assert.equal(told.shift(), first);
      const next = told.shift()!;
      assert.lengthOf(next.split(ask("two")), 2);
      assert.lengthOf(next.split(ask("three")), 2);
      assert.deepEqual(told, first.startsWith("/") ? ["Bye"] : ["Thanks", "Bye"]);
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("a message the agent refused after its turn began reaches it with the next one", () =>
  Effect.gen(function* () {
    const { server } = yield* busyChat;
    yield* server.openGate("mid");
    yield* server.settle();
    server.world.taking = "refused";
    yield* server.send(userMessage(chat, ask("two")));
    yield* server.settle();
    const { runs, providerTurns } = yield* server.projections.getThreadRecords(chat, [
      "runs",
      "providerTurns",
    ]);
    assert.equal(runs.at(-1)!.status, "failed");
    assert.deepEqual(
      providerTurns.map((turn) => turn.status),
      ["completed", "failed"],
    );
    server.world.taking = "at once";
    for (const text of ["Go on", "Thanks"]) {
      yield* server.send(userMessage(chat, text));
      yield* server.settle();
    }
    const [, next, last] = server.world.state.prompts;
    assert.include(next!.text, ask("two"));
    assert.equal(last!.text, "Thanks");
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "later",
  "at once",
  "another edit",
  "unlinked",
  "restart",
  "cut before read",
  "cut after read",
] as const)(
  "what a linked chat did goes along once more if its steer was missed (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const reading = scenario === "at once" || scenario === "cut after read" ? "at once" : "later";
      const { server, run, folder } = yield* busyChat;
      const peer = ThreadId.make("thread:peer");
      const sink = Context.get(server.context, EventSink.EventSinkV2);
      yield* server.send(createThread(peer));
      yield* sink.commandThreadLink({
        action: "link",
        commandId: CommandId.make("link"),
        threadId: chat,
        peerThreadId: peer,
        workspaceThreadId: chat,
      });
      const edit = (editId: string, file: string) =>
        sink.changeRemoteLink({
          key: editId,
          threadId: chat,
          change: (thread) =>
            Effect.succeed({
              thread: {
                ...thread,
                linkedEditNote: { editId, peer: "Peer", paths: [file] },
              },
            }),
        });
      yield* edit("edit", "notes.txt");
      server.world.reading = reading;
      yield* server.send({
        type: "message.dispatch",
        commandId: CommandId.make("peer-says"),
        messageId: MessageId.make("peer-says"),
        threadId: chat,
        senderThreadId: peer,
        text: "The checks passed.",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      yield* server.settle(2);
      assert.isUndefined((yield* server.projections.getThread(chat))?.linkedEditNote);
      if (scenario === "cut before read" || scenario === "cut after read") {
        const next = yield* bootServer({
          folder,
          jobs: { one: [{ say: "Done." }] },
          from: yield* server.kill,
        });
        yield* next.settle();
        yield* next.send(userMessage(chat, "Thanks"));
        yield* next.settle();
        const prompts = next.world.state.prompts.map((prompt) => prompt.text);
        const delivery = prompts.find((text) => text.includes("The checks passed."));
        assert.isDefined(delivery, JSON.stringify(prompts));
        for (const note of ["notes.txt", "t3_thread_send this id"]) {
          assert.include(delivery, note);
          assert.lengthOf(
            prompts.filter((text) => text.includes(note)),
            1,
          );
        }
        assert.isUndefined((yield* next.projections.getThread(chat)).linkedSteerNotes);
        return;
      }
      if (scenario === "another edit") yield* edit("next-edit", "changes.txt");
      if (scenario === "unlinked")
        yield* sink.commandThreadLink({
          action: "unlink",
          commandId: CommandId.make("unlink"),
          linkId: (yield* server.projections.getThread(chat)).threadLinks![0]!.id,
          threadId: chat,
        });
      yield* server.send({
        type: "run.interrupt",
        commandId: CommandId.make("stop"),
        threadId: chat,
        runId: run.id,
        holdQueue: true,
      });
      yield* server.settle();
      if (scenario === "restart") {
        assert.equal(
          (yield* server.projections.getThread(chat)).linkedSteerNotes?.[0]?.steerId,
          "peer-says",
        );
      }
      const next =
        scenario === "restart"
          ? yield* bootServer({ folder, jobs: {}, from: yield* server.kill })
          : server;
      next.world.reading = "at once";
      for (const text of ["Go on", "Thanks"]) {
        yield* next.send(userMessage(chat, text));
        yield* next.settle();
        assert.isUndefined((yield* next.projections.getThread(chat)).linkedSteerNotes);
      }
      const later = next.world.state.prompts.slice(-2).map((prompt) => prompt.text);
      for (const [text, expected] of [
        ["notes.txt", reading === "later"],
        ["changes.txt", scenario === "another edit"],
        ["t3_thread_send this id", reading === "later" && scenario !== "unlinked"],
      ] as const)
        assert.deepEqual(
          later.map((prompt) => prompt.includes(text)),
          [expected, false],
          JSON.stringify(next.world.state.prompts, null, 1),
        );
      assert.deepEqual(yield* findStuckWork(next, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("what goes along once waits for the next prompt when the agent drops this one", () =>
  Effect.gen(function* () {
    const { server, run } = yield* busyChat;
    server.world.reading = "later";
    yield* server.send(userMessage(chat, ask("two"), "steer"));
    yield* server.settle(2);
    const stop = (runId: RunId) =>
      server.send({
        type: "run.interrupt",
        commandId: CommandId.make(`stop:${runId}`),
        threadId: chat,
        runId,
        holdQueue: true,
      });
    yield* stop(run.id);
    yield* server.settle();
    // Stopped again before the program recorded the prompt.
    server.world.taking = "never";
    yield* server.send(userMessage(chat, ask("three")));
    yield* server.settle(2);
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    yield* stop(runs.at(-1)!.id);
    yield* server.settle();
    server.world.taking = "at once";
    for (const text of ["Go on", "Thanks"]) {
      yield* server.send(userMessage(chat, text));
      yield* server.settle();
    }
    const [, next, last] = server.world.state.prompts;
    assert.include(next!.text, `possibly unread:\n${ask("two")}`);
    assert.include(next!.text, ask("three"));
    assert.equal(last!.text, "Thanks");
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect("a subagent's result that a turn refuses as it fails is told once its chat goes on", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        lead: [{ delegate: "child" }, { say: "started" }],
        child: [{ gate: "child" }, { say: resultOf("child") }],
        busy: [{ gate: "busy" }, { fail: "error" }],
        next: [{ say: "next" }],
      },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("lead")));
    yield* server.settle(5);
    yield* server.send(userMessage(chat, ask("busy")));
    yield* server.settle(5);
    server.world.reading = "refuses at the end";
    yield* server.openGate("child");
    yield* server.settle(5);
    yield* server.openGate("busy");
    yield* server.settle(60);
    server.world.reading = "at once";
    yield* server.send(userMessage(chat, ask("next")));
    yield* server.settle(60);
    assert.lengthOf(promptsWith(server.world.state, resultOf("child")), 1);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect.each(["Stop", "archiving the chat"] as const)(
  "a subagent's result %s cut before the agent read it goes along with the next message, once",
  (cutBy) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          lead: [{ delegate: "child" }, { gate: "lead" }, { say: "done" }],
          child: [{ gate: "child" }, { say: resultOf("child") }],
          next: [{ say: "next" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("lead")));
      yield* server.settle(5);
      server.world.reading = "later";
      yield* server.openGate("child");
      yield* server.settle(20);
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      yield* server.send(
        cutBy === "Stop"
          ? {
              type: "run.interrupt",
              commandId: CommandId.make("cut"),
              threadId: chat,
              runId: runs[0]!.id,
              holdQueue: true,
            }
          : { type: "thread.archive", commandId: CommandId.make("cut"), threadId: chat },
      );
      yield* server.settle();
      const told = () => promptsWith(server.world.state, resultOf("child")).map(({ text }) => text);
      assert.deepEqual(told(), [], "nothing starts by itself");
      for (const text of [ask("next"), "Thanks"]) {
        yield* server.send(userMessage(chat, text));
        yield* server.settle();
      }
      assert.lengthOf(told(), 1);
      assert.isTrue(told()[0]?.endsWith(ask("next")));
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect.each(["Send now", "a Stop that keeps the subagents"] as const)(
  "a subagent's result refused by a turn that %s ended is told once, and so is the next one's",
  (cutBy) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          lead: [{ delegate: "first" }, { delegate: "second" }, { gate: "lead" }, { say: "done" }],
          first: [{ gate: "first" }, { say: resultOf("first") }],
          second: [{ gate: "second" }, { say: resultOf("second") }],
          next: [{ say: "next" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("lead")));
      yield* server.settle(5);
      server.world.reading = "refuses at the end";
      yield* server.openGate("first");
      yield* server.settle(20);
      yield* server.send(userMessage(chat, ask("next"), "queue"));
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      yield* server.send({
        type: "run.interrupt",
        commandId: CommandId.make("cut"),
        threadId: chat,
        runId: runs[0]!.id,
        keepHelpers: true,
        ...(cutBy === "Send now" ? { sendQueuedRunId: runs[1]!.id } : { holdQueue: true }),
      });
      yield* server.settle(5);
      server.world.reading = "at once";
      yield* server.settle(60);
      const told = (child: string) => promptsWith(server.world.state, resultOf(child)).length;
      assert.equal(told("first"), 1);
      yield* server.openGate("second");
      yield* server.settle(60);
      assert.deepEqual([told("first"), told("second")], [1, 1]);
      assert.lengthOf(jobPrompts(server.world.state, "next"), 1);
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("an approval's answer reaches an agent that still holds a message unanswered", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { one: [{ approval: "rm" }, { say: "done" }], two: [{ say: "two" }] },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(2);
    server.world.reading = "refuses at the end";
    yield* server.send(userMessage(chat, ask("two"), "steer"));
    yield* server.settle(2);
    assert.equal(yield* answerRequests(server), 1);
    yield* server.settle(5);
    assert.deepEqual(
      server.world.state.prompts.map((prompt) => prompt.text),
      [ask("one"), ask("two")],
    );
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect.each(["thread.delete", "thread.archive"] as const)(
  "%s ends an agent that still holds a message unanswered",
  (type) =>
    Effect.gen(function* () {
      const { server, run } = yield* busyChat;
      server.world.reading = "refuses at the end";
      yield* server.send(userMessage(chat, ask("two"), "steer"));
      yield* server.settle(2);
      assert.isTrue(server.world.working.has(run.id));
      yield* server.send({ type, commandId: CommandId.make("end"), threadId: chat });
      yield* server.settle(60);
      assert.isFalse(server.world.working.has(run.id));
      assert.lengthOf(server.world.state.prompts, 1);
    }).pipe(Effect.scoped),
);

it.effect("a message to a chat that was deleted elsewhere is refused and starts nothing", () =>
  Effect.gen(function* () {
    const { server } = yield* busyChat;
    yield* server.send({
      type: "thread.delete",
      commandId: CommandId.make("delete"),
      threadId: chat,
    });
    yield* server.settle(5);
    for (const mode of ["auto", "queue"] as const)
      assert.include(
        refusal(
          yield* server.send(userMessage(chat, ask(mode === "auto" ? "two" : "three"), mode)),
        ),
        "is deleted.",
      );
    yield* server.settle(60);
    assert.lengthOf(server.world.state.prompts, 1);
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

it.effect("a subagent's result cut by Stop does not come back once its message is taken back", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        lead: [{ delegate: "child" }, { gate: "lead" }, { say: "done" }],
        child: [{ gate: "child" }, { say: resultOf("child") }],
        next: [{ say: "next" }],
      },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("lead")));
    yield* server.settle(5);
    server.world.reading = "later";
    yield* server.openGate("child");
    yield* server.settle(20);
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("cut"),
      threadId: chat,
      runId: runs[0]!.id,
      holdQueue: true,
    });
    yield* server.settle();
    const { checkpoints } = yield* server.projections.getThreadRecords(chat, ["checkpoints"]);
    const start = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0)!;
    yield* server.send({
      type: "checkpoint.rollback",
      commandId: CommandId.make("take-back"),
      threadId: chat,
      scopeId: start.scopeId,
      checkpointId: start.id,
      restoreFiles: false,
    });
    yield* server.settle();
    const after = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      after.runs.map((run) => run.status),
      ["rolled_back"],
    );
    yield* server.send(userMessage(chat, ask("next")));
    yield* server.settle();
    assert.deepEqual(promptsWith(server.world.state, resultOf("child")), []);
  }).pipe(Effect.scoped),
);

/** Takes back every message sent after the given number of turns. */
const takeBackTo = Effect.fnUntraced(function* (server: FaultServer, turns: number, seconds = 20) {
  const { checkpoints } = yield* server.projections.getThreadRecords(chat, ["checkpoints"]);
  const target = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === turns)!;
  yield* server.send({
    type: "checkpoint.rollback",
    commandId: CommandId.make("take-back"),
    threadId: chat,
    scopeId: target.scopeId,
    checkpointId: target.id,
    restoreFiles: false,
  });
  if (seconds > 0) yield* server.settle(seconds);
});

it.effect.each(["monitor:1", "monitor:recovered"])(
  "undo cannot erase the turn that owns a live shell kept across a restart (%s)",
  (monitorId) =>
    Effect.gen(function* () {
      let running = true;
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: { one: [{ say: "one" }], two: [{ say: "two" }] },
      }).pipe(
        Effect.provide(
          Layer.mock(MonitorService)({
            hasOpenWork: () => running,
            ownsCwd: () => false,
            canDeliver: () => true,
            list: (threadId) =>
              Effect.sync(() =>
                running
                  ? [
                      {
                        monitorId,
                        threadId,
                        description: "Training",
                        startedAt: 0,
                        timeoutMs: null,
                        persistent: true,
                        durable: true,
                        adoptedFrom: ["item:kept"],
                      },
                    ]
                  : [],
              ),
          }),
        ),
      );
      yield* createProject(server);
      yield* server.send(createThread(chat));
      for (const job of ["one", "two"]) {
        yield* server.send(userMessage(chat, ask(job)));
        yield* server.settle();
      }
      const note = JSON.stringify([
        { kind: "shell", label: "Training", id: "item:kept", monitorId: "monitor:1" },
      ]);
      // Recovery from the scope alone can assign a new monitor id after a failed journal write.
      yield* server.sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.restartCancelledBackgroundWork', json(${note}))
        WHERE thread_id = ${chat} AND ordinal = 1
      `;
      const { checkpoints } = yield* server.projections.getThreadRecords(chat, ["checkpoints"]);
      const undo = (ordinal: number, name: string) => {
        const target = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === ordinal)!;
        return server.send({
          type: "checkpoint.rollback",
          commandId: CommandId.make(name),
          threadId: chat,
          scopeId: target.scopeId,
          checkpointId: target.id,
          restoreFiles: false,
        });
      };
      assert.equal(
        refusal(yield* undo(0, "erase")),
        "Wait for the background job or stop it before undoing this turn.",
      );
      assert.equal(refusal(yield* undo(1, "keep")), undefined);
      yield* server.settle();
      running = false;
      assert.equal(refusal(yield* undo(0, "after")), undefined);
      yield* server.settle();
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      assert.deepEqual(
        runs.map((run) => run.status),
        ["rolled_back", "rolled_back"],
      );
    }).pipe(Effect.scoped),
);

it.effect("an undo never takes a later message with it that the person did not see", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        one: [{ say: "one" }],
        two: [{ say: "two" }],
        three: [{ gate: "mid" }, { say: "three" }],
        four: [{ say: "four" }],
      },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle();
    // Sent from another device just before the undo; the window that undoes shows one message.
    yield* server.send(userMessage(chat, ask("two")));
    yield* server.settle();
    const { checkpoints } = yield* server.projections.getThreadRecords(chat, ["checkpoints"]);
    const start = checkpoints.find((checkpoint) => checkpoint.ordinalWithinScope === 0)!;
    const undo = (name: string, throughRunOrdinal: number) =>
      server.send({
        type: "checkpoint.rollback",
        commandId: CommandId.make(name),
        threadId: chat,
        scopeId: start.scopeId,
        checkpointId: start.id,
        restoreFiles: false,
        throughRunOrdinal,
      });
    const read = server.projections
      .getThreadRecords(chat, ["runs"])
      .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));

    assert.equal(refusal(yield* undo("stale", 1)), "A later turn came in before the rollback.");
    yield* server.settle();
    assert.deepEqual(yield* read, ["completed", "completed"]);

    // Also while it still runs.
    yield* server.send(userMessage(chat, ask("three")));
    yield* server.settle(2);
    assert.equal(refusal(yield* undo("running", 2)), "A later turn came in before the rollback.");
    yield* server.openGate("mid");
    yield* server.settle();
    assert.deepEqual(yield* read, ["completed", "completed", "completed"]);

    yield* undo("seen", 3);
    yield* server.settle();
    assert.deepEqual(yield* read, ["rolled_back", "rolled_back", "rolled_back"]);
  }).pipe(Effect.scoped),
);

it.effect.each(["Resume", "the next message"] as const)(
  "a message behind a usage limit waits for %s once the limited turn is taken back",
  (release) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          one: [{ say: "one" }],
          two: [{ gate: "mid" }, { limit: 25 }],
          three: [{ say: "three" }],
          four: [{ say: "four" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle();
      yield* server.send(userMessage(chat, ask("two")));
      yield* server.settle(2);
      yield* server.send(userMessage(chat, ask("three"), "queue"));
      yield* server.openGate("mid");
      yield* server.settle(10);
      const read = server.projections
        .getThreadRecords(chat, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));
      assert.deepEqual(yield* read, ["completed", "failed", "queued"]);
      yield* takeBackTo(server, 1, 1_800);
      assert.deepEqual(yield* read, ["completed", "rolled_back", "queued"]);
      if (release === "Resume")
        yield* server.send({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId: chat,
        });
      else yield* server.send(userMessage(chat, ask("four")));
      yield* server.settle(60);
      assert.isTrue((yield* read).slice(2).every((status) => status === "completed"));
      assert.lengthOf(promptsWith(server.world.state, ask("three")), 1);
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("a message no answer comes for goes out as the next one once its turn is over", () =>
  Effect.gen(function* () {
    const { server } = yield* busyChat;
    server.world.reading = "never answers";
    yield* server.send(userMessage(chat, ask("two"), "steer"));
    yield* server.settle(2);
    yield* server.openGate("mid");
    yield* server.settle(120);
    yield* server.send(userMessage(chat, ask("three")));
    yield* server.settle();
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["completed", "completed", "completed"],
    );
    for (const job of ["two", "three"])
      assert.lengthOf(promptsWith(server.world.state, ask(job)), 1, job);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect.each(["with an undo on its way", "alone"] as const)(
  "a Stop before the agent answers for a message frees the chat (%s)",
  (undo) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          zero: [{ say: "zero" }],
          one: [{ say: "hello" }, { gate: "mid" }, { say: "bye" }],
          two: [{ say: "two" }],
          three: [{ say: "three" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("zero")));
      yield* server.settle();
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(2);
      server.world.reading = "never answers";
      yield* server.send(userMessage(chat, ask("two"), "steer"));
      yield* server.settle(2);
      if (undo !== "alone") yield* takeBackTo(server, 1, 1);
      yield* server.send({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId: chat,
      });
      yield* server.settle(60);
      const runs = server.projections
        .getThreadRecords(chat, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));
      assert.deepEqual(yield* runs, [
        "completed",
        undo === "alone" ? "interrupted" : "rolled_back",
      ]);
      assert.lengthOf(server.world.state.prompts, 2, "nothing starts by itself");
      yield* server.send(userMessage(chat, ask("three")));
      yield* server.settle();
      assert.equal((yield* runs).at(-1), "completed");
      const last = server.world.state.prompts.at(-1)!.text;
      assert.include(last, ask("three"));
      // Words nobody read come along, unless they were taken back.
      assert.equal(last.includes(ask("two")), undo === "alone");
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect(
  "a message told again after a restart is not told a third time once it was worked on",
  () =>
    Effect.gen(function* () {
      const folder = yield* makeFaultFolder;
      const jobs = {
        one: [{ gate: "mid" }],
        two: [{ tool: "ls" }, { fail: "busy" as const }, { say: "two" }],
      };
      const before = yield* bootServer({ folder, jobs });
      yield* createProject(before);
      yield* before.send(createThread(chat));
      yield* before.send(userMessage(chat, ask("one")));
      yield* before.settle(2);
      before.world.reading = "later";
      yield* before.send(userMessage(chat, ask("two"), "steer"));
      yield* before.settle(2);
      const server = yield* bootServer({ folder, jobs, from: yield* before.kill });
      yield* server.openGate("mid");
      yield* server.settle(120);
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      // Cut by the restart, then too busy after the tool call, then done.
      assert.deepEqual(
        runs.map((run) => run.status),
        ["cancelled", "failed", "completed"],
      );
      assert.lengthOf(jobPrompts(server.world.state, "two"), 1);
      assert.lengthOf(
        server.world.state.finished.filter(({ job }) => job === "two"),
        1,
      );
    }).pipe(Effect.scoped),
);

it.effect("a message sent while an undo is still on its way is not taken back with it", () =>
  Effect.gen(function* () {
    const folder = yield* makeFaultFolder;
    const jobs = {
      one: [{ say: "one" }],
      two: [{ say: "two" }],
      three: [{ say: "three" }],
      four: [{ say: "four" }],
    };
    let server = yield* bootServer({ folder, jobs });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    for (const job of ["one", "two"]) {
      yield* server.send(userMessage(chat, ask(job)));
      yield* server.settle();
    }
    server = yield* bootServer({ folder, jobs, from: yield* server.stop });
    // The undo waits for the agent program, and starts over after the restart.
    server.world.opening = "waits";
    yield* takeBackTo(server, 1, 2);
    yield* server.send(userMessage(chat, ask("three")));
    yield* server.settle(1);
    const sent = yield* server.projections.getThreadRecords(chat, ["runs"]);
    const stop = yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: sent.runs.at(-1)!.id,
      holdQueue: false,
    });
    assert.isUndefined(refusal(stop));
    server = yield* bootServer({ folder, jobs, from: yield* server.stop });
    yield* server.settle();
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["completed", "rolled_back", "interrupted"],
    );
    yield* server.send(userMessage(chat, ask("four")));
    yield* server.settle();
    assert.include(server.world.state.prompts.at(-1)!.text, ask("three"));
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect("what linked chats say goes along again when a Stop came before the agent read it", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: { one: [{ say: "one" }], two: [{ say: "two" }], three: [{ say: "three" }] },
    });
    const peer = ThreadId.make("thread:peer");
    const sink = Context.get(server.context, EventSink.EventSinkV2);
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(createThread(peer));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle();
    yield* sink.commandThreadLink({
      action: "link",
      commandId: CommandId.make("link"),
      threadId: chat,
      peerThreadId: peer,
      workspaceThreadId: chat,
    });
    // It waits for the next message while the chat is settled.
    yield* server.send({
      type: "thread.settle",
      commandId: CommandId.make("settle"),
      threadId: chat,
    });
    yield* server.send({
      type: "message.dispatch",
      commandId: CommandId.make("peer-says"),
      messageId: MessageId.make("peer-says"),
      threadId: chat,
      senderThreadId: peer,
      text: "The checks passed.",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "auto",
    });
    const held = Effect.gen(function* () {
      const found = yield* server.projections.getThreadRecords(chat, ["runs", "turnItems"]);
      const { queuePosition, ...run } = found.runs.find((candidate) => candidate.ordinal === 2)!;
      const { updatedAt: _, ...item } = found.turnItems.find((row) => row.runId === run.id)!;
      return { run, item, waits: queuePosition !== null };
    });
    const before = yield* held;
    assert.equal(before.run.status, "queued");
    server.world.taking = "never";
    yield* server.send(userMessage(chat, ask("two")));
    yield* server.settle(2);
    assert.equal((yield* held).run.status, "cancelled");
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("stop"),
      threadId: chat,
      runId: runs.at(-1)!.id,
      holdQueue: true,
    });
    yield* server.settle();
    assert.deepEqual(yield* held, before);
    server.world.taking = "at once";
    yield* server.send(userMessage(chat, ask("three")));
    yield* server.settle();
    yield* server.send(userMessage(chat, "Thanks"));
    yield* server.settle();
    const told = server.world.state.prompts.map((prompt) => prompt.text);
    for (const text of ["> The checks passed.", "t3_thread_send this id"])
      assert.deepEqual(
        told.map((prompt) => prompt.includes(text)),
        [false, true, false],
        JSON.stringify(told, null, 1),
      );
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

/** A chat whose agent did not read "two" before a Stop, on a server that then ends at `moment`. */
const cutAndRestarted = Effect.fnUntraced(function* (
  moment: "with the Stop still on its way" | "before the next message reached the agent",
) {
  const folder = yield* makeFaultFolder;
  const jobs = {
    one: [{ gate: "mid" }],
    two: [{ say: "two" }],
    three: [{ say: "three" }],
  };
  const server = yield* bootServer({ folder, jobs });
  yield* createProject(server);
  yield* server.send(createThread(chat));
  yield* server.send(userMessage(chat, ask("one")));
  yield* server.settle(2);
  server.world.reading = "refuses at the end";
  yield* server.send(userMessage(chat, ask("two"), "steer"));
  yield* server.settle(2);
  const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
  yield* server.send({
    type: "run.interrupt",
    commandId: CommandId.make("cut"),
    threadId: chat,
    runId: runs[0]!.id,
    holdQueue: true,
  });
  if (moment === "before the next message reached the agent") {
    yield* server.settle();
    server.world.opening = "waits";
    yield* server.send(userMessage(chat, ask("three")));
  }
  return yield* bootServer({ folder, jobs, from: yield* server.kill });
});

it.effect.each([
  "with the Stop still on its way",
  "before the next message reached the agent",
] as const)("a message Stop cut goes along once also after a restart %s", (moment) =>
  Effect.gen(function* () {
    const server = yield* cutAndRestarted(moment);
    yield* server.settle();
    for (const text of ["Go on", "Thanks"]) {
      yield* server.send(userMessage(chat, text));
      yield* server.settle();
    }
    const told = server.world.state.prompts.map((prompt) => prompt.text);
    assert.lengthOf(
      told.filter((text) => text.includes(ask("two"))),
      1,
      JSON.stringify(told, null, 1),
    );
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect("a message a restart was to repeat is told later when the agent could not start", () =>
  Effect.gen(function* () {
    const folder = yield* makeFaultFolder;
    const jobs = { one: [{ gate: "mid" }], two: [{ say: "two" }] };
    let server = yield* bootServer({ folder, jobs });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("one")));
    yield* server.settle(2);
    server.world.reading = "refuses at the end";
    yield* server.send(userMessage(chat, ask("two"), "steer"));
    server = yield* bootServer({ folder, jobs, from: yield* server.kill });
    server.world.taking = "refused";
    yield* server.settle();
    server.world.taking = "at once";
    for (const text of ["Go on", "Thanks"]) {
      yield* server.send(userMessage(chat, text));
      yield* server.settle();
    }
    const told = server.world.state.prompts.map((prompt) => prompt.text);
    assert.lengthOf(
      told.filter((text) => text.includes(ask("two"))),
      1,
      JSON.stringify(told, null, 1),
    );
  }).pipe(Effect.scoped),
);

it.effect("a message Stop cut is told again when the message that carried it is taken back", () =>
  Effect.gen(function* () {
    const { server, run } = yield* busyChat;
    server.world.reading = "later";
    yield* server.send(userMessage(chat, ask("two"), "steer"));
    yield* server.settle(2);
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make("cut"),
      threadId: chat,
      runId: run.id,
      holdQueue: true,
    });
    yield* server.settle();
    const told = `Sent while you were working, possibly unread:\n${ask("two")}\n\n`;
    yield* server.send(userMessage(chat, ask("three")));
    yield* server.settle();
    yield* takeBackTo(server, 1);
    yield* server.send(userMessage(chat, "Something else"));
    yield* server.settle();
    assert.deepEqual(
      server.world.state.prompts.map((prompt) => prompt.text),
      [ask("one"), `${told}${ask("three")}`, `${told}Something else`],
    );
  }).pipe(Effect.scoped),
);

it.effect.each(["after the agent began it", "before the agent had it"] as const)(
  "a turn a restart cut %s goes on with its task when the agent lost the conversation",
  (moment) =>
    Effect.gen(function* () {
      const folder = yield* makeFaultFolder;
      const jobs = { one: [{ say: "half done" }, { gate: "mid" }], two: [{ say: "two" }] };
      let server = yield* bootServer({ folder, jobs });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      if (moment === "before the agent had it") server.world.opening = "waits";
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(5);
      if (moment === "after the agent began it") {
        server.world.reading = "refuses at the end";
        yield* server.send(userMessage(chat, ask("two"), "steer"));
      }
      server = yield* bootServer({ folder, jobs, from: yield* server.kill });
      server.world.resuming = "refused";
      yield* server.settle(20);
      const told = server.world.state.prompts.at(-1)!;
      assert.equal(told.boot, server.world.boot);
      assert.lengthOf(told.text.split(ask("one")), 2, told.text);
      if (moment === "before the agent had it") return;
      assert.include(told.text, "half done");
      assert.lengthOf(told.text.split(ask("two")), 2, told.text);
    }).pipe(Effect.scoped),
);

it.effect.each(["after the agent began it", "before the agent had it"] as const)(
  "another agent is told of a turn that a restart cut %s",
  (moment) =>
    Effect.gen(function* () {
      const folder = yield* makeFaultFolder;
      const jobs = { one: [{ say: "half done" }, { gate: "mid" }, { say: "all done" }] };
      const boot = { folder, jobs, separateChats: true };
      let server = yield* bootServer(boot);
      yield* createProject(server);
      yield* server.send(createThread(chat));
      if (moment === "before the agent had it") server.world.opening = "waits";
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle(5);
      server = yield* bootServer({ ...boot, from: yield* server.kill });
      yield* server.openGate("mid");
      yield* server.settle(20);
      yield* server.send({
        type: "provider.switch",
        commandId: CommandId.make("switch"),
        threadId: chat,
        modelSelection: accountB,
      });
      yield* server.send(userMessage(chat, "Check it"));
      yield* server.settle();
      const told = server.world.state.prompts.at(-1)!.text;
      for (const text of [ask("one"), "half done", "all done", "Check it"])
        assert.lengthOf(told.split(text), 2, `${text} in ${told}`);
    }).pipe(Effect.scoped),
);

it.effect(
  "another agent still gets the chat when a restart cut its first turn before it began",
  () =>
    Effect.gen(function* () {
      const folder = yield* makeFaultFolder;
      const jobs = { one: [{ say: "all done" }], two: [{ say: "two" }] };
      const boot = { folder, jobs, separateChats: true };
      let server = yield* bootServer(boot);
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("one")));
      yield* server.settle();
      yield* server.send({
        type: "provider.switch",
        commandId: CommandId.make("switch"),
        threadId: chat,
        modelSelection: accountB,
      });
      server.world.opening = "waits";
      yield* server.send(userMessage(chat, ask("two")));
      yield* server.settle(5);
      server = yield* bootServer({ ...boot, from: yield* server.kill });
      yield* server.settle(20);
      const told = server.world.state.prompts.at(-1)!.text;
      for (const text of [ask("one"), "all done", ask("two")])
        assert.lengthOf(told.split(text), 2, `${text} in ${told}`);
    }).pipe(Effect.scoped),
);

it.effect("a message a restart sent again is told anew when that second turn is taken back", () =>
  Effect.gen(function* () {
    const folder = yield* makeFaultFolder;
    const jobs = { one: [{ say: "one" }] };
    let server = yield* bootServer({ folder, jobs });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    server.world.opening = "waits";
    yield* server.send(userMessage(chat, ask("one")));
    server = yield* bootServer({ folder, jobs, from: yield* server.kill });
    yield* server.settle();
    yield* takeBackTo(server, 1);
    yield* server.send(userMessage(chat, "Something else"));
    yield* server.settle();
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["cancelled", "rolled_back", "completed"],
    );
    const told = server.world.state.prompts.map((prompt) => prompt.text);
    assert.lengthOf(told, 2);
    assert.include(told[1], ask("one"));
  }).pipe(Effect.scoped),
);

it.effect("a subagent still at work when its message is taken back stops and wakes nobody", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        lead: [{ delegate: "child" }, { say: "done" }],
        child: [{ gate: "child" }, { say: resultOf("child") }],
      },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("lead")));
    yield* server.settle(20);
    yield* takeBackTo(server, 0);
    const { subagents } = yield* server.projections.getThreadRecords(chat, ["subagents"]);
    const child = yield* server.projections.getThreadRecords(subagents[0]!.childThreadId!, [
      "runs",
    ]);
    assert.deepEqual(
      child.runs.map((run) => run.status),
      ["interrupted"],
    );
    yield* server.openGate("child");
    yield* server.settle(40);
    const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["rolled_back"],
    );
    assert.deepEqual(promptsWith(server.world.state, resultOf("child")), []);
  }).pipe(Effect.scoped),
);

it.effect("a subagent of a message the agent program itself took back stops and wakes nobody", () =>
  Effect.gen(function* () {
    const server = yield* bootServer({
      folder: yield* makeFaultFolder,
      jobs: {
        lead: [{ delegate: "old" }, { say: "done" }],
        next: [{ delegate: "new" }, { forget: "everything before" }, { gate: "next" }],
        old: [{ gate: "old" }, { say: resultOf("old") }],
        new: [{ gate: "new" }, { say: resultOf("new") }],
      },
    });
    yield* createProject(server);
    yield* server.send(createThread(chat));
    for (const job of ["lead", "next"]) {
      yield* server.send(userMessage(chat, ask(job)));
      yield* server.settle(20);
    }
    const statuses = (threadId: ThreadId) =>
      server.projections
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));
    const { subagents } = yield* server.projections.getThreadRecords(chat, ["subagents"]);
    assert.deepEqual(yield* statuses(chat), ["rolled_back", "running"]);
    assert.deepEqual(yield* Effect.forEach(subagents, (task) => statuses(task.childThreadId!)), [
      ["interrupted"],
      ["running"],
    ]);
    for (const gate of ["old", "new", "next"]) yield* server.openGate(gate);
    yield* server.settle(60);
    assert.lengthOf(promptsWith(server.world.state, resultOf("new")), 1);
    assert.deepEqual(promptsWith(server.world.state, resultOf("old")), []);
    assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
  }).pipe(Effect.scoped),
);

it.effect(
  "a subagent's result read only in a message taken back goes along with the next one",
  () =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          lead: [{ delegate: "child" }, { say: "done" }],
          child: [{ gate: "child" }, { say: resultOf("child") }],
          meanwhile: [{ gate: "meanwhile" }, { say: "meanwhile" }],
          next: [{ say: "next" }],
          last: [{ say: "last" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("lead")));
      yield* server.settle(20);
      yield* server.send(userMessage(chat, ask("meanwhile")));
      yield* server.settle(10);
      yield* server.openGate("child");
      yield* server.settle(20);
      yield* server.openGate("meanwhile");
      yield* server.settle(20);
      assert.lengthOf(promptsWith(server.world.state, resultOf("child")), 1);
      yield* takeBackTo(server, 1);
      yield* server.send(userMessage(chat, ask("next")));
      yield* server.settle(20);
      yield* server.send(userMessage(chat, ask("last")));
      yield* server.settle(20);
      assert.deepEqual(
        promptsWith(server.world.state, resultOf("child")).map((prompt) =>
          prompt.text.includes(ask("next")),
        ),
        [false, true],
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["the agent never took it", "its next message was stopped and taken back"] as const)(
  "a finished subagent's result goes along with the next message after Stop: %s",
  (how) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          lead: [{ delegate: "child" }, { say: "done" }],
          child: [{ gate: "child" }, { say: resultOf("child") }],
          busy: [{ gate: "busy" }, { say: "busy" }],
          next: [{ say: "next" }],
          after: [{ say: "after" }],
        },
      });
      const stop = Effect.fnUntraced(function* (name: string) {
        const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
        yield* server.send({
          type: "run.interrupt",
          commandId: CommandId.make(name),
          threadId: chat,
          runId: runs.at(-1)!.id,
          holdQueue: true,
        });
        yield* server.settle();
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("lead")));
      yield* server.settle(20);
      yield* server.send(userMessage(chat, ask("busy")));
      yield* server.settle(5);
      const takenBack = how !== "the agent never took it";
      server.world.reading = takenBack ? "later" : "refuses at the end";
      yield* server.openGate("child");
      yield* server.settle(20);
      yield* stop("first");
      if (takenBack) {
        yield* server.send(userMessage(chat, ask("busy")));
        yield* server.settle(5);
        yield* stop("second");
        yield* takeBackTo(server, 2);
      }
      for (const job of ["next", "after"]) {
        yield* server.send(userMessage(chat, ask(job)));
        yield* server.settle(20);
      }
      const told = promptsWith(server.world.state, resultOf("child"));
      assert.lengthOf(
        told.filter((prompt) => prompt.text.includes(ask("next"))),
        1,
      );
      // Once read it is not told again.
      assert.isFalse(told.some((prompt) => prompt.text.includes(ask("after"))));
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["Stop", "finishes in the same moment"],
  ["Stop", "had finished"],
  ["archiving the chat", "had finished"],
] as const)(
  "%s: the result of an earlier turn's subagent that %s goes along with the next message, once",
  ([cutBy, when]) =>
    Effect.gen(function* () {
      const server = yield* bootServer({
        folder: yield* makeFaultFolder,
        jobs: {
          lead: [{ delegate: "child" }, { say: "done" }],
          child: [{ gate: "child" }, { say: resultOf("child") }],
          busy: [{ gate: "busy" }, { say: "busy" }],
          next: [{ say: "next" }],
          after: [{ say: "after" }],
        },
      });
      yield* createProject(server);
      yield* server.send(createThread(chat));
      yield* server.send(userMessage(chat, ask("lead")));
      yield* server.settle(20);
      yield* server.send(userMessage(chat, ask("busy")));
      yield* server.settle(5);
      if (when === "had finished") {
        server.world.reading = "refuses at the end";
        yield* server.openGate("child");
        yield* server.settle(20);
      }
      const { runs } = yield* server.projections.getThreadRecords(chat, ["runs"]);
      yield* server.send(
        cutBy === "Stop"
          ? {
              type: "run.interrupt",
              commandId: CommandId.make("cut"),
              threadId: chat,
              runId: runs.at(-1)!.id,
              holdQueue: true,
            }
          : { type: "thread.archive", commandId: CommandId.make("cut"), threadId: chat },
      );
      // Its own stop has not reached the subagent yet.
      if (when !== "had finished") yield* server.openGate("child");
      yield* server.settle(20);
      server.world.reading = "at once";
      const told = () => promptsWith(server.world.state, resultOf("child"));
      assert.lengthOf(told(), 0, "nothing starts by itself");
      for (const job of ["next", "after"]) {
        yield* server.send(userMessage(chat, ask(job)));
        yield* server.settle(20);
      }
      assert.lengthOf(told(), 1);
      assert.isTrue(told()[0]?.text.endsWith(ask("next")));
      assert.deepEqual(yield* findStuckWork(server, { restarted: false }), []);
    }).pipe(Effect.scoped),
);

it.effect("a lead's follow-up releases the subagent queue held by the restart limit", () =>
  Effect.gen(function* () {
    const boot = {
      folder: yield* makeFaultFolder,
      jobs: {
        lead: [{ delegate: "child" }, { say: "done" }],
        child: [{ gate: "child" }, { say: resultOf("child") }],
        queued: [{ say: "queued" }],
        follow: [{ say: "follow" }],
      },
    };
    let server = yield* bootServer(boot);
    yield* createProject(server);
    yield* server.send(createThread(chat));
    yield* server.send(userMessage(chat, ask("lead")));
    yield* server.settle(5);
    const { subagents } = yield* server.projections.getThreadRecords(chat, ["subagents"]);
    const child = subagents[0]!.childThreadId!;
    yield* server.send(userMessage(child, ask("queued"), "queue"));
    for (let cut = 0; cut < 4; cut++) {
      server = yield* bootServer({ ...boot, from: yield* server.kill });
      yield* server.settle(5);
    }
    const { runs } = yield* server.projections.getThreadRecords(child, ["runs"]);
    assert.equal(runs.filter((r) => r.status === "cancelled").length, 4);
    assert.isTrue(runs.find((r) => r.status === "queued")?.queueHeld);
    yield* server.openGate("child");
    const follow = yield* server.send({
      ...userMessage(child, ask("follow")),
      senderThreadId: chat,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.isUndefined(refusal(follow));
    yield* server.settle(20);
    assert.lengthOf(jobPrompts(server.world.state, "follow"), 1);
    assert.lengthOf(jobPrompts(server.world.state, "queued"), 1);
  }).pipe(Effect.scoped),
);
