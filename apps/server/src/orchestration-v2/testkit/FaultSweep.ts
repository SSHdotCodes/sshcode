// @effect-diagnostics nodeBuiltinImport:off - Reads crash copies, which are plain SQLite files.
/** Kills the server at each commit of a scenario, restarts it, and checks the work. */
import * as NodeSqlite from "node:sqlite";
import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import {
  answerRequests,
  bootServer,
  type CrashPoint,
  createProject,
  describePrompts,
  type FaultServer,
  type FakeWorldState,
  findStuckWork,
  jobPrompts,
  type Jobs,
  makeFaultFolder,
  promptsWith,
  reconnectClients,
  resultOf,
  timesFinished,
  timesHeard,
  type BootOptions,
} from "./FaultHarness.ts";
import type { RaceAction } from "./raceScenarios.ts";
import { type StorageFault, storageFaults } from "./SqliteFaultTap.ts";

export interface FaultScenario {
  readonly name: string;
  readonly jobs: Jobs;
  readonly settings?: BootOptions["settings"];
  /** What the user does, on the server that will be killed. */
  readonly drive: (server: FaultServer) => Effect.Effect<void>;
  /** What the user does once the server is back, before the work must come to rest. */
  readonly afterRestart?: (server: FaultServer) => Effect.Effect<void>;
  /** Jobs whose work the user stopped, so they may stay unfinished. */
  readonly mayStop?: ReadonlyArray<string>;
  /** A moment that is lost by design, as a SQL condition on the database a crash left. */
  readonly except?: string;
  /** Extra rules, as sentences about what went wrong. */
  readonly check?: (server: FaultServer) => Effect.Effect<ReadonlyArray<string>>;
}

export interface SweepProblem {
  readonly scenario: string;
  /** -1 is the run without a crash. */
  readonly point: number;
  readonly committed: string;
  readonly problems: ReadonlyArray<string>;
  readonly prompts: string;
}

const messageText = (command: FakeWorldState["sent"][number]) =>
  command.type === "message.dispatch" ? command.text : "";
