// @effect-diagnostics nodeBuiltinImport:off - The test makes a directory junction on Windows.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, NodeId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { makeNeedsYouTracker, NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import { RESTART_LOST_REQUEST_NOTE } from "./RestartBackgroundNote.ts";
import { sweepClients } from "./testkit/faultClients.ts";
import {
  ask,
  bootServer,
  createProject,
  createThread,
  makeFaultFolder,
  promptsWith,
  timesHeard,
  userMessage,
} from "./testkit/FaultHarness.ts";
import {
  type FaultScenario,
  firstCommitWhere,
  sweepClocks,
  sweepCrashes,
  sweepOutages,
  sweepPowerCuts,
  sweepRaces,
  sweepStops,
} from "./testkit/FaultSweep.ts";
import { faultScenarios } from "./testkit/faultScenarios.ts";
import { actedScenarios, raceActions, raceScenarios } from "./testkit/raceScenarios.ts";
import type { StorageFault } from "./testkit/SqliteFaultTap.ts";

const scenario = (name: string): FaultScenario =>
  [...faultScenarios, ...actedScenarios].find((candidate) => candidate.name === name)!;

const RUNS = "orchestration_v2_projection_runs";
const TURNS = "orchestration_v2_projection_provider_turns";
const ITEMS = "orchestration_v2_projection_turn_items";
const EFFECTS = "orchestration_v2_effect_outbox";

/** Kills the server at the one commit that left the database like `where`. */
const crashWhere = Effect.fnUntraced(function* (name: string, where: string) {
  const { crashed, found } = yield* sweepCrashes(scenario(name), {
    pick: firstCommitWhere(where),
  });
  assert.equal(crashed, 1, "the scenario never reached this moment");
  assert.deepEqual(found, []);
});

// Day 41200 shrank to a single send. Without the SQLite tap, no commit
// wakes the clients, and a day can even pass without injecting its faults.
it.effect("a message wakes the fault harness through a symlinked temp directory", () =>
  Effect.gen(function* () {
    const folder = NodePath.join(yield* makeFaultFolder, "alias");
    const target = yield* makeFaultFolder;
    NodeFS.symlinkSync(target, folder, "junction");
    let commits = 0;
    const server = yield* bootServer({ folder, jobs: { one: [] }, onCommit: () => commits++ });
    yield* createProject(server);
    const chat = ThreadId.make("thread:chat");
    yield* server.dispatch(createThread(chat));
    const before = commits;
    yield* server.dispatch(userMessage(chat, ask("one"), "queue"));
    assert.isAbove(commits, before);
  }).pipe(Effect.scoped),
);

it.effect("sends a message whose turn was cut before the provider answered", () =>
  crashWhere(
    "plain",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running') AND NOT EXISTS (SELECT 1 FROM ${TURNS})`,
  ),
);

it.effect("starts a subagent that was cut before its provider answered", () =>
  crashWhere(
    "delegate",
    `EXISTS (
      SELECT 1 FROM ${RUNS} AS run
      WHERE run.status = 'running' AND run.thread_id <> 'thread:chat'
        AND NOT EXISTS (SELECT 1 FROM ${TURNS} AS turn WHERE turn.thread_id = run.thread_id)
    )`,
  ),
);

it.effect("does not repeat a subagent's result to a lead that already works on it", () =>
  crashWhere(
    "wake-work",
    `EXISTS (
      SELECT 1 FROM ${RUNS} AS run
      WHERE run.status = 'running' AND run.thread_id = 'thread:chat' AND run.ordinal = 2
        AND EXISTS (
          SELECT 1 FROM ${ITEMS} AS item
          WHERE item.run_id = run.run_id AND item.type = 'command_execution'
            AND item.status = 'completed'
        )
    )`,
  ),
);

