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
