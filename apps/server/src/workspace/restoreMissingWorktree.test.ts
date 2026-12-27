import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, type Project, type VcsCreateWorktreeInput } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { layerThreadWorktreeRestore, ThreadWorktreeRestore } from "./restoreMissingWorktree.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "worktree-send-" }),
  ServerSettings.layerTest(),
).pipe(Layer.provideMerge(NodeServices.layer));

const fixture = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* fs.makeTempDirectoryScoped({ prefix: "checkout-source-" });
  const worktreePath = path.join(config.worktreesDir, "project", "feature");
  yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
  const thread = {
    id: ThreadId.make("thread:restore"),
    projectId: ProjectId.make("project:restore"),
    branch: "feature",
    worktreePath,
  };
  const exists = vi.fn(fs.exists);
  const createWorktree = vi.fn((input: VcsCreateWorktreeInput) =>
    fs
      .makeDirectory(input.path!, { recursive: true })
      .pipe(
        Effect.andThen(fs.writeFileString(path.join(input.path!, ".git"), "gitdir: checkout")),
        Effect.as({ worktree: { path: input.path!, refName: input.refName } }),
        Effect.orDie,
      ),
  );
  const dependencies = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, { ...fs, exists }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      pruneWorktrees: () => Effect.void,
      createWorktree,
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeed(Option.some({ workspaceRoot: repo } as Project)),
    }),
  );
  const context = yield* Layer.build(layerThreadWorktreeRestore.pipe(Layer.provide(dependencies)));
  const { restore } = Context.get(context, ThreadWorktreeRestore);
  return { fs, path, config, repo, thread, restore, createWorktree, exists, dependencies };
});