it.effect("finishes a turn the provider completed, and starts what was queued behind it", () =>
  crashWhere(
    "queue",
    `EXISTS (
      SELECT 1 FROM ${RUNS} AS run
      WHERE run.status = 'running'
        AND EXISTS (
          SELECT 1 FROM ${TURNS} AS turn
          WHERE turn.thread_id = run.thread_id AND turn.status = 'completed'
        )
    )`,
  ),
);

it.effect.each([{ name: "retry" }, { name: "child-retry" }])(
  "goes on with a turn that failed right before the crash ($name)",
  ({ name }) =>
    crashWhere(
      name,
      `EXISTS (
        SELECT 1 FROM ${RUNS} AS run JOIN ${TURNS} AS turn ON turn.thread_id = run.thread_id
        WHERE run.status = 'running' AND turn.status = 'failed'
          AND json_extract(turn.payload_json, '$.runAttemptId')
            = json_extract(run.payload_json, '$.activeAttemptId')
      )`,
    ),
);

it.effect("keeps the lost approval notice through a crash as the continuation starts", () =>
  Effect.gen(function* () {
    const { crashed, found } = yield* sweepCrashes(
      {
        ...scenario("approval"),
        check: ({ world }) => {
          return Effect.succeed(
            world.boot > 0 && !world.state.prompts.at(-1)?.text.includes(RESTART_LOST_REQUEST_NOTE)
              ? ["the agent never heard its approval had closed"]
              : [],
          );
        },
      },
      {
        pick: firstCommitWhere(
          "EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending')",
        ),
        again: firstCommitWhere(
          `EXISTS (SELECT 1 FROM ${RUNS} WHERE ordinal = 2 AND status = 'starting')`,
        ),
      },
    );
    assert.equal(crashed, 2);
    assert.deepEqual(found, []);
  }),
);

it.effect("a subagent's result waiting at a restart does not replace the turn that was cut", () =>
  crashWhere(
    "child-first",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running' AND thread_id = 'thread:chat')
      AND EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'completed' AND thread_id <> 'thread:chat')`,
  ),
);

it.effect("messages left unread at a restart do not replace the turn that was cut", () =>
  crashWhere(
    "acted-two-clients",
    `(SELECT COUNT(*) FROM ${EFFECTS}
      WHERE effect_type = 'provider-turn.steer' AND status IN ('pending', 'running')) = 2`,
  ),
);

it.effect("a message steered in but never handed over survives, though the turn wrote more", () =>
  crashWhere(
    "steer",
    `EXISTS (
      SELECT 1 FROM ${ITEMS} AS steer
      WHERE steer.type = 'user_message' AND steer.payload_json LIKE '%"steer"%'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.effect_type = 'provider-turn.steer' AND effect.status = 'running'
        )
    )`,
  ),
);

it.effect("a wake cut before it was read comes once, ahead of the messages behind it", () =>
  crashWhere(
    "child-during-compact",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'queued')
      AND EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'starting' AND ordinal = 3)`,
  ),
);

