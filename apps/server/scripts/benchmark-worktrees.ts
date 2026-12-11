// @effect-diagnostics nodeBuiltinImport:off - Standalone benchmark with an isolated checkout.
// Run with Node from an installed contributor worktree. The measured revision can
// be selected independently of the benchmark code so setup changes are comparable.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../src/config.ts";
import * as ExecutionResources from "../src/execution/ExecutionResources.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as WarmWorktreePool from "../src/project/WarmWorktreePool.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import { recycledWorktreeRecordName, WARM_WORKTREES_DIRECTORY } from "../src/worktreesDirectory.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    commit: { type: "string", default: "HEAD" },
    source: { type: "string" },
    repeat: { type: "string", default: "3" },
    "idle-seconds": { type: "string", default: "60" },
    warm: { type: "string", default: "3" },
    spares: { type: "string" },
    staggered: { type: "boolean" },
    "staggered-waves": { type: "string" },
  },
});
const warmCount = Number(values.warm);
const spareCount = values.spares === undefined ? undefined : Number(values.spares);
if (spareCount !== undefined && ![0, 1, 2].includes(spareCount)) {
  throw new Error("--spares must be 0, 1 or 2");
}
const repeats = Number(values.repeat);
const idleSeconds = Number(values["idle-seconds"]);
const staggeredWaves = Number(values["staggered-waves"] ?? 2);
if (staggeredWaves !== 2 && staggeredWaves !== 3) {
  throw new Error("--staggered-waves must be 2 or 3");
}
if (
  !Number.isSafeInteger(repeats) ||
  repeats < 1 ||
  !Number.isSafeInteger(idleSeconds) ||
  idleSeconds < 0
) {
  throw new Error("--repeat must be positive and --idle-seconds must be nonnegative");
}
if (!Number.isSafeInteger(warmCount) || warmCount < 1) {
  throw new Error("--warm must be a positive integer");
}
const source = NodePath.resolve(values.source ?? NodePath.resolve(import.meta.dirname, "../../.."));
const gitEnvironment = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: gitEnvironment,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
const revision = git(
  source,
  "rev-parse",
  "--verify",
  "--end-of-options",
  `${values.commit}^{commit}`,
);
// SSHCode can set TMPDIR to a directory under its live home.
const scratch = HostProcess.Platform.defaultValue() === "darwin" ? "/private/tmp" : NodeOS.tmpdir();
const temporary = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(scratch, "t3-worktree-benchmark-")),
);
const repo = NodePath.join(temporary, "repository");
const projectId = ProjectId.make("worktree-benchmark");
const environment = { ...gitEnvironment, SHELL: "/bin/sh", TMPDIR: temporary };
const abort = new AbortController();
const interrupt = () => abort.abort();
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

const stages = {
  "WarmWorktreePool.claim": "claim",
  "WarmWorktreePool.status": "pristine status",
  "WarmWorktreePool.checkHeld": "ownership",
  "WarmWorktreePool.checkout": "branch switch",
  "WarmWorktreePool.reuseSetup": "reuse setup",
  "GitVcsDriver.createWorktree": "Git add and checkout",
  "GitVcsDriver.worktreeAddWindow": "Git add and checkout with queue",
};
const setupStages = {
  apfs_clone: "APFS clone",
  dependency_seed: "dependency seed",
  install: "dependency install and lifecycle",
  hooks: "configure hooks",
};
const encodeInventory = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ready: Schema.Int,
      outsideReadyDirectories: Schema.Int,
      outsideReadyRegistrations: Schema.Int,
    }),
  ),
);

