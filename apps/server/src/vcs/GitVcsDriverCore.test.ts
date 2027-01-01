// @effect-diagnostics nodeBuiltinImport:off - realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { preparedRepos } from "@t3tools/shared/testing/preparedRepos";
import { assert, it, describe } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  type ReviewDiffFileStat,
  ReviewDiffPreviewInput,
  type ReviewDiffFileContentsInput,
  type ReviewDiffPreviewResult,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import { unfinishedWorkMarks } from "../git/unfinishedGitWork.ts";
import { showSignatures } from "../testUtils/signedCommits.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";
import { removeScratchFolder } from "../workspace/folderRemoval.ts";
import { gitCommandDuration } from "../observability/Metrics.ts";
import {
  classifyGitFailure,
  gitFailureDetail,
  makeGitVcsDriverCore,
  parseGitCheckoutProgressLine,
  splitNullSeparatedGitStdoutPaths,
  windowsLongPathConfigEnv,
} from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const encodeGitCommandError = Schema.encodeEffect(Schema.fromJsonString(GitCommandError));
const decodeReviewDiffPreviewInput = Schema.decodeEffect(ReviewDiffPreviewInput);

/** What a read of one file says. Its patch names the kind of change itself. */
const countsOnly = ({ status: _status, ...counts }: ReviewDiffFileStat) => counts;

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(NodeServices.layer),
);

const makeNonRepositoryHandle = () =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.encodeText(Stream.make("fatal: not a git repository")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeSuccessfulHandle = (stdout: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });

const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

const makeReviewDiffFileContentsInput = (
  cwd: string,
  overrides: Partial<Omit<ReviewDiffFileContentsInput, "cwd">> = {},
): ReviewDiffFileContentsInput => ({
  cwd,
  sourceKind: "working-tree",
  changeType: "change",
  baseRef: "HEAD",
  headRef: null,
  oldPath: "README.md",
  newPath: "README.md",
  ...overrides,
});

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const initRepoWithCommit = preparedRepos((cwd) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.initRepo({ cwd });
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
    const initialBranch = yield* git(cwd, ["branch", "--show-current"]);
    return { initialBranch };
  }),
);

const initBareRepo = preparedRepos((cwd) => git(cwd, ["init", "--bare"]));

/** `initRepoWithCommit` with its branch pushed to a bare `origin` in the second folder. */
const initPublishedRepo = preparedRepos((cwd, remote) =>
  Effect.gen(function* () {
    const repo = yield* initRepoWithCommit(cwd);
    yield* initBareRepo(remote!);
    yield* git(cwd, ["remote", "add", "origin", remote!]);
    yield* git(cwd, ["push", "-u", "origin", repo.initialBranch]);
    return repo;
  }),
);

it.effect("bounds Git bursts across drivers without timing out queued commands", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const starts = yield* Queue.unbounded<number>();
    let active = 0;
    let peak = 0;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          peak = Math.max(peak, ++active);
          yield* Queue.offer(starts, active);
          return ChildProcessSpawner.makeHandle({
            ...makeSuccessfulHandle("ok"),
            exitCode: Deferred.await(gate).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          });
        }),
        () => Effect.sync(() => active--),
      ),
    );
    const drivers = yield* Effect.all(
      Array.from({ length: 16 }, () =>
        makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
    const burst = yield* Effect.forEach(
      drivers,
      (driver, index) =>
        driver.execute({
          operation: "test.gitBurst",
          cwd: "/repo",
          args: ["rev-parse", "HEAD"],
          ...(index < 4 ? {} : { timeoutMs: index < 8 ? 30_000 : 1_000 }),
        }),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Queue.size(starts), 8);
    assert.equal(peak, 8);
    yield* Deferred.succeed(gate, undefined);
    const results = yield* Fiber.join(burst);
    assert.equal(results.length, 16);
    assert.isTrue(results.every((result) => result.stdout === "ok" && result.exitCode === 0));
    assert.equal(peak, 8);
    assert.equal(active, 0);
    const duration = yield* Metric.value(
      Metric.withAttributes(gitCommandDuration, [["operation", "test.gitBurst"]]),
    );
    assert.equal(duration.count, 16);
    assert.equal(duration.sum, 16_000);
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect.each([{ timeoutMs: null }, { timeoutMs: 30_001 }])(
  "keeps all Git slots available with a pending command whose timeout is $timeoutMs",
  ({ timeoutMs }) =>
    Effect.gen(function* () {
      const slowGate = yield* Deferred.make<void>();
      const fastGate = yield* Deferred.make<void>();
      const starts = yield* Queue.unbounded<void>();
      let active = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            active++;
            yield* Queue.offer(starts, undefined);
            const gate =
              ChildProcess.isStandardCommand(command) && command.args[0] === "push"
                ? slowGate
                : fastGate;
            return ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle("ok"),
              exitCode: Deferred.await(gate).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
          () => Effect.sync(() => active--),
        ),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const slow = yield* driver
        .execute({ operation: "test.slowGit", cwd: "/repo", args: ["push"], timeoutMs })
        .pipe(Effect.forkChild);
      yield* Queue.take(starts);
      const burst = yield* Effect.all(
        Array.from({ length: 8 }, () =>
          driver.execute({ operation: "test.fastGit", cwd: "/repo", args: ["status"] }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("0 seconds");
      assert.equal(yield* Queue.size(starts), 8);
      assert.equal(active, 9);
      yield* Deferred.succeed(fastGate, undefined);
      assert.equal((yield* Fiber.join(burst)).length, 8);
      assert.equal(active, 1);
      yield* Deferred.succeed(slowGate, undefined);
      assert.equal((yield* Fiber.join(slow)).stdout, "ok");
      assert.equal(active, 0);
    }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect.each(["root", "nested", "worktree"] as const)(
  "skips clean filters while the %s index is locked and resumes after unlock",
  (location) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeTmpDir();
      yield* initRepoWithCommit(repository);
      const cwd = location === "worktree" ? yield* makeTmpDir() : repository;
      if (location === "worktree") {
        yield* git(repository, ["worktree", "add", "--detach", cwd]);
      }
      yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .filter-runs; cat"]);
      yield* writeTextFile(cwd, ".gitattributes", "asset.bin filter=probe\n");
      yield* writeTextFile(cwd, ".gitignore", ".filter-runs\n");
      yield* writeTextFile(cwd, "asset.bin", "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "filtered asset"]);
      NodeFS.utimesSync(path.join(cwd, "asset.bin"), 1, 1);
      const runsPath = path.join(cwd, ".filter-runs");
      yield* fs.remove(runsPath, { force: true });
      const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      yield* fs.writeFileString(lockPath, "");
      const statusCwd = location === "nested" ? path.join(cwd, "nested") : cwd;
      yield* fs.makeDirectory(statusCwd, { recursive: true });

      for (let poll = 0; poll < 3; poll++) {
        const result = yield* driver.statusDetailsLocal(statusCwd).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) assert.include(result.failure.detail, "Another Git command");
      }
      assert.isFalse(yield* fs.exists(runsPath));
      assert.isTrue(yield* fs.exists(lockPath));

      yield* fs.remove(lockPath);
      const status = yield* driver.statusDetailsLocal(statusCwd);
      assert.isFalse(status.hasWorkingTreeChanges);
      assert.include(yield* fs.readFileString(runsPath), "clean");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("uses stable diagnostics for every parsed non-repository command", () => {
  const commands: Array<{ readonly args: ReadonlyArray<string>; readonly lcAll?: string }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) {
        return assert.fail("expected a standard Git command");
      }
      commands.push({
        args: command.args,
        ...(command.options.env?.LC_ALL ? { lcAll: command.options.env.LC_ALL } : {}),
      });
      return makeNonRepositoryHandle();
    }),
  );
  const layerNodeServices = Layer.merge(
    NodeServices.layer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const layer = GitVcsDriver.layer.pipe(
    Layer.provide(layerServerConfig),
    Layer.provideMerge(layerNodeServices),
  );

  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = "/repo";

    yield* driver.statusDetailsLocal(cwd);
    yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
    yield* driver.listRefs({ cwd });

    assert.deepStrictEqual(commands, [
      {
        args: [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "index",
          ...unfinishedWorkMarks.pathArgs,
        ],
        lcAll: "C",
      },
      // Once per folder, and only its "true" is read, never a message.
      { args: ["config", "--type=bool", "--get", "core.fsmonitor"] },
      { args: ["status", "--porcelain=2", "--branch", "-z"], lcAll: "C" },
      { args: ["rev-parse", "--symbolic-full-name", "HEAD", "@{upstream}", "--"], lcAll: "C" },
      { args: ["rev-parse", "--git-common-dir"], lcAll: "C" },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("invalidates origin remote cache when a driver mutation adds origin", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* makeTmpDir();
    const remote = yield* makeTmpDir("git-vcs-driver-remote-");
    yield* initRepoWithCommit(cwd);
    yield* initBareRepo(remote);

    const before = yield* driver.statusDetailsLocal(cwd);
    assert.equal(before.primaryRemoteName, null);

    yield* driver.ensureRemote({ cwd, preferredName: "origin", url: remote });

    const after = yield* driver.statusDetailsLocal(cwd);
    assert.equal(after.primaryRemoteName, "origin");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("re-reads origin remote status after cache TTL expiry and bypassed invalidation", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* makeTmpDir();
    const remote = yield* makeTmpDir("git-vcs-driver-remote-");
    yield* initRepoWithCommit(cwd);
    yield* initBareRepo(remote);

    // First call caches primaryRemoteName = null (5-min TTL)
    assert.equal((yield* driver.statusDetailsLocal(cwd)).primaryRemoteName, null);

    // Add origin via raw git (bypasses invalidation hook)
    yield* git(cwd, ["remote", "add", "origin", remote]);

    // Cache still has the stale null (TTL not yet expired)
    const stillCached = yield* driver.statusDetailsLocal(cwd);
    assert.equal(stillCached.primaryRemoteName, null);

    // Advance past the 5-minute TTL so the cache entry expires
    yield* TestClock.adjust("6 minutes");

    // After expiry, the next call re-executes and picks up the remote
    const afterExpiry = yield* driver.statusDetailsLocal(cwd);
    assert.equal(afterExpiry.primaryRemoteName, "origin");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("caches remote names and skips diff --numstat for clean branch change totals", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const recorded: Array<ReadonlyArray<string>> = [];
      const recordingSpawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          recorded.push(command.args);
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner),
        Effect.provide(layerServerConfig),
      );
      const cwd = yield* makeTmpDir("git-vcs-clean-totals-");
      const runGit = (args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "GitVcsDriver.test.cleanTotals",
          cwd,
          args,
          timeoutMs: 10_000,
        });
      yield* driver.initRepo({ cwd });
      yield* runGit(["config", "user.email", "test@test.com"]);
      yield* runGit(["config", "user.name", "Test"]);
      yield* writeTextFile(cwd, "README.md", "# test\n");
      yield* runGit(["add", "."]);
      yield* runGit(["commit", "-m", "initial commit"]);

      const first = yield* driver.statusDetailsLocal(cwd, {
        includeDivergence: false,
        includeBranchChanges: true,
      });
      assert.deepStrictEqual(first.branchChanges, {
        baseRef: null,
        files: 0,
        insertions: 0,
        deletions: 0,
      });

      recorded.length = 0;
      const second = yield* driver.statusDetailsLocal(cwd, {
        includeDivergence: false,
        includeBranchChanges: true,
      });
      assert.deepStrictEqual(second.branchChanges, {
        baseRef: null,
        files: 0,
        insertions: 0,
        deletions: 0,
      });
      assert.equal(
        recorded.filter((args) => args.at(-1) === "remote").length,
        0,
        `Expected cached git remote, got: ${JSON.stringify(recorded)}`,
      );
      assert.equal(
        recorded.filter((args) => args.includes("--numstat") && args.includes("diff")).length,
        0,
        `Expected skipped git diff --numstat on clean repo, got: ${JSON.stringify(recorded)}`,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("coalesces concurrent ref pages into one repository snapshot", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
      const firstWorktreeScanStarted = yield* Deferred.make<void>();
      const remoteNamesScanCompleted = yield* Deferred.make<void>();
      const delayFirstWorktreeScan = yield* Ref.make(true);
      const countingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          yield* Ref.update(spawnedArgs, (current) => [...current, command.args]);
          const isWorktreeScan =
            command.args.includes("worktree") && command.args.includes("--porcelain");
          const shouldDelay =
            isWorktreeScan && (yield* Ref.getAndSet(delayFirstWorktreeScan, false));
          if (shouldDelay) {
            yield* Deferred.succeed(firstWorktreeScanStarted, undefined);
            yield* Effect.sleep("8 seconds");
          }
          const handle = yield* delegate.spawn(command);
          const isRemoteNamesScan =
            command.args.length === 3 &&
            command.args[0] === "--git-dir" &&
            command.args[2] === "remote";
          return isRemoteNamesScan
            ? ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: handle.exitCode.pipe(
                  Effect.tap(() => Deferred.succeed(remoteNamesScanCompleted, undefined)),
                ),
              })
            : handle;
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
      );
      const cwd = yield* makeTmpDir();
      const runGit = (args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "GitVcsDriver.test.coalescedListRefs",
          cwd,
          args,
          timeoutMs: 10_000,
        });

      yield* driver.initRepo({ cwd });
      yield* runGit(["config", "user.email", "test@test.com"]);
      yield* runGit(["config", "user.name", "Test"]);
      yield* writeTextFile(cwd, "README.md", "# test\n");
      yield* runGit(["add", "."]);
      yield* runGit(["commit", "-m", "initial commit"]);
      yield* Ref.set(spawnedArgs, []);

      const initialRequest = yield* driver
        .listRefs({ cwd, refresh: true, limit: 100 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(firstWorktreeScanStarted);
      yield* Deferred.await(remoteNamesScanCompleted);
      yield* TestClock.adjust("6 seconds");
      const laterRequests = yield* Effect.all(
        Array.from({ length: 30 }, (_, index) =>
          driver.listRefs({
            cwd,
            refresh: true,
            query: `missing-${index}`,
            limit: 100,
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(initialRequest);
      yield* Fiber.join(laterRequests);
      yield* driver.listRefs({ cwd, cursor: 1, limit: 100 });

      const firstSnapshotCommands = yield* Ref.get(spawnedArgs);
      const snapshotRefScans = firstSnapshotCommands.filter(
        (args) =>
          args.includes("for-each-ref") &&
          args.includes("refs/heads") &&
          args.includes("refs/remotes"),
      );
      const worktreeScans = firstSnapshotCommands.filter(
        (args) => args.includes("worktree") && args.includes("--porcelain"),
      );
      assert.equal(snapshotRefScans.length, 1);
      assert.equal(worktreeScans.length, 1);

      yield* driver.createRef({ cwd, refName: "feature/cache-invalidation" });
      const refreshed = yield* driver.listRefs({ cwd, limit: 100 });
      assert.equal(
        refreshed.refs.some((ref) => ref.name === "feature/cache-invalidation"),
        true,
      );
      const allCommands = yield* Ref.get(spawnedArgs);
      assert.equal(
        allCommands.filter(
          (args) =>
            args.includes("for-each-ref") &&
            args.includes("refs/heads") &&
            args.includes("refs/remotes"),
        ).length,
        2,
      );
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect.each([
  { hookExitCode: 0, commonDirFailure: "none" },
  { hookExitCode: 1, commonDirFailure: "none" },
  { hookExitCode: 0, commonDirFailure: "error" },
  { hookExitCode: 1, commonDirFailure: "error" },
  { hookExitCode: 0, commonDirFailure: "non-repository" },
  { hookExitCode: 1, commonDirFailure: "non-repository" },
])(
  "invalidates sibling worktree refs and status after checkout hook exit $hookExitCode with common-dir failure $commonDirFailure",
  ({ hookExitCode, commonDirFailure }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        let invalidationFailure = "none";
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("expected a standard Git command");
            }
            spawnedArgs.push(command.args);
            if (invalidationFailure !== "none" && command.args.includes("--git-common-dir")) {
              if (invalidationFailure === "non-repository") return makeNonRepositoryHandle();
              return ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                stderr: Stream.encodeText(Stream.make("fatal: could not read repository metadata")),
              });
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const siblingPath = path.join(yield* makeTmpDir("git-worktrees-"), "sibling");
        yield* git(cwd, ["worktree", "add", "-b", "cache-sibling", siblingPath, "HEAD"]);

        const before = yield* driver.listRefs({ cwd: siblingPath, refresh: true });
        assert.isTrue(before.refs.find((ref) => ref.name === "cache-sibling")?.current);
        const statusBefore = yield* driver.statusDetailsLocal(siblingPath);
        assert.isNull(statusBefore.primaryRemoteName);
        assert.isFalse(statusBefore.isDefaultBranch);
        yield* driver.listRefs({ cwd, refresh: true });
        yield* git(cwd, ["checkout", "-b", "creator-current"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\n" +
            "git remote add origin https://example.invalid/repo.git || exit 2\n" +
            "git update-ref refs/remotes/origin/cache-sibling HEAD || exit 2\n" +
            "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/cache-sibling || exit 2\n" +
            `exit ${hookExitCode}\n`,
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "created");
        spawnedArgs.length = 0;
        invalidationFailure = commonDirFailure;

        const hookFailures: Array<string> = [];
        yield* driver.createWorktree(
          {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/cache-created",
          },
          { progress: { onHookFailed: () => Effect.sync(() => void hookFailures.push("told")) } },
        );
        assert.lengthOf(hookFailures, hookExitCode === 0 ? 0 : 1);
        const metadataQueries = spawnedArgs.filter((args) => args.includes("--git-common-dir"));
        assert.deepStrictEqual(metadataQueries, [["rev-parse", "--git-common-dir"]]);
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        invalidationFailure = "none";

        spawnedArgs.length = 0;
        const creatorStatus = yield* driver.statusDetailsLocal(cwd);
        assert.equal(creatorStatus.branch, "creator-current");
        assert.isTrue(spawnedArgs.some((args) => args.includes("--git-common-dir")));
        const siblingRefs = yield* driver.listRefs({ cwd: siblingPath });
        const createdRef = siblingRefs.refs.find((ref) => ref.name === "feature/cache-created");
        assert.isDefined(createdRef?.worktreePath);
        assert.equal(
          NodeFS.realpathSync.native(createdRef!.worktreePath!),
          NodeFS.realpathSync.native(worktreePath),
        );
        assert.isTrue(siblingRefs.hasPrimaryRemote);
        assert.isTrue(siblingRefs.refs.find((ref) => ref.name === "cache-sibling")?.current);
        const statusAfter = yield* driver.statusDetailsLocal(siblingPath);
        assert.equal(statusAfter.primaryRemoteName, "origin");
        assert.isTrue(statusAfter.isDefaultBranch);
        const creatorRefs = yield* driver.listRefs({ cwd });
        assert.isTrue(creatorRefs.refs.find((ref) => ref.name === "creator-current")?.current);
        assert.isFalse(creatorRefs.refs.find((ref) => ref.name === initialBranch)?.current);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["branch", "detached", "nested", "aliased-root", "aliased-nested"] as const)(
  "discovers only the common directory during worktree creation from %s",
  (location) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args);
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        if (location === "detached") yield* git(cwd, ["checkout", "--detach"]);
        const isNested = location === "nested" || location === "aliased-nested";
        const physicalCwd = isNested ? path.join(cwd, "nested") : cwd;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(physicalCwd, { recursive: true });
        const isAliased = location === "aliased-root" || location === "aliased-nested";
        const creationCwd = isAliased
          ? path.join(yield* makeTmpDir("git-alias-"), "link")
          : physicalCwd;
        if (isAliased) NodeFS.symlinkSync(physicalCwd, creationCwd, "junction");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cold");

        yield* driver.createWorktree({
          cwd: creationCwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/cold",
        });

        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        assert.isFalse(spawnedArgs.some((args) => args.includes("--show-toplevel")));
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        spawnedArgs.length = 0;
        const originalStatus = yield* driver.statusDetailsLocal(creationCwd);
        assert.equal(originalStatus.branch, location === "detached" ? null : initialBranch);
        const originalRefs = yield* driver.listRefs({ cwd: creationCwd });
        assert.deepStrictEqual(
          originalRefs.refs.filter((ref) => ref.current).map((ref) => ref.name),
          location === "detached" ? [] : [initialBranch],
        );
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        const refs = yield* driver.listRefs({ cwd: worktreePath });
        assert.isTrue(refs.refs.find((ref) => ref.name === "feature/cold")?.current);
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["bare", "unborn"] as const)(
  "invalidates a %s repository after worktree creation",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* makeTmpDir();
        const cwd = yield* makeTmpDir("git-discovery-fallback-");
        if (state === "bare") {
          yield* initRepoWithCommit(source);
          yield* git(source, ["clone", "--bare", source, cwd]);
        } else {
          yield* git(cwd, ["init"]);
        }
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args);
          return delegate.spawn(
            state === "bare" ? ChildProcess.setEnv(command, { GIT_DIR: cwd }) : command,
          );
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "fallback");
        const result = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: "HEAD",
            newRefName: "feature/fallback",
          })
          .pipe(Effect.result);
        assert.equal(Result.isSuccess(result), state === "bare");
        if (Result.isFailure(result)) {
          assert.equal(result.failure.operation, "GitVcsDriver.createWorktree");
          assert.include(result.failure.detail, "no commits yet");
        }
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        assert.isFalse(spawnedArgs.some((args) => args[0] === "symbolic-ref"));
        spawnedArgs.length = 0;
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.isRepo);
        if (state === "bare") {
          assert.isTrue(refs.refs.some((ref) => ref.name === "feature/fallback"));
        } else {
          assert.isEmpty(refs.refs);
        }
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "preserves embedded newlines in repository paths after worktree creation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const cwd = path.join(yield* makeTmpDir(), "repo\nwith-newline");
        yield* fs.makeDirectory(cwd);
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "newline");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/newline",
        });
        const status = yield* driver.statusDetailsLocal(cwd);
        assert.equal(status.branch, initialBranch);
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.refs.find((ref) => ref.name === initialBranch)?.current);
        assert.isTrue(refs.refs.some((ref) => ref.name === "feature/newline"));
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "preserves a trailing carriage return in the repository root after creation through an alias",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const sandbox = yield* makeTmpDir();
        const repository = path.join(sandbox, "repo\r");
        const cwd = path.join(sandbox, "alias");
        yield* fs.makeDirectory(repository);
        const { initialBranch } = yield* initRepoWithCommit(repository);
        NodeFS.symlinkSync(repository, cwd, "junction");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: path.join(yield* makeTmpDir("git-worktrees-"), "created"),
          refName: initialBranch,
          newRefName: "feature/carriage-return",
        });
        const status = yield* driver.statusDetailsLocal(cwd);
        assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(repository));
        assert.equal(status.branch, initialBranch);
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.refs.some((ref) => ref.name === "feature/carriage-return"));
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reads fresh metadata when another mutation completes during common-directory discovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const discoveryComplete = yield* Deferred.make<void>();
        const releaseDiscovery = yield* Deferred.make<void>();
        let holdDiscovery = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (
              !holdDiscovery ||
              !ChildProcess.isStandardCommand(command) ||
              !command.args.includes("--git-common-dir")
            )
              return handle;
            holdDiscovery = false;
            const output = yield* Stream.runCollect(handle.stdout);
            yield* handle.exitCode;
            yield* Deferred.succeed(discoveryComplete, undefined);
            yield* Deferred.await(releaseDiscovery);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              stdout: Stream.fromIterable(output),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* driver.listRefs({ cwd, refresh: true });
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "concurrent");
        holdDiscovery = true;
        const creation = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: "HEAD",
            newRefName: "feature/concurrent",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.gen(function* () {
          yield* Deferred.await(discoveryComplete);
          yield* driver.switchRef({ cwd, refName: commit });
        }).pipe(Effect.ensuring(Deferred.succeed(releaseDiscovery, undefined)));
        const created = yield* Fiber.join(creation);
        assert.equal(created.worktree.path, worktreePath);
        const refs = yield* driver.listRefs({ cwd });
        assert.isEmpty(refs.refs.filter((ref) => ref.current));
        assert.isTrue(refs.refs.some((ref) => ref.name === "feature/concurrent"));
        assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, null);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("invalidates cached metadata after interrupted worktree creation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const discoveryComplete = yield* Deferred.make<void>();
      const releaseDiscovery = yield* Deferred.make<void>();
      let holdDiscovery = false;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (
            !holdDiscovery ||
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("--git-common-dir")
          )
            return handle;
          holdDiscovery = false;
          const output = yield* Stream.runCollect(handle.stdout);
          yield* handle.exitCode;
          yield* Deferred.succeed(discoveryComplete, undefined);
          yield* Deferred.await(releaseDiscovery);
          return ChildProcessSpawner.makeHandle({ ...handle, stdout: Stream.fromIterable(output) });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* driver.listRefs({ cwd, refresh: true });
      yield* driver.statusDetailsLocal(cwd);
      yield* git(cwd, ["checkout", "-b", "creator-current"]);
      const path = yield* Path.Path;
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "interrupted");
      holdDiscovery = true;
      const creation = yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: "HEAD",
          newRefName: "feature/interrupted",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const cancellation = yield* Effect.gen(function* () {
        yield* Deferred.await(discoveryComplete);
        return yield* Fiber.interrupt(creation).pipe(Effect.forkChild({ startImmediately: true }));
      }).pipe(Effect.ensuring(Deferred.succeed(releaseDiscovery, undefined)));
      yield* Fiber.join(cancellation);
      const exit = yield* Fiber.await(creation);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      const refs = yield* driver.listRefs({ cwd });
      assert.isTrue(refs.refs.find((ref) => ref.name === "creator-current")?.current);
      const interruptedRef = refs.refs.find((ref) => ref.name === "feature/interrupted");
      assert.isDefined(interruptedRef?.worktreePath);
      assert.equal(
        NodeFS.realpathSync.native(interruptedRef!.worktreePath!),
        NodeFS.realpathSync.native(worktreePath),
      );
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, "creator-current");
      const nextPath = path.join(yield* makeTmpDir("git-worktrees-"), "after-interruption");
      yield* driver.createWorktree({
        cwd,
        path: nextPath,
        refName: "HEAD",
        newRefName: "feature/after",
      });
      assert.isTrue(
        (yield* driver.listRefs({ cwd })).refs.some((ref) => ref.name === "feature/after"),
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("lists a branch of exactly the searched name before many alike", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      // Newer branches with a longer name of the same start.
      yield* git(cwd, ["branch", "release"]);
      for (let index = 0; index < 12; index += 1) {
        yield* git(cwd, ["branch", `release-0${index}`]);
        yield* git(cwd, ["branch", `a-release-0${index}`]);
      }
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const found = yield* driver.listRefs({ cwd, query: "release", limit: 10 });
      assert.equal(found.refs[0]?.name, "release");
      assert.equal(found.totalCount, 25);
    }),
  ).pipe(Effect.provide(layerTest)),
);

describe("classifyGitFailure", () => {
  it("reads a .git file whose gitdir is gone as not a repository in old and new git wording", () => {
    assert.equal(
      classifyGitFailure("fatal: not a git repository: /work/topic/../missing/worktrees/topic\n"),
      "not_a_repository",
    );
    assert.equal(
      classifyGitFailure("fatal: gitfile does not point to a valid repository: /work/topic/.git\n"),
      "not_a_repository",
    );
  });
});

describe("gitFailureDetail", () => {
  const detail = (stderr: string, args: ReadonlyArray<string> = ["commit"], stdout = "") =>
    gitFailureDetail({ args, stdout, stderr });

  it("names a cause a person can act on, and none of what git printed", () => {
    const secret = "hunter2";
    const known = [
      `fatal: unable to auto-detect email address (got '${secret}@host.(none)')`,
      `fatal: Unable to create '/work/${secret}/.git/index.lock': File exists.`,
      `error: unable to write file ${secret}: No space left on device`,
      `fatal: detected dubious ownership in repository at '/work/${secret}'`,
      `fatal: Unable to create '/work/${secret}/.git/index.lock': Permission denied`,
      `fatal: Unable to create '/work/${secret}/.git/index.lock': Read-only file system`,
      `error: Your local changes to the following files would be overwritten by checkout:\n\t${secret}`,
      `error: The following untracked working tree files would be overwritten by merge:\n\t${secret}`,
      "error: Committing is not possible because you have unmerged files.",
      "fatal: You have not concluded your merge (MERGE_HEAD exists).",
      "fatal: Not possible to fast-forward, aborting.",
      "error: gpg failed to sign the data:\n(no gpg output)\nfatal: failed to write commit object",
      "fatal: .git/index: index file smaller than expected",
      `error: object file .git/objects/${secret} is empty`,
      "fatal: not a git repository (or any of the parent directories): .git",
      `fatal: a branch named '${secret}' already exists`,
      `error: pathspec '${secret}' did not match any file(s) known to git`,
    ].map((stderr) => detail(stderr, ["checkout"]));
    for (const [index, text] of known.entries()) {
      assert.isDefined(text, `case ${index}`);
      assert.notInclude(text!, secret);
    }
    // Signing, a lock, a full disk and an unknown name are different problems.
    assert.isAtLeast(new Set(known).size, known.length - 4);
    // A refused key is not a folder without write permission.
    assert.include(
      detail("git@host: Permission denied (publickey).", ["fetch"])!,
      "could not sign in",
    );
  });

  it("says when Git LFS is missing or cannot get the large files", () => {
    const worktree = ["-c", "checkout.workers=0", "worktree", "add", "--", "/work/new", "main"];
    const said = (stderr: string, stdout?: string) => detail(stderr, worktree, stdout);
    const missing = [
      // Git takes a filter that ends at once for a remote that hung up.
      "git-lfs filter-process: 1: git-lfs: not found\nfatal: the remote end hung up unexpectedly",
      "git-lfs filter-process: line 1: git-lfs: command not found\nfatal: the remote end hung up unexpectedly",
    ].map((stderr) => said(stderr));
    missing.push(
      said(
        "This repository is configured for Git LFS but 'git-lfs' was not found on your path.",
        "HEAD is now at 1a2b3c4 First",
      ),
    );
    for (const text of missing) assert.include(text!, "is not installed on this computer");
    const refused = said(
      "Error downloading object: assets/hunter2.psd (4d7a4d7): Smudge error: batch request: exit status 127\n" +
        "error: external filter 'git-lfs filter-process' failed\n" +
        "fatal: assets/hunter2.psd: smudge filter lfs failed",
    );
    assert.include(refused!, "Git LFS could not download");
    assert.notInclude(refused!, "hunter2");
    // A server's hook that says so is not this computer.
    assert.isUndefined(said("remote: git-lfs: not found"));
  });

  it("tells a hook that stopped a commit from git's own refusals and from nothing to commit", () => {
    const hook = detail("lint: hunter2 failed");
    assert.include(hook!, "hook");
    assert.notInclude(hook!, "hunter2");
    assert.isUndefined(detail("lint failed", ["checkout"]));
    // Some files could not be written, which is not the hook's doing.
    assert.notInclude(
      detail("error: unable to create file a: File name too long\nSwitched to branch 'b'", [
        "checkout",
      ]) ?? "",
      "hook",
    );
    assert.isUndefined(detail("fatal: something new"));
    assert.notEqual(detail("", ["commit"], "On branch main\nnothing to commit, clean"), hook);
  });
});

describe("pull output beyond the output cap", () => {
  // A fast-forward that prints over 1 MB takes thousands of files, so the real pull's output is
  // padded past the cap instead.
  const withPaddedPull = (stream: "stdout" | "stderr") =>
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const padding = new Uint8Array(1_000_001).fill(0x20);
      const paddingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          const isPull =
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("pull") &&
            command.args.includes("--ff-only");
          return isPull
            ? ChildProcessSpawner.makeHandle({
                ...handle,
                [stream]: Stream.concat(handle[stream], Stream.make(padding)),
              })
            : handle;
        }),
      );
      return yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, paddingSpawner),
      );
    });

  const cloneBehindRemote = Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const remote = yield* makeTmpDir("git-vcs-driver-remote-");
    const updater = yield* makeTmpDir("git-vcs-driver-updater-");
    const { initialBranch } = yield* initPublishedRepo(cwd, remote);
    yield* git(updater, ["clone", remote, "."]);
    yield* git(updater, ["config", "user.email", "test@test.com"]);
    yield* git(updater, ["config", "user.name", "Test"]);
    yield* writeTextFile(updater, "remote.txt", "remote\n");
    yield* git(updater, ["add", "remote.txt"]);
    yield* git(updater, ["commit", "-m", "remote commit"]);
    yield* git(updater, ["push", "origin", initialBranch]);
    return { cwd, remote, initialBranch, remoteHead: yield* git(updater, ["rev-parse", "HEAD"]) };
  });

  it.effect("a checkout just before an automatic pull leaves the new branch alone", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch } = yield* cloneBehindRemote;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const status = yield* driver.statusDetailsRemote(cwd);
      assert.equal(status.behindCount, 1);
      assert.equal(status.branch, initialBranch);
      yield* git(cwd, ["switch", "-c", "other"]);
      yield* git(cwd, ["branch", "--set-upstream-to=origin/" + initialBranch]);
      const before = yield* git(cwd, ["rev-parse", "HEAD"]);
      const result = yield* driver.pullCurrentBranch(cwd, initialBranch).pipe(Effect.exit);
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), before);
      assert.isTrue(Exit.isFailure(result));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not scan the working tree to pull", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        headCommit: remoteHead,
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      // The status broadcast after a pull re-reads the working tree for the UI.
      assert.deepEqual(
        spawnedArgs.filter((args) => args.includes("status") || args.includes("--numstat")),
        [],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pull explains a missing upstream after the remote branch was removed", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      yield* initPublishedRepo(cwd, remote);
      yield* git(cwd, ["checkout", "-b", "topic"]);
      yield* git(cwd, ["push", "-u", "origin", "topic"]);
      yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/topic"]);
      const before = yield* git(cwd, ["rev-parse", "HEAD"]);
      const error = yield* driver.pullCurrentBranch(cwd).pipe(Effect.flip);
      assert.include(error.detail, "deleted or renamed");
      yield* git(cwd, ["remote", "prune", "origin"]);
      const pruned = yield* driver.pullCurrentBranch(cwd).pipe(Effect.flip);
      assert.include(pruned.detail, "deleted or renamed");
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), before);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pulls into an unborn branch that tracks an unfetched upstream", () =>
    Effect.gen(function* () {
      const { remote, initialBranch, remoteHead } = yield* cloneBehindRemote;
      const cwd = yield* makeTmpDir();
      yield* git(cwd, ["init", "--initial-branch", initialBranch]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
      yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);
      const driver = yield* makeGitVcsDriverCore();

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        headCommit: remoteHead,
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["stdout", "stderr"] as const)(
    "reports a fast-forward whose %s passes the cap as pulled",
    (stream) =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* withPaddedPull(stream);
          yield* Effect.gen(function* () {
            const { cwd, remoteHead } = yield* cloneBehindRemote;

            const result = yield* driver.pullCurrentBranch(cwd);

            assert.equal(result.status, "pulled");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
        }),
      ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.effect("still fails a pull that Git rejects, whatever its output size", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* withPaddedPull("stderr");
        yield* Effect.gen(function* () {
          const { cwd } = yield* cloneBehindRemote;
          // A local commit the remote lacks: `pull --ff-only` cannot fast-forward and exits 128.
          yield* writeTextFile(cwd, "local.txt", "local\n");
          yield* git(cwd, ["add", "local.txt"]);
          yield* git(cwd, ["commit", "-m", "local commit"]);

          const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));

          assert.equal(error.operation, "GitVcsDriver.pullCurrentBranch.pull");
          assert.equal(error.exitCode, 128);
          assert.notInclude(error.detail, "exceeded");
        }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      }),
    ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
  );
});

it.effect("retries an in-flight ref snapshot invalidated by a mutation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const firstWorktreeScanStarted = yield* Deferred.make<void>();
      const firstRefScanCompleted = yield* Deferred.make<void>();
      const releaseFirstWorktreeScan = yield* Deferred.make<void>();
      const delayFirstWorktreeScan = yield* Ref.make(true);
      const refScans = yield* Ref.make(0);
      const coordinatingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          const isWorktreeScan =
            command.args.includes("worktree") && command.args.includes("--porcelain");
          if (isWorktreeScan && (yield* Ref.getAndSet(delayFirstWorktreeScan, false))) {
            yield* Deferred.succeed(firstWorktreeScanStarted, undefined);
            yield* Deferred.await(releaseFirstWorktreeScan);
          }
          const handle = yield* delegate.spawn(command);
          const isRefScan =
            command.args.includes("for-each-ref") &&
            command.args.includes("refs/heads") &&
            command.args.includes("refs/remotes");
          if (!isRefScan) return handle;
          const scan = yield* Ref.updateAndGet(refScans, (count) => count + 1);
          return scan === 1
            ? ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: handle.exitCode.pipe(
                  Effect.tap(() => Deferred.succeed(firstRefScanCompleted, undefined)),
                ),
              })
            : handle;
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, coordinatingSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));

      const inFlight = yield* driver
        .listRefs({ cwd, refresh: true, limit: 100 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(firstWorktreeScanStarted);
      yield* Deferred.await(firstRefScanCompleted);

      yield* driver.createRef({ cwd, refName: "feature/during-refresh" });
      yield* Deferred.succeed(releaseFirstWorktreeScan, undefined);

      const refs = yield* Fiber.join(inFlight);
      assert.isTrue(refs.refs.some((ref) => ref.name === "feature/during-refresh"));
      assert.equal(yield* Ref.get(refScans), 2);
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("invalidates a ref snapshot when a mutation fails after changing Git", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const partiallyFailingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args[0] === "branch" && command.args.includes("feature/partial-failure")) {
            const handle = yield* delegate.spawn(command);
            yield* handle.exitCode;
            return makeNonRepositoryHandle();
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, partiallyFailingSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      yield* driver.listRefs({ cwd, refresh: true });

      yield* driver.createRef({ cwd, refName: "feature/partial-failure" }).pipe(Effect.flip);

      const refs = yield* driver.listRefs({ cwd });
      assert.isTrue(refs.refs.some((ref) => ref.name === "feature/partial-failure"));
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("fails a ref snapshot when for-each-ref exits unsuccessfully", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const snapshotAttempts = yield* Ref.make(0);
      const failingSnapshotSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args.includes("for-each-ref")) {
            yield* Ref.update(snapshotAttempts, (count) => count + 1);
            return makeNonRepositoryHandle();
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSnapshotSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));

      const error = yield* driver.listRefs({ cwd, refresh: true }).pipe(Effect.flip);

      assert.deepInclude(error, {
        _tag: "GitCommandError",
        operation: "GitVcsDriver.listRefs.snapshotRefs",
        reason: "not_a_repository",
        exitCode: 128,
      });
      assert.equal(yield* Ref.get(snapshotAttempts), 1);
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("marks the current branch when worktree metadata is unavailable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const incompleteMetadataSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          const isWorktreeRoot =
            command.args.includes("rev-parse") && command.args.includes("--show-toplevel");
          const isWorktreeList =
            command.args.includes("worktree") && command.args.includes("--porcelain");
          if (isWorktreeRoot || isWorktreeList) {
            return makeNonRepositoryHandle();
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, incompleteMetadataSpawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });

      assert.isTrue(refs.isRepo);
      assert.isTrue(refs.refs.find((ref) => ref.name === initialBranch)?.current);
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("ignores worktree metadata for directories that no longer exist", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const missingWorktreePath = "/missing/deleted-worktree";
      const staleWorktreeSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          const isWorktreeList =
            command.args.includes("worktree") && command.args.includes("--porcelain");
          if (isWorktreeList) {
            return makeSuccessfulHandle(
              `worktree ${missingWorktreePath}\0HEAD deadbeef\0branch refs/heads/stale-worktree\0\0`,
            );
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, staleWorktreeSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      yield* git(cwd, ["branch", "stale-worktree"]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });

      assert.equal(refs.refs.find((ref) => ref.name === "stale-worktree")?.worktreePath, null);
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("reads worktrees from git that rejects worktree list -z", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Git before 2.36 has no `worktree list -z` and exits with a usage error.
      const oldGitSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args.includes("worktree") && command.args.includes("-z")) {
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(129)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.encodeText(Stream.make("error: unknown switch `z'")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, oldGitSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      const worktreePath = NodeFS.realpathSync.native(yield* makeTmpDir());
      yield* git(cwd, ["worktree", "add", "-b", "feature/old-git", worktreePath]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });
      const listedPath = refs.refs.find((ref) => ref.name === "feature/old-git")?.worktreePath;
      assert.equal(listedPath && NodeFS.realpathSync.native(listedPath), worktreePath);

      const paths = yield* driver.listWorktreePaths(cwd);
      assert.include(
        paths.map((listed) => NodeFS.realpathSync.native(listed)),
        worktreePath,
      );
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("refreshes the current branch after an external checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "external-checkout"]);

      const initialRefs = yield* driver.listRefs({ cwd, refresh: true });
      assert.isTrue(initialRefs.refs.find((ref) => ref.name === initialBranch)?.current);

      // Raw execute intentionally bypasses the driver's mutation invalidation,
      // matching a checkout performed by another process.
      yield* driver.execute({
        operation: "GitVcsDriver.test.externalCheckout",
        cwd,
        args: ["checkout", "external-checkout"],
        timeoutMs: 10_000,
      });
      yield* TestClock.adjust("6 seconds");

      const refreshedRefs = yield* driver.listRefs({ cwd, refresh: true });
      assert.isTrue(refreshedRefs.refs.find((ref) => ref.name === "external-checkout")?.current);
      assert.isFalse(refreshedRefs.refs.find((ref) => ref.name === initialBranch)?.current);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("lets a slow background fetch finish while the status goes on without it", () =>
  Effect.gen(function* () {
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const started = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<void>();
    let fetches = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (ChildProcess.isStandardCommand(command) && command.args.includes("fetch")) {
          fetches += 1;
          yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined));
          yield* Deferred.succeed(started, undefined);
          if (fetches === 1) yield* Effect.sleep("1 minute");
        }
        return yield* delegate.spawn(command);
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const run = (cwd: string, args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test.slowFetch", cwd, args });
    const cwd = yield* makeTmpDir();
    const remote = yield* makeTmpDir("git-remote-");
    yield* run(remote, ["init", "--bare"]);
    yield* run(cwd, ["init", "--initial-branch=main"]);
    yield* run(cwd, ["config", "user.email", "test@test.com"]);
    yield* run(cwd, ["config", "user.name", "Test"]);
    yield* run(cwd, ["commit", "--allow-empty", "-m", "one"]);
    yield* run(cwd, ["remote", "add", "origin", remote]);
    yield* run(cwd, ["push", "-u", "origin", "main"]);
    // Someone else's commit, which only the remote has.
    yield* run(cwd, ["commit", "--allow-empty", "-m", "two"]);
    yield* run(cwd, ["push", "origin", "main"]);
    yield* run(cwd, ["reset", "--hard", "HEAD~1"]);
    yield* run(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const first = yield* driver
      .statusDetailsRemote(cwd)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(started);
    yield* TestClock.adjust("5 seconds");
    assert.equal((yield* Fiber.join(first)).behindCount, 0);
    // The next status does not wait at all, and starts no second fetch.
    assert.equal((yield* driver.statusDetailsRemote(cwd)).behindCount, 0);
    yield* TestClock.adjust("1 minute");
    yield* Deferred.await(ended);
    assert.equal((yield* driver.statusDetailsRemote(cwd)).behindCount, 1);
    assert.equal(fetches, 1);
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("backs off and logs failed fetch attempts across linked worktrees", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fetchAttempts = yield* Ref.make(0);
      const failingFetchSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args.includes("fetch") && command.args.includes("--quiet")) {
            yield* Ref.update(fetchAttempts, (count) => count + 1);
            return makeNonRepositoryHandle();
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingFetchSpawner),
      );
      const warnings: string[] = [];
      const logger = Logger.make<unknown, void>(({ message }) => {
        warnings.push(String(message));
      });
      const readRemoteStatus = (workingDirectory: string) =>
        driver
          .statusDetailsRemote(workingDirectory)
          .pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
      const pathService = yield* Path.Path;
      const worktreePath = pathService.join(worktreesRoot, "linked");
      const runGit = (workingDirectory: string, args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "GitVcsDriver.test.upstreamRefreshBackoff",
          cwd: workingDirectory,
          args,
          timeoutMs: 10_000,
        });

      yield* driver.initRepo({ cwd });
      yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
      yield* runGit(cwd, ["config", "user.name", "Test"]);
      yield* writeTextFile(cwd, "README.md", "# test\n");
      yield* runGit(cwd, ["add", "."]);
      yield* runGit(cwd, ["commit", "-m", "initial commit"]);
      const initialBranch = (yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim();
      yield* runGit(remote, ["init", "--bare"]);
      yield* runGit(cwd, ["remote", "add", "origin", remote]);
      yield* runGit(cwd, ["push", "-u", "origin", initialBranch]);
      yield* runGit(cwd, ["worktree", "add", "-b", "feature/linked", worktreePath]);
      yield* runGit(worktreePath, [
        "branch",
        "--set-upstream-to",
        `origin/${initialBranch}`,
        "feature/linked",
      ]);
      const rootCommonDir = (yield* runGit(cwd, ["rev-parse", "--git-common-dir"])).stdout.trim();
      const linkedCommonDir = (yield* runGit(worktreePath, [
        "rev-parse",
        "--git-common-dir",
      ])).stdout.trim();
      // Native realpath, since git reports the long form of a directory the
      // temp dir may name by its 8.3 short form on Windows.
      assert.equal(
        NodeFS.realpathSync.native(pathService.resolve(cwd, rootCommonDir)),
        NodeFS.realpathSync.native(pathService.resolve(worktreePath, linkedCommonDir)),
      );
      yield* Ref.set(fetchAttempts, 0);

      yield* readRemoteStatus(cwd);
      yield* readRemoteStatus(worktreePath);
      assert.equal(yield* Ref.get(fetchAttempts), 1);
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], "Background Git fetch failed");

      yield* TestClock.adjust("29 seconds");
      yield* readRemoteStatus(worktreePath);
      assert.equal(yield* Ref.get(fetchAttempts), 1);
      assert.lengthOf(warnings, 1);

      yield* TestClock.adjust("1 second");
      yield* readRemoteStatus(cwd);
      assert.equal(yield* Ref.get(fetchAttempts), 2);
      assert.lengthOf(warnings, 2);

      yield* TestClock.adjust("59 seconds");
      yield* readRemoteStatus(worktreePath);
      assert.equal(yield* Ref.get(fetchAttempts), 2);
      assert.lengthOf(warnings, 2);

      yield* TestClock.adjust("1 second");
      yield* readRemoteStatus(cwd);
      assert.equal(yield* Ref.get(fetchAttempts), 3);
      assert.lengthOf(warnings, 3);
    }),
  ).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect.each([
  {
    name: "HTTPS credentials",
    stderr: "fatal: Authentication failed for",
    expected: "could not sign in",
  },
  {
    name: "SSH credentials",
    stderr: "git@example.com: Permission denied (publickey).",
    expected: "could not sign in",
  },
  {
    name: "disabled prompts",
    stderr: "fatal: could not read Username: terminal prompts disabled",
    expected: "could not sign in",
  },
  {
    name: "DNS failure",
    stderr: "fatal: Could not resolve host: example.com",
    expected: "could not reach the remote",
  },
  {
    name: "connection failure",
    stderr: "ssh: connect to host example.com port 22: Connection refused",
    expected: "could not reach the remote",
  },
  {
    name: "a deleted branch",
    stderr: "fatal: couldn't find remote ref refs/heads/gone",
    expected: "no longer exists on the remote",
  },
  {
    name: "missing remote",
    stderr: "remote: Repository not found.",
    expected: "could not access the remote repository",
  },
  {
    name: "invalid remote",
    stderr: "fatal: remote does not appear to be a git repository",
    expected: "could not access the remote repository",
  },
  {
    name: "reference lock",
    stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def",
    expected: "could not update a branch",
    attempts: 2,
  },
  {
    name: "the lock on all references",
    stderr: "error: cannot lock references",
    expected: "could not update a branch",
    attempts: 2,
  },
  {
    name: "lock file",
    stderr: "fatal: Unable to create '/repo/.git/FETCH_HEAD.lock': File exists.",
    expected: "could not update a branch",
    attempts: 2,
  },
  {
    name: "reference race on Git 2.53",
    stderr: "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
    expected: "could not update a branch",
    attempts: 2,
  },
  {
    name: "held reference lock on Git 2.53",
    stderr: "error: fetching ref refs/remotes/origin/main failed: reference already exists",
    expected: "could not update a branch",
    attempts: 2,
  },
  {
    name: "damaged branch entry",
    stderr: "fatal: bad object refs/remotes/origin/dev 2",
    expected: "damaged branch entry",
  },
  {
    name: "unrelated remote chatter",
    stderr:
      "remote: Help: authentication failed, connection refused, cannot lock ref\nremote: unrelated service error",
    expected: "Git could not fetch from origin.",
  },
  {
    name: "HTTPS DNS failure",
    stderr:
      "fatal: unable to access 'https://example.com/repo.git/': Could not resolve host: example.com",
    expected: "could not reach the remote",
  },
  {
    name: "unknown failure",
    stderr: "fatal: unexpected remote failure",
    expected: "Git could not fetch from origin.",
  },
] as const)("reports $name during fetch without retaining remote output", (scenario) =>
  Effect.gen(function* () {
    const secret = "secret-fetch-token";
    const stderr = `${scenario.stderr}\nhttps://user:${secret}@example.com/private?token=${secret}`;
    const attempts = yield* Ref.make(0);
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
        assert.deepEqual(command.args, ["fetch", "--progress", "--", "origin"]);
        assert.equal(command.options.env?.LC_ALL, "C");
        assert.equal(command.options.env?.GIT_TERMINAL_PROMPT, "0");
        yield* Ref.update(attempts, (count) => count + 1);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(secret)),
          stderr: Stream.encodeText(Stream.make(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
    assert.include(error.detail, scenario.expected);
    assert.equal(error.exitCode, 128);
    assert.equal(error.stderrLength, stderr.length);
    assert.equal(error.stdoutLength, secret.length);
    assert.notInclude(error.message, secret);
    assert.notInclude(yield* encodeGitCommandError(error), secret);
    assert.notProperty(error, "stderr");
    assert.notProperty(error, "args");
    assert.equal(yield* Ref.get(attempts), "attempts" in scenario ? scenario.attempts : 1);
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

// Node drops the input of a program that ends at that moment and reports neither end nor error.
it.effect("does not wait for input that a Git which has ended never took", () =>
  Effect.gen(function* () {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          ...makeNonRepositoryHandle(),
          stdin: Sink.forEach(() => Effect.never),
        }),
      ),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const error = yield* driver
      .execute({
        operation: "GitVcsDriver.test.endedEarly",
        cwd: yield* makeTmpDir(),
        args: ["update-ref", "--stdin"],
        stdin: "commit\n",
      })
      .pipe(Effect.flip);
    assert.equal(error.detail, "This folder is not a Git repository.");
    assert.equal(error.exitCode, 128);
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect.each([
  [
    "a ref update race",
    "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
  ],
  [
    "an SSH connection closed during transfer",
    "Connection to remote.invalid closed by remote host.\r\nfatal: the remote end hung up unexpectedly",
  ],
  [
    "an SSH connection reset on connect",
    "kex_exchange_identification: read: Connection reset by peer",
  ],
  ["an SSH connection closed on connect", "Connection closed by remote.invalid port 22"],
  [
    "a dropped HTTPS connection",
    "fatal: unable to access 'https://remote.invalid/': Recv failure: Connection reset by peer",
  ],
  [
    "an empty HTTPS reply",
    "fatal: unable to access 'https://remote.invalid/': Empty reply from server",
  ],
  [
    "an interrupted pack download",
    "error: RPC failed; curl 18 transfer closed with outstanding read data remaining",
  ],
] as const)("retries a fetch once after %s", ([, stderr]) =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
        const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
        if (attempt > 1) return makeSuccessfulHandle("");
        return ChildProcessSpawner.makeHandle({
          ...makeNonRepositoryHandle(),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          stderr: Stream.encodeText(Stream.make(stderr)),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "main" });
    assert.equal(yield* Ref.get(attempts), 2);
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.layer(layerTest)("GitVcsDriver core integration", (one) => {
  const it = sideBySide(one);
  const alone = one.effect;

  describe("process environment", () => {
    it.effect("preserves the caller locale for general Git subprocesses", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();

        const locale = yield* git(
          cwd,
          ["-c", 'alias.print-locale=!printf "%s" "$LC_ALL"', "print-locale"],
          { LC_ALL: "zh_CN.UTF-8" },
        );

        assert.equal(locale, "zh_CN.UTF-8");
      }),
    );
  });

  describe("structured errors", () => {
    it.effect("preserves structured spawn context and the platform cause", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "missing");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.missingCwd",
            cwd,
            args: ["status", "--short"],
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.missingCwd",
          command: "git",
          argumentCount: 2,
          cwd,
          detail: "This project's folder is not there.",
        });
        if (!(error.cause instanceof PlatformError.PlatformError)) {
          return assert.fail("expected the original platform error cause");
        }
        assert.equal(error.cause.reason._tag, "NotFound");
        assert.notInclude(error.detail, error.cause.message);
      }),
    );

    it.effect("does not retain git arguments or stderr in command failures", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });

        const secret = "secret-token-value";
        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.redactedFailure",
            cwd,
            args: ["status", `--unknown-option=${secret}`],
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.redactedFailure",
          command: "git",
          argumentCount: 2,
          cwd,
        });
        assert.isNumber(error.exitCode);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, secret);
        assert.notInclude(error.message, secret);
        assert.notProperty(error, "args");
        assert.notProperty(error, "stderr");
        assert.notProperty(error, "reason");
      }),
    );

    it.effect("counts the commits of a worktree that are on no branch", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        const worktree = pathService.join(parent, "detached");
        yield* git(cwd, ["worktree", "add", "--detach", worktree]);
        assert.equal(yield* driver.countLooseCommits({ cwd: worktree }), 0);

        for (const message of ["one", "two"]) {
          yield* git(worktree, ["commit", "--allow-empty", "-m", message]);
        }
        assert.equal(yield* driver.countLooseCommits({ cwd: worktree }), 2);
        assert.equal(yield* driver.countLooseCommits({ cwd }), 0);

        yield* git(worktree, ["branch", "kept"]);
        assert.equal(yield* driver.countLooseCommits({ cwd: worktree }), 0);
      }),
    );

    it.effect("names the branch conflict behind a failed worktree add", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        const firstWorktree = pathService.join(parent, "first");
        yield* git(cwd, ["worktree", "add", firstWorktree, "-b", "shared-branch"]);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.worktreeAddConflict",
            cwd,
            args: ["worktree", "add", pathService.join(parent, "second"), "shared-branch"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.worktreeAddConflict",
          reason: "branch_checked_out_in_worktree",
        });
        assert.equal(error.message, "This branch is already open in another worktree.");
        assert.notInclude(error.message, firstWorktree);
      }),
    );

    it.effect("names a missing repository behind a failed command", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.notARepository",
            cwd,
            args: ["rev-parse", "--abbrev-ref", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.notARepository",
          reason: "not_a_repository",
        });
        assert.equal(error.message, "This folder is not a Git repository.");
      }),
    );

    it.effect("says a known reason instead of a caller-supplied detail", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, [
          "worktree",
          "add",
          pathService.join(parent, "taken"),
          "-b",
          "taken-branch",
        ]);

        const error = yield* driver
          .createWorktree({
            cwd,
            refName: "taken-branch",
            path: pathService.join(parent, "second"),
          })
          .pipe(Effect.flip);

        assert.equal(error.reason, "branch_checked_out_in_worktree");
        assert.equal(error.message, "This branch is already open in another worktree.");
      }),
    );

    it.effect.each([
      {
        label: "a refused key",
        sshMessage: "git@example.invalid: Permission denied (publickey).",
        expectedReason: "authentication_failed" as const,
        expectedText: "could not sign in",
      },
      {
        label: "a refused key among several methods",
        sshMessage: "git@example.invalid: Permission denied (publickey,password).",
        expectedReason: "authentication_failed" as const,
        expectedText: "could not sign in",
      },
      {
        label: "a refused keyboard-interactive attempt",
        sshMessage: "git@example.invalid: Permission denied (keyboard-interactive).",
        expectedReason: "authentication_failed" as const,
        expectedText: "could not sign in",
      },
      {
        label: "a rejected password",
        sshMessage: "Permission denied, please try again.",
        expectedReason: "authentication_failed" as const,
        expectedText: "could not sign in",
      },
      {
        label: "an untrusted host key",
        sshMessage: "Host key verification failed.",
        expectedReason: "host_key_unverified" as const,
        expectedText: "the SSH key of the remote",
      },
    ])(
      "names $label rather than an unreachable remote",
      ({ sshMessage, expectedReason, expectedText }) =>
        Effect.gen(function* () {
          const parent = yield* makeTmpDir();
          const pathService = yield* Path.Path;
          const cwd = pathService.join(parent, "repo");
          const fileSystem = yield* FileSystem.FileSystem;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* fileSystem.makeDirectory(cwd);
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
          // Stands in for ssh, which prints its refusal unprefixed and leaves
          // git to add only a generic "could not read" line after it.
          const fakeSsh = pathService.join(parent, "fake-ssh");
          yield* writeTextFile(
            parent,
            "fake-ssh",
            `#!/bin/sh\necho "${sshMessage}" >&2\nexit 255\n`,
          );
          yield* fileSystem.chmod(fakeSsh, 0o755);

          const error = yield* driver
            .execute({
              operation: "GitVcsDriver.test.sshRefusal",
              cwd,
              args: ["fetch", "origin"],
              env: { LC_ALL: "C", GIT_SSH_COMMAND: fakeSsh },
            })
            .pipe(Effect.flip);

          assert.deepInclude(error, { reason: expectedReason });
          assert.include(error.message, expectedText);
        }),
    );

    it.effect("does not read a filesystem permission error as an ssh refusal", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
        const fakeSsh = pathService.join(parent, "fake-ssh");
        yield* writeTextFile(
          parent,
          "fake-ssh",
          '#!/bin/sh\necho "fatal: cannot open backup file: Permission denied (os error 13)" >&2\nexit 255\n',
        );
        yield* fileSystem.chmod(fakeSsh, 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.osPermission",
            cwd,
            args: ["fetch", "origin"],
            env: { LC_ALL: "C", GIT_SSH_COMMAND: fakeSsh },
          })
          .pipe(Effect.flip);

        assert.notInclude(error.message, "authenticate");
      }),
    );

    it.effect("does not read remote hook output as a git failure reason", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const remote = pathService.join(parent, "origin.git");
        const cwd = pathService.join(parent, "work");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["init", "--bare", remote]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        // Git prefixes everything the server says with `remote:`, so a remote
        // hook can put arbitrary text in front of the classifier.
        const preReceive = pathService.join(remote, "hooks", "pre-receive");
        yield* writeTextFile(
          remote,
          "hooks/pre-receive",
          '#!/bin/sh\necho "authentication failed" >&2\necho "Permission denied (publickey)." >&2\necho "Host key verification failed." >&2\nexit 1\n',
        );
        yield* fileSystem.chmod(preReceive, 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.remoteHookOutput",
            cwd,
            args: ["push", "origin", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
        assert.equal(error.message, "A check on the remote refused the push.");
      }),
    );

    it.effect("does not read hook output as a git failure reason", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const remote = pathService.join(parent, "origin.git");
        const cwd = pathService.join(parent, "work");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["init", "--bare", remote]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/pre-push",
          '#!/bin/sh\necho "authentication failed" >&2\nexit 1\n',
        );
        yield* fileSystem.chmod(pathService.join(cwd, ".git/hooks/pre-push"), 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.hookOutput",
            cwd,
            args: ["push", "origin", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
        assert.include(error.message, "push hook");
      }),
    );

    it.effect("leaves a tag collision unclassified rather than calling it a path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["tag", "v1"]);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.tagCollision",
            cwd,
            args: ["tag", "v1"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
        assert.notInclude(error.message, "file or folder");
      }),
    );

    it.effect.each(["stdout", "stderr"] as const)(
      "ends Git when %s cannot drain its pipe and preserves the original error",
      (channel) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          let stopped = false;
          const handle = makeSuccessfulHandle("");
          const spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...handle,
                [channel]: Stream.make(new Uint8Array(4_096)),
                kill: () =>
                  Effect.sync(() => {
                    stopped = true;
                  }),
              }),
            ),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const error = yield* driver
            .execute({
              operation: "test.outputPastCap",
              cwd,
              args: ["cat-file", "blob", "HEAD:large"],
              maxOutputBytes: 1000,
            })
            .pipe(Effect.uninterruptible, Effect.flip);
          assert.include(error.detail, "printed more than SSHCode can read");
          assert.isTrue(stopped);
        }),
    );

    it.effect("a Git question gets end of input when no terminal can answer", () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const ask = (stdin?: string) =>
            driver.execute({
              operation: "test.question",
              cwd,
              args: [
                "-c",
                'alias.question=!if read -r answer; then echo "$answer"; else echo cancelled; fi',
                "question",
              ],
              ...(stdin === undefined ? {} : { stdin }),
              timeoutMs: 5000,
            });
          assert.equal((yield* ask()).stdout.trim(), "cancelled");
          assert.equal((yield* ask("answer\n")).stdout.trim(), "answer");
        }),
      ),
    );

    it.effect("ends Git output past the cap inside an uninterruptible caller", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* makeTmpDir();
        const run = (args: ReadonlyArray<string>, options: Partial<GitVcsDriver.ExecuteGitInput>) =>
          driver.execute({
            operation: "test.outputPastCap",
            cwd,
            args,
            timeoutMs: null,
            ...options,
          });
        yield* run(["init", "-q"], {});
        const blob = (yield* run(["hash-object", "-w", "--stdin"], {
          stdin: "x".repeat(4 * 1024 * 1024),
        })).stdout.trim();
        const readBlob = (appendTruncationMarker: boolean) =>
          run(["cat-file", "blob", blob], { maxOutputBytes: 1000, appendTruncationMarker }).pipe(
            Effect.uninterruptible,
          );

        const truncated = yield* readBlob(true);
        assert.equal(truncated.stdout.length, 1000);
        assert.isTrue(truncated.stdoutTruncated);

        const error = yield* readBlob(false).pipe(Effect.flip);
        assert.include(error.detail, "printed more than SSHCode can read");
      }),
    );

    it.effect(
      "counts patch bytes after a split numstat separator and rejects incomplete stats",
      () =>
        Effect.gen(function* () {
          const stats = "1\t0\tnaïve.txt\0";
          const spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeSuccessfulHandle(""),
                stdout: Stream.encodeText(Stream.make(stats, "\0ééé")),
              }),
            ),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const read = (numstatPrefixLimit: number) =>
            driver.execute({
              operation: "test.diffLimit",
              cwd: "/repo",
              args: ["diff", "--numstat", "-z", "--patch"],
              numstatPrefixLimit,
              maxOutputBytes: 4,
              appendTruncationMarker: true,
            });
          const bytes = Buffer.byteLength(stats);
          const result = yield* read(bytes + 1);
          assert.equal(result.stdout, stats + "\0éé");
          assert.isTrue(result.stdoutTruncated);
          assert.include((yield* Effect.flip(read(bytes - 1))).detail, "printed more");
        }),
    );

    it.effect("reads GBK output that the cap cuts inside a character", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* makeTmpDir();
        const path = yield* Path.Path;
        const files = yield* FileSystem.FileSystem;
        const run = (args: ReadonlyArray<string>, maxOutputBytes?: number) =>
          driver.execute({
            operation: "test.gbkPastCap",
            cwd,
            args,
            ...(maxOutputBytes === undefined
              ? {}
              : { maxOutputBytes, appendTruncationMarker: true }),
          });
        yield* run(["init", "-q"]);
        // "中文字" in GBK, two bytes each: five bytes end inside the third character.
        yield* files.writeFile(path.join(cwd, "gbk.txt"), Buffer.from("d6d0cec4d7d6", "hex"));
        const blob = (yield* run(["hash-object", "-w", "gbk.txt"])).stdout.trim();
        const cut = yield* run(["cat-file", "blob", blob], 5);
        assert.isTrue(cut.stdoutTruncated);
        assert.equal(cut.stdout, "中文\uFFFD");
      }),
    );

    it.effect("keeps line callbacks flowing past the output cap when asked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // 4 KiB of multi-byte lines, well past a 512-byte cap; the last line
        // is the one a failure surface would need.
        const lines: Array<string> = [];
        const result = yield* driver.execute({
          operation: "GitVcsDriver.test.callbacksPastCap",
          cwd,
          args: [
            "-c",
            'alias.spew=!for i in $(seq 1 128); do printf "é%03d\\n" $i >&2; done; echo fatal: last line >&2',
            "spew",
          ],
          maxOutputBytes: 512,
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          progress: { onStderrLine: (line) => Effect.sync(() => void lines.push(line)) },
        });

        assert.isTrue(result.stderrTruncated);
        assert.isAtMost(result.stderr.length, 600);
        assert.equal(lines.length, 129);
        assert.equal(lines[0], "é001");
        assert.equal(lines[127], "é128");
        assert.equal(lines.at(-1), "fatal: last line");
        // No replacement characters: the cap landing inside "é" is invisible to callbacks.
        assert.isFalse(lines.some((line) => line.includes("\uFFFD")));
      }),
    );

    it.effect("recovers a structurally identified missing cwd as a non-repository", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "missing");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const [localStatus, remoteStatus, refs] = yield* Effect.all([
          driver.statusDetails(cwd),
          driver.statusDetailsRemote(cwd, { refreshUpstream: false }),
          driver.listRefs({ cwd }),
        ]);

        assert.equal(localStatus.isRepo, false);
        assert.equal(remoteStatus.isRepo, false);
        assert.equal(refs.isRepo, false);
        assert.deepStrictEqual(refs.refs, []);
      }),
    );

    it.effect("does not wrap a remove-worktree command failure in a synthetic error", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const notAWorktree = pathService.join(cwd, "not-a-worktree");
        yield* fileSystem.makeDirectory(notAWorktree);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });

        const error = yield* driver.removeWorktree({ cwd, path: notAWorktree }).pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.removeWorktree",
          command: "git",
          argumentCount: 5,
          cwd,
        });
        assert.notProperty(error, "cause");
        assert.notProperty(error, "stderr");
        assert.equal(error.detail, "Git could not remove the worktree.");
      }),
    );
  });

  describe("review diff previews", () => {
    it.effect("reads the review base and the branch's starting commit together", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const topic = "Topic/one.two+3";
        yield* git(cwd, ["checkout", "-b", topic]);
        yield* writeTextFile(cwd, "README.md", "already on the branch\n");
        yield* git(cwd, ["commit", "-am", "prior work"]);
        const start = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["config", `branch.${topic}.sshcode-start-commit`, start]);
        yield* writeTextFile(cwd, "added.txt", "untracked\n");

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let reads = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.some(
              (arg) => arg.includes("gh-merge-base") || arg.includes("sshcode-start-commit"),
            )
          )
            reads++;
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const first = yield* driver.getReviewDiffPreview({ cwd });
        assert.include(first.sources[1]!.diff, "+untracked");
        assert.notInclude(first.sources[1]!.diff, "+already on the branch");
        assert.equal(reads, 1);

        // Naming a base takes precedence over the recorded starting commit, even on a repeat.
        yield* git(cwd, ["config", `branch.${topic}.gh-merge-base`, initialBranch]);
        const next = yield* driver.getReviewDiffPreview({ cwd });
        assert.include(next.sources[1]!.diff, "+already on the branch");
        assert.include(next.sources[1]!.diff, "+untracked");
        assert.equal(reads, 2);
      }),
    );

    it.effect("reads one patch when Changes and Uncommitted start at the same commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* writeTextFile(cwd, "README.md", "first edit\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let patches = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("--patch"))
            patches++;
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const preview = driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const first = yield* preview;
        assert.equal(first.sources.length, 2);
        assert.include(first.sources[0]!.diff, "+first edit");
        assert.equal(first.sources[0]!.diffHash, first.sources[1]!.diffHash);
        assert.equal(patches, 1);

        yield* git(cwd, ["commit", "-am", "first edit"]);
        yield* writeTextFile(cwd, "README.md", "next edit\n");
        const next = yield* preview;
        assert.include(next.sources[0]!.diff, "-first edit");
        assert.notInclude(next.sources[1]!.diff, "-first edit");
        assert.include(next.sources[1]!.diff, "+next edit");
      }),
    );

    it.effect("gets a file's patch and counts from one read even if an agent edits it again", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "first edit\n");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let reads = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("diff") &&
            ++reads === 2
          )
            return fs
              .writeFileString(path.join(cwd, "README.md"), "second edit\nmore\n")
              .pipe(Effect.andThen(delegate.spawn(command)));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "README.md", previousPath: null, sourceKind: "working-tree" },
        });
        const source = preview.sources.find((item) => item.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          { path: "README.md", previousPath: null, additions: 1, deletions: 1 },
        ]);
        assert.include(source.diff, "+first edit");
        assert.notInclude(source.diff, "\0");
        assert.equal(reads, 1);
      }),
    );

    it.effect("an edit during a slow count cannot change the saved totals for a staged file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* Effect.forEach(
          Array.from({ length: 300 }, (_, index) => index),
          (index) => writeTextFile(cwd, `added/${index}.txt`, "on the branch\n"),
          { concurrency: 16, discard: true },
        );
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "many changes"]);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let edited = false;
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            !edited &&
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("--numstat") &&
            command.args.includes(":(top,literal)README.md")
          ) {
            edited = true;
            return fs
              .writeFileString(path.join(cwd, "README.md"), "working\ncopy\n")
              .pipe(Effect.andThen(delegate.spawn(command)));
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const preview = driver
          .getReviewDiffPreview({ cwd, baseRef: initialBranch })
          .pipe(
            Effect.map(({ sources }) => sources.find((source) => source.kind === "branch-range")!),
          );
        yield* preview;
        yield* writeTextFile(cwd, "README.md", "staged\n");
        yield* git(cwd, ["add", "README.md"]);
        const working = yield* preview;
        assert.isTrue(edited);
        assert.equal(working.files!.find((file) => file.path === "README.md")?.additions, 2);
        yield* git(cwd, ["restore", "README.md"]);
        const staged = yield* preview;
        assert.equal(staged.files!.find((file) => file.path === "README.md")?.additions, 1);
        assert.include(staged.diff, "+staged");
        assert.include(staged.diff, "+on the branch");
      }),
    );

    it.effect("loads repository-relative files from a nested project directory", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature/nested"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "committed\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "nested file"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "changed\n");
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const nestedCwd = path.join(cwd, "nested");
        const preview = yield* driver.getReviewDiffPreview({
          cwd: nestedCwd,
          baseRef: initialBranch,
        });
        assert.equal(
          preview.sources.find((source) => source.kind === "working-tree")!.files!.length,
          2,
        );
        for (const source of preview.sources) {
          for (const file of source.files ?? []) {
            const scoped = yield* driver.getReviewDiffPreview({
              cwd: nestedCwd,
              baseRef: initialBranch,
              file: { path: file.path, previousPath: file.previousPath, sourceKind: source.kind },
            });
            const patch = scoped.sources.find((item) => item.kind === source.kind)!;
            assert.deepStrictEqual(patch.files, [countsOnly(file)]);
            assert.include(patch.diff, `b/${file.path}`);
          }
        }
      }),
    );

    it.effect("keeps the full patch allowance and complete counts for a very large file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(
          cwd,
          "README.md",
          "a long line of changed text for the preview\n".repeat(30_000),
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "README.md", previousPath: null, sourceKind: "working-tree" },
        });
        const source = preview.sources.find((item) => item.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          { path: "README.md", previousPath: null, additions: 30_000, deletions: 1 },
        ]);
        assert.isTrue(source.truncated);
        assert.equal(source.diff.length, 1024 * 1024);
      }),
    );

    it.effect("reads complete tracked and untracked manifests beyond 1 MB", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const mergeBase = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked content\n");
        const paths = Array.from({ length: 5000 }, (_, index) => `${"a".repeat(220)}-${index}.txt`);
        const stats = paths.map((path) => `1\t0\t${path}\0`).join("");
        const untracked = [...paths, "untracked.txt"].join("\0") + "\0";
        assert.isAbove(stats.length, 1024 * 1024);
        assert.isAbove(untracked.length, 1024 * 1024);
        let readLargeUntracked = false;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            if (command.args.includes("--numstat") && command.args.includes(mergeBase)) {
              return Effect.succeed(makeSuccessfulHandle(stats));
            }
            if (command.args.includes("ls-files") && command.args.includes("--others")) {
              return Effect.succeed(makeSuccessfulHandle(readLargeUntracked ? untracked : ""));
            }
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const branch = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
        });
        const files = branch.sources.find((source) => source.kind === "branch-range")!.files!;
        assert.equal(files.length, paths.length);
        assert.equal(files.at(-1)?.path, paths.at(-1));
        assert.equal(
          files.reduce((total, file) => total + file.additions, 0),
          paths.length,
        );
        readLargeUntracked = true;
        const dirty = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "untracked.txt", previousPath: null, sourceKind: "working-tree" },
        });
        const source = dirty.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          { path: "untracked.txt", previousPath: null, additions: 1, deletions: 0 },
        ]);
        assert.include(source.diff, "+untracked content");
      }),
    );

    it.effect("propagates patch failures instead of reporting an empty complete diff", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--patch")
            ? Effect.succeed(makeNonRepositoryHandle())
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const result = yield* driver.getReviewDiffPreview({ cwd }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.equal(result.failure.operation, "GitVcsDriver.getReviewDiffPreview.patch");
        }
      }),
    );

    it.effect("drops an unterminated path from truncated NUL-separated git output", () =>
      Effect.sync(() => {
        const paths = splitNullSeparatedGitStdoutPaths({
          stdout: "complete.txt\0partial",
          stdoutTruncated: true,
        });

        assert.deepStrictEqual(paths, ["complete.txt"]);
      }),
    );

    it.effect("keeps the final path when NUL-separated git output is complete", () =>
      Effect.sync(() => {
        const paths = splitNullSeparatedGitStdoutPaths({
          stdout: "complete.txt\0final.txt",
          stdoutTruncated: false,
        });

        assert.deepStrictEqual(paths, ["complete.txt", "final.txt"]);
      }),
    );

    it.effect("honors whitespace filtering for worktree and branch previews", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/whitespace"]);
        yield* writeTextFile(cwd, "README.md", "#  test\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "change whitespace"]);
        yield* writeTextFile(cwd, "README.md", "#   test\n");

        const included = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          ignoreWhitespace: false,
        });
        const ignored = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          ignoreWhitespace: true,
        });

        assert.isNotEmpty(included.sources.find((source) => source.kind === "working-tree")?.diff);
        assert.isNotEmpty(included.sources.find((source) => source.kind === "branch-range")?.diff);
        assert.strictEqual(
          ignored.sources.find((source) => source.kind === "working-tree")?.diff,
          "",
        );
        assert.deepStrictEqual(
          ignored.sources.find((source) => source.kind === "working-tree")?.files,
          [],
        );
        assert.deepStrictEqual(
          ignored.sources.find((source) => source.kind === "branch-range")?.files,
          [],
        );
        assert.strictEqual(
          ignored.sources.find((source) => source.kind === "branch-range")?.diff,
          "",
        );
      }),
    );

    it.effect("keeps a/ and b/ patch prefixes when the repository disables them", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.noprefix", "true"]);
        yield* git(cwd, ["config", "diff.mnemonicPrefix", "true"]);
        yield* git(cwd, ["checkout", "-b", "feature/noprefix"]);
        yield* writeTextFile(cwd, "README.md", "# committed change\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "committed change"]);
        yield* writeTextFile(cwd, "README.md", "# dirty change\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          ignoreWhitespace: false,
        });

        const workingTree = preview.sources.find((source) => source.kind === "working-tree")?.diff;
        const branchRange = preview.sources.find((source) => source.kind === "branch-range")?.diff;
        assert.include(workingTree, "diff --git a/README.md b/README.md");
        assert.include(workingTree, "+++ b/untracked.txt");
        assert.include(branchRange, "diff --git a/README.md b/README.md");
      }),
    );

    it.effect("keeps unchanged blank lines when diff.suppressBlankEmpty is set", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.suppressBlankEmpty", "true"]);
        yield* writeTextFile(cwd, "README.md", "one\n\nthree\n");
        yield* git(cwd, ["commit", "-am", "blank line"]);
        yield* writeTextFile(cwd, "README.md", "one\n\n3\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd });

        const workingTree = preview.sources.find((source) => source.kind === "working-tree")?.diff;
        assert.include(workingTree, "@@ -1,3 +1,3 @@\n one\n \n-three\n+3\n");
      }),
    );

    it.effect("shows a moved submodule when diff.submodule is set to log", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const moveSubmoduleTo = (commit: string) =>
          git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${commit},module`]).pipe(
            Effect.andThen(git(cwd, ["commit", "-m", "submodule"])),
          );
        yield* git(cwd, ["config", "diff.submodule", "log"]);
        // An empty folder is a submodule nobody checked out.
        yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fileSystem) => fileSystem.makeDirectory(`${cwd}/module`)),
        );
        yield* moveSubmoduleTo("1".repeat(40));
        yield* git(cwd, ["checkout", "-b", "feature/submodule"]);
        yield* moveSubmoduleTo("2".repeat(40));

        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          ignoreWhitespace: false,
        });

        const branchRange = preview.sources.find((source) => source.kind === "branch-range")?.diff;
        assert.include(branchRange, "diff --git a/module b/module");
        assert.include(branchRange, `+Subproject commit ${"2".repeat(40)}`);

        yield* writeTextFile(cwd, ".gitmodules", '[submodule "module"]\n\tpath = module\n');
        yield* git(cwd, ["config", "diff.ignoreSubmodules", "all"]);
        yield* git(cwd, ["update-index", "--cacheinfo", `160000,${"3".repeat(40)},module`]);
        const changed = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const patch = (kind: string) =>
          changed.sources.find((source) => source.kind === kind)?.diff;
        assert.include(patch("working-tree"), `+Subproject commit ${"3".repeat(40)}`);
        assert.include(patch("branch-range"), `+Subproject commit ${"3".repeat(40)}`);
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.equal(status.branchChanges?.files, 2);
        assert.equal(yield* git(cwd, ["config", "diff.ignoreSubmodules"]), "all");
      }),
    );

    it.effect("keeps untracked filenames with pathspec magic in the review", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, ":(exclude)after.ts", "literal pathspec contents\n");
        yield* writeTextFile(cwd, "ordinary.ts", "ordinary contents\n");
        const indexBefore = yield* git(cwd, ["ls-files", "--stage"]);

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

        assert.include(diff, "+literal pathspec contents");
        assert.include(diff, "+ordinary contents");
        const scoped = yield* driver.getReviewDiffPreview({
          cwd,
          file: {
            path: ":(exclude)after.ts",
            previousPath: null,
            sourceKind: "working-tree",
          },
        });
        const scopedSource = scoped.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(scopedSource.files, [
          { path: ":(exclude)after.ts", previousPath: null, additions: 1, deletions: 0 },
        ]);
        assert.include(scopedSource.diff, "+literal pathspec contents");
        assert.notInclude(scopedSource.diff, "ordinary.ts");
        assert.strictEqual(yield* git(cwd, ["ls-files", "--stage"]), indexBefore);
      }),
    );

    it.effect("detects an unstaged rename with edits without mutating a split index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "before.ts", "one\ntwo\nthree\nfour\nfive\n");
        yield* git(cwd, ["add", "before.ts"]);
        yield* git(cwd, ["commit", "-m", "add source file"]);
        yield* git(cwd, ["config", "core.splitIndex", "true"]);
        yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
        yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
        yield* git(cwd, ["update-index", "--split-index"]);
        const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
        const indexHashBefore = yield* git(cwd, ["hash-object", indexPath]);
        const gitDirValue = yield* git(cwd, ["rev-parse", "--git-dir"]);
        const gitDir = pathService.isAbsolute(gitDirValue)
          ? gitDirValue
          : pathService.resolve(cwd, gitDirValue);
        const sharedIndexesBefore = (yield* fileSystem.readDirectory(gitDir))
          .filter((entry) => entry.startsWith("sharedindex."))
          .sort();
        assert.isNotEmpty(sharedIndexesBefore);
        yield* fileSystem.rename(
          pathService.join(cwd, "before.ts"),
          pathService.join(cwd, "after.ts"),
        );
        yield* writeTextFile(cwd, "after.ts", "one\ntwo\nTHREE\nfour\nfive\n");

        const commands: Array<ReadonlyArray<string>> = [];
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const countedDriver = yield* GitVcsDriver.make.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...realSpawner,
            spawn: (command) => {
              if (command._tag === "StandardCommand") commands.push(command.args);
              return realSpawner.spawn(command);
            },
          }),
        );
        const preview = yield* countedDriver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        assert.isTrue(commands.some((args) => args.includes("--intent-to-add")));
        assert.isFalse(commands.some((args) => args.includes("--no-split-index")));
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";
        const indexHashAfter = yield* git(cwd, ["hash-object", indexPath]);
        const sharedIndexesAfter = (yield* fileSystem.readDirectory(gitDir))
          .filter((entry) => entry.startsWith("sharedindex."))
          .sort();

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "after.ts",
            previousPath: "before.ts",
            additions: 1,
            deletions: 1,
            status: "renamed",
          },
        ]);
        const scoped = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "after.ts", previousPath: "before.ts", sourceKind: "working-tree" },
        });
        const scopedSource = scoped.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(scopedSource.files, source.files!.map(countsOnly));
        assert.equal(scopedSource.diff, diff);
        assert.include(diff, "rename from before.ts");
        assert.include(diff, "rename to after.ts");
        assert.include(diff, "-three");
        assert.include(diff, "+THREE");
        assert.strictEqual(diff.match(/^diff --git /gm)?.length, 1);
        assert.strictEqual(indexHashAfter, indexHashBefore);
        assert.deepStrictEqual(sharedIndexesAfter, sharedIndexesBefore);
      }),
    );

    it.effect("keeps tracked changes visible when untracked discovery fails", () =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const failingLsFilesSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die("expected a standard Git command");
          }
          return command.args[0] === "ls-files" && command.args[1] === "--others"
            ? Effect.succeed(makeNonRepositoryHandle())
            : delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingLsFilesSpawner),
          Effect.provide(layerServerConfig),
        );
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
        );
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

        assert.include(diff, "-# test");
        assert.include(diff, "+# tracked change");
      }),
    );

    it.effect("preserves a staged deletion when the removed path still exists", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "removed.txt", "remove me\n");
        yield* git(cwd, ["add", "removed.txt"]);
        yield* git(cwd, ["commit", "-m", "add removable file"]);
        yield* git(cwd, ["rm", "--cached", "removed.txt"]);

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

        assert.include(diff, "deleted file mode");
        assert.include(diff, "-remove me");
        assert.notInclude(diff, "new file mode");
      }),
    );

    it.effect("keeps untracked files visible before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* writeTextFile(cwd, "untracked.txt", "visible before HEAD\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff, "visible before HEAD");
        assert.equal(source?.truncated, false);
      }),
    );

    it.effect.each([false, true])(
      "keeps the preceding second cached in review previews (split: %s)",
      (splitIndex) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, ".gitattributes", "stable.txt filter=probe\n");
          yield* writeTextFile(cwd, "stable.txt", "unchanged\n");
          yield* writeTextFile(
            cwd,
            ".git/filter.cjs",
            'require("node:fs").appendFileSync(".git/filter-runs", "read\\n"); process.stdin.pipe(process.stdout);',
          );
          yield* git(cwd, ["config", "filter.probe.clean", "node .git/filter.cjs"]);
          yield* fs.utimes(path.join(cwd, "stable.txt"), 1_699_999_999.5, 1_699_999_999.5);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "cache stable file"]);
          if (splitIndex) yield* git(cwd, ["update-index", "--split-index"]);
          const indexPath = path.join(cwd, ".git", "index");
          yield* fs.utimes(indexPath, 1_700_000_000, 1_700_000_000);
          const originalIndex = yield* fs.readFile(indexPath);
          const originalMtime = (yield* fs.stat(indexPath)).mtime;
          yield* writeTextFile(cwd, ".git/filter-runs", "");
          yield* writeTextFile(cwd, "untracked.txt", "new\n");
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          assert.deepStrictEqual(
            preview.sources.find((source) => source.kind === "working-tree")!.files,
            [
              {
                path: "untracked.txt",
                previousPath: null,
                additions: 1,
                deletions: 0,
                status: "added",
              },
            ],
          );
          assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/filter-runs")), "");
          assert.deepStrictEqual(yield* fs.readFile(indexPath), originalIndex);
          assert.deepStrictEqual((yield* fs.stat(indexPath)).mtime, originalMtime);
        }),
    );

    it.effect.each([
      [1_700_000_000, false],
      [1_700_000_000.9999, false],
      [1_700_000_000, true],
      [1_700_000_000.9999, true],
    ] as const)(
      "preserves same-size edits with a racy review index (%s, split: %s)",
      ([timestamp, splitIndex]) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const filePath = path.join(cwd, "tracked.txt");
          const indexPath = path.join(cwd, ".git", "index");
          // Reproduce a same-timestamp edit without relying on filesystem clock resolution.
          yield* git(cwd, ["config", "core.trustctime", "false"]);
          yield* writeTextFile(cwd, "tracked.txt", "before\n");
          yield* fileSystem.utimes(filePath, timestamp, timestamp);
          yield* git(cwd, ["add", "tracked.txt"]);
          yield* git(cwd, ["commit", "-m", "record racy file"]);
          if (splitIndex) yield* git(cwd, ["update-index", "--split-index"]);
          yield* fileSystem.utimes(indexPath, timestamp, timestamp);
          const originalIndex = yield* fileSystem.readFile(indexPath);
          const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
          yield* writeTextFile(cwd, "tracked.txt", "after!\n");
          yield* fileSystem.utimes(filePath, timestamp, timestamp);
          yield* writeTextFile(cwd, "untracked.txt", "new\n");

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.deepStrictEqual(dirty.files, [
            {
              path: "tracked.txt",
              previousPath: null,
              additions: 1,
              deletions: 1,
              status: "modified",
            },
            {
              path: "untracked.txt",
              previousPath: null,
              additions: 1,
              deletions: 0,
              status: "added",
            },
          ]);
          assert.include(dirty.diff, "-before");
          assert.include(dirty.diff, "+after!");
          assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), originalIndex);
          assert.deepStrictEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
        }),
    );

    // POSIX fails the exit code on the signal; Windows' taskkill /F exits 1.
    it.effect.each(["signal", "taskkill"] as const)(
      "reads only a stopped bounded patch when untracked files are over budget (%s)",
      (killedExit) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "README.md", "# tracked change\n");
          const untracked = Array.from({ length: 5001 }, (_, index) => `u-${index}.txt\0`).join("");
          const chunk = new TextEncoder().encode(`+${"x".repeat(1023)}`);
          const patchChunks = 1024;
          let emittedPatchChunks = 0;
          let patchKilled = false;
          let numstatReads = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args.includes("--numstat")) numstatReads += 1;
              if (command.args.includes("ls-files") && command.args.includes("--others")) {
                return Effect.succeed(makeSuccessfulHandle(untracked));
              }
              if (command.args.includes("--patch")) {
                return Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    ...makeSuccessfulHandle(""),
                    exitCode: Effect.suspend(() =>
                      patchKilled && killedExit === "taskkill"
                        ? Effect.succeed(ChildProcessSpawner.ExitCode(1))
                        : patchKilled
                          ? Effect.fail(
                              PlatformError.systemError({
                                _tag: "Unknown",
                                module: "ChildProcess",
                                method: "exitCode",
                              }),
                            )
                          : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    ),
                    kill: () =>
                      Effect.sync(() => {
                        patchKilled = true;
                      }),
                    // One chunk per pull, like a pipe, until killed or out of output.
                    stdout: Stream.fromEffectRepeat(
                      Effect.sync(() => {
                        emittedPatchChunks += 1;
                        return chunk;
                      }),
                    ).pipe(
                      Stream.takeWhile(() => !patchKilled && emittedPatchChunks <= patchChunks),
                    ),
                  }),
                );
              }
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const preview = yield* driver.getReviewDiffPreview({
            cwd,
          });

          // The file list stays honestly unknown, with the bounded patch in its place.
          const source = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.isUndefined(source.files);
          assert.isTrue(source.truncated);
          assert.isAbove(source.diff.length, 0);
          assert.isAtMost(source.diff.length, 120_000 + 64);
          // Statistics the partial preview drops are not read, and Git stops at the cap.
          assert.equal(numstatReads, 0);
          assert.isTrue(patchKilled);
          assert.isBelow(emittedPatchChunks, patchChunks);
        }),
    );

    it.effect("counts no lines in a PDF whose first 8 KB has no NUL byte", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const header = "%PDF-1.4\n" + "1 0 obj << /Type /Catalog >> endobj\n".repeat(250);
        const body = new Uint8Array(4000).map((_, index) => (index % 40 === 39 ? 10 : index % 7));
        yield* (yield* FileSystem.FileSystem).writeFile(
          (yield* Path.Path).join(cwd, "Watch Later.pdf"),
          new Uint8Array([...new TextEncoder().encode(header), ...body]),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(
          source.files?.map((file) => [file.path, file.additions, file.deletions]),
          [["Watch Later.pdf", 0, 0]],
        );
        assert.include(source.diff, "Binary files /dev/null and b/Watch Later.pdf differ");
        assert.notInclude(source.diff, "%PDF-1.4");

        yield* git(cwd, ["config", "color.ui", "always"]);
        yield* git(cwd, ["add", "Watch Later.pdf"]);
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(
          [status.workingTree.insertions, status.workingTree.deletions, status.branchChanges],
          [0, 0, { baseRef: null, files: 1, insertions: 0, deletions: 0 }],
        );
        const context = yield* driver.prepareCommitContext(cwd);
        assert.notInclude(context?.stagedPatch, "%PDF-1.4");
        assert.include(context?.stagedPatch, "Binary files /dev/null and b/Watch Later.pdf differ");
        yield* git(cwd, ["commit", "-m", "add pdf"]);
        const range = yield* driver.readRangeContext(cwd, "HEAD~1");
        assert.notInclude(range.diffPatch, "%PDF-1.4");
        assert.include(range.diffPatch, "Binary files /dev/null and b/Watch Later.pdf differ");
      }),
    );

    // A pull request made without a model is named after these lines.
    it.effect(
      "lists commits by their subject where Git is set to add colors and branch names",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["config", "log.decorate", "short"]);
          yield* git(cwd, ["config", "color.ui", "always"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Add the search box"]);
          const range = yield* (yield* GitVcsDriver.GitVcsDriver).readRangeContext(cwd, "HEAD~1");
          assert.match(range.commitSummary, /^[0-9a-f]+ Add the search box\n$/);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "lists signed commits by their subject where Git is set to show signatures",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* showSignatures(yield* makeTmpDir(), (args) => git(cwd, args));
          yield* git(cwd, ["commit", "-S", "--allow-empty", "-m", "Add the search box"]);
          const range = yield* (yield* GitVcsDriver.GitVcsDriver).readRangeContext(cwd, "HEAD~1");
          assert.match(range.commitSummary, /^[0-9a-f]+ Add the search box\n$/);
        }),
    );

    it.effect("keeps complete stats for files beyond the combined patch limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const largeContents = "a long line of changed content for the diff preview\n".repeat(4000);
        yield* git(cwd, ["checkout", "-b", "feature/large"]);
        yield* writeTextFile(cwd, "a-large.txt", largeContents);
        yield* writeTextFile(cwd, "z-last.txt", "last file\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "large change"]);
        yield* writeTextFile(cwd, "a-large.txt", largeContents.replaceAll("changed", "updated"));
        yield* writeTextFile(cwd, "z-last.txt", "last file updated\n");
        yield* writeTextFile(cwd, "untracked.txt", largeContents);

        const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const branch = preview.sources.find((source) => source.kind === "branch-range")!;
        const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.isTrue(branch.truncated);
        assert.isTrue(dirty.truncated);
        assert.notInclude(branch.diff, "z-last.txt");
        for (const source of [branch, dirty]) {
          for (const file of source.files ?? []) {
            const individual = yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              file: { path: file.path, previousPath: file.previousPath, sourceKind: source.kind },
            });
            const patch = individual.sources.find((candidate) => candidate.kind === source.kind)!;
            assert.isFalse(patch.truncated);
            assert.deepStrictEqual(patch.files, [countsOnly(file)]);
            assert.include(patch.diff, `b/${file.path}`);
            assert.isEmpty(
              individual.sources.find((candidate) => candidate.kind !== source.kind)!.diff,
            );
          }
        }

        assert.deepStrictEqual(branch.files, [
          {
            path: "a-large.txt",
            previousPath: null,
            additions: 4000,
            deletions: 0,
            status: "added",
          },
          {
            path: "untracked.txt",
            previousPath: null,
            additions: 4000,
            deletions: 0,
            status: "added",
          },
          { path: "z-last.txt", previousPath: null, additions: 1, deletions: 0, status: "added" },
        ]);
        assert.deepStrictEqual(dirty.files, [
          {
            path: "a-large.txt",
            previousPath: null,
            additions: 4000,
            deletions: 4000,
            status: "modified",
          },
          {
            path: "untracked.txt",
            previousPath: null,
            additions: 4000,
            deletions: 0,
            status: "added",
          },
          {
            path: "z-last.txt",
            previousPath: null,
            additions: 1,
            deletions: 1,
            status: "modified",
          },
        ]);
      }),
    );

    it.effect("preserves renames, unusual paths, modes, and binary statistics", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "mode-only.sh", "echo unchanged\n");
        yield* git(cwd, ["add", "mode-only.sh"]);
        yield* git(cwd, ["commit", "-m", "add executable candidate"]);
        yield* git(cwd, ["checkout", "-b", "feature/paths"]);
        yield* git(cwd, ["mv", "README.md", "renamed.md"]);
        yield* writeTextFile(cwd, "[literal].txt", "literal\n");
        yield* writeTextFile(cwd, " leading.txt", "whitespace path\n");
        yield* writeTextFile(cwd, "l.txt", "other\n");
        yield* writeTextFile(cwd, "binary.dat", "binary\0data");
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* writeTextFile(cwd, "tab\tand\nnewline.txt", "unusual path\n");
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["update-index", "--chmod=+x", "mode-only.sh"]);
        // The branch range diffs the merge base against the working tree, so the file on
        // disk carries the mode too, as after a real chmod; where git trusts the executable
        // bit, an index-only mode reads as unchanged.
        yield* (yield* FileSystem.FileSystem).chmod(
          (yield* Path.Path).join(cwd, "mode-only.sh"),
          0o755,
        );
        yield* git(cwd, ["commit", "-m", "rename and add files"]);
        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
        });
        const branch = preview.sources.find((source) => source.kind === "branch-range")!;
        for (const path of ["renamed.md", "[literal].txt", " leading.txt", "mode-only.sh"]) {
          const stat = branch.files!.find((file) => file.path === path)!;
          const request = yield* decodeReviewDiffPreviewInput({
            cwd,
            baseRef: initialBranch,
            file: { path, previousPath: stat.previousPath, sourceKind: "branch-range" },
          });
          const result = yield* driver.getReviewDiffPreview(request);
          const scoped = result.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(scoped.files, [countsOnly(stat)]);
          assert.notInclude(scoped.diff, "b/l.txt");
          if (path === "renamed.md") assert.include(scoped.diff, "rename from README.md");
          if (path === "mode-only.sh") {
            assert.include(scoped.diff, "old mode 100644");
            assert.include(scoped.diff, "new mode 100755");
          }
        }
        assert.include(branch.diff, "rename from README.md");
        assert.include(branch.diff, "rename to renamed.md");
        assert.deepInclude(branch.files ?? [], {
          path: "renamed.md",
          previousPath: "README.md",
          additions: 0,
          deletions: 0,
          status: "renamed",
        });
        assert.deepInclude(branch.files ?? [], {
          path: "binary.dat",
          previousPath: null,
          additions: 0,
          deletions: 0,
          status: "added",
        });
        if ((yield* HostProcess.Platform) !== "win32") {
          assert.deepInclude(branch.files ?? [], {
            path: "tab\tand\nnewline.txt",
            previousPath: null,
            additions: 1,
            deletions: 0,
            status: "added",
          });
        }
      }),
    );

    it.effect("reports staged and untracked changes before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(dirty.files, [
          { path: "staged.txt", previousPath: null, additions: 1, deletions: 0, status: "added" },
          {
            path: "untracked.txt",
            previousPath: null,
            additions: 1,
            deletions: 0,
            status: "added",
          },
        ]);
        assert.include(dirty.diff, "b/staged.txt");
        assert.include(dirty.diff, "b/untracked.txt");
      }),
    );

    it.effect("loads full file contents for working-tree diff expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "nested/.keep", "");
        yield* writeTextFile(cwd, "README.md", "# changed\nunchanged context\n");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(pathService.join(cwd, "nested")),
        );

        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# changed\nunchanged context\n");
      }),
    );

    it.effect("never lets a base ref that looks like an option make git write a file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const outside = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        for (const sourceKind of ["working-tree", "branch-range"] as const) {
          yield* driver
            .getReviewDiffFileContents(
              makeReviewDiffFileContentsInput(cwd, {
                sourceKind,
                baseRef: `--output=${pathService.join(outside, "written")}`,
              }),
            )
            .pipe(Effect.result);
        }

        assert.deepStrictEqual(yield* fileSystem.readDirectory(outside), []);
      }),
    );

    it.effect("shows GBK-encoded files as readable text in the review diff and expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const before = "// GBK 初始中文注释\nint a = 1;\n";
        const after = "// GBK 修改后的中文注释\nint a = 2;\n";
        const utf8Before = "// UTF8 初始中文注释\nint u = 1;\n";
        const utf8After = "// UTF8 修改后的中文注释\nint u = 2;\n";
        const writeMain = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(pathService.join(cwd, "main.c"), Buffer.from(hex, "hex")),
          );
        yield* writeMain("2f2f2047424b20b3f5cabcd6d0cec4d7a2cacd0a696e742061203d20313b0a");
        yield* writeTextFile(cwd, "utf8.c", utf8Before);
        yield* git(cwd, ["add", "main.c", "utf8.c"]);
        yield* git(cwd, ["commit", "-m", "add encoded files"]);
        yield* writeMain("2f2f2047424b20d0deb8c4baf3b5c4d6d0cec4d7a2cacd0a696e742061203d20323b0a");
        yield* writeTextFile(cwd, "utf8.c", utf8After);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-// GBK 初始中文注释");
        assert.include(diff, "+// GBK 修改后的中文注释");
        assert.include(diff, "-// UTF8 初始中文注释");
        assert.include(diff, "+// UTF8 修改后的中文注释");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
        );
        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );

    it.effect("uses lenient UTF-8 for Latin-1 bytes in the review diff and expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const file = pathService.join(cwd, "latin1.txt");
        const before = Buffer.from("naïve\ncafé\ncafé_\n", "latin1");
        // A genuine GBK run still cannot override the false GB18030 match inside "naïve".
        const mixed = Buffer.concat([
          Buffer.from("b3f5cabcd6d0cec4", "hex"),
          Buffer.from(" naïve", "latin1"),
        ]);
        const after = Buffer.concat([
          Buffer.from("résumé\ngarçon\n", "latin1"),
          mixed,
          Buffer.from("\n"),
        ]);
        yield* Effect.sync(() => NodeFS.writeFileSync(file, before));
        yield* git(cwd, ["add", "latin1.txt"]);
        yield* git(cwd, ["commit", "-m", "add Latin-1 text"]);
        yield* Effect.sync(() => NodeFS.writeFileSync(file, after));
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        for (const line of [
          "-na�ve",
          "-caf�",
          "-caf�_",
          "+r�sum�",
          "+gar�on",
          `+${mixed.toString("utf8")}`,
        ]) {
          assert.include(diff, line);
        }
        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "latin1.txt", newPath: "latin1.txt" }),
        );
        assert.deepStrictEqual(contents, {
          oldContents: "na�ve\ncaf�\ncaf�_\n",
          newContents: `r�sum�\ngar�on\n${mixed.toString("utf8")}\n`,
        });
      }),
    );

    it.effect("attributes working-tree filesystem failures to the failing operation", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              changeType: "new",
              oldPath: "missing.ts",
              newPath: "missing.ts",
            }),
          )
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.getReviewDiffFileContents.workingTree.fs.realPath",
          command: "fs.realPath",
          cwd,
          detail: "Could not resolve diff file 'missing.ts'.",
        });
      }),
    );

    it.effect("loads new and deleted files without reading their missing side", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "added.ts", "export const added = true;\n");
        yield* fileSystem.remove(pathService.join(cwd, "README.md"));

        const [added, deleted] = yield* Effect.all([
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              changeType: "new",
              oldPath: "added.ts",
              newPath: "added.ts",
            }),
          ),
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { changeType: "deleted" }),
          ),
        ]);

        assert.deepStrictEqual(added, {
          oldContents: "",
          newContents: "export const added = true;\n",
        });
        // The base can disappear while the panel is open.
        const afterBaseDeletion = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "branch-range",
            baseRef: "removed-branch",
            changeType: "new",
            oldPath: "added.ts",
            newPath: "added.ts",
          }),
        );
        assert.deepStrictEqual(afterBaseDeletion, added);
        assert.deepStrictEqual(deleted, {
          oldContents: "# test\n",
          newContents: "",
        });
      }),
    );

    it.effect("loads merge-base and disk contents for Changes expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/context"]);
        yield* writeTextFile(cwd, "README.md", "# branch change\nunchanged context\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "change readme"]);
        yield* writeTextFile(cwd, "README.md", "# dirty change\nunchanged context\n");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "branch-range",
            baseRef: initialBranch,
            headRef: "feature/context",
          }),
        );

        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# dirty change\nunchanged context\n");
      }),
    );

    it.effect("Changes combines commits, uncommitted edits, and untracked files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const sourceFiles = (
          preview: ReviewDiffPreviewResult,
          kind: "working-tree" | "branch-range",
        ) => preview.sources.find((source) => source.kind === kind)!.files;
        yield* git(cwd, ["checkout", "-b", "feature/combined"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);

        // A fully committed branch has no uncommitted work, but Changes still shows it.
        const clean = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(sourceFiles(clean, "working-tree"), []);
        assert.deepStrictEqual(sourceFiles(clean, "branch-range"), [
          { path: "README.md", previousPath: null, additions: 1, deletions: 0, status: "modified" },
        ]);

        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\ndirty\n");
        yield* writeTextFile(cwd, "new.txt", "new\n");
        const dirty = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const changes = dirty.sources.find((source) => source.kind === "branch-range")!;
        assert.deepStrictEqual(changes.files, [
          { path: "README.md", previousPath: null, additions: 2, deletions: 0, status: "modified" },
          { path: "new.txt", previousPath: null, additions: 1, deletions: 0, status: "added" },
        ]);
        assert.strictEqual(changes.diff.match(/^diff --git a\/README\.md /gm)?.length, 1);
        assert.include(changes.diff, "+dirty");
        assert.deepStrictEqual(sourceFiles(dirty, "working-tree"), [
          { path: "README.md", previousPath: null, additions: 1, deletions: 0, status: "modified" },
          { path: "new.txt", previousPath: null, additions: 1, deletions: 0, status: "added" },
        ]);
      }),
    );

    it.effect("Changes on the default branch compares with its remote copy", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* writeTextFile(cwd, "unpushed.txt", "unpushed\n");
        yield* git(cwd, ["add", "unpushed.txt"]);
        yield* git(cwd, ["commit", "-m", "unpushed"]);

        // Without a remote there is no base, so Changes equals Uncommitted.
        const local = yield* driver.getReviewDiffPreview({ cwd });
        const localChanges = local.sources.find((source) => source.kind === "branch-range")!;
        assert.isNull(localChanges.baseRef);
        assert.deepStrictEqual(localChanges.files, []);

        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD~1:refs/heads/main"]);
        yield* git(cwd, ["fetch", "origin"]);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "origin/main");
        assert.deepStrictEqual(changes.files, [
          { path: "unpushed.txt", previousPath: null, additions: 1, deletions: 0, status: "added" },
        ]);
      }),
    );

    it.effect("Changes accepts an explicit base on a detached HEAD and rejects a bad one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "--detach"]);
        yield* writeTextFile(cwd, "detached.txt", "detached\n");
        yield* git(cwd, ["add", "detached.txt"]);
        yield* git(cwd, ["commit", "-m", "detached work"]);

        const explicit = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(
          explicit.sources.find((source) => source.kind === "branch-range")!.files,
          [
            {
              path: "detached.txt",
              previousPath: null,
              additions: 1,
              deletions: 0,
              status: "added",
            },
          ],
        );
        const implicit = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(
          implicit.sources.find((source) => source.kind === "branch-range")!.files,
          [],
        );
        const error = yield* driver
          .getReviewDiffPreview({ cwd, baseRef: "missing-base" })
          .pipe(Effect.flip);
        assert.strictEqual(error.operation, "GitVcsDriver.resolveReviewMergeBase");
        assert.include(error.message, "There is no branch 'missing-base' any more.");
      }),
    );

    it.effect("Changes compares with the empty tree before the first commit", () =>
      Effect.gen(function* () {
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(upstream);
        yield* git(upstream, ["branch", "-M", "main"]);
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // An unborn main whose remote copy exists must not fail on merge-base.
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["remote", "add", "origin", upstream]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* writeTextFile(cwd, "new.txt", "one\ntwo\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.isNull(changes.baseRef);
        assert.deepStrictEqual(changes.files, [
          { path: "new.txt", previousPath: null, additions: 2, deletions: 0, status: "added" },
        ]);
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          files: 1,
          insertions: 2,
          deletions: 0,
        });
      }),
    );

    it.effect("skips Changes totals instead of indexing thousands of untracked files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* Effect.forEach(
          Array.from({ length: 5_001 }, (_, index) => `bulk/${index}.txt`),
          (file) => writeTextFile(cwd, file, "x\n"),
          { concurrency: 32, discard: true },
        );
        yield* writeTextFile(cwd, "README.md", "changed\n");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.isTrue(status.hasWorkingTreeChanges);
        assert.isUndefined(status.branchChanges);

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        assert.isNotEmpty(preview.sources);
        assert.isTrue(preview.sources.every((source) => source.truncated));
      }),
    );

    it.effect("Changes does not show newer base commits as deletions", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/rebased"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "base moves"]);
        yield* git(cwd, ["checkout", "feature/rebased"]);

        for (const rebase of [false, true]) {
          if (rebase) yield* git(cwd, ["rebase", initialBranch]);
          const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
          assert.deepStrictEqual(
            preview.sources.find((source) => source.kind === "branch-range")!.files,
            [
              {
                path: "feature.txt",
                previousPath: null,
                additions: 1,
                deletions: 0,
                status: "added",
              },
            ],
          );
        }
      }),
    );
  });

  describe("repository status", () => {
    it.effect("reads Changes totals with untracked files when requested", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);
        yield* writeTextFile(cwd, "nested/untracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "new [1].txt", "literal\n");

        const status = yield* driver.statusDetailsLocal(pathService.join(cwd, "nested"), {
          includeBranchChanges: true,
        });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "main",
          files: 3,
          insertions: 4,
          deletions: 0,
        });
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).branchChanges);
      }),
    );

    it.effect("reports non-repository directories without failing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const refs = yield* driver.listRefs({ cwd });
        assert.equal(refs.isRepo, false);
        assert.deepStrictEqual(refs.refs, []);
      }),
    );

    it.effect("reports refName and dirty state for a repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "feature.ts", "export const value = 1;\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, initialBranch);
        assert.equal(status.hasWorkingTreeChanges, true);
        assert.include(
          status.workingTree.files.map((file) => file.path),
          "feature.ts",
        );
      }),
    );

    it.effect(
      "counts many untracked files exactly while collapsing their directory in status",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const untrackedScanRoots: string[][] = [];
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("ls-files") &&
              command.args.includes("--others")
            ) {
              untrackedScanRoots.push(command.args.slice(command.args.indexOf("--") + 1));
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(cwd, ["checkout", "-b", "feature/many-untracked"]);
          yield* writeTextFile(cwd, ".git/info/exclude", "ignored.txt\n");
          yield* writeTextFile(cwd, "bulk[1]/ignored.txt", "ignored\n");
          yield* Effect.forEach(
            Array.from({ length: 1_001 }, (_, index) => `bulk[1]/${index}.txt`),
            (file) => writeTextFile(cwd, file, "one\ntwo\n"),
            { concurrency: 32, discard: true },
          );

          for (const scenario of ["normal", "all", "no", "long names"]) {
            if (scenario === "long names") {
              yield* Effect.forEach(
                Array.from({ length: 50 }, (_, index) => `${"a".repeat(180)}-${index}.txt`),
                (file) => writeTextFile(cwd, file, "long name\n"),
                { concurrency: 32, discard: true },
              );
            }
            const mode = scenario === "long names" ? "normal" : scenario;
            yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
            untrackedScanRoots.length = 0;
            const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
            assert.deepStrictEqual(status.branchChanges, {
              baseRef: "main",
              files: scenario === "long names" ? 1_051 : 1_001,
              insertions: scenario === "long names" ? 2_052 : 2_002,
              deletions: 0,
            });
            assert.deepStrictEqual(untrackedScanRoots, [
              scenario === "normal" ? [":(top,literal)bulk[1]/"] : [],
            ]);
            if (scenario === "normal") {
              assert.deepStrictEqual(
                status.workingTree.files.map((file) => file.path),
                ["bulk[1]/"],
              );
            }
          }
        }),
    );

    it.effect("reports changes to a file named HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "HEAD", "first line\n");
        yield* git(cwd, ["add", "HEAD"]);
        yield* git(cwd, ["commit", "-m", "add HEAD file"]);
        yield* writeTextFile(cwd, "HEAD", "first line\nsecond line\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.hasWorkingTreeChanges, true);
        assert.deepInclude(status.workingTree.files, {
          path: "HEAD",
          insertions: 1,
          deletions: 0,
        });
      }),
    );

    it.effect("reports renamed and non-ASCII files by paths that can be committed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "src/old.ts", "one\ntwo\nthree\n");
        yield* writeTextFile(cwd, "café notes.md", "draft\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add files"]);
        yield* git(cwd, ["mv", "src/old.ts", "src/new.ts"]);
        yield* writeTextFile(cwd, "src/new.ts", "one\ntwo\nthree\nfour\n");
        yield* writeTextFile(cwd, "café notes.md", "draft\nedit\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(cwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "café notes.md", insertions: 1, deletions: 0 },
          { path: "src/new.ts", renamedFrom: "src/old.ts", insertions: 1, deletions: 0 },
          { path: "src/old.ts", insertions: 0, deletions: 0 },
        ]);
        assert.equal(status.workingTree.renames, 1);
        yield* driver.commit(cwd, "Commit selection", "", {
          stage: { filePaths: status.workingTree.files.map((file) => file.path) },
        });
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("a link to a nested folder never replaces the enclosing project's index", () =>
      Effect.gen(function* () {
        const outer = yield* makeTmpDir();
        const target = yield* makeTmpDir();
        yield* initRepoWithCommit(outer);
        yield* initRepoWithCommit(target);
        yield* writeTextFile(outer, "outer.txt", "only staged here\n");
        yield* git(outer, ["add", "outer.txt"]);
        const before = NodeFS.readFileSync(`${outer}/.git/index`);
        yield* writeTextFile(target, "nested/new.txt", "new\n");
        const alias = `${outer}/alias`;
        NodeFS.symlinkSync(`${target}/nested`, alias, "junction");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const lock = `${target}/.git/index.lock`;
        NodeFS.writeFileSync(lock, "held");
        const refusal = yield* Effect.flip(driver.statusDetailsLocal(alias));
        assert.include(refusal.message, "Another Git command");
        NodeFS.rmSync(lock);
        assert.include(
          (yield* driver.prepareCommitContext(alias))?.stagedSummary,
          "nested/new.txt",
        );
        yield* driver.commit(alias, "Nested", "", { stage: {} });
        assert.deepEqual(NodeFS.readFileSync(`${outer}/.git/index`), before);
        assert.equal(yield* git(target, ["show", "HEAD:nested/new.txt"]), "new");
        assert.equal(yield* git(target, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("commits selected files from a nested project directory", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        // A root basename ending in whitespace catches a root lookup that trims Git's output.
        const cwd = path.join(yield* makeTmpDir(), "repo ");
        yield* (yield* FileSystem.FileSystem).makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add nested file"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "nested/new.txt", "new\n");
        yield* writeTextFile(cwd, "README.md", "# test\nleft out\n");
        const nestedCwd = path.join(cwd, "nested");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(nestedCwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "nested/new.txt", insertions: 0, deletions: 0 },
          { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
          { path: "README.md", insertions: 1, deletions: 0 },
        ]);
        // The root is what the paths above are relative to, not the nested cwd, and it keeps
        // the trailing space so the resolved editor target is the file that exists.
        assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(cwd));
        assert.equal(
          NodeFS.existsSync(path.join(status.workingTree.rootPath!, "nested", "new.txt")),
          true,
        );
        yield* driver.commit(nestedCwd, "Commit nested selection", "", {
          stage: { filePaths: ["nested/new.txt", "nested/tracked.txt"] },
        });
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "M README.md");
      }),
    );

    it.effect("reports the linked worktree as the root of a nested directory in it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktreePath = yield* makeTmpDir("git-vcs-driver-linked-");
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add nested file"]);
        yield* git(cwd, ["worktree", "add", "-b", "feature/linked", worktreePath]);
        yield* writeTextFile(worktreePath, "nested/tracked.txt", "one\ntwo\n");
        yield* writeTextFile(worktreePath, "nested/new.txt", "new\n");
        const nestedCwd = (yield* Path.Path).join(worktreePath, "nested");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(nestedCwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "nested/new.txt", insertions: 0, deletions: 0 },
          { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
        ]);
        assert.equal(
          NodeFS.realpathSync.native(status.workingTree.rootPath!),
          NodeFS.realpathSync.native(worktreePath),
        );
      }),
    );

    it.effect("reports default-branch delta separately from upstream delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["checkout", "-b", "feature/synced"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* git(cwd, ["push", "-u", "origin", "feature/synced"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("can read local files without traversing revision history", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["checkout", "-b", "feature/local-only"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\nlocal edit\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const commands: ReadonlyArray<string>[] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("expected a standard Git command");
            }
            commands.push(command.args);
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        for (const hasUpstream of [false, true]) {
          if (hasUpstream) {
            yield* git(cwd, ["push", "-u", "origin", "feature/local-only"]);
          }
          commands.length = 0;
          const local = yield* driver.statusDetailsLocal(cwd, { includeDivergence: false });
          assert.isFalse(commands.some((args) => args.includes("rev-list")));
          assert.isTrue(commands.some((args) => args.includes("--no-ahead-behind")));
          assert.equal(local.hasUpstream, hasUpstream);
          assert.isTrue(local.hasWorkingTreeChanges);
          assert.deepEqual(local.workingTree.files, [
            { path: "feature.txt", insertions: 1, deletions: 0 },
            { path: "untracked.txt", insertions: 0, deletions: 0 },
          ]);

          commands.length = 0;
          const full = yield* driver.statusDetailsLocal(cwd);
          assert.isTrue(commands.some((args) => args.includes("rev-list")));
          assert.equal(full.aheadCount, hasUpstream ? 0 : 1);
          assert.equal(full.aheadOfDefaultCount, 1);
          assert.deepEqual(local, {
            ...full,
            aheadCount: 0,
            behindCount: 0,
            aheadOfDefaultCount: 0,
          });
        }
      }),
    );

    it.effect("reports remote divergence without reading working-tree details", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["checkout", "-b", "feature/remote-status"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* git(cwd, ["push", "-u", "origin", "feature/remote-status"]);
        yield* writeTextFile(cwd, "untracked.txt", "local-only\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, "feature/remote-status");
        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
        assert.notProperty(status, "workingTree");
        assert.notProperty(status, "hasWorkingTreeChanges");
      }),
    );

    it.effect("counts against remote branches even when local names and tags match them", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["switch", "-c", "topic"]);
        yield* git(cwd, ["push", "-u", "origin", "topic"]);
        yield* writeTextFile(cwd, "changed.txt", "one\n");
        yield* git(cwd, ["add", "changed.txt"]);
        yield* git(cwd, ["commit", "-m", "New work"]);
        yield* git(cwd, ["branch", "origin/topic"]);
        yield* git(cwd, ["tag", `origin/${initialBranch}`]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const counts = { aheadCount: 1, aheadOfDefaultCount: 1, behindCount: 0 };
        assert.deepInclude(yield* driver.statusDetailsRemote(cwd), counts);
        const local = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepInclude(local, counts);
        assert.equal(local.branchChanges?.files, 1);
      }),
    );

    it.effect.each([true, false])(
      "keeps counting the resolved branch when a checkout interrupts status (tracking %s)",
      (tracking) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initPublishedRepo(cwd, remote);
          yield* git(cwd, ["switch", "-c", "topic"]);
          if (tracking) yield* git(cwd, ["branch", "--set-upstream-to=origin/" + initialBranch]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "New work"]);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let switched = false;
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              !switched &&
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("rev-list")
            ) {
              switched = true;
              NodeChildProcess.execFileSync("git", ["switch", "--quiet", initialBranch], { cwd });
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const status = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
          assert.isTrue(switched);
          assert.deepInclude(status, {
            branch: "topic",
            hasUpstream: tracking,
            aheadCount: 1,
            aheadOfDefaultCount: 1,
            behindCount: 0,
          });
        }),
    );

    it.effect(
      "distinguishes a parenthesized branch from a detached HEAD in both status reads",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["switch", "-c", "(topic)"]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          for (const branch of ["(topic)", null]) {
            if (branch === null) yield* git(cwd, ["switch", "--detach"]);
            assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, branch);
            assert.equal(
              (yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false })).branch,
              branch,
            );
          }
        }),
    );

    it.effect("reports the branch checked out during a fetch, including its upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["switch", "-c", "second"]);
        yield* git(cwd, ["push", "-u", "origin", "second"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Another commit"]);
        yield* git(cwd, ["switch", initialBranch]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("fetch")) {
            NodeChildProcess.execFileSync("git", ["switch", "--quiet", "second"], { cwd });
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        assert.deepInclude(yield* driver.statusDetailsRemote(cwd), {
          branch: "second",
          upstreamRef: "origin/second",
          aheadCount: 1,
        });
      }),
    );

    alone("starts few Git processes for each look at a followed checkout", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* initBareRepo(remote);
        yield* git(cwd, ["checkout", "-b", "feature/polled"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const commands: ReadonlyArray<string>[] = [];
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) commands.push(command.args);
              return delegate.spawn(command);
            }),
          ),
          Effect.provide(layerServerConfig),
        );
        const look = Effect.gen(function* () {
          commands.length = 0;
          const status = yield* driver.statusDetailsRemote(cwd);
          return { status, processes: commands.length };
        });

        // A new branch of an agent. It was 8 processes a look, and 9 with a remote.
        yield* look;
        const local = yield* look;
        assert.isAtMost(local.processes, 5);
        assert.equal(local.status.aheadCount, 1);
        assert.isNull(local.status.defaultBranch);

        // What a terminal changes shows at the next look, not when a cached answer expires.
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:trunk`]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
        yield* writeTextFile(cwd, "second.txt", "second\n");
        yield* git(cwd, ["add", "second.txt"]);
        yield* git(cwd, ["commit", "-m", "second commit"]);
        const added = yield* look;
        assert.equal(added.status.defaultBranch, "trunk");
        assert.equal(added.status.aheadCount, 2);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other"]);
        assert.equal((yield* look).status.defaultBranch, "other");
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);

        // A pushed branch. It was 13 processes, one of them the fetch.
        yield* git(cwd, ["push", "-u", "origin", "feature/polled"]);
        const pushed = yield* look;
        assert.equal(pushed.status.upstreamRef, "origin/feature/polled");
        assert.equal(pushed.status.aheadCount, 0);
        assert.equal(pushed.status.aheadOfDefaultCount, 2);
        yield* TestClock.adjust("30 seconds");
        const followed = yield* look;
        assert.equal(followed.status.aheadOfDefaultCount, 2);
        assert.isTrue(commands.some((args) => args.includes("fetch")));
        assert.isAtMost(followed.processes, 7);
      }),
    );

    it.effect("reads status in a local repository without a failed primary remote lookup", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const status = yield* driver
          .statusDetailsRemote(cwd, { refreshUpstream: false })
          .pipe(Effect.withTracer(tracer));
        assert.equal(status.hasUpstream, false);
        assert.isTrue(spans.some((span) => span.name === "resolveBaseBranchForNoUpstream"));
        assert.isFalse(
          spans.some(
            (span) =>
              span.name === "resolvePrimaryRemoteName" &&
              span.status._tag === "Ended" &&
              Exit.isFailure(span.status.exit),
          ),
        );
      }),
    );

    it.effect("reports remote status on unborn HEAD without failing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);

        const status = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, initialBranch);
        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
      }),
    );

    it.effect("can read cached remote divergence without fetching upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);

        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cachedStatus = yield* driver.statusDetailsRemote(cwd, {
          refreshUpstream: false,
        });
        const refreshedStatus = yield* driver.statusDetailsRemote(cwd);

        assert.equal(cachedStatus.behindCount, 0);
        assert.equal(refreshedStatus.behindCount, 1);
      }),
    );

    it.effect("does not start Git auto-maintenance from background upstream fetches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["repack", "-d"]);
        yield* writeTextFile(cwd, "second.txt", "second\n");
        yield* git(cwd, ["add", "second.txt"]);
        yield* git(cwd, ["commit", "-m", "second commit"]);
        yield* git(cwd, ["push"]);
        yield* git(cwd, ["repack", "-d"]);
        // Two packs make `git gc --auto` due, and without detaching it would run inside the fetch.
        yield* git(cwd, ["config", "gc.autoPackLimit", "1"]);
        yield* git(cwd, ["config", "gc.autoDetach", "false"]);
        yield* git(cwd, ["config", "maintenance.autoDetach", "false"]);
        const packCount = git(cwd, ["count-objects", "-v"]).pipe(
          Effect.map((stdout) => stdout.match(/^packs: (\d+)$/m)?.[1]),
        );
        assert.equal(yield* packCount, "2");

        yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(yield* packCount, "2");
      }),
    );

    it.effect("preserves a user's FETCH_HEAD while background status fetches remote changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);
        yield* git(updater, ["clone", "--branch", initialBranch, remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);
        const fileSystem = yield* FileSystem.FileSystem;
        const fetchHead = (yield* Path.Path).join(cwd, ".git", "FETCH_HEAD");
        const original = "A concurrent pull owns this file.\n";
        yield* fileSystem.writeFileString(fetchHead, original);
        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);
        assert.equal(status.behindCount, 1);
        assert.equal(yield* fileSystem.readFileString(fetchHead), original);
      }),
    );

    it.effect("uses origin HEAD for default-branch detection with a non-origin upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const origin = yield* makeTmpDir("git-vcs-driver-origin-");
        const upstream = yield* makeTmpDir("git-vcs-driver-upstream-");
        yield* initRepoWithCommit(cwd);
        yield* initBareRepo(origin);
        yield* initBareRepo(upstream);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", origin]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
        yield* git(cwd, ["checkout", "-b", "release"]);
        yield* writeTextFile(cwd, "release.txt", "release\n");
        yield* git(cwd, ["add", "release.txt"]);
        yield* git(cwd, ["commit", "-m", "release commit"]);
        yield* git(cwd, ["push", "-u", "upstream", "release"]);
        yield* git(cwd, [
          "symbolic-ref",
          "refs/remotes/upstream/HEAD",
          "refs/remotes/upstream/release",
        ]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.branch, "release");
        assert.equal(status.upstreamRef, "upstream/release");
        assert.equal(status.isDefaultBranch, false);
      }),
    );

    alone("makes background upstream status fetches non-interactive", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const tempDir = yield* makeTmpDir("git-vcs-driver-ssh-env-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const sshLogPath = pathService.join(tempDir, "ssh-env.txt");
        const sshWrapperPath = yield* pathService.fromFileUrl(
          new URL("./testing/GitVcsDriverCore.fixture.sh", import.meta.url),
        );
        const envKeys = [
          "GCM_INTERACTIVE",
          "GIT_ASKPASS",
          "GIT_SSH",
          "GIT_TERMINAL_PROMPT",
          "SSH_ASKPASS",
          "SSH_ASKPASS_REQUIRE",
          "T3_TEST_SSH_ASKPASS_LOG",
        ] as const;
        const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));

        yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repo.git"]);
        yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
        yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

        yield* Effect.gen(function* () {
          process.env.GIT_SSH = sshWrapperPath;
          process.env.GCM_INTERACTIVE = "always";
          process.env.GIT_ASKPASS = "git-askpass";
          process.env.GIT_TERMINAL_PROMPT = "1";
          process.env.SSH_ASKPASS = "ssh-askpass";
          process.env.SSH_ASKPASS_REQUIRE = "force";
          process.env.T3_TEST_SSH_ASKPASS_LOG = sshLogPath;

          yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

          assert.deepEqual((yield* fileSystem.readFileString(sshLogPath)).trim().split(/\r?\n/), [
            "GCM_INTERACTIVE=never",
            "GIT_ASKPASS=",
            "GIT_TERMINAL_PROMPT=0",
            "SSH_ASKPASS=",
            "SSH_ASKPASS_REQUIRE=never",
          ]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const key of envKeys) {
                const previous = previousEnv.get(key);
                if (previous === undefined) {
                  delete process.env[key];
                } else {
                  process.env[key] = previous;
                }
              }
            }),
          ),
        );
      }),
    );

    it.effect("reuses the no-upstream fallback ahead count for default-branch delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["checkout", "-b", "feature/no-upstream"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 1);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("reports combined staged and unstaged edits to the same file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n");
        yield* git(cwd, ["add", "feature.ts"]);
        yield* git(cwd, ["commit", "-m", "add feature"]);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n");
        yield* git(cwd, ["add", "feature.ts"]);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n// line three\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.hasWorkingTreeChanges, true);
        const file = status.workingTree.files.find((f) => f.path === "feature.ts");
        assert.ok(file);
        // HEAD has 1 line. Staged has 2 lines (+1). Unstaged has 3 lines (+2 from HEAD).
        // Combined net from HEAD: +2 insertions.
        assert.equal(file.insertions, 2);
        assert.equal(file.deletions, 0);
      }),
    );

    it.effect("counts the final contents once when the first commit is partially staged", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* writeTextFile(cwd, "first.txt", "staged\n");
        yield* writeTextFile(cwd, "gone.txt", "removed\n");
        yield* git(cwd, ["add", "."]);
        yield* writeTextFile(cwd, "first.txt", "changed\nsecond\n");
        yield* (yield* FileSystem.FileSystem).remove(`${cwd}/gone.txt`);
        const status = yield* driver.statusDetails(cwd);
        assert.deepEqual(status.workingTree.files, [
          { path: "first.txt", insertions: 2, deletions: 0 },
          { path: "gone.txt", insertions: 0, deletions: 0 },
        ]);
        assert.equal(status.workingTree.insertions, 2);
        assert.equal(status.workingTree.deletions, 0);
        assert.equal(yield* git(cwd, ["show", ":first.txt"]), "staged");
      }),
    );

    it.effect("counts staged lines in a Windows subfolder before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* writeTextFile(cwd, "pkg/file.txt", "first\nsecond\n");
        yield* git(cwd, ["add", "."]);
        // Git resolves a NUL argument relative to the subfolder, where no such file exists.
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const folder = (yield* Path.Path).join(cwd, "pkg");
        const status = yield* driver
          .statusDetailsLocal(folder)
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));
        assert.equal(status.workingTree.insertions, 2);
        assert.equal(status.workingTree.files[0]?.path, "pkg/file.txt");
      }),
    );

    it.effect("reports staged file counts on unborn HEAD without failing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* writeTextFile(cwd, "initial.ts", "// first file\n");
        yield* git(cwd, ["add", "initial.ts"]);

        const status = yield* driver.statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.workingTree.files.length, 1);
        const file = status.workingTree.files[0];
        if (file) {
          assert.equal(file.path, "initial.ts");
          assert.equal(file.insertions, 1);
        }
      }),
    );
  });

  describe("refName operations", () => {
    it.effect("optionally includes remote refs that match local branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const deduplicated = yield* driver.listRefs({ cwd });
        assert.equal(
          deduplicated.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          false,
        );

        const complete = yield* driver.listRefs({ cwd, includeMatchingRemoteRefs: true });
        assert.equal(
          complete.refs.some((ref) => ref.name === initialBranch),
          true,
        );
        assert.equal(
          complete.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          true,
        );

        const remoteOnly = yield* driver.listRefs({
          cwd,
          includeMatchingRemoteRefs: true,
          refKind: "remote",
          limit: 1,
        });
        assert.equal(remoteOnly.refs.length, 1);
        assert.equal(remoteOnly.refs[0]?.name, `origin/${initialBranch}`);
        assert.equal(remoteOnly.refs[0]?.isRemote, true);
      }),
    );

    it.effect("marks the origin default ref as default when no local copy exists", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["remote", "set-head", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/only-local"]);
        yield* git(cwd, ["branch", "-D", initialBranch]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const refs = yield* driver.listRefs({ cwd });
        const remoteDefault = refs.refs.find((ref) => ref.name === `origin/${initialBranch}`);
        assert.equal(remoteDefault?.isRemote, true);
        assert.equal(remoteDefault?.isDefault, true);
      }),
    );

    /** `mine` and `other` changed the same line; `begin` stops at that conflict on `mine`. */
    const stoppedAtConflict = Effect.fnUntraced(function* (
      cwd: string,
      begin: ReadonlyArray<string>,
    ) {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const commit = Effect.fnUntraced(function* (file: string, text: string) {
        yield* writeTextFile(cwd, file, text);
        yield* git(cwd, ["add", "--all"]);
        yield* git(cwd, ["commit", "-m", `${file} ${text.trim()}`]);
      });
      yield* git(cwd, ["checkout", "-b", "other"]);
      yield* commit("README.md", "other\n");
      yield* commit("other.txt", "only there\n");
      yield* git(cwd, ["format-patch", "-1", "other~1", "--output", ".git/other.patch"]);
      yield* git(cwd, ["checkout", "-b", "mine", initialBranch]);
      yield* commit("README.md", "mine\n");
      yield* commit("mine.txt", "second\n");
      yield* git(cwd, ["branch", "elsewhere", initialBranch]);
      const begun = yield* driver.execute({
        operation: "GitVcsDriver.test.begin",
        cwd,
        args: begin,
        env: { ...process.env, GIT_EDITOR: "true" },
        allowNonZeroExit: true,
      });
      assert.notEqual(begun.exitCode, 0);
      return { initialBranch };
    });

    it.effect.each([
      { kind: "merge", begin: ["merge", "other"] },
      { kind: "rebase", begin: ["rebase", "other"] },
      { kind: "rebase", begin: ["rebase", "--apply", "other"] },
      { kind: "cherry-pick", begin: ["cherry-pick", "other~1"] },
      { kind: "revert", begin: ["revert", "--no-edit", "HEAD~1"] },
      { kind: "patch", begin: ["am", "--3way", ".git/other.patch"] },
    ])("keeps a $kind under way when a branch is picked ($begin)", ({ kind, begin }) =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A line break in the folder's name also breaks what Git prints about it.
        const cwd = `${yield* makeTmpDir()}/pro\nject`;
        const files = yield* FileSystem.FileSystem;
        yield* files.makeDirectory(cwd);
        if (kind === "revert") {
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["branch", "elsewhere", initialBranch]);
          for (const text of ["one\n", "two\n", "three\n"]) {
            yield* writeTextFile(cwd, "README.md", text);
            yield* git(cwd, ["commit", "-am", text.trim()]);
          }
          yield* driver.execute({
            operation: "GitVcsDriver.test.begin",
            cwd,
            args: begin,
            allowNonZeroExit: true,
          });
        } else {
          yield* stoppedAtConflict(cwd, begin);
        }

        const stopped = yield* driver.statusDetailsLocal(cwd);
        assert.deepEqual(stopped.unfinishedWork, {
          kind,
          ...(kind === "rebase" ? { branch: "mine" } : {}),
        });
        assert.deepEqual(
          stopped.workingTree.files.filter((file) => file.conflicted).map((file) => file.path),
          ["README.md"],
        );

        // Settled by hand and staged: now `git checkout` would go through, and drop it.
        yield* writeTextFile(cwd, "README.md", "both\n");
        yield* git(cwd, ["add", "--all"]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const branches = yield* git(cwd, ["branch", "--format=%(refname)"]);
        const expected = `A ${kind} is not finished in this folder, and changing the branch now would lose it. Finish or abort the ${kind} first.`;
        for (const change of [
          driver.switchRef({ cwd, refName: "elsewhere" }),
          driver.createRef({ cwd, refName: "fresh", switchRef: true }),
        ]) {
          const refused = yield* Effect.flip(change);
          assert.equal(refused.message, expected);
        }
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        // No branch stays behind that nobody can switch to.
        assert.equal(yield* git(cwd, ["branch", "--format=%(refname)"]), branches);
        const settled = yield* driver.statusDetailsLocal(cwd);
        assert.equal(settled.unfinishedWork?.kind, kind);
        assert.isFalse(settled.workingTree.files.some((file) => file.conflicted));

        // Only a branch nobody checks out: that loses nothing.
        yield* driver.createRef({ cwd, refName: "fresh" });
      }),
    );

    it.effect("a merge committed after a refused switch still joins both branches", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* makeTmpDir();
        yield* stoppedAtConflict(cwd, ["merge", "other"]);
        yield* writeTextFile(cwd, "README.md", "both\n");
        yield* git(cwd, ["add", "--all"]);
        yield* Effect.flip(driver.switchRef({ cwd, refName: "elsewhere" }));
        yield* git(cwd, ["commit", "--no-edit"]);
        assert.equal(
          yield* git(cwd, ["merge-base", "HEAD", "other"]),
          yield* git(cwd, ["rev-parse", "other"]),
        );
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).unfinishedWork);
        assert.equal((yield* driver.switchRef({ cwd, refName: "elsewhere" })).refName, "elsewhere");
      }),
    );

    it.effect("work under way in one worktree says nothing about the others", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* makeTmpDir();
        yield* stoppedAtConflict(cwd, ["rebase", "other"]);
        const linked = `${yield* makeTmpDir()}/linked`;
        yield* git(cwd, ["worktree", "add", linked, "elsewhere"]);
        assert.isUndefined((yield* driver.statusDetailsLocal(linked)).unfinishedWork);
        assert.equal((yield* driver.switchRef({ cwd: linked, refName: "other" })).refName, "other");
        assert.equal((yield* driver.statusDetailsLocal(cwd)).unfinishedWork?.branch, "mine");
      }),
    );

    it.effect("a cherry-pick is also seen where branches are kept in one database", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init", "--ref-format=reftable", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        const commit = Effect.fnUntraced(function* (text: string) {
          yield* writeTextFile(cwd, "a.txt", text);
          yield* git(cwd, ["add", "--all"]);
          yield* git(cwd, ["commit", "-m", text]);
        });
        yield* commit("base");
        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* commit("other");
        yield* git(cwd, ["checkout", "main"]);
        yield* commit("mine");
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).unfinishedWork);
        yield* driver.execute({
          operation: "GitVcsDriver.test.begin",
          cwd,
          args: ["cherry-pick", "other"],
          allowNonZeroExit: true,
        });
        assert.deepEqual((yield* driver.statusDetailsLocal(cwd)).unfinishedWork, {
          kind: "cherry-pick",
        });
        yield* Effect.flip(driver.switchRef({ cwd, refName: "other" }));
      }),
    );

    it.effect("a branch can still be picked during a bisect, which ends where it began", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "elsewhere"]);
        yield* git(cwd, ["bisect", "start"]);
        assert.equal((yield* driver.statusDetailsLocal(cwd)).unfinishedWork?.kind, "bisect");
        yield* driver.switchRef({ cwd, refName: "elsewhere" });
        yield* git(cwd, ["bisect", "reset"]);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("creates, checks out, renames, and lists refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createRef({ cwd, refName: "feature/original" });
        const switchRef = yield* driver.switchRef({ cwd, refName: "feature/original" });
        assert.equal(switchRef.refName, "feature/original");

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "feature/original",
          newBranch: "feature/renamed",
        });
        assert.equal(renamed.branch, "feature/renamed");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature/renamed");

        const refs = yield* driver.listRefs({ cwd });
        assert.equal(
          refs.refs.find((refName) => refName.name === "feature/renamed")?.current,
          true,
        );
      }),
    );

    it.effect.each(["t3", "T3"])("flattens a generated name when parent %s blocks it", (parent) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A local `t3` branch is why launches start on the flat `t3-<hex>` temporary branch.
        yield* git(cwd, ["branch", parent]);
        yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
        yield* git(cwd, ["branch", "t3-fix-login"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3-abcd1234",
          newBranch: "t3/fix-login",
        });

        assert.equal(renamed.branch, "t3-fix-login-1");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
      }),
    );

    it.effect.each(["t3-fix-login/child", "T3-Fix-Login/child", "T3-FIX-LOGIN"])(
      "skips a flattened name blocked by %s",
      (occupied) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "t3"]);
          yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
          yield* git(cwd, ["branch", occupied]);

          const renamed = yield* driver.renameBranch({
            cwd,
            oldBranch: "t3-abcd1234",
            newBranch: "t3/fix-login",
          });

          assert.equal(renamed.branch, "t3-fix-login-1");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
        }),
    );

    it.effect("still names the branch after 101 earlier runs left the same name behind", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A recurring scheduled task generates the same name on every run; each run's worktree is
        // removed but its renamed branch, with no worktree and no commits of its own, stays behind.
        const oid = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* driver.execute({
          operation: "test.repeatSchedule",
          cwd,
          args: ["update-ref", "--stdin"],
          stdin: Array.from(
            { length: 101 },
            (_, index) =>
              `create refs/heads/t3/run-nightly-sync${index === 0 ? "" : "-" + index} ${oid}\n`,
          ).join(""),
        });
        yield* git(cwd, ["checkout", "-b", "t3/5d81e54a"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3/5d81e54a",
          newBranch: "t3/run-nightly-sync",
        });

        assert.equal(renamed.branch, "t3/run-nightly-sync-101");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), renamed.branch);
      }),
    );

    it.effect("preserves exact custom names and refuses collisions without a suffix", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createRef({ cwd, refName: "Julius/ABC-123" });
        const failed = yield* driver
          .renameBranch({
            cwd,
            oldBranch: initialBranch,
            newBranch: "Julius/ABC-123",
            exactName: true,
          })
          .pipe(Effect.exit);
        assert.equal(failed._tag, "Failure");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: initialBranch,
          newBranch: "Julius/ABC-124.v2",
          exactName: true,
        });
        assert.equal(renamed.branch, "Julius/ABC-124.v2");
      }),
    );

    it.effect("returns the existing refName when rename source and target match", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const current = yield* git(cwd, ["branch", "--show-current"]);
        const result = yield* driver.renameBranch({
          cwd,
          oldBranch: current,
          newBranch: current,
        });

        assert.equal(result.branch, current);
      }),
    );

    it.effect("rejects a missing branch without restoring a matching dirty file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "obsolete-branch", "original\n");
        yield* git(cwd, ["add", "obsolete-branch"]);
        yield* git(cwd, ["commit", "-m", "tracked file"]);
        yield* git(cwd, ["branch", "obsolete-branch"]);
        yield* git(cwd, ["branch", "-D", "obsolete-branch"]);
        yield* writeTextFile(cwd, "obsolete-branch", "uncommitted work\n");

        const result = yield* driver
          .switchRef({ cwd, refName: "obsolete-branch" })
          .pipe(Effect.result);

        assert.equal(result._tag, "Failure");
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        assert.equal(
          yield* fileSystem.readFileString(path.join(cwd, "obsolete-branch")),
          "uncommitted work\n",
        );
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("still creates and reuses remote tracking branches and allows detached refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/remote-only"]);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const result = yield* driver.switchRef({ cwd, refName: "origin/remote-only" });
          assert.equal(result.refName, "remote-only");
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/remote-only",
          );
          yield* driver.switchRef({ cwd, refName: initialBranch });
        }
        const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
        const detached = yield* driver.switchRef({ cwd, refName: commit });
        assert.equal(detached.refName, null);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), commit);
      }),
    );

    it.effect("says that the branch was switched when only the post-checkout hook failed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "other"]);
        const hook = `${cwd}/.git/hooks/post-checkout`;
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\necho 'error: git-lfs was not found on your path' >&2\nexit 2\n",
        );
        yield* (yield* FileSystem.FileSystem).chmod(hook, 0o755);

        const failed = yield* driver.switchRef({ cwd, refName: "other" }).pipe(Effect.flip);
        assert.equal(yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]), "other");
        assert.include(failed.message, "The branch was switched");
        assert.include(failed.message, "post-checkout hook");

        // A new worktree is as complete as without the hook, so chats go on in it.
        const worktreePath = `${yield* makeTmpDir("git-worktrees-")}/new`;
        const told: Array<string> = [];
        const input = { cwd, path: worktreePath, refName: initialBranch };
        const { worktree } = yield* driver.createWorktree(
          { ...input, newRefName: "feature" },
          {
            progress: {
              onWorktreeClaimed: (path) => Effect.sync(() => void told.push(path)),
              onHookFailed: () => Effect.sync(() => void told.push("hook failed")),
            },
          },
        );
        assert.deepEqual(worktree, { path: worktreePath, refName: "feature" });
        assert.deepEqual(told, [worktreePath, "hook failed"]);
        assert.equal(yield* git(worktreePath, ["symbolic-ref", "--short", "HEAD"]), "feature");
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

        // What Git itself refuses still fails, whatever is in the folder.
        const refused = yield* driver
          .createWorktree({ ...input, newRefName: "second" })
          .pipe(Effect.flip);
        assert.notInclude(refused.message, "hook");
      }),
    );

    it.effect.each(["staged", "ignored", "committed"])(
      "refreshing a rewritten PR keeps a file %s while saving the previous commit",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["checkout", "-b", "rewritten"]);
          yield* writeTextFile(cwd, "config", "incoming");
          yield* git(cwd, ["add", "config"]);
          yield* git(cwd, ["commit", "-m", "Update"]);
          const targetCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Previous head"]);
          const resetWhenHeadCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          if (kind === "ignored") yield* writeTextFile(cwd, ".git/info/exclude", "config\n");
          const hook = ".git/hooks/reference-transaction";
          yield* writeTextFile(
            cwd,
            hook,
            `#!/bin/sh
if [ "$1" = committed ] && grep -q ' refs/t3code/pre-refresh$'; then
  printf private > config
  ${kind === "ignored" ? "" : "git add config"}
  ${kind === "committed" ? "git commit -qm Agent" : ""}
fi
`,
          );
          yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/${hook}`, 0o755);

          const result = yield* Effect.result(
            driver.refreshCheckedOutBranch({ cwd, targetCommit, resetWhenHeadCommit }),
          );
          assert.equal(NodeFS.readFileSync(`${cwd}/config`, "utf8"), "private");
          if (kind === "staged") assert.equal(yield* git(cwd, ["show", ":config"]), "private");
          if (kind === "committed")
            assert.equal(yield* git(cwd, ["log", "-1", "--format=%s"]), "Agent");
          else assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), resetWhenHeadCommit);
          if (Result.isSuccess(result)) {
            assert.isFalse(result.success.moved);
            assert.equal(result.success.headCommit, yield* git(cwd, ["rev-parse", "HEAD"]));
          }
        }),
    );

    it.effect(
      "refreshing a rewritten PR keeps a trailing Unicode space in the checked-out branch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const targetCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Previous head"]);
          const resetWhenHeadCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          const selected = "topic\u00a0";
          yield* git(cwd, ["checkout", "-b", selected]);
          const result = yield* driver.refreshCheckedOutBranch({
            cwd,
            targetCommit,
            resetWhenHeadCommit,
          });
          assert.isTrue(result.moved);
          assert.equal(yield* git(cwd, ["rev-parse", "topic"]), resetWhenHeadCommit);
          assert.equal(yield* git(cwd, ["rev-parse", selected]), targetCommit);
        }),
    );

    it.effect("refreshing a rewritten PR leaves a clean but unfinished merge in its worktree", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const linked = `${yield* makeTmpDir()}/pr`;
        yield* git(cwd, ["worktree", "add", "-b", "review", linked]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "New head"]);
        const targetCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(linked, ["commit", "--allow-empty", "-m", "Previous head"]);
        const resetWhenHeadCommit = yield* git(linked, ["rev-parse", "HEAD"]);
        yield* git(linked, ["merge", "-s", "ours", "--no-commit", initialBranch]);
        assert.equal(yield* git(linked, ["status", "--porcelain"]), "");
        const refreshed = yield* driver.refreshCheckedOutBranch({
          cwd: linked,
          targetCommit,
          resetWhenHeadCommit,
        });
        assert.isFalse(refreshed.moved);
        assert.equal(yield* git(linked, ["rev-parse", "MERGE_HEAD"]), targetCommit);
        assert.equal(yield* git(linked, ["rev-parse", "HEAD"]), resetWhenHeadCommit);
        yield* git(linked, ["merge", "--abort"]);
        assert.isTrue(
          (yield* driver.refreshCheckedOutBranch({
            cwd: linked,
            targetCommit,
            resetWhenHeadCommit,
          })).moved,
        );
      }),
    );

    it.effect("finishes a switch, a worktree and a refresh whose hooks print a lot", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "ahead"]);
        const ahead = yield* git(cwd, ["rev-parse", "HEAD"]);
        // Such as an install of the packages. The last line proves that nothing cut it short.
        for (const hook of ["post-checkout", "post-merge"]) {
          yield* writeTextFile(
            cwd,
            `.git/hooks/${hook}`,
            `#!/bin/sh\nhead -c 1200000 /dev/zero | tr '\\0' x\necho ${hook} >> "${cwd}/.git/finished"\n`,
          );
          yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/${hook}`, 0o755);
        }

        yield* driver.switchRef({ cwd, refName: initialBranch });
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        const worktreePath = `${yield* makeTmpDir("git-worktrees-")}/new`;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature",
        });
        yield* driver.refreshCheckedOutBranch({
          cwd: worktreePath,
          targetCommit: ahead,
        });
        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), ahead);
        assert.equal(
          yield* (yield* FileSystem.FileSystem).readFileString(`${cwd}/.git/finished`),
          "post-checkout\npost-checkout\npost-merge\n",
        );
      }),
    );

    it.effect("reports the branch tip for cleanup when the base has the same name as a tag", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["tag", initialBranch]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "move the branch"]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const starts: Array<string | null> = [];
        yield* driver.createWorktree(
          {
            cwd,
            path: `${yield* makeTmpDir("git-worktrees-")}/new`,
            refName: initialBranch,
            newRefName: "feature",
          },
          {
            progress: {
              onBranchCreated: (start) =>
                Effect.sync(() => {
                  starts.push(start);
                }),
            },
          },
        );
        assert.deepEqual(starts, [head]);
      }),
    );

    it.effect(
      "keeps a commit made between checking a failed checkout and deleting its branch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const expectedTip = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", "-b", "feature"]);
          const cleanup = { cwd, refName: "feature", force: true, expectedTip };
          yield* driver.deleteLocalBranch(cleanup).pipe(Effect.ignore);
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/feature"]), expectedTip);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "work from another terminal"]);
          const later = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* driver.deleteLocalBranch(cleanup).pipe(Effect.ignore);
          assert.equal(
            yield* git(cwd, ["branch", "--list", "feature", "--format=%(objectname)"]),
            later,
          );
        }),
    );

    it.effect.each([
      ["bisect", "feature"],
      ["rebase", "feature"],
      ["bisect", "feature\u00a0"],
      ["rebase", "feature\u00a0"],
    ] as const)(
      "keeps the branch a detached worktree needs to finish a %s on %j",
      ([operation, branch]) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "middle"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "tip"]);
          const expectedTip = yield* git(cwd, ["rev-parse", "HEAD"]);
          const linked = `${yield* makeTmpDir("git-worktrees-")}/other`;
          yield* git(cwd, ["worktree", "add", "-b", branch, linked]);
          if (operation === "bisect") {
            yield* git(linked, ["bisect", "start", "HEAD", "HEAD~2"]);
          } else {
            yield* git(linked, ["rebase", "--exec", "false", "HEAD~1"]).pipe(Effect.flip);
          }
          assert.equal(yield* git(linked, ["branch", "--show-current"]), "");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "unused"]);
          for (const refName of ["unused", branch]) {
            yield* driver.deleteLocalBranch({ cwd, refName, force: true, expectedTip });
          }
          assert.equal(yield* git(cwd, ["branch", "--list", "unused"]), "");
          assert.equal(
            yield* git(cwd, ["branch", "--list", branch, "--format=%(objectname)"]),
            expectedTip,
          );
        }),
    );

    it.effect.each(["-", "remote-only", ":/second"] as const)(
      "preserves Git's checkout shorthand for %s when claiming a branch before checkout",
      (refName) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["switch", "-c", "other"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "second"]);
          const expected = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["switch", initialBranch]);
          yield* git(cwd, ["remote", "add", "origin", cwd]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/remote-only", expected]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const folder = `${yield* makeTmpDir("git-worktrees-")}/new`;
          const claims: Array<string | null> = [];
          yield* driver.createWorktree(
            { cwd, path: folder, refName, newRefName: "feature" },
            {
              progress: {
                onBranchCreated: (start) =>
                  Effect.sync(() => {
                    claims.push(start);
                  }),
              },
            },
          );
          assert.equal(yield* git(folder, ["branch", "--show-current"]), "feature");
          assert.equal(yield* git(folder, ["rev-parse", "HEAD"]), expected);
          assert.deepEqual(claims, [expected]);
        }),
    );

    it.effect("claims only the branch this checkout created, before the folder exists", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        const claims: boolean[] = [];
        const make = (path: string) =>
          driver.createWorktree(
            { cwd, path, refName: initialBranch, newRefName: "feature" },
            {
              progress: {
                onBranchCreated: () =>
                  fs.exists(path).pipe(
                    Effect.orDie,
                    Effect.map((exists) => {
                      claims.push(exists);
                    }),
                  ),
              },
            },
          );
        yield* make(worktrees + "/first");
        yield* make(worktrees + "/second").pipe(Effect.flip);
        assert.deepEqual(claims, [false]);
      }),
    );

    it.effect(
      "keeps tracking when .git/config.lock blocks named branch creation and cleans up a branch if worktree add fails",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare", "-b", initialBranch]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const worktrees = yield* makeTmpDir("git-worktrees-");

          // 1. A locked .git/config during `git branch` must still claim, check out, and set upstream.
          const lockPath = `${cwd}/.git/config.lock`;
          yield* fs.writeFileString(lockPath, "");
          let claimed = 0;
          yield* TestClock.withLive(
            driver.createWorktree(
              {
                cwd,
                path: `${worktrees}/locked`,
                refName: `origin/${initialBranch}`,
                newRefName: "feature-locked",
              },
              {
                progress: {
                  onBranchCreated: () =>
                    fs.remove(lockPath, { force: true }).pipe(
                      Effect.ignore,
                      Effect.andThen(
                        Effect.sync(() => {
                          claimed += 1;
                        }),
                      ),
                    ),
                },
              },
            ),
          );
          assert.equal(claimed, 1);
          assert.equal(
            yield* git(cwd, ["config", "--get", "branch.feature-locked.remote"]),
            "origin",
          );
          assert.equal(
            yield* git(cwd, ["config", "--get", "branch.feature-locked.merge"]),
            `refs/heads/${initialBranch}`,
          );

          // 2. If `worktree add` fails after `git branch` succeeds, remove the leftover branch.
          const blockedPath = `${worktrees}/not-a-dir`;
          yield* fs.writeFileString(blockedPath, "occupied");
          yield* driver
            .createWorktree(
              { cwd, path: blockedPath, refName: initialBranch, newRefName: "feature-failed" },
              { progress: { onBranchCreated: () => Effect.void } },
            )
            .pipe(Effect.flip);
          const branches = yield* git(cwd, ["branch", "--list", "feature-failed"]);
          assert.equal(branches.trim(), "");
        }),
    );

    it.effect("tells of a new worktree's folder before the post-checkout hook ends", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        const hook = `${cwd}/.git/hooks/post-checkout`;
        // Says that it runs in a way the driver passes on, then waits for a file that nobody writes
        // until the test is over.
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          `#!/bin/sh\necho 'Updating files: 100% (42/42)' >&2\nwhile test -d '${worktrees}' && test ! -e '${worktrees}/go'; do sleep 0.05; done\n`,
        );
        yield* (yield* FileSystem.FileSystem).chmod(hook, 0o755);
        const claimed = yield* Deferred.make<string>();
        const hookRuns = yield* Deferred.make<void>();
        const creating = yield* driver
          .createWorktree(
            { cwd, path: `${worktrees}/new`, refName: initialBranch, newRefName: "feature" },
            {
              progress: {
                onWorktreeClaimed: (path) => Deferred.succeed(claimed, path).pipe(Effect.asVoid),
                onCheckoutProgress: ({ total }) =>
                  total === 42
                    ? Deferred.succeed(hookRuns, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              },
            },
          )
          .pipe(Effect.forkChild);
        assert.equal(yield* Deferred.await(claimed), `${worktrees}/new`);
        // A cancel comes while the hook runs, and leaves this folder and its branch. One that comes
        // a moment earlier makes Git take the folder away itself.
        yield* Deferred.await(hookRuns);
        yield* Fiber.interrupt(creating);
        yield* writeTextFile(worktrees, "go", "");
        assert.include(yield* git(cwd, ["worktree", "list"]), `${worktrees}/new`);
      }),
    );

    it.effect.each([false, true])(
      "picking a remote branch leaves an unrelated local fork alone (PR checkout: %s)",
      (hasPullRequest) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* initBareRepo(remote);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/topic"]);
          yield* git(cwd, ["checkout", "-b", "another", "origin/topic"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Other work"]);
          yield* git(cwd, ["checkout", initialBranch]);
          if (hasPullRequest)
            yield* git(cwd, ["branch", "--track", "t3code/pr-7/topic", "origin/topic"]);

          const result = yield* driver.switchRef({ cwd, refName: "origin/topic" });
          assert.equal(result.refName, hasPullRequest ? "t3code/pr-7/topic" : "topic");
          assert.equal(
            yield* git(cwd, ["rev-parse", "HEAD"]),
            yield* git(cwd, ["rev-parse", "origin/topic"]),
          );
        }),
    );

    it.effect("opens a remote branch although an agent's branch was started from it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/topic"]);
        yield* driver.createWorktree({
          cwd,
          path: `${yield* makeTmpDir("git-worktrees-")}/agent`,
          refName: "origin/topic",
          newRefName: "agent/work",
        });
        assert.equal((yield* driver.switchRef({ cwd, refName: "origin/topic" })).refName, "topic");

        // Neither does an agent's branch come first whose folder is gone.
        yield* driver.switchRef({ cwd, refName: initialBranch });
        yield* git(cwd, ["branch", "--track", "agent/done", "origin/topic"]);
        assert.equal((yield* driver.switchRef({ cwd, refName: "origin/topic" })).refName, "topic");
      }),
    );
  });

  describe("worktree operations", () => {
    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
      "caches new worktrees on APFS and still sees edits, renames and branch switches",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const worktreesDirectory = yield* makeTmpDir("git-worktrees-");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cached = Effect.fnUntraced(function* (folder: string) {
            const index = yield* git(folder, [
              "rev-parse",
              "--path-format=absolute",
              "--git-path",
              "index",
            ]);
            return Buffer.from(yield* fs.readFile(index)).includes("UNTR");
          });
          const create = (branch: string) =>
            driver.createWorktree(
              { cwd, path: null, refName: "HEAD", newRefName: branch },
              { worktreesDirectory },
            );
          const {
            worktree: { path: folder },
          } = yield* create("agent");
          const status = git(folder, ["status", "--porcelain", "-u"], { GIT_OPTIONAL_LOCKS: "1" });
          const normal = git(folder, ["status", "--porcelain"], { GIT_OPTIONAL_LOCKS: "1" });
          assert.equal(yield* normal, "");
          assert.isTrue(yield* cached(folder));
          assert.isFalse(yield* cached(cwd));
          assert.isNull(yield* driver.readConfigValue(folder, "core.untrackedCache"));
          yield* writeTextFile(folder, "README.md", "edited");
          yield* writeTextFile(folder, "new.txt", "new");
          assert.equal(yield* normal, "M README.md\n?? new.txt");
          yield* fs.rename(path.join(folder, "new.txt"), path.join(folder, "renamed.txt"));
          assert.equal(yield* normal, "M README.md\n?? renamed.txt");
          yield* git(folder, ["switch", "-c", "other"]);
          yield* git(folder, ["add", "."]);
          yield* git(folder, ["commit", "-m", "on other"]);
          yield* git(folder, ["switch", "agent"]);
          assert.equal(yield* normal, "");
          yield* writeTextFile(folder, "renamed.txt", "back");
          assert.equal(yield* normal, "?? renamed.txt");
          assert.equal(yield* status, "?? renamed.txt");
          assert.isTrue(yield* cached(folder));

          yield* git(cwd, ["config", "core.untrackedCache", "false"]);
          assert.isFalse(yield* cached((yield* create("disabled")).worktree.path));
        }),
    );

    it.effect("starts from a branch that shares its name with a tag", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["tag", "v2"]);
        yield* git(cwd, ["checkout", "-b", "v2"]);
        yield* writeTextFile(cwd, "second.txt", "second\n");
        yield* driver.commit(cwd, "On the branch", "", { stage: {} });
        yield* git(cwd, ["checkout", initialBranch]);
        const worktree = `${yield* makeTmpDir("git-worktrees-")}/agent`;
        yield* driver.createWorktree({
          cwd,
          path: worktree,
          refName: "v2",
          newRefName: "agent/work",
          baseRefName: "v2",
        });
        assert.equal(yield* git(worktree, ["log", "-1", "--pretty=%s"]), "On the branch");
        assert.equal(yield* git(cwd, ["config", "branch.agent/work.gh-merge-base"]), "v2");

        yield* writeTextFile(worktree, "agent.txt", "agent\n");
        yield* driver.commit(worktree, "Agent", "", { stage: {} });
        const { sources } = yield* driver.getReviewDiffPreview({ cwd: worktree, baseRef: "v2" });
        assert.deepEqual(
          sources.find((source) => source.kind === "branch-range")?.files?.map(({ path }) => path),
          ["agent.txt"],
        );
      }),
    );

    it.effect("uses the platform checkout default without skipping filters or hooks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hostPlatform = yield* HostProcess.Platform;
        const defaultWorkers = hostPlatform === "darwin" ? "2" : "0";
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "filter.test.smudge", "sed s/original/filtered/g"]);
        yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=test\n");
        yield* writeTextFile(cwd, "asset.txt", "original\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "filtered asset"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\ngit config checkout.workers > checkout-workers\nexit 0\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "parallel");

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/parallel",
          baseRefName: initialBranch,
        });

        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        assert.equal(
          yield* fs.readFileString(path.join(worktreePath, "checkout-workers")),
          `${defaultWorkers}\n`,
        );
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(cwd, ["config", "branch.feature/parallel.gh-merge-base"]),
          initialBranch,
        );
        for (const [configured, expected] of [
          ["1", "1"],
          ["", defaultWorkers],
        ] as const) {
          yield* git(cwd, ["config", "checkout.workers", configured]);
          const configuredPath = path.join(yield* makeTmpDir("git-worktrees-"), "configured");
          yield* driver.createWorktree({
            cwd,
            path: configuredPath,
            refName: initialBranch,
            newRefName: `feature/configured-${expected}`,
          });
          assert.equal(
            yield* fs.readFileString(path.join(configuredPath, "checkout-workers")),
            `${expected}\n`,
          );
        }
      }),
    );
    it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
      "creates a worktree from a %s without recording it as a PR base",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["tag", "v1"]);
          const baseRef =
            kind === "commit"
              ? commit
              : kind === "short-commit"
                ? commit.slice(0, 12)
                : kind === "tag"
                  ? "v1"
                  : "HEAD~0";
          const path = yield* Path.Path;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "revision");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: baseRef,
            newRefName: "feature/revision",
            baseRefName: baseRef,
          });

          assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), commit);
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/revision.gh-merge-base"),
            null,
          );
        }),
    );

    it.effect("a branch begun at a bare commit counts only its own work as Changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "--detach"]);
        yield* writeTextFile(cwd, "earlier.txt", "one\ntwo\nthree\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "work on no branch"]);
        const start = yield* git(cwd, ["rev-parse", "HEAD"]);
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "subagent");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: start,
          newRefName: "agent/part",
          baseRefName: start,
        });
        yield* git(worktreePath, ["branch", "-m", "agent/named-later"]);
        yield* writeTextFile(worktreePath, "own.txt", "mine\n");
        yield* git(worktreePath, ["add", "."]);
        yield* git(worktreePath, ["commit", "-m", "own work"]);

        const branchSource = (preview: { sources: ReadonlyArray<{ kind: string }> }) =>
          preview.sources.find((source) => source.kind === "branch-range") as
            | { baseRef: string | null; diff: string }
            | undefined;
        const own = branchSource(yield* driver.getReviewDiffPreview({ cwd: worktreePath }));
        assert.isTrue(start.startsWith(own?.baseRef ?? "none"));
        assert.include(own?.diff, "own.txt");
        assert.notInclude(own?.diff, "earlier.txt");
        const again = branchSource(
          yield* driver.getReviewDiffPreview({ cwd: worktreePath, baseRef: own!.baseRef! }),
        );
        assert.equal(again?.diff, own?.diff);

        // A start Git no longer has must not take the Changes view away.
        yield* git(cwd, [
          "config",
          "branch.agent/named-later.sshcode-start-commit",
          "1".repeat(40),
        ]);
        const lost = branchSource(yield* driver.getReviewDiffPreview({ cwd: worktreePath }));
        assert.equal(lost?.baseRef, initialBranch);
      }),
    );

    it.effect("a branch gets a new checkout after agents switched away in its earlier ones", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "fix/login"]);
        const worktreesDirectory = yield* makeTmpDir("git-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const folders = new Set<string>();
        for (const time of ["first", "second", "third", "fourth"]) {
          const { worktree } = yield* driver.createWorktree(
            { cwd, refName: "fix/login", path: null },
            { worktreesDirectory },
          );
          assert.equal(yield* git(worktree.path, ["branch", "--show-current"]), "fix/login");
          yield* git(worktree.path, ["switch", "--quiet", "-c", `agent/${time}`]);
          folders.add(worktree.path);
        }
        assert.equal(folders.size, 4);
      }),
    );

    it.effect("resolves qualified worktree bases in their explicit namespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", cwd]);
        const sha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/topic", sha]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/origin/topic", sha]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const [refName, remoteRefName] of [
          ["refs/remotes/origin/topic", "origin/topic"],
          ["refs/heads/origin/topic", "origin/origin/topic"],
        ] as const) {
          assert.deepEqual(
            yield* driver.resolveRemoteTrackingCommit({
              cwd,
              refName,
              fallbackRemoteName: "origin",
            }),
            { commitSha: sha, remoteRefName },
          );
        }
      }),
    );

    it.effect("returns the created checkout when saving its PR base fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "base"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("branch.topic.gh-merge-base")
            ? Effect.succeed(makeNonRepositoryHandle())
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const path = (yield* Path.Path).join(yield* makeTmpDir(), "topic");
        const result = yield* driver.createWorktree({
          cwd,
          path,
          newRefName: "topic",
          refName: "base",
          baseRefName: "base",
        });
        assert.equal(result.worktree.path, path);
        assert.equal(yield* git(path, ["branch", "--show-current"]), "topic");
      }),
    );

    it.effect.each(["release/v2", "refs/heads/release/v2", "deadbeef"])(
      "records the branch name when creating a worktree from %s",
      (baseRef) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const baseBranch = baseRef.replace(/^refs\/heads\//, "");
          yield* git(cwd, ["branch", baseBranch]);
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "branch"),
            refName: baseRef,
            newRefName: "feature/branch",
            baseRefName: baseRef,
          });

          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/branch.gh-merge-base"),
            baseBranch,
          );
        }),
    );

    it.effect.each(["release/v2", "origin/release/v2", "refs/remotes/origin/release/v2"])(
      "records a remote-only PR base when creating a worktree from %s",
      (baseRef) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* initBareRepo(remote);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/release/v2"]);
          const commit = yield* git(cwd, ["rev-parse", "origin/release/v2"]);
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "remote"),
            refName: commit,
            newRefName: "feature/remote",
            baseRefName: baseRef,
          });

          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/remote.gh-merge-base"),
            "release/v2",
          );
        }),
    );

    it("parses checkout progress lines from git's stderr", () => {
      assert.deepStrictEqual(parseGitCheckoutProgressLine("Updating files:  78% (2104/2700)"), {
        percent: 78,
        completed: 2104,
        total: 2700,
      });
      // Progress lines arrive carriage-return separated and end with a done marker.
      assert.deepStrictEqual(
        parseGitCheckoutProgressLine("Updating files: 100% (2700/2700), done."),
        { percent: 100, completed: 2700, total: 2700 },
      );
      assert.strictEqual(parseGitCheckoutProgressLine("Preparing worktree (new branch 'x')"), null);
    });

    // NTFS rejects a newline in a file name, so there is nothing to preserve there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "preserves newline characters in worktree paths when listing refs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(worktreesRoot, "linked\nworktree");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(cwd, ["worktree", "add", "-b", "feature/newline-path", worktreePath]);

          const refs = yield* driver.listRefs({ cwd, refresh: true });
          const listedPath = refs.refs.find(
            (ref) => ref.name === "feature/newline-path",
          )?.worktreePath;

          if (typeof listedPath !== "string") {
            return assert.fail("expected the linked branch to include its worktree path");
          }
          assert.equal(
            NodeFS.realpathSync.native(listedPath),
            NodeFS.realpathSync.native(worktreePath),
          );
        }),
    );

    it.effect("reads the new repository when a worktree folder is used again for another", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Two projects of the same name share the folder for their worktrees.
        const first = `${yield* makeTmpDir()}/app`;
        const second = `${yield* makeTmpDir()}/app`;
        const worktreesDirectory = yield* makeTmpDir("git-worktrees-");
        const paths: Array<string> = [];
        for (const cwd of [first, second]) {
          yield* Effect.sync(() => NodeFS.mkdirSync(cwd));
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["branch", cwd === first ? "only-in-first" : "only-in-second"]);
          const { worktree } = yield* driver.createWorktree(
            { cwd, path: null, refName: "HEAD", newRefName: "fix" },
            { worktreesDirectory },
          );
          paths.push(worktree.path);
          const { refs } = yield* driver.listRefs({ cwd: worktree.path });
          assert.include(
            refs.map((ref) => ref.name),
            cwd === first ? "only-in-first" : "only-in-second",
          );
          if (cwd === first) yield* driver.removeWorktree({ cwd, path: worktree.path });
        }
        assert.equal(paths[0], paths[1]);
      }),
    );

    it.effect("opens a branch again after its worktree folder was deleted by hand", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreesDirectory = yield* makeTmpDir("git worktrees ");
        const open = driver.createWorktree(
          { cwd, path: null, refName: "feature" },
          { worktreesDirectory },
        );
        yield* git(cwd, ["branch", "feature"]);
        const first = yield* open;
        yield* Effect.sync(() => NodeFS.rmSync(first.worktree.path, { recursive: true }));
        const second = yield* open;
        assert.equal(second.worktree.path, first.worktree.path);
        assert.equal(yield* git(second.worktree.path, ["branch", "--show-current"]), "feature");

        // A new branch in the same place, and the old one in the main folder.
        yield* Effect.sync(() => NodeFS.rmSync(first.worktree.path, { recursive: true }));
        assert.deepEqual(yield* driver.switchRef({ cwd, refName: "feature" }), {
          refName: "feature",
        });
        yield* driver.createWorktree({
          cwd,
          path: first.worktree.path,
          refName: initialBranch,
          newRefName: "fresh",
        });
        assert.equal(yield* git(first.worktree.path, ["branch", "--show-current"]), "fresh");

        // A folder that is there keeps its branch.
        const refused = yield* driver.switchRef({ cwd, refName: "fresh" }).pipe(Effect.flip);
        assert.include(refused.message, "already checked out in another worktree");
        assert.deepEqual(refused._tag === "GitCommandError" && refused.checkoutConflict, {
          path: NodeFS.realpathSync(first.worktree.path),
          branch: "fresh",
        });
        const taken = yield* driver
          .createWorktree({ cwd, path: `${worktreesDirectory}/more`, refName: "fresh" })
          .pipe(Effect.flip);
        assert.equal(
          taken._tag === "GitCommandError" && taken.reason,
          "branch_checked_out_in_worktree",
        );
      }),
    );

    alone("checks out submodules in a new worktree", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        // Git refuses `file:` submodule transports by default (CVE-2022-39253)
        // and ignores repo-level config for it, so a local fixture needs the
        // env allowance. Real submodules are https/ssh and need none of this.
        const previousAllowedProtocol = process.env.GIT_ALLOW_PROTOCOL;
        process.env.GIT_ALLOW_PROTOCOL = "file";
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousAllowedProtocol === undefined) {
              delete process.env.GIT_ALLOW_PROTOCOL;
            } else {
              process.env.GIT_ALLOW_PROTOCOL = previousAllowedProtocol;
            }
          }),
        );

        // A real submodule: `git worktree add` leaves these empty, which is
        // what silently strips shared tooling out of every new worktree.
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", submoduleRepo, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "submodule-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/submodules",
        });

        assert.equal(
          yield* fileSystem.exists(pathService.join(worktreePath, "shared", "SHARED.md")),
          true,
        );

        // Git never removes such a worktree unforced. The submodule's repository goes with it, so
        // what is only in there still counts.
        const shared = pathService.join(worktreePath, "shared");
        // A cloned submodule does not inherit the fixture repository's local Git identity.
        yield* git(shared, ["config", "user.name", "Test"]);
        yield* git(shared, ["config", "user.email", "test@example.invalid"]);
        const path = pathService.relative(cwd, worktreePath);
        const keeps = Effect.fnUntraced(function* (why: string) {
          const kept = yield* driver.removeWorktree({ cwd, path }).pipe(Effect.flip);
          assert.include(kept.detail, why);
          assert.isTrue(yield* fileSystem.exists(shared));
        });
        yield* writeTextFile(shared, "notes.md", "not saved anywhere else");
        yield* keeps("uncommitted changes");
        yield* git(shared, ["config", "status.showUntrackedFiles", "no"]);
        yield* keeps("submodule");
        yield* git(shared, ["stash", "push", "--include-untracked"]);
        yield* keeps("submodule");
        yield* git(shared, ["stash", "pop"]);
        yield* git(shared, ["add", "."]);
        yield* git(shared, ["commit", "-m", "only here"]);
        yield* git(worktreePath, ["commit", "-am", "move the submodule"]);
        yield* keeps("submodule");
        yield* git(shared, ["push", "origin", "HEAD:refs/heads/notes"]);
        yield* driver.removeWorktree({ cwd, path });
        assert.isFalse(yield* fileSystem.exists(worktreePath));
      }),
    );

    alone("never waits for a hidden login while it checks out a private submodule", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const parent = yield* makeTmpDir("git-private-submodule-");
        // Stands in for ssh and writes down whether Git may ask for a password.
        const asked = pathService.join(parent, "asked");
        const fakeSsh = pathService.join(parent, "fake-ssh");
        yield* writeTextFile(
          parent,
          "fake-ssh",
          `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT $SSH_ASKPASS_REQUIRE" > "${asked}"\nexit 255\n`,
        );
        yield* fileSystem.chmod(fakeSsh, 0o755);
        const previousSsh = process.env.GIT_SSH_COMMAND;
        process.env.GIT_SSH_COMMAND = fakeSsh;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousSsh === undefined) delete process.env.GIT_SSH_COMMAND;
            else process.env.GIT_SSH_COMMAND = previousSsh;
          }),
        );

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(
          cwd,
          ".gitmodules",
          '[submodule "private"]\n\tpath = private\n\turl = git@example.invalid:owner/private.git\n',
        );
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${head.trim()},private`]);
        yield* git(cwd, ["commit", "-m", "add private submodule"]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: pathService.join(yield* makeTmpDir("git-worktrees-"), "private-submodule"),
          refName: initialBranch,
          newRefName: "feature/private-submodule",
        });
        assert.equal((yield* fileSystem.readFileString(asked)).trim(), "0 never");
      }),
    );

    it.effect("still creates the worktree when submodule checkout fails", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        // Points at a repository that does not exist, so the checkout fails the
        // way an unreachable private remote would. Creation must still succeed.
        yield* writeTextFile(
          cwd,
          ".gitmodules",
          '[submodule "missing"]\n\tpath = missing\n\turl = /nonexistent/repo.git\n',
        );
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add unreachable submodule"]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "broken-submodule-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/broken-submodules",
        });

        assert.equal(created.worktree.path, worktreePath);
        assert.equal(yield* fileSystem.exists(worktreePath), true);
      }),
    );

    it.effect(
      "keeps generated paths distinct across branch spellings and equal repository basenames",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTmpDir();
          const worktreesDirectory = yield* makeTmpDir();
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const paths = new Set<string>();
          for (const owner of ["one", "two"]) {
            const cwd = path.join(root, owner, "repository");
            yield* fs.makeDirectory(cwd, { recursive: true });
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            for (const branch of ["feat/a", "feat-a"]) {
              const created = yield* driver.createWorktree(
                { cwd, path: null, refName: initialBranch, newRefName: branch },
                { worktreesDirectory },
              );
              paths.add(created.worktree.path);
              assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
            }
          }
          assert.equal(paths.size, 4);
        }),
    );

    it.effect("bounds a generated worktree folder in UTF-8 bytes without changing the branch", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const branch = "feature/" + "🚀".repeat(24);
        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: branch },
          { worktreesDirectory },
        );
        const folder = path.basename(created.worktree.path);
        assert.isAtMost(Buffer.byteLength(folder), 40);
        assert.notInclude(folder, "�");
        assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
      }),
    );

    it.effect("creates worktrees under the configured worktrees directory", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        const expected = pathService.join(
          worktreesDirectory,
          pathService.basename(cwd),
          "feature-custom-dir",
        );
        assert.equal(created.worktree.path, expected);
        assert.equal(yield* fileSystem.exists(expected), true);

        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
            { worktreesDirectory: "relative/worktrees" },
          )
          .pipe(Effect.flip);
        assert.match(error.detail, /must be an absolute folder on this machine/);

        const rootError = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/root-dir" },
            { worktreesDirectory: "/" },
          )
          .pipe(Effect.flip);
        assert.match(rootError.detail, /not a drive root/);
      }),
    );

    it.effect(
      "removes finished checkouts and their Git registrations even with installed dependencies",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fs = yield* FileSystem.FileSystem;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const { worktree } = yield* driver.createWorktree({
            cwd,
            path: null,
            refName: initialBranch,
            newRefName: "feature/finished",
          });
          yield* writeTextFile(worktree.path, "node_modules/pkg/index.js", "installed");
          yield* driver.removeWorktree({ cwd, path: worktree.path, force: true });
          assert.isFalse(yield* fs.exists(worktree.path));
          assert.notInclude(yield* driver.listWorktreePaths(cwd), worktree.path);
          // Existing cleanup callers still own the branch's lifetime.
          assert.include(yield* driver.listLocalBranchNames(cwd), worktree.refName);
        }),
    );

    alone("resolves the submodule mode from the option, then t3.json", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const previousAllowedProtocol = process.env.GIT_ALLOW_PROTOCOL;
        process.env.GIT_ALLOW_PROTOCOL = "file";
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousAllowedProtocol === undefined) {
              delete process.env.GIT_ALLOW_PROTOCOL;
            } else {
              process.env.GIT_ALLOW_PROTOCOL = previousAllowedProtocol;
            }
          }),
        );

        // inner -> nested, so a recursive init populates nested/NESTED.md and
        // a top-level init leaves it empty.
        const nestedRepo = yield* makeTmpDir("git-nested-");
        yield* initRepoWithCommit(nestedRepo);
        yield* writeTextFile(nestedRepo, "NESTED.md", "# nested\n");
        yield* git(nestedRepo, ["add", "."]);
        yield* git(nestedRepo, ["commit", "-m", "nested"]);
        const innerRepo = yield* makeTmpDir("git-inner-");
        yield* initRepoWithCommit(innerRepo);
        yield* writeTextFile(innerRepo, "INNER.md", "# inner\n");
        yield* git(innerRepo, ["submodule", "add", nestedRepo, "nested"]);
        yield* git(innerRepo, ["add", "."]);
        yield* git(innerRepo, ["commit", "-m", "inner"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", innerRepo, "inner"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreesDir = yield* makeTmpDir("git-worktrees-");

        const createWithMode = Effect.fn(function* (
          fileMode: WorktreeSubmodules,
          branch: string,
          submodules: WorktreeSubmodules | null = null,
        ) {
          yield* writeTextFile(cwd, "t3.json", `{ "worktreeSubmodules": "${fileMode}" }`);
          yield* git(cwd, ["add", "t3.json"]);
          // Consecutive cases may reuse a file mode to test the option alone.
          yield* git(cwd, ["commit", "--allow-empty", "-m", `submodules: ${fileMode}`]);
          const worktreePath = pathService.join(worktreesDir, branch);
          const disabled = yield* Ref.make<"settings" | "t3.json" | false>(false);
          yield* driver.createWorktree(
            { cwd, path: worktreePath, refName: initialBranch, newRefName: branch },
            {
              submodules,
              progress: { onSubmodulesDisabled: ({ source }) => Ref.set(disabled, source) },
            },
          );
          return {
            disabled: yield* Ref.get(disabled),
            inner: yield* fileSystem.exists(pathService.join(worktreePath, "inner", "INNER.md")),
            nested: yield* fileSystem.exists(
              pathService.join(worktreePath, "inner", "nested", "NESTED.md"),
            ),
          };
        });

        assert.deepEqual(yield* createWithMode("recursive", "recursive"), {
          disabled: false,
          inner: true,
          nested: true,
        });
        assert.deepEqual(yield* createWithMode("top-level", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        // A resolved setting outranks the file in both directions.
        assert.deepEqual(yield* createWithMode("recursive", "setting-none", "none"), {
          disabled: "settings",
          inner: false,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "setting-wins", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "none"), {
          disabled: "t3.json",
          inner: false,
          nested: false,
        });
      }),
    );

    it.effect("reports checkout progress during parallel worktree creation", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        for (let index = 0; index < 200; index += 1) {
          yield* writeTextFile(cwd, `file-${index}.txt`, `${index}\n`);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add files"]);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "progress-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const seen = yield* Ref.make<Array<{ percent: number; completed: number; total: number }>>(
          [],
        );
        const claimed = yield* Ref.make<{ path: string; existed: boolean } | null>(null);

        yield* driver.createWorktree(
          { cwd, path: worktreePath, refName: initialBranch, newRefName: "feature/progress" },
          {
            progress: {
              onWorktreeClaimed: (path) =>
                Ref.set(claimed, { path, existed: NodeFS.existsSync(path) }),
              onCheckoutProgress: (update) => Ref.update(seen, (all) => [...all, update]),
            },
          },
        );
        // Claimed only once git has registered the directory.
        assert.deepEqual(yield* Ref.get(claimed), { path: worktreePath, existed: true });

        // Git separates live progress updates with `\r`, so the driver must
        // surface every intermediate percentage, not just the final line.
        const updates = yield* Ref.get(seen);
        assert.isAbove(updates.length, 1);
        assert.equal(updates.at(-1)?.percent, 100);
        assert.equal(updates.at(-1)?.total, 201);
        const completed = updates.map((update) => update.completed);
        assert.deepEqual(
          completed,
          completed.toSorted((a, b) => a - b),
        );
      }),
    );

    it.effect("removes a worktree whole when a folder in it is read-only", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "read-only");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/read-only",
        });
        yield* fileSystem.writeFileString(pathService.join(cwd, ".git/info/exclude"), "mod/\n");
        const modules = pathService.join(worktreePath, "mod");
        yield* fileSystem.makeDirectory(modules);
        yield* fileSystem.writeFileString(pathService.join(modules, "go.mod"), "module\n");
        yield* fileSystem.chmod(modules, 0o555);
        yield* Effect.addFinalizer(() => fileSystem.chmod(modules, 0o755).pipe(Effect.ignore));
        yield* driver.removeWorktree({ cwd, path: worktreePath });
        assert.equal(yield* fileSystem.exists(worktreePath), false);
      }),
    );

    it.effect("refuses to force-remove another checkout through a substituted link", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const path = `${yield* makeTmpDir()}/tmp`;
        yield* git(cwd, ["worktree", "add", "--detach", path]);
        yield* writeTextFile(path, "draft", "mine");
        yield* git(cwd, ["worktree", "move", path, path + "-moved"]);
        NodeFS.symlinkSync(path + "-moved", path, "junction");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const result = yield* Effect.result(driver.removeWorktree({ cwd, path, force: true }));
        assert.equal(NodeFS.readFileSync(`${path}-moved/draft`, "utf8"), "mine");
        assert.isTrue(Result.isFailure(result));
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
      "keeps a worktree with a disk mounted inside it, and what is on the disk",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const folder = yield* makeTmpDir();
          const path = `${folder}/mounted`;
          yield* git(cwd, ["worktree", "add", "--detach", path]);
          const disk = `${path}/Other disk`;
          NodeFS.mkdirSync(disk);
          const hdiutil = (...args: string[]) =>
            NodeChildProcess.execFileSync("/usr/bin/hdiutil", args, { stdio: "pipe" });
          const image = `${folder}/disk.sparseimage`;
          hdiutil(
            "create",
            "-type",
            "SPARSE",
            "-size",
            "2m",
            "-fs",
            "HFS+",
            "-volname",
            "x",
            image,
          );
          yield* Effect.acquireRelease(
            Effect.sync(() => hdiutil("attach", "-nobrowse", "-mountpoint", disk, image)),
            () => Effect.sync(() => hdiutil("detach", "-force", disk)),
          );
          NodeFS.writeFileSync(`${disk}/draft`, "mine");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const error = yield* driver.removeWorktree({ cwd, path, force: true }).pipe(Effect.flip);
          assert.equal(NodeFS.readFileSync(`${disk}/draft`, "utf8"), "mine");
          assert.include(error.message, "another disk or folder is mounted inside it");
          // Scratch cleanup can also encounter the mount as the root of its walk.
          yield* Effect.flip(Effect.tryPromise(() => removeScratchFolder(disk)));
          assert.equal(NodeFS.readFileSync(`${disk}/draft`, "utf8"), "mine");
        }).pipe(Effect.scoped),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
      "leaves only a file locked in Finder of a worktree, not all that Git had not reached",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const path = `${yield* makeTmpDir()}/locked`;
          yield* git(cwd, ["worktree", "add", "--detach", path]);
          yield* writeTextFile(cwd, ".git/info/exclude", "mod*/\n");
          for (let folder = 0; folder < 20; folder++) {
            NodeFS.mkdirSync(`${path}/mod${folder}`);
            yield* writeTextFile(path, `mod${folder}/file`, "package");
          }
          const locked = `${path}/mod7/file`;
          const chflags = (flag: string) =>
            NodeChildProcess.execFileSync("/usr/bin/chflags", [flag, locked]);
          yield* Effect.acquireRelease(
            Effect.sync(() => chflags("uchg")),
            () => Effect.sync(() => chflags("nouchg")),
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.removeWorktree({ cwd, path, force: true }).pipe(Effect.flip);
          assert.deepEqual(NodeFS.readdirSync(path), ["mod7"]);
        }).pipe(Effect.scoped),
    );

    it.effect("removes a worktree whole when files in its read-only folder share their data", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const path = `${yield* makeTmpDir()}/linked`;
        yield* git(cwd, ["worktree", "add", "--detach", path]);
        yield* writeTextFile(cwd, ".git/info/exclude", "mod/\n");
        NodeFS.mkdirSync(`${path}/mod`);
        yield* writeTextFile(path, "mod/a", "package");
        // As pnpm does with a package that is installed twice.
        for (const name of ["b", "c"]) NodeFS.linkSync(`${path}/mod/a`, `${path}/mod/${name}`);
        NodeFS.chmodSync(`${path}/mod`, 0o555);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (NodeFS.existsSync(`${path}/mod`)) NodeFS.chmodSync(`${path}/mod`, 0o755);
          }),
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.removeWorktree({ cwd, path, force: true });
        assert.isFalse(NodeFS.existsSync(path));
      }),
    );

    it.effect("keeps a dirty checkout even when its name starts a new error line", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const path = `${yield* makeTmpDir()}/name\nerror: failed to delete 'x'`;
        yield* git(cwd, ["worktree", "add", "--detach", path]);
        yield* writeTextFile(path, "draft", "mine");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const result = yield* Effect.result(driver.removeWorktree({ cwd, path }));
        assert.equal(NodeFS.readFileSync(`${path}/draft`, "utf8"), "mine");
        assert.isTrue(Result.isFailure(result));
      }),
    );

    it.effect(
      "never deletes a local folder when Git resolves a short worktree name elsewhere",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const path = `${yield* makeTmpDir()}/other`;
          yield* git(cwd, ["worktree", "add", "--detach", path]);
          yield* writeTextFile(cwd, ".git/info/exclude", "mod/\n");
          NodeFS.mkdirSync(`${path}/mod`);
          yield* writeTextFile(path, "mod/file", "cache");
          NodeFS.chmodSync(`${path}/mod`, 0o555);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (NodeFS.existsSync(`${path}/mod`)) NodeFS.chmodSync(`${path}/mod`, 0o755);
            }),
          );
          NodeFS.mkdirSync(`${cwd}/other`);
          yield* writeTextFile(cwd, "other/draft", "mine");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* Effect.result(driver.removeWorktree({ cwd, path: "other" }));
          assert.equal(NodeFS.readFileSync(`${cwd}/other/draft`, "utf8"), "mine");
        }),
    );

    it.effect("keeps edits in a worktree whose path holds the words Git fails with", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "error: failed to delete 'it'",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/words",
        });
        const edited = pathService.join(worktreePath, "notes.txt");
        yield* fileSystem.writeFileString(edited, "mine\n");
        yield* driver.removeWorktree({ cwd, path: worktreePath }).pipe(Effect.flip);
        assert.equal(yield* fileSystem.readFileString(edited), "mine\n");
      }),
    );

    it.effect("creates and removes a worktree and its new local branch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "feature-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/worktree",
        });

        assert.equal(created.worktree.path, worktreePath);
        assert.equal(created.worktree.refName, "feature/worktree");
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/worktree");

        yield* driver.removeWorktree({ cwd, path: worktreePath });
        yield* driver.deleteLocalBranch({
          cwd,
          refName: "feature/worktree",
          force: true,
        });
        const fileSystem = yield* FileSystem.FileSystem;
        assert.equal(yield* fileSystem.exists(worktreePath), false);
        assert.notInclude(yield* driver.listLocalBranchNames(cwd), "feature/worktree");
      }),
    );

    it.effect("keeps a worktree whose untracked files status is configured to hide", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "hidden");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/hidden",
        });
        yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) assert.include(result.failure.detail, "uncommitted changes");
        const fileSystem = yield* FileSystem.FileSystem;
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "notes.txt")),
          "draft\n",
        );
      }),
    );

    alone("allows worktree removal to run longer than the default command timeout", () =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const removalStarted = yield* Deferred.make<void>();
        const delayedRemovalSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.join(" ").includes("worktree remove")
            ) {
              yield* Deferred.succeed(removalStarted, undefined);
              yield* Effect.sleep("31 seconds");
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, delayedRemovalSpawner),
          Effect.provide(layerServerConfig),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "slow-removal");

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/slow-removal",
        });

        const removal = yield* driver
          .removeWorktree({ cwd, path: worktreePath, force: true })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(removalStarted);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(removal);

        assert.equal(yield* fileSystem.exists(worktreePath), false);
      }),
    );

    it.effect("removes the same worktree path twice without failing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "shared");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/shared",
        });

        // Two threads can record the same worktree path; the second delete
        // must be a no-op instead of exit 128.
        yield* driver.removeWorktree({ cwd, path: worktreePath });
        yield* driver.removeWorktree({ cwd, path: worktreePath });
      }),
    );

    it.effect("drops the registration of an already-gone worktree, and no other", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreesRoot = yield* fileSystem.realPath(yield* makeTmpDir("git-worktrees-"));
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const name of ["stale", "unplugged"])
          yield* driver.createWorktree({
            cwd,
            path: pathService.join(worktreesRoot, name),
            refName: initialBranch,
            newRefName: `feature/${name}`,
          });
        // One was deleted behind Git's back. The other's drive is only away.
        yield* fileSystem.remove(pathService.join(worktreesRoot, "stale"), { recursive: true });
        const unplugged = pathService.join(worktreesRoot, "unplugged");
        const away = pathService.join(cwd, "away");
        yield* fileSystem.rename(unplugged, away);

        // Two chats can record one path. The second time Git no longer knows it and refuses.
        const stale = pathService.join(worktreesRoot, "stale");
        yield* driver.removeWorktree({ cwd, path: stale });
        yield* driver.removeWorktree({ cwd, path: stale });

        const registered = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.notInclude(registered, "stale");
        assert.include(registered, unplugged);
        yield* fileSystem.rename(away, unplugged);
        assert.equal(yield* git(unplugged, ["branch", "--show-current"]), "feature/unplugged");
      }),
    );

    it.effect(
      "keeps an unchecked index-only staged file when a pre-commit hook adds a colliding path",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          yield* writeTextFile(cwd, "slot", "staged-only-important\n");
          yield* git(cwd, ["add", "slot"]);
          yield* fs.remove(`${cwd}/slot`);
          yield* writeTextFile(cwd, "a.txt", "a\n");
          const hook = `${cwd}/.git/hooks/pre-commit`;
          yield* fs.writeFileString(
            hook,
            "#!/bin/sh\nmkdir -p slot\necho from-hook > slot/gen.txt\ngit add slot/gen.txt\n",
          );
          yield* fs.chmod(hook, 0o755);

          const status = yield* driver.statusDetailsLocal(cwd);
          const context = yield* driver.prepareCommitContext(cwd, ["a.txt"], ["a.txt"]);
          assert.isNotNull(context);
          yield* driver.commit(cwd, "Commit a", "", {
            stage: { filePaths: ["a.txt"] },
            expectedCommit: { parent: status.headCommit ?? null, ...context },
          });
          assert.equal(yield* git(cwd, ["show", "HEAD:a.txt"]), "a");
          assert.equal(yield* git(cwd, ["show", ":slot"]), "staged-only-important");
        }),
    );

    it.effect(
      "requires both halves of a case-only rename in partial commits and commits both cleanly together",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["config", "core.ignorecase", "true"]);
          yield* writeTextFile(cwd, "Foo.txt", "original\n");
          yield* git(cwd, ["add", "Foo.txt"]);
          yield* git(cwd, ["commit", "-m", "add Foo.txt"]);
          yield* git(cwd, ["mv", "Foo.txt", "foo.txt"]);
          yield* writeTextFile(cwd, "foo.txt", "edited\n");
          yield* writeTextFile(cwd, "other.txt", "other\n");
          const tip = yield* git(cwd, ["rev-parse", "HEAD"]);

          for (const half of [["Foo.txt"], ["foo.txt"]] as const) {
            const err = yield* driver.prepareCommitContext(cwd, half, half).pipe(Effect.flip);
            assert.include(err.message, "letter case");
            const direct = yield* driver
              .commit(cwd, "Half", "", { stage: { filePaths: half } })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(direct));
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), tip);
          }

          // Unrelated selection commits cleanly while the case-only rename stays staged.
          const otherCtx = yield* driver.prepareCommitContext(cwd, ["other.txt"], ["other.txt"]);
          assert.isNotNull(otherCtx);
          yield* driver.commit(cwd, "Commit other", "", {
            stage: { filePaths: ["other.txt"] },
            expectedCommit: { parent: tip, ...otherCtx },
          });
          assert.equal(yield* git(cwd, ["show", "HEAD:other.txt"]), "other");

          // Selecting both halves commits only foo.txt with the edited content and deletes Foo.txt.
          const both = ["Foo.txt", "foo.txt"];
          const bothParent = yield* git(cwd, ["rev-parse", "HEAD"]);
          const bothCtx = yield* driver.prepareCommitContext(cwd, both, both);
          assert.isNotNull(bothCtx);
          yield* driver.commit(cwd, "Rename Foo to foo", "", {
            stage: { filePaths: both },
            expectedCommit: { parent: bothParent, ...bothCtx },
          });
          assert.equal(
            yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]),
            "README.md\nfoo.txt\nother.txt",
          );
          assert.equal(yield* git(cwd, ["show", "HEAD:foo.txt"]), "edited");
          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
        }),
    );

    it.effect.each(["false", "true", "copies"] as const)(
      "matches review and commit for moved replacements and staged deletions with diff.renames=%s",
      (mode) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["config", "diff.renames", mode]);

          // Move + replacement at the old path must review and commit the replacement.
          yield* git(cwd, ["mv", "README.md", "moved.md"]);
          yield* writeTextFile(cwd, "README.md", "replacement\n");
          const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          assert.include(
            preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "",
            "+replacement",
          );
          const status = yield* driver.statusDetailsLocal(cwd);
          const reviewed = status.workingTree.files.map((file) => file.path);
          const context = yield* driver.prepareCommitContext(cwd, undefined, reviewed);
          assert.isNotNull(context);
          yield* driver.commit(cwd, "Move and replace", "", {
            stage: {},
            expectedCommit: { parent: status.headCommit ?? null, ...context },
          });
          assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "replacement");

          // Staged deletion with local notes kept on disk stays deleted regardless of diff.renames.
          yield* git(cwd, ["rm", "--cached", "moved.md"]);
          yield* writeTextFile(cwd, "moved.md", "local notes\n");
          const delPreview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          const delDiff =
            delPreview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";
          assert.include(delDiff, "deleted file mode");
          assert.notInclude(delDiff, "local notes");
          const delContext = yield* driver.prepareCommitContext(cwd, undefined, ["moved.md"]);
          assert.isNotNull(delContext);
          assert.notInclude(delContext.stagedPatch, "local notes");
          yield* driver.commit(cwd, "Remove moved", "", {
            stage: {},
            expectedCommit: { parent: yield* git(cwd, ["rev-parse", "HEAD"]), ...delContext },
          });
          assert.equal(yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]), "README.md");
          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? moved.md");
        }),
    );

    it.effect(
      "refuses a partial selection while a revert is under way and allows a whole commit",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "a.txt", "a1\n");
          yield* writeTextFile(cwd, "b.txt", "b1\n");
          yield* git(cwd, ["add", "a.txt", "b.txt"]);
          yield* git(cwd, ["commit", "-m", "v1"]);
          const v1 = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "a.txt", "a2\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* git(cwd, ["commit", "-m", "v2"]);
          yield* driver.execute({
            operation: "test.revert",
            cwd,
            args: ["revert", v1],
            allowNonZeroExit: true,
          });
          yield* writeTextFile(cwd, "a.txt", "resolved\n");
          yield* git(cwd, ["add", "a.txt"]);

          const err = yield* driver
            .prepareCommitContext(cwd, ["a.txt"], ["a.txt"])
            .pipe(Effect.flip);
          assert.include(err.message, "revert");
          assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(`${cwd}/.git/REVERT_HEAD`));

          const status = yield* driver.statusDetailsLocal(cwd);
          const reviewed = status.workingTree.files.map((file) => file.path);
          const whole = yield* driver.prepareCommitContext(cwd, undefined, reviewed);
          assert.isNotNull(whole);
          yield* driver.commit(cwd, "Revert v1", "", {
            stage: {},
            expectedCommit: { parent: status.headCommit ?? null, ...whole },
          });
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(`${cwd}/.git/REVERT_HEAD`));
          assert.equal(yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]), "README.md\na.txt");
        }),
    );

    it.effect("finishes a merge under way even when its tree matches HEAD (-s ours)", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* writeTextFile(cwd, "other.txt", "other\n");
        yield* git(cwd, ["add", "other.txt"]);
        yield* git(cwd, ["commit", "-m", "other"]);
        yield* git(cwd, ["checkout", "-"]);
        yield* git(cwd, ["merge", "--no-commit", "-s", "ours", "other"]);

        const status = yield* driver.statusDetailsLocal(cwd);
        assert.equal(status.unfinishedWork?.kind, "merge");
        const context = yield* driver.prepareCommitContext(cwd, undefined, []);
        assert.isNotNull(context);
        assert.include(context.mergeMessage ?? "", "other");
        yield* driver.commit(cwd, context.mergeMessage || "Merge other", "", {
          stage: {},
          expectedCommit: { parent: status.headCommit ?? null, ...context },
        });
        const parents = (yield* git(cwd, ["log", "-1", "--format=%P", "HEAD"])).split(" ");
        assert.equal(parents.length, 2);
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).unfinishedWork);
      }),
    );

    it.effect(
      "lists and commits a folder replacing a tracked file when files live deeper or untracked mode is a boolean",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;

          yield* writeTextFile(cwd, "sub/file", "tracked\n");
          yield* writeTextFile(cwd, "ignored-dir", "tracked\n");
          yield* writeTextFile(cwd, ".gitignore", "*.ign\n");
          yield* git(cwd, ["add", "-A"]);
          yield* git(cwd, ["commit", "-m", "add tracked files"]);

          // Replace sub/file with a folder whose only file is nested deeper, and
          // replace ignored-dir with a folder containing only an ignored file.
          yield* fs.remove(`${cwd}/sub/file`);
          yield* writeTextFile(cwd, "sub/file/deep/x.txt", "nested\n");
          yield* fs.remove(`${cwd}/ignored-dir`);
          yield* writeTextFile(cwd, "ignored-dir/skip.ign", "ignored\n");

          for (const mode of ["normal", "true", "yes", "1"]) {
            yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
            const status = yield* driver.statusDetailsLocal(cwd);
            const paths = status.workingTree.files.map((file) => file.path);
            assert.include(paths, "sub/file");
            assert.include(paths, "sub/file/");
            assert.include(paths, "ignored-dir");
            assert.notInclude(paths, "ignored-dir/");
          }

          const status = yield* driver.statusDetailsLocal(cwd);
          const reviewed = status.workingTree.files.map((file) => file.path);
          const context = yield* driver.prepareCommitContext(cwd, undefined, reviewed);
          assert.isNotNull(context);
          yield* driver.commit(cwd, "Replace tracked files", "", {
            stage: {},
            expectedCommit: { parent: status.headCommit ?? null, ...context },
          });
          assert.include(
            yield* git(cwd, ["ls-tree", "-r", "--name-only", "HEAD"]),
            "sub/file/deep/x.txt",
          );
        }),
    );

    it.effect(
      "commits an untracked nested repository in both whole and selected commits without weakening file replacement checks",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;

          const makeNested = (name: string) =>
            Effect.gen(function* () {
              const nested = `${cwd}/${name}`;
              yield* fs.makeDirectory(nested, { recursive: true });
              yield* git(nested, ["init", "-b", "main"]);
              yield* git(nested, ["config", "user.name", "Test"]);
              yield* git(nested, ["config", "user.email", "test@example.com"]);
              yield* writeTextFile(nested, "inner.txt", "inner\n");
              yield* git(nested, ["add", "-A"]);
              yield* git(nested, ["commit", "-m", "inner"]);
            });

          // Whole commit with reviewedPaths from status (names nested/ with trailing slash).
          yield* makeNested("nested");
          const wholeStatus = yield* driver.statusDetailsLocal(cwd);
          const wholeReviewed = wholeStatus.workingTree.files.map((file) => file.path);
          assert.include(wholeReviewed, "nested/");
          const wholeContext = yield* driver.prepareCommitContext(cwd, undefined, wholeReviewed);
          assert.isNotNull(wholeContext);
          yield* driver.commit(cwd, "Add nested repo", "", {
            stage: {},
            expectedCommit: { parent: wholeStatus.headCommit ?? null, ...wholeContext },
          });
          assert.include(yield* git(cwd, ["ls-tree", "HEAD"]), "160000 commit");

          // Selected commit for another nested repository, leaving an unrelated edit behind.
          yield* makeNested("nested2");
          yield* writeTextFile(cwd, "other.txt", "leave me\n");
          const partialStatus = yield* driver.statusDetailsLocal(cwd);
          const partialContext = yield* driver.prepareCommitContext(
            cwd,
            ["nested2/"],
            ["nested2/"],
          );
          assert.isNotNull(partialContext);
          yield* driver.commit(cwd, "Add nested2", "", {
            stage: { filePaths: ["nested2/"] },
            expectedCommit: { parent: partialStatus.headCommit ?? null, ...partialContext },
          });
          assert.include(yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]), "nested2");
          assert.notInclude(yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]), "other.txt");
          assert.include(
            (yield* driver.statusDetailsLocal(cwd)).workingTree.files.map((file) => file.path),
            "other.txt",
          );

          // Selecting only a replacement folder must still refuse deleting the unchecked file.
          yield* writeTextFile(cwd, "victim", "tracked\n");
          yield* git(cwd, ["add", "victim"]);
          yield* git(cwd, ["commit", "-m", "add victim"]);
          yield* fs.remove(`${cwd}/victim`);
          yield* writeTextFile(cwd, "victim/child.txt", "new\n");
          const failure = yield* Effect.flip(
            driver.prepareCommitContext(cwd, ["victim/"], ["victim/"]),
          );
          assert.include(failure.message, "replace a file outside your selection");
        }),
    );

    it.effect(
      "commits staged deletions when untracked files are hidden and no tracked files remain in the index",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
          yield* writeTextFile(cwd, "untracked.txt", "stay out\n");
          yield* git(cwd, ["rm", "--cached", "README.md"]);

          const status = yield* driver.statusDetailsLocal(cwd);
          const reviewed = status.workingTree.files.map((file) => file.path);
          assert.deepEqual(reviewed, ["README.md"]);

          const context = yield* driver.prepareCommitContext(cwd, undefined, reviewed);
          assert.isNotNull(context);
          assert.equal(context.stagedSummary, "D\tREADME.md");
          yield* driver.commit(cwd, "Untrack README", "", {
            stage: {},
            expectedCommit: { parent: status.headCommit ?? null, ...context },
          });
          assert.equal(yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]), "");
          assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(`${cwd}/README.md`));
          assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(`${cwd}/untracked.txt`));
        }),
    );

    it.effect(
      "only counts a rename as a duplicate path when its old path is not a separate file",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          // Plain rename: two listed paths represent one renamed file.
          yield* writeTextFile(cwd, "old.txt", "line 1\nline 2\nline 3\n");
          yield* git(cwd, ["add", "old.txt"]);
          yield* git(cwd, ["commit", "-m", "add old"]);
          yield* git(cwd, ["mv", "old.txt", "new.txt"]);

          const plain = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.equal(plain.workingTree.files.length, 2);
          assert.equal(plain.workingTree.renames, 1);

          // Creating a new file at the old path makes both listed paths real files.
          yield* writeTextFile(cwd, "old.txt", "replacement\n");
          const replaced = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.equal(replaced.workingTree.files.length, 2);
          assert.isUndefined(replaced.workingTree.renames);
          assert.equal(replaced.branchChanges?.files, 2);

          // Swapping two tracked files also leaves both paths as real files.
          yield* git(cwd, ["reset", "--hard", "HEAD"]);
          yield* writeTextFile(cwd, "a.txt", "alpha 1\nalpha 2\nalpha 3\n");
          yield* writeTextFile(cwd, "b.txt", "beta 1\nbeta 2\nbeta 3\n");
          yield* git(cwd, ["add", "a.txt", "b.txt"]);
          yield* git(cwd, ["commit", "-m", "add a and b"]);
          yield* git(cwd, ["mv", "a.txt", "tmp.txt"]);
          yield* git(cwd, ["mv", "b.txt", "a.txt"]);
          yield* git(cwd, ["mv", "tmp.txt", "b.txt"]);

          const swapped = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.equal(swapped.workingTree.files.length, 2);
          assert.isUndefined(swapped.workingTree.renames);
        }),
    );
  });

  describe("remote selection and lookup", () => {
    it.effect("selects a primary remote in one Git call and reports an empty remote list", () =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let calls = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          calls += 1;
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const missing = yield* driver.resolvePrimaryRemoteName(cwd).pipe(Effect.flip);
        assert.include(missing.detail, "has no remote");
        assert.equal(calls, 1);

        yield* git(cwd, ["remote", "add", "backup", cwd]);
        assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), "backup");
        yield* git(cwd, ["remote", "add", "origin", cwd]);
        assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), "origin");
        assert.equal(calls, 3);
      }),
    );

    it.effect("explains a real fetch failure for a missing local remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const missingRemote = `${cwd}/private-missing-remote`;
        yield* git(cwd, ["remote", "add", "origin", missingRemote]);
        const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
        assert.include(error.detail, "could not access the remote repository");
        assert.equal(error.exitCode, 128);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, missingRemote);
        assert.notProperty(error, "stderr");
      }),
    );

    it.effect("finds the remote of a partial clone and one whose path has a space", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const source = `${parent}/my repo`;
        const cwd = `${parent}/clone`;
        yield* git(parent, ["init", "--bare", source]);
        yield* git(source, ["config", "uploadpack.allowFilter", "true"]);
        // Git adds the filter to the line: `origin<TAB>url (fetch) [blob:none]`.
        yield* git(parent, ["clone", "--filter=blob:none", `file://${source}`, cwd]);
        yield* git(cwd, ["remote", "set-url", "origin", source]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.equal(
          yield* driver.ensureRemote({ cwd, preferredName: "origin", url: source }),
          "origin",
        );
        assert.equal(yield* git(cwd, ["remote"]), "origin");
        const vcs = yield* GitVcsDriver.makeVcsDriver.pipe(Effect.provide(VcsProcess.layer));
        assert.deepEqual(
          (yield* vcs.listRemotes(cwd)).remotes.map(({ name, url }) => ({ name, url })),
          [{ name: "origin", url: source }],
        );
      }),
    );

    it.effect("ensureRemote reuses an existing remote across ssh/https transport variants", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, [
          "config",
          "url.https://mirror.example/repositories/.insteadOf",
          "https://github.com/pingdotgg/",
        ]);
        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);

        const reusedForMirror = yield* driver.ensureRemote({
          cwd,
          preferredName: "mirror",
          url: "https://mirror.example/repositories/t3code.git",
        });
        assert.equal(reusedForMirror, "origin");

        const reusedForSsh = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reusedForSsh, "origin");

        const reusedForSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForSshScheme, "origin");

        const reusedForBareSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForBareSshScheme, "origin");

        const reusedForSshPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code",
        });
        assert.equal(reusedForSshPort, "origin");

        const reusedForSshWithPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code.git",
        });
        assert.equal(reusedForSshWithPort, "origin");

        const addedForFork = yield* driver.ensureRemote({
          cwd,
          preferredName: "octocat",
          url: "git@github.com:octocat/t3code.git",
        });
        assert.equal(addedForFork, "octocat");
        assert.equal(yield* git(cwd, ["remote"]), "octocat\norigin");
      }),
    );
  });

  describe("commit context", () => {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps trailing spaces in the last filename of the commit draft",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "notes", "one\n");
          yield* writeTextFile(cwd, "notes ", "two\n");
          const context = yield* driver.prepareCommitContext(cwd);
          assert.equal(context?.stagedSummary, "A\tnotes\nA\tnotes ");
        }),
    );

    it.effect.each(["core.commentChar", "core.commentString"])(
      "keeps supplied commit message lines starting with %s",
      (setting) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["config", "commit.cleanup", "strip"]);
          yield* git(cwd, ["config", "core.commentChar", ":"]);
          if (setting === "core.commentString") yield* git(cwd, ["config", setting, "//"]);
          yield* writeTextFile(cwd, "summary.txt", "done\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.commit(cwd, ":bug: Restore labels", "Example\n// Keep this line", {
            stage: {},
          });
          assert.equal(
            yield* git(cwd, ["log", "-1", "--pretty=%B"]),
            ":bug: Restore labels\n\nExample\n// Keep this line",
          );
        }),
    );

    it.effect("keeps issue numbers in the subject and body with commit.cleanup=strip", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "commit.cleanup", "strip"]);
        yield* writeTextFile(cwd, "fix.txt", "done\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.commit(cwd, "#23 Restore the label", "See also\n#42", { stage: {} });
        assert.equal(
          yield* git(cwd, ["log", "-1", "--pretty=%B"]),
          "#23 Restore the label\n\nSee also\n#42",
        );
      }),
    );

    it.effect("prepares selected files without staging and commits only those files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "b.txt", "b\n");

        const context = yield* driver.prepareCommitContext(cwd, ["a.txt"]);
        assert.include(context?.stagedSummary ?? "", "a.txt");
        assert.notInclude(context?.stagedSummary ?? "", "b.txt");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");

        const commit = yield* driver.commit(cwd, "Add a", "", { stage: { filePaths: ["a.txt"] } });
        assert.match(commit.commitSha, /^[a-f0-9]{40}$/);
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Add a");

        const status = yield* git(cwd, ["status", "--porcelain"]);
        assert.include(status, "?? b.txt");
        assert.notInclude(status, "a.txt");
      }),
    );

    it.effect("committing a selection does not run clean filters on untouched files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        yield* writeTextFile(cwd, ".gitattributes", "*.asset filter=probe\n");
        yield* writeTextFile(cwd, "image.asset", "unchanged\n");
        yield* fs.utimes(`${cwd}/image.asset`, 1_000_000_000, 1_000_000_000);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Add asset"]);
        yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .git/filter-runs; cat"]);
        const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "chosen.txt", "ready\n");
        const stage = { filePaths: ["chosen.txt"] };
        const context = yield* driver.prepareCommitContext(cwd, stage.filePaths);
        assert.isNotNull(context);
        yield* writeTextFile(cwd, "README.md", "staged later\n");
        yield* git(cwd, ["add", "README.md"]);

        yield* driver.commit(cwd, "Selected", "", {
          stage,
          expectedCommit: { parent, ...context },
        });

        assert.equal(yield* git(cwd, ["rev-parse", "HEAD^{tree}"]), context.tree);
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "staged later");
        assert.isFalse(yield* fs.exists(`${cwd}/.git/filter-runs`));
      }),
    );

    it.effect("commits to a branch that shares its name with a tag", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["switch", "-c", "v1.0"]);
        yield* git(cwd, ["tag", "v1.0"]);
        yield* writeTextFile(cwd, "a.txt", "a\n");

        const { branch } = yield* driver.statusDetails(cwd);
        yield* driver.commit(cwd, "Add a", "", { expectedBranch: branch, stage: {} });
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s", "refs/heads/v1.0"]), "Add a");
      }),
    );

    it.effect("names a branch as it is called when a tag has the same name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* initBareRepo(remote);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["tag", "main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.deepInclude(status, { branch: "main", isDefaultBranch: true });
        const { refs } = yield* driver.listRefs({ cwd });
        assert.deepEqual(
          refs.filter((ref) => ref.current).map((ref) => ref.name),
          ["main"],
        );
        assert.equal((yield* driver.pullCurrentBranch(cwd)).refName, "main");
      }),
    );

    it.effect.each([false, true])(
      "keeps other staged versions when committing one file (hook refuses: %s)",
      (refuse) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "README.md", "staged only\n");
          yield* writeTextFile(cwd, "unselected.txt", "only in the index\n");
          yield* git(cwd, ["add", "-A"]);
          yield* writeTextFile(cwd, "README.md", "different on disk\n");
          yield* (yield* FileSystem.FileSystem).remove(`${cwd}/unselected.txt`);
          const before = yield* git(cwd, ["diff", "--cached"]);
          yield* writeTextFile(cwd, "chosen.txt", "chosen\n");
          if (refuse) {
            yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
            yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);
          }
          const attempt = driver.commit(cwd, "Chosen", "", {
            stage: { filePaths: ["chosen.txt"] },
          });
          if (refuse) {
            assert.include((yield* Effect.flip(attempt)).message, "pre-commit");
          } else {
            yield* attempt;
            assert.equal(yield* git(cwd, ["show", "--format=", "--name-only"]), "chosen.txt");
          }
          assert.equal(yield* git(cwd, ["diff", "--cached"]), before);
          assert.equal(yield* git(cwd, ["show", ":unselected.txt"]), "only in the index");
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "staged only");
        }),
    );

    it.effect.each([false, true])(
      "keeps Commit All separate from concurrent staging (hook refuses: %s)",
      (refuse) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "README.md", "staged only\n");
          yield* git(cwd, ["add", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "ready to commit\n");
          yield* writeTextFile(
            cwd,
            ".git/hooks/pre-commit",
            `#!/bin/sh\necho later > later.txt\n(unset GIT_INDEX_FILE; git add later.txt)\nexit ${refuse ? 1 : 0}\n`,
          );
          yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);
          const attempt = driver.commit(cwd, "Ready", "", { stage: {} });
          if (refuse) {
            assert.include((yield* Effect.flip(attempt)).message, "pre-commit");
            assert.equal(yield* git(cwd, ["show", ":README.md"]), "staged only");
          } else {
            yield* attempt;
            assert.equal(yield* git(cwd, ["show", "--format=", "--name-only"]), "README.md");
          }
          assert.equal(
            yield* git(cwd, ["status", "--porcelain", "--", "later.txt"]),
            "?? later.txt",
          );
        }),
    );

    it.effect("keeps a hook's edits to the selection and excludes another chat's staging", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "chosen.txt", "unformatted\n");
        yield* writeTextFile(cwd, "other.txt", "later\n");
        yield* writeTextFile(
          cwd,
          ".git/hooks/pre-commit",
          "#!/bin/sh\nif (unset GIT_INDEX_FILE; git add other.txt); then exit 1; fi\necho formatted >chosen.txt\ngit add chosen.txt\n",
        );
        yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);

        yield* driver.commit(cwd, "Chosen", "", { stage: { filePaths: ["chosen.txt"] } });
        assert.equal(yield* git(cwd, ["show", "HEAD:chosen.txt"]), "formatted");
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? other.txt");
      }),
    );

    it.effect("leaves no staged undo of files a hook changed outside the selection", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "obsolete.txt", "obsolete\n");
        yield* git(cwd, ["add", "obsolete.txt"]);
        yield* git(cwd, ["commit", "-m", "Obsolete"]);
        yield* writeTextFile(cwd, "README.md", "previously staged\n");
        yield* writeTextFile(cwd, "obsolete.txt", "also staged\n");
        yield* git(cwd, ["add", "-A"]);
        yield* writeTextFile(cwd, "chosen.txt", "chosen\n");
        yield* writeTextFile(
          cwd,
          ".git/hooks/pre-commit",
          `#!/bin/sh
set -e
echo generated >README.md
echo new >new.txt
git add README.md new.txt
git rm -f obsolete.txt
echo later >README.md
`,
        );
        yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);

        yield* driver.commit(cwd, "Chosen", "", { stage: { filePaths: ["chosen.txt"] } });
        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "generated");
        assert.equal(yield* git(cwd, ["show", "HEAD:new.txt"]), "new");
        assert.equal(yield* git(cwd, ["ls-tree", "HEAD", "obsolete.txt"]), "");
        assert.equal(yield* git(cwd, ["diff", "--cached"]), "");
        assert.equal(yield* git(cwd, ["diff", "--name-only"]), "README.md");
      }),
    );

    it.effect.each([false, true])(
      "refreshes status after our hook releases the index (hook refuses: %s)",
      (refuse) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "chosen.txt", "chosen\n");
          yield* writeTextFile(cwd, ".git/hooks/pre-commit", `#!/bin/sh\nexit ${refuse ? 1 : 0}\n`);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);
          const lock = (yield* Path.Path).join(cwd, ".git", "index.lock");
          const hooked = yield* Deferred.make<void>();
          const checked = yield* Deferred.make<void>();
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              exists: (file) =>
                fs
                  .exists(file)
                  .pipe(
                    Effect.tap((exists) =>
                      file === lock && exists ? Deferred.succeed(checked, undefined) : Effect.void,
                    ),
                  ),
            }),
            Effect.provide(layerServerConfig),
          );
          const before = yield* driver.statusDetailsLocal(cwd);
          assert.isTrue(before.hasWorkingTreeChanges);
          const committing = yield* driver
            .commit(cwd, "Chosen", "", {
              stage: { filePaths: ["chosen.txt"] },
              progress: {
                onHookFinished: () =>
                  Deferred.succeed(hooked, undefined).pipe(Effect.andThen(Deferred.await(checked))),
              },
            })
            .pipe(Effect.result, Effect.forkChild);

          yield* Deferred.await(hooked);
          const refreshed = yield* driver.statusDetailsLocal(cwd);
          assert.equal(Result.isFailure(yield* Fiber.join(committing)), refuse);
          assert.equal(refreshed.hasWorkingTreeChanges, refuse);
          assert.equal(refreshed.headCommit, yield* git(cwd, ["rev-parse", "HEAD"]));
          assert.isFalse(yield* fs.exists(lock));
        }),
    );

    it.effect("retries only the index rename when Windows briefly holds the old index open", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "chosen.txt", "chosen\n");
        const fs = yield* FileSystem.FileSystem;
        const lock = (yield* Path.Path).join(cwd, ".git", "index.lock");
        const failures = ["EPERM", "EACCES"];
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              Effect.suspend(() => {
                const code = from === lock ? failures.shift() : undefined;
                if (!code) return fs.rename(from, to);
                assert.isTrue(NodeFS.existsSync(lock));
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: code === "EACCES" ? "PermissionDenied" : "Unknown",
                    module: "FileSystem",
                    method: "rename",
                    cause: Object.assign(new Error(code), { code }),
                  }),
                );
              }),
          }),
          Effect.provide(layerServerConfig),
        );

        yield* driver.commit(cwd, "Chosen", "", { stage: {} }).pipe(TestClock.withLive);
        assert.isEmpty(failures);
        assert.equal(yield* git(cwd, ["rev-list", "--count", "HEAD"]), "2");
        assert.equal(yield* git(cwd, ["show", ":chosen.txt"]), "chosen");
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
        assert.isFalse(yield* fs.exists(lock));
      }),
    );

    it.effect("commits nothing when files staged earlier cannot be left out", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "chosen.txt", "chosen\n");
        yield* writeTextFile(cwd, "staged-by-agent.txt", "secret\n");
        yield* git(cwd, ["add", "staged-by-agent.txt"]);
        // Another Git command holds the lock just as we try to take it.
        const fs = yield* FileSystem.FileSystem;
        const lock = (yield* Path.Path).join(cwd, ".git", "index.lock");
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            open: (file, options) =>
              file !== lock
                ? fs.open(file, options)
                : Effect.acquireUseRelease(
                    Effect.sync(() => NodeFS.writeFileSync(lock, "held")),
                    () => fs.open(file, options),
                    () =>
                      Effect.sync(() => {
                        assert.equal(NodeFS.readFileSync(lock, "utf8"), "held");
                        NodeFS.rmSync(lock);
                      }),
                  ),
          }),
          Effect.provide(layerServerConfig),
        );
        const refused = yield* driver
          .commit(cwd, "Chosen", "", { stage: { filePaths: ["chosen.txt"] } })
          .pipe(Effect.flip);
        assert.include(refused.message, "Another Git command is still running");
        assert.equal(yield* git(cwd, ["show", ":staged-by-agent.txt"]), "secret");
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "initial commit");
      }),
    );

    it.effect("checks ignore rules for a large selection without timing out", () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const blob = yield* git(cwd, ["rev-parse", "HEAD:README.md"]);
          // Make the index large without writing that many files to disk.
          const files = Array.from({ length: 80_000 }, (_, i) => `folder/file-${i}.txt`);
          yield* driver.execute({
            operation: "test.largeSelection",
            cwd,
            args: ["update-index", "--index-info"],
            stdin: files.map((file) => `100644 ${blob} 0\t${file}\n`).join(""),
          });
          yield* git(cwd, ["commit", "-qm", "Tracked files"]);
          yield* writeTextFile(cwd, ".git/info/exclude", "README.md\n");
          yield* git(cwd, ["rm", "--cached", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "private\n");
          const context = yield* driver.prepareCommitContext(cwd, ["README.md", ...files.slice(1)]);
          assert.include(context?.stagedSummary, "D\tREADME.md");
          assert.include(context?.stagedSummary, "D\tfolder/file-1.txt");
          assert.notInclude(context?.stagedSummary, "D\tfolder/file-0.txt");
        }),
      ),
    );

    it.effect("shows and commits thousands of changed files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const blob = yield* git(cwd, ["rev-parse", "HEAD:README.md"]);
        const folder = "a-folder-with-a-long-name/".repeat(8);
        const count = 10_000;
        yield* driver.execute({
          operation: "GitVcsDriver.test.manyFiles",
          cwd,
          args: ["update-index", "--index-info"],
          stdin: Array.from(
            { length: count },
            (_, index) => `100644 ${blob} 0\t${folder}${index}\n`,
          ).join(""),
        });
        // Every file is staged and gone from the folder, which Git reports as one long list.
        assert.equal((yield* driver.statusDetailsLocal(cwd)).workingTree.files.length, count);
        const { commitSha } = yield* driver.commit(cwd, "Many", "");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), commitSha);
        // All but one are chosen, more than fits in the arguments of a command.
        const gone = (yield* driver.statusDetailsLocal(cwd)).workingTree.files.map(
          (file) => file.path,
        );
        yield* driver.commit(cwd, "Gone", "", { stage: { filePaths: gone.slice(1) } });
        assert.equal((yield* driver.statusDetailsLocal(cwd)).workingTree.files.length, 1);
      }),
    );

    it.effect.each(["normal", "all", "no"])(
      "lists a folder replacing a tracked file with untracked paths set to %s",
      (mode) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
          yield* (yield* FileSystem.FileSystem).remove(`${cwd}/README.md`);
          yield* writeTextFile(cwd, "README.md/child", "replacement\n");
          yield* writeTextFile(cwd, "other", "unrelated\n");
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          const files = status.workingTree.files.map(({ path }) => path);
          assert.sameMembers(
            files,
            mode === "no"
              ? ["README.md"]
              : ["README.md", mode === "all" ? "README.md/child" : "README.md/", "other"],
          );
          if (mode !== "no") {
            assert.equal(status.branchChanges?.files, 3);
            const context = yield* driver.prepareCommitContext(cwd, undefined, files);
            assert.include(context?.stagedSummary, "A\tREADME.md/child");
          }
        }),
    );

    it.effect.each([false, true])(
      "a deleted file and the folder that replaced it are separate choices (folder chosen: %s)",
      (withFolder) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove(`${cwd}/README.md`);
          yield* writeTextFile(cwd, ".git/info/exclude", "*.log\n");
          yield* writeTextFile(cwd, "README.md/unselected.txt", "new\n");
          yield* writeTextFile(cwd, "README.md/private.log", "ignored\n");
          const filePaths = withFolder ? ["README.md/", "README.md"] : ["README.md"];
          const listed = (yield* driver.statusDetailsLocal(cwd)).workingTree.files;
          assert.include(
            listed.map((file) => file.path),
            "README.md",
          );

          const context = yield* driver.prepareCommitContext(cwd, filePaths);
          yield* driver.commit(cwd, "Remove readme", "", { stage: { filePaths } });
          const expected = withFolder
            ? "D\tREADME.md\nA\tREADME.md/unselected.txt"
            : "D\tREADME.md";
          assert.equal(yield* git(cwd, ["show", "--format=", "--name-status"]), expected);
          assert.equal(context?.stagedSummary, expected);
          assert.equal(
            yield* git(cwd, ["status", "--porcelain"]),
            withFolder ? "" : "?? README.md/",
          );
        }),
    );

    it.effect.each(["folder", "file", "staged file"] as const)(
      "refuses to delete an unchecked %s to make room for a selection",
      (replacement) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const old = replacement === "folder" ? "item" : "item/kept";
          const next = replacement === "folder" ? "item/new" : "item";
          yield* writeTextFile(cwd, old, "only staged\n");
          yield* git(cwd, ["add", old]);
          if (replacement !== "staged file") yield* git(cwd, ["commit", "-m", "Old"]);
          yield* fs.remove(`${cwd}/item`, { recursive: true });
          yield* writeTextFile(cwd, next, "new\n");
          const tip = yield* git(cwd, ["rev-parse", "HEAD"]);
          const filePaths = [next];
          const attempt = yield* driver
            .commit(cwd, "Replace", "", { stage: { filePaths } })
            .pipe(Effect.result);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), tip);
          assert.equal(yield* git(cwd, ["show", `:${old}`]), "only staged");
          assert.isTrue(Result.isFailure(attempt));
          const error = yield* driver.prepareCommitContext(cwd, filePaths).pipe(Effect.flip);
          assert.include(error.message, "outside your selection");

          const both = [old, next];
          const context = yield* driver.prepareCommitContext(cwd, both);
          assert.isNotNull(context);
          yield* driver.commit(cwd, "Replace both", "", {
            stage: { filePaths: both },
            expectedCommit: { parent: tip, ...context },
          });
          assert.equal(yield* git(cwd, ["show", `HEAD:${next}`]), "new");
          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
        }),
    );

    it.effect("keeps a staged child when selecting its old parent that matches HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(`${cwd}/README.md`);
        yield* writeTextFile(cwd, "README.md/kept", "staged\n");
        yield* git(cwd, ["add", "-A"]);
        yield* fs.remove(`${cwd}/README.md`, { recursive: true });
        yield* writeTextFile(cwd, "README.md", "# test\n");
        yield* writeTextFile(cwd, "other", "another change\n");
        const filePaths = ["README.md", "other"];
        const tip = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* driver.commit(cwd, "Other", "", { stage: { filePaths } }).pipe(Effect.result);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), tip);
        assert.equal(yield* git(cwd, ["show", ":README.md/kept"]), "staged");
      }),
    );

    it.effect("commits a chosen file that is ignored but was added on purpose", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, ".gitignore", "*.log\n");
        yield* writeTextFile(cwd, "keep.log", "kept\n");
        yield* writeTextFile(cwd, "new folder/a.txt", "a\n");
        yield* writeTextFile(cwd, "new folder/noise.log", "noise\n");
        yield* git(cwd, ["add", "--force", "keep.log"]);
        const listed = (yield* driver.statusDetailsLocal(cwd)).workingTree.files.map(
          (file) => file.path,
        );
        assert.sameMembers(listed, [".gitignore", "keep.log", "new folder/"]);
        const filePaths = ["keep.log", "new folder/"];
        const context = yield* driver.prepareCommitContext(cwd, filePaths);
        assert.include(context?.stagedSummary ?? "", "keep.log");
        yield* driver.commit(cwd, "Chosen", "", { stage: { filePaths } });
        assert.equal(
          yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
          "keep.log\nnew folder/a.txt",
        );
      }),
    );

    it.effect.each(["no", ""])("leaves out untracked files that Git is told to hide (%s)", (mode) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        yield* writeTextFile(cwd, "nested/secret.txt", "secret\n");
        const listed = (yield* driver.statusDetailsLocal(cwd)).workingTree.files;
        assert.deepEqual(
          listed.map((file) => file.path),
          ["README.md"],
        );
        const context = yield* driver.prepareCommitContext(`${cwd}/nested`);
        assert.equal(context?.stagedSummary, "M\tREADME.md");
        yield* driver.commit(`${cwd}/nested`, "Seen", "", { stage: {} });
        assert.equal(yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]), "README.md");
      }),
    );

    it.effect("describes edits outside a project in a subfolder with diff.relative on", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "app/page.ts", "page\n");
        yield* git(cwd, ["add", "-A"]);
        yield* git(cwd, ["commit", "-m", "app"]);
        yield* git(cwd, ["config", "diff.relative", "true"]);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const context = yield* driver.prepareCommitContext(`${cwd}/app`);
        assert.equal(context?.stagedSummary, "M\tREADME.md");
        assert.include(context?.stagedPatch, "+changed");
        yield* driver.commit(`${cwd}/app`, "Outside", "", { stage: {} });
        const range = yield* driver.readRangeContext(`${cwd}/app`, "HEAD~1");
        assert.include(range.diffSummary, "README.md");
        assert.include(range.diffPatch, "+changed");
      }),
    );

    it.effect("stops tracking a chosen file that is ignored now", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const name of [":(top)secret.env", "kept.env"]) {
          yield* writeTextFile(cwd, name, "KEY=1\n");
        }
        yield* driver.commit(cwd, "Secret", "", { stage: {} });
        yield* writeTextFile(cwd, ".gitignore", "*.env\n");
        yield* writeTextFile(cwd, "nested/other.txt", "not chosen\n");
        yield* git(cwd, ["rm", "--cached", ":(literal):(top)secret.env"]);
        yield* writeTextFile(cwd, "kept.env", "KEY=2\n");

        const listed = (yield* driver.statusDetails(cwd)).workingTree.files.map(({ path }) => path);
        const chosen = listed.filter((file) => file !== "nested/");
        assert.sameMembers(chosen, [":(top)secret.env", ".gitignore", "kept.env"]);
        const context = yield* driver.prepareCommitContext(`${cwd}/nested`, chosen);
        assert.include(context?.stagedSummary, "D\t:(top)secret.env");
        yield* driver.commit(`${cwd}/nested`, "Untrack", "", { stage: { filePaths: chosen } });
        assert.equal(
          yield* git(cwd, ["show", "--format=", "--name-status"]),
          "A\t.gitignore\nD\t:(top)secret.env\nM\tkept.env",
        );
        const fileSystem = yield* FileSystem.FileSystem;
        assert.isTrue(yield* fileSystem.exists(`${cwd}/:(top)secret.env`));
      }),
    );

    it.effect.each([false, true])(
      "does not put local edits to a staged deletion in a commit (selection: %s)",
      (selected) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["rm", "--cached", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "local notes\n");
          yield* writeTextFile(cwd, "other.txt", "reviewed\n");
          const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";
          assert.include(diff, "deleted file mode");
          assert.notInclude(diff, "local notes");

          const files = ["README.md", "other.txt"];
          const context = yield* driver.prepareCommitContext(
            cwd,
            selected ? files : undefined,
            files,
          );
          assert.isNotNull(context);
          assert.notInclude(context.stagedPatch, "local notes");
          assert.include(context.stagedSummary, "D\tREADME.md");
          yield* driver.commit(cwd, "Remove readme", "", {
            stage: selected ? { filePaths: files } : {},
            expectedCommit: { parent: yield* git(cwd, ["rev-parse", "HEAD"]), ...context },
          });
          assert.equal(yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]), "other.txt");
          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? README.md");
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(`${cwd}/README.md`),
            "local notes\n",
          );
        }),
    );

    it.effect("a move can leave a reviewed replacement at the old path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["mv", "README.md", "moved.md"]);
        yield* writeTextFile(cwd, "README.md", "replacement\n");
        const files = ["README.md", "moved.md"];
        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        assert.include(
          preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "",
          "+replacement",
        );
        const context = yield* driver.prepareCommitContext(cwd, undefined, files);
        assert.include(context?.stagedPatch ?? "", "+replacement");
      }),
    );

    it.effect("preserves unselected staged removals whether the files are ignored or visible", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const name of ["naïve secret.env", "chosen.txt", "staged.txt"]) {
          yield* writeTextFile(cwd, name, "one\n");
        }
        yield* driver.commit(cwd, "Files", "", { stage: {} });
        yield* writeTextFile(cwd, ".gitignore", "*.env\n");
        yield* writeTextFile(cwd, "nested/other.txt", "not chosen\n");
        yield* writeTextFile(cwd, "chosen.txt", "two\n");
        yield* git(cwd, ["rm", "--cached", "naïve secret.env", "staged.txt"]);
        const staged = yield* git(cwd, ["diff", "--cached"]);

        // Also when the commit is refused, as by a hook.
        yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
        yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);
        const stage = { filePaths: ["chosen.txt"] };
        yield* driver.commit(`${cwd}/nested`, "Refused", "", { stage }).pipe(Effect.flip);
        assert.equal(yield* git(cwd, ["ls-files", "*.env", "staged.txt"]), "");
        assert.equal(yield* git(cwd, ["diff", "--cached"]), staged);
        yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\n");
        yield* driver.commit(`${cwd}/nested`, "Chosen", "", { stage });

        assert.equal(yield* git(cwd, ["show", "--format=", "--name-status"]), "M\tchosen.txt");
        assert.equal(yield* git(cwd, ["ls-files", "*.env", "staged.txt"]), "");
        assert.equal(yield* git(cwd, ["diff", "--cached"]), staged);
        const listed = (yield* driver.statusDetails(cwd)).workingTree.files.map(({ path }) => path);
        assert.include(listed, "naïve secret.env");
      }),
    );

    it.effect.each([false, true])(
      "commits a prepared empty file marked intent-to-add (selected: %s)",
      (selected) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "empty", "");
          yield* git(cwd, ["add", "-N", "empty"]);
          const stage = selected ? { filePaths: ["empty"] } : {};
          const context = yield* driver.prepareCommitContext(cwd, stage.filePaths);
          assert.isNotNull(context);
          yield* writeTextFile(cwd, "empty", "later edit\n");

          yield* driver.commit(cwd, "Add empty", "", {
            stage,
            expectedCommit: { parent, ...context },
          });
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD^{tree}"]), context.tree);
          assert.equal(yield* git(cwd, ["show", ":empty"]), "");
          assert.equal(yield* git(cwd, ["diff", "--name-only"]), "empty");
        }),
    );

    it.effect("distinguishes deleted and empty selected files marked intent-to-add", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        yield* writeTextFile(cwd, "restored", "");
        yield* git(cwd, ["add", "restored"]);
        yield* git(cwd, ["commit", "-m", "Tracked empty file"]);
        yield* git(cwd, ["rm", "--cached", "restored"]);
        for (const file of ["gone", "empty", "other"]) yield* writeTextFile(cwd, file, "");
        yield* git(cwd, ["add", "-N", "gone", "empty", "other", "restored"]);
        yield* fs.remove(`${cwd}/gone`);
        yield* fs.remove(`${cwd}/other`);
        yield* driver.commit(cwd, "Keep empty", "", {
          stage: { filePaths: ["gone", "empty", "restored"] },
        });
        assert.equal(
          yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]),
          "README.md\nempty\nrestored",
        );
        assert.equal(yield* git(cwd, ["ls-files"]), "README.md\nempty\nother\nrestored");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "D other");
      }),
    );

    it.effect("commits the chosen files that are left when some are gone meanwhile", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "naïve old.txt", "old\n");
        yield* git(cwd, ["add", "-A"]);
        yield* git(cwd, ["commit", "-m", "Old"]);
        // An agent added a file and deleted it again, which status still lists.
        yield* writeTextFile(cwd, "nested/scratch.txt", "scratch\n");
        yield* git(cwd, ["add", "-A"]);
        yield* fileSystem.remove(pathService.join(cwd, "nested/scratch.txt"));
        yield* fileSystem.remove(pathService.join(cwd, "naïve old.txt"));
        yield* writeTextFile(cwd, "README.md", "changed\n");
        yield* writeTextFile(cwd, "other.txt", "not chosen\n");

        const listed = (yield* driver.statusDetails(cwd)).workingTree.files.map(({ path }) => path);
        const chosen = [...listed.filter((file) => file !== "other.txt"), "new folder/"];
        assert.includeMembers(chosen, ["nested/scratch.txt", "naïve old.txt", "README.md"]);

        const nested = pathService.join(cwd, "nested");
        const context = yield* driver.prepareCommitContext(nested, chosen);
        assert.deepEqual(context?.stagedSummary.split("\n").length, 2);
        yield* driver.commit(nested, "Chosen", "", { stage: { filePaths: chosen } });
        assert.equal(
          yield* git(cwd, ["-c", "core.quotePath=false", "show", "--format=", "--name-status"]),
          "M\tREADME.md\nD\tnaïve old.txt",
        );
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? other.txt");
      }),
    );

    it.effect("treats selected file paths literally", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "selected[1].txt", "literal\n");
        yield* writeTextFile(cwd, "selected1.txt", "pattern match\n");

        const context = yield* driver.prepareCommitContext(cwd, ["selected[1].txt"]);

        assert.include(context?.stagedSummary ?? "", "selected[1].txt");
        assert.notInclude(context?.stagedSummary ?? "", "selected1.txt");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
        yield* driver.commit(cwd, "Add literal path", "", {
          stage: { filePaths: ["selected[1].txt"] },
        });
        assert.equal(
          yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
          "selected[1].txt",
        );

        const status = yield* git(cwd, ["status", "--porcelain"]);
        assert.include(status, "?? selected1.txt");
      }),
    );

    it.effect.each([false, true])(
      "preserves partial staging and split-index files (split: %s)",
      (split) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          if (split) yield* git(cwd, ["config", "core.splitIndex", "true"]);
          yield* writeTextFile(cwd, "README.md", "# test\nstaged\n");
          yield* git(cwd, ["add", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "# test\nstaged\nunstaged\n");
          yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
          yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
          yield* writeTextFile(cwd, "ignored.txt", "ignored\n");
          const before = NodeFS.readFileSync(`${cwd}/.git/index`);
          const shared = NodeFS.readdirSync(`${cwd}/.git`).filter((name) =>
            name.startsWith("sharedindex."),
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;
          for (const paths of [undefined, ["README.md"]]) {
            const context = yield* driver.prepareCommitContext(cwd, paths);
            assert.include(context?.stagedPatch ?? "", "unstaged");
            assert.notInclude(context?.stagedSummary ?? "", "ignored.txt");
            assert.deepEqual(NodeFS.readFileSync(`${cwd}/.git/index`), before);
            assert.deepEqual(
              NodeFS.readdirSync(`${cwd}/.git`).filter((name) => name.startsWith("sharedindex.")),
              shared,
            );
          }
        }),
    );

    it.effect.each([false, true])(
      "commits the prepared files when a new empty repository appears meanwhile (selected: %s)",
      (selected) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
          const stage = selected ? { filePaths: ["src/"] } : {};
          yield* writeTextFile(cwd, "src/change.txt", "reviewed\n");
          const context = yield* driver.prepareCommitContext(cwd, stage.filePaths);
          assert.isNotNull(context);

          // git add refuses a nested repository with no commits. Nothing that
          // appeared after the preview belongs in this commit in the first place.
          yield* git(cwd, ["init", "src/scratch"]);
          yield* writeTextFile(cwd, "src/change.txt", "next edit\n");
          yield* driver.commit(cwd, "Prepared", "", {
            stage,
            expectedCommit: { parent, ...context },
          });
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD^{tree}"]), context.tree);
          assert.equal(yield* git(cwd, ["show", ":src/change.txt"]), "reviewed");
          assert.equal(yield* git(cwd, ["diff", "--name-only"]), "src/change.txt");
        }),
    );

    it.effect.each(["refused all", "refused snapshot", "chosen snapshot", "chosen hook"])(
      "keeps the real split index readable through a commit (%s)",
      (scenario) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["config", "core.splitIndex", "true"]);
          yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
          yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
          yield* writeTextFile(cwd, "README.md", "staged\n");
          yield* git(cwd, ["add", "README.md"]);
          assert.isNotEmpty(yield* git(cwd, ["rev-parse", "--shared-index-path"]));
          const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "chosen.txt", "ready\n");
          const refused = scenario.startsWith("refused");
          const stage = refused ? {} : { filePaths: ["chosen.txt"] };
          const context = yield* driver.prepareCommitContext(cwd, stage.filePaths);
          assert.isNotNull(context);
          if (scenario.endsWith("snapshot")) yield* writeTextFile(cwd, "chosen.txt", "later\n");
          if (refused || scenario === "chosen hook") {
            yield* writeTextFile(
              cwd,
              ".git/hooks/pre-commit",
              scenario === "refused all"
                ? "#!/bin/sh\nexit 1\n"
                : `#!/bin/sh\necho formatted >chosen.txt\ngit add chosen.txt || exit 2\nexit ${refused ? 1 : 0}\n`,
            );
            yield* (yield* FileSystem.FileSystem).chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);
          }
          const attempt = driver.commit(cwd, "Chosen", "", {
            stage,
            expectedCommit: { parent, ...context },
          });
          if (refused) {
            assert.include((yield* Effect.flip(attempt)).message, "pre-commit");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), parent);
          } else {
            yield* attempt;
            assert.equal(
              yield* git(cwd, ["show", "HEAD:chosen.txt"]),
              scenario === "chosen hook" ? "formatted" : "ready",
            );
          }
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "staged");
          yield* git(cwd, ["status", "--porcelain"]);
          yield* git(cwd, ["fsck"]);
          assert.isFalse(NodeFS.existsSync(`${cwd}/.git/index.lock`));
        }),
    );

    it.effect.each(["begun", "aborted"] as const)(
      "commits nothing when a merge was %s while the message was written",
      (change) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const main = yield* git(cwd, ["branch", "--show-current"]);
          yield* git(cwd, ["switch", "-c", "feature"]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Feature"]);
          yield* git(cwd, ["switch", main]);
          const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
          const merge = git(cwd, ["merge", "--no-commit", "--no-ff", "feature"]);
          if (change === "aborted") yield* merge;
          else yield* writeTextFile(cwd, "own.txt", "own\n");
          const context = yield* driver.prepareCommitContext(cwd);
          assert.isNotNull(context);
          yield* change === "aborted" ? git(cwd, ["merge", "--abort"]) : merge;
          const refused = yield* Effect.flip(
            driver.commit(cwd, "Own work", "", {
              stage: {},
              expectedCommit: { parent, ...context },
            }),
          );
          assert.include(refused.message, "Nothing was committed");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), parent);
        }),
    );

    it.effect(
      "commits the prepared files and preserves unrelated staging in seeded repositories",
      () =>
        Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          // Each file's contents in HEAD, the index and the working tree. Null means absent.
          const files = [
            ["staged.txt", "old", "staged", "staged"],
            ["partial.txt", "first", "second", "third"],
            ["gone.txt", "removed", null, null],
            ["old.txt", "renamed", null, null],
            ["new.txt", null, "renamed", "renamed"],
            ["cached.txt", "kept", null, "kept"],
            ["restored.txt", "original", "intermediate", "original"],
            ["untracked.txt", null, null, "new"],
          ] as const;
          for (let round = 0; round < 8; round++) {
            const split = (round & 1) !== 0;
            const all = (round & 2) !== 0;
            const hook = (round & 4) !== 0;
            const cwd = yield* makeTmpDir();
            yield* initRepoWithCommit(cwd);
            yield* git(cwd, ["config", "core.splitIndex", String(split)]);
            yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
            for (const version of [1, 2, 3] as const) {
              for (const file of files) {
                const content = file[version];
                if (content === null) yield* fs.remove(`${cwd}/${file[0]}`, { force: true });
                else yield* writeTextFile(cwd, file[0], `${content}\n`);
              }
              if (version !== 3) yield* git(cwd, ["add", "-A"]);
              if (version === 1) yield* git(cwd, ["commit", "-m", "Base"]);
            }

            const selected = new Set<string>(["untracked.txt"]);
            for (const [file] of files) {
              if (all || (yield* Random.nextBoolean)) selected.add(file);
            }
            const stage = all ? {} : { filePaths: [...selected] };
            const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
            const context = yield* driver.prepareCommitContext(cwd, stage.filePaths);
            assert.isNotNull(context);
            const head = new Map([["README.md", "# test"]]);
            const index = new Map(head);
            for (const [file, base, staged, disk] of files) {
              const committed = selected.has(file) ? disk : base;
              const after = selected.has(file) ? disk : staged;
              if (committed !== null) head.set(file, committed);
              if (after !== null) index.set(file, after);
            }
            if (hook) {
              const target = yield* Random.choice([
                "README.md",
                "partial.txt",
                "cached.txt",
              ] as const);
              yield* writeTextFile(
                cwd,
                ".git/hooks/pre-commit",
                `#!/bin/sh\necho formatted >${target}\necho created >generated.txt\ngit add ${target} generated.txt\n`,
              );
              yield* fs.chmod(`${cwd}/.git/hooks/pre-commit`, 0o755);
              for (const expected of [head, index]) {
                expected.set(target, "formatted");
                expected.set("generated.txt", "created");
              }
            }
            const edited = yield* Random.nextBoolean;
            if (edited) yield* writeTextFile(cwd, "untracked.txt", "later\n");
            yield* driver.commit(cwd, "Prepared", "", {
              stage,
              expectedCommit: { parent, ...context },
            });

            for (const [ref, expected] of [
              ["HEAD", head],
              ["", index],
            ] as const) {
              const paths = yield* git(
                cwd,
                ref ? ["ls-tree", "-r", "--name-only", ref] : ["ls-files"],
              );
              const label = `round ${round}, ${ref || "index"}`;
              assert.sameMembers(paths.split("\n"), [...expected.keys()], label);
              const contents = yield* driver.execute({
                operation: "GitVcsDriver.test.readBlobs",
                cwd,
                args: ["cat-file", "--batch=%(objecttype)"],
                stdin: [...expected.keys()].map((file) => `${ref}:${file}\n`).join(""),
              });
              assert.equal(
                contents.stdout,
                [...expected.values()].map((value) => `blob\n${value}\n\n`).join(""),
                label,
              );
            }
            if (edited) assert.equal(yield* fs.readFileString(`${cwd}/untracked.txt`), "later\n");
            yield* git(cwd, ["fsck", "--no-dangling"]);
            yield* git(cwd, ["status", "--porcelain"]);
            assert.isEmpty(
              (yield* fs.readDirectory(`${cwd}/.git`)).filter((file) => file.endsWith(".lock")),
            );
          }
        }).pipe(Random.withSeed("commit-index")),
    );

    it.effect("prepares an unborn repository without creating a real index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* writeTextFile(cwd, "initial.txt", "initial\n");
        for (const paths of [undefined, ["initial.txt"]]) {
          const context = yield* driver.prepareCommitContext(cwd, paths);
          assert.include(context?.stagedSummary ?? "", "initial.txt");
          assert.isFalse(NodeFS.existsSync(`${cwd}/.git/index`));
        }
        yield* driver.commit(cwd, "Initial", "", { stage: { filePaths: ["initial.txt"] } });
        assert.equal(yield* git(cwd, ["show", "HEAD:initial.txt"]), "initial");
      }),
    );

    it.effect.each(["rebase", "revert"])(
      "refuses to commit other files during a %s conflict",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          for (const change of ["first", "second"]) {
            yield* writeTextFile(cwd, "README.md", `${change}\n`);
            yield* git(cwd, ["commit", "-am", change]);
          }
          yield* git(
            cwd,
            operation === "rebase"
              ? ["rebase", "--onto", "HEAD~2", "HEAD~1"]
              : ["revert", "--no-edit", "HEAD~1"],
          ).pipe(Effect.flip);
          const mark = operation === "rebase" ? "REBASE_HEAD" : "REVERT_HEAD";
          const before = yield* git(cwd, ["rev-parse", "HEAD", mark]);
          const conflicts = yield* git(cwd, ["ls-files", "--unmerged"]);
          assert.include(conflicts, "README.md");
          yield* writeTextFile(cwd, "other.txt", "another edit\n");
          const stage = { filePaths: ["other.txt"] };
          for (const attempt of [
            Effect.asVoid(driver.commit(cwd, "Other", "", { stage })),
            Effect.asVoid(driver.prepareCommitContext(cwd, stage.filePaths)),
          ]) {
            const result = yield* Effect.result(attempt);
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD", mark]), before);
            assert.isTrue(Result.isFailure(result));
            if (Result.isFailure(result)) assert.include(result.failure.message, "merge conflicts");
            assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), conflicts);
            assert.isFalse(NodeFS.existsSync(`${cwd}/.git/index.lock`));
          }
        }),
    );

    it.effect("can commit selected files at a clean interactive rebase edit stop", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Edit here"]);
        const tip = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["rebase", "-i", "HEAD~1"], { GIT_SEQUENCE_EDITOR: `echo edit ${tip} >` });
        assert.equal(yield* git(cwd, ["rev-parse", "--verify", "REBASE_HEAD"]), tip);
        yield* writeTextFile(cwd, "other.txt", "another edit\n");
        const stage = { filePaths: ["other.txt"] };
        const context = yield* driver.prepareCommitContext(cwd, stage.filePaths);
        assert.isNotNull(context);
        yield* driver.commit(cwd, "Other", "", { stage });
        yield* git(cwd, ["rebase", "--continue"]);
        assert.equal(yield* git(cwd, ["show", "HEAD:other.txt"]), "another edit");
      }),
    );

    it.effect("preserves merge metadata while preparing selected and all files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Feature"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* git(cwd, ["merge", "--no-commit", "--no-ff", "feature"]);
        yield* writeTextFile(cwd, "README.md", "# test\nmerge edit\n");
        const names = ["index", "MERGE_HEAD", "MERGE_MSG", "ORIG_HEAD"];
        const before = names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`));
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const paths of [undefined, ["README.md"]]) {
          yield* driver.prepareCommitContext(cwd, paths).pipe(Effect.exit);
          assert.deepEqual(
            names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`)),
            before,
          );
        }
        // Git cannot commit half a merge; trying used to drop the merge and keep its files.
        const stage = { filePaths: ["README.md"] };
        const refused = yield* driver.commit(cwd, "Half", "", { stage }).pipe(Effect.flip);
        assert.include(refused.message, "Git can only commit it whole");
        assert.deepEqual(
          names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`)),
          before,
        );
        yield* driver.commit(cwd, "Whole", "", { stage: {} });
        assert.equal((yield* git(cwd, ["log", "-1", "--pretty=%p"])).split(" ").length, 2);
      }),
    );

    it.effect.each([3, 12])(
      "recognizes %i-character conflict markers before staging a merge",
      (size) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, ".git/info/attributes", `*.md conflict-marker-size=${size}\n`);
          yield* git(cwd, ["switch", "-c", "other"]);
          yield* writeTextFile(cwd, "README.md", "theirs\n");
          yield* git(cwd, ["commit", "-am", "Theirs"]);
          yield* git(cwd, ["switch", initialBranch]);
          yield* writeTextFile(cwd, "README.md", "ours\n");
          yield* git(cwd, ["commit", "-am", "Ours"]);
          yield* git(cwd, ["merge", "other"]).pipe(Effect.flip);
          assert.include(
            NodeFS.readFileSync(`${cwd}/README.md`, "utf8"),
            `${"<".repeat(size)} HEAD`,
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const refusal = yield* driver.commit(cwd, "Merge", "", { stage: {} }).pipe(Effect.flip);
          assert.include(refusal.message, "merge conflicts");
          assert.isNotEmpty(yield* git(cwd, ["ls-files", "--unmerged"]));
          yield* writeTextFile(cwd, "README.md", "resolved\n");
          yield* driver.commit(cwd, "Resolved", "", { stage: {} });
          assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "resolved");
        }),
    );

    it.effect.each(["other side", "base", "merge driver"] as const)(
      "leaves a conflict open when only the %s makes it binary",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          if (kind === "merge driver") {
            yield* writeTextFile(cwd, ".git/info/attributes", "README.md merge=binary\n");
          }
          if (kind === "base") {
            yield* writeTextFile(cwd, "README.md", "base\0\n");
            yield* git(cwd, ["commit", "-am", "Base"]);
          }
          yield* git(cwd, ["checkout", "-b", "other"]);
          yield* writeTextFile(cwd, "README.md", kind === "other side" ? "theirs\0\n" : "theirs\n");
          yield* git(cwd, ["commit", "-am", "Theirs"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* writeTextFile(cwd, "README.md", "ours\n");
          yield* git(cwd, ["commit", "-am", "Ours"]);
          yield* Effect.flip(git(cwd, ["merge", "other"]));
          assert.equal(NodeFS.readFileSync(`${cwd}/README.md`, "utf8"), "ours\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const status = yield* driver.statusDetailsLocal(cwd);
          const attempted = yield* Effect.exit(driver.commit(cwd, "Join", "", { stage: {} }));
          assert.isNotEmpty(yield* git(cwd, ["ls-files", "--unmerged"]));
          assert.equal(attempted._tag, "Failure");
          assert.isTrue(status.workingTree.files.find((f) => f.path === "README.md")?.conflicted);
          yield* git(cwd, ["add", "README.md"]);
          yield* driver.commit(cwd, "Keep ours", "", { stage: {} });
          assert.equal((yield* git(cwd, ["log", "-1", "--format=%p"])).split(" ").length, 2);
        }),
    );

    it.effect("asks for a decision where Git left only one version of a file in the folder", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const files = yield* FileSystem.FileSystem;
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const picture = (version: number) =>
          files.writeFile(`${cwd}/logo.png`, Uint8Array.from([137, 80, 0, version]));
        const commitAll = Effect.fnUntraced(function* (message: string) {
          yield* git(cwd, ["add", "--all"]);
          yield* git(cwd, ["commit", "-m", message]);
        });
        yield* writeTextFile(cwd, ".gitattributes", "locked.txt -merge\n");
        yield* picture(0);
        for (const file of ["theirs-gone.ts", "ours-gone.ts", "locked.txt", "text.ts"])
          yield* writeTextFile(cwd, file, "base\n");
        yield* commitAll("Base");
        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* picture(2);
        yield* files.remove(`${cwd}/theirs-gone.ts`);
        for (const file of ["ours-gone.ts", "locked.txt", "text.ts"])
          yield* writeTextFile(cwd, file, "theirs\n");
        yield* commitAll("Theirs");
        yield* git(cwd, ["checkout", initialBranch]);
        yield* picture(1);
        yield* files.remove(`${cwd}/ours-gone.ts`);
        for (const file of ["theirs-gone.ts", "locked.txt", "text.ts"])
          yield* writeTextFile(cwd, file, "ours\n");
        yield* commitAll("Ours");
        yield* git(cwd, ["merge", "other"]).pipe(Effect.flip);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const open = driver
          .statusDetailsLocal(cwd)
          .pipe(
            Effect.map((status) =>
              status.workingTree.files.filter((file) => file.conflicted).map((file) => file.path),
            ),
          );
        const refusal = Effect.gen(function* () {
          const refused = yield* Effect.flip(driver.prepareCommitContext(cwd));
          assert.equal(
            (yield* Effect.flip(driver.commit(cwd, "Join", "", { stage: {} }))).message,
            refused.message,
          );
          assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Ours");
          return refused.message;
        });
        assert.deepEqual(yield* open, [
          "locked.txt",
          "logo.png",
          "ours-gone.ts",
          "text.ts",
          "theirs-gone.ts",
        ]);
        assert.equal(
          yield* refusal,
          "text.ts and 4 more still have merge conflicts. Resolve them, then commit again.",
        );
        // Settled by hand to exactly what this side had: Git put markers there, so somebody looked.
        yield* writeTextFile(cwd, "text.ts", "ours\n");
        yield* writeTextFile(cwd, "locked.txt", "both\n");
        yield* writeTextFile(cwd, "ours-gone.ts", "theirs, shorter\n");
        yield* files.remove(`${cwd}/theirs-gone.ts`);
        assert.deepEqual(yield* open, ["logo.png"]);
        assert.include(yield* refusal, "logo.png still has merge conflicts: both sides changed it");
        yield* picture(2);
        assert.deepEqual(yield* open, []);
        yield* driver.commit(cwd, "Join", "", { stage: {} });
        assert.equal((yield* git(cwd, ["log", "-1", "--pretty=%p"])).split(" ").length, 2);
        assert.equal(
          yield* git(cwd, ["ls-tree", "--name-only", "HEAD"]),
          [".gitattributes", "README.md", "locked.txt", "logo.png", "ours-gone.ts", "text.ts"].join(
            "\n",
          ),
        );
      }),
    );

    it.effect("a file removed on one side is named so, also after a stash that did not fit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const files = yield* FileSystem.FileSystem;
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "stashed\n");
        yield* git(cwd, ["stash"]);
        yield* files.remove(`${cwd}/README.md`);
        yield* git(cwd, ["commit", "-am", "Remove"]);
        yield* git(cwd, ["stash", "pop"]).pipe(Effect.flip);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const refused = yield* Effect.flip(driver.commit(cwd, "Popped", "", { stage: {} }));
        assert.equal(
          refused.message,
          "README.md still has merge conflicts: one side changed the file and the other removed or renamed it. Choose which version to keep, or ask the agent to, then commit again.",
        );
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).unfinishedWork);
        // `git add` keeps the version as it is, and says that somebody decided.
        yield* git(cwd, ["add", "README.md"]);
        yield* driver.commit(cwd, "Popped", "", { stage: {} });
        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "stashed");
      }),
    );

    it.effect("never commits conflict markers, and commits a conflict resolved by hand", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "naïve file.txt", "theirs\n");
        yield* writeTextFile(cwd, "README.md", "theirs\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Theirs"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "naïve file.txt", "ours\n");
        yield* writeTextFile(cwd, "README.md", "ours\n");
        yield* writeTextFile(cwd, "nested/keep.txt", "keep\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Ours"]);
        yield* git(cwd, ["merge", "feature"]).pipe(Effect.ignore);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const nested = `${cwd}/nested`;

        for (const attempt of [
          Effect.asVoid(driver.prepareCommitContext(nested)),
          Effect.asVoid(driver.commit(nested, "Conflict", "", { stage: {} })),
        ]) {
          const refused = yield* Effect.flip(attempt);
          assert.include(refused.message, "README.md and 1 more still have merge conflicts");
        }
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "Ours");

        yield* writeTextFile(cwd, "README.md", "both\n");
        yield* writeTextFile(cwd, "naïve file.txt", "both\n");
        yield* driver.commit(nested, "Resolved", "", { stage: {} });
        assert.equal((yield* git(cwd, ["log", "-1", "--pretty=%p"])).split(" ").length, 2);
        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "both");
      }),
    );
  });

  describe("remote operations", () => {
    alone("lets a fetch go on while the remote sends for longer than 30 seconds", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let started = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "fetch")
              return yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              // One large file: these words, then nothing until it is there.
              stderr: Stream.encodeText(
                Stream.make("remote: Enumerating objects: 3, done.\n"),
              ).pipe(Stream.concat(Stream.fromEffectDrain(Deferred.succeed(started, undefined)))),
              exitCode: Effect.sleep("4 minutes").pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const remote = { cwd, remoteName: "origin" };
        for (const fetch of [
          driver.fetchRemote({ ...remote, refName: "main" }),
          driver.fetchRemoteBranch({ ...remote, remoteBranch: "main", localBranch: "main" }),
          driver.fetchRemoteTrackingBranch({ ...remote, remoteBranch: "main" }),
          driver.fetchPullRequestBranch({ ...remote, prNumber: 7, branch: "pr-7" }),
          driver.fetchPullRequestHeadCommit({ ...remote, prNumber: 7 }),
        ]) {
          started = yield* Deferred.make<void>();
          const fetching = yield* fetch.pipe(
            Effect.result,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("4 minutes");
          const result = yield* Fiber.join(fetching);
          // What comes after the download may fail here, since nothing was fetched.
          if (Result.isFailure(result))
            assert.notEqual(result.failure.detail, "Git took too long and was stopped.");
        }
      }),
    );

    it.effect("finds a pull request's head while another fetch runs in the same folder", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir();
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/main"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Of the pull request"]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/pull/7/head"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const otherFetch = git(cwd, ["fetch", "origin", "main"]).pipe(
          Effect.orDie,
          Effect.provideService(GitVcsDriver.GitVcsDriver, yield* GitVcsDriver.GitVcsDriver),
        );
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.andThen(
            Effect.when(
              otherFetch,
              Effect.sync(
                () => ChildProcess.isStandardCommand(command) && command.args[0] === "rev-parse",
              ),
            ),
            delegate.spawn(command),
          ),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const fetched = yield* driver.fetchPullRequestHeadCommit({
          cwd,
          prNumber: 7,
          remoteName: "origin",
        });
        assert.equal(fetched.commitSha, head);
        assert.equal(yield* git(cwd, ["for-each-ref", "refs/t3"]), "");
      }),
    );

    alone.each(["offline", "auth", "timeout", "unresolved host"] as const)(
      "does not retry a scoped fetch after %s",
      (failure) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const started = yield* Deferred.make<void>();
          const attempts: Array<ReadonlyArray<string>> = [];
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("unexpected command");
              if (command.args[0] !== "fetch") return yield* delegate.spawn(command);
              attempts.push(command.args);
              yield* Deferred.succeed(started, undefined);
              return ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                exitCode:
                  failure === "timeout"
                    ? Effect.never
                    : Effect.succeed(ChildProcessSpawner.ExitCode(128)),
                stderr: Stream.encodeText(
                  Stream.make(
                    failure === "auth"
                      ? "fatal: Authentication failed"
                      : failure === "unresolved host"
                        ? "fatal: unable to access 'https://closed.invalid/': Could not resolve host: closed.invalid"
                        : "fatal: Could not resolve host",
                  ),
                ),
              });
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const fetching = yield* driver
            .fetchRemote({ cwd, remoteName: "origin", refName: "main" })
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(started);
          if (failure === "timeout") {
            yield* TestClock.adjust("31 seconds");
            yield* TestClock.adjust("31 seconds");
          }
          const result = yield* Fiber.join(fetching);
          assert.isTrue(Result.isFailure(result));
          assert.equal(attempts.length, 1);
          if (Result.isFailure(result)) {
            assert.equal(
              result.failure.detail,
              failure === "timeout"
                ? "Git took too long and was stopped."
                : failure === "offline" || failure === "unresolved host"
                  ? "Git could not reach the remote. Check the network connection of this computer, then try again."
                  : "Git could not sign in to the remote. Check the Git sign-in or SSH key on this computer, then try again.",
            );
          }
        }),
    );

    it.effect("creates a worktree while another Git command writes the repository's config", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const lock = `${cwd}/.git/config.lock`;
        const locked: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            const writes = args.includes("add")
              ? "add"
              : args[0] === "config" && args.length === 3 && args[1] !== "--get"
                ? "config"
                : null;
            // Held for the first command of each kind only.
            if (writes !== null && !locked.includes(writes)) {
              locked.push(writes);
              yield* Effect.acquireRelease(
                Effect.sync(() => NodeFS.writeFileSync(lock, "")),
                () => Effect.sync(() => NodeFS.rmSync(lock)),
              );
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const { worktree } = yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: `${yield* makeTmpDir("git-worktrees-")}/new`,
            refName: `origin/${initialBranch}`,
            newRefName: "feature",
            baseRefName: `origin/${initialBranch}`,
          }),
        );
        assert.deepEqual(locked, ["add", "config"]);
        assert.equal(
          yield* git(worktree.path, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
          `origin/${initialBranch}`,
        );
        assert.equal(yield* git(cwd, ["config", "branch.feature.gh-merge-base"]), initialBranch);
      }),
    );

    it.effect("creates a worktree while Git is still writing the files of another one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        // `git worktree add` creates this file and fills it a moment later.
        const unfinished = ".git/worktrees/unfinished";
        yield* writeTextFile(cwd, `${unfinished}/gitdir`, path.join(cwd, "unfinished/.git"));
        yield* writeTextFile(cwd, `${unfinished}/commondir`, "");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let adds = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.map(delegate.spawn(command), (handle) => {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (!args.includes("add") || args.includes("-h")) return handle;
            adds += 1;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Effect.tap(handle.exitCode, () =>
                Effect.sync(() =>
                  NodeFS.writeFileSync(path.join(cwd, unfinished, "commondir"), "../..\n"),
                ),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const folder = yield* makeTmpDir("git-worktrees-");
        const create = (name: string) =>
          TestClock.withLive(
            driver.createWorktree({
              cwd,
              path: path.join(folder, name),
              refName: initialBranch,
              newRefName: `t3/${name}`,
            }),
          );
        const { worktree } = yield* create("next");
        assert.equal(yield* git(worktree.path, ["status", "--porcelain"]), "");
        assert.equal(adds, 2);

        // A hook that prints the same error and fails must not run again.
        const hook = path.join(cwd, ".git/hooks/post-checkout");
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          `#!/bin/sh\necho "fatal: failed to read ${unfinished}/commondir: Success" >&2\nexit 128\n`,
        );
        yield* fileSystem.chmod(hook, 0o755);
        yield* create("hook");
        assert.equal(adds, 3);
      }),
    );

    it.effect("creates a worktree while another Git command repacks the repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "folder/file.txt", "here\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "folder"]);
        // As with a pack that is gone and not looked up again: missing for the first try only.
        const tree = yield* git(cwd, ["rev-parse", "HEAD:folder"]);
        const object = path.join(cwd, ".git/objects", tree.slice(0, 2), tree.slice(2));
        NodeFS.renameSync(object, `${object}.away`);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let adds = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.map(delegate.spawn(command), (handle) => {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (!args.includes("add") || args.includes("-h")) return handle;
            adds += 1;
            if (adds > 1) return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Effect.tap(handle.exitCode, () =>
                Effect.sync(() => NodeFS.renameSync(`${object}.away`, object)),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const folder = yield* makeTmpDir("git-worktrees-");
        const { worktree } = yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: path.join(folder, "next"),
            refName: initialBranch,
            newRefName: "t3/next",
          }),
        );
        assert.equal(adds, 2);
        assert.equal(yield* git(worktree.path, ["status", "--porcelain"]), "");
        assert.equal(yield* git(worktree.path, ["branch", "--show-current"]), "t3/next");
      }),
    );

    it.effect("creates a worktree from the latest fetched remote commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const peer = yield* makeTmpDir("git-peer-");
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);
        yield* git(remote, ["symbolic-ref", "HEAD", `refs/heads/${initialBranch}`]);
        const beforeFetch = yield* git(cwd, ["rev-parse", `refs/remotes/origin/${initialBranch}`]);

        yield* git(peer, ["clone", remote, "."]);
        yield* git(peer, ["config", "user.email", "test@test.com"]);
        yield* git(peer, ["config", "user.name", "Test"]);
        yield* writeTextFile(peer, "remote-change.txt", "remote\n");
        yield* git(peer, ["add", "remote-change.txt"]);
        yield* git(peer, ["commit", "-m", "remote change"]);
        yield* git(peer, ["push", "origin", initialBranch]);
        const remoteHead = yield* git(peer, ["rev-parse", "HEAD"]);
        assert.notEqual(beforeFetch, remoteHead);

        yield* git(peer, ["push", "origin", "HEAD:refs/heads/unrelated"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.fetchRemote({
          cwd,
          remoteName: "origin",
          refName: `origin/${initialBranch}`,
        });
        assert.isFalse(
          yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
        );

        assert.equal(
          yield* driver.remoteBranchExists({
            cwd,
            remoteName: "origin",
            refName: initialBranch,
          }),
          true,
        );
        assert.equal(
          yield* driver.remoteBranchExists({
            cwd,
            remoteName: "origin",
            refName: "local-only",
          }),
          false,
        );

        const resolvedBase = yield* driver.resolveRemoteTrackingCommit({
          cwd,
          refName: initialBranch,
          fallbackRemoteName: "origin",
        });
        const explicitlyResolvedBase = yield* driver.resolveRemoteTrackingCommit({
          cwd,
          refName: `origin/${initialBranch}`,
          fallbackRemoteName: "origin",
        });

        assert.deepEqual(resolvedBase, {
          commitSha: remoteHead,
          remoteRefName: `origin/${initialBranch}`,
        });
        assert.deepEqual(explicitlyResolvedBase, resolvedBase);
        assert.equal(yield* git(cwd, ["rev-parse", initialBranch]), beforeFetch);

        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-fetched-worktrees-"),
          "fetched-origin",
        );
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: resolvedBase.commitSha,
          newRefName: "t3code/fetched-origin",
          baseRefName: resolvedBase.remoteRefName,
        });

        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.t3code/fetched-origin.gh-merge-base"),
          initialBranch,
        );
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.t3code/fetched-origin.remote"),
          null,
        );
        const status = yield* driver.statusDetails(worktreePath);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.aheadOfDefaultCount, 0);

        yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "local-only" });
        assert.isTrue(
          yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
        );
      }),
    );

    it.effect("refuses to start a feature branch from a different checkout than confirmed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const input = { cwd, refName: "feature/update", switchRef: true };
        const error = yield* driver
          .createRef({ ...input, expectedBranch: "previous" })
          .pipe(Effect.flip);
        assert.include(error.detail, "branch changed");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        assert.equal(yield* git(cwd, ["branch", "--list", input.refName]), "");
        yield* driver.createRef({ ...input, expectedBranch: initialBranch });
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), input.refName);
      }),
    );

    it.effect("reports a removed remote even when the branch matches its local base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["remote", "add", "origin", yield* makeTmpDir("gone-")]);
        yield* driver.createRef({ cwd, refName: "chapter", switchRef: true });
        yield* git(cwd, ["config", "branch.chapter.gh-merge-base", initialBranch]);
        yield* git(cwd, ["remote", "remove", "origin"]);
        const error = yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.flip);
        assert.include(error.detail, "no remote to push to");
      }),
    );

    it.effect.each(["rewound", "deleted", "newer", "newer and fetched"])(
      "push checks the actual remote when it was %s since the last push",
      (change) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* initRepoWithCommit(cwd);
          yield* initBareRepo(remote);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Work"]);
          yield* git(cwd, ["push", "-u", "origin", "topic"]);
          const tip = yield* git(cwd, ["rev-parse", "HEAD"]);
          const ref = "refs/heads/topic";
          const atRemote = (...args: string[]) => git(remote, ["--git-dir=.", ...args]);
          // The picker refreshed moments before another computer changed the remote.
          yield* driver.branchStatus(cwd);
          const newer = change === "newer" || change === "newer and fetched";
          if (change === "rewound") yield* atRemote("update-ref", ref, `${ref}^`);
          else if (change === "deleted") yield* atRemote("update-ref", "-d", ref);
          else {
            yield* git(cwd, ["commit", "--allow-empty", "-m", "Later"]);
            yield* git(cwd, ["push", remote, "topic"]);
            yield* git(cwd, ["reset", "--hard", tip]);
            if (change === "newer and fetched") yield* git(cwd, ["fetch", "origin"]);
          }
          const before = newer ? yield* atRemote("rev-parse", ref) : tip;
          const result = yield* driver.pushCurrentBranch(cwd, null);
          assert.equal(result.status, newer ? "skipped_up_to_date" : "pushed");
          assert.equal(yield* atRemote("rev-parse", ref), before);
          assert.equal((yield* driver.pushCurrentBranch(cwd, null)).status, "skipped_up_to_date");
        }),
    );

    it.effect("pushes with upstream setup and skips when already up to date", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* (yield* GitVcsDriver.GitVcsDriver).createRef({
          cwd,
          refName: "feature/push",
        });
        yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
          cwd,
          refName: "feature/push",
        });
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add feature", "");

        const pushed = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "feature/push",
          setUpstream: true,
        });
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
          "origin/feature/push",
        );

        const skipped = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(skipped, {
          status: "skipped_up_to_date",
          branch: "feature/push",
        });
      }),
    );

    // `git config --global branch.autoSetupMerge always` gives every new branch such an upstream.
    it.effect.each(["main", "team/base"])(
      "pushes a branch that tracks the local branch %s",
      (base) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* initRepoWithCommit(cwd);
          yield* initBareRepo(remote);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["branch", "-M", base]);
          yield* git(cwd, ["push", "-u", "origin", base]);
          yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
          yield* driver.createRef({ cwd, refName: "feature" });
          yield* driver.switchRef({ cwd, refName: "feature" });
          assert.equal(yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]), base);

          const { upstreamRef, hasUpstream } = yield* driver.statusDetailsLocal(cwd);
          assert.deepEqual([upstreamRef, hasUpstream], [null, false]);
          const pushed = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/feature" });
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/feature",
          );
          assert.equal((yield* driver.statusDetailsRemote(cwd)).upstreamRef, "origin/feature");
        }),
    );

    it.effect("pushes the first commit of a clone made from an empty repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare", "--initial-branch=main"]);
        yield* git(cwd, ["clone", remote, "."]);
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* writeTextFile(cwd, "first.txt", "first\n");
        yield* driver.commit(cwd, "First", "", { stage: {} });

        // The Push button needs a commit to push.
        const unpushed = { hasUpstream: false, upstreamRef: null, aheadCount: 1 };
        assert.deepInclude(yield* driver.statusDetailsLocal(cwd), unpushed);
        assert.deepInclude(yield* driver.statusDetailsRemote(cwd), unpushed);
        yield* git(cwd, ["remote", "rename", "origin", "gone"]);
        yield* git(cwd, ["remote", "remove", "gone"]);
        assert.equal((yield* driver.statusDetailsRemote(cwd)).aheadCount, 0);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        assert.equal((yield* driver.statusDetailsRemote(cwd)).aheadCount, 1);
        const pushed = yield* driver.pushCurrentBranch(cwd, null);
        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/main" });
        assert.equal(yield* git(remote, ["log", "-1", "--pretty=%s", "main"]), "First");
        assert.deepInclude(yield* driver.statusDetailsLocal(cwd, { includeDivergence: false }), {
          hasUpstream: true,
          upstreamRef: "origin/main",
        });
      }),
    );

    it.effect("names the branch of a repository without commits", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* driver.createRef({ cwd, refName: "feature/first", switchRef: true });
        assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, "feature/first");
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* driver.commit(cwd, "First", "", { stage: {}, expectedBranch: "feature/first" });
        assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s", "feature/first"]), "First");
      }),
    );

    it.effect("works on a branch that shares its name with a tag or looks like a remote one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);
        yield* git(cwd, ["checkout", "-b", "v2"]);
        yield* git(cwd, ["push", "-u", "origin", "v2"]);
        yield* git(cwd, ["tag", "v2"]);
        yield* driver.createRef({ cwd, refName: "origin/v2" });

        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* driver.commit(cwd, "Two", "", { stage: {}, expectedBranch: "v2" });
        const local = yield* driver.statusDetailsLocal(cwd);
        assert.deepInclude(local, { branch: "v2", upstreamRef: "origin/v2", aheadCount: 1 });
        const remoteStatus = yield* driver.statusDetailsRemote(cwd);
        assert.deepInclude(remoteStatus, {
          branch: "v2",
          upstreamRef: "origin/v2",
          aheadCount: 1,
          aheadOfDefaultCount: 1,
        });
        const pushed = yield* driver.pushCurrentBranch(cwd, null, { expectedBranch: "v2" });
        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/v2" });
        assert.equal(yield* git(remote, ["log", "-1", "--pretty=%s", "v2"]), "Two");
        assert.deepInclude(yield* driver.pullCurrentBranch(cwd), {
          refName: "v2",
          upstreamRef: "origin/v2",
        });
        assert.include(yield* driver.listLocalBranchNames(cwd), "v2");

        yield* git(cwd, ["branch", "-D", "origin/v2"]);
        yield* driver.switchRef({ cwd, refName: initialBranch });
        assert.deepEqual(yield* driver.switchRef({ cwd, refName: "origin/v2" }), {
          refName: "v2",
        });
      }),
    );

    it.effect.each(["topic", "fork/main"])(
      "publishes %s to the branch remote even without a merge ref",
      (branch) =>
        Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const cwd = yield* makeTmpDir();
          const origin = yield* makeTmpDir("git-origin-");
          const fork = yield* makeTmpDir("git-fork-");
          yield* initRepoWithCommit(cwd);
          yield* initBareRepo(origin);
          yield* initBareRepo(fork);
          yield* git(cwd, ["remote", "add", "origin", origin]);
          yield* git(cwd, ["remote", "add", "fork", fork]);
          yield* git(cwd, ["checkout", "-b", branch]);
          yield* git(cwd, ["config", "push.default", "current"]);
          yield* git(cwd, ["config", `branch.${branch}.remote`, "fork"]);
          // A locally known remote branch still needs its upstream recorded for Pull.
          if (branch === "topic") yield* git(cwd, ["push", "fork", "topic"]);

          yield* driver.pushCurrentBranch(cwd, null);
          assert.equal(yield* git(origin, ["for-each-ref"]), "");
          assert.equal(
            yield* git(fork, ["rev-parse", `refs/heads/${branch}`]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            `fork/${branch}`,
          );
        }),
    );

    it.effect("pushes new commits after the remote branch was deleted", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const origin = yield* makeTmpDir("git-remote-");
        const fork = yield* makeTmpDir("git-fork-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* initBareRepo(origin);
        yield* initBareRepo(fork);
        yield* git(cwd, ["remote", "add", "origin", origin]);
        yield* git(cwd, ["remote", "add", "fork", fork]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* driver.commit(cwd, "Merged", "", { stage: {} });
        yield* git(cwd, ["push", "-u", "fork", "feature"]);
        yield* git(cwd, ["push", "fork", ":feature"]);
        yield* writeTextFile(cwd, "a.txt", "b\n");
        yield* driver.commit(cwd, "Follow-up", "", { stage: {} });

        assert.equal((yield* driver.statusDetailsLocal(cwd)).aheadCount, 2);
        const pushed = yield* driver.pushCurrentBranch(cwd, null);
        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "fork/feature" });
        assert.equal(yield* git(fork, ["log", "-1", "--pretty=%s", "feature"]), "Follow-up");
      }),
    );

    it.effect("pushes although the pre-push hook prints megabytes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const fileSystem = yield* FileSystem.FileSystem;
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/pre-push",
          "#!/bin/sh\nyes 'a line of a test run' | head -c 1500000\n",
        );
        yield* fileSystem.chmod(`${cwd}/.git/hooks/pre-push`, 0o755);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), { status: "pushed" });
        assert.equal(
          yield* git(remote, ["log", "-1", "--pretty=%s", initialBranch]),
          "initial commit",
        );
      }),
    );

    it.effect.each([
      ["fatal: Authentication failed for secret-url", "Git sign-in"],
      ["Host key verification failed.", "SSH key of the remote"],
      ["ssh: connect to host example.com port 22: No route to host", "could not reach the remote"],
      [" ! [rejected] main -> main (fetch first)", "Take them in first"],
      [" ! [rejected] main -> main (non-fast-forward)", "Take them in first"],
      [" ! [remote rejected] main -> main (protected branch hook declined)", "protected branch"],
      [
        "remote: error: GH013: Repository rule violations found for refs/heads/p.\nremote: - Push cannot contain secrets\n ! [remote rejected] p -> p (push declined due to repository rule violations)",
        "contains a secret",
      ],
      [
        "remote: error: GH013: Repository rule violations found for refs/heads/p.\n ! [remote rejected] p -> p (push declined due to repository rule violations)",
        "repository rule",
      ],
      [
        "remote: error: File model.bin is 120.00 MB; this exceeds GitHub's file size limit of 100.00 MB\n ! [remote rejected] p -> p (pre-receive hook declined)",
        "larger than the remote allows",
      ],
      [" ! [remote rejected] p -> p (pre-receive hook declined)", "check on the remote"],
      [
        " ! [remote rejected] p -> p (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)",
        "gh auth refresh -s workflow",
      ],
      ["remote: Permission to acme/web.git denied to me.", "may not push"],
      ["ERROR: Permission to acme/web.git denied to me.", "may not push"],
      [
        "secret found\nerror: failed to push some refs to 'git@github.com:acme/web.git'",
        "pre-push hook",
      ],
    ] as const)("explains a push refusal from Git: %s", ([diagnostic, expected]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args[0] === "push"
            ? Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  ...makeNonRepositoryHandle(),
                  stderr: Stream.encodeText(Stream.make(diagnostic)),
                }),
              )
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const error = yield* driver
          .pushCurrentBranch(cwd, null, { remoteName: "origin" })
          .pipe(Effect.flip);
        assert.include(error.detail, expected);
      }),
    );

    it.effect("names the hook that refused a commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(
          cwd,
          ".git/hooks/commit-msg",
          "#!/bin/sh\necho too short >&2\nexit 3\n",
        );
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.chmod(path.join(cwd, ".git/hooks/commit-msg"), 0o755);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        const finished: Array<number | null> = [];
        const error = yield* driver
          .commit(cwd, "x", "", {
            progress: {
              onHookFinished: ({ exitCode }) => Effect.sync(() => finished.push(exitCode)),
            },
          })
          .pipe(Effect.flip);
        assert.deepEqual(finished, [3]);
        assert.equal(error.detail, "The commit-msg hook stopped the commit.");
      }),
    );

    // The hook of each case starts a program in the background, as hooks that index or build do.
    it.effect.each([
      { name: "waits silently", print: "", output: "", limitMs: 5_000 },
      // Far more than fits into a pipe that nobody reads.
      { name: "goes on printing", print: "printf '%05000d\\n' 0; ", output: "", limitMs: 12_000 },
      { name: "has closed its output", print: "", output: ">/dev/null 2>&1", limitMs: 5_000 },
    ])(
      "a commit neither waits for nor ends a program its hook left running: $name",
      ({ print, output, limitMs }) =>
        TestClock.withLive(
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            yield* initRepoWithCommit(cwd);
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const hook = path.join(cwd, ".git/hooks/post-commit");
            const work = `i=0; while [ ! -e .git/stop ] && [ $i -lt 900 ]; do i=$((i+1)); ${print}sleep 0.02; done`;
            yield* writeTextFile(
              cwd,
              ".git/hooks/post-commit",
              `#!/bin/sh\necho indexing >&2\n(${work}; echo done > .git/indexed) ${output} &\n`,
            );
            yield* fileSystem.chmod(hook, 0o755);
            yield* writeTextFile(cwd, "feature.txt", "feature\n");
            yield* git(cwd, ["add", "-A"]);
            const lines: Array<string> = [];
            const [took] = yield* driver
              .commit(cwd, "x", "", {
                progress: { onOutputLine: ({ text }) => Effect.sync(() => lines.push(text)) },
              })
              .pipe(Effect.timed);
            assert.include(lines, "indexing");
            assert.isBelow(Duration.toMillis(took), limitMs);
            yield* Effect.sleep("2 seconds");
            assert.isFalse(yield* fileSystem.exists(path.join(cwd, ".git/indexed")));
            yield* writeTextFile(cwd, ".git/stop", "");
            yield* fileSystem
              .exists(path.join(cwd, ".git/indexed"))
              .pipe(
                Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("50 millis") }),
                Effect.timeout("5 seconds"),
              );
          }),
        ),
      40_000,
    );

    it.effect(
      "leaves a copied commit index alone after restart and explains how to find the lock",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const index = (yield* Path.Path).join(cwd, ".git", "index");
          // After the server copies the index and dies, this looks just like another writer's lock.
          const original = NodeFS.readFileSync(index);
          NodeFS.writeFileSync(index + ".lock", original);
          const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerServerConfig));
          const status = yield* driver.statusDetailsLocal(cwd).pipe(Effect.flip);
          const commit = yield* driver.commit(cwd, "Retry", "", { stage: {} }).pipe(Effect.flip);
          for (const error of [status, commit]) {
            assert.include(error.message, "git rev-parse --git-path index.lock");
            assert.include(error.message, "only after");
          }
          assert.deepEqual(NodeFS.readFileSync(index + ".lock"), original);
          assert.deepEqual(NodeFS.readFileSync(index), original);
        }),
    );

    it.effect("says why a commit is not possible", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* writeTextFile(cwd, ".git/index.lock", "");
        const locked = yield* driver.commit(cwd, "x", "").pipe(Effect.flip);
        assert.include(locked.detail, "Another Git command");
      }),
    );

    // More input than a pipe holds, so writing it fails once Git is gone.
    it.effect("says why Git ended before it had read all its input", () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.manyFiles",
            cwd: yield* makeTmpDir(),
            args: ["check-ignore", "--no-index", "-z", "--stdin"],
            stdin: "README.md\0".repeat(200_000),
          })
          .pipe(Effect.flip);
        assert.equal(error.detail, "This folder is not a Git repository.");
        assert.equal(error.exitCode, 128);
      }),
    );

    it.effect("says why a pull is not possible", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        yield* initPublishedRepo(cwd, remote);
        yield* writeTextFile(cwd, "README.md", "theirs\n");
        yield* git(cwd, ["commit", "-am", "Theirs"]);
        yield* git(cwd, ["push"]);
        yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "README.md", "mine\n");
        const edited = yield* driver.pullCurrentBranch(cwd).pipe(Effect.flip);
        assert.include(edited.detail, "uncommitted changes to files");
        yield* git(cwd, ["commit", "-am", "Mine"]);
        const diverged = yield* driver.pullCurrentBranch(cwd).pipe(Effect.flip);
        assert.include(diverged.detail, "both have new commits");
      }),
    );

    describe("joining a branch with its remote", () => {
      /** One commit here and one on the remote, which `theirs` made. */
      const diverged = Effect.fnUntraced(function* (theirs: { file: string; text: string }) {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        yield* initPublishedRepo(cwd, remote);
        yield* writeTextFile(cwd, "notes.txt", "notes\n");
        yield* git(cwd, ["add", "--all"]);
        yield* git(cwd, ["commit", "-m", "Notes"]);
        yield* git(cwd, ["push"]);
        yield* writeTextFile(cwd, theirs.file, theirs.text);
        yield* git(cwd, ["add", "--all"]);
        yield* git(cwd, ["commit", "-m", "Theirs"]);
        yield* git(cwd, ["push"]);
        const theirCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
        yield* writeTextFile(cwd, "README.md", "mine\n");
        yield* git(cwd, ["commit", "-am", "Mine"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const join = driver.pullCurrentBranch(cwd, undefined, { joinDiverged: true });
        return { cwd, driver, join, theirCommit, mine: yield* git(cwd, ["rev-parse", "HEAD"]) };
      });

      it.effect.each(["--squash", "--no-commit"])(
        "does not say up to date when %s leaves the merge staged",
        (option) =>
          Effect.gen(function* () {
            const { cwd, join, mine } = yield* diverged({ file: "new.txt", text: "theirs\n" });
            const branch = yield* git(cwd, ["branch", "--show-current"]);
            yield* git(cwd, ["config", `branch.${branch}.mergeOptions`, option]);
            const error = yield* Effect.flip(join);
            assert.include(error.detail, "did not finish");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
            assert.equal(yield* git(cwd, ["show", ":new.txt"]), "theirs");
          }),
      );

      it.effect("does not let a merge replace an ignored file with a directory", () =>
        Effect.gen(function* () {
          const { cwd, join, mine } = yield* diverged({ file: "config/app", text: "theirs" });
          yield* writeTextFile(cwd, ".git/info/exclude", "config\n");
          yield* writeTextFile(cwd, "config", "private");
          yield* Effect.flip(join);
          assert.equal(NodeFS.readFileSync(`${cwd}/config`, "utf8"), "private");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
        }),
      );

      it.effect("keeps both sides' commits and an edit nobody committed yet", () =>
        Effect.gen(function* () {
          const { cwd, driver, join, theirCommit, mine } = yield* diverged({
            file: "new.txt",
            text: "theirs\n",
          });
          yield* writeTextFile(cwd, "notes.txt", "being edited\n");
          // Only when asked: elsewhere a pull goes on refusing.
          assert.include(
            (yield* Effect.flip(driver.pullCurrentBranch(cwd))).detail,
            "both have new commits",
          );
          assert.equal((yield* join).status, "pulled");
          assert.equal(yield* git(cwd, ["log", "-1", "--format=%P"]), `${mine} ${theirCommit}`);
          assert.match(
            yield* git(cwd, ["log", "-1", "--format=%s"]),
            /^Merge remote-tracking branch 'origin\/.+' into .+$/,
          );
          assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "mine");
          assert.equal(NodeFS.readFileSync(`${cwd}/new.txt`, "utf8"), "theirs\n");
          assert.equal(NodeFS.readFileSync(`${cwd}/notes.txt`, "utf8"), "being edited\n");
          yield* driver.pushCurrentBranch(cwd, null);
          assert.equal((yield* join).status, "skipped_up_to_date");
        }),
      );

      it.effect("changes nothing where both sides changed the same lines, and names the file", () =>
        Effect.gen(function* () {
          const { cwd, driver, join, mine } = yield* diverged({
            file: "README.md",
            text: "theirs\n",
          });
          const error = yield* Effect.flip(join);
          assert.equal(
            error.detail,
            "README.md changed here and on the remote, and Git cannot join the two by itself. Nothing was changed. Ask the agent to bring them together.",
          );
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
          assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).unfinishedWork);
        }),
      );

      it.effect("does not join what was known before when the remote cannot be reached", () =>
        Effect.gen(function* () {
          const { cwd, join, mine } = yield* diverged({ file: "new.txt", text: "theirs\n" });
          yield* git(cwd, ["remote", "set-url", "origin", `${cwd}/not-there`]);
          assert.notInclude((yield* Effect.flip(join)).detail, "both have new commits");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
        }),
      );

      it.effect.each(["staged", "unstaged"] as const)(
        "keeps %s work made while a hook refuses the merge",
        (edit) =>
          Effect.gen(function* () {
            const { cwd, join, mine, theirCommit } = yield* diverged({
              file: "new.txt",
              text: "theirs\n",
            });
            yield* writeTextFile(
              cwd,
              ".git/hooks/commit-msg",
              `#!/bin/sh\necho edited >new.txt\n${edit === "staged" ? "git add new.txt" : ""}\nexit 1\n`,
            );
            NodeFS.chmodSync(`${cwd}/.git/hooks/commit-msg`, 0o755);
            const error = yield* Effect.flip(join);
            assert.equal(NodeFS.readFileSync(`${cwd}/new.txt`, "utf8"), "edited\n");
            assert.equal(
              yield* git(cwd, ["show", ":new.txt"]),
              edit === "staged" ? "edited" : "theirs",
            );
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
            assert.equal(yield* git(cwd, ["rev-parse", "MERGE_HEAD"]), theirCommit);
            assert.notInclude(error.detail, "Nothing was changed");
          }),
      );

      it.effect("a refused merge keeps an ignored file recreated after the remote deleted it", () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["checkout", "-b", "upstream"]);
          yield* git(cwd, ["rm", "README.md"]);
          yield* git(cwd, ["commit", "-m", "Drop generated file"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* git(cwd, ["branch", "--set-upstream-to=upstream"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Mine"]);
          yield* writeTextFile(cwd, ".git/info/exclude", "README.md\n");
          yield* writeTextFile(
            cwd,
            ".git/hooks/commit-msg",
            "#!/bin/sh\necho private >README.md\nexit 1\n",
          );
          NodeFS.chmodSync(`${cwd}/.git/hooks/commit-msg`, 0o755);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const error = yield* Effect.flip(
            driver.pullCurrentBranch(cwd, undefined, { joinDiverged: true }),
          );
          assert.equal(NodeFS.readFileSync(`${cwd}/README.md`, "utf8"), "private\n");
          assert.equal(
            yield* git(cwd, ["rev-parse", "MERGE_HEAD"]),
            yield* git(cwd, ["rev-parse", "upstream"]),
          );
          assert.notInclude(error.detail, "Nothing was changed");
        }),
      );

      it.effect("is taken back when a hook refuses it", () =>
        Effect.gen(function* () {
          const { cwd, join, mine } = yield* diverged({ file: "new.txt", text: "theirs\n" });
          yield* writeTextFile(cwd, ".git/hooks/commit-msg", "#!/bin/sh\nexit 1\n");
          NodeFS.chmodSync(`${cwd}/.git/hooks/commit-msg`, 0o755);
          yield* writeTextFile(cwd, "notes.txt", "being edited\n");
          const error = yield* Effect.flip(join);
          assert.equal(
            error.detail,
            "A hook of this repository refused the merge. Nothing was changed.",
          );
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "M notes.txt");
          assert.isFalse(NodeFS.existsSync(`${cwd}/.git/MERGE_HEAD`));
          assert.isFalse(NodeFS.existsSync(`${cwd}/new.txt`));
        }),
      );

      it.effect("never takes back a merge that somebody is settling by hand", () =>
        Effect.gen(function* () {
          const { cwd, join, theirCommit } = yield* diverged({
            file: "README.md",
            text: "theirs\n",
          });
          yield* git(cwd, ["fetch"]);
          yield* git(cwd, ["merge", "@{upstream}"]).pipe(Effect.flip);
          yield* writeTextFile(cwd, "README.md", "both, by hand\n");
          yield* git(cwd, ["add", "--all"]);
          yield* Effect.flip(join);
          assert.equal(yield* git(cwd, ["rev-parse", "MERGE_HEAD"]), theirCommit);
          assert.equal(NodeFS.readFileSync(`${cwd}/README.md`, "utf8"), "both, by hand\n");
        }),
      );

      it.effect("leaves everything alone where an uncommitted edit is in the way", () =>
        Effect.gen(function* () {
          const { cwd, join, mine } = yield* diverged({ file: "notes.txt", text: "theirs\n" });
          yield* writeTextFile(cwd, "notes.txt", "being edited\n");
          assert.include((yield* Effect.flip(join)).detail, "uncommitted changes to files");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mine);
          assert.equal(NodeFS.readFileSync(`${cwd}/notes.txt`, "utf8"), "being edited\n");
        }),
      );
    });

    it.effect.each(["another commit", "another branch", "a second click"])(
      "Undo stays on the commit the person saw after %s",
      (change) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Earlier"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Undo this"]);
          const expectedCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          const undo = driver.undoCommit({ cwd, expectedBranch: initialBranch, expectedCommit });
          if (change === "another commit")
            yield* git(cwd, ["commit", "--allow-empty", "-m", "Later"]);
          if (change === "another branch") yield* git(cwd, ["checkout", "-b", "other"]);
          if (change === "a second click") assert.equal((yield* undo).message, "Undo this");
          const before = yield* git(cwd, ["rev-parse", "HEAD"]);
          const attempt = yield* Effect.exit(undo);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), before);
          assert.equal(attempt._tag, "Failure");
        }),
    );

    it.effect("undoes the last commit and keeps its changes, its message and other edits", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const before = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "README.md", "committed\n");
        yield* writeTextFile(cwd, "new.txt", "new\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Say hello", "-m", "Because nobody did."]);
        yield* writeTextFile(cwd, "README.md", "edited since\n");

        const undone = yield* driver.undoCommit({ cwd });
        assert.equal(undone.message, "Say hello\n\nBecause nobody did.");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), before);
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "committed");
        assert.deepEqual((yield* git(cwd, ["status", "--short"])).split("\n").sort(), [
          "A  new.txt",
          "MM README.md",
        ]);
      }),
    );

    it.effect("undoes no commit somebody else can have, that joins branches, or in a rebase", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const refusal = Effect.gen(function* () {
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          const { message } = yield* Effect.flip(driver.undoCommit({ cwd }));
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          return message;
        });
        assert.include(yield* refusal, "This is the first commit");

        const commit = (text: string) =>
          writeTextFile(cwd, "README.md", text).pipe(
            Effect.andThen(git(cwd, ["commit", "-am", text])),
          );
        yield* commit("shared");
        yield* git(cwd, ["update-ref", "refs/remotes/origin/any", "HEAD"]);
        assert.include(yield* refusal, "already on the remote");

        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* commit("theirs");
        yield* git(cwd, ["checkout", initialBranch]);
        yield* git(cwd, ["merge", "--no-ff", "other", "-m", "Join"]);
        assert.include(yield* refusal, "joins two branches");

        yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
        yield* commit("mine");
        yield* Effect.flip(git(cwd, ["rebase", "other"]));
        assert.include(yield* refusal, "Finish or abort the rebase");
      }),
    );

    it.effect("commits made on no branch are not left behind when one is picked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "--detach"]);
        // Nothing of its own yet: going back is fine.
        yield* driver.switchRef({ cwd, refName: initialBranch });
        yield* git(cwd, ["checkout", "--detach"]);
        yield* writeTextFile(cwd, "README.md", "loose\n");
        yield* git(cwd, ["commit", "-am", "Loose"]);
        const loose = yield* git(cwd, ["rev-parse", "HEAD"]);
        const refused = yield* Effect.flip(driver.switchRef({ cwd, refName: initialBranch }));
        assert.equal(
          refused.message,
          "This folder has 1 commit that is on no branch, and picking another one would leave it behind. Make a new branch here first.",
        );
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), loose);
        yield* driver.createRef({ cwd, refName: "kept", switchRef: true });
        assert.equal(yield* git(cwd, ["rev-parse", "kept"]), loose);
        yield* driver.switchRef({ cwd, refName: initialBranch });
      }),
    );

    it.effect.each(["parent", "child", "link", "tag"] as const)(
      "keeps an ignored %s when switching or updating a pull request checkout",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* writeTextFile(cwd, kind === "parent" ? "config/app" : "config", "theirs");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Add config"]);
          const targetCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", initialBranch]);

          const local = kind === "child" ? "config/private" : "config";
          yield* writeTextFile(cwd, ".git/info/exclude", local + "\n");
          if (kind === "tag") yield* git(cwd, ["tag", "topic"]);
          if (kind === "link" && (yield* HostProcess.Platform) === "win32") return;
          if (kind === "link") NodeFS.symlinkSync("missing", `${cwd}/config`);
          else yield* writeTextFile(cwd, local, "my settings");
          const check = () => {
            if (kind === "link") assert.equal(NodeFS.readlinkSync(`${cwd}/config`), "missing");
            else assert.equal(NodeFS.readFileSync(`${cwd}/${local}`, "utf8"), "my settings");
          };

          yield* Effect.flip(driver.switchRef({ cwd, refName: "topic" }));
          check();
          const refreshed = yield* driver.refreshCheckedOutBranch({ cwd, targetCommit });
          assert.isFalse(refreshed.moved);
          check();
          // The rewritten head uses a different Git operation from the fast-forward.
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Previous head"]);
          const resetWhenHeadCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          assert.isFalse(
            (yield* driver.refreshCheckedOutBranch({ cwd, targetCommit, resetWhenHeadCommit }))
              .moved,
          );
          check();
        }),
    );

    it.effect("a case-only collision depends on the worktree's filesystem", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "core.ignorecase", "true"]);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* writeTextFile(cwd, "CONFIG", "theirs");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Defaults"]);
        const targetCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, ".git/info/exclude", "config\n");
        yield* writeTextFile(cwd, "config", "private");
        const sameFile = NodeFS.existsSync(`${cwd}/CONFIG`);
        const result = yield* driver.refreshCheckedOutBranch({ cwd, targetCommit });
        assert.equal(result.moved, !sameFile);
        assert.equal(NodeFS.readFileSync(`${cwd}/config`, "utf8"), "private");
      }),
    );

    it.effect("switches over identical ignored files with literal names and an empty folder", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "topic"]);
        const names =
          (yield* HostProcess.Platform) === "win32"
            ? ["-x", "a[1]"]
            : ['"quote', "one\ntwo", ":x", "-x"];
        for (const name of [...names, "empty"]) yield* writeTextFile(cwd, name, "same");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Settings"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, ".git/info/exclude", "*\n");
        for (const name of names) yield* writeTextFile(cwd, name, "same");
        NodeFS.mkdirSync(`${cwd}/empty`);
        yield* driver.switchRef({ cwd, refName: "topic" });
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("keeps an ignored file that a branch or a pull has under the same name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* initBareRepo(remote);
        yield* writeTextFile(cwd, ".gitignore", ".env\ndata/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Ignore .env and data"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "tracks-env"]);
        yield* writeTextFile(cwd, ".env", "theirs\n");
        yield* git(cwd, ["add", "--force", ".env"]);
        yield* git(cwd, ["commit", "-m", "Track .env"]);
        yield* git(cwd, ["push", "origin", `tracks-env:${initialBranch}`]);
        yield* git(cwd, ["checkout", initialBranch]);

        const fs = yield* FileSystem.FileSystem;
        const own = fs.readFileString((yield* Path.Path).join(cwd, ".env"));
        yield* writeTextFile(cwd, ".env", "my own keys\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const refused = yield* Effect.flip(driver.switchRef({ cwd, refName: "tracks-env" }));
        assert.equal(
          refused.message,
          "Git ignores .env here, but that branch has a file of the same name and would replace yours without keeping a copy. Move yours away first, or open the branch in a new worktree.",
        );
        assert.equal(yield* own, "my own keys\n");

        const pull = yield* Effect.flip(driver.pullCurrentBranch(cwd));
        assert.include(pull.message, "but the pull brings a file of the same name");
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Mine"]);
        const join = yield* Effect.flip(
          driver.pullCurrentBranch(cwd, undefined, { joinDiverged: true }),
        );
        assert.include(join.message, "but the pull brings a file of the same name");
        assert.equal(yield* own, "my own keys\n");

        // With the same content nothing is lost.
        yield* writeTextFile(cwd, ".env", "theirs\n");
        yield* driver.switchRef({ cwd, refName: "tracks-env" });
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "tracks-env");

        // Git empties a whole folder it ignores to make room for a file.
        yield* writeTextFile(cwd, "data", "a file here\n");
        yield* git(cwd, ["add", "data"]);
        yield* git(cwd, ["commit", "-m", "Data in one file"]);
        yield* driver.switchRef({ cwd, refName: initialBranch });
        yield* writeTextFile(cwd, "data/own.csv", "my own rows\n");
        const folder = yield* Effect.flip(driver.switchRef({ cwd, refName: "tracks-env" }));
        assert.include(folder.message, "Git ignores data here");
        assert.equal(NodeFS.readFileSync(`${cwd}/data/own.csv`, "utf8"), "my own rows\n");
      }),
    );

    it.effect.each(["pull", "PR refresh"])(
      "%s tells the truth on a fast-forward when the branch squashes merges",
      (step) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["checkout", "-b", "upstream"]);
          yield* writeTextFile(cwd, "README.md", "incoming");
          yield* git(cwd, ["commit", "-am", "Update"]);
          const targetCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* git(cwd, ["branch", "--set-upstream-to=upstream"]);
          yield* git(cwd, ["config", `branch.${initialBranch}.mergeOptions`, "--squash"]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          if (step === "pull") {
            const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));
            assert.include(error.detail, "did not finish");
            assert.notEqual(yield* git(cwd, ["rev-parse", "HEAD"]), targetCommit);
            assert.equal(yield* git(cwd, ["show", ":README.md"]), "incoming");
          } else {
            const refreshed = yield* driver.refreshCheckedOutBranch({ cwd, targetCommit });
            assert.isTrue(refreshed.onTarget);
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), targetCommit);
            assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
          }
        }),
    );

    it.effect("allows a fast-forward over an identical ignored file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "upstream"]);
        yield* writeTextFile(cwd, ".env", "same bytes");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Add defaults"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* git(cwd, ["branch", "--set-upstream-to=upstream"]);
        yield* writeTextFile(cwd, ".git/info/exclude", ".env\n");
        yield* writeTextFile(cwd, ".env", "same bytes");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.equal((yield* driver.pullCurrentBranch(cwd)).status, "pulled");
        assert.equal(yield* git(cwd, ["show", "HEAD:.env"]), "same bytes");
      }),
    );

    it.effect("keeps an ignored file from a pull that is the first to hear of the other one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        const elsewhere = yield* makeTmpDir();
        const { initialBranch } = yield* initPublishedRepo(cwd, remote);
        yield* git(elsewhere, ["clone", "--branch", initialBranch, remote, "."]);
        yield* writeTextFile(elsewhere, ".env", "theirs\n");
        yield* git(elsewhere, ["add", "--force", ".env"]);
        yield* git(elsewhere, ["config", "user.email", "test@test.com"]);
        yield* git(elsewhere, ["config", "user.name", "Test"]);
        yield* git(elsewhere, ["commit", "-m", "Track .env"]);
        yield* git(elsewhere, ["push"]);
        yield* writeTextFile(cwd, ".git/info/exclude", ".env\n");
        yield* writeTextFile(cwd, ".env", "my own keys\n");
        const before = yield* git(cwd, ["rev-parse", "HEAD"]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));
        assert.include(error.message, "but the pull brings a file of the same name");
        assert.equal(NodeFS.readFileSync(`${cwd}/.env`, "utf8"), "my own keys\n");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), before);

        NodeFS.rmSync(`${cwd}/.env`);
        assert.equal((yield* driver.pullCurrentBranch(cwd)).status, "pulled");
        assert.equal(NodeFS.readFileSync(`${cwd}/.env`, "utf8"), "theirs\n");
      }),
    );

    it.effect("says why a branch cannot be switched to or created", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* writeTextFile(cwd, "README.md", "theirs\n");
        yield* writeTextFile(cwd, "new.txt", "theirs\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Theirs"]);
        yield* git(cwd, ["checkout", initialBranch]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const refusal = driver.switchRef({ cwd, refName: "other" }).pipe(
          Effect.flip,
          Effect.map((error) => ("detail" in error ? error.detail : "")),
        );

        yield* writeTextFile(cwd, "README.md", "mine\n");
        assert.include(yield* refusal, "uncommitted changes to files that differ");
        yield* git(cwd, ["checkout", "README.md"]);

        yield* writeTextFile(cwd, "new.txt", "mine\n");
        assert.include(yield* refusal, "New files here have the same names");
        yield* git(cwd, ["clean", "-fd"]);

        const worktree = `${yield* makeTmpDir()}/other`;
        yield* git(cwd, ["worktree", "add", worktree, "other"]);
        assert.include(yield* refusal, "already checked out in another worktree");
        yield* git(cwd, ["worktree", "remove", worktree]);

        const taken = yield* driver
          .createRef({ cwd, refName: "other", switchRef: true })
          .pipe(Effect.flip);
        assert.include(taken.message, "A branch with this name already exists.");
        const nested = yield* driver
          .createRef({ cwd, refName: "other/part", switchRef: true })
          .pipe(Effect.flip);
        assert.include(nested.message, "cannot be created next to an existing one");
        // Git says it in other words where it keeps the branches in one database.
        const database = yield* makeTmpDir();
        yield* git(database, ["-c", "init.defaultRefFormat=reftable", "init"]);
        yield* git(database, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@test.com",
          "commit",
          "--allow-empty",
          "-m",
          "One",
        ]);
        yield* git(database, ["branch", "other"]);
        const nestedThere = yield* driver
          .createRef({ cwd: database, refName: "other/part", switchRef: true })
          .pipe(Effect.flip);
        assert.include(nestedThere.message, "cannot be created next to an existing one");

        yield* writeTextFile(cwd, "README.md", "mine\n");
        yield* git(cwd, ["commit", "-am", "Mine"]);
        yield* git(cwd, ["merge", "other"]).pipe(Effect.ignore);
        assert.include(yield* refusal, "A merge is not finished in this folder");
      }),
    );

    alone("allows pushes to run longer than the default command timeout", () =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const pushStarted = yield* Deferred.make<void>();
        const delayedPushSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (ChildProcess.isStandardCommand(command) && command.args[0] === "push") {
              yield* Deferred.succeed(pushStarted, undefined);
              yield* Effect.sleep("31 seconds");
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, delayedPushSpawner),
          Effect.provide(layerServerConfig),
        );
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);

        const pushing = yield* driver
          .pushCurrentBranch(cwd, null)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(pushStarted);
        yield* TestClock.adjust("31 seconds");
        const pushed = yield* Fiber.join(pushing);

        assert.deepInclude(pushed, {
          status: "pushed",
          setUpstream: true,
        });
      }),
    );

    alone.each(["checkout", "pull", "submodule", "add"] as const)(
      "gives %s of a large repository more than the default command timeout",
      (slow) =>
        Effect.gen(function* () {
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const started = yield* Deferred.make<void>();
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (ChildProcess.isStandardCommand(command) && command.args[0] === slow) {
                yield* Deferred.succeed(started, undefined);
                yield* Effect.sleep("31 seconds");
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, ".gitmodules", "");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "submodules"]);
          yield* initBareRepo(remote);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          yield* git(cwd, ["branch", "other"]);
          yield* writeTextFile(cwd, "large.txt", "large\n");
          const submodules: Array<{ readonly ok: boolean; readonly detail: string | null }> = [];
          const folder = yield* makeTmpDir("git-worktrees-");
          const work: Effect.Effect<unknown, GitCommandError> =
            slow === "checkout"
              ? driver.switchRef({ cwd, refName: "other" })
              : slow === "pull"
                ? driver.pullCurrentBranch(cwd)
                : slow === "add"
                  ? driver.commit(cwd, "Large", "", { stage: {} })
                  : driver.createWorktree(
                      { cwd, path: `${folder}/new`, refName: "other" },
                      {
                        progress: {
                          onSubmodulesFinished: (result) =>
                            Effect.sync(() => submodules.push(result)),
                        },
                      },
                    );
          const running = yield* work.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(started);
          yield* TestClock.adjust("31 seconds");
          yield* Fiber.join(running);
          assert.deepEqual(submodules, slow === "submodule" ? [{ ok: true, detail: null }] : []);
        }),
    );

    it.effect("finishes removing a worktree when the window that asked is gone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const worktreePath = `${yield* makeTmpDir("git-worktrees-")}/old`;
        yield* git(cwd, ["worktree", "add", "-b", "old", worktreePath]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (ChildProcess.isStandardCommand(command) && command.args.includes("remove")) {
              yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined));
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const removing = yield* driver
          .removeWorktree({ cwd, path: worktreePath })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(removing);
        yield* Deferred.succeed(gate, undefined);
        yield* Deferred.await(ended);
        assert.isFalse(NodeFS.existsSync(worktreePath));
      }),
    );

    it.effect("finishes switching the branch when the window that asked is gone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "other"]);
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "b.txt", "b\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Other"]);
        yield* git(cwd, ["checkout", "-"]);
        const gate = `${yield* makeTmpDir("git-gate-")}/open`;
        yield* git(cwd, [
          "config",
          "filter.slow.smudge",
          `while [ ! -e '${gate}' ]; do sleep 0.05; done; cat`,
        ]);
        yield* writeTextFile(cwd, ".git/info/attributes", "* filter=slow\n");

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const started = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (ChildProcess.isStandardCommand(command) && command.args[0] === "checkout") {
              yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined));
              yield* Deferred.succeed(started, undefined);
            }
            return handle;
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const switching = yield* driver
          .switchRef({ cwd, refName: "other" })
          .pipe(TestClock.withLive, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(switching);
        yield* Effect.sync(() => NodeFS.writeFileSync(gate, ""));
        yield* Deferred.await(ended);

        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "other");
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect(
      "pushes upstream branches to the remote branch name, not the upstream shorthand",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* initBareRepo(remote);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "main",
            upstreamBranch: "origin/main",
            setUpstream: false,
          });
          assert.equal(
            yield* git(remote, ["log", "-1", "--pretty=%s", "main"]),
            "Add upstream update",
          );
          const badBranch = yield* driver.execute({
            operation: "GitVcsDriver.test.showBadRemoteBranch",
            cwd: remote,
            args: ["show-ref", "--verify", "--quiet", "refs/heads/origin/main"],
            allowNonZeroExit: true,
            timeoutMs: 10_000,
          });
          assert.notEqual(badBranch.exitCode, 0);
        }),
    );

    it.effect.each(["always", "remote", "local", "never"])(
      "respects branch.autoSetupRebase=%s on a first push from a single-branch clone",
      (setting) =>
        Effect.gen(function* () {
          const source = yield* makeTmpDir();
          yield* initRepoWithCommit(source);
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["clone", "--single-branch", source, "."]);
          yield* git(cwd, ["switch", "--no-track", "-c", "topic"]);
          yield* git(cwd, ["config", "branch.autoSetupRebase", setting]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const tip = yield* git(cwd, ["rev-parse", "HEAD"]);

          const pushed = yield* driver.pushCurrentBranch(cwd, null, { commitSha: tip });
          assert.isTrue(pushed.setUpstream);
          assert.equal(yield* git(source, ["rev-parse", "topic"]), tip);
          assert.equal(yield* driver.readConfigValue(cwd, "branch.topic.remote"), "origin");
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.topic.merge"),
            "refs/heads/topic",
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.topic.rebase"),
            setting === "always" || setting === "remote" ? "true" : null,
          );
        }),
    );

    it.effect("Undo checks a push that a single-branch clone never recorded", () =>
      Effect.gen(function* () {
        const source = yield* makeTmpDir();
        yield* initRepoWithCommit(source);
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["clone", "--single-branch", source, "."]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Published elsewhere"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const tip = yield* git(cwd, ["rev-parse", "HEAD"]);
        // Another computer publishes it. This checkout never gets origin/topic.
        yield* git(source, ["fetch", cwd, "refs/heads/topic:refs/heads/topic"]);
        const attempt = yield* Effect.exit(driver.undoCommit({ cwd }));
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), tip);
        assert.equal(attempt._tag, "Failure");
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Only here"]);
        yield* git(cwd, ["remote", "set-url", "origin", `${source}/unreachable`]);
        const refused = yield* Effect.flip(driver.undoCommit({ cwd }));
        assert.include(refused.detail, "Could not verify");
        yield* git(cwd, ["remote", "set-url", "origin", source]);
        assert.equal((yield* driver.undoCommit({ cwd })).message, "Only here");
      }),
    );

    it.effect("knows what was pushed from a clone that tracks one branch only", () =>
      Effect.gen(function* () {
        const source = yield* makeTmpDir();
        yield* initRepoWithCommit(source);
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["clone", "--single-branch", source, "."]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["switch", "--no-track", "-c", "topic"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const ahead = Effect.gen(function* () {
          const local = yield* driver.statusDetails(cwd);
          const remote = yield* driver.statusDetailsRemote(cwd);
          assert.equal(remote.aheadCount, local.aheadCount);
          assert.equal(remote.aheadOfDefaultCount, local.aheadOfDefaultCount);
          return [local.aheadCount, local.aheadOfDefaultCount];
        });
        yield* git(cwd, ["commit", "--allow-empty", "-m", "One"]);
        assert.deepEqual(yield* ahead, [1, 1]);
        yield* driver.pushCurrentBranch(cwd, null);
        assert.deepEqual(yield* ahead, [0, 1]);
        const refused = yield* Effect.flip(driver.undoCommit({ cwd }));
        assert.include(refused.message, "already on the remote");

        yield* git(cwd, ["commit", "--allow-empty", "-m", "Two"]);
        assert.deepEqual(yield* ahead, [1, 2]);
        yield* driver.pushCurrentBranch(cwd, null);
        assert.deepEqual(yield* ahead, [0, 2]);
        assert.equal(
          yield* git(source, ["rev-parse", "topic"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect("publishes a branch tracking its base under its own name, not the base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["checkout", "-b", "dev"]);
        yield* git(cwd, ["push", "-u", "origin", "dev"]);
        const devSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature/x", "origin/dev"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add feature", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "feature/x",
          upstreamBranch: "origin/feature/x",
          setUpstream: true,
        });
        assert.equal(yield* git(remote, ["log", "-1", "--pretty=%s", "feature/x"]), "Add feature");
        assert.equal(yield* git(remote, ["rev-parse", "dev"]), devSha);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
          "origin/feature/x",
        );
        assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/x.gh-merge-base"), "dev");
      }),
    );

    it.effect("keeps a recorded merge base when publishing a tracked branch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/y", "origin/main"]);
        yield* git(cwd, ["config", "branch.feature/y.gh-merge-base", "release/v2"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add feature", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "feature/y",
          upstreamBranch: "origin/feature/y",
          setUpstream: true,
        });
        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/y.gh-merge-base"),
          "release/v2",
        );
      }),
    );

    it.effect("still pushes a git-mangled tracking alias to its upstream head", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* initBareRepo(remote);
        yield* git(cwd, ["remote", "add", "my-org/upstream", remote]);
        yield* git(cwd, ["push", "my-org/upstream", "main:effect-atom"]);
        yield* git(cwd, ["fetch", "my-org/upstream"]);
        // `checkout --track my-org/upstream/effect-atom` cannot name the local
        // branch `effect-atom`, so git keeps `upstream/effect-atom`. Its
        // upstream is still its published head.
        yield* git(cwd, ["checkout", "--track", "my-org/upstream/effect-atom"]);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "upstream/effect-atom",
        );
        yield* writeTextFile(cwd, "alias.txt", "alias\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add alias update", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "upstream/effect-atom",
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: false,
        });
        assert.equal(
          yield* git(remote, ["log", "-1", "--pretty=%s", "effect-atom"]),
          "Add alias update",
        );
      }),
    );

    // The names SSHCode gives a fork's pull request: in a folder of its own, and in the project's.
    it.effect.each([
      { branch: "t3code/pr-7/release/1-0", remoteName: "someone", head: "release/1.0" },
      { branch: "someone/main", remoteName: "someone", head: "main" },
      { branch: "someone/main", remoteName: "fork", head: "main" },
    ])("pushes a fork's pull request opened as $branch back to $remoteName", (opened) =>
      Effect.gen(function* () {
        const { branch, remoteName, head } = opened;
        const cwd = yield* makeTmpDir();
        const project = yield* makeTmpDir("git-project-");
        const fork = yield* makeTmpDir("git-fork-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* initBareRepo(project);
        yield* initBareRepo(fork);
        yield* git(cwd, ["remote", "add", "origin", project]);
        const forkUrl = "https://github.com/someone/project.git";
        yield* git(cwd, ["remote", "add", remoteName, forkUrl]);
        yield* git(cwd, ["config", `url.${fork}.insteadOf`, forkUrl]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["push", remoteName, `main:refs/heads/${head}`]);
        const projectBefore = yield* git(project, ["for-each-ref"]);
        yield* git(cwd, ["checkout", "-b", branch, "main"]);
        yield* driver.setBranchUpstream({
          cwd,
          branch,
          remoteName,
          remoteBranch: head,
        });
        yield* writeTextFile(cwd, "fix.txt", "fix\n");
        yield* driver.commit(cwd, "Fix the pull request", "", { stage: {} });

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.equal(yield* git(project, ["for-each-ref"]), projectBefore);
        assert.equal(yield* git(fork, ["log", "-1", "--pretty=%s", head]), "Fix the pull request");
        assert.deepInclude(pushed, {
          status: "pushed",
          branch,
          upstreamBranch: `${remoteName}/${head}`,
          setUpstream: false,
        });
      }),
    );

    it.effect("in the clone of one's own fork, pushes its pull request back to its branch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir("git-fork-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* initBareRepo(fork);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["push", "origin", "main", "main:refs/heads/Fix/1.0"]);
        const branch = "t3code/pr-7/fix/1-0";
        yield* git(cwd, ["checkout", "-b", branch, "--track", "origin/Fix/1.0"]);
        yield* writeTextFile(cwd, "fix.txt", "fix\n");
        yield* driver.commit(cwd, "Fix the pull request", "", { stage: {} });

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.equal(
          yield* git(fork, ["log", "-1", "--pretty=%s", "Fix/1.0"]),
          "Fix the pull request",
        );
        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/Fix/1.0" });
      }),
    );

    it.effect(
      "in the clone of one's own fork, pushes a pull request from its main back there",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fork = yield* makeTmpDir("git-fork-");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(fork, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", fork]);
          yield* git(cwd, ["push", "origin", "main"]);
          const branch = "t3code/pr-7/main";
          yield* git(cwd, ["checkout", "-b", branch]);
          yield* driver.setBranchUpstream({
            cwd,
            branch,
            remoteName: "origin",
            remoteBranch: "main",
          });
          yield* writeTextFile(cwd, "fix.txt", "fix\n");
          yield* driver.commit(cwd, "Fix the pull request", "", { stage: {} });

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.equal(
            yield* git(fork, ["log", "-1", "--pretty=%s", "main"]),
            "Fix the pull request",
          );
          assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/main" });
        }),
    );

    it.effect("pushes a branch that was published under a longer name back to that name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const project = yield* makeTmpDir("git-project-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(project, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", project]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        yield* git(cwd, ["checkout", "-b", "patch-1"]);
        yield* git(cwd, ["push", "-u", "origin", "patch-1:me/patch-1"]);
        yield* writeTextFile(cwd, "fix.txt", "fix\n");
        yield* driver.commit(cwd, "Second try", "", { stage: {} });

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/me/patch-1" });
        assert.equal(yield* git(project, ["log", "-1", "--pretty=%s", "me/patch-1"]), "Second try");
        assert.equal(yield* git(project, ["branch", "--list", "patch-1"]), "");

        // Unless that name is the branch this one was cut from.
        yield* git(cwd, ["config", "branch.patch-1.gh-merge-base", "me/patch-1"]);
        yield* writeTextFile(cwd, "fix.txt", "fix again\n");
        yield* driver.commit(cwd, "On top", "", { stage: {} });
        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
          upstreamBranch: "origin/patch-1",
        });
      }),
    );

    it.effect.each(["origin/main", "alice/main", "t3code/pr-7/experiment", "t3code/pr-7/main"])(
      "never pushes a branch named %s cut from origin/main onto origin/main",
      (branch) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const project = yield* makeTmpDir("git-project-");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* initBareRepo(project);
          const originUrl = "https://github.com/alice/project.git";
          yield* git(cwd, ["remote", "add", "origin", originUrl]);
          yield* git(cwd, ["config", `url.${project}.insteadOf`, originUrl]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          const mainBefore = (yield* git(project, ["rev-parse", "refs/heads/main"])).trim();
          yield* git(cwd, ["checkout", "-b", branch, "--track", "origin/main"]);
          yield* writeTextFile(cwd, "work.txt", "work\n");
          yield* driver.commit(cwd, "Feature work", "", { stage: {} });

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.equal((yield* git(project, ["rev-parse", "refs/heads/main"])).trim(), mainBefore);
          assert.equal(yield* git(project, ["log", "-1", "--pretty=%s", branch]), "Feature work");
          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: `origin/${branch}`,
            setUpstream: true,
          });
        }),
    );

    it.effect("pushes to the requested remote instead of the primary remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const originRemote = yield* makeTmpDir("git-origin-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* initBareRepo(originRemote);
        yield* initBareRepo(publishRemote);
        yield* git(cwd, ["remote", "add", "origin", originRemote]);
        yield* git(cwd, ["remote", "add", "origin-1", publishRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: "origin-1" });

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "main",
          upstreamBranch: "origin-1/main",
          setUpstream: true,
        });
        assert.equal(
          yield* git(publishRemote, ["log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        const originMain = yield* driver.execute({
          operation: "GitVcsDriver.test.originMainMissing",
          cwd: originRemote,
          args: ["show-ref", "--verify", "--quiet", "refs/heads/main"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(originMain.exitCode, 0);
      }),
    );

    it.effect(
      "pushes to branch.<name>.pushRemote and remote.pushDefault instead of upstream remote",
      () =>
        Effect.gen(function* () {
          for (const configKey of ["remote.pushDefault", "branch.main.pushRemote"] as const) {
            const cwd = yield* makeTmpDir();
            const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
            const forkRemote = yield* makeTmpDir("git-fork-remote-");
            yield* initRepoWithCommit(cwd);
            const driver = yield* GitVcsDriver.GitVcsDriver;
            yield* git(cwd, ["branch", "-M", "main"]);
            yield* initBareRepo(upstreamRemote);
            yield* initBareRepo(forkRemote);
            yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
            yield* git(cwd, ["remote", "add", "fork", forkRemote]);
            yield* git(cwd, ["push", "-u", "upstream", "main"]);
            const upstreamBefore = (yield* git(upstreamRemote, [
              "rev-parse",
              "refs/heads/main",
            ])).trim();

            yield* git(cwd, ["config", configKey, "fork"]);
            yield* writeTextFile(cwd, "work.txt", "fork work\n");
            yield* driver.commit(cwd, "Fork commit", "", { stage: {} });

            const pushed = yield* driver.pushCurrentBranch(cwd, null);

            assert.deepInclude(pushed, {
              status: "pushed",
              branch: "main",
              upstreamBranch: "fork/main",
              setUpstream: false,
            });
            assert.equal(
              yield* git(forkRemote, ["log", "-1", "--pretty=%s", "main"]),
              "Fork commit",
            );
            assert.equal(
              (yield* git(upstreamRemote, ["rev-parse", "refs/heads/main"])).trim(),
              upstreamBefore,
            );
          }

          // A remote name starting with a dash must not be parsed as a git push option.
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const flagResult = yield* driver
            .pushCurrentBranch(cwd, null, { remoteName: "--delete" })
            .pipe(Effect.flip);
          assert.notInclude(flagResult.detail, "unknown option");
        }),
    );
  });
});

describe("Windows long path configuration", () => {
  const readGitConfig = Effect.fn("readGitConfig")(function* (
    platform: NodeJS.Platform,
    key: string,
  ) {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
    );
    return yield* Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir("git-longpath-test-");
      const result = yield* driver.execute({
        operation: "GitVcsDriverTest.readGitConfig",
        cwd,
        args: ["config", "--get", key],
        // Replaces the suite's own core.longpaths=true so it cannot mask a
        // missing injection. Entry 2 sits past the count and must stay unread.
        env: {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "user.name",
          GIT_CONFIG_VALUE_0: "inherited-name",
          GIT_CONFIG_KEY_1: "core.longpaths",
          GIT_CONFIG_VALUE_1: "false",
          GIT_CONFIG_KEY_2: "user.name",
          GIT_CONFIG_VALUE_2: "outside-count",
        },
      });
      return result.stdout.trim();
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("enables long paths for every Git command on Windows", () =>
    Effect.gen(function* () {
      assert.equal(yield* readGitConfig("win32", "core.longpaths"), "true");
      assert.equal(yield* readGitConfig("win32", "user.name"), "inherited-name");
    }),
  );

  it.effect("leaves Git config untouched on other platforms", () =>
    Effect.gen(function* () {
      assert.equal(yield* readGitConfig("linux", "core.longpaths"), "false");
      assert.equal(yield* readGitConfig("linux", "user.name"), "inherited-name");
    }),
  );

  it("extends an inherited count spelled in a different case", () => {
    // Two spellings collapse to one on spawn (the uppercase one wins), so the
    // count must be bumped under the spelling that is already there.
    assert.deepStrictEqual(windowsLongPathConfigEnv("win32", { git_config_count: "2" }), {
      git_config_count: "3",
      GIT_CONFIG_KEY_2: "core.longpaths",
      GIT_CONFIG_VALUE_2: "true",
    });
  });

  it("appends after inherited entries, parsing the count as Git does", () => {
    for (const [count, next] of [
      [undefined, 0],
      ["", 0],
      ["0", 0],
      ["-0", 0],
      ["2", 2],
      [" 2", 2],
      ["+2", 2],
      ["02", 2],
    ] as const) {
      assert.deepStrictEqual(
        windowsLongPathConfigEnv("win32", count === undefined ? {} : { GIT_CONFIG_COUNT: count }),
        {
          GIT_CONFIG_COUNT: String(next + 1),
          [`GIT_CONFIG_KEY_${next}`]: "core.longpaths",
          [`GIT_CONFIG_VALUE_${next}`]: "true",
        },
        `GIT_CONFIG_COUNT=${JSON.stringify(count)}`,
      );
    }
  });

  it("leaves a count Git would reject for Git to report", () => {
    for (const count of ["nope", "2x", "-1", "1.5", "  ", "1 "]) {
      assert.deepStrictEqual(
        windowsLongPathConfigEnv("win32", { GIT_CONFIG_COUNT: count }),
        {},
        `GIT_CONFIG_COUNT=${JSON.stringify(count)}`,
      );
    }
  });
});

it.effect.each(["on a branch", "detached", "unborn"] as const)(
  "reads only the repository root for review requests that ignore the branch when %s",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const discoveries = () => {
          const commands = spawnedArgs.filter(
            (args) =>
              args.includes("--show-toplevel") ||
              args.includes("--git-common-dir") ||
              (args.includes("symbolic-ref") && args.includes("HEAD")),
          );
          spawnedArgs.length = 0;
          return commands.length;
        };
        const cwd = yield* makeTmpDir();
        if (state === "unborn") {
          yield* git(cwd, ["init", "-b", "main"]);
        } else {
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "committed.txt", "committed\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "add file"]);
          if (state === "detached") yield* git(cwd, ["checkout", "--detach"]);
        }
        yield* writeTextFile(cwd, "new.txt", "new\n");
        spawnedArgs.length = 0;

        const workingTree = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "new.txt", previousPath: null, sourceKind: "working-tree" },
        });
        assert.equal(discoveries(), 1);
        assert.deepStrictEqual(
          workingTree.sources
            .find((source) => source.kind === "working-tree")!
            .files!.map((file) => file.path),
          ["new.txt"],
        );

        const general = yield* driver.getReviewDiffPreview({ cwd });
        assert.equal(discoveries(), 3);
        assert.equal(
          general.sources.find((source) => source.kind === "branch-range")!.headRef,
          state === "detached" ? "HEAD" : yield* git(cwd, ["branch", "--show-current"]),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("GitVcsDriver status index refresh", (one) => {
  const it = sideBySide(one);
  const alone = one.effect;

  it.effect("a timestamp change alone does not put a binary file in Uncommitted", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const fs = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "asset.bin", "\0ab");
      yield* git(cwd, ["add", "asset.bin"]);
      yield* git(cwd, ["commit", "-m", "add binary"]);
      yield* fs.utimes(`${cwd}/asset.bin`, 1_000_000_000, 1_000_000_000);
      assert.deepStrictEqual((yield* driver.statusDetailsLocal(cwd)).workingTree.files, []);

      yield* writeTextFile(cwd, "asset.bin", "\0cd");
      assert.deepStrictEqual((yield* driver.statusDetailsLocal(cwd)).workingTree.files, [
        { path: "asset.bin", insertions: 0, deletions: 0 },
      ]);
    }),
  );

  it.effect("a status refresh cleans an unchanged file only once", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const fs = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .git/filter-runs; cat"]);
      yield* writeTextFile(cwd, ".gitattributes", "tracked.txt filter=probe\n");
      yield* writeTextFile(cwd, "tracked.txt", "unchanged\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add filtered file"]);
      yield* fs.utimes(`${cwd}/tracked.txt`, 1_000_000_000, 1_000_000_000);
      yield* writeTextFile(cwd, ".git/filter-runs", "");
      yield* writeTextFile(cwd, "README.md", "changed\n");
      const status = yield* driver.statusDetailsLocal(cwd);
      assert.deepStrictEqual(
        status.workingTree.files.map((file) => file.path),
        ["README.md"],
      );
      assert.equal(yield* fs.readFileString(`${cwd}/.git/filter-runs`), "clean\n");
    }),
  );

  it.effect("a status refresh never writes a submodule's index", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const child = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* initRepoWithCommit(child);
      yield* git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", child, "nested"]);
      yield* git(cwd, ["commit", "-m", "add submodule"]);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.utimes(`${cwd}/nested/README.md`, 1_000_000_000, 1_000_000_000);
      const index = `${cwd}/.git/modules/nested/index`;
      const before = yield* fs.readFile(index);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      // Status covers the whole checkout even for a project rooted in a sibling folder.
      yield* fs.makeDirectory(`${cwd}/project`);
      assert.isFalse((yield* driver.statusDetailsLocal(`${cwd}/project`)).hasWorkingTreeChanges);
      assert.deepStrictEqual(yield* fs.readFile(index), before);
    }),
  );

  it.effect("keeps line counts for a submodule update that status hides", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const child = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* initRepoWithCommit(child);
      yield* git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", child, "nested"]);
      yield* git(cwd, ["commit", "-m", "add submodule"]);
      yield* git(cwd, ["config", "diff.ignoreSubmodules", "all"]);
      yield* writeTextFile(cwd, "nested/README.md", "changed\n");
      yield* git(`${cwd}/nested`, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-am",
        "edit",
      ]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const status = yield* driver.statusDetailsLocal(cwd);
      assert.deepInclude(status.workingTree.files, { path: "nested", insertions: 1, deletions: 1 });
    }),
  );

  it.effect("saves stale index stats and leaves byte-identical refreshes alone", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeTextFile(cwd, "tracked.txt", "same content\n");
      yield* git(cwd, ["add", "tracked.txt"]);
      yield* git(cwd, ["commit", "-m", "add tracked file"]);
      yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
      assert.include(yield* git(cwd, ["diff-files", "--name-only"]), "tracked.txt");

      yield* driver.statusDetailsLocal(cwd);

      assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");
      const indexPath = path.join(cwd, ".git", "index");
      // Git rewrites an index with racily clean entries even if the refreshed bytes match.
      yield* fileSystem.utimes(indexPath, 1_000_000_000, 1_000_000_000);
      const before = NodeFS.statSync(indexPath, { bigint: true });
      yield* driver.statusDetailsLocal(cwd);
      const after = NodeFS.statSync(indexPath, { bigint: true });
      assert.strictEqual(after.mtimeNs, before.mtimeNs);
      assert.strictEqual(after.ino, before.ino);
      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(path.join(cwd, ".git"))).filter((name) =>
          name.startsWith("index."),
        ),
        [],
      );
    }),
  );

  it.effect("removes a Git lock left behind on its private refresh copy", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const fs = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      // Simulate a Git process that leaves its own lock behind, without killing a process.
      yield* writeTextFile(
        cwd,
        ".git/hooks/post-index-change",
        [
          "#!/bin/sh",
          'case "$GIT_INDEX_FILE" in',
          '  *.t3-refresh-*) touch "$GIT_INDEX_FILE.lock" && touch .git/left-lock ;;',
          "esac",
        ].join("\n"),
      );
      yield* fs.chmod(`${cwd}/.git/hooks/post-index-change`, 0o755);
      yield* fs.utimes(`${cwd}/README.md`, 1_000_000_000, 1_000_000_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.isTrue(yield* fs.exists(`${cwd}/.git/left-lock`));
      assert.deepEqual(
        (yield* fs.readDirectory(`${cwd}/.git`)).filter((name) =>
          name.startsWith("index.t3-refresh-"),
        ),
        [],
      );
    }),
  );

  alone("removes the copies a killed server left, not those in use", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* writeTextFile(cwd, ".git/index.t3-refresh-1-1", "left behind");
      const copies = fileSystem
        .readDirectory(`${cwd}/.git`)
        .pipe(Effect.map((names) => names.filter((name) => name.startsWith("index."))));
      const { ctimeMs } = NodeFS.statSync(`${cwd}/.git/index.t3-refresh-1-1`);

      yield* TestClock.setTime(ctimeMs + 60_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.deepStrictEqual(yield* copies, ["index.t3-refresh-1-1"]);

      yield* TestClock.setTime(ctimeMs + 11 * 60_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.deepStrictEqual(yield* copies, []);
    }),
  );

  it.effect("keeps the real index's shared index when it saves an index refresh", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeTextFile(cwd, "tracked.txt", "same content\n");
      yield* git(cwd, ["add", "tracked.txt"]);
      yield* git(cwd, ["commit", "-m", "add tracked file"]);
      yield* git(cwd, ["config", "core.splitIndex", "true"]);
      yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
      yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
      yield* git(cwd, ["update-index", "--split-index"]);
      const sharedIndexes = Effect.map(fileSystem.readDirectory(path.join(cwd, ".git")), (names) =>
        names.filter((name) => name.startsWith("sharedindex.")),
      );
      const before = yield* sharedIndexes;
      for (const name of ["README.md", "tracked.txt"]) {
        yield* fileSystem.utimes(path.join(cwd, name), 1_000_000_000, 1_000_000_000);
      }

      yield* driver.statusDetailsLocal(cwd);

      const after = yield* sharedIndexes;
      for (const name of before) assert.include(after, name);
    }),
  );

  it.effect("keeps the untracked cache when it saves an index refresh", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const indexPath = path.join(cwd, ".git", "index");
      yield* writeTextFile(cwd, "tracked.txt", "same content\n");
      yield* git(cwd, ["add", "tracked.txt"]);
      yield* git(cwd, ["commit", "-m", "add tracked file"]);
      yield* git(cwd, ["config", "core.untrackedCache", "true"]);
      yield* writeTextFile(cwd, "untracked.txt", "new\n");
      yield* git(cwd, ["status"], { GIT_OPTIONAL_LOCKS: "1" });
      yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
      assert.include(Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"), "UNTR");

      yield* driver.statusDetailsLocal(cwd);

      assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");
      assert.include(Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"), "UNTR");
    }),
  );

  // Simulate a build changing its own output while the review reads it.
  const makeDriverChangingAfterRead = (
    edit: Effect.Effect<void, PlatformError.PlatformError>,
    matches = (args: string[]) => args.includes("ls-files") && args.includes("--others"),
  ) =>
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      // The driver asks for the exit code twice, and a file written again is empty for a moment.
      const change = yield* Effect.cached(edit);
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          if (!matches(args)) return handle;
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(Effect.ensuring(change.pipe(Effect.orDie))),
          });
        }),
      );
      return yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    });

  it.effect.each([false, true])(
    "a save inside a submodule after status belongs to the next refresh (parent edited: %s)",
    (edited) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const child = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* initRepoWithCommit(child);
          yield* git(cwd, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            child,
            "nested",
          ]);
          yield* git(cwd, ["commit", "-m", "add submodule"]);
          const fs = yield* FileSystem.FileSystem;
          const driver = yield* makeDriverChangingAfterRead(
            fs.writeFileString(`${cwd}/nested/README.md`, "saved after status\n"),
            (args) => args.includes("status"),
          );
          if (edited) yield* writeTextFile(cwd, "README.md", "already changed\n");
          const first = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.equal(first.hasWorkingTreeChanges, edited);
          assert.deepStrictEqual(
            first.workingTree.files,
            edited ? [{ path: "README.md", insertions: 1, deletions: 1 }] : [],
          );
          assert.equal(first.branchChanges?.files, edited ? 1 : 0);

          yield* writeTextFile(cwd, "README.md", "changed here too\n");
          const next = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.isTrue(next.hasWorkingTreeChanges);
          assert.equal(next.branchChanges?.files, 2);
          assert.deepInclude(next.workingTree.files, {
            path: "nested",
            insertions: 0,
            deletions: 0,
          });
          assert.deepInclude(next.workingTree.files, {
            path: "README.md",
            insertions: 1,
            deletions: 1,
          });
          yield* git(`${cwd}/nested`, [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-am",
            "edit",
          ]);
          assert.deepInclude((yield* driver.statusDetailsLocal(cwd)).workingTree.files, {
            path: "nested",
            insertions: 1,
            deletions: 1,
          });
          yield* git(cwd, ["config", "--file", ".gitmodules", "submodule.nested.ignore", "all"]);
          assert.notInclude(
            (yield* driver.statusDetailsLocal(cwd)).workingTree.files.map((file) => file.path),
            "nested",
          );
        }),
      ),
  );

  it.effect("keeps a file staged while status is refreshing its private index", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.utimes(`${cwd}/README.md`, 1_000_000_000, 1_000_000_000);
        yield* writeTextFile(cwd, "new.txt", "staged during refresh\n");
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        const driver = yield* makeDriverChangingAfterRead(
          git(cwd, ["add", "new.txt"]).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
            Effect.asVoid,
            Effect.orDie,
          ),
          (args) => args.includes("status"),
        );
        yield* driver.statusDetailsLocal(cwd);
        assert.equal(yield* git(cwd, ["show", ":new.txt"]), "staged during refresh");
      }),
    ),
  );

  it.effect.each([false, true])(
    "a save after a clean tracked status belongs to the next refresh (untracked file: %s)",
    (untracked) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(cwd, ["checkout", "-b", "feature/clean"]);
          if (untracked) yield* writeTextFile(cwd, "new.txt", "untracked\n");
          const fs = yield* FileSystem.FileSystem;
          const driver = yield* makeDriverChangingAfterRead(
            fs.writeFileString(`${cwd}/README.md`, "saved after status\n"),
            (args) => args.includes("status"),
          );
          const first = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.equal(first.hasWorkingTreeChanges, untracked);
          assert.deepStrictEqual(
            first.workingTree.files,
            untracked ? [{ path: "new.txt", insertions: 0, deletions: 0 }] : [],
          );
          if (!untracked) assert.equal(first.branchChanges?.files, 0);
          const next = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.isTrue(next.hasWorkingTreeChanges);
          assert.equal(next.branchChanges?.files, untracked ? 2 : 1);
          assert.deepInclude(next.workingTree.files, {
            path: "README.md",
            insertions: 1,
            deletions: 1,
          });
        }),
      ),
  );

  it.effect.each([false, true])(
    "keeps the patch and counts together across a second save (single file: %s)",
    (single) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const file = {
            path: "README.md",
            previousPath: null,
            sourceKind: "working-tree" as const,
          };
          const lines = single ? 30_000 : 4_000;
          yield* writeTextFile(
            cwd,
            file.path,
            "First save with a long line of changed text\n".repeat(lines),
          );
          const fs = yield* FileSystem.FileSystem;
          const driver = yield* makeDriverChangingAfterRead(
            fs.writeFileString(`${cwd}/${file.path}`, "Second save\n"),
            (args) => args.includes("--numstat"),
          );

          const preview = yield* driver.getReviewDiffPreview({ cwd, ...(single ? { file } : {}) });
          const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.equal(dirty.files?.[0]?.additions, lines);
          assert.include(dirty.diff, "+First save");
          assert.isTrue(dirty.truncated);
          assert.equal(dirty.diff.length, single ? 1024 * 1024 : 120_000);
        }),
      ),
  );

  it.effect("keeps the review working when an untracked file vanishes after it is listed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "screenshot.png", "short-lived\n");
        const driver = yield* makeDriverChangingAfterRead(
          fileSystem.remove(path.join(cwd, "screenshot.png"), { force: true }),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff ?? "", "+# tracked change");
        assert.isFalse(source?.truncated);
      }),
    ),
  );

  // A database a container keeps in the project belongs to another user, for example.
  it.effect("shows the other changes when a new file may not be read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "new.txt", "new file\n");
        yield* writeTextFile(cwd, "locked.key", "not for this user\n");
        yield* fileSystem.chmod(path.join(cwd, "locked.key"), 0o000);
        yield* fileSystem.symlink("nowhere", path.join(cwd, "dangling"));
        yield* fileSystem.symlink("locked.key", path.join(cwd, "link"));
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });

        for (const source of preview.sources) {
          assert.include(source.diff, "+# tracked change");
          assert.sameMembers(
            (source.files ?? []).map((file) => file.path),
            ["README.md", "new.txt", "dangling", "link"],
          );
        }
      }),
    ),
  );

  it.effect("marks the review incomplete when a listed untracked file becomes ignored", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "build.log", "output\n");
        const driver = yield* makeDriverChangingAfterRead(
          fileSystem.writeFileString(path.join(cwd, ".gitignore"), "build.log\n"),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff ?? "", "+# tracked change");
        assert.isTrue(source?.truncated);
      }),
    ),
  );
});