it.effect("what waited behind a compaction goes on after a restart cut it", () =>
  crashWhere(
    "child-during-compact",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running' AND ordinal = 2)
      AND EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'queued' AND ordinal = 4)`,
  ),
);

/** A run that tells the lead of a subagent's question. */
const asking = (status: string) =>
  `EXISTS (
    SELECT 1 FROM ${RUNS} WHERE status = '${status}' AND thread_id = 'thread:chat'
      AND json_extract(payload_json, '$.userMessageId') LIKE 'message:delegated-task-question:%'
  )`;

it.effect.each([
  { when: "queued", name: "child-asks", where: asking("queued") },
  {
    when: "on its way into a turn",
    name: "child-asks",
    where: `EXISTS (
      SELECT 1 FROM ${EFFECTS}
      WHERE effect_type = 'provider-turn.steer' AND status IN ('pending', 'running')
    )`,
  },
  {
    when: "about to start, with a message behind it",
    name: "child-asks-resting-lead",
    where: `${asking("starting")} AND EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'queued')`,
  },
])("a restart ends a subagent's question, so its lead does not hear of it ($when)", (row) =>
  crashWhere(row.name, row.where),
);

// `testkit/runFaultSweep.ts` crashes every scenario at every commit; here one moment each.
it.effect.each(
  [
    "child-first",
    "wait-for-child",
    "approval",
    "card",
    "steer",
    "stop",
    "busy-team",
    "stopped-team",
  ].map((name) => ({ name })),
)("loses, repeats and sticks nothing when killed during $name", ({ name }) =>
  Effect.gen(function* () {
    const { found } = yield* sweepCrashes(scenario(name), {
      pick: (point, total) => point.index === Math.floor(total * 0.6),
    });
    assert.deepEqual(found, []);
  }),
);

/** Lands an action at every `every`th commit of a live chat. */
const race = Effect.fnUntraced(function* (chat: string, action: string, every = 1) {
  const { found } = yield* sweepRaces(
    raceScenarios.find((candidate) => candidate.name === chat)!,
    raceActions.find((candidate) => candidate.name === action)!,
    { pick: (index) => index % every === 0 },
  );
  assert.deepEqual(found, []);
});

it.effect("a Stop at any moment of a turn reaches the model", () => race("turn", "stop"));

it.effect("changing accounts as a report finishes after compaction delivers it once", () =>
  race("compacting", "move"),
);

it.effect("a moved conversation resumes the unfinished job after an interruption", () =>
  Effect.gen(function* () {
    const { crashed, found } = yield* sweepPowerCuts(scenario("acted-move"), 10, {
      pick: (point) => point.index % 6 === 3,
    });
    assert.isAbove(crashed, 4);
    assert.deepEqual(found, []);
  }),
);

it.effect("an edit racing the queue sends the version the server accepted, once", () =>
  race("turn", "edit-queued"),
);

it.effect("a message right after a Stop runs once, and alone", () =>
  race("turn", "queue-and-stop"),
);

it.effect("a message sent with a Stop of a wake does not collide with the stopped turn", () =>
  race("wake", "steer-and-stop", 3),
);

it.effect("a clean stop at any step of a subagent's work loses and repeats nothing", () =>
  Effect.gen(function* () {
    const { found } = yield* sweepStops(scenario("delegate"), {
      pick: (index) => index % 9 === 4,
    });
    assert.deepEqual(found, []);
  }),
);

it.effect("a clean stop while a lead hands out work starts every subagent afterwards", () =>
  Effect.gen(function* () {
    const { found } = yield* sweepStops(scenario("many-children"), {
      pick: (index) => index < 30 && index % 7 === 1,
    });
    assert.deepEqual(found, []);
  }),
);

it.effect("a clean stop on a full disk ends in time, and the next start goes on", () =>
  Effect.gen(function* () {
    const { crashed, found } = yield* sweepStops(scenario("delegate"), {
      fault: "full",
      pick: (index) => index % 6 === 3,
    });
    assert.isAbove(crashed, 4);
    assert.deepEqual(found, []);
  }),
);

it.effect("news on its way into a turn that the crash cut is told after that turn went on", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:chat");
    const line = "Subagent t1 did not start.";
    const news: FaultScenario = {
      name: "news-into-turn",
      jobs: { work: [{ gate: "work" }, { say: "worked" }] },
      drive: Effect.fnUntraced(function* (server) {
        yield* server.send(createThread(threadId));
        yield* server.send(userMessage(threadId, ask("work")));
        yield* server.settle(5);
        yield* server.send({
          type: "message.dispatch",
          threadId,
          commandId: CommandId.make("task-1-unstarted"),
          messageId: MessageId.make("task-1-unstarted"),
          text: line,
          attachments: [],
          notification: {
            source: { kind: "delegated_task", taskIds: [NodeId.make("task-1")] },
            outcome: "failed",
            summary: line,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* server.settle(5);
        yield* server.openGate("work");
      }),
      afterRestart: (server) => server.openGate("work"),
      check: (server) =>
        Effect.sync(() => {
          const told = timesHeard(server.world.state, promptsWith(server.world.state, line));
          return told === 1 ? [] : [`the news was told ${told} times`];
        }),
    };
    const { crashed, found } = yield* sweepCrashes(news, {
      pick: firstCommitWhere(
        `EXISTS (SELECT 1 FROM ${EFFECTS} WHERE effect_type = 'provider-turn.steer')`,
      ),
    });
    assert.equal(crashed, 1);
    assert.deepEqual(found, []);
  }),
);

it.effect("a power cut that loses the newest commits leaves no chat stuck", () =>
  Effect.gen(function* () {
    const { crashed, found } = yield* sweepPowerCuts(scenario("message-and-wake"), 8, {
      pick: (point) => point.index % 6 === 3,
    });
    assert.isAbove(crashed, 4);
    assert.deepEqual(found, []);
  }),
);

it.effect("a second crash while recovering from the first loses and repeats nothing", () =>
  Effect.gen(function* () {
    const { found } = yield* sweepCrashes(scenario("delegate"), {
      pick: (point, total) => point.index === Math.floor(total / 2),
      again: (point) => point.index < 9,
    });
    assert.deepEqual(found, []);
  }),
);

/** Makes every write fail for some seconds from the commit that left the database like `where`. */
const outageWhere = Effect.fnUntraced(function* (
  name: string,
  fault: StorageFault,
  where: string,
  lasts = 5,
) {
  const { crashed, found } = yield* sweepOutages(scenario(name), fault, {
    pick: firstCommitWhere(where),
    lasts,
  });
  assert.equal(crashed, 1, "the scenario never reached this moment");
  assert.deepEqual(found, []);
});

const SAVING_CHECKPOINT = `EXISTS (
  SELECT 1 FROM ${EFFECTS} AS effect JOIN ${RUNS} AS run ON run.thread_id = effect.thread_id
  WHERE effect.effect_type = 'checkpoint.capture' AND effect.status = 'running'
    AND run.status = 'completed'
)`;

it.effect("a turn that ends while the database is locked still ends", () =>
  outageWhere(
    "plain",
    "busy",
    `EXISTS (SELECT 1 FROM ${TURNS} WHERE status = 'completed')
      AND EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running')`,
  ),
);

