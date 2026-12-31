import { describe, expect, it } from "@effect/vitest";
import { MonitorError, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { type AgentCommand, AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { MonitorService } from "../monitors/MonitorService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { findKeptCommands, keepLongCommands } from "./KeptCommands.ts";
import { announcePlannedRestart, PlannedRestart } from "./PlannedRestart.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { readRestartReview } from "./RestartReview.ts";
import type { RunningCommand } from "./RunningCommands.ts";

const threadId = ThreadId.make("thread:a");
const NOW = 10 * 60_000;

const command = (id: string, extra: Partial<RunningCommand> = {}): RunningCommand => ({
  id,
  threadId,
  chatTitle: "Train",
  fullAccess: true,
  input: `python "${id}.py" --all`,
  title: null,
  startedAt: NOW - 120_000,
  ...extra,
});
const programOf = (id: string, extra: Partial<AgentCommand> = {}): AgentCommand => ({
  pid: 4_194_300,
  startTime: 1,
  ranMs: 119_000,
  commandLine: `/bin/bash -c eval 'python \\"${id}.py\\" --all' < /dev/null`,
  cwd: "/work",
  output: `/tmp/tasks/${id}.output`,
  ...extra,
});

/** What the agent, the monitors and the scopes were asked, in order. */
const world = (options: {
  readonly processes: ReadonlyArray<AgentCommand>;
  readonly driver?: string;
  readonly keepsShellCommands?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  /** By its words. "hangs" is a disk that no longer answers. */
  readonly adopt?: (description: string) => "fails" | "hangs" | undefined;
  readonly threadIds?: ReadonlyArray<ThreadId>;
  readonly leaves?: boolean;
}) => {
  const asked: Array<unknown> = [];
  const note = <A>(entry: unknown, answer: A) =>
    Effect.sync(() => {
      asked.push(entry);
      return answer;
    });
  const provided = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, options.environment ?? {}),
    Layer.succeed(PlannedRestart, { announcedAt: undefined }),
    Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      ownOutput: () => Effect.succeed(options.processes),
      leave: ({ programs }) =>
        note(["leave", programs.map(({ output }) => output)], options.leaves ?? true),
      endLeft: () => note("endLeft", undefined),
    }),
    Layer.mock(ProviderSessionManagerV2)({
      scopedAgents: Effect.succeed([
        {
          unit: "t3code-claude-1.scope",
          driver: ProviderDriverKind.make(options.driver ?? "claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
          threadIds: new Set(options.threadIds ?? [threadId]),
          ...(options.keepsShellCommands ? { keepsShellCommands: true } : {}),
        },
      ]),
    }),
    Layer.mock(MonitorService)({
      hasOpenWork: () => false,
      ownsCwd: () => false,
      canDeliver: () => true,
      listAll: Effect.succeed([]),
      adopt: ({ description, startedAt, adoptedFrom }) =>
        ({
          fails: Effect.fail(new MonitorError({ reason: "storage" })),
          hangs: Effect.never,
          works: note(["adopt", description, startedAt, adoptedFrom], "monitor:1"),
        })[options.adopt?.(description) ?? "works"],
    }),
  );
  return { asked, provided };
};

const keptIds = (commands: ReadonlyArray<RunningCommand>, options: Parameters<typeof world>[0]) =>
  TestClock.setTime(NOW).pipe(
    Effect.andThen(findKeptCommands(commands)),
    Effect.map((kept) => [...kept.keys()]),
    Effect.provide(world(options).provided),
  );