const jobsOf = (text: string) => [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((match) => match[1]!);

/** Every job the user asked for ran to its end once, and so did every job it delegated. */
export const checkWork = (scenario: FaultScenario, state: FakeWorldState) => {
  const problems: Array<string> = [];
  const mayStop = new Set(scenario.mayStop ?? []);
  const asked = new Set(state.sent.flatMap((command) => jobsOf(messageText(command))));
  const expected = new Set(asked);
  const parents = new Map<string, string>();
  for (const job of expected) {
    for (const step of scenario.jobs[job] ?? []) {
      if ("delegate" in step) {
        expected.add(step.delegate);
        parents.set(step.delegate, job);
      }
      // A result can ask its reader to do more.
      if ("say" in step) for (const next of jobsOf(step.say)) expected.add(next);
    }
  }
  for (const job of expected) {
    const times = timesFinished(state, job);
    if (times > 1) problems.push(`${job} was done ${times} times`);
    if (times === 0 && !mayStop.has(job)) problems.push(`${job} was never finished`);
    const asked = timesHeard(state, jobPrompts(state, job));
    if (asked > 1) problems.push(`${job} was asked ${asked} times`);
  }
  const threadOf = (job: string): ThreadId | undefined => jobPrompts(state, job)[0]?.threadId;
  for (const [child, parent] of parents) {
    if (mayStop.has(parent) || mayStop.has(child)) continue;
    const told = timesHeard(
      state,
      promptsWith(state, resultOf(child)).filter((prompt) => prompt.threadId === threadOf(parent)),
    );
    const read = state.waited.filter(
      (entry) => entry.threadId === threadOf(parent) && entry.text.includes(resultOf(child)),
    );
    const heard = told + read.length;
    if (heard !== 1) problems.push(`${parent}'s chat heard ${child}'s result ${heard} times`);
  }
  return problems;
};

const leftLike = (point: CrashPoint, where: string) => {
  const database = new NodeSqlite.DatabaseSync(point.path, { readOnly: true });
  try {
    return database.prepare(`SELECT 1 WHERE ${where}`).get() !== undefined;
  } finally {
    database.close();
  }
};

/** Picks the first commit that left the database like this: `where` is a SQL condition. */
export const firstCommitWhere = (where: string) => {
  let found = false;
  return (point: CrashPoint) => {
    if (found) return false;
    found = leftLike(point, where);
    return found;
  };
};

export const gatesOf = (scenario: FaultScenario) =>
  Object.values(scenario.jobs).flatMap((steps) =>
    steps.flatMap((step) => ("gate" in step ? [step.gate] : [])),
  );

const inspect = Effect.fnUntraced(function* (
  scenario: FaultScenario,
  server: FaultServer,
  point: Pick<CrashPoint, "index" | "sql">,
  options?: Parameters<typeof findStuckWork>[1],
) {
  const problems = [
    ...server.world.broken,
    ...(yield* findStuckWork(server, options)),
    ...checkWork(scenario, server.world.state),
    ...(scenario.check === undefined ? [] : yield* scenario.check(server)),
  ];
  return problems.length === 0
    ? []
    : [
        {
          scenario: scenario.name,
          point: point.index,
          committed: point.sql,
          problems,
          prompts: describePrompts(server.world.state),
        } satisfies SweepProblem,
      ];
});

/** Starts the server on what `point` left, lets everyone come back, and checks the work. */
const restart = (
  scenario: FaultScenario,
  folder: string,
  point: CrashPoint,
  onCrashPoint?: BootOptions["onCrashPoint"],
): Effect.Effect<ReadonlyArray<SweepProblem>> =>
  Effect.gen(function* () {
    if (scenario.except !== undefined && leftLike(point, scenario.except)) return [];
    const server = yield* bootServer({
      folder,
      jobs: scenario.jobs,
      settings: scenario.settings,
      from: point,
      openGates: gatesOf(scenario),
      ...(onCrashPoint === undefined ? {} : { onCrashPoint }),
    });
    yield* createProject(server);
    yield* reconnectClients(server);
    if (scenario.afterRestart !== undefined) yield* scenario.afterRestart(server);
    do yield* server.settle(5);
    while ((yield* answerRequests(server)) > 0);
    yield* server.settle();
    return yield* inspect(scenario, server, point);
  }).pipe(
    Effect.scoped,
    Effect.catchDefect((defect) =>
      Effect.succeed([
        {
          scenario: scenario.name,
          point: point.index,
          committed: point.sql,
          problems: [`the test broke: ${String(defect)}`],
          prompts: "",
        },
      ]),
    ),
  );

/** Runs a scenario without faults, keeping the disk and the model as of each commit. */
const record = Effect.fnUntraced(function* (scenario: FaultScenario, folder: string) {
  const points: Array<CrashPoint> = [];
  const server = yield* bootServer({
    folder,
    jobs: scenario.jobs,
    settings: scenario.settings,
    onCrashPoint: (point) => points.push(point),
  });
  yield* createProject(server);
  yield* scenario.drive(server);
  yield* server.settle();
  return { points, found: yield* inspect(scenario, server, { index: -1, sql: "no crash" }) };
}, Effect.scoped);

/** Kills the server at the picked commits, and with `again` also while it recovers from that. */
export const sweepCrashes = Effect.fn("sweepCrashes")(function* (
  scenario: FaultScenario,
  options: {
    /** Which commits to crash at; all by default. */
    readonly pick?: (point: CrashPoint, total: number) => boolean;
    /** Which commits of the restarted server to crash at once more; none by default. */
    readonly again?: (point: CrashPoint, total: number) => boolean;
  } = {},
) {
  const folder = yield* makeFaultFolder;
  const { points, found } = yield* record(scenario, folder);
  const problems: Array<SweepProblem> = [...found];
  let crashed = 0;
  for (const point of points) {
    if (options.pick?.(point, points.length) === false) continue;
    crashed += 1;
    const later: Array<CrashPoint> = [];
    problems.push(
      ...(yield* restart(
        scenario,
        folder,
        point,
        options.again === undefined ? undefined : (next) => later.push(next),
      )),
    );
    for (const next of later) {
      if (options.again?.(next, later.length) !== true) continue;
      crashed += 1;
      problems.push(
        ...(yield* restart(scenario, folder, {
          ...next,
          sql: `#${next.index} (${next.sql}) of the restart`,
        })).map((problem) => ({ ...problem, point: point.index })),
      );
    }
  }
  return { commits: points.length, crashed, found: problems };
});

const chatsOn = (point: CrashPoint) => {
  const database = new NodeSqlite.DatabaseSync(point.path, { readOnly: true });
  try {
    return database.prepare("SELECT 1 FROM orchestration_v2_projection_threads").all().length;
  } finally {
    database.close();
  }
};

/**
 * Cuts the power: the disk is back at the picked commits, while the models had gone on until
 * `ahead` commits later. SQLite may lose its newest commits then. What was lost can be done
 * again, but no chat may stay stuck and no work the disk knows of may go missing.
 */
export const sweepPowerCuts = Effect.fn("sweepPowerCuts")(function* (
  scenario: FaultScenario,
  ahead: number,
  options: { readonly pick?: (point: CrashPoint, total: number) => boolean } = {},
) {
  const folder = yield* makeFaultFolder;
  const { points, found } = yield* record(scenario, folder);
  const problems: Array<SweepProblem> = [...found];
  let crashed = 0;
  for (const point of points) {
    if (options.pick?.(point, points.length) === false) continue;
    crashed += 1;
    const later = points[Math.min(point.index + ahead, points.length - 1)]!;
    // A model that handed out work the disk forgot thinks it is under way, and waits for it.
    const forgotten = chatsOn(later) > chatsOn(point) ? "|was never finished|heard .* 0 times" : "";
    const allowed = new RegExp(`(?:(?:was done|was asked|heard .*) [1-9]\\d* times${forgotten})$`);
    const cut = yield* restart(scenario, folder, {
      ...point,
      openGates: later.openGates,
      state: { ...later.state, sent: point.state.sent },
    });
    for (const problem of cut) {
      const lost = problem.problems.filter((text) => !allowed.test(text));
      if (lost.length > 0) problems.push({ ...problem, problems: lost });
    }
  }
  return { commits: points.length, crashed, found: problems };
});

/** A stop that takes longer than this is ended by force, which leaves agents running. */
const STOP_SECONDS = 5;

/** Shuts the server down cleanly at the picked commits, as an update or a quit does. */
export const sweepStops = Effect.fn("sweepStops")(function* (
  scenario: FaultScenario,
  options: {
    readonly pick?: (index: number, total: number) => boolean;
    /** How storage fails from the stop on, until the next start. */
    readonly fault?: StorageFault;
  } = {},
) {
  const folder = yield* makeFaultFolder;
  const { points, found } = yield* record(scenario, folder);
  const problems: Array<SweepProblem> = [...found];
  let stopped = 0;
  for (let index = 0; index < points.length; index++) {
    if (options.pick?.(index, points.length) === false) continue;
    stopped += 1;
    const reached = yield* Deferred.make<void>();
    let commits = 0;
    const point = yield* Effect.gen(function* () {
      const server = yield* bootServer({
        folder,
        jobs: scenario.jobs,
        settings: scenario.settings,
        onCommit: () => {
          if (commits++ !== index) return;
          if (options.fault !== undefined) server.tap.refuse = storageFaults[options.fault];
          Deferred.doneUnsafe(reached, Exit.void);
        },
      });
      yield* createProject(server).pipe(
        Effect.andThen(scenario.drive(server)),
        Effect.andThen(server.settle()),
        Effect.raceFirst(Deferred.await(reached)),
      );
      if (options.fault === undefined) return yield* server.stop;
      const stopping = yield* Effect.forkScoped(server.stop);
      if (yield* server.endsWithin(stopping, STOP_SECONDS)) return yield* Fiber.join(stopping);
      problems.push({
        scenario: scenario.name,
        point: index,
        committed: `a clean stop while storage was ${options.fault}`,
        problems: ["the stop hung"],
        prompts: "",
      });
      // What still waits for storage sees the kill when it tries again.
      const killing = yield* Effect.forkScoped(server.kill);
      yield* server.endsWithin(killing, 60);
      return yield* Fiber.join(killing);
    }).pipe(Effect.scoped);
    problems.push(...(yield* restart(scenario, folder, { ...point, index, sql: "a clean stop" })));
  }
  return { commits: points.length, crashed: stopped, found: problems };
});

/** Lands a user action at the picked commits of a scenario that has no other fault. */
export const sweepRaces = Effect.fn("sweepRaces")(function* (
  scenario: FaultScenario,
  action: RaceAction,
  options: { readonly pick?: (index: number, total: number) => boolean } = {},
) {
  const folder = yield* makeFaultFolder;
  let total = 0;
  const problems: Array<SweepProblem> = [];
  const raced: FaultScenario = {
    ...scenario,
    name: `${scenario.name} + ${action.name}`,
    mayStop: [...(scenario.mayStop ?? []), ...(action.mayStop ?? [])],
    check: Effect.fnUntraced(function* (server: FaultServer) {
      return [
        ...(scenario.check === undefined ? [] : yield* scenario.check(server)),
        ...(action.check === undefined ? [] : yield* action.check(server)),
      ];
    }),
  };
  /** The last index acts once everything is at rest, and counts the commits. */
  const run = Effect.fnUntraced(function* (index: number) {
    const reached = yield* Deferred.make<void>();
    let commits = 0;
    const server = yield* bootServer({
      folder,
      jobs: scenario.jobs,
      settings: scenario.settings,
      onCommit: () => {
        if (commits++ === index) Deferred.doneUnsafe(reached, Exit.void);
      },
    });
    yield* createProject(server);
    const acting = yield* Deferred.await(reached).pipe(
      Effect.andThen(action.act(server)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* scenario.drive(server);
    yield* server.settle();
    if (index === Infinity) total = commits;
    // Runs differ by a commit or two. One that came to rest before its moment acts now.
    yield* Deferred.succeed(reached, undefined);
    yield* Fiber.join(acting);
    yield* server.settle();
    if (action.after !== undefined) yield* action.after(server);
    problems.push(
      ...(yield* inspect(
        raced,
        server,
        { index: index === Infinity ? total : index, sql: "the action" },
        { restarted: false },
      )),
    );
  }, Effect.scoped);
  yield* run(Infinity);
  let crashed = 1;
  // The first two commits create the project and the chat.
  for (let index = 2; index < total; index++) {
    if (options.pick?.(index, total) === false) continue;
    crashed += 1;
    yield* run(index);
  }
  return { commits: total, crashed, found: problems };
});

/** Makes every database write fail for a while from the picked commits on. */
export const sweepOutages = Effect.fn("sweepOutages")(function* (
  scenario: FaultScenario,
  fault: StorageFault,
  options: {
    readonly pick?: (point: CrashPoint, total: number) => boolean;
    /** Seconds until writes work again. */
    readonly lasts?: number;
  } = {},
) {
  const folder = yield* makeFaultFolder;
  const { points, found } = yield* record(scenario, folder);
  const problems: Array<SweepProblem> = [...found];
  let crashed = 0;
  for (const point of points) {
    const { index } = point;
    // The first two commits create the project and the chat.
    if (index < 2 || options.pick?.(point, points.length) === false) continue;
    crashed += 1;
    let closing = false;
    yield* Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      let commits = 0;
      const server = yield* bootServer({
        folder,
        jobs: scenario.jobs,
        settings: scenario.settings,
        onCommit: () => {
          if (commits++ !== index || closing) return;
          server.tap.refuse = storageFaults[fault];
          Deferred.doneUnsafe(reached, Exit.void);
        },
      });
      yield* Deferred.await(reached).pipe(
        Effect.andThen(Effect.sleep(`${options.lasts ?? 5} seconds`)),
        Effect.andThen(
          Effect.sync(() => {
            server.tap.refuse = undefined;
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* createProject(server);
      yield* scenario.drive(server);
      yield* server.settle();
      do yield* server.settle(5);
      while ((yield* answerRequests(server)) > 0);
      yield* server.settle();
      problems.push(...(yield* inspect(scenario, server, { index, sql: `storage was ${fault}` })));
      closing = true;
    }).pipe(
      Effect.scoped,
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          problems.push({
            scenario: scenario.name,
            point: index,
            committed: `storage was ${fault}`,
            problems: [`the test broke: ${String(defect)}`],
            prompts: "",
          });
        }),
      ),
    );
  }
  return { commits: points.length, crashed, found: problems };
});

/**
 * Sets the wall clock forward or back at the picked commits while timers keep running, as a
 * corrected clock does, or a computer that slept through a turn.
 */
export const sweepClocks = Effect.fn("sweepClocks")(function* (
  scenario: FaultScenario,
  seconds: number,
  options: {
    readonly pick?: (point: CrashPoint, total: number) => boolean;
    /** Seconds from the commit until the clock moves, to land in a wait that commits nothing. */
    readonly later?: number;
  } = {},
) {
  const folder = yield* makeFaultFolder;
  const { points, found } = yield* record(scenario, folder);
  const problems: Array<SweepProblem> = [...found];
  const test = yield* Clock.clockWith(Effect.succeed);
  let crashed = 0;
  for (const point of points) {
    const { index } = point;
    // The first two commits create the project and the chat.
    if (index < 2 || options.pick?.(point, points.length) === false) continue;
    crashed += 1;
    let offset = 0;
    const currentTimeMillisUnsafe = () => test.currentTimeMillisUnsafe() + offset;
    const currentTimeNanosUnsafe = () =>
      test.currentTimeNanosUnsafe() + BigInt(offset) * 1_000_000n;
    const moved: Clock.Clock = {
      ...test,
      currentTimeMillisUnsafe,
      currentTimeNanosUnsafe,
      currentTimeMillis: Effect.sync(currentTimeMillisUnsafe),
      currentTimeNanos: Effect.sync(currentTimeNanosUnsafe),
    };
    const sql = `the clock moved ${seconds} s`;
    yield* Effect.gen(function* () {
      let commits = 0;
      const reached = yield* Deferred.make<void>();
      const move = () => {
        offset = seconds * 1_000;
      };
      yield* Deferred.await(reached).pipe(
        Effect.andThen(Effect.sleep(`${options.later ?? 0} seconds`)),
        Effect.andThen(Effect.sync(move)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const server = yield* bootServer({
        folder,
        jobs: scenario.jobs,
        settings: scenario.settings,
        onCommit: () => {
          if (commits++ !== index) return;
          if (options.later === undefined) move();
          else Deferred.doneUnsafe(reached, Exit.void);
        },
      });
      yield* createProject(server);
      yield* scenario.drive(server);
      yield* server.settle();
      problems.push(...(yield* inspect(scenario, server, { index, sql })));
    }).pipe(
      Effect.scoped,
      Effect.provideService(Clock.Clock, moved),
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          problems.push({
            scenario: scenario.name,
            point: index,
            committed: sql,
            problems: [`the test broke: ${String(defect)}`],
            prompts: "",
          });
        }),
      ),
    );
  }
  return { commits: points.length, crashed, found: problems };
});