it.effect("a queued message starts after a turn that ended while the database was locked", () =>
  outageWhere("queue", "busy", SAVING_CHECKPOINT),
);

it.effect("a disk that fills while a turn's last step is recorded does not block the chat", () =>
  outageWhere("delegate", "full", SAVING_CHECKPOINT),
);

it.effect("a subagent's late result does not reopen a turn that ended meanwhile", () =>
  outageWhere(
    "child-first",
    "full-rolled-back",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'completed' AND thread_id <> 'thread:chat')
      AND EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running' AND thread_id = 'thread:chat')`,
  ),
);

const STEERING = `EXISTS (
  SELECT 1 FROM ${EFFECTS} WHERE effect_type = 'provider-turn.steer' AND status = 'running'
)`;

it.effect("a message steered in while the database is locked is not steered in again", () =>
  outageWhere("steer", "busy", STEERING, 1),
);

it.effect("a subagent's result steered in while the database is locked comes once", () =>
  outageWhere("child-first", "busy", STEERING, 1),
);

it.effect("Stop reaches a provider whose first turn report is waiting for disk space", () =>
  outageWhere(
    "acted-rewind",
    "full-at-commit",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running') AND NOT EXISTS (SELECT 1 FROM ${TURNS})`,
    8,
  ),
);

it.effect("a lock after a subagent asks does not hide the question from the lead", () =>
  outageWhere(
    "send-now-over-question",
    "busy",
    `EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id <> 'thread:chat' AND status = 'pending')`,
  ),
);