describe("the commands a planned restart keeps", () => {
  it.effect("are matched by their file in the background and by their words before that", () =>
    Effect.gen(function* () {
      const background = command("bg", { taskId: "b1x2", input: "", startedAt: undefined });
      expect(
        yield* keptIds([command("train"), background], {
          processes: [programOf("train"), programOf("other", { output: "/tmp/tasks/b1x2.output" })],
        }),
      ).toEqual(["bg", "train"]);
    }),
  );

  it.effect("are only those that can be told apart for sure", () =>
    Effect.gen(function* () {
      const train = command("train");
      const none = { processes: [programOf("train")] };
      expect(yield* keptIds([train], none)).toEqual(["train"]);
      // Two processes fit, or the one that fits is older than the command.
      const twice = [programOf("train"), programOf("train", { pid: 4_194_299 })];
      expect(yield* keptIds([train], { processes: twice })).toEqual([]);
      const older = [programOf("train", { ranMs: 500_000 })];
      expect(yield* keptIds([train], { processes: older })).toEqual([]);
      expect(yield* keptIds([command("train", { input: '""' })], none)).toEqual([]);
    }),
  );

  it.effect("keeps argument boundaries when matching a quoted command", () =>
    Effect.gen(function* () {
      const processes = [
        programOf("ten", {
          commandLine: "/bin/bash -c eval 'python train.py --seed 10' < /dev/null",
        }),
      ];
      const one = command("one", { input: "python train.py --seed 1" });
      const ten = command("ten", { input: "python train.py --seed 10" });
      expect(yield* keptIds([one], { processes })).toEqual([]);
      expect(yield* keptIds([one, ten], { processes })).toEqual(["ten"]);
      expect(
        yield* keptIds([command("part", { input: "thon train.py --seed 10" })], { processes }),
      ).toEqual([]);
    }),
  );

  it.effect("does not give a job to a command with a different path, sign or decimal", () =>
    Effect.gen(function* () {
      const processes = [
        programOf("training", {
          commandLine: "/bin/bash -c eval 'python run-train.py --scale -1.5' < /dev/null",
        }),
      ];
      const running = command("running", { input: 'python "run-train.py" --scale -1.5' });
      for (const input of [
        "python run/train.py --scale -1.5",
        "python run-train.py --scale 1.5",
        "python run-train.py --scale -1",
      ]) {
        const other = command("other", { input });
        expect(yield* keptIds([other], { processes })).toEqual([]);
        expect(yield* keptIds([other, running], { processes })).toEqual(["running"]);
      }
    }),
  );

  it.effect("does not assign a surviving process to the first of two identical commands", () =>
    Effect.gen(function* () {
      const train = command("train");
      const duplicate = { ...train, id: "other" };
      const processes = [programOf("train")];
      expect(yield* keptIds([duplicate, train], { processes })).toEqual([]);
      expect(yield* keptIds([train, duplicate], { processes })).toEqual([]);
      // The task file identifies one of them even when the inputs are identical.
      expect(yield* keptIds([duplicate, { ...train, taskId: "train" }], { processes })).toEqual([
        "train",
      ]);
    }),
  );

  it.effect("a task id in a directory name cannot claim a different command's output", () =>
    Effect.gen(function* () {
      const background = command("bg", { taskId: "b1x2" });
      const processes = [programOf("train", { output: "/work/b1x2/tasks/b1x2more.output" })];
      expect(yield* keptIds([background, command("train")], { processes })).toEqual(["train"]);
    }),
  );

  it.effect("an arbitrary ACP registry program cannot promise Kimi's shell behavior", () =>
    Effect.gen(function* () {
      const acp = { driver: "acpRegistry", processes: [programOf("train")] };
      expect(yield* keptIds([command("train")], acp)).toEqual([]);
      expect(yield* keptIds([command("train")], { ...acp, keepsShellCommands: true })).toEqual([
        "train",
      ]);
    }),
  );

  it.effect("have run a minute, in a chat with full access, under a program that allows it", () =>
    Effect.gen(function* () {
      const processes = [programOf("train")];
      const short = command("train", { startedAt: NOW - 59_000 });
      expect(yield* keptIds([short], { processes })).toEqual([]);
      expect(yield* keptIds([command("train", { fullAccess: false })], { processes })).toEqual([]);
      const elsewhere = command("train", { threadId: ThreadId.make("thread:b") });
      expect(yield* keptIds([elsewhere], { processes })).toEqual([]);
      expect(yield* keptIds([command("train")], { processes, driver: "codex" })).toEqual([]);
      // One program for two chats, both with a long command: neither owns what it leaves.
      const threadIds = [threadId, elsewhere.threadId];
      const two = { processes: [programOf("train"), programOf("test")], threadIds };
      const other = command("test", { threadId: elsewhere.threadId });
      expect(yield* keptIds([command("train"), other], two)).toEqual([]);
      expect(yield* keptIds([command("train")], two)).toEqual(["train"]);
      const environment = { T3CODE_RESTART_JOBS: "0" };
      expect(yield* keptIds([command("train")], { processes, environment })).toEqual([]);
    }),
  );
});

