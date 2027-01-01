import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { make, removeSnapshotDirectory, snapshotNotice } from "./ParentEditsSnapshot.ts";

const dependencies = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "parent-edits-test-" }),
  ProcessRunner.layer,
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));
const layer = GitVcsDriver.layer.pipe(Layer.provideMerge(dependencies));
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-repo-" });
  const git = (args: ReadonlyArray<string>, cwd = root) =>
    runner
      .run({
        command: "git",
        args,
        cwd,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      })
      .pipe(
        Effect.map((r) => {
          assert.equal(r.code, 0);
          return r.stdout.trim();
        }),
      );
  yield* git(["init"]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "user.email", "test@example.com"]);
  yield* fs.writeFileString(`${root}/tracked.txt`, "base\n");
  yield* fs.writeFileString(`${root}/deleted.txt`, "delete me\n");
  yield* fs.writeFileString(`${root}/.env`, "fixture base\n");
  yield* fs.writeFileString(`${root}/.gitignore`, "ignored/\nignored-tracked.txt\n");
  yield* fs.writeFileString(`${root}/ignored-tracked.txt`, "fixture base\n");
  yield* fs.writeFile(`${root}/binary.bin`, new Uint8Array([0, 255, 1, 128]));
  yield* git(["add", "-f", "."]);
  yield* git(["-c", "commit.gpgSign=false", "commit", "-m", "Base"]);
  return { fs, driver, root, git };
});

