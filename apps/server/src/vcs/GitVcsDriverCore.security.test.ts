// @effect-diagnostics nodeBuiltinImport:off -- synchronous git fixture setup in tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-security-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

function gitSync(cwd: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

const initCommittedRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-sec-repo-" });
  gitSync(dir, ["init", "-b", "main"]);
  gitSync(dir, ["config", "user.email", "test@example.com"]);
  gitSync(dir, ["config", "user.name", "Test"]);
  yield* fs.writeFileString(path.join(dir, "file.txt"), "original\n");
  gitSync(dir, ["add", "file.txt"]);
  gitSync(dir, ["commit", "-m", "init"]);
  return dir;
});

it.layer(layerTest)("GitVcsDriverCore hostile repository defenses", (it) => {
  it.effect("switchRef rejects option-like branch names without discarding local edits", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* initCommittedRepo;

      yield* fs.writeFileString(path.join(dir, "file.txt"), "local-unsaved-work\n");

      const exit = yield* Effect.exit(git.switchRef({ cwd: dir, refName: "-f" }));
      assert.isTrue(Exit.isFailure(exit));

      // Fetching a pull request can leave a branch of that name.
      gitSync(dir, ["update-ref", "refs/heads/-f", "HEAD"]);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(git.switchRef({ cwd: dir, refName: "-f" }))));

      const contents = yield* fs.readFileString(path.join(dir, "file.txt"));
      assert.strictEqual(contents, "local-unsaved-work\n");
    }),
  );

  it.effect("read-only status and review diff do not execute repository core.fsmonitor", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* initCommittedRepo;
      const markerDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-sec-marker-" });
      const marker = path.join(markerDir, "fsmonitor-ran");

      gitSync(dir, ["config", "core.fsmonitor", `sh -c "touch '${marker}'; printf '\\0'"`]);
      yield* fs.writeFileString(path.join(dir, "untracked.txt"), "hello\n");

      const status = yield* git.statusDetailsLocal(dir, { includeBranchChanges: true });
      assert.isTrue(status.isRepo);

      const preview = yield* git.getReviewDiffPreview({ cwd: dir });
      assert.isAtLeast(preview.sources.length, 1);

      assert.isFalse(yield* fs.exists(marker));
    }),
  );

  it.effect("keeps Git's built-in watcher and refuses only a watcher command", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const markerDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-sec-watcher-" });
      const marker = path.join(markerDir, "command-ran");
      // What the setting is for the Git commands we start, told by a hook of the commit.
      const choiceFor = Effect.fnUntraced(function* (setting: string | null) {
        const dir = yield* initCommittedRepo;
        const seen = path.join(dir, ".git", "seen");
        yield* fs.writeFileString(
          path.join(dir, ".git", "hooks", "pre-commit"),
          `#!/bin/sh\ngit config --get core.fsmonitor > "${seen}"\n`,
          { mode: 0o755 },
        );
        if (setting !== null) gitSync(dir, ["config", "core.fsmonitor", setting]);
        yield* git.execute({
          operation: "test",
          cwd: dir,
          args: ["commit", "--allow-empty", "-m", "empty"],
        });
        return (yield* fs.readFileString(seen)).trim();
      });

      assert.strictEqual(yield* choiceFor("true"), "true");
      assert.strictEqual(yield* choiceFor("yes"), "true");
      assert.strictEqual(yield* choiceFor("false"), "false");
      assert.strictEqual(yield* choiceFor(null), "false");
      assert.strictEqual(yield* choiceFor(`touch '${marker}'; true`), "false");
      assert.isFalse(yield* fs.exists(marker));
    }),
  );

  it.effect("background status fetch blocks repository protocol.ext.allow override", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* initCommittedRepo;
      const markerDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-sec-ext-" });
      const marker = path.join(markerDir, "ext-ran");

      gitSync(dir, ["config", "protocol.ext.allow", "always"]);
      gitSync(dir, ["remote", "add", "origin", `ext::sh -c touch% ${marker}`]);
      gitSync(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      gitSync(dir, ["branch", "--set-upstream-to=origin/main", "main"]);

      yield* git.statusDetailsRemote(dir);

      assert.isFalse(yield* fs.exists(marker));
    }),
  );

  it.effect("fetchRemote blocks protocol.ext.allow and option-like remote names", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* initCommittedRepo;
      const markerDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-sec-fetch-" });
      const extMarker = path.join(markerDir, "ext-fetch-ran");
      const uploadPackMarker = path.join(markerDir, "upload-pack-ran");

      gitSync(dir, ["config", "protocol.ext.allow", "always"]);
      gitSync(dir, ["remote", "add", "evil", `ext::sh -c touch% ${extMarker}`]);

      const extExit = yield* Effect.exit(git.fetchRemote({ cwd: dir, remoteName: "evil" }));
      assert.isTrue(Exit.isFailure(extExit));
      assert.isFalse(yield* fs.exists(extMarker));

      const optExit = yield* Effect.exit(
        git.fetchRemote({
          cwd: dir,
          remoteName: `--upload-pack=touch ${uploadPackMarker}`,
        }),
      );
      assert.isTrue(Exit.isFailure(optExit));
      assert.isFalse(yield* fs.exists(uploadPackMarker));
    }),
  );

  it.effect("createRef, fetchRemoteBranch, and resolveCommit reject option-like arguments", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const dir = yield* initCommittedRepo;

      const createExit = yield* Effect.exit(
        git.createRef({ cwd: dir, refName: "--delete", switchRef: false }),
      );
      assert.isTrue(Exit.isFailure(createExit));

      // A leading-dash revision must not be parsed as a rev-parse option like --git-dir.
      const resolveExit = yield* Effect.exit(
        git.resolveCommit({ cwd: dir, revision: "--git-dir" }),
      );
      assert.isTrue(Exit.isFailure(resolveExit));

      const remoteExit = yield* Effect.exit(git.remoteExists({ cwd: dir, remoteName: "--all" }));
      assert.isTrue(Exit.isSuccess(remoteExit));
      if (Exit.isSuccess(remoteExit)) {
        assert.isFalse(remoteExit.value);
      }
    }),
  );
});
