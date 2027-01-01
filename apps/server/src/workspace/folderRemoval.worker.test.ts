// @effect-diagnostics nodeBuiltinImport:off - Builds real folders and repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { removeFolder, removeScratchFolder } from "./folderRemoval.ts";

const temporary = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "own-folder-" }));
});
const commit = (repository: string) =>
  git(
    repository,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "first",
  );
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" });

it.live("refuses to delete the repository itself as a disposable folder", () =>
  Effect.gen(function* () {
    const root = yield* temporary;
    git(root, "init", "-q");
    commit(root);
    const before = git(root, "rev-parse", "HEAD");
    yield* Effect.result(Effect.tryPromise(() => removeFolder(root)));
    assert.equal(git(root, "rev-parse", "HEAD"), before);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("deletes scratch space in which an agent started a repository", () =>
  Effect.gen(function* () {
    const root = yield* temporary;
    const scratch = `${root}/scratch`;
    NodeFS.mkdirSync(scratch);
    git(scratch, "init", "-q");
    commit(scratch);
    yield* Effect.promise(() => removeScratchFolder(scratch));
    assert.deepEqual(NodeFS.readdirSync(root), []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const posix = HostProcess.Platform.defaultValue() !== "win32" && process.getuid?.() !== 0;

it.live.skipIf(!posix)("deletes folders that nobody may read", () =>
  Effect.gen(function* () {
    const root = yield* temporary;
    for (const mode of [0o000, 0o300, 0o600]) {
      const inner = `${root}/target/${mode}/inner`;
      NodeFS.mkdirSync(inner, { recursive: true });
      NodeFS.writeFileSync(`${inner}/file`, "text");
      NodeFS.chmodSync(inner, mode);
    }
    yield* Effect.promise(() => removeFolder(`${root}/target`));
    assert.deepEqual(NodeFS.readdirSync(root), []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "keeps a file locked in Finder, and deletes all that is around it",
  () =>
    Effect.gen(function* () {
      const root = yield* temporary;
      for (const name of ["a", "b", "c"]) {
        NodeFS.mkdirSync(`${root}/target/${name}`, { recursive: true });
        NodeFS.writeFileSync(`${root}/target/${name}/file`, "text");
      }
      const locked = `${root}/target/a/file`;
      NodeChildProcess.execFileSync("/usr/bin/chflags", ["uchg", locked]);
      const code = yield* Effect.promise(() =>
        removeFolder(`${root}/target`).then(
          () => "deleted",
          (error: NodeJS.ErrnoException) => error.code,
        ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeChildProcess.execFileSync("/usr/bin/chflags", ["nouchg", locked])),
        ),
      );
      assert.equal(code, "EPERM");
      assert.deepEqual(NodeFS.readdirSync(`${root}/target`), ["a"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!posix)("does not wait for a busy server at each file", () =>
  Effect.gen(function* () {
    const root = yield* temporary;
    NodeFS.mkdirSync(`${root}/target`);
    for (let file = 0; file < 1_000; file++) NodeFS.writeFileSync(`${root}/target/${file}`, "");
    let turns = 0;
    const turn = () => {
      turns++;
      pending = setImmediate(turn);
      // What an agent's output costs the server's thread.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    };
    let pending = setImmediate(turn);
    yield* Effect.promise(() => removeFolder(`${root}/target`)).pipe(
      Effect.ensuring(Effect.sync(() => clearImmediate(pending))),
    );
    assert.isFalse(NodeFS.existsSync(`${root}/target`));
    assert.isBelow(turns, 1_000);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
