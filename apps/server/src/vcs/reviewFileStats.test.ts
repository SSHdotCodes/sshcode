import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ReviewDiffFileStat } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as ReviewFileStats from "./reviewFileStats.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-file-stats-" })),
  Layer.provideMerge(NodeServices.layer),
);

const DIFF = ["diff", "--find-renames", "--no-color", "--no-ext-diff", "--minimal"];
const lines = (name: string, count: number) =>
  Array.from({ length: count }, (_, line) => `${name} line ${line} ${(line * 7919) % 101}\n`).join(
    "",
  );

/** A branch with 330 files its base does not have, two deleted files and a renamed one. */
const makeBranchFarFromBase = Effect.fn("makeBranchFarFromBase")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-review-file-stats-repo-" });
  const git = (args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "test.git", cwd, args })
      .pipe(Effect.map((result) => result.stdout));
  const write = (file: string, text: string) =>
    fileSystem
      .makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(path.join(cwd, file), text)));
  yield* git(["init", "--initial-branch=main"]);
  yield* git(["config", "user.email", "test@example.com"]);
  yield* git(["config", "user.name", "Test"]);
  for (let index = 0; index < 20; index++)
    yield* write(`base/${index}.txt`, lines(`base-${index}`, 30));
  yield* git(["add", "-A"]);
  yield* git(["commit", "-qm", "base"]);
  const base = (yield* git(["rev-parse", "HEAD"])).trim();
  yield* Effect.forEach(
    Array.from({ length: 330 }, (_, index) => index),
    (index) => write(`added/${index}.txt`, lines(`added-${index}`, 1 + (index % 9))),
    { concurrency: 16, discard: true },
  );
  yield* write("base/0.txt", lines("base-0", 31));
  yield* git(["rm", "-q", "base/1.txt", "base/2.txt"]);
  yield* git(["mv", "base/3.txt", "moved.txt"]);
  yield* git(["add", "-A"]);
  yield* git(["commit", "-qm", "branch"]);

  const commands: Array<string> = [];
  const read = yield* ReviewFileStats.make;
  const run = (options: ReadonlyArray<string>, pathspecs: ReadonlyArray<string>) =>
    git(["add", "--intent-to-add", "-A"]).pipe(
      Effect.andThen(
        driver.execute({
          operation: "test.diff",
          cwd,
          args: [...DIFF, ...options, "-z", base, "--", ...pathspecs],
          allowNonZeroExit: true,
        }),
      ),
    );
  return {
    base,
    cwd,
    git,
    write,
    remove: (file: string) => fileSystem.remove(path.join(cwd, file)),
    commands,
    read: read({
      repository: cwd,
      ref: base,
      root: cwd,
      runDiff: (options, pathspecs) => {
        commands.push(
          `${options.filter((option) => option !== "--no-abbrev").join(" ")}${pathspecs.length > 0 ? " some" : ""}`,
        );
        return run(options, pathspecs);
      },
    }).pipe(Effect.map(({ files }) => files)),
    /** What Git counts when it counts everything. */
    expected: run(["--raw", "--no-abbrev", "--numstat"], []).pipe(
      Effect.map((result) => ReviewFileStats.parseReviewStats(result.stdout)),
    ),
  };
});

const settle = Effect.sleep("150 millis");

