import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import { assert, it as one } from "@effect/vitest";

import { CheckpointRef, GitCommandError, VcsProcessExitError } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";

const it = sideBySide(one);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const layerGitContract = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(layerServerConfig),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);
const layerGitCaptureContract = Layer.merge(
  layerGitContract,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

const makeCaptureStore = Effect.fn("test.makeCaptureStore")(function* (
  driver: VcsDriver.VcsDriver["Service"],
  cwd: string,
) {
  const repository = yield* driver.detectRepository(cwd);
  if (repository === null) return yield* Effect.die("Expected a test Git repository");
  const handle = { kind: repository.kind, repository, driver };
  return yield* CheckpointStore.make.pipe(
    Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
      get: () => Effect.succeed(driver),
      detect: () => Effect.succeed(handle),
      resolve: () => Effect.succeed(handle),
    }),
  );
});

type GitContractError = GitCommandError | PlatformError.PlatformError;

runVcsDriverContractSuite<GitVcsDriver.GitVcsDriver, GitContractError>({
  name: "Git",
  kind: "git",
  layer: layerGitContract,
  fixture: {
    createRepo: (cwd) =>
      Effect.gen(function* () {
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
      }),
    writeFile: (cwd, relativePath, contents) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absolutePath = path.join(cwd, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
        yield* fileSystem.writeFileString(absolutePath, contents);
      }),
    trackFile: (cwd, relativePath) => runGit(cwd, ["add", relativePath]),
    commit: (cwd, message) => runGit(cwd, ["commit", "-m", message]),
    ignorePath: (cwd, pattern) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), `${pattern}\n`);
      }),
  },
});

const makeCheckpointFixture = Effect.fn("makeCheckpointFixture")(function* (
  driver: Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = (args: ReadonlyArray<string>) =>
    driver.execute({ operation: "checkpoint-test", cwd, args });
  yield* git(["init"]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "initial\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
  yield* git(["add", "."]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
  return { git, checkpointRef };
});

it.effect("checkpoint capture skips untracked nested repositories without a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-unborn-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const nested = "scratch/empty [repo]";
    yield* git(["init", nested]);
    yield* git(["init", "another empty"]);
    yield* fileSystem.writeFileString(path.join(cwd, nested, "private.txt"), "nested\n");
    yield* git(["init", "committed"]);
    yield* git([
      "-C",
      "committed",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    const nestedHead = (yield* git(["-C", "committed", "rev-parse", "HEAD"])).stdout.trim();
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", checkpointRef, "--", nested])).stdout, "");
    assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "another empty"])).stdout, "");
    assert.strictEqual(
      (yield* git(["ls-tree", checkpointRef, "--", "committed"])).stdout,
      `160000 commit ${nestedHead}\tcommitted\n`,
    );
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, nested, "private.txt")),
      "nested\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture keeps the shared index a split index still uses", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-split-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.splitIndex", "true"]);
    yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
    yield* git(["update-index", "--split-index"]);
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    // The real index points at a sharedindex.* file. Reading it fails if the capture expired it.
    assert.strictEqual((yield* git(["ls-files", "--cached"])).stdout, "file.txt\n");
    assert.strictEqual((yield* git(["diff", "--cached", "--name-only"])).stdout, "file.txt\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

one.effect("checkpoint recovery discovers nested HEAD independently of inherited GIT_DIR", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-git-dir-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty"]);
    const originalIndex = yield* fs.readFile(path.join(cwd, ".git", "index"));
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.env.GIT_DIR;
        process.env.GIT_DIR = path.join(cwd, ".git");
        return previous;
      }),
      () => driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
      (previous) =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.GIT_DIR;
          else process.env.GIT_DIR = previous;
        }),
    );
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", checkpointRef, "--", "empty"])).stdout, "");
    assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), originalIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture still fails when a clean filter rejects a file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-checkpoint-filter-failure-",
    });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitattributes"), "file.txt filter=reject\n");
    yield* git(["config", "filter.reject.clean", "false"]);
    yield* git(["config", "filter.reject.required", "true"]);
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    const result = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );

    assert.strictEqual(result._tag, "Failure");
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture refuses a truncated nested repository listing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-truncated-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty"]);
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          liveProcess
            .run(input)
            .pipe(
              Effect.map((result) =>
                input.args.includes("--others") ? { ...result, stdoutTruncated: true } : result,
              ),
            ),
      }),
    );

    const result = yield* Effect.result(
      captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );

    assert.strictEqual(result._tag, "Failure");
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint recovery refuses excessive candidates before probing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-recovery-cap-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty0"]);
    for (let i = 1; i < 65; i++)
      yield* fs.copy(path.join(cwd, "empty0"), path.join(cwd, `empty${i}`));
    const originalIndex = yield* fs.readFile(path.join(cwd, ".git", "index"));
    let stageError: VcsProcessExitError | undefined;
    let nestedProbes = 0;
    let stageAttempts = 0;
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.cwd !== cwd && input.args.includes("rev-parse")) nestedProbes++;
          if (input.args.includes("add") && input.args.includes("-A")) stageAttempts++;
          return liveProcess.run(input).pipe(
            Effect.tapError((error) => {
              if (error._tag === "VcsProcessExitError") stageError = error;
              return Effect.void;
            }),
          );
        },
      }),
    );
    const result = yield* Effect.result(
      captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );
    assert.strictEqual(nestedProbes, 0);
    assert.strictEqual(stageAttempts, 1);
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") assert.strictEqual(result.failure, stageError);
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
    assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), originalIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { phase: "add", nestedRecovery: false, expireRecovery: false },
  { phase: "update-ref", nestedRecovery: false, expireRecovery: false },
  { phase: "update-ref", nestedRecovery: true, expireRecovery: false },
  { phase: "add", nestedRecovery: true, expireRecovery: false },
  { phase: "add", nestedRecovery: true, expireRecovery: true },
])(
  "checkpoint handles a $phase lock with nestedRecovery=$nestedRecovery, expireRecovery=$expireRecovery",
  ({ phase, nestedRecovery, expireRecovery }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveRunner = yield* ProcessRunner.ProcessRunner;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-ref-race-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      if (nestedRecovery) yield* git(["init", "empty"]);
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git", "index"));
      const refLockPath = path.join(cwd, ".git", `${checkpointRef}.lock`);
      const failed = yield* Deferred.make<void>();
      const retryReached = yield* Deferred.make<void>();
      const allowRetry = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      const privateIndexes = new Set<string>();
      let racedAttempts = 0;
      let discoveries = 0;
      let stageError: VcsProcessExitError | undefined;
      const captureProcess = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (input.args.includes("--others")) discoveries += 1;
            if (input.env?.GIT_INDEX_FILE) privateIndexes.add(input.env.GIT_INDEX_FILE);
            const initialStage =
              phase === "add" &&
              nestedRecovery &&
              !input.args.some((arg) => arg.startsWith(":(exclude,literal)"));
            if (!input.args.includes(phase) || initialStage || ++racedAttempts !== 1) {
              return liveRunner.run(input);
            }
            const lockPath = phase === "add" ? `${input.env!.GIT_INDEX_FILE!}.lock` : refLockPath;
            return Effect.gen(function* () {
              yield* fs
                .makeDirectory(path.dirname(lockPath), { recursive: true })
                .pipe(Effect.orDie);
              yield* fs.writeFileString(lockPath, "concurrent ref writer").pipe(Effect.orDie);
              return yield* liveRunner.run(input).pipe(
                Effect.ensuring(fs.remove(lockPath).pipe(Effect.orDie)),
                Effect.tap(() => Deferred.succeed(failed, undefined)),
              );
            });
          },
        }),
      );
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            captureProcess.run(input).pipe(
              Effect.tapError((error) => {
                if (input.args.includes("add") && error._tag === "VcsProcessExitError")
                  stageError = error;
                return Effect.void;
              }),
            ),
        }),
      );
      const captureStore = yield* makeCaptureStore(captureDriver, cwd);
      const fiber = yield* captureStore.captureCheckpoint({ cwd, checkpointRef }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            Duration.toMillis(duration) === 75
              ? Deferred.succeed(retryReached, undefined).pipe(
                  Effect.andThen(Deferred.await(allowRetry)),
                )
              : clock.sleep(duration),
        }),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* Deferred.await(failed);
      yield* Deferred.await(retryReached);
      if (expireRecovery) yield* TestClock.adjust("5 seconds");
      else yield* Deferred.succeed(allowRetry, undefined);
      const result = yield* Fiber.join(fiber);
      if (expireRecovery) {
        if (Exit.isSuccess(result))
          return yield* Effect.die("Expected the recovery deadline to expire");
        const error = Cause.findErrorOption(result.cause);
        assert.isTrue(error._tag === "Some");
        if (error._tag === "Some") assert.strictEqual(error.value, stageError);
      } else assert.isTrue(Exit.isSuccess(result));
      assert.strictEqual(racedAttempts, expireRecovery ? 1 : 2);
      assert.strictEqual(discoveries, nestedRecovery ? 1 : 0);
      assert.strictEqual(privateIndexes.size, 1);
      assert.strictEqual(
        yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }),
        !expireRecovery,
      );
      for (const index of privateIndexes) {
        assert.isFalse(yield* fs.exists(index));
        assert.isFalse(yield* fs.exists(`${index}.lock`));
      }
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitCaptureContract)),
);