it.effect("capturing a new link keeps the parent's split index readable", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    yield* git(["config", "core.splitIndex", "true"]);
    yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
    yield* git(["config", "splitIndex.maxPercentChange", "0"]);
    yield* git(["update-index", "--split-index"]);
    yield* fs.symlink("tracked.txt", `${root}/linked.txt`);
    const snapshot = yield* driver.captureParentEdits(root);
    yield* Effect.addFinalizer(() =>
      fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.orDie),
    );
    assert.equal(yield* git(["status", "--porcelain"]), "?? linked.txt");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "captures tracked, staged, deleted, binary and untracked edits without touching the parent",
  () =>
    Effect.gen(function* () {
      const { fs, driver, root, git } = yield* fixture;
      yield* fs.writeFileString(`${root}/tracked.txt`, "staged\n");
      yield* git(["add", "tracked.txt"]);
      yield* fs.writeFileString(`${root}/tracked.txt`, "staged\nand unstaged\n");
      yield* fs.remove(`${root}/deleted.txt`);
      const binary = new Uint8Array([0, 254, 127, 255, 128, 13]);
      yield* fs.writeFile(`${root}/binary.bin`, binary);
      yield* fs.writeFile(`${root}/new.bin`, binary);
      yield* fs.writeFileString(`${root}/odd ' name\n.txt`, "untracked\n");
      yield* fs.writeFileString(`${root}/empty.txt`, "");
      yield* fs.symlink("tracked.txt", `${root}/linked.txt`);
      yield* fs.writeFileString(`${root}/run.sh`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      yield* fs.writeFile(`${root}/invalid-utf8.txt`, new Uint8Array([255, 254, 10]));
      const skipped = [
        ".env",
        ".env.local",
        "private.pem",
        "private.key",
        "id_rsa.pub",
        "credentials.json",
        "aws-credentials.json",
        "ignored-tracked.txt",
      ];
      for (const file of skipped)
        yield* fs.writeFileString(`${root}/${file}`, "fixture confidential\n");
      yield* fs.makeDirectory(`${root}/ignored`);
      yield* fs.writeFileString(`${root}/ignored/file.txt`, "ignored\n");
      const head = yield* git(["rev-parse", "HEAD"]);
      const index = yield* fs.readFile(`${root}/.git/index`);
      const status = yield* git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      const snapshot = yield* driver.captureParentEdits(root);
      yield* Effect.addFinalizer(() =>
        fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
      );
      assert.equal(snapshot.baseCommit, head);
      assert.match(snapshot.fingerprint, /^[0-9a-f]{64}$/);
      assert.sameMembers([...snapshot.skippedPaths], skipped);
      const again = yield* driver.captureParentEdits(root);
      yield* Effect.addFinalizer(() =>
        fs.remove(again.directory, { recursive: true }).pipe(Effect.orDie),
      );
      assert.equal(again.fingerprint, snapshot.fingerprint);
      assert.deepEqual(yield* fs.readFile(`${root}/.git/index`), index);
      assert.equal(yield* git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]), status);
      assert.equal(yield* git(["rev-parse", "HEAD"]), head);

      const child = `${root}-child`;
      yield* git(["worktree", "add", "--detach", child, snapshot.baseCommit]);
      yield* Effect.addFinalizer(() =>
        git(["worktree", "remove", "--force", child]).pipe(Effect.ignore),
      );
      const snapshotCommit = yield* driver.applyParentEdits(snapshot.directory, child);
      assert.isFalse(yield* fs.exists(snapshot.directory));
      assert.equal(yield* git(["rev-parse", "HEAD^"], child), head);
      assert.equal(
        yield* git(["log", "-1", "--format=%s"], child),
        "Parent's uncommitted changes (snapshot)",
      );
      assert.equal(yield* fs.readFileString(`${child}/tracked.txt`), "staged\nand unstaged\n");
      assert.isFalse(yield* fs.exists(`${child}/deleted.txt`));
      assert.deepEqual(yield* fs.readFile(`${child}/binary.bin`), binary);
      assert.deepEqual(yield* fs.readFile(`${child}/new.bin`), binary);
      assert.deepEqual(
        yield* fs.readFile(`${child}/invalid-utf8.txt`),
        new Uint8Array([255, 254, 10]),
      );
      assert.equal(yield* fs.readFileString(`${child}/odd ' name\n.txt`), "untracked\n");
      assert.include(yield* git(["ls-files", "--stage", "run.sh"], child), "100755");
      assert.equal(yield* fs.readFileString(`${child}/empty.txt`), "");
      assert.equal(yield* fs.readLink(`${child}/linked.txt`), "tracked.txt");
      assert.equal(yield* fs.readFileString(`${child}/.env`), "fixture base\n");
      assert.equal(yield* fs.readFileString(`${child}/ignored-tracked.txt`), "fixture base\n");
      for (const file of skipped.filter((file) => ![".env", "ignored-tracked.txt"].includes(file)))
        assert.isFalse(yield* fs.exists(`${child}/${file}`));
      assert.isFalse(yield* fs.exists(`${child}/ignored/file.txt`));
      assert.equal(yield* git(["status", "--porcelain"], child), "");
      yield* fs.writeFileString(`${child}/child.txt`, "child work\n");
      yield* git(["add", "child.txt"], child);
      yield* git(["-c", "commit.gpgSign=false", "commit", "-m", "Child work"], child);
      assert.equal(
        yield* git(["log", "--format=%s", `${snapshotCommit}..HEAD`], child),
        "Child work",
      );
      assert.equal(yield* git(["rev-parse", "HEAD"]), head);
      assert.deepEqual(yield* fs.readFile(`${root}/.git/index`), index);
    }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect(
  "captures a link as a link, however big what it leads to is, or if it leads nowhere",
  () =>
    Effect.gen(function* () {
      const { fs, driver, root, git } = yield* fixture;
      yield* fs.makeDirectory(`${root}/.git/elsewhere`);
      const model = `${root}/.git/elsewhere/model.bin`;
      yield* fs.writeFile(model, new Uint8Array(0));
      yield* fs.truncate(model, 26 * 1024 * 1024);
      const links = { "model.bin": model, loop: "loop" };
      for (const [name, target] of Object.entries(links))
        yield* fs.symlink(target, `${root}/${name}`);
      const snapshot = yield* driver.captureParentEdits(root);
      yield* Effect.addFinalizer(() =>
        fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
      );
      const child = `${root}-child`;
      yield* git(["worktree", "add", "--detach", child, snapshot.baseCommit]);
      yield* Effect.addFinalizer(() =>
        git(["worktree", "remove", "--force", child]).pipe(Effect.ignore),
      );
      yield* driver.applyParentEdits(snapshot.directory, child);
      for (const [name, target] of Object.entries(links))
        assert.equal(yield* fs.readLink(`${child}/${name}`), target);
    }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect.each([
  { kind: "a file", staged: false },
  { kind: "a file", staged: true },
  { kind: "a link", staged: false },
  { kind: "a link", staged: true },
  { kind: "a link to itself", staged: false },
])("captures a folder that became $kind (staged: $staged)", ({ kind, staged }) =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    yield* fs.makeDirectory(`${root}/docs/no[t]es*/old`, { recursive: true });
    yield* fs.writeFileString(`${root}/docs/no[t]es*/old/today.md`, "today\n");
    yield* fs.writeFileString(`${root}/docs/page.md`, "page\n");
    yield* git(["add", "docs"]);
    yield* git(["commit", "--quiet", "-m", "notes"]);
    const notes = `${root}/docs/no[t]es*`;
    yield* fs.remove(notes, { recursive: true });
    if (kind === "a file") yield* fs.writeFileString(notes, "all of them\n");
    else yield* fs.symlink(kind === "a link" ? ".." : "notes", notes);
    if (staged) yield* git(["add", "--all"]);
    const snapshot = yield* driver.captureParentEdits(root);
    yield* Effect.addFinalizer(() =>
      fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
    );
    assert.deepEqual(snapshot.skippedPaths, []);
    const child = `${root}-child`;
    yield* git(["worktree", "add", "--detach", child, snapshot.baseCommit]);
    yield* Effect.addFinalizer(() =>
      git(["worktree", "remove", "--force", child]).pipe(Effect.ignore),
    );
    yield* driver.applyParentEdits(snapshot.directory, child);
    if (kind === "a file")
      assert.equal(yield* fs.readFileString(`${child}/docs/no[t]es*`), "all of them\n");
    else
      assert.equal(
        yield* fs.readLink(`${child}/docs/no[t]es*`),
        yield* fs.readLink(`${root}/docs/no[t]es*`),
      );
    assert.equal(yield* fs.readFileString(`${child}/docs/page.md`), "page\n");
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect("captures links to folders, and names the repositories it can't hold", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    yield* fs.makeDirectory(`${root}/docs`);
    yield* fs.writeFileString(`${root}/docs/page.md`, "page\n");
    const links = { "to docs": "docs", "-here": ".", ":above": "..", gone: "nowhere" };
    for (const [name, target] of Object.entries(links))
      yield* fs.symlink(target, `${root}/${name}`);
    yield* git(["clone", "--quiet", root, `${root}/vendor/kit`]);
    const index = yield* fs.readFile(`${root}/.git/index`);
    const snapshot = yield* driver.captureParentEdits(root);
    yield* Effect.addFinalizer(() =>
      fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
    );
    assert.deepEqual(snapshot.skippedPaths, ["vendor/kit/"]);
    assert.equal(
      snapshotNotice({ ...snapshot, skippedPaths: [".env", "vendor/kit/"] }),
      `The subagent started from the parent's edits (snapshot ${snapshot.fingerprint}). Skipped secret or ignored paths: .env. Skipped repositories inside it: vendor/kit/.`,
    );
    assert.deepEqual(yield* fs.readFile(`${root}/.git/index`), index);
    const child = `${root}-child`;
    yield* git(["worktree", "add", "--detach", child, snapshot.baseCommit]);
    yield* Effect.addFinalizer(() =>
      git(["worktree", "remove", "--force", child]).pipe(Effect.ignore),
    );
    yield* driver.applyParentEdits(snapshot.directory, child);
    for (const [name, target] of Object.entries(links))
      assert.equal(yield* fs.readLink(`${child}/${name}`), target);
    assert.equal(yield* fs.readFileString(`${child}/docs/page.md`), "page\n");
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect("removes an incomplete snapshot when the manifest cannot be written", () =>
  Effect.gen(function* () {
    const { root, fs } = yield* fixture;
    const directory = yield* fs.makeTempDirectoryScoped();
    const snapshots = yield* make.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        makeTempDirectory: (options) => fs.makeTempDirectory({ ...options, directory }),
        writeFileString: (_path, content) =>
          fs.writeFileString(`${directory}/missing/manifest.json`, content),
      }),
    );
    const error = yield* snapshots.capture(root).pipe(Effect.flip);
    assert.equal(error.reason, "io");
    assert.deepEqual(yield* fs.readDirectory(directory), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses oversized contents and patches, and detects a damaged snapshot", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    const large = `${root}/large.bin`;
    yield* fs.writeFile(large, new Uint8Array(25 * 1024 * 1024 + 1));
    const error = yield* driver.captureParentEdits(root).pipe(Effect.flip);
    assert.equal(error.reason, "size");
    assert.include(error.message, "25 MB");
    yield* fs.remove(large);
    // Contents fit exactly; patch framing pushes the transmitted snapshot over the cap.
    yield* fs.writeFile(large, new Uint8Array(25 * 1024 * 1024).fill(65));
    assert.equal((yield* driver.captureParentEdits(root).pipe(Effect.flip)).reason, "size");
    yield* fs.remove(large);
    const snapshot = yield* driver.captureParentEdits(root);
    yield* Effect.addFinalizer(() =>
      fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
    );
    yield* fs.writeFileString(`${snapshot.directory}/snapshot.patch`, "damaged");
    const failure = yield* driver.applyParentEdits(snapshot.directory, root).pipe(Effect.flip);
    assert.equal(failure.reason, "integrity");
    assert.equal(yield* git(["status", "--porcelain"]), "");
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect("copies new links to folders and big files as links", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-outside-" });
    yield* fs.writeFile(`${outside}/large.bin`, new Uint8Array(25 * 1024 * 1024 + 1));
    yield* fs.symlink(outside, `${root}/data`);
    yield* fs.symlink(outside, `${root}/my "data"`);
    yield* fs.symlink(`${outside}/large.bin`, `${root}/model.bin`);
    const snapshot = yield* driver.captureParentEdits(root);
    const child = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-child-" });
    yield* git(["worktree", "add", "--detach", child, snapshot.baseCommit]);
    yield* driver.applyParentEdits(snapshot.directory, child);
    assert.equal(yield* fs.readLink(`${child}/data`), outside);
    assert.equal(yield* fs.readLink(`${child}/my "data"`), outside);
    assert.equal(yield* fs.readLink(`${child}/model.bin`), `${outside}/large.bin`);
    assert.equal(yield* git(["status", "--porcelain"], child), "");
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.effect("separates a staged removal and re-created untracked file into one snapshot commit", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    yield* git(["rm", "--cached", "tracked.txt"]);
    yield* fs.writeFileString(`${root}/tracked.txt`, "replacement\n");
    const index = yield* fs.readFile(`${root}/.git/index`);
    const snapshot = yield* driver.captureParentEdits(root);
    yield* Effect.addFinalizer(() =>
      fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
    );
    const child = `${root}-child`;
    yield* git(["worktree", "add", "--detach", child, snapshot.baseCommit]);
    yield* Effect.addFinalizer(() =>
      git(["worktree", "remove", "--force", child]).pipe(Effect.ignore),
    );
    yield* driver.applyParentEdits(snapshot.directory, child);
    assert.equal(yield* fs.readFileString(`${child}/tracked.txt`), "replacement\n");
    assert.equal(yield* git(["status", "--porcelain"], child), "");
    assert.deepEqual(yield* fs.readFile(`${root}/.git/index`), index);
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.layer(NodeServices.layer)("removeSnapshotDirectory", (it) => {
  it.effect("removes only folders the snapshot capture created", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const snapshot = yield* fs.makeTempDirectory({ prefix: "t3-parent-edits-" });
      const other = yield* fs.makeTempDirectory({ prefix: "not-a-snapshot-" });
      yield* removeSnapshotDirectory(fs, snapshot);
      yield* removeSnapshotDirectory(fs, other);
      assert.isFalse(yield* fs.exists(snapshot));
      assert.isTrue(yield* fs.exists(other));
      yield* fs.remove(other, { recursive: true });
    }),
  );
});

it.effect.each(["diff.noprefix", "diff.mnemonicPrefix"])(
  "a copy of the edits lands in the right folders with %s set",
  (setting) =>
    Effect.gen(function* () {
      const { fs, driver, root, git } = yield* fixture;
      yield* git(["config", setting, "true"]);
      yield* git(["config", "color.ui", "always"]);
      const copy = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-copy-" });
      yield* git(["worktree", "add", "--detach", copy, "HEAD"]);
      yield* fs.writeFileString(`${root}/tracked.txt`, "changed\n");
      yield* fs.makeDirectory(`${root}/src/deep`, { recursive: true });
      yield* fs.writeFileString(`${root}/src/new.ts`, "new\n");
      yield* fs.writeFileString(`${root}/src/deep/new.ts`, "deep\n");
      const snapshot = yield* driver.captureParentEdits(root);
      yield* driver.applyParentEdits(snapshot.directory, copy);
      assert.equal(yield* fs.readFileString(`${copy}/tracked.txt`), "changed\n");
      assert.equal(yield* fs.readFileString(`${copy}/src/new.ts`), "new\n");
      assert.equal(yield* fs.readFileString(`${copy}/src/deep/new.ts`), "deep\n");
      assert.isFalse(yield* fs.exists(`${copy}/new.ts`));
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "copies links to folders and large files, and names a nested repository it leaves out",
  () =>
    Effect.gen(function* () {
      const { fs, driver, root, git } = yield* fixture;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-outside-" });
      yield* fs.writeFile(`${outside}/model.bin`, new Uint8Array(25 * 1024 * 1024 + 1));
      yield* fs.symlink(`${outside}/model.bin`, `${root}/model.bin`);
      yield* fs.symlink(outside, `${root}/data "set\t1`);
      yield* git(["init", `${root}/nested`]);
      const copy = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-copy-" });
      yield* git(["worktree", "add", "--detach", copy, "HEAD"]);
      const snapshot = yield* driver.captureParentEdits(root);
      assert.deepEqual(snapshot.skippedPaths, ["nested/"]);
      yield* driver.applyParentEdits(snapshot.directory, copy);
      assert.equal(yield* fs.readLink(`${copy}/model.bin`), `${outside}/model.bin`);
      assert.equal(yield* fs.readLink(`${copy}/data "set\t1`), outside);
      assert.equal(yield* git(["status", "--porcelain"], copy), "");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each([
  ["diff.context", "0"],
  ["apply.whitespace", "fix"],
  ["apply.whitespace", "error"],
] as const)("a copy of the edits is exact with %s set to %s", ([setting, value]) =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    yield* git(["config", setting, value]);
    const copy = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-copy-" });
    yield* fs.writeFileString(`${root}/tracked.txt`, "one\ntwo\nthree\nfour\n");
    yield* git(["-c", "commit.gpgSign=false", "commit", "-am", "Lines"]);
    yield* git(["worktree", "add", "--detach", copy, "HEAD"]);
    yield* fs.writeFileString(`${root}/tracked.txt`, "one\ntwo  \nthree\nfour\n");
    const snapshot = yield* driver.captureParentEdits(root);
    yield* driver.applyParentEdits(snapshot.directory, copy);
    assert.equal(yield* fs.readFileString(`${copy}/tracked.txt`), "one\ntwo  \nthree\nfour\n");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a moved submodule is copied with diff.submodule set to log", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    const base = yield* git(["rev-parse", "HEAD"]);
    const commit = ["-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m"];
    yield* git(["clone", "-q", root, `${root}/module`]);
    yield* git(["update-index", "--add", "--cacheinfo", `160000,${base},module`]);
    yield* git([...commit, "Module"]);
    yield* git(["config", "diff.submodule", "log"]);
    const copy = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-copy-" });
    yield* git(["worktree", "add", "--detach", copy, "HEAD"]);
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    yield* git([...identity, ...commit, "Moved"], `${root}/module`);
    const moved = yield* git(["rev-parse", "HEAD"], `${root}/module`);
    const snapshot = yield* driver.captureParentEdits(root);
    yield* driver.applyParentEdits(snapshot.directory, copy);
    assert.equal(yield* git(["rev-parse", "HEAD:module"], copy), moved);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("the parent's edits stay as they are whatever Git settings the person has", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    // Each of these is a common personal setting. The first takes spaces off the ends of lines.
    yield* git(["config", "apply.whitespace", "fix"]);
    yield* git(["config", "diff.context", "0"]);
    yield* git(["config", "diff.submodule", "log"]);
    yield* git(["config", "diff.ignoreSubmodules", "all"]);
    // A repository inside this one: its commit is what the parent's checkout names.
    const inner = `${root}/inner`;
    yield* fs.makeDirectory(inner);
    const commitInner = (message: string) =>
      git(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "--allow-empty",
          "-m",
          message,
        ],
        inner,
      );
    yield* git(["init"], inner);
    yield* commitInner("One");
    yield* fs.writeFileString(`${root}/tracked.txt`, "a\nb\nc\nd\n");
    yield* git(["add", "inner", "tracked.txt"]);
    yield* git(["-c", "commit.gpgSign=false", "commit", "-m", "Inner"]);
    const copy = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-copy-" });
    yield* git(["worktree", "add", "--detach", copy, "HEAD"]);

    yield* commitInner("Two");
    yield* fs.writeFileString(`${root}/tracked.txt`, "a\nb  \nc\nd\t\nnew\n");
    const snapshot = yield* driver.captureParentEdits(root);
    yield* driver.applyParentEdits(snapshot.directory, copy);
    assert.equal(yield* fs.readFileString(`${copy}/tracked.txt`), "a\nb  \nc\nd\t\nnew\n");
    assert.include(
      yield* git(["ls-files", "--stage", "inner"], copy),
      yield* git(["rev-parse", "HEAD"], inner),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("does not execute repository core.fsmonitor when capturing or applying snapshots", () =>
  Effect.gen(function* () {
    const { fs, driver, root, git } = yield* fixture;
    const markerDir = yield* fs.makeTempDirectoryScoped({ prefix: "parent-edits-fsmonitor-" });
    const marker = `${markerDir}/ran`;
    const hookScript = `${markerDir}/fsmonitor.sh`;
    yield* fs.writeFileString(hookScript, `#!/bin/sh\ntouch "${marker}"\nprintf "/\\0"\n`, {
      mode: 0o755,
    });
    yield* fs.writeFileString(`${root}/tracked.txt`, "modified\n");

    const copy = `${root}-fsmonitor-copy`;
    yield* git(["worktree", "add", "--detach", copy, "HEAD"]);
    yield* Effect.addFinalizer(() =>
      git(["worktree", "remove", "--force", copy]).pipe(Effect.ignore),
    );
    yield* git(["config", "core.fsmonitorHookVersion", "1"]);
    yield* git(["config", "core.fsmonitor", hookScript]);

    const snapshot = yield* driver.captureParentEdits(root);
    yield* Effect.addFinalizer(() =>
      fs.remove(snapshot.directory, { recursive: true }).pipe(Effect.ignore),
    );
    yield* driver.applyParentEdits(snapshot.directory, copy);

    assert.isFalse(yield* fs.exists(marker));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