it.effect(
  "checks a missing checkout under its lease and restores it once for concurrent sends",
  () =>
    Effect.gen(function* () {
      const { thread, restore, createWorktree, exists, repo } = yield* fixture;
      const first = yield* withWorkspaceLease(
        thread.worktreePath,
        Effect.gen(function* () {
          const pending = yield* restore(thread).pipe(Effect.forkChild({ startImmediately: true }));
          assert.lengthOf(exists.mock.calls, 0);
          return pending;
        }),
      );
      yield* restore(thread);
      yield* Fiber.join(first);
      assert.deepEqual(createWorktree.mock.calls, [
        [
          {
            cwd: repo,
            path: thread.worktreePath,
            refName: thread.branch,
          },
        ],
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect("recreates only an empty managed checkout in place", () =>
  Effect.gen(function* () {
    const { fs, path, thread, restore, createWorktree, repo } = yield* fixture;
    const root = thread.worktreePath;
    const alias = root + "-alias";
    yield* fs.makeDirectory(root);
    yield* fs.symlink(root, alias);
    yield* restore({ ...thread, worktreePath: alias });
    yield* restore({ ...thread, worktreePath: repo });
    assert.isEmpty(createWorktree.mock.calls);
    yield* restore(thread);
    assert.lengthOf(createWorktree.mock.calls, 1);
    yield* restore(thread);
    assert.lengthOf(createWorktree.mock.calls, 1);
    assert.isTrue(yield* fs.exists(path.join(root, ".git")));
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect.each(["node_modules", ".next", "notes", ".git"])(
  "does not touch a managed folder containing only %s",
  (name) =>
    Effect.gen(function* () {
      const { fs, path, thread, restore, createWorktree } = yield* fixture;
      const folder = path.join(thread.worktreePath, name);
      yield* fs.makeDirectory(folder, { recursive: true });
      const file = path.join(folder, "local");
      yield* fs.writeFileString(file, "keep");
      yield* restore(thread);
      assert.isEmpty(createWorktree.mock.calls);
      assert.equal(yield* fs.readFileString(file), "keep");
    }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect(
  "a chat send cannot recreate a checkout outside the managed trees, including via a symlink",
  () =>
    Effect.gen(function* () {
      const { fs, path, config, repo, thread, restore, createWorktree } = yield* fixture;
      const alias = path.join(config.worktreesDir, "other");
      yield* fs.symlink(repo, alias);
      yield* restore({ ...thread, worktreePath: path.join(repo, "missing") });
      yield* restore({ ...thread, worktreePath: path.join(alias, "missing") });
      yield* restore({ ...thread, branch: null });
      assert.isEmpty(createWorktree.mock.calls);
    }).pipe(Effect.provide(layer), Effect.scoped),
);

const gitLayer = GitVcsDriver.layer.pipe(Layer.provideMerge(layer));

/** A repository with two chats' checkouts in one folder, as on a drive of their own. */
const checkoutsOnDrive = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "checkouts-" }));
  const repo = path.join(base, "repo");
  const drive = path.join(config.worktreesDir, "drive");
  const run = (cwd: string, ...args: string[]) =>
    git.execute({ operation: "test", cwd, args }).pipe(Effect.map(({ stdout }) => stdout));
  yield* fs.makeDirectory(repo);
  yield* fs.makeDirectory(drive, { recursive: true });
  yield* run(repo, "init", "--initial-branch=main");
  yield* fs.writeFileString(path.join(repo, "a.txt"), "a\n");
  yield* run(repo, "add", ".");
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  yield* run(repo, ...identity, "commit", "--message", "first");
  const chat = (name: string) => ({
    id: ThreadId.make(`thread:${name}`),
    projectId: ProjectId.make("project:restore"),
    branch: name,
    worktreePath: path.join(drive, name),
  });
  const [first, second] = [chat("first"), chat("second")];
  for (const { branch, worktreePath } of [first, second]) {
    yield* run(repo, "worktree", "add", "-b", branch, worktreePath);
    yield* fs.writeFileString(path.join(worktreePath, "a.txt"), `work of ${branch}\n`);
  }
  const context = yield* Layer.build(
    layerThreadWorktreeRestore.pipe(
      Layer.provide(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: git.pruneWorktrees,
          createWorktree: git.createWorktree,
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed(Option.some({ workspaceRoot: repo } as Project)),
        }),
      ),
    ),
  );
  const { restore } = Context.get(context, ThreadWorktreeRestore);
  return { fs, path, base, drive, first, second, restore, run };
});

it.effect.each(["missing", "empty"])(
  "restoring one checkout (%s) leaves another whose drive is not plugged in",
  (state) =>
    Effect.gen(function* () {
      const { fs, path, base, first, second, restore, run } = yield* checkoutsOnDrive;
      // The first chat's folder was deleted, the second one's is only away.
      yield* fs.remove(first.worktreePath, { recursive: true });
      if (state === "empty") yield* fs.makeDirectory(first.worktreePath);
      const away = path.join(base, "away");
      yield* fs.rename(second.worktreePath, away);

      yield* restore(first);
      assert.equal(yield* fs.readFileString(path.join(first.worktreePath, "a.txt")), "a\n");

      yield* fs.rename(away, second.worktreePath);
      assert.equal(yield* run(second.worktreePath, "status", "--porcelain"), " M a.txt\n");
    }).pipe(Effect.provide(gitLayer), Effect.scoped),
);

// Root may make a folder anywhere.
it.effect.skipIf(process.getuid?.() === 0)(
  "a checkout whose own drive is not plugged in is whole when the drive is back",
  () =>
    Effect.gen(function* () {
      const { fs, path, base, drive, first, restore, run } = yield* checkoutsOnDrive;
      const away = path.join(base, "away");
      yield* fs.rename(drive, away);
      // Only the system makes folders where drives appear.
      const refused = yield* Effect.acquireUseRelease(
        fs.chmod(path.dirname(drive), 0o555),
        () => restore(first, "turn-start").pipe(Effect.flip),
        () => fs.chmod(path.dirname(drive), 0o755).pipe(Effect.orDie),
      );
      assert.equal(refused._tag, "WorktreeRecreateError");

      yield* fs.rename(away, drive);
      assert.equal(yield* run(first.worktreePath, "status", "--porcelain"), " M a.txt\n");
    }).pipe(Effect.provide(gitLayer), Effect.scoped),
);

it.effect("restores a registered checkout that was emptied", () =>
  Effect.gen(function* () {
    const { fs, path, first, restore, run } = yield* checkoutsOnDrive;
    yield* fs.remove(first.worktreePath, { recursive: true });
    yield* fs.makeDirectory(first.worktreePath);
    yield* restore(first);
    assert.equal(yield* fs.readFileString(path.join(first.worktreePath, "a.txt")), "a\n");
    assert.equal(yield* run(first.worktreePath, "status", "--porcelain"), "");
  }).pipe(Effect.provide(gitLayer), Effect.scoped),
);