function median(sorted: readonly number[]) {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function report(
  label: string,
  rows: readonly { ready: number; hit: boolean; wait: number; phases: Map<string, number> }[],
) {
  const hits = rows.filter((row) => row.hit).length;
  process.stdout.write(
    `Samples ${JSON.stringify({ label, seconds: rows.map((row) => row.ready / 1_000), hits })}\n`,
  );
  const durations = rows.map((row) => row.ready).sort((a, b) => a - b);
  const percentile = (p: number) =>
    (durations[Math.ceil(p * durations.length) - 1]! / 1_000).toFixed(2);
  process.stdout.write(
    `${label}: n=${rows.length}, p50=${(median(durations) / 1_000).toFixed(2)}s p90=${percentile(0.9)}s max=${percentile(1)}s, ` +
      `pool hits=${hits} misses=${rows.length - hits}, longest setup queue=${(Math.max(...rows.map((row) => row.wait)) / 1_000).toFixed(2)}s\n`,
  );
  for (const phase of [...Object.values(stages), ...Object.values(setupStages), "full setup"]) {
    const samples = rows.flatMap((row) => row.phases.get(phase) ?? []).sort((a, b) => a - b);
    if (samples.length === 0) continue;
    process.stdout.write(
      `  ${phase}: n=${samples.length}, p50=${(median(samples) / 1_000).toFixed(3)}s, max=${(samples.at(-1)! / 1_000).toFixed(3)}s\n`,
    );
  }
}

const diskFreeBytes = () => {
  const { bavail, bsize } = NodeFS.statfsSync(temporary);
  return bavail * bsize;
};

// Measure physical allocation on the volume throughout a scenario.
const measureDisk = <A, E, R>(label: string, work: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const before = diskFreeBytes();
      let lowest = before;
      yield* Effect.forever(
        Effect.sleep("100 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              lowest = Math.min(lowest, diskFreeBytes());
            }),
          ),
        ),
      ).pipe(Effect.forkScoped);
      const result = yield* work;
      lowest = Math.min(lowest, diskFreeBytes());
      process.stdout.write(`${label} peak volume delta: ${before - lowest} bytes\n`);
      return result;
    }),
  );