const insertRunning = (id: string, input: string, owner = threadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT OR IGNORE INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json)
      VALUES (${owner}, 'project', 'Train', 'claudeAgent', 'full-access', 'default',
        '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${id}, ${owner}, 'run:a', 1, 'command_execution', 'running',
        '1970-01-01T00:00:00.000Z', ${JSON.stringify({
          startedAt: "1970-01-01T00:08:00.000Z",
          input,
        })})
    `;
  });

const stopServer = (
  announced: number | undefined,
  {
    alsoRunning,
    ...options
  }: Partial<Parameters<typeof world>[0]> & { readonly alsoRunning?: string },
) =>
  Effect.gen(function* () {
    const commandLine = `bash -c eval 'python "train.py" --all\necho done'`;
    const { asked, provided } = world({
      processes: [programOf("train", { commandLine })],
      ...options,
    });
    yield* Effect.gen(function* () {
      yield* insertRunning("train", 'python "train.py" --all\necho done');
      if (alsoRunning) yield* insertRunning("sweep", alsoRunning);
      if (announced !== undefined) {
        yield* TestClock.setTime(announced);
        yield* announcePlannedRestart;
      }
      yield* TestClock.setTime(NOW);
      const keeping = yield* Effect.forkChild(keepLongCommands, { startImmediately: true });
      yield* TestClock.adjust("4 seconds");
      yield* Fiber.join(keeping);
    }).pipe(Effect.provide(provided));
    return asked;
  });

describe("when the server stops", () => {
  it.effect("offers to wait for a shell until its handoff is secure", () =>
    Effect.gen(function* () {
      const { asked, provided } = world({ processes: [programOf("train")], leaves: false });
      const review = yield* Effect.gen(function* () {
        yield* insertRunning("train", command("train").input);
        yield* TestClock.setTime(NOW);
        const review = yield* readRestartReview;
        yield* announcePlannedRestart;
        yield* keepLongCommands;
        return review;
      }).pipe(Effect.provide(provided));
      // A disk failure after the review can still leave this command with its agent.
      expect(asked).toEqual([["leave", ["/tmp/tasks/train.output"]]]);
      expect(review.kept).toEqual([]);
      expect(review.cut).toEqual([
        { id: "train", name: "Command · Train", ranSeconds: 120, mayContinue: true },
      ]);
    }),
  );

  it.effect("a planned restart records the command first, then makes it a job of its chat", () =>
    Effect.gen(function* () {
      expect(yield* stopServer(NOW - 1_000, {})).toEqual([
        ["leave", ["/tmp/tasks/train.output"]],
        ["adopt", 'python "train.py" --all', 480_000, ["train"]],
      ]);
    }),
  );

  it.effect("one unresponsive agent does not lose the other 39 chats during shutdown", () =>
    Effect.gen(function* () {
      const { asked, provided } = world({ processes: [] });
      const agents = Array.from({ length: 40 }, (_, index) => ({
        unit: `unit-${index}`,
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
        threadIds: new Set([ThreadId.make(`thread:${index}`)]),
      }));
      yield* Effect.gen(function* () {
        for (const { unit, threadIds } of agents) {
          yield* insertRunning(unit, command(unit).input, [...threadIds][0]!);
        }
        yield* TestClock.setTime(NOW);
        yield* announcePlannedRestart;
        const shutdown = Effect.void.pipe(Effect.ensuring(keepLongCommands));
        const ending = yield* Effect.forkChild(shutdown, { startImmediately: true });
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(ending);
      }).pipe(
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          ownOutput: (unit) =>
            unit === "unit-1"
              ? Effect.sleep("5 seconds").pipe(Effect.as([]))
              : (unit === "unit-2" ? Effect.sleep("2 seconds") : Effect.void).pipe(
                  Effect.as([programOf(unit)]),
                ),
          leave: () => Effect.succeed(true),
        }),
        Effect.provide(
          Layer.merge(
            provided,
            Layer.mock(ProviderSessionManagerV2)({ scopedAgents: Effect.succeed(agents) }),
          ),
        ),
      );
      expect(asked).toHaveLength(39);
    }),
  );

  it.effect("any other stop keeps nothing", () =>
    Effect.gen(function* () {
      expect(yield* stopServer(undefined, {})).toEqual([]);
      // Announced, but then it did not happen.
      expect(yield* stopServer(NOW - 61_000, {})).toEqual([]);
    }),
  );

  it.effect("a command that cannot become a job ends with its agent", () =>
    Effect.gen(function* () {
      expect(yield* stopServer(NOW, { leaves: false })).toHaveLength(1);
      const alone = [["leave", ["/tmp/tasks/train.output"]], "endLeft"];
      expect(yield* stopServer(NOW, { adopt: () => "fails" })).toEqual(alone);
      expect(yield* stopServer(NOW, { adopt: () => "hangs" })).toEqual(alone);
    }),
  );

  it.effect("one of two that cannot become a job does not take the other along", () =>
    Effect.gen(function* () {
      const commandLine = `bash -c eval './sweep.sh'`;
      expect(
        yield* stopServer(NOW, {
          processes: [
            programOf("train", {
              commandLine: `bash -c eval 'python "train.py" --all\necho done'`,
            }),
            programOf("sweep", { commandLine }),
          ],
          adopt: (description) => (description === "./sweep.sh" ? "hangs" : undefined),
          alsoRunning: "./sweep.sh",
        }),
      ).toEqual([
        ["leave", ["/tmp/tasks/train.output", "/tmp/tasks/sweep.output"]],
        ["adopt", 'python "train.py" --all', 480_000, ["train"]],
        ["leave", ["/tmp/tasks/train.output"]],
      ]);
    }),
  );
});
