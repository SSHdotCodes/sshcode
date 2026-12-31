/** User actions that `sweepRaces` lands at each step of a live turn. */
import { CommandId, type RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  accountB,
  ask,
  createThread,
  type FaultServer,
  jobPrompts,
  resultOf,
  timesFinished,
  userMessage,
} from "./FaultHarness.ts";
import type { FaultScenario } from "./FaultSweep.ts";

const chat = ThreadId.make("thread:chat");
const copy = ThreadId.make("thread:copy");

export interface RaceAction {
  readonly name: string;
  /** Sent while the scenario runs, at the moment under test. */
  readonly act: (server: FaultServer) => Effect.Effect<void>;
  readonly mayStop?: ReadonlyArray<string>;
  /** What the user does after everything came to rest, such as resuming a held queue. */
  readonly after?: (server: FaultServer) => Effect.Effect<void>;
  readonly check?: (server: FaultServer) => Effect.Effect<ReadonlyArray<string>>;
}

const send = (server: FaultServer, job: string, mode?: "auto" | "steer" | "queue") =>
  server.send(userMessage(chat, ask(job), mode));

const readRuns = (server: FaultServer) =>
  server.projections.getThreadRecords(chat, ["runs"]).pipe(
    Effect.map(({ runs }) => runs),
    Effect.orElseSucceed(() => []),
  );
const activeRun = (server: FaultServer) =>
  Effect.map(readRuns(server), (runs) =>
    runs.find((run) => ["preparing", "starting", "running", "waiting"].includes(run.status)),
  );
const queuedRun = (server: FaultServer) =>
  Effect.map(readRuns(server), (runs) => runs.find((run) => run.status === "queued"));

const stop = (
  server: FaultServer,
  client = "a",
  extra: { readonly sendQueuedRunId?: RunId } = {},
) =>
  Effect.gen(function* () {
    const run = yield* activeRun(server);
    if (run === undefined) return;
    yield* server.send({
      type: "run.interrupt",
      commandId: CommandId.make(`stop:${client}:${run.id}`),
      threadId: chat,
      runId: run.id,
      ...(extra.sendQueuedRunId === undefined
        ? { holdQueue: true }
        : { keepHelpers: true, ...extra }),
    });
  });

const resume = (server: FaultServer) =>
  server
    .send({ type: "queue.resume", commandId: CommandId.make("resume"), threadId: chat })
    .pipe(Effect.andThen(server.settle()), Effect.asVoid);

const move = (server: FaultServer, now: boolean) =>
  Effect.gen(function* () {
    yield* server.send({
      type: "provider.switch",
      commandId: CommandId.make("move"),
      threadId: chat,
      modelSelection: accountB,
    });
    if (!now) return;
    const { pendingAccountMove } = yield* server.projections.getThread(chat).pipe(Effect.orDie);
    if (pendingAccountMove == null) return;
    yield* server.send({
      type: "provider.switch",
      commandId: CommandId.make("move-now"),
      threadId: chat,
      modelSelection: accountB,
      switchNow: pendingAccountMove.requestId,
    });
  });

const crowd = ["c1", "c2", "c3", "c4"];
/** The scenarios' own work, which a Stop may leave undone. */
const stoppable = ["one", "child", "after", ...crowd];

