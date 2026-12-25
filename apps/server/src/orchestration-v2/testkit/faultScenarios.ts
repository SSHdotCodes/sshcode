import { CommandId, type RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  answerRequests,
  ask,
  createThread,
  type FaultServer,
  jobPrompts,
  pendingRequest,
  promptsWith,
  resultOf,
  timesHeard,
  userMessage,
} from "./FaultHarness.ts";
import type { FaultScenario } from "./FaultSweep.ts";

const chat = ThreadId.make("thread:chat");

const say = (server: FaultServer, text: string, mode?: "auto" | "steer" | "queue") =>
  server.send(userMessage(chat, text, mode)).pipe(Effect.asVoid);

const start = (server: FaultServer, ...jobs: ReadonlyArray<string>) =>
  server.send(createThread(chat)).pipe(Effect.andThen(say(server, ask(...jobs))));

/** The model has read the message that asks for `job`. */
const working = (server: FaultServer, job: string) =>
  server.until(`${job} to start`, () =>
    Effect.sync(() => jobPrompts(server.world.state, job).length > 0),
  );

const activeRun = (server: FaultServer, threadId: ThreadId = chat) =>
  server.projections.getThreadRecords(threadId, ["runs"]).pipe(
    Effect.map(({ runs }) => runs.find((run) => ["starting", "running"].includes(run.status))),
    Effect.orDie,
  );

const steerable = (server: FaultServer) =>
  server.until("a running turn", () =>
    server.projections.getThreadRecords(chat, ["providerTurns"]).pipe(
      Effect.map(({ providerTurns }) => providerTurns.some((t) => t.status === "running")),
      Effect.orDie,
    ),
  );

const interrupt = (server: FaultServer, runId: RunId) =>
  server
    .send({
      type: "run.interrupt",
      commandId: CommandId.make(`stop:${runId}`),
      threadId: chat,
      runId,
      holdQueue: true,
    })
    .pipe(Effect.asVoid);

