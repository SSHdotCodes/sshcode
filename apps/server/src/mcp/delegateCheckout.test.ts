import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { commitKey, makeCheckoutReads } from "./delegateCheckout.ts";

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-delegate-checkout-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

/** A repository with one commit, the reads under test, and a count of the processes they start. */
const makeFixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-delegate-checkout-" });
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    driver
      .execute({
        operation: "delegate-checkout-test",
        cwd,
        args: ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));
  const repository = path.join(root, "repository");
  yield* git(root, "init", "--initial-branch=work", repository);
  const write = (name: string, contents: string) =>
    fileSystem.writeFileString(path.join(repository, name), contents);
  yield* write("edited.txt", "one\n");
  yield* write("staged.txt", "one\n");
  yield* write("renamed from.txt", "a file long enough for Git to call it renamed\n");
  yield* git(repository, "add", ".");
  yield* git(repository, "commit", "-m", "first");
  let processes = 0;
  const counted: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute" | "resolveCommit"> = {
    execute: (input) =>
      Effect.suspend(() => {
        processes += 1;
        return driver.execute(input);
      }),
    resolveCommit: (input) =>
      Effect.suspend(() => {
        processes += 1;
        return driver.resolveCommit(input);
      }),
  };
  const reads = yield* makeCheckoutReads(counted);
  return { root, path, repository, git, write, reads, processCount: () => processes };
});

it.effect("reads the commit, the branch and leftover edits in one process", () =>
  Effect.gen(function* () {
    const { repository, git, write, reads, processCount } = yield* makeFixture;
    const commitSha = yield* git(repository, "rev-parse", "HEAD");
    assert.deepStrictEqual(yield* reads.readCheckout(repository), {
      head: { commitSha },
      branch: "work",
      trackedChanges: 0,
    });
    assert.strictEqual(processCount(), 1);

    yield* write("edited.txt", "two\n");
    yield* write("staged.txt", "two\n");
    yield* git(repository, "add", "staged.txt");
    yield* git(repository, "mv", "renamed from.txt", "renamed to.txt");
    yield* write("untracked.txt", "new\n");
    yield* git(repository, "checkout", "--detach");
    const dirty = yield* reads.readCheckout(repository);
    // As many files as the plain status lists, and no branch while detached.
    const listed = yield* git(repository, "status", "--porcelain", "--untracked-files=no");
    assert.strictEqual(listed.split("\n").length, 3);
    assert.deepStrictEqual(dirty, { head: { commitSha }, branch: "", trackedChanges: 3 });

    assert.isTrue(yield* reads.hasCommit(commitKey(repository, commitSha)));
    assert.isFalse(yield* reads.hasCommit(commitKey(repository, "0".repeat(40))));
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);

it.effect("finds no commit in a new repository or outside Git, and still reads a bare one", () =>
  Effect.gen(function* () {
    const { root, path, repository, git, reads } = yield* makeFixture;
    const unborn = path.join(root, "unborn");
    yield* git(root, "init", unborn);
    assert.isUndefined((yield* reads.readCheckout(unborn)).head);
    assert.isUndefined((yield* reads.readCheckout(root)).head);

    // Status refuses a bare repository; its commit and branch are there all the same.
    const bare = path.join(root, "bare.git");
    yield* git(root, "clone", "--bare", repository, bare);
    assert.deepStrictEqual(yield* reads.readCheckout(bare), {
      head: { commitSha: yield* git(repository, "rev-parse", "HEAD") },
      branch: "work",
      trackedChanges: 0,
    });
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);

it.effect("names a branch the same with and without edits, also when a tag has its name", () =>
  Effect.gen(function* () {
    const { repository, git, reads } = yield* makeFixture;
    yield* git(repository, "tag", "work");
    assert.strictEqual((yield* reads.readCheckout(repository)).branch, "work");
    assert.strictEqual(yield* reads.readBranch(repository), "work");
    yield* git(repository, "checkout", "--detach");
    assert.strictEqual(yield* reads.readBranch(repository), "");
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);

it.effect("sixty delegations in one step share the read of their checkout", () =>
  Effect.gen(function* () {
    const { repository, reads, processCount } = yield* makeFixture;
    const answers = yield* Effect.all(
      Array.from({ length: 60 }, () => reads.readCheckout(repository)),
      { concurrency: "unbounded" },
    );
    assert.strictEqual(new Set(answers.map((answer) => answer.head?.commitSha)).size, 1);
    assert.strictEqual(processCount(), 1);
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);