export const raceActions: ReadonlyArray<RaceAction> = [
  { name: "steer", act: (server) => Effect.asVoid(send(server, "two", "steer")) },
  { name: "queue", act: (server) => Effect.asVoid(send(server, "two", "queue")) },
  {
    name: "double-send",
    act: (server) =>
      Effect.all([send(server, "two"), send(server, "two")], { concurrency: 2, discard: true }),
  },
  {
    name: "two-clients",
    act: (server) =>
      Effect.all([send(server, "two"), send(server, "three", "steer")], {
        concurrency: 2,
        discard: true,
      }),
  },
  ...(["slowly", "never", "hanging"] as const).map((stopping): RaceAction => ({
    // The model does not end its turn on a Stop, and the user sends the next message.
    name: `stop-${stopping}`,
    mayStop: stoppable,
    act: Effect.fnUntraced(function* (server) {
      server.world.stopping = stopping;
      yield* stop(server);
      yield* send(server, "two");
    }),
    after: resume,
  })),
  { name: "stop", mayStop: stoppable, act: (server) => stop(server) },
  {
    name: "stop-twice",
    mayStop: stoppable,
    act: (server) =>
      Effect.all([stop(server, "a"), stop(server, "b")], { concurrency: 2, discard: true }),
  },
  {
    name: "steer-and-stop",
    mayStop: [...stoppable, "two"],
    act: (server) =>
      Effect.all([send(server, "two", "steer"), stop(server)], { concurrency: 2, discard: true }),
    after: resume,
  },
  {
    // Stop can also catch the queued message, when nothing was running before it.
    name: "queue-and-stop",
    mayStop: [...stoppable, "two"],
    act: (server) =>
      send(server, "two", "queue").pipe(
        Effect.andThen(
          Effect.all([stop(server), send(server, "three", "queue")], { concurrency: 2 }),
        ),
        Effect.asVoid,
      ),
    after: resume,
  },
  {
    // "Send now" on a queued message: stops the reply and delivers it first.
    name: "send-queued-now",
    mayStop: stoppable,
    act: Effect.fnUntraced(function* (server) {
      yield* send(server, "two", "queue");
      const run = yield* queuedRun(server);
      if (run !== undefined) yield* stop(server, "a", { sendQueuedRunId: run.id });
    }),
    after: resume,
  },
  {
    name: "promote-queued",
    act: Effect.fnUntraced(function* (server) {
      yield* send(server, "two", "queue");
      const [target, run] = [yield* activeRun(server), yield* queuedRun(server)];
      if (target === undefined || run === undefined) return;
      const promote = (client: string) =>
        server.send({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote:${client}`),
          threadId: chat,
          queuedRunId: run.id,
          targetRunId: target.id,
        });
      yield* Effect.all([promote("a"), promote("b")], { concurrency: 2 });
    }),
  },
  {
    name: "edit-queued",
    mayStop: ["two", "three"],
    act: Effect.fnUntraced(function* (server) {
      yield* send(server, "two", "queue");
      const run = yield* queuedRun(server);
      if (run === undefined) return;
      yield* server.send({
        type: "queued-run.edit",
        commandId: CommandId.make("edit"),
        threadId: chat,
        runId: run.id,
        text: ask("three"),
      });
    }),
    check: (server) =>
      Effect.gen(function* () {
        const done =
          timesFinished(server.world.state, "two") + timesFinished(server.world.state, "three");
        const sent = server.world.state.sent.some(
          (command) => command.type === "message.dispatch" && command.text === ask("two"),
        );
        if (done !== (sent ? 1 : 0)) return [`the edited message was done ${done} times`];
        if (!sent) return [];
        const [edit] = yield* server.sql<{ readonly status: string }>`
          SELECT status FROM orchestration_command_receipts WHERE command_id = 'edit'
        `.pipe(Effect.orDie);
        const expected = edit?.status === "accepted" ? "three" : "two";
        return timesFinished(server.world.state, expected) === 1
          ? []
          : [`the agent missed ${expected} after an edit that was ${edit?.status ?? "never sent"}`];
      }),
  },
  {
    name: "cancel-queued",
    mayStop: ["two"],
    act: Effect.fnUntraced(function* (server) {
      yield* send(server, "two", "queue");
      const run = yield* queuedRun(server);
      if (run === undefined) return;
      const exit = yield* server.send({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId: chat,
        runId: run.id,
      });
      if (Exit.isSuccess(exit)) cancelled.add(server);
    }),
    check: (server) =>
      Effect.sync(() =>
        cancelled.has(server) && jobPrompts(server.world.state, "two").length > 0
          ? ["a cancelled message was sent"]
          : [],
      ),
  },
  {
    name: "fork",
    act: (server) =>
      server
        .send({
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("fork"),
          sourceThreadId: chat,
          targetThreadId: copy,
          sourcePoint: { type: "latest_stable" },
        })
        .pipe(
          Effect.flatMap((exit) =>
            Exit.isSuccess(exit) ? server.send(userMessage(copy, ask("two"))) : Effect.void,
          ),
          Effect.asVoid,
        ),
  },
  { name: "move", act: (server) => move(server, false) },
  { name: "move-now", act: (server) => move(server, true) },
  {
    name: "move-and-steer",
    act: (server) =>
      Effect.all([move(server, true), send(server, "two", "steer")], {
        concurrency: 2,
        discard: true,
      }),
  },
  {
    name: "move-and-stop",
    mayStop: stoppable,
    act: (server) =>
      Effect.all([move(server, true), stop(server)], { concurrency: 2, discard: true }),
  },
  {
    // Edit and resend: rewind to the start of the chat and send something else.
    name: "rewind",
    mayStop: stoppable,
    act: Effect.fnUntraced(function* (server) {
      yield* stop(server);
      const { checkpoints } = yield* server.projections
        .getThreadRecords(chat, ["checkpoints"])
        .pipe(Effect.orDie);
      const first = checkpoints[0];
      if (first !== undefined)
        yield* server.send({
          type: "checkpoint.rollback",
          commandId: CommandId.make("rewind"),
          threadId: chat,
          scopeId: first.scopeId,
          checkpointId: first.id,
        });
      yield* send(server, "two");
    }),
    after: resume,
  },
];
const cancelled = new WeakSet<FaultServer>();

const more = { two: [{ tool: "second" }, { say: "two" }], three: [{ say: "three" }] } as const;

/** What the chat is doing when the action lands. */
export const raceScenarios: ReadonlyArray<FaultScenario> = [
  {
    name: "turn",
    jobs: { ...more, one: [{ say: "hello" }, { gate: "mid" }, { tool: "ls" }, { say: "bye" }] },
    drive: Effect.fnUntraced(function* (server) {
      yield* server.send(createThread(chat));
      yield* send(server, "one");
      yield* server.settle(2);
      yield* server.openGate("mid");
    }),
  },
  {
    name: "wake",
    jobs: {
      ...more,
      one: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ gate: "mid" }, { say: `${resultOf("child")} ${ask("after")}` }],
      after: [{ tool: "read" }, { say: "merged" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* server.send(createThread(chat));
      yield* send(server, "one");
      yield* server.settle(2);
      yield* server.openGate("mid");
    }),
  },
  {
    // The lead and all its subagents end in the same instant.
    name: "crowd",
    jobs: {
      ...more,
      one: [
        ...crowd.map((child) => ({ delegate: child })),
        { gate: "mid" },
        { say: "waiting for them" },
      ],
      ...Object.fromEntries(
        crowd.map((child) => [child, [{ gate: "mid" }, { say: resultOf(child) }]]),
      ),
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* server.send(createThread(chat));
      yield* send(server, "one");
      yield* server.settle(5);
      yield* server.openGate("mid");
    }),
  },
  {
    // A subagent ends while its lead compacts.
    name: "compacting",
    mayStop: ["compact"],
    jobs: {
      ...more,
      one: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ gate: "mid" }, { say: resultOf("child") }],
      compact: [{ gate: "mid" }, { say: "compacted" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* server.send(createThread(chat));
      yield* send(server, "one");
      yield* server.settle(3);
      yield* server.send(userMessage(chat, `/compact ${ask("compact")}`));
      yield* server.settle(3);
      yield* server.openGate("mid");
    }),
  },
  {
    // The lead's turn blocks on its subagent.
    name: "waiting",
    jobs: {
      ...more,
      one: [
        { delegate: "child", wake: "settled_only" },
        { wait: "child" },
        { tool: "use it" },
        { say: "done" },
      ],
      child: [{ gate: "mid" }, { say: resultOf("child") }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* server.send(createThread(chat));
      yield* send(server, "one");
      yield* server.settle(2);
      yield* server.openGate("mid");
    }),
  },
];

/** Each action in the middle of a turn, as scenarios to kill the server in. */
export const actedScenarios: ReadonlyArray<FaultScenario> = raceActions.map((action) => ({
  name: `acted-${action.name}`,
  jobs: { ...more, one: [{ say: "hello" }, { gate: "mid" }, { tool: "ls" }, { say: "bye" }] },
  ...(action.mayStop === undefined ? {} : { mayStop: action.mayStop }),
  ...(action.check === undefined ? {} : { check: action.check }),
  drive: Effect.fnUntraced(function* (server) {
    yield* server.send(createThread(chat));
    yield* send(server, "one");
    yield* server.settle(2);
    yield* action.act(server);
    yield* server.openGate("mid");
    yield* server.settle(5);
    if (action.after !== undefined) yield* action.after(server);
  }),
  ...(action.after === undefined
    ? {}
    : {
        afterRestart: (server) =>
          server.settle(5).pipe(Effect.andThen(action.after!(server)), Effect.asVoid),
      }),
}));