export const faultScenarios: ReadonlyArray<FaultScenario> = [
  {
    name: "plain",
    jobs: { one: [{ say: "hello" }, { tool: "ls" }, { say: "bye" }] },
    drive: (server) => start(server, "one"),
  },
  {
    name: "two-turns",
    jobs: { one: [{ say: "hello" }], two: [{ tool: "ls" }, { say: "bye" }] },
    drive: (server) =>
      start(server, "one").pipe(
        Effect.andThen(server.settle(5)),
        Effect.andThen(say(server, ask("two"))),
      ),
  },
  {
    name: "delegate",
    jobs: {
      lead: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ tool: "make" }, { say: resultOf("child") }],
    },
    drive: (server) => start(server, "lead"),
  },
  {
    // The lead works on the result with tools before it writes anything.
    name: "wake-work",
    jobs: {
      lead: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ say: `${resultOf("child")} ${ask("after")}` }],
      after: [{ tool: "read" }, { tool: "edit" }, { say: "merged" }, { tool: "test" }],
    },
    drive: (server) => start(server, "lead"),
  },
  {
    // The child ends while its lead's turn still runs, so the result is steered in.
    name: "child-first",
    jobs: {
      lead: [{ delegate: "child" }, { gate: "lead" }, { say: "waiting for it" }],
      child: [{ say: resultOf("child") }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* working(server, "child");
      yield* server.settle(5);
      yield* server.openGate("lead");
    }),
  },
  {
    name: "wait-for-child",
    jobs: {
      lead: [
        { delegate: "child", wake: "settled_only" },
        { wait: "child" },
        { tool: "use it" },
        { say: "done" },
      ],
      child: [{ tool: "make" }, { say: resultOf("child") }],
    },
    drive: (server) => start(server, "lead"),
  },
  {
    name: "many-children",
    jobs: {
      lead: [
        { delegate: "c1" },
        { delegate: "c2" },
        { delegate: "c3" },
        { delegate: "c4" },
        { say: "waiting for them" },
      ],
      ...Object.fromEntries(
        ["c1", "c2", "c3", "c4"].map((name) => [name, [{ gate: "all" }, { say: resultOf(name) }]]),
      ),
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* working(server, "c4");
      yield* server.settle(3);
      yield* server.openGate("all");
    }),
  },
  {
    // One subagent ends long before the other, and the lead hears of it meanwhile.
    name: "slow-sibling",
    jobs: {
      lead: [{ delegate: "quick" }, { delegate: "slow" }, { say: "waiting for them" }],
      quick: [{ say: resultOf("quick") }],
      slow: [{ gate: "slow" }, { say: resultOf("slow") }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* server.settle();
      if (timesHeard(server.world.state, promptsWith(server.world.state, resultOf("quick"))) === 0)
        server.world.broken.push("the lead was not told that a subagent finished");
      yield* server.openGate("slow");
    }),
  },
  {
    // The other subagent ends while the lead still works on the first one's result.
    name: "sibling-during-wake",
    jobs: {
      lead: [{ delegate: "quick" }, { delegate: "slow" }, { say: "waiting for them" }],
      quick: [{ say: `${resultOf("quick")} ${ask("after")}` }],
      slow: [{ gate: "slow" }, { say: resultOf("slow") }],
      after: [{ tool: "read" }, { gate: "after" }, { tool: "edit" }, { say: "merged" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* working(server, "after");
      yield* server.settle(5);
      yield* server.openGate("slow");
      yield* server.settle(10);
      yield* server.openGate("after");
    }),
  },
  {
    name: "grandchild",
    jobs: {
      lead: [{ delegate: "mid" }, { say: "waiting" }],
      mid: [{ delegate: "leaf" }, { say: "waiting too" }],
      leaf: [{ say: `${resultOf("leaf")} ${ask("wrap")}` }],
      wrap: [{ tool: "check" }, { say: resultOf("mid") }],
    },
    drive: (server) => start(server, "lead"),
  },
  {
    name: "approval",
    jobs: { one: [{ say: "may I?" }, { approval: "rm" }, { tool: "rm" }, { say: "done" }] },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "one");
      yield* server.until("the approval", () =>
        pendingRequest(server, chat).pipe(Effect.map(Option.isSome)),
      );
      yield* answerRequests(server);
    }),
  },
  {
    name: "card",
    jobs: { one: [{ card: "colour" }, { tool: "ls" }, { say: "tell me" }] },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "one");
      yield* server.settle(5);
      yield* answerRequests(server);
    }),
  },
  {
    name: "steer",
    jobs: {
      one: [{ say: "hello" }, { gate: "one" }, { tool: "ls" }, { say: "bye" }],
      two: [{ tool: "steered" }, { say: "steered too" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "one");
      yield* working(server, "one");
      yield* steerable(server);
      yield* say(server, ask("two"), "steer");
      yield* server.settle(3);
      yield* server.openGate("one");
    }),
  },
  {
    name: "queue",
    jobs: {
      one: [{ say: "hello" }, { gate: "one" }, { tool: "ls" }],
      two: [{ tool: "second" }],
      three: [{ say: "third" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "one");
      yield* working(server, "one");
      yield* say(server, ask("two"), "queue");
      yield* say(server, ask("three"), "queue");
      yield* server.openGate("one");
    }),
  },
  {
    name: "stop",
    mayStop: ["one"],
    jobs: { one: [{ say: "hello" }, { tool: "ls" }, { gate: "never" }, { say: "bye" }] },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "one");
      yield* working(server, "one");
      yield* server.settle(3);
      const run = yield* activeRun(server);
      if (run !== undefined) yield* interrupt(server, run.id);
    }),
  },
  {
    // The child ends while its lead's turn waits on the user.
    name: "child-during-approval",
    jobs: {
      lead: [{ delegate: "child" }, { approval: "rm" }, { tool: "rm" }, { say: "done" }],
      child: [{ tool: "make" }, { say: resultOf("child") }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* server.settle(5);
      yield* answerRequests(server);
    }),
  },
  {
    // The lead's turn is over, its question is still open, and the child's wake runs meanwhile.
    name: "child-during-card",
    jobs: {
      lead: [{ delegate: "child" }, { card: "colour" }, { say: "tell me" }],
      child: [{ gate: "child" }, { say: `${resultOf("child")} ${ask("after")}` }],
      after: [{ tool: "read" }, { say: "merged" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* server.settle(5);
      yield* server.openGate("child");
      yield* server.settle(5);
      yield* answerRequests(server);
    }),
  },
  {
    // The user writes in the instant a child ends, so its wake finds a turn that only starts.
    name: "message-and-wake",
    jobs: {
      lead: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ gate: "child" }, { say: `${resultOf("child")} ${ask("after")}` }],
      after: [{ tool: "read" }, { say: "merged" }],
      two: [{ tool: "second" }, { say: "two" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* server.settle(5);
      yield* Effect.all([server.openGate("child"), say(server, ask("two"))], {
        concurrency: 2,
        discard: true,
      });
    }),
  },
  {
    // The child ends while its lead compacts. A compaction cut short is not done over; the
    // queue behind it goes on.
    name: "child-during-compact",
    mayStop: ["compact"],
    jobs: {
      lead: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ gate: "child" }, { say: `${resultOf("child")} ${ask("after")}` }],
      compact: [{ gate: "compact" }, { say: "compacted" }],
      after: [{ tool: "read" }, { say: "merged" }],
      two: [{ say: "second" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* server.settle(5);
      yield* say(server, `/compact ${ask("compact")}`);
      yield* server.settle(3);
      yield* server.openGate("child");
      yield* server.settle(5);
      yield* say(server, ask("two"));
      yield* server.openGate("compact");
    }),
  },
  {
    // The server retries by itself, with a message waiting behind the failed turn.
    name: "retry",
    jobs: {
      one: [{ say: "hello" }, { gate: "one" }, { tool: "ls" }, { fail: "busy" }, { say: "bye" }],
      two: [{ say: "second" }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "one");
      yield* working(server, "one");
      yield* say(server, ask("two"), "queue");
      yield* server.openGate("one");
    }),
  },
  {
    // The lead heard a result in the turn that the server then retries.
    name: "result-retry",
    jobs: {
      lead: [
        { delegate: "child", wake: "always" },
        { gate: "lead" },
        { fail: "busy" },
        { say: "bye" },
      ],
      child: [{ say: resultOf("child") }],
    },
    drive: Effect.fnUntraced(function* (server) {
      yield* start(server, "lead");
      yield* server.until("the result", () =>
        Effect.sync(() => promptsWith(server.world.state, resultOf("child")).length > 0),
      );
      yield* server.settle(3);
      yield* server.openGate("lead");
    }),
  },
  {
    // The same for a subagent, whose lead must hear one result.
    name: "child-retry",
    jobs: {
      lead: [{ delegate: "child" }, { say: "waiting for it" }],
      child: [{ tool: "make" }, { fail: "busy" }, { say: resultOf("child") }],
    },
    drive: (server) => start(server, "lead"),
  },
  ...(["error", "stream-ends", "stream-fails"] as const).flatMap(
    (fail): ReadonlyArray<FaultScenario> => [
      {
        name: `model-${fail}`,
        mayStop: ["one"],
        jobs: { one: [{ say: "hello" }, { tool: "ls" }, { fail }], two: [{ say: "second" }] },
        drive: Effect.fnUntraced(function* (server) {
          yield* start(server, "one");
          yield* server.settle(5);
          yield* say(server, ask("two"));
        }),
      },
      {
        name: `child-${fail}`,
        mayStop: ["child"],
        jobs: {
          lead: [{ delegate: "child" }, { say: "waiting for it" }],
          child: [{ tool: "make" }, { fail }, { say: resultOf("child") }],
        },
        drive: (server) => start(server, "lead"),
        check: (server) =>
          Effect.sync(() => {
            const { state } = server.world;
            if (jobPrompts(state, "lead").length === 0) return [];
            const told = timesHeard(
              state,
              state.prompts.filter(
                (prompt) => prompt.threadId === chat && prompt.text.includes('Subagent "'),
              ),
            );
            return told === 1 ? [] : [`the lead heard about its failed child ${told} times`];
          }),
      },
    ],
  ),
];
