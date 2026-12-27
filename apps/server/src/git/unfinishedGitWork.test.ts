import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import { unfinishedGitWork } from "./unfinishedGitWork.ts";

// Newer repositories can keep their branches and marks like CHERRY_PICK_HEAD in one database.
it.effect.each(["files", "reftable"])(
  "names what waits to be finished in a checkout, and only in that one (%s)",
  (refs) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runner = yield* ProcessRunner.ProcessRunner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "unfinished-git-" });
      const repo = `${root}/repo`;
      const linked = `${root}/linked`;
      yield* fs.makeDirectory(`${repo}/packages`, { recursive: true });
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
      /** Git's exit code: a merge that stops at a conflict ends with 1. */
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        runner
          .run({
            command: "git",
            args: [...identity, ...args],
            cwd,
            env: { GIT_EDITOR: "true", GIT_DEFAULT_REF_FORMAT: refs },
          })
          .pipe(Effect.map(({ code }) => code));
      const commit = (cwd: string, text: string) =>
        fs.writeFileString(`${cwd}/file.txt`, `${text}\n`).pipe(
          Effect.andThen(git(cwd, "add", "--all")),
          Effect.andThen(git(cwd, "commit", "-m", text)),
          Effect.map((code) => assert.equal(code, 0)),
        );
      yield* git(repo, "init", "--initial-branch", "main");
      yield* commit(repo, "base");
      yield* git(repo, "switch", "-c", "side");
      yield* commit(repo, "side");
      yield* git(repo, "switch", "main");
      yield* commit(repo, "main");
      yield* git(repo, "worktree", "add", "--detach", linked);

      for (const [name, begin] of [
        ["merge", ["merge", "side"]],
        ["rebase", ["rebase", "side"]],
        ["cherry-pick", ["cherry-pick", "side"]],
        ["revert", ["revert", "--no-edit", "HEAD~1"]],
      ] as const)
        for (const [cwd, other] of [
          [repo, linked],
          [linked, repo],
        ] as const) {
          assert.isUndefined(yield* unfinishedGitWork(cwd));
          assert.equal(yield* git(cwd, ...begin), 1, name);
          assert.equal(yield* unfinishedGitWork(cwd), name);
          // Its files settled by hand and staged: Git still waits.
          yield* fs.writeFileString(`${cwd}/file.txt`, "settled\n");
          yield* git(cwd, "add", "--all");
          assert.equal(yield* unfinishedGitWork(cwd), name);
          assert.isUndefined(yield* unfinishedGitWork(other));
          assert.equal(yield* git(cwd, name, "--abort"), 0, name);
        }
      yield* git(repo, "format-patch", "-1", "side", "--output", `${root}/side.patch`);
      assert.notEqual(yield* git(repo, "am", "--3way", `${root}/side.patch`), 0);
      assert.equal(yield* unfinishedGitWork(repo), "patch");
      assert.equal(yield* git(repo, "am", "--abort"), 0);
      yield* git(repo, "bisect", "start");
      assert.equal(yield* unfinishedGitWork(`${repo}`), "bisect");
      yield* git(repo, "bisect", "reset");
      assert.isUndefined(yield* unfinishedGitWork(repo));
      assert.isUndefined(yield* unfinishedGitWork(root));
    }).pipe(
      Effect.scoped,
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);