try {
  git(source, "clone", "--quiet", "--shared", "--no-checkout", "--no-tags", "--", source, repo);
  git(repo, "checkout", "--quiet", "--detach", revision);
  process.stdout.write(
    `Repository revision ${revision}. Ready means checkout and setup completed.\n`,
  );
  const projectFile = parseT3ProjectFile(git(repo, "show", "HEAD:t3.json"));
  const setupCommand = projectFile?.scripts?.find((script) => script.runOnWorktreeCreate)?.command;
  if (!setupCommand) throw new Error("The measured revision needs a t3.json setup script.");
  process.stdout.write("Installing dependencies in the isolated project checkout before timing.\n");
  NodeChildProcess.execFileSync("/bin/sh", ["-c", setupCommand], {
    cwd: repo,
    env: {
      ...environment,
      T3CODE_PROJECT_ROOT: repo,
      T3CODE_SUBAGENT_WORKTREE: "1",
      T3CODE_WORKTREE_SETUP_CACHE: "",
    },
    stdio: "inherit",
  });
  const project = {
    id: projectId,
    workspaceRoot: repo,
    title: "Benchmark",
    scripts: [],
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: null,
    createdAt: "2000-01-01T00:00:00.000Z",
    updatedAt: "2000-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const benchmark = Effect.gen(function* () {
    const pool = yield* WarmWorktreePool.make();
    const { worktreesDir } = yield* ServerConfig.ServerConfig;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const setupGate = yield* Semaphore.make(WarmWorktreePool.WORKTREE_SETUP_CONCURRENCY);
    const setup = Effect.fnUntraced(function* (cwd: string) {
      const child = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-c", setupCommand], {
          cwd,
          env: {
            ...environment,
            T3CODE_PROJECT_ROOT: repo,
            T3CODE_SUBAGENT_WORKTREE: "1",
            T3CODE_WORKTREE_SETUP_CACHE: "",
            T3CODE_WORKTREE_TIMINGS: "1",
          },
          stdout: "pipe",
          stderr: "inherit",
        }),
      );
      const [code, output] = yield* Effect.all(
        [
          child.exitCode,
          child.stdout.pipe(
            Stream.decodeText,
            Stream.runFold(
              () => "",
              (a, b) => a + b,
            ),
          ),
        ],
        { concurrency: 2 },
      );
      if (code !== 0) return yield* Effect.die(new Error(`setup exited ${code}\n${output}`));
      return Array.from(output.matchAll(/worktree\.(\w+)_ms ([0-9.]+)/g), (match) => ({
        name: setupStages[match[1] as keyof typeof setupStages],
        ms: Number(match[2]),
      }));
    });

    const start = Effect.fnUntraced(function* (branch: string, base = revision) {
      const requested = performance.now();
      let wait = 0;
      const phases = new Map<string, number>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const phase = stages[span.name as keyof typeof stages];
          if (phase === undefined) return span;
          const started = performance.now();
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            phases.set(phase, performance.now() - started);
            end(time, exit);
          };
          return span;
        },
      });
      const cwd = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* pool.reserveForegroundSetup;
          const lease = yield* pool.claim({
            projectId,
            threadId: ThreadId.make(branch),
            cwd: repo,
            ref: base,
            baseRef: base,
            branch,
            subagentWorktree: true,
            onClaimed: () => {},
          });
          if (lease) yield* lease.publish;
          const path =
            lease?.path ??
            (yield* driver.createWorktree({
              cwd: repo,
              path: null,
              refName: base,
              newRefName: branch,
              baseRefName: base,
            })).worktree.path;
          if (!lease?.setupReady) {
            const setupQueued = performance.now();
            yield* Effect.gen(function* () {
              wait = performance.now() - setupQueued;
              const timings = yield* setup(path);
              phases.set("full setup", performance.now() - setupQueued - wait);
              for (const { name, ms } of timings) {
                if (name !== undefined) phases.set(name, (phases.get(name) ?? 0) + ms);
              }
            }).pipe(setupGate.withPermit);
          }
          return { path, hit: lease !== null };
        }),
      ).pipe(Effect.withTracer(tracer));
      const ready = performance.now() - requested;
      yield* pool.noteWorktreeStart({ projectId, cwd: repo });
      return { requested, ready, hit: cwd.hit, wait, phases, path: cwd.path, branch };
    });
    const remove = (run: { path: string; branch: string }) => {
      git(repo, "worktree", "remove", "--force", "--", run.path);
      git(repo, "branch", "-D", "--", run.branch);
    };
    const poolDirectory = NodePath.join(worktreesDir, WARM_WORKTREES_DIRECTORY);
    const isReadyRecord = (name: string) => {
      const file = NodePath.join(poolDirectory, name);
      if (!NodeFS.existsSync(file)) return false;
      const record: { ready?: object; claim?: object; removing?: number } = JSON.parse(
        NodeFS.readFileSync(file, "utf8"),
      );
      return record.ready !== undefined && !record.claim && record.removing === undefined;
    };
    const readySpareCount = () =>
      NodeFS.readdirSync(poolDirectory).filter(
        (name) => name.endsWith(".pool.json") && isReadyRecord(name),
      ).length;
    const refill = Effect.gen(function* () {
      yield* Effect.sleep("5.1 seconds");
      yield* pool.maintain;
    });
    const fill = Effect.gen(function* () {
      const initialCount = readySpareCount();
      const free = diskFreeBytes();
      const started = performance.now();
      yield* Effect.sleep("5.1 seconds");
      let count = initialCount;
      for (;;) {
        yield* pool.maintain;
        const next = readySpareCount();
        if (next <= count) {
          count = next;
          break;
        }
        count = next;
      }
      process.stdout.write(
        `Fill: ${initialCount} to ${count} spares in ${((performance.now() - started) / 1_000).toFixed(2)}s including quiet delay, volume delta ${free - diskFreeBytes()} bytes\n`,
      );
    });
    const maintainDuring = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forever(pool.awaitDemand.pipe(Effect.andThen(pool.maintain))).pipe(
            Effect.forkScoped,
          );
          return yield* work;
        }),
      );
    if (values.staggered || values["staggered-waves"] !== undefined) {
      const staggeredFive = (name: string) =>
        Effect.forEach(
          [0, 1, 2, 3, 4],
          (index) =>
            Effect.sleep(`${index * 20} seconds`).pipe(
              Effect.andThen(start(`bench-staggered-${name}-${index}`)),
            ),
          { concurrency: 5 },
        ).pipe(
          Effect.tap((rows) =>
            Effect.sync(() => {
              const offsets = rows.map((row) => Math.round(row.requested - rows[0]!.requested));
              process.stdout.write(
                `Staggered ${name} request offsets (ms): ${offsets.join(", ")}\n`,
              );
            }),
          ),
        );
      const followUp = (name: "second" | "third") =>
        maintainDuring(
          Effect.gen(function* () {
            yield* Effect.sleep("2 minutes");
            process.stdout.write(
              `Ready spares before ${name} staggered wave: ${readySpareCount()}\n`,
            );
            return yield* staggeredFive(name);
          }),
        );
      yield* pool.noteWorktreeStart({ projectId, cwd: repo });
      const pair = measureDisk(
        "Staggered pair",
        Effect.gen(function* () {
          const first = yield* measureDisk(
            "First staggered five",
            fill.pipe(Effect.andThen(maintainDuring(staggeredFive("first")))),
          );
          report("First staggered five", first);
          const second = yield* followUp("second");
          report("Second staggered five", second);
          return [...first, ...second];
        }),
      );
      const runs =
        staggeredWaves === 2
          ? yield* pair
          : yield* measureDisk(
              "Staggered triple",
              Effect.gen(function* () {
                const firstTwo = yield* pair;
                const third = yield* followUp("third");
                report("Third staggered five", third);
                return [...firstTwo, ...third];
              }),
            );

      // Let maintenance settle any interrupted refill before counting leftovers.
      // Successful starts belong to the benchmark chats, so omit their paths.
      yield* fill;
      const launched = new Set(runs.map(({ path }) => path));
      const path = yield* Path.Path;
      const outsideReadyPool = (worktree: string) => {
        if (launched.has(worktree)) return false;
        const record = recycledWorktreeRecordName(worktree, worktreesDir, path);
        return record === null || !isReadyRecord(record);
      };
      const projectWorktrees = NodePath.join(worktreesDir, NodePath.basename(repo));
      const directories = NodeFS.readdirSync(projectWorktrees, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => NodePath.join(projectWorktrees, entry.name));
      const registrations = Array.from(
        git(repo, "worktree", "list", "--porcelain").matchAll(/^worktree (.+)$/gm),
        (match) => match[1]!,
      ).filter((worktree) => worktree.startsWith(worktreesDir + NodePath.sep));
      const inventory = yield* encodeInventory({
        ready: readySpareCount(),
        outsideReadyDirectories: directories.filter(outsideReadyPool).length,
        outsideReadyRegistrations: registrations.filter(outsideReadyPool).length,
      });
      process.stdout.write(`Staggered inventory: ${inventory}\n`);
      for (const run of runs) remove(run);
      return;
    }
    const burst = (name: string, size = 5) =>
      Effect.forEach(
        Array.from({ length: size }, (_, index) => `bench-${name}-${index}`),
        (branch) => start(branch),
        { concurrency: size },
      );
    const cold = yield* measureDisk("Cold", start("bench-cold"));
    report("Cold", [cold]);
    remove(cold);
    const warm = yield* measureDisk(
      "Warm sequential",
      Effect.forEach(
        Array.from({ length: warmCount }, (_, index) => index),
        (index) =>
          Effect.gen(function* () {
            const before = diskFreeBytes();
            const started = performance.now();
            yield* refill;
            if (index === 0)
              process.stdout.write(
                `Spare volume delta: ${before - diskFreeBytes()} bytes, first refill in ${((performance.now() - started) / 1_000 - 5.1).toFixed(2)}s after quiet\n`,
              );
            const run = yield* start(`bench-warm-${index}`);
            remove(run);
            return run;
          }),
      ),
    );
    report("Warm sequential", warm);

    yield* measureDisk(
      "Two waves, 30 seconds apart",
      Effect.gen(function* () {
        yield* fill;
        const first = yield* measureDisk("First full five", burst("first"));
        report("First full five", first);
        const second = yield* maintainDuring(
          Effect.gen(function* () {
            yield* Effect.sleep("30 seconds");
            return yield* measureDisk("Five 30 seconds after five", burst("30-seconds"));
          }),
        );
        report("Five 30 seconds after five", second);
        for (const row of [...first, ...second]) remove(row);
      }),
    );
    const primedBurst = yield* measureDisk("Burst", fill.pipe(Effect.andThen(burst("full"))));
    report("Burst", primedBurst);
    for (const row of primedBurst) remove(row);
    const { preceding, nextBurst } = yield* measureDisk(
      "Burst after one start",
      Effect.gen(function* () {
        yield* fill;
        const preceding = yield* start("bench-preceding");
        const nextBurst = yield* burst("after-one");
        return { preceding, nextBurst };
      }),
    );
    report("Burst after one start", nextBurst);
    report("Combined starts", [cold, ...warm, ...primedBurst, preceding, ...nextBurst]);
    for (const run of [preceding, ...nextBurst]) remove(run);

    yield* measureDisk("Eight-start pool fill", fill);
    const idleCount = readySpareCount();
    if (idleSeconds > 0) {
      const idleCpu = process.cpuUsage();
      const idleFree = diskFreeBytes();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forever(pool.awaitDemand.pipe(Effect.andThen(pool.maintain))).pipe(
            Effect.forkScoped,
          );
          yield* Effect.sleep(`${idleSeconds} seconds`);
        }),
      );
      const delta = process.cpuUsage(idleCpu);
      process.stdout.write(
        `Idle: ${idleSeconds}s, ${idleCount} spares, CPU ${delta.user + delta.system} microseconds (benchmark process), volume delta ${idleFree - diskFreeBytes()} bytes\n`,
      );
    }
    const wide = yield* measureDisk("Burst of eight", burst("eight", 8));
    report("Burst of eight", wide);
    for (const row of wide) remove(row);

    if (readySpareCount() !== 0)
      return yield* Effect.die(new Error("Eight starts did not drain the pool"));
    const empty = yield* measureDisk("Five with zero spares", burst("empty"));
    report("Five with zero spares", empty);
    for (const row of empty) remove(row);

    const moved = yield* measureDisk(
      "Warm base two commits newer",
      Effect.gen(function* () {
        yield* fill;
        for (let index = 0; index < 2; index++) {
          NodeFS.appendFileSync(
            NodePath.join(repo, "README.md"),
            `\nBenchmark source edit ${index}\n`,
          );
          git(
            repo,
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=Benchmark",
            "-c",
            "user.email=bench@example.test",
            "commit",
            "-qam",
            "Benchmark source edit",
          );
        }
        return yield* start("bench-moved-base", git(repo, "rev-parse", "HEAD"));
      }),
    );
    report("Warm base two commits newer", [moved]);
    remove(moved);
  }).pipe(Effect.scoped);
  for (let repetition = 1; repetition <= repeats; repetition++) {
    process.stdout.write(`Repetition ${repetition}/${repeats}\n`);
    const data = NodePath.join(temporary, `data-${repetition}`);
    await Effect.runPromise(
      benchmark.pipe(
        Effect.provide(
          Layer.mergeAll(
            GitVcsDriver.layer,
            ExecutionResources.layer,
            ServerSettings.layerTest(
              spareCount === undefined ? {} : { spareWorktrees: spareCount },
            ),
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed([]),
              getById: () => Effect.succeed(Option.some(project)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadWorktreePaths: () => Effect.succeed([]),
            }),
            Layer.mock(TerminalManager.TerminalManager)({
              hasOpenInWorkspace: () => Effect.succeed(false),
            }),
            Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
              whenIdle: (task) => task.pipe(Effect.asVoid),
            }),
          ).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                ServerConfig.layerTest(repo, data),
                NodeCrypto.layer,
                Layer.succeed(HostProcess.Environment, environment),
              ),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
      { signal: abort.signal },
    );
    for (const registration of git(repo, "worktree", "list", "--porcelain").matchAll(
      /^worktree (.+)$/gm,
    )) {
      if (registration[1]?.startsWith(data + NodePath.sep)) {
        git(repo, "worktree", "remove", "--force", "--", registration[1]);
      }
    }
    NodeFS.rmSync(data, { recursive: true, force: true });
    git(repo, "checkout", "--quiet", "--detach", revision);
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  // Active and detached checkouts share only the temporary clone's Git metadata.
  // Removing this root also cleans registrations/branches on failed preparations.
  NodeFS.rmSync(temporary, { recursive: true, force: true });
}