it.effect.each(["discovery", "probe", "retry"] as const)(
  "checkpoint recovery has one deadline including %s",
  (blockedPhase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-recovery-timeout-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["init", "empty"]);
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git", "index"));
      const entered = yield* Deferred.make<void>();
      const discovered = yield* Deferred.make<void>();
      let stageError: VcsProcessExitError | undefined;
      let privateIndex: string | undefined;
      let interrupted = false;
      let stagingAttempts = 0;
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            const staging = input.args.includes("add") && input.args.includes("-A");
            if (staging) {
              privateIndex = input.env?.GIT_INDEX_FILE;
              stagingAttempts += 1;
            }
            const block =
              (blockedPhase === "discovery" && input.args.includes("--others")) ||
              (blockedPhase === "probe" && input.cwd !== cwd && input.args.includes("rev-parse")) ||
              (blockedPhase === "retry" &&
                staging &&
                input.args.some((arg) => arg.startsWith(":(exclude,literal)")));
            if (block)
              return (
                blockedPhase === "retry"
                  ? fs
                      .writeFileString(
                        `${input.env!.GIT_INDEX_FILE!}.lock`,
                        "interrupted index write",
                      )
                      .pipe(Effect.orDie)
                  : Effect.void
              ).pipe(
                Effect.andThen(Deferred.succeed(entered, undefined)),
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  }),
                ),
              );
            return liveProcess.run(input).pipe(
              Effect.tap(() =>
                blockedPhase === "probe" && input.args.includes("--others")
                  ? Deferred.succeed(discovered, undefined).pipe(
                      Effect.andThen(Effect.sleep("3 seconds")),
                    )
                  : Effect.void,
              ),
              Effect.tapError((error) => {
                if (staging && error._tag === "VcsProcessExitError") stageError = error;
                return Effect.void;
              }),
            );
          },
        }),
      );
      const captureStore = yield* makeCaptureStore(captureDriver, cwd);
      const fiber = yield* captureStore
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.flip, Effect.forkScoped);
      if (blockedPhase === "probe") {
        yield* Deferred.await(discovered);
        yield* TestClock.adjust("3 seconds");
      }
      yield* Deferred.await(entered);
      yield* TestClock.adjust(blockedPhase === "probe" ? "2 seconds" : "5 seconds");
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error, stageError);
      assert.strictEqual(stagingAttempts, blockedPhase === "retry" ? 2 : 1);
      assert.isTrue(interrupted);
      assert.isDefined(privateIndex);
      assert.isFalse(yield* fs.exists(privateIndex!));
      assert.isFalse(yield* fs.exists(`${privateIndex!}.lock`));
      assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint recovery preserves interruption and removes the private index", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-recovery-interrupt-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty"]);
    const entered = yield* Deferred.make<void>();
    let privateIndex: string | undefined;
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("add") && input.args.includes("-A"))
            privateIndex = input.env?.GIT_INDEX_FILE;
          return input.args.includes("--others")
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : liveProcess.run(input);
        },
      }),
    );
    const fiber = yield* captureDriver.checkpoints
      .captureCheckpoint({ cwd, checkpointRef })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isDefined(privateIndex);
    assert.isFalse(yield* fs.exists(privateIndex!));
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture asks what does not depend on each other at once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-at-once-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    // Each of a pair answers only once its partner was asked too.
    const pairs = [
      ["--git-common-dir", "core.sparseCheckout"],
      ["diff-index", "ls-files"],
    ] as const;
    const asked = new Map(
      yield* Effect.forEach(pairs.flat(), (word) =>
        Effect.map(Deferred.make<void>(), (deferred) => [word, deferred] as const),
      ),
    );
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
          const pair = pairs.find((words) => words.some((word) => input.args.includes(word)));
          for (const word of pair ?? []) {
            if (input.args.includes(word)) yield* Deferred.succeed(asked.get(word)!, undefined);
          }
          for (const word of pair ?? []) yield* Deferred.await(asked.get(word)!);
          return yield* liveProcess.run(input);
        }),
      }),
    );
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("finds the repository of any folder, with one program unless a path is broken", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-detect-" });
    const base = yield* fs.realPath(temp);
    let started = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          started += 1;
          return liveProcess.run(input);
        },
      }),
    );
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd, args });
    const detect = Effect.fnUntraced(function* (cwd: string) {
      const before = started;
      const found = yield* driver.detectRepository(cwd);
      const place = found && { root: found.rootPath, metadata: found.metadataPath };
      return { place, programs: started - before };
    });
    const plain = path.join(base, "plain");
    const repository = path.join(base, "repository");
    const broken = path.join(base, "two\nlines");
    const worktree = path.join(base, "worktree");
    for (const folder of [plain, path.join(repository, "a", "b"), broken])
      yield* fs.makeDirectory(folder, { recursive: true });
    for (const folder of [repository, broken]) yield* git(folder, "init");
    yield* git(
      repository,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "first",
    );
    yield* git(repository, "worktree", "add", worktree);

    assert.deepEqual(yield* detect(plain), { place: null, programs: 0 });
    assert.deepEqual(yield* detect(repository), {
      place: { root: repository, metadata: ".git" },
      programs: 1,
    });
    assert.deepEqual(yield* detect(path.join(repository, "a", "b")), {
      place: { root: repository, metadata: "../../.git" },
      programs: 1,
    });
    assert.deepEqual(yield* detect(worktree), {
      place: { root: worktree, metadata: path.join(repository, ".git") },
      programs: 1,
    });
    assert.deepEqual((yield* detect(path.join(repository, ".git"))).place, null);
    assert.deepEqual((yield* detect(broken)).place, { root: broken, metadata: ".git" });
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("writing and deleting snapshots does not run the repository's hooks", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-hooks-" });
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const hooks = `${cwd}/.git/own-hooks`;
    const log = `${cwd}/.git/hook.log`;
    yield* fs.makeDirectory(hooks);
    yield* fs.writeFileString(log, "");
    yield* fs.writeFileString(`${hooks}/reference-transaction`, `#!/bin/sh\ncat >> '${log}'\n`);
    yield* fs.chmod(`${hooks}/reference-transaction`, 0o755);
    yield* git(["config", "core.hooksPath", hooks]);
    const alsoRef = CheckpointRef.make(`${checkpointRef}-too`);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef, additionalRefs: [alsoRef] });
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [checkpointRef] });
    assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: alsoRef }));
    assert.equal(yield* fs.readFileString(log), "");
    // The user's own Git commands still run it.
    yield* git(["update-ref", "refs/heads/mine", "HEAD"]);
    assert.include(yield* fs.readFileString(log), "refs/heads/mine");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("saving or deleting a symbolic checkpoint leaves its target alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-symbolic-" });
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const other = "refs/t3/checkpoints/other";
    yield* git(["update-ref", other, "HEAD"]);
    const before = (yield* git(["rev-parse", other])).stdout;
    yield* git(["symbolic-ref", checkpointRef, other]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.equal((yield* git(["rev-parse", other])).stdout, before);
    assert.notEqual((yield* git(["rev-parse", checkpointRef])).stdout, before);
    yield* git(["symbolic-ref", checkpointRef, other]);
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [checkpointRef] });
    assert.equal((yield* git(["rev-parse", other])).stdout, before);
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a snapshot just taken is known without starting Git, until its ref is gone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-known-" });
    let started = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          started += 1;
          return liveProcess.run(input);
        },
      }),
    );
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const alsoRef = CheckpointRef.make(`${checkpointRef}-too`);
    const has = Effect.fnUntraced(function* (ref: CheckpointRef) {
      const before = started;
      const isThere = yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref });
      return { isThere, programs: started - before };
    });
    assert.deepEqual(yield* has(checkpointRef), { isThere: false, programs: 1 });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef, additionalRefs: [alsoRef] });
    assert.deepEqual(yield* has(checkpointRef), { isThere: true, programs: 0 });
    assert.deepEqual(yield* has(alsoRef), { isThere: true, programs: 0 });
    // Git moves refs into one file when it cleans up.
    yield* git(["pack-refs", "--all"]);
    assert.deepEqual(yield* has(checkpointRef), { isThere: true, programs: 1 });
    yield* git(["update-ref", "-d", checkpointRef]);
    assert.deepEqual(yield* has(checkpointRef), { isThere: false, programs: 1 });
    // Another repository in the same place.
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fs.remove(`${cwd}/.git`, { recursive: true });
    yield* git(["init"]);
    assert.deepEqual(yield* has(checkpointRef), { isThere: false, programs: 1 });
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("Git is asked again for a snapshot whose ref or repository is another one now", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-replaced-" }),
    );
    let started = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          started += 1;
          return liveProcess.run(input);
        },
      }),
    );
    const main = path.join(root, "main");
    yield* fs.makeDirectory(main);
    const { git } = yield* makeCheckpointFixture(driver, main);
    const linked = path.join(root, "linked");
    const nested = path.join(main, "packages/one");
    yield* fs.makeDirectory(nested, { recursive: true });
    let taken = 0;
    /** Takes a snapshot that is known without Git, then says what is said once `change` ran. */
    const after = Effect.fnUntraced(function* <E, R>(
      cwd: string,
      change: (refFile: string) => Effect.Effect<unknown, E, R>,
    ) {
      taken += 1;
      const checkpointRef = CheckpointRef.make(`refs/t3/checkpoints/replaced/${taken}`);
      const has = Effect.gen(function* () {
        const before = started;
        const isThere = yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef });
        return { isThere, programs: started - before };
      });
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.deepEqual(yield* has, { isThere: true, programs: 0 });
      yield* git(["status"]);
      assert.deepEqual(yield* has, { isThere: true, programs: 0 });
      yield* change(path.join(main, ".git", checkpointRef));
      return yield* has;
    });
    const gone = { isThere: false, programs: 1 };

    assert.deepEqual(yield* after(main, (file) => fs.truncate(file, 0)), gone);
    const damaged = `${"x".repeat(40)}\n`;
    const damage = (file: string) =>
      Effect.andThen(
        fs.writeFileString(file, damaged),
        fs.utimes(file, 1_700_000_000, 1_700_000_000),
      );
    assert.deepEqual(yield* after(main, damage), gone);

    const relink = Effect.gen(function* () {
      yield* git(["worktree", "remove", "--force", linked]);
      yield* git(["worktree", "add", "--detach", linked]);
    });
    yield* git(["worktree", "add", "--detach", linked]);
    // The same repository again: still there, but Git says so.
    assert.deepEqual(yield* after(linked, () => relink), { isThere: true, programs: 1 });
    const replaced = after(linked, () =>
      Effect.gen(function* () {
        yield* git(["worktree", "remove", "--force", linked]);
        yield* git(["init", linked]);
      }),
    );
    assert.deepEqual(yield* replaced, gone);
    yield* fs.remove(linked, { recursive: true });
    yield* git(["worktree", "add", "--detach", linked]);
    const pointed = after(linked, () =>
      Effect.gen(function* () {
        yield* git(["init", path.join(root, "other")]);
        const file = path.join(linked, ".git");
        yield* fs.writeFileString(file, `gitdir: ${path.join(root, "other/.git")}\n`);
      }),
    );
    assert.deepEqual(yield* pointed, gone);

    // A repository of its own in a folder of the first one.
    assert.deepEqual(yield* after(nested, () => git(["init", nested])), gone);

    // A worktree whose commondir was moved to another repository.
    const linked2 = path.join(root, "linked-commondir");
    const other2 = path.join(root, "other-commondir");
    yield* git(["worktree", "add", "--detach", linked2]);
    yield* git(["init", other2]);
    const worktreeGitDir = (yield* fs.readFileString(path.join(linked2, ".git")))
      .replace(/^gitdir:\s*/u, "")
      .trim();
    assert.deepEqual(
      yield* after(linked2, () =>
        fs.writeFileString(
          path.join(worktreeGitDir, "commondir"),
          `${path.join(other2, ".git")}\n`,
        ),
      ),
      gone,
    );

    // A symlinked folder moved out of the repository (same directory inode, new realPath).
    const movedSub = path.join(main, "movable");
    const outside = path.join(root, "outside");
    const viaLink = path.join(root, "via-link");
    yield* fs.makeDirectory(movedSub);
    yield* fs.makeDirectory(outside);
    yield* fs.symlink(movedSub, viaLink);
    assert.deepEqual(
      yield* after(viaLink, () =>
        Effect.gen(function* () {
          const movedDest = path.join(outside, "movable");
          yield* fs.rename(movedSub, movedDest);
          yield* fs.remove(viaLink);
          yield* fs.symlink(movedDest, viaLink);
        }),
      ),
      gone,
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture does not rerun clean filters for unchanged indexed files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-cache-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(
      path.join(cwd, ".gitattributes"),
      "stable.txt filter=probe\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "stable.txt"), "unchanged\n");
    yield* fileSystem.writeFileString(
      path.join(cwd, ".git", "filter.cjs"),
      'require("node:fs").appendFileSync(".git/filter-runs", "read\\n"); process.stdin.pipe(process.stdout);',
    );
    yield* git(["config", "filter.probe.clean", "node .git/filter.cjs"]);
    yield* fileSystem.utimes(path.join(cwd, "stable.txt"), 1_700_000_000, 1_700_000_000);
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "record stable file"]);
    yield* fileSystem.writeFileString(path.join(cwd, ".git", "filter-runs"), "");
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "changed\n");
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, ".git", "filter-runs")), "");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "changed\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:stable.txt`])).stdout, "unchanged\n");
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["sparse", "flags", "manual-skip", "missing", "non-cone-missing"] as const).map(
      (indexState) => ({ nested, indexState }),
    ),
  ),
)(
  "sparse checkpoint preserves two captures (nested=$nested, index=$indexState)",
  ({ nested, indexState }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-sparse-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const write = Effect.fn(function* (name: string, contents: string) {
        yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, name), contents);
      });
      for (const name of [
        "scope/in/edit",
        "scope/in/delete",
        "scope/out/deep/absent",
        "scope/out/present",
        "elsewhere/file",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "sparse fixture"]);
      yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "scope/in", "elsewhere"]);
      if (indexState === "non-cone-missing")
        yield* git(["sparse-checkout", "set", "--no-cone", "/scope/in/", "/elsewhere/"]);
      yield* write("scope/in/edit", "staged\n");
      yield* write("elsewhere/file", "staged outside\n");
      yield* git(["add", "."]);
      if (indexState === "flags")
        yield* git(["update-index", "--assume-unchanged", "scope/in/delete"]);
      if (indexState === "manual-skip")
        yield* git(["update-index", "--skip-worktree", "scope/in/delete"]);
      yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
      yield* write("scope/in/edit", "working\n");
      yield* write("scope/out/present", "modified skipped\n");
      yield* write("scope/out/new file", "new outside cone\n");
      yield* write("elsewhere/file", "working outside\n");
      yield* fs.remove(path.join(cwd, "scope/in/delete"));
      const indexPath = path.join(cwd, ".git/index");
      if (indexState.endsWith("missing")) yield* fs.remove(indexPath);
      const originalIndex = yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      for (const turn of [1, 2]) {
        const ref = CheckpointRef.make(`refs/t3/checkpoints/sparse/${turn}`);
        if (turn === 2) {
          yield* write("scope/in/edit", "second\n");
          yield* fs.remove(path.join(cwd, "scope/out/new file"));
          yield* write("scope/out/second", "second addition\n");
        }
        const capture = driver.checkpoints.captureCheckpoint({
          cwd: captureCwd,
          checkpointRef: ref,
        });
        if (indexState === "non-cone-missing") {
          assert.strictEqual((yield* capture.pipe(Effect.flip))._tag, "VcsProcessExitError");
          assert.isFalse(
            yield* driver.checkpoints.hasCheckpointRef({ cwd: captureCwd, checkpointRef: ref }),
          );
          assert.isFalse(yield* fs.exists(indexPath));
          break;
        }
        yield* capture;
        for (const [name, content] of [
          ["scope/out/deep/absent", "original\n"],
          ["scope/out/present", "modified skipped\n"],
          ["scope/in/edit", turn === 1 ? "working\n" : "second\n"],
          ["elsewhere/file", nested ? "original\n" : "working outside\n"],
          [
            turn === 1 ? "scope/out/new file" : "scope/out/second",
            turn === 1 ? "new outside cone\n" : "second addition\n",
          ],
        ]) {
          assert.strictEqual((yield* git(["show", `${ref}:${name}`])).stdout, content);
        }
        const files = (yield* git(["ls-tree", "-rz", "--name-only", ref])).stdout.split("\0");
        assert.notInclude(files, "scope/in/delete");
        if (turn === 2) assert.notInclude(files, "scope/out/new file");
        assert.deepEqual(
          yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null)),
          originalIndex,
        );
        assert.isFalse(yield* fs.exists(path.join(cwd, "scope/out/deep/absent")));
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "elsewhere/file")),
          "working outside\n",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture keeps the legacy path when Git lacks add --sparse", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-legacy-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["sparse-checkout", "set", "--cone", "included"]);
    const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("-h"))
            return Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(129),
              stdout: "usage: git add",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          return liveProcess.run(
            input.args.includes("--sparse")
              ? {
                  ...input,
                  args: input.args.map((arg) =>
                    arg === "--sparse" ? "--unsupported-sparse" : arg,
                  ),
                }
              : input,
          );
        },
      }),
    );
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["normal", "flags", "sparse"] as const)(
  "checkpoint index inspection handles entries beyond the output cap (index=%s)",
  (indexMode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-inspection-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "stable filter=probe\n");
      yield* fs.writeFileString(path.join(cwd, "stable"), "unchanged\n");
      yield* fs.writeFileString(path.join(cwd, "z-skipped"), "original\n");
      yield* fs.makeDirectory(path.join(cwd, "excluded"));
      yield* fs.writeFileString(path.join(cwd, "excluded/file"), "absent\n");
      yield* fs.writeFileString(
        path.join(cwd, ".git/filter.cjs"),
        'require("node:fs").appendFileSync(".git/reads", "read\\n"); process.stdin.pipe(process.stdout);',
      );
      yield* git(["config", "filter.probe.clean", "node .git/filter.cjs"]);
      yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "inspection fixture"]);
      if (indexMode === "flags") yield* git(["update-index", "--skip-worktree", "z-skipped"]);
      if (indexMode === "sparse")
        yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "included"]);
      yield* fs.writeFileString(path.join(cwd, "z-skipped"), "modified\n");
      yield* fs.writeFileString(path.join(cwd, ".git/reads"), "");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            liveProcess.run(
              input.args.includes("ls-files")
                ? {
                    ...input,
                    maxOutputBytes: 8,
                    onStdoutChunk: (chunk) => {
                      for (let i = 0; i < chunk.length; i++)
                        input.onStdoutChunk?.(chunk.subarray(i, i + 1));
                    },
                  }
                : input,
            ),
        }),
      );
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual((yield* git(["show", `${checkpointRef}:z-skipped`])).stdout, "modified\n");
      if (indexMode !== "flags")
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/reads")), "");
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([1_700_000_000, 1_700_000_000.9999])(
  "checkpoint capture preserves same-size edits with racy index timestamps (%s)",
  (timestamp) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-racy-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const filePath = path.join(cwd, "file.txt");
      const indexPath = path.join(cwd, ".git", "index");
      yield* git(["config", "core.trustctime", "false"]);
      yield* fileSystem.writeFileString(filePath, "before\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);
      yield* git(["add", "file.txt"]);
      yield* git(["commit", "-m", "record racy file"]);
      yield* fileSystem.utimes(indexPath, timestamp, timestamp);
      const originalIndex = yield* fileSystem.readFile(indexPath);
      const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
      yield* fileSystem.writeFileString(filePath, "after!\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "after!\n");
      assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
      assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture preserves racy edits made after resetting the index", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-racy-reset-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const racyPath = path.join(cwd, "racy.txt");
    const indexPath = path.join(cwd, ".git", "index");
    const timestamp = 1_700_000_000;
    yield* git(["config", "core.trustctime", "false"]);
    yield* fileSystem.writeFileString(racyPath, "before\n");
    yield* fileSystem.utimes(racyPath, timestamp, timestamp);
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "record racy file"]);
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
    yield* git(["add", "file.txt"]);
    yield* fileSystem.utimes(indexPath, timestamp, timestamp);
    const originalIndex = yield* fileSystem.readFile(indexPath);
    const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
          const result = yield* liveProcess.run(input);
          if (input.args.includes("read-tree") && input.args.includes("--reset")) {
            yield* fileSystem.writeFileString(racyPath, "after!\n").pipe(Effect.orDie);
            yield* fileSystem.utimes(racyPath, timestamp, timestamp).pipe(Effect.orDie);
          }
          return result;
        }),
      }),
    );

    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:racy.txt`])).stdout, "after!\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "staged\n");
    assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
    assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["normal", "flags", "split"] as const).map((indexMode) => ({ nested, indexMode })),
  ),
)(
  "checkpoint index reuse preserves two turns (nested=$nested, index=$indexMode)",
  ({ nested, indexMode }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-turns-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const write = (name: string, contents: string) =>
        fileSystem.writeFileString(path.join(cwd, name), contents);
      yield* fileSystem.makeDirectory(path.join(cwd, "scope"));
      for (const name of [
        "scope/staged",
        "scope/deleted",
        "scope/assumed",
        "scope/skipped",
        "outside",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial scoped files"]);
      yield* write("scope/staged", "staged\n");
      yield* write("scope/new-deleted", "staged then deleted\n");
      yield* write("outside", "staged outside\n");
      yield* git(["add", "."]);
      if (indexMode === "flags") {
        yield* git(["update-index", "--assume-unchanged", "scope/assumed"]);
        yield* git(["update-index", "--skip-worktree", "scope/skipped"]);
      }
      if (indexMode === "split") {
        yield* git(["update-index", "--split-index"]);
      }
      const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped", "outside"]) {
        yield* write(name, "working\n");
      }
      yield* write("scope/new", "first\n");
      yield* fileSystem.remove(path.join(cwd, "scope/deleted"));
      yield* fileSystem.remove(path.join(cwd, "scope/new-deleted"));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      const first = CheckpointRef.make("refs/t3/checkpoints/turns/1");
      const second = CheckpointRef.make("refs/t3/checkpoints/turns/2");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: first });
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped"]) {
        assert.strictEqual((yield* git(["show", `${first}:${name}`])).stdout, "working\n");
      }
      assert.strictEqual(
        (yield* git(["show", `${first}:outside`])).stdout,
        nested ? "original\n" : "working\n",
      );
      const files = (yield* git(["ls-tree", "-r", "--name-only", first])).stdout.split("\n");
      assert.notInclude(files, "scope/deleted");
      assert.notInclude(files, "scope/new-deleted");
      assert.include(files, "scope/new");

      yield* write("scope/staged", "second\n");
      yield* fileSystem.remove(path.join(cwd, "scope/new"));
      yield* write("scope/second", "added in second turn\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: second });
      assert.strictEqual(
        (yield* git(["diff", "--name-only", first, second])).stdout,
        "scope/new\nscope/second\nscope/staged\n",
      );
      assert.strictEqual((yield* git(["show", `${second}:scope/staged`])).stdout, "second\n");
      assert.strictEqual(
        (yield* git(["show", `${second}:scope/second`])).stdout,
        "added in second turn\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["missing", "invalid"] as const)(
  "checkpoint capture falls back when the user index is %s",
  (indexState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-index-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const indexPath = path.join(cwd, ".git", "index");
      if (indexState === "missing") {
        yield* fileSystem.remove(indexPath);
      } else {
        yield* fileSystem.writeFileString(indexPath, "invalid index");
      }

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      if (indexState === "missing") {
        assert.isFalse(yield* fileSystem.exists(indexPath));
      } else {
        assert.strictEqual(yield* fileSystem.readFileString(indexPath), "invalid index");
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const captureRecordingGitCommands = Effect.fn("test.captureRecordingGitCommands")(function* (
  cwd: string,
  checkpointRef: CheckpointRef,
) {
  const liveProcess = yield* VcsProcess.VcsProcess;
  const commands: Array<string | undefined> = [];
  const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) => {
        let index = 0;
        while (input.args[index] === "-C" || input.args[index] === "-c") index += 2;
        commands.push(input.args[index]);
        return liveProcess.run(input);
      },
    }),
  );
  yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
  return commands;
});

it.effect.each(["committed", "unborn"] as const)(
  "checkpoint capture reads the repository with one rev-parse (HEAD=%s)",
  (head) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-processes-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
      if (head === "committed") {
        yield* makeCheckpointFixture(driver, cwd);
      } else {
        yield* git(["init"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
      }

      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef);

      assert.deepStrictEqual(commands, [
        "config",
        "rev-parse",
        ...(head === "committed" ? ["diff-index", "ls-files", "read-tree"] : []),
        "add",
        "write-tree",
        "commit-tree",
        "update-ref",
      ]);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      const [, ...parents] = (yield* git([
        "rev-list",
        "--parents",
        "-n",
        "1",
        checkpointRef,
      ])).stdout
        .trim()
        .split(" ");
      assert.deepStrictEqual(
        parents,
        head === "committed" ? [(yield* git(["rev-parse", "HEAD"])).stdout.trim()] : [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  "nothing",
  "an ignored file",
  "an ignored file by name only",
  "that an ignored file goes",
  "a new mode",
  "a conflict",
] as const)("checkpoint capture saves what a fresh index would with %s staged", (staged) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-staged-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      driver.execute({
        operation: "checkpoint-test",
        cwd,
        args,
        allowNonZeroExit: args[0] === "merge",
        ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
      });
    const write = (name: string, text: string) =>
      fileSystem.writeFileString(path.join(cwd, name), text);
    yield* git(["init", "-b", "main"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* write(".gitignore", "*.log\n");
    yield* write("file.txt", "initial\n");
    yield* write("kept.log", "kept\n");
    yield* git(["add", "-f", "."]);
    yield* git(["commit", "-m", "initial"]);
    if (staged === "a conflict") {
      yield* git(["checkout", "-b", "other"]);
      yield* write("file.txt", "theirs\n");
      yield* git(["commit", "-am", "theirs"]);
      yield* git(["checkout", "main"]);
      yield* write("file.txt", "ours\n");
      yield* git(["commit", "-am", "ours"]);
      yield* git(["merge", "other"]);
    }
    yield* write("extra.log", "extra\n");
    if (staged === "an ignored file") yield* git(["add", "-f", "extra.log"]);
    if (staged === "an ignored file by name only") yield* git(["add", "-N", "-f", "extra.log"]);
    if (staged === "that an ignored file goes") yield* git(["rm", "--cached", "kept.log"]);
    if (staged === "a new mode") yield* git(["update-index", "--chmod=+x", "file.txt"]);
    yield* write("new.txt", "new\n");
    if (staged !== "a conflict") yield* write("file.txt", "edited\n");

    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
    const commands = yield* captureRecordingGitCommands(cwd, checkpointRef);

    const fresh = { GIT_INDEX_FILE: path.join(cwd, ".git", "fresh-index") };
    yield* git(["read-tree", "HEAD"], fresh);
    yield* git(["add", "-A"], fresh);
    assert.strictEqual(
      (yield* git(["rev-parse", `${checkpointRef}^{tree}`])).stdout,
      (yield* git(["write-tree"], fresh)).stdout,
    );
    // Resetting the index is the slow part, so it only happens when there is something to reset.
    assert.strictEqual(commands.includes("read-tree"), staged !== "nothing");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture outside a repository fails with the common dir lookup error", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-no-repo-" });

    const error = yield* captureRecordingGitCommands(
      cwd,
      CheckpointRef.make("refs/t3/checkpoints/test"),
    ).pipe(Effect.flip);

    assert.instanceOf(error, VcsProcessExitError);
    assert.strictEqual(error.operation, "GitVcsDriver.checkpoints.resolveGitCommonDir");
    assert.strictEqual(error.exitCode, 128);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint capture handles a repository path containing a newline",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-new\nline-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef);

      assert.deepStrictEqual(commands, [
        "config",
        "rev-parse",
        "rev-parse",
        "rev-parse",
        "diff-index",
        "ls-files",
        "read-tree",
        "add",
        "write-tree",
        "commit-tree",
        "update-ref",
      ]);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(path.join(cwd, ".git"))).filter((name) =>
          name.startsWith("t3-checkpoint-index-"),
        ),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore leaves files alone that were ignored since the checkpoint", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ignored-since-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      const cwd = nested ? path.join(root, "apps", "my app [1]") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      const write = (file: string, text: string) =>
        fileSystem
          .makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFileString(path.join(cwd, file), text)));
      const read = (file: string) => fileSystem.readFileString(path.join(cwd, file));
      yield* write("code.ts", "before\n");
      yield* write(".env", "EMPTY=\n");
      yield* write("cache/old.txt", "old\n");
      yield* write("cache/gone.txt", "gone\n");
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/ignored-since");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      // The turn hides these files, and the user fills them in.
      yield* write(".gitignore", ".env*\ncache/\n*.key\n");
      yield* write("code.ts", "after\n");
      yield* write("added.ts", "new\n");
      yield* write(".env", "SECRET=1\n");
      yield* write(".env.local", "SECRET=2\n");
      yield* write("deep/er/a *[b]?.key", "SECRET=3\n");
      yield* write("deep/er/plain.txt", "new\n");
      yield* write("cache/old.txt", "newer\n");
      yield* write("cache/new.txt", "new\n");
      yield* fileSystem.remove(path.join(cwd, "cache/gone.txt"));

      for (const _again of [1, 2]) {
        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            fallbackToHead: false,
          }),
        );
        assert.strictEqual(yield* read("code.ts"), "before\n");
        assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added.ts")));
        assert.isFalse(yield* fileSystem.exists(path.join(cwd, ".gitignore")));
        assert.isFalse(yield* fileSystem.exists(path.join(cwd, "deep/er/plain.txt")));
        assert.strictEqual(yield* read(".env"), "SECRET=1\n");
        assert.strictEqual(yield* read(".env.local"), "SECRET=2\n");
        assert.strictEqual(yield* read("deep/er/a *[b]?.key"), "SECRET=3\n");
        assert.strictEqual(yield* read("cache/old.txt"), "newer\n");
        assert.strictEqual(yield* read("cache/new.txt"), "new\n");
        // Deleted since, so there is nothing to lose by bringing it back.
        assert.strictEqual(yield* read("cache/gone.txt"), "gone\n");
        yield* write(".gitignore", ".env*\ncache/\n*.key\n");
        yield* write("code.ts", "after\n");
      }
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a restore keeps links to offline files and folders inside an ignored folder",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ignored-link-" });
      const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const cache = path.join(cwd, "cache");
      yield* fs.makeDirectory(path.join(cache, "data"), { recursive: true });
      yield* fs.writeFileString(path.join(cache, "data", "value"), "before\n");
      yield* fs.writeFileString(path.join(cache, "model"), "before\n");
      yield* fs.writeFileString(path.join(cache, "gone"), "gone\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.remove(cache, { recursive: true });
      yield* fs.makeDirectory(cache);
      yield* fs.writeFileString(path.join(cwd, ".gitignore"), "cache/\n");
      yield* fs.symlink("../offline/model", path.join(cache, "model"));
      yield* fs.symlink("../offline/data", path.join(cache, "data"));

      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.strictEqual(yield* fs.readLink(path.join(cache, "model")), "../offline/model");
      assert.strictEqual(yield* fs.readLink(path.join(cache, "data")), "../offline/data");
      assert.strictEqual(yield* fs.readFileString(path.join(cache, "gone")), "gone\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore keeps an ignored file that took a folder's place", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-for-folder-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const data = path.join(cwd, "data");
    yield* fs.makeDirectory(data);
    yield* fs.writeFileString(path.join(data, "value"), "before\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "Folder"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* git(["rm", "-r", "data"]);
    yield* fs.writeFileString(path.join(cwd, ".gitignore"), "data\n");
    yield* fs.writeFileString(data, "only copy\n");
    yield* git(["add", ".gitignore"]);
    yield* git(["commit", "-m", "Replace folder with ignored file"]);
    yield* fs.writeFileString(path.join(cwd, "file.txt"), "after\n");

    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(yield* fs.readFileString(data), "only copy\n");
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, "file.txt")), "unstaged\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore keeps an ignored file in a folder that took a file's place", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-folder-for-file-" });
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    const at = (file: string) => path.join(cwd, file);
    yield* fileSystem.writeFileString(at(".gitignore"), "*.key\n");
    for (const file of ["config", "code"]) yield* fileSystem.writeFileString(at(file), "before\n");
    yield* runGit(cwd, ["add", "."]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/folder-for-file");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    for (const file of ["config/deep/a.key", "code/new.ts"]) {
      yield* fileSystem.remove(at(file.split("/")[0]!));
      yield* fileSystem.makeDirectory(path.dirname(at(file)), { recursive: true });
      yield* fileSystem.writeFileString(at(file), "after\n");
    }
    yield* fileSystem.writeFileString(at("config/new.ts"), "after\n");
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );
    assert.strictEqual(yield* fileSystem.readFileString(at("config/deep/a.key")), "after\n");
    assert.isFalse(yield* fileSystem.exists(at("config/new.ts")));
    assert.strictEqual(yield* fileSystem.readFileString(at("code")), "before\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "a restore leaves folders that Git may not open",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-closed-folder-" });
      yield* runGit(root, ["init"]);
      const cwd = path.join(root, "app");
      const at = (file: string) => path.join(cwd, file);
      // A database in a container owns its folder, and no checkpoint can hold it.
      const closed = [at("pg data"), at("data/café")];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(closed, (folder) => fileSystem.chmod(folder, 0o755).pipe(Effect.ignore)),
      );
      for (const folder of closed) {
        yield* fileSystem.makeDirectory(folder, { recursive: true });
        yield* fileSystem.writeFileString(path.join(folder, "table"), "rows");
        yield* fileSystem.chmod(folder, 0o000);
      }
      yield* fileSystem.writeFileString(at("code.ts"), "before\n");
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/closed-folder");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const restore = driver.checkpoints.restoreCheckpoint({
        cwd,
        checkpointRef,
        fallbackToHead: false,
      });

      yield* fileSystem.writeFileString(at("code.ts"), "after\n");
      yield* fileSystem.writeFileString(at("data/new.ts"), "after\n");
      assert.isTrue(yield* restore);
      assert.strictEqual(yield* fileSystem.readFileString(at("code.ts")), "before\n");
      assert.isFalse(yield* fileSystem.exists(at("data/new.ts")));

      // Files that could be read but not removed still fail the restore.
      yield* fileSystem.makeDirectory(at("fixed"));
      yield* fileSystem.writeFileString(at("fixed/new.ts"), "after\n");
      yield* fileSystem.chmod(at("fixed"), 0o555);
      closed.push(at("fixed"));
      assert.strictEqual((yield* Effect.flip(restore))._tag, "VcsProcessExitError");

      for (const folder of closed.slice(0, 2)) {
        yield* fileSystem.chmod(folder, 0o755);
        assert.strictEqual(yield* fileSystem.readFileString(path.join(folder, "table")), "rows");
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("tells the checkpoints of another folder from those of a renamed or remade one", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-folder-" });
    const project = path.join(root, "my projéct");
    const worktree = path.join(root, "wt");
    yield* fileSystem.makeDirectory(project);
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
    yield* runGit(project, ["init"]);
    yield* runGit(project, [...identity, "commit", "--allow-empty", "-m", "start"]);
    const addWorktree = runGit(project, ["worktree", "add", "--detach", worktree]);
    yield* addWorktree;
    const ofProject = CheckpointRef.make("refs/t3/checkpoints/of-project");
    const ofWorktree = CheckpointRef.make("refs/t3/checkpoints/of-worktree");
    yield* driver.checkpoints.captureCheckpoint({ cwd: project, checkpointRef: ofProject });
    yield* driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef: ofWorktree });
    const fromAnother = (cwd: string, checkpointRef: CheckpointRef) =>
      driver.checkpoints.fromAnotherFolder({ cwd, checkpointRef });

    assert.isFalse(yield* fromAnother(project, ofProject));
    assert.isTrue(yield* fromAnother(project, ofWorktree));
    assert.isTrue(yield* fromAnother(worktree, ofProject));

    const renamed = path.join(root, "renamed");
    yield* fileSystem.rename(project, renamed);
    assert.isFalse(yield* fromAnother(renamed, ofProject));
    yield* fileSystem.rename(renamed, project);
    yield* runGit(project, ["worktree", "remove", "--force", worktree]);
    yield* addWorktree;
    assert.isFalse(yield* fromAnother(worktree, ofWorktree));

    // Missing, or made before checkpoints said where they are from.
    const old = CheckpointRef.make("refs/t3/checkpoints/old");
    assert.isFalse(yield* fromAnother(worktree, old));
    yield* runGit(project, ["update-ref", old, "HEAD"]);
    assert.isFalse(yield* fromAnother(worktree, old));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores files during a merge that stopped at a conflict", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-restore-" });
    yield* runGit(root, ["init"]);
    yield* runGit(root, ["config", "user.email", "test@test.com"]);
    yield* runGit(root, ["config", "user.name", "Test"]);
    const cwd = path.join(root, "my app [1]");
    yield* fileSystem.makeDirectory(cwd);
    const commit = (texts: Record<string, string>, message: string) =>
      Effect.forEach(Object.entries(texts), ([file, text]) =>
        fileSystem.writeFileString(path.join(cwd, file), text),
      ).pipe(
        Effect.andThen(runGit(cwd, ["add", "."])),
        Effect.andThen(runGit(cwd, ["commit", "-m", message])),
      );
    yield* commit({ "code.ts": "before\n" }, "initial");
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/merge");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    // Both sides change one file and add another.
    yield* runGit(cwd, ["checkout", "-b", "side"]);
    yield* commit({ "code.ts": "side\n", "new [1].ts": "side\n" }, "side");
    yield* runGit(cwd, ["checkout", "main"]);
    yield* commit({ "code.ts": "main\n", "new [1].ts": "main\n" }, "main");
    yield* runGit(cwd, ["merge", "side"]).pipe(Effect.flip);

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "code.ts")), "before\n");
    assert.isFalse(yield* fileSystem.exists(path.join(cwd, "new [1].ts")));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore ends a merge begun since the checkpoint, never an older one", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const linked of [false, true]) {
      const main = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-quit-" });
      yield* runGit(main, ["init"]);
      yield* runGit(main, ["config", "user.email", "test@test.com"]);
      yield* runGit(main, ["config", "user.name", "Test"]);
      yield* runGit(main, ["commit", "--allow-empty", "-m", "initial"]);
      const cwd = linked ? path.join(main, "linked") : main;
      if (linked) yield* runGit(main, ["worktree", "add", "-b", "work", cwd]);
      const write = (file: string, text: string) =>
        fileSystem.writeFileString(path.join(cwd, file), text);
      const commitAll = (message: string) =>
        runGit(cwd, ["add", "."]).pipe(Effect.andThen(runGit(cwd, ["commit", "-m", message])));
      yield* write("code.ts", "before\n");
      yield* write("library.ts", "before\n");
      yield* commitAll("both files");
      yield* TestClock.setTime(2_000_000_000_000);
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/merge-quit");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* runGit(cwd, ["checkout", "-b", "upstream"]);
      yield* write("code.ts", "upstream\n");
      yield* write("library.ts", "upstream\n");
      yield* commitAll("upstream");
      yield* runGit(cwd, ["checkout", "-"]);
      yield* write("code.ts", "own\n");
      yield* commitAll("own");
      yield* runGit(cwd, ["merge", "upstream"]).pipe(Effect.flip);

      // Taken while the merge is open, so restoring it leaves the merge open.
      const during = CheckpointRef.make("refs/t3/checkpoints/merge-open");
      // Keep the two checkpoints and the merge within one second, even on slow disks.
      yield* TestClock.adjust("500 millis");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: during });
      const mergeHead = path.join(main, linked ? ".git/worktrees/linked" : ".git", "MERGE_HEAD");
      yield* fileSystem.utimes(mergeHead, 2_000_000_000.25, 2_000_000_000.25);
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: during });
      assert.isTrue(yield* fileSystem.exists(mergeHead));

      yield* fileSystem.utimes(mergeHead, 1, 1);
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: during });
      assert.isTrue(yield* fileSystem.exists(mergeHead));

      yield* fileSystem.utimes(mergeHead, 2_000_000_000.25, 2_000_000_000.25);
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef });
      // The next commit is one of its own, and the merge still brings the other side's work.
      yield* write("next.ts", "next\n");
      yield* commitAll("next");
      yield* runGit(cwd, ["merge", "-X", "theirs", "upstream", "-m", "again"]);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "library.ts")),
        "upstream\n",
      );
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a rewind before the first commit leaves restored notes untracked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initial-restore-" });
    yield* runGit(root, ["init"]);
    const cwd = path.join(root, "app");
    yield* fs.makeDirectory(cwd);
    const note = path.join(cwd, "notes");
    yield* fs.writeFileString(note, "draft\n");
    yield* fs.writeFileString(path.join(root, "outside"), "staged\n");
    yield* runGit(root, ["add", "outside"]);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/initial");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fs.writeFileString(note, "edited\n");
    yield* runGit(cwd, ["add", "notes"]);
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(yield* fs.readFileString(note), "draft\n");
    const status = yield* driver.execute({
      operation: "test",
      cwd: root,
      args: ["status", "--porcelain", "-uall"],
    });
    assert.strictEqual(status.stdout, "A  outside\n?? app/notes\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore keeps files staged past .gitignore, which no checkpoint holds", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const committed of [true, false]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-staged-ignored-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      const cwd = path.join(root, "app");
      yield* fileSystem.makeDirectory(cwd);
      const write = (file: string, text: string) =>
        fileSystem.writeFileString(path.join(cwd, file), text);
      const read = (file: string) => fileSystem.readFileString(path.join(cwd, file));
      yield* write("code.ts", "before\n");
      yield* write("untracked-since.key", "old\n");
      yield* runGit(cwd, ["add", "."]);
      if (committed) yield* runGit(cwd, ["commit", "-m", "initial"]);
      // Git reads a name with a leading ":!" as an instruction.
      yield* write(".gitignore", "*.key\n");
      yield* write("forced [1].key", "SECRET=1\n");
      yield* write(":!forced.key", "SECRET=2\n");
      yield* write(":!plain.key", "SECRET=3\n");
      yield* runGit(cwd, ["add", "-f", "--", "forced [1].key", ":(literal):!forced.key"]);
      yield* runGit(cwd, ["rm", "--cached", "-f", "untracked-since.key"]);
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/staged-ignored");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* write("code.ts", "after\n");
      yield* write("untracked-since.key", "new\n");
      yield* write("added.ts", "new\n");
      yield* runGit(cwd, ["add", "added.ts"]);
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );
      assert.strictEqual(yield* read("code.ts"), "before\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added.ts")));
      assert.strictEqual(yield* read("forced [1].key"), "SECRET=1\n");
      assert.strictEqual(yield* read(":!forced.key"), "SECRET=2\n");
      assert.strictEqual(yield* read(":!plain.key"), "SECRET=3\n");
      assert.strictEqual(yield* read("untracked-since.key"), "new\n");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { folder: ".", override: "none" },
  { folder: "pkg", override: "none" },
  { folder: "pkg", override: "untracked" },
  { folder: "pkg", override: "ignored" },
])(
  "a restore in $folder keeps local files exposed by a changed ignore rule (override $override)",
  ({ folder, override }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const root = yield* fs.makeTempDirectoryScoped();
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
      const cwd = path.join(root, folder);
      yield* fs.makeDirectory(cwd, { recursive: true });
      const rules = path.join(root, ".gitignore");
      const exclusions = override === "ignored" ? "*.local\npkg/.gitignore\n" : "*.local\n";
      yield* fs.writeFileString(rules, exclusions);
      yield* fs.writeFileString(path.join(cwd, "tracked.local"), "original\n");
      yield* git(["add", "-f", "."]);
      yield* git(["commit", "-qm", "ignore local files"]);
      const local = path.join(cwd, "user [1].local");
      yield* fs.writeFileString(local, "mine\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      if (override !== "none")
        yield* fs.writeFileString(path.join(cwd, ".gitignore"), "!*.local\n");
      else yield* fs.writeFileString(rules, "build/\n");
      yield* fs.writeFileString(path.join(cwd, "tracked.local"), "edited\n");
      yield* fs.writeFileString(path.join(cwd, "added.txt"), "new\n");
      yield* git(["add", "-A"]);
      if (override === "untracked") yield* git(["reset", "--", "pkg/.gitignore"]);
      for (const _attempt of [1, 2]) {
        assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
        assert.strictEqual(yield* fs.readFileString(local), "mine\n");
        assert.strictEqual(yield* fs.readFileString(path.join(cwd, "tracked.local")), "original\n");
        assert.isFalse(yield* fs.exists(path.join(cwd, "added.txt")));
        assert.strictEqual(
          yield* fs.readFileString(rules),
          folder === "." || override !== "none" ? exclusions : "build/\n",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore that Git cannot finish leaves nothing staged", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-cut-short-" });
    // Git exits with 1 when it may not remove a file, as in a folder of another user.
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          input.args.includes("clean")
            ? Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(1),
                stdout: "",
                stderr: "warning: failed to remove locked/file: Permission denied",
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : liveProcess.run(input),
      }),
    );
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["reset", "--quiet"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fileSystem.writeFileString(`${cwd}/file.txt`, "later\n");

    const failure = yield* driver.checkpoints
      .restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false })
      .pipe(Effect.flip);

    assert.include(failure.message, "failed to remove");
    assert.strictEqual(yield* fileSystem.readFileString(`${cwd}/file.txt`), "unstaged\n");
    assert.strictEqual((yield* git(["diff", "--cached", "--name-only"])).stdout, "");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore leaves the work inside a submodule alone, whatever Git settings are set", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-submodule-" });
    const cwd = `${root}/project`;
    for (const folder of [`${root}/library`, cwd]) {
      yield* fileSystem.makeDirectory(folder);
      yield* runGit(folder, ["init"]);
      yield* runGit(folder, ["config", "user.email", "test@test.com"]);
      yield* runGit(folder, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(`${folder}/file.txt`, "one\n");
      yield* runGit(folder, ["add", "."]);
      yield* runGit(folder, ["commit", "-m", "initial"]);
    }
    yield* runGit(cwd, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      `${root}/library`,
      "library",
    ]);
    yield* runGit(cwd, ["commit", "-m", "library"]);
    yield* runGit(cwd, ["config", "submodule.recurse", "true"]);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/submodule");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    yield* fileSystem.writeFileString(`${cwd}/file.txt`, "two\n");
    yield* fileSystem.writeFileString(`${cwd}/library/file.txt`, "unsaved work\n");
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );
    assert.strictEqual(yield* fileSystem.readFileString(`${cwd}/file.txt`), "one\n");
    assert.strictEqual(
      yield* fileSystem.readFileString(`${cwd}/library/file.txt`),
      "unsaved work\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "a restore brings back files Git was told to overlook, and Git still overlooks them",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-marked-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const write = (file: string, text: string) =>
        fileSystem.writeFileString(path.join(cwd, file), text);
      const read = (file: string) => fileSystem.readFileString(path.join(cwd, file));
      const files = ["assumed.txt", "file.txt", "skipped.txt", "skipped-same.txt"];
      yield* Effect.forEach(files, (file) => write(file, "committed\n"));
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "settings"]);
      yield* git(["update-index", "--assume-unchanged", "assumed.txt"]);
      yield* git(["update-index", "--skip-worktree", "skipped.txt", "skipped-same.txt"]);
      yield* write("assumed.txt", "my own\n");
      yield* write("skipped.txt", "my own\n");
      const marks = (yield* git(["ls-files", "-v"])).stdout;
      assert.include(marks, "S skipped.txt");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* Effect.forEach(files, (file) => write(file, "a turn's\n"));
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef });

      assert.deepEqual(yield* Effect.forEach(files, read), [
        "my own\n",
        "committed\n",
        "my own\n",
        "committed\n",
      ]);
      assert.strictEqual((yield* git(["ls-files", "-v"])).stdout, marks);
      assert.strictEqual((yield* git(["status", "--porcelain"])).stdout, "");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a rewind works in a sparse checkout that leaves out every file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-no-files-" });
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["reset", "--hard"]);
    yield* git(["sparse-checkout", "set", "--no-cone", "/nothing/"]);
    const empty = CheckpointRef.make("refs/t3/checkpoints/no-files/empty");
    const noted = CheckpointRef.make("refs/t3/checkpoints/no-files/noted");
    const note = path.join(cwd, "note.md");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: empty });
    yield* fileSystem.writeFileString(note, "a plan\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: noted });

    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: empty }));
    assert.isFalse(yield* fileSystem.exists(note));
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: noted }));
    assert.strictEqual(yield* fileSystem.readFileString(note), "a plan\n");
    assert.isFalse(yield* fileSystem.exists(path.join(cwd, "file.txt")));
    assert.strictEqual((yield* git(["status", "--porcelain"])).stdout, "?? note.md\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a checkpoint is made and rewound where Git may not change line ends", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-crlf-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["reset", "--hard"]);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitattributes"), "*.txt text\n");
    yield* git(["config", "core.safecrlf", "true"]);
    const file = path.join(cwd, "from-windows.txt");
    yield* fileSystem.writeFileString(file, "one\r\ntwo\n");

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "changed\n");
    yield* fileSystem.remove(file);
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "file.txt")), "initial\n");
    assert.strictEqual(yield* fileSystem.readFileString(file), "one\ntwo\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a diff keeps its blank lines when Git is set to diff.suppressBlankEmpty", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-diff-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "diff.suppressBlankEmpty", "true"]);
    const file = path.join(cwd, "file.txt");
    yield* fileSystem.writeFileString(file, "one\n\ntwo\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fileSystem.writeFileString(file, "one\n\n2\n");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/after");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    const patch = yield* driver.checkpoints.diffCheckpoints({
      cwd,
      fromCheckpointRef: checkpointRef,
      toCheckpointRef,
      fallbackFromToHead: false,
      ignoreWhitespace: false,
    });
    assert.include(patch, "\n one\n \n-two\n+2\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores empty checkpoints without changing paths outside the workspace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-empty-checkpoint-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "original\n");
        yield* runGit(root, ["add", "."]);
      }
      yield* runGit(root, ["commit", "--allow-empty", "-m", "initial"]);
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/empty");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "changed\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      for (const staged of [false, true]) {
        const addedPath = path.join(cwd, "added.txt");
        yield* fileSystem.writeFileString(addedPath, "new\n");
        if (staged) yield* runGit(cwd, ["add", "added.txt"]);
        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            fallbackToHead: false,
          }),
        );
        assert.isTrue(yield* fileSystem.exists(cwd));
        assert.isFalse(yield* fileSystem.exists(addedPath));
      }
      yield* fileSystem.writeFileString(
        path.join(root, ".git", "info", "exclude"),
        "ignored.txt\n",
      );
      yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "keep\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "untracked"));
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "file.txt"), "remove\n");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "ignored.txt")), "keep\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "untracked")));
      if (nested) {
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(root, "outside.txt")),
          "changed\n",
        );
        const staged = yield* driver.execute({
          operation: "test",
          cwd: root,
          args: ["diff", "--cached", "--name-only"],
        });
        assert.strictEqual(staged.stdout.trim(), "outside.txt");
      }
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver forwards execute env to the VCS process", () => {
  let observedEnv: NodeJS.ProcessEnv | undefined;
  let observedAppendTruncationMarker: boolean | undefined;
  let observedOutputMode: VcsProcess.VcsProcessInput["outputMode"];

  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* driver.execute({
      operation: "GitVcsDriver.test.env",
      cwd: "/repo",
      args: ["status"],
      env: {
        GIT_INDEX_FILE: "/tmp/t3-index",
      },
      appendTruncationMarker: true,
      outputMode: "error",
    });

    assert.deepStrictEqual(observedEnv, {
      GIT_INDEX_FILE: "/tmp/t3-index",
    });
    assert.strictEqual(observedAppendTruncationMarker, true);
    assert.strictEqual(observedOutputMode, "error");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.sync(() => {
              observedEnv = input.env;
              observedAppendTruncationMarker = input.appendTruncationMarker;
              observedOutputMode = input.outputMode;
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }),
        }),
      ),
    ),
  );
});

it.effect("GitVcsDriver flushes checkpoint objects and refs to disk before publishing them", () => {
  const observedArgs: ReadonlyArray<string>[] = [];

  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* driver.checkpoints.captureCheckpoint({
      cwd: "/repo",
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread/turn/1"),
    });

    const writeCommands = ["add", "write-tree", "commit-tree", "update-ref"];
    const writes = observedArgs.filter((args) =>
      writeCommands.some((command) => args.includes(command)),
    );
    assert.strictEqual(writes.length, 4);
    for (const args of writes) {
      const command = args.findIndex((arg) => writeCommands.includes(arg));
      for (const setting of ["core.fsync=objects,reference", "core.fsyncMethod=fsync"]) {
        const index = args.indexOf(setting);
        assert.strictEqual(args[index - 1], "-c", args.join(" "));
        assert.isBelow(index, command);
      }
    }
    assert.deepStrictEqual(observedArgs.at(-1), [
      "-C",
      "/repo",
      "-c",
      "core.fsync=objects,reference",
      "-c",
      "core.fsyncMethod=fsync",
      "-c",
      "core.hooksPath=/dev/null",
      "update-ref",
      "--no-deref",
      "refs/t3/checkpoints/thread/turn/1",
      "commit0000",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.sync(() => {
              observedArgs.push(input.args);
              const stdout = input.args.includes("write-tree")
                ? "tree0000\n"
                : input.args.includes("commit-tree")
                  ? "commit0000\n"
                  : input.args.includes("--git-common-dir")
                    ? ".git\n"
                    : "";
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }),
        }),
      ),
    ),
  );
});

it.effect("writes every ref of a shared checkpoint in one step, or none of them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-shared-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\n");
    yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "ignored\n");
    yield* fileSystem.writeFileString(path.join(cwd, "new.txt"), "new\n");
    const refs = ["one", "two", "three"].map((name) =>
      CheckpointRef.make(`refs/t3/checkpoints/shared/${name}`),
    );
    const [first, ...additionalRefs] = refs;
    const { checkpoints } = driver;
    assert.deepStrictEqual(
      yield* checkpoints.missingCheckpointRefs({ cwd, checkpointRefs: refs }),
      refs,
    );

    // One ref that cannot be written keeps all of them unwritten.
    const blocking = `${refs[1]}/blocks-its-parent`;
    yield* git(["update-ref", blocking, "HEAD"]);
    const failed = yield* Effect.exit(
      checkpoints.captureCheckpoint({ cwd, checkpointRef: first!, additionalRefs }),
    );
    assert.isTrue(Exit.isFailure(failed));
    assert.deepStrictEqual(
      yield* checkpoints.missingCheckpointRefs({ cwd, checkpointRefs: refs }),
      refs,
    );
    yield* git(["update-ref", "-d", blocking]);

    yield* checkpoints.captureCheckpoint({ cwd, checkpointRef: first!, additionalRefs });
    // The same files as a checkpoint of its own: ignored ones stay out.
    yield* checkpoints.captureCheckpoint({ cwd, checkpointRef });
    const treeOf = (ref: CheckpointRef) =>
      git(["rev-parse", `${ref}^{tree}`]).pipe(Effect.map(({ stdout }) => stdout.trim()));
    const own = yield* treeOf(checkpointRef);
    for (const ref of refs) assert.strictEqual(yield* treeOf(ref), own);
    const files = (yield* git(["ls-tree", "-r", "--name-only", refs[2]!])).stdout;
    assert.include(files, "new.txt");
    assert.notInclude(files, "ignored.txt");
    const unknown = CheckpointRef.make("refs/t3/checkpoints/shared/unknown");
    assert.deepStrictEqual(
      yield* checkpoints.missingCheckpointRefs({
        cwd,
        checkpointRefs: [refs[0]!, unknown, refs[2]!],
      }),
      [unknown],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitCaptureContract)),
);

it.effect("a restore keeps files intact across case-only renames of files and folders", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-case-" });
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* fs.writeFileString(path.join(cwd, ".gitignore"), "*.ign\n");
    yield* fs.writeFileString(path.join(cwd, "Foo.txt"), "foo-v1\n");
    yield* fs.writeFileString(path.join(cwd, "Bar.txt"), "bar-v1\n");
    yield* fs.writeFileString(path.join(cwd, "Round.txt"), "round-v1\n");
    yield* fs.makeDirectory(path.join(cwd, "Dir/Sub"), { recursive: true });
    yield* fs.writeFileString(path.join(cwd, "Dir/Sub/Leaf.txt"), "leaf-v1\n");
    yield* runGit(cwd, ["add", "."]);
    yield* runGit(cwd, ["commit", "-m", "v1"]);
    yield* fs.writeFileString(path.join(cwd, "Dir/keep.ign"), "ignored\n");

    const ref = CheckpointRef.make("refs/t3/checkpoints/before-case-renames");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref });

    // Several case-only renames, a folder case-only rename, and a rename there and back.
    yield* runGit(cwd, ["mv", "Foo.txt", "foo.txt"]);
    yield* fs.writeFileString(path.join(cwd, "foo.txt"), "foo-v2\n");
    yield* runGit(cwd, ["mv", "Bar.txt", "bar.txt"]);
    yield* fs.writeFileString(path.join(cwd, "bar.txt"), "bar-v2\n");
    yield* runGit(cwd, ["mv", "Round.txt", "round.txt"]);
    yield* runGit(cwd, ["mv", "round.txt", "Round.txt"]);
    yield* fs.writeFileString(path.join(cwd, "Round.txt"), "round-v2\n");
    // On a case-sensitive disk Dir/Sub is not the destination directory.
    yield* fs.makeDirectory(path.join(cwd, "dir/sub"), { recursive: true });
    yield* runGit(cwd, ["mv", "Dir/Sub/Leaf.txt", "dir/sub/Leaf.txt"]);
    yield* fs.writeFileString(path.join(cwd, "dir/sub/Leaf.txt"), "leaf-v2\n");

    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: ref }));
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, "Foo.txt")), "foo-v1\n");
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, "Bar.txt")), "bar-v1\n");
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, "Round.txt")), "round-v1\n");
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, "Dir/Sub/Leaf.txt")), "leaf-v1\n");
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, "Dir/keep.ign")), "ignored\n");
    const entries = yield* fs.readDirectory(cwd);
    assert.include(entries, "Foo.txt");
    assert.include(entries, "Bar.txt");
    assert.include(entries, "Round.txt");
    const status = yield* driver.execute({
      operation: "test",
      cwd,
      args: ["status", "--porcelain"],
    });
    assert.strictEqual(status.stdout, "");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);