it.effect("Send now over a question still runs after storage delays the lead's start", () =>
  outageWhere(
    "send-now-over-question",
    "full-at-commit",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'starting')`,
  ),
);

it.effect("Send now over a question picks the user's queued message after a lock", () =>
  outageWhere(
    "send-now-over-question",
    "busy",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'running') AND NOT EXISTS (SELECT 1 FROM ${TURNS})`,
  ),
);

it.effect("a retried or interrupted lead does not get a subagent's result again", () =>
  crashWhere(
    "result-retry",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE thread_id = 'thread:chat' AND status = 'failed')`,
  ),
);

it.effect("a result the restarted turn failed too early to read goes with its retry", () =>
  crashWhere(
    "result-retry",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE thread_id <> 'thread:chat' AND status = 'completed')
      AND NOT EXISTS (
        SELECT 1 FROM ${ITEMS} WHERE thread_id = 'thread:chat' AND type = 'notification'
      )`,
  ),
);

const STARTING_RETRY = `EXISTS (
  SELECT 1 FROM ${RUNS} WHERE status = 'running'
    AND json_extract(payload_json, '$.providerRetryContinuationOfRunId') IS NOT NULL
)`;

it.effect("an automatic retry that starts while the database is locked still runs", () =>
  outageWhere("retry", "busy", STARTING_RETRY, 1),
);

it.effect("a turn that cannot start for minutes, for want of the database, fails visibly", () =>
  Effect.gen(function* () {
    const { crashed, found } = yield* sweepOutages(scenario("retry"), "busy", {
      pick: firstCommitWhere(STARTING_RETRY),
      lasts: 120,
    });
    assert.equal(crashed, 1, "the scenario never reached this moment");
    // Its work stays undone and the queue waits for the user, but nothing shows as running.
    const running = found
      .flatMap(({ problems }) => problems)
      .filter((problem) => /(starting|running|active)$/.test(problem));
    assert.deepEqual(running, []);
  }),
);

/** Sets the clock back two hours, right at the commit that left the database like `where` or later. */
const clockBackWhere = Effect.fnUntraced(function* (name: string, where: string, later?: number) {
  const { crashed, found } = yield* sweepClocks(scenario(name), -7_200, {
    pick: firstCommitWhere(where),
    ...(later === undefined ? {} : { later }),
  });
  assert.equal(crashed, 1, "the scenario never reached this moment");
  assert.deepEqual(found, []);
});

it.effect.each([{ name: "retry" }, { name: "child-retry" }])(
  "an automatic retry does not wait for the old time when the clock is set back ($name)",
  ({ name }) =>
    clockBackWhere(
      name,
      `EXISTS (
        SELECT 1 FROM ${RUNS}
        WHERE json_extract(payload_json, '$.automaticProviderRetry.status') = 'scheduled'
      )`,
      1,
    ),
);

it.effect("a turn about to start when the clock is set back does not wait for the old time", () =>
  clockBackWhere(
    "queue",
    `EXISTS (
      SELECT 1 FROM ${EFFECTS} AS effect JOIN ${RUNS} AS run
        ON run.run_id = json_extract(effect.payload_json, '$.runId')
      WHERE effect.effect_type = 'provider-turn.start' AND effect.status = 'pending'
        AND run.ordinal = 2
    )`,
  ),
);