describe("reviewFileStats", () => {
  it.live("counts only the files that changed since the last read", () =>
    Effect.gen(function* () {
      const repo = yield* makeBranchFarFromBase();
      yield* settle;
      assert.deepStrictEqual(yield* repo.read, yield* repo.expected);
      assert.deepStrictEqual(repo.commands.splice(0), ["--raw --numstat"]);

      assert.deepStrictEqual(yield* repo.read, yield* repo.expected);
      assert.deepStrictEqual(repo.commands.splice(0), ["--no-renames --raw"]);

      yield* repo.write("added/5.txt", lines("rewritten", 12));
      yield* repo.write("base/4.txt", lines("base-4", 33));
      yield* repo.write("untracked file.txt", lines("untracked", 4));
      yield* settle;
      const edited = yield* repo.read;
      assert.deepStrictEqual(edited, yield* repo.expected);
      assert.deepStrictEqual(
        edited.find((file) => file.path === "untracked file.txt"),
        {
          path: "untracked file.txt",
          previousPath: null,
          additions: 4,
          deletions: 0,
          status: "added",
        },
      );
      assert.strictEqual(edited.find((file) => file.path === "base/1.txt")?.status, "deleted");
      assert.strictEqual(edited.find((file) => file.path === "moved.txt")?.status, "renamed");
      assert.strictEqual(edited.find((file) => file.path === "base/0.txt")?.status, "modified");
      assert.deepStrictEqual(repo.commands.splice(0), [
        "--no-renames --raw",
        "--raw --numstat some",
      ]);

      // Edited files are remembered too, and so are they once committed.
      assert.deepStrictEqual(yield* repo.read, edited);
      assert.deepStrictEqual(repo.commands.splice(0), ["--no-renames --raw"]);
      yield* repo.git(["add", "-A"]);
      yield* repo.git(["commit", "-qm", "edits"]);
      assert.deepStrictEqual(yield* repo.read, edited);
      assert.deepStrictEqual(repo.commands.splice(0), [
        "--no-renames --raw",
        "--raw --numstat some",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("says what happened to each file of a diff too big to remember, on every read", () =>
    Effect.gen(function* () {
      const paths = Array.from({ length: 60_001 }, (_, index) => `added/${index}.txt`);
      const raw = paths
        .map((path) => `:000000 100644 ${"0".repeat(40)} ${"1".repeat(40)} A\0${path}\0`)
        .join("");
      const numstat = paths.map((path) => `1\t0\t${path}\0`).join("");
      const read = yield* ReviewFileStats.make;
      const files = read({
        repository: "/repo",
        ref: "a".repeat(40),
        root: "/repo",
        runDiff: (options) =>
          Effect.succeed({
            exitCode: 0,
            stdout: `${options.includes("--raw") ? raw : ""}${options.includes("--numstat") ? numstat : ""}`,
            stderr: "",
          }),
      }).pipe(Effect.map((result) => result.files));
      const first = yield* files;
      assert.strictEqual(first.length, paths.length);
      assert.isTrue(first.every((file) => file.status === "added"));
      assert.isTrue((yield* files).every((file) => file.status === "added"));
    }),
  );

  // More seeds: REVIEW_FILE_STATS_SEEDS=2,3,4
  it.live.each((process.env.REVIEW_FILE_STATS_SEEDS ?? "1").split(",").map(Number))(
    "gives Git's own answer after any edits, seed %i",
    (seed) =>
      Effect.gen(function* () {
        const repo = yield* makeBranchFarFromBase();
        let state = seed;
        const random = (below: number) => {
          state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
          return Math.floor((state / 2_147_483_648) * below);
        };
        const pick = (files: ReadonlyArray<ReviewDiffFileStat>) => files[random(files.length)]!;
        let files = yield* repo.read;
        const gone = new Set(["base/1.txt", "base/2.txt", "base/3.txt"]);
        const steps: Array<string> = [];
        for (let step = 0; step < 24; step++) {
          for (let edits = 1 + random(3); edits > 0; edits--) {
            const kind = random(9);
            const present = files.filter((file) => !gone.has(file.path));
            const base = `base/${random(20)}.txt`;
            const target = pick(present).path;
            steps.push(`${step}: ${kind} ${target} ${base}`);
            if (kind === 0) yield* repo.write(target, lines(`edit-${step}`, 1 + random(20)));
            if (kind === 1 && !gone.has(base)) {
              yield* repo.write(base, lines(base.slice(0, -4).replace("/", "-"), 20 + random(20)));
            }
            if (kind === 2 && !gone.has(target)) {
              yield* repo.remove(target).pipe(Effect.ignore);
              gone.add(target);
            }
            if (kind === 3 && !gone.has(base)) {
              yield* repo.remove(base);
              gone.add(base);
            }
            // The text of a file that may be gone: a rename for Git.
            if (kind === 4 || kind === 5) {
              const [folder, number] = base.slice(0, -4).split("/");
              yield* repo.write(
                `renamed/${step}.txt`,
                lines(`${folder}-${number}`, 26 + random(8)),
              );
            }
            if (kind === 6) yield* repo.write(`new/${step}-${edits}.txt`, lines(`new-${step}`, 3));
            if (kind === 7) {
              yield* repo.git(["add", "-A"]);
              yield* repo.git(["commit", "-qm", `step ${step}`, "--allow-empty"]);
            }
            if (kind === 8 && random(3) === 0) {
              yield* repo.write(".gitattributes", `added/${random(9)}*.txt binary\n`);
            }
          }
          if (random(3) > 0) yield* settle;
          files = yield* repo.read;
          assert.deepStrictEqual(files, yield* repo.expected, steps.join("\n"));
        }
        // Most reads must have been short ones for this to mean anything.
        assert.isBelow(repo.commands.filter((command) => command === "--raw --numstat").length, 16);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("gives a file of a cut-off diff a new version whenever its patch may be another", () =>
    Effect.gen(function* () {
      const { cwd, git, write, remove } = yield* makeBranchFarFromBase();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const versions = Effect.gen(function* () {
        yield* settle;
        const { sources } = yield* driver.getReviewDiffPreview({ cwd, baseRef: "main" });
        const source = sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.isTrue(source.truncated);
        return new Map(source.files!.map((file) => [file.path, file.version]));
      });
      const changed = (before: Map<string, unknown>, after: Map<string, unknown>) =>
        [...after].filter(([path, version]) => before.get(path) !== version).map(([path]) => path);

      // Too long to be sent whole.
      yield* write("base/5.txt", lines("rewritten", 9_000));
      yield* write("base/6.txt", "one\n");
      yield* write("base/7.txt", "one\n");
      const first = yield* versions;
      assert.isFalse([...first.values()].includes(undefined));
      assert.deepStrictEqual(changed(first, yield* versions), []);

      // As many lines as before, behind the part of the patch that is sent.
      yield* write("base/6.txt", "two\n");
      yield* remove("base/7.txt");
      const second = yield* versions;
      assert.deepStrictEqual(changed(first, second), ["base/6.txt", "base/7.txt"]);

      // Another commit to compare with may change every patch.
      yield* git(["commit", "-q", "--allow-empty", "-m", "later"]);
      assert.deepStrictEqual(changed(second, yield* versions), [...second.keys()]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("gives the first files of a very big diff a version, and lists the others too", () =>
    Effect.gen(function* () {
      const { base, cwd } = yield* makeBranchFarFromBase();
      const files = Array.from({ length: 2_500 }, (_, index) => ({
        path: index === 0 ? "added/0.txt" : `gone/${index}.txt`,
        previousPath: null,
        additions: 1,
        deletions: 0,
      }));
      yield* settle;
      const sent = yield* ReviewFileStats.withVersions(cwd, base, files);
      assert.deepStrictEqual(
        sent.map((file) => file.path),
        files.map((file) => file.path),
      );
      assert.isDefined(sent[0]!.version);
      assert.isDefined(sent[1_999]!.version);
      assert.isUndefined(sent[2_000]!.version);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