it.effect("a lead hears of a finished subagent though the clock was set back meanwhile", () =>
  clockBackWhere(
    "slow-sibling",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'completed' AND thread_id <> 'thread:chat')`,
    5,
  ),
);

it.effect("a lead gets a subagent's last answer though the clock was set back before it", () =>
  // The subagent first ended while it waited for its own subagent, before the clock moved.
  clockBackWhere(
    "grandchild",
    `EXISTS (SELECT 1 FROM ${RUNS} WHERE status = 'completed' AND thread_id LIKE '%mid')`,
  ),
);

it.effect("clients that keep dropping see the same chat as one that opens it afresh", () =>
  Effect.gen(function* () {
    const { found } = yield* sweepClients(scenario("delegate"), {
      // One of each number of updates a client gets before it drops.
      pick: (index) => index % 9 === 0,
    });
    assert.deepEqual(found, []);
  }),
);

it.effect.each([
  { ending: "stop", continues: false },
  { ending: "kill", continues: false },
  { ending: "stop", continues: true },
] as const)(
  "Overview lists a turn a restart cut unless it goes on ($ending, goes on: $continues)",
  ({ ending, continues }) =>
    Effect.gen(function* () {
      const folder = yield* makeFaultFolder;
      const boot = {
        folder,
        jobs: { one: [{ say: "hello" }, { gate: "one" }, { say: "bye" }] },
        settings: { continueThreadsAfterServerUpdate: continues },
      };
      const chat = ThreadId.make("thread:chat");
      const point = yield* Effect.gen(function* () {
        const server = yield* bootServer(boot);
        yield* createProject(server);
        yield* server.send(createThread(chat));
        yield* server.send(userMessage(chat, ask("one")));
        // Starting a turn runs Git, which takes real time on a busy machine.
        yield* server.until("the turn", () =>
          Effect.sync(() => server.world.state.prompts.length === 1),
        );
        yield* server.settle(3);
        return yield* server[ending];
      }).pipe(Effect.scoped);
      const tracker = makeNeedsYouTracker();
      yield* Effect.gen(function* () {
        const server = yield* bootServer({ ...boot, from: point });
        if (continues)
          yield* server.until("the continued turn", () =>
            Effect.sync(() => server.world.state.prompts.length > 1),
          );
        yield* server.settle(3);
        assert.lengthOf(server.world.state.prompts, continues ? 2 : 1);
      }).pipe(Effect.provideService(NeedsYouTracker, tracker), Effect.scoped);
      assert.deepEqual(
        tracker.stoppedRuns().map(({ threadId, reason }) => ({ threadId, reason })),
        continues ? [] : [{ threadId: chat, reason: "setting" }],
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["kill", "stop"] as const)(
  "a chat this build cannot read does not keep the server from starting ($0)",
  (ending) =>
    Effect.gen(function* () {
      const folder = yield* makeFaultFolder;
      const work = [{ say: "hello" }, { begin: "ls" }, { gate: "open" }, { say: "bye" }];
      const boot = { folder, jobs: { one: work, two: work, three: [{ say: "third" }] } };
      const good = ThreadId.make("thread:good");
      const unreadable = ThreadId.make("thread:unreadable");
      const point = yield* Effect.gen(function* () {
        const server = yield* bootServer(boot);
        yield* createProject(server);
        for (const [threadId, job] of [
          // The older chat, which recovery visits first.
          [unreadable, "one"],
          [good, "two"],
        ] as const) {
          yield* server.send(createThread(threadId));
          yield* server.send(userMessage(threadId, ask(job)));
        }
        yield* server.until("both turns", () =>
          Effect.sync(() => server.world.state.prompts.length === 2),
        );
        yield* server.settle(3);
        // As a newer version leaves it that has a status this one does not know.
        yield* server.sql`
          UPDATE ${server.sql(RUNS)} SET payload_json = json_set(payload_json, '$.status', 'later')
          WHERE thread_id = ${unreadable}
        `;
        return yield* server[ending];
      }).pipe(Effect.scoped);
      const server = yield* bootServer({ ...boot, from: point, openGates: ["open"] });
      yield* server.settle(5);
      yield* server.send(userMessage(good, ask("three")));
      yield* server.settle(5);
      assert.deepEqual(
        server.world.state.finished.map(({ job }) => job),
        ["two", "three"],
      );
    }).pipe(Effect.scoped),
);
