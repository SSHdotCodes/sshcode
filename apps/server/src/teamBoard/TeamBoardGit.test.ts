import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TeamBoardGit from "./TeamBoardGit.ts";
import { overlapEdits } from "./model.ts";
import { showSignatures } from "../testUtils/signedCommits.ts";

const layer = TeamBoardGit.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "team-board-git-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.live(
  "tracks dirty and committed hunks in separate worktrees and confirms textual collisions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const board = yield* TeamBoardGit.TeamBoardGit;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "board-worktrees-" });
      const lead = path.join(workspace, "lead");
      const sol = path.join(workspace, "sol");
      const neon = path.join(workspace, "neon");
      yield* fs.makeDirectory(lead);
      const cmd = (cwd: string, ...args: string[]) =>
        git.execute({ operation: "test.teamBoard.git", cwd, args });
      yield* cmd(lead, "init", "-q");
      yield* cmd(lead, "config", "user.name", "Fixture");
      yield* cmd(lead, "config", "user.email", "fixture@example.test");
      const write = (cwd: string, changes: Readonly<Record<number, string>> = {}) =>
        fs.writeFileString(
          path.join(cwd, "settings file.ts"),
          Array.from(
            { length: 64 },
            (_, index) => changes[index + 1] ?? `initial ${index + 1}`,
          ).join("\n") + "\n",
        );
      yield* write(lead);
      yield* cmd(lead, "add", "--all");
      yield* cmd(lead, "commit", "-m", "Baseline");
      const base = (yield* board.head(lead))!;
      yield* cmd(lead, "worktree", "add", "-b", "sol", sol);
      yield* cmd(lead, "worktree", "add", "-b", "neon", neon);
      expect(yield* board.repository(sol)).toEqual(yield* board.repository(neon));
      expect((yield* board.repository(sol))?.name).toBe("lead");
      yield* write(sol, { 24: "sol change" });
      yield* write(neon, { 38: "neon change" });
      const first = (yield* board.inspect(sol, base))!;
      const second = (yield* board.inspect(neon, base))!;
      expect(first.files).toEqual([{ path: "settings file.ts", ranges: [{ start: 24, end: 24 }] }]);
      expect(second.files[0]?.ranges[0]?.start).toBe(38);
      expect(overlapEdits(first.files[0]!, second.files[0]!)).toBe(false);
      expect(yield* board.inspect(sol, base, first)).toBe(first);
      yield* cmd(sol, "commit", "-am", "Sol change");
      yield* cmd(neon, "commit", "-am", "Neon change");
      const a = (yield* board.inspect(sol, base, first))!;
      const b = (yield* board.inspect(neon, base, second))!;
      expect(a.committed.has("settings file.ts")).toBe(true);
      expect(yield* board.conflicts(sol, a.head, b.head)).toEqual(new Set());
      yield* write(neon, { 24: "different change at line 24", 38: "neon change" });
      yield* cmd(neon, "commit", "-am", "Real overlap");
      const c = (yield* board.inspect(neon, base, b))!;
      expect(yield* board.conflicts(sol, a.head, c.head)).toEqual(new Set(["settings file.ts"]));
      expect(yield* board.head(sol)).toBe(a.head);
      expect(yield* board.head(neon)).toBe(c.head);
      expect(yield* board.worktreeBase(sol)).toBe(base);
      expect(yield* board.worktreeBase(neon)).toBe(base);
    }).pipe(Effect.provide(layer)),
);

const lines = (count: number, changes: Readonly<Record<number, string>> = {}, tag = "line") =>
  Array.from({ length: count }, (_, index) => changes[index + 1] ?? `${tag} ${index + 1}`).join(
    "\n",
  ) + "\n";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const board = yield* TeamBoardGit.TeamBoardGit;
  const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "board-review-" });
  const lead = path.join(workspace, "lead");
  yield* fs.makeDirectory(lead);
  const cmd = (cwd: string, ...args: string[]) =>
    git.execute({ operation: "test.teamBoard.review", cwd, args });
  yield* cmd(lead, "init", "-q");
  yield* cmd(lead, "config", "user.name", "Fixture");
  yield* cmd(lead, "config", "user.email", "fixture@example.test");
  yield* fs.writeFileString(path.join(lead, "small.ts"), lines(64));
  yield* fs.writeFileString(path.join(lead, "big.txt"), lines(20_000));
  yield* cmd(lead, "add", "--all");
  yield* cmd(lead, "commit", "-qm", "Baseline");
  const base = (yield* board.head(lead))!;
  const worktree = (name: string) =>
    Effect.gen(function* () {
      const dir = path.join(workspace, name);
      yield* cmd(lead, "worktree", "add", "-q", "-b", name, dir);
      return dir;
    });
  return { fs, path, cmd, board, lead, base, worktree, workspace };
});

it.live("retains small hunks when a neighboring file exceeds the patch budget", () =>
  Effect.gen(function* () {
    const { fs, path, board, base, worktree } = yield* setup;
    const sol = yield* worktree("sol");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "sol edit" }));
    const before = (yield* board.inspect(sol, base))!;
    expect(before.files).toEqual([{ path: "small.ts", ranges: [{ start: 10, end: 10 }] }]);
    // A formatter or lockfile rewrite: > 512 KiB of diff output.
    yield* fs.writeFileString(path.join(sol, "big.txt"), lines(20_000, {}, "rewritten line"));
    const after = (yield* board.inspect(sol, base, before))!;
    const small = after.files.find((file) => file.path === "small.ts");
    expect(small?.ranges).toEqual([{ start: 10, end: 10 }]);
    expect(after.files.find(({ path }) => path === "big.txt")?.ranges).toEqual([]);
    expect(overlapEdits(small!, { path: "small.ts", ranges: [{ start: 60, end: 60 }] })).toBe(
      false,
    );
  }).pipe(Effect.provide(layer)),
);

it.live.each([
  { name: "", relative: "false" },
  // Git lists the paths of a diff or a log from the folder it runs in then.
  { name: ", with diff.relative on", relative: "true" },
])(
  "finds the edited lines when the project is a folder inside its repository$name",
  ({ relative }) =>
    Effect.gen(function* () {
      const { fs, path, cmd, board, lead } = yield* setup;
      yield* cmd(lead, "config", "diff.relative", relative);
      const project = path.join(lead, "packages", "app");
      yield* fs.makeDirectory(project, { recursive: true });
      yield* fs.writeFileString(path.join(project, "page.ts"), lines(64));
      yield* cmd(lead, "add", "--all");
      yield* cmd(lead, "commit", "-qm", "App");
      const base = (yield* board.head(project))!;
      yield* fs.writeFileString(path.join(project, "page.ts"), lines(64, { 10: "edit" }));
      const edited = [{ path: "packages/app/page.ts", ranges: [{ start: 10, end: 10 }] }];
      expect((yield* board.inspect(project, base))!.files).toEqual(edited);
      yield* cmd(project, "commit", "-qam", "Edit");
      expect((yield* board.inspect(project, base))!.files).toEqual(edited);
    }).pipe(Effect.provide(layer)),
);

it.live("parses hunks with user diff.noprefix enabled", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, lead, base, worktree } = yield* setup;
    const sol = yield* worktree("sol");
    yield* cmd(lead, "config", "diff.noprefix", "true");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "sol edit" }));
    const state = (yield* board.inspect(sol, base))!;
    expect(state.files).toEqual([{ path: "small.ts", ranges: [{ start: 10, end: 10 }] }]);
  }).pipe(Effect.provide(layer)),
);

it.live("does not write merge-tree objects into the shared store", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, lead, base, worktree } = yield* setup;
    const sol = yield* worktree("sol");
    const neon = yield* worktree("neon");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "sol" }));
    yield* fs.writeFileString(path.join(neon, "small.ts"), lines(64, { 10: "neon" }));
    yield* cmd(sol, "commit", "-qam", "Sol");
    yield* cmd(neon, "commit", "-qam", "Neon");
    const a = (yield* board.inspect(sol, base))!;
    const b = (yield* board.inspect(neon, base))!;
    const count = Effect.map(cmd(lead, "count-objects", "-v"), ({ stdout }) =>
      Number(/^count: (\d+)$/mu.exec(stdout)?.[1] ?? "-1"),
    );
    const objectsBefore = yield* count;
    expect(yield* board.conflicts(sol, a.head, b.head)).toEqual(new Set(["small.ts"]));
    expect(yield* count).toBe(objectsBefore);
  }).pipe(Effect.provide(layer)),
);

it.live("recognizes that the same edit after a fast-forward handoff merges cleanly", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, base, worktree } = yield* setup;
    const sol = yield* worktree("sol");
    const neon = yield* worktree("neon");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "sol fix" }));
    yield* cmd(sol, "commit", "-qam", "Sol fix");
    // "Opus fixed X in abc1234; merge it instead of redoing it." Neon does exactly that.
    yield* cmd(neon, "merge", "-q", "--ff-only", "sol");
    const a = (yield* board.inspect(sol, base))!;
    const b = (yield* board.inspect(neon, base))!;
    expect(a.committed.has("small.ts")).toBe(true);
    expect(b.files).toEqual([]);
    expect(yield* board.conflicts(sol, a.head, b.head)).toEqual(new Set());
  }).pipe(Effect.provide(layer)),
);

it.live("excludes dirty paths present at the start of main-checkout observation", () =>
  Effect.gen(function* () {
    const { fs, path, board, lead } = yield* setup;
    // The user left an edit in the main checkout before any chat started.
    yield* fs.writeFileString(path.join(lead, "small.ts"), lines(64, { 30: "user's old edit" }));
    const head = (yield* board.head(lead))!;
    const baseline = (yield* board.dirty(lead))!;
    expect(baseline).toEqual(new Set(["small.ts"]));
    yield* fs.writeFileString(path.join(lead, "big.txt"), lines(20_000, { 45: "new edit" }));
    const state = (yield* board.inspect(lead, head, undefined, baseline))!;
    expect(state.files).toEqual([{ path: "big.txt", ranges: [{ start: 45, end: 45 }] }]);
  }).pipe(Effect.provide(layer)),
);

it.live("returns unknown when a worktree has been deleted", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, lead, base, worktree } = yield* setup;
    const sol = yield* worktree("sol");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "sol" }));
    const first = (yield* board.inspect(sol, base))!;
    yield* cmd(lead, "worktree", "remove", "--force", sol);
    expect(yield* fs.exists(sol)).toBe(false);
    expect(yield* board.inspect(sol, base, first)).toBeUndefined();
    expect(yield* board.conflicts(sol, first.head, first.head)).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("retains a marked-stale snapshot when a background refresh times out", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "team-board-refresh-" });
    const entered = yield* Deferred.make<void>();
    const head = "a".repeat(40);
    let blocked = false;
    const board = yield* Layer.build(
      TeamBoardGit.layer.pipe(
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: (request) => {
              expect(request.priority).toBe("background");
              expect(request.timeoutMs).toBe(15_000);
              return blocked
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: `# branch.oid ${head}\0`,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
            },
          }),
        ),
      ),
    );
    const service = yield* TeamBoardGit.TeamBoardGit.pipe(Effect.provide(board));
    const good = (yield* service.inspect(cwd, head))!;
    blocked = true;
    const refresh = yield* service.inspect(cwd, head, good).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    yield* TestClock.adjust("15 seconds");
    const stale = yield* Fiber.join(refresh);
    expect(stale).toEqual({ ...good, stale: true });
    blocked = false;
    expect((yield* service.inspect(cwd, head, stale))?.stale).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("leaves Git alone for a checkout that is no longer on disk", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "team-board-gone-" });
    const cwd = path.join(parent, "removed-worktree");
    const head = "b".repeat(40);
    let calls = 0;
    const board = yield* Layer.build(
      TeamBoardGit.layer.pipe(
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: () => {
              calls += 1;
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: `${head}\n`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            },
          }),
        ),
      ),
    );
    const service = yield* TeamBoardGit.TeamBoardGit.pipe(Effect.provide(board));
    expect(yield* service.head(cwd)).toBeUndefined();
    expect(yield* service.head(cwd)).toBeUndefined();
    expect(calls).toBe(0);
    // A worktree created at that path later is picked up once the recheck time has passed.
    yield* fs.makeDirectory(cwd);
    expect(yield* service.head(cwd)).toBeUndefined();
    expect(calls).toBe(0);
    yield* TestClock.adjust("15 seconds");
    expect(yield* service.head(cwd)).toBe(head);
    expect(calls).toBe(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("asks Git once a minute, however many ask, whether a plain folder is a repository", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "team-board-plain-" });
    let calls = 0;
    let exitCode = 128;
    const board = yield* Layer.build(
      TeamBoardGit.layer.pipe(
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: () => {
              calls += 1;
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(exitCode),
                stdout: exitCode === 0 ? `${cwd}/.git\n` : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            },
          }),
        ),
      ),
    );
    const { repository } = yield* TeamBoardGit.TeamBoardGit.pipe(Effect.provide(board));
    const asks = Effect.forEach(Array.from({ length: 60 }), () => repository(cwd), {
      concurrency: "unbounded",
    });
    expect(new Set(yield* asks)).toEqual(new Set([undefined]));
    yield* asks;
    expect(calls).toBe(1);
    // A failure that says nothing about the folder is not remembered.
    yield* TestClock.adjust("1 minute");
    exitCode = 1;
    expect(yield* repository(cwd)).toBeUndefined();
    exitCode = 0;
    expect(yield* repository(cwd)).toBeDefined();
    expect(calls).toBe(3);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("skips completed read, search and MCP tools but refreshes on completed writes", () => {
  for (const toolName of [
    "Read",
    "Grep",
    "Glob",
    "file-read",
    "mcp__server__Edit",
    "server.write",
  ]) {
    expect(
      TeamBoardGit.shouldRefreshAfterTool({ type: "dynamic_tool", status: "completed", toolName }),
    ).toBe(false);
  }
  expect(TeamBoardGit.shouldRefreshAfterTool({ type: "file_search", status: "completed" })).toBe(
    false,
  );
  expect(
    TeamBoardGit.shouldRefreshAfterTool({ type: "command_execution", status: "completed" }),
  ).toBe(true);
  expect(TeamBoardGit.shouldRefreshAfterTool({ type: "file_change", status: "running" })).toBe(
    false,
  );
  expect(TeamBoardGit.shouldRefreshAfterTool({ type: "file_change", status: "completed" })).toBe(
    true,
  );
});

it.live("treats new and untracked copies of the same file as a whole-file overlap", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, base, worktree } = yield* setup;
    const a = yield* worktree("new-a");
    const b = yield* worktree("new-b");
    yield* fs.writeFileString(path.join(a, "new.ts"), "export const a = 1;\n");
    yield* fs.writeFileString(path.join(b, "new.ts"), "export const b = 2;\n");
    const aState = (yield* board.inspect(a, base))!;
    const bState = (yield* board.inspect(b, base))!;
    expect(aState.files[0]).toMatchObject({ path: "new.ts", newFile: true, ranges: [] });
    expect(overlapEdits(aState.files[0]!, bState.files[0]!)).toBe(true);
    yield* cmd(b, "add", "new.ts");
    const staged = (yield* board.inspect(b, base, bState))!;
    expect(overlapEdits(aState.files[0]!, staged.files[0]!)).toBe(true);
    yield* cmd(b, "commit", "-qm", "Add the other new file");
    const committed = (yield* board.inspect(b, base, staged))!;
    expect(overlapEdits(aState.files[0]!, committed.files[0]!)).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.live("credits a sibling's imported handoff paths only to the sibling", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, base, worktree } = yield* setup;
    const sibling = yield* worktree("handoff");
    const merge = yield* worktree("merge");
    const fastForward = yield* worktree("fast-forward");
    yield* fs.writeFileString(path.join(sibling, "sibling.ts"), "export const sibling = 1;\n");
    yield* cmd(sibling, "add", "sibling.ts");
    yield* cmd(sibling, "commit", "-qm", "Sibling handoff");
    yield* fs.writeFileString(path.join(merge, "own.ts"), "export const own = 2;\n");
    yield* cmd(merge, "add", "own.ts");
    yield* cmd(merge, "commit", "-qm", "Local edit");
    yield* cmd(merge, "merge", "--no-ff", "--no-edit", "handoff");
    yield* cmd(fastForward, "merge", "--ff-only", "handoff");
    const merged = (yield* board.inspect(merge, base))!;
    const forwarded = (yield* board.inspect(fastForward, base))!;
    expect([...merged.committed]).toEqual(["own.ts"]);
    expect(merged.files.map(({ path }) => path)).toEqual(["own.ts"]);
    expect(forwarded.files).toEqual([]);
    expect((yield* board.inspect(sibling, base))?.files.map(({ path }) => path)).toEqual([
      "sibling.ts",
    ]);
  }).pipe(Effect.provide(layer)),
);

const commitFiles = (
  { fs, path, cmd }: Effect.Success<typeof setup>,
  dir: string,
  names: ReadonlyArray<string>,
) =>
  Effect.forEach(
    names,
    (name) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(path.join(dir, name), `export const value = "${name}";\n`);
        yield* cmd(dir, "add", name);
        yield* cmd(dir, "commit", "-qm", `Add ${name}`);
      }),
    { discard: true },
  );
const paths = (state: { readonly files: ReadonlyArray<{ readonly path: string }> }) =>
  state.files.map(({ path }) => path).toSorted();

it.live(
  "without reflogs a fast-forward from another worktree credits only this branch's edits",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { cmd, board, base, lead, worktree } = fixture;
      yield* cmd(lead, "config", "core.logAllRefUpdates", "false");
      const other = yield* worktree("sibling");
      const own = yield* worktree("own");
      yield* commitFiles(fixture, other, ["theirs.ts"]);
      yield* cmd(own, "merge", "--ff-only", "sibling");
      yield* commitFiles(fixture, own, ["mine.ts"]);
      expect((yield* cmd(own, "reflog", "show", "HEAD")).stdout).toBe("");
      expect(paths((yield* board.inspect(own, base))!)).toEqual(["mine.ts"]);
    }).pipe(Effect.provide(layer)),
);

it.live("without reflogs an orphan checkout still owns its root commit", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { cmd, board, lead, worktree } = fixture;
    yield* cmd(lead, "config", "core.logAllRefUpdates", "false");
    const own = yield* worktree("own");
    yield* cmd(own, "switch", "--orphan", "clean");
    yield* commitFiles(fixture, own, ["first.ts"]);
    yield* commitFiles(fixture, own, ["second.ts"]);
    const base = (yield* board.worktreeBase(own)) ?? (yield* board.head(own))!;
    expect(paths((yield* board.inspect(own, base))!)).toEqual(["first.ts", "second.ts"]);
  }).pipe(Effect.provide(layer)),
);

it.live("without reflogs a checkout from another agent's branch excludes that agent's work", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { cmd, board, lead, worktree } = fixture;
    yield* cmd(lead, "config", "core.logAllRefUpdates", "false");
    const parent = yield* worktree("parent");
    yield* commitFiles(fixture, parent, ["parent.ts"]);
    const own = yield* worktree("own");
    yield* cmd(own, "reset", "--hard", "parent");
    const start = (yield* board.head(parent))!;
    yield* commitFiles(fixture, own, ["mine.ts"]);
    expect(yield* board.worktreeBase(own)).toBe(start);
    expect(paths((yield* board.inspect(own, start))!)).toEqual(["mine.ts"]);
  }).pipe(Effect.provide(layer)),
);

it.live("keeps files committed before the first board scan without a reflog", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { cmd, board, lead, worktree } = fixture;
    yield* cmd(lead, "config", "core.logAllRefUpdates", "false");
    const own = yield* worktree("own");
    yield* commitFiles(fixture, own, ["early.ts"]);
    const base = (yield* board.worktreeBase(own)) ?? (yield* board.head(own))!;
    expect(paths((yield* board.inspect(own, base))!)).toEqual(["early.ts"]);
  }).pipe(Effect.provide(layer)),
);

it.live(
  "without reflogs keeps a pushed branch's own files and finds the first-parent base across a merge",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { cmd, board, base, lead, worktree, fs } = fixture;
      yield* cmd(lead, "config", "core.logAllRefUpdates", "false");
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "board-remote-" });
      const initialBranch = (yield* cmd(lead, "branch", "--show-current")).stdout.trim();
      yield* cmd(remote, "init", "--bare", "-b", initialBranch);
      yield* cmd(lead, "remote", "add", "origin", remote);
      yield* cmd(lead, "push", "-u", "origin", initialBranch);

      // 1. Pushing own branch to origin/own must not erase its committed files.
      const own = yield* worktree("own");
      yield* commitFiles(fixture, own, ["pushed.ts"]);
      yield* cmd(own, "push", "-u", "origin", "own");
      expect(yield* board.worktreeBase(own)).toBe(base);
      expect(paths((yield* board.inspect(own, base))!)).toEqual(["pushed.ts"]);

      // 2. Merging a sibling branch before the first scan must still pick the first-parent base.
      const sibling = yield* worktree("sibling");
      yield* commitFiles(fixture, sibling, ["theirs.ts"]);
      const merged = yield* worktree("merged");
      yield* commitFiles(fixture, merged, ["early.ts"]);
      yield* cmd(merged, "merge", "--no-ff", "-m", "merge sibling", "sibling");
      yield* commitFiles(fixture, merged, ["after.ts"]);
      expect(yield* board.worktreeBase(merged)).toBe(base);
      expect(paths((yield* board.inspect(merged, base))!)).toEqual(["after.ts", "early.ts"]);
    }).pipe(Effect.provide(layer)),
);

it.live("a worktree that checks out a branch 60 commits ahead lists only the file it writes", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { fs, path, cmd, board, base, worktree } = fixture;
    const ahead = yield* worktree("ahead");
    yield* commitFiles(
      fixture,
      ahead,
      Array.from({ length: 60 }, (_, i) => `branch-${i}.ts`),
    );
    const reviewer = yield* worktree("reviewer");
    yield* cmd(reviewer, "checkout", "-q", "--detach", "ahead");
    yield* fs.writeFileString(path.join(reviewer, "review.test.ts"), "export {};\n");
    expect(paths((yield* board.inspect(reviewer, base))!)).toEqual(["review.test.ts"]);
  }).pipe(Effect.provide(layer)),
);

it.live("an own commit stays listed after HEAD leaves it and comes back", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { cmd, board, base, worktree } = fixture;
    const sol = yield* worktree("sol");
    yield* commitFiles(fixture, sol, ["own.ts"]);
    // Elsewhere and back: a checkout to the base, then a fast-forward onto its own commit.
    yield* cmd(sol, "checkout", "-q", "-b", "elsewhere", base);
    yield* cmd(sol, "merge", "-q", "--ff-only", "sol");
    const state = (yield* board.inspect(sol, base))!;
    expect(paths(state)).toEqual(["own.ts"]);
    expect(state.committed.has("own.ts")).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.live("a rebase onto a moved base keeps the picked commits and drops the upstream's", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { cmd, board, base, worktree } = fixture;
    const sol = yield* worktree("sol");
    yield* commitFiles(fixture, sol, ["a.ts", "b.ts"]);
    const moved = yield* worktree("moved");
    yield* commitFiles(fixture, moved, ["upstream-1.ts", "upstream-2.ts"]);
    yield* cmd(sol, "rebase", "-q", "moved");
    expect(paths((yield* board.inspect(sol, base))!)).toEqual(["a.ts", "b.ts"]);
  }).pipe(Effect.provide(layer)),
);

it.live("a hard reset to another branch's tip lists nothing from that branch", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { cmd, board, base, worktree } = fixture;
    const other = yield* worktree("other");
    yield* commitFiles(fixture, other, ["theirs-1.ts", "theirs-2.ts"]);
    const sol = yield* worktree("sol");
    yield* cmd(sol, "reset", "-q", "--hard", "other");
    expect(paths((yield* board.inspect(sol, base))!)).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.live("a reset to before the base still lists the edits made there", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { fs, path, cmd, board, lead, worktree } = fixture;
    yield* commitFiles(fixture, lead, ["later.ts"]);
    const base = (yield* board.head(lead))!;
    const sol = yield* worktree("sol");
    yield* cmd(sol, "reset", "-q", "--hard", "HEAD~1");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "sol edit" }));
    expect(paths((yield* board.inspect(sol, base))!)).toEqual(["small.ts"]);
  }).pipe(Effect.provide(layer)),
);

it.live(
  "merge rule: a file/directory clash conflicts, and each step merges onto the steps before it",
  () =>
    Effect.gen(function* () {
      const { fs, path, cmd, board, base, worktree } = yield* setup;
      // The review's case: one member commits a file `slot`, another `slot/entry`.
      const leaf = yield* worktree("leaf");
      const directory = yield* worktree("directory");
      yield* fs.writeFileString(path.join(leaf, "slot"), "leaf\n");
      yield* cmd(leaf, "add", "slot");
      yield* cmd(leaf, "commit", "-qm", "Leaf");
      yield* fs.makeDirectory(path.join(directory, "slot"));
      yield* fs.writeFileString(path.join(directory, "slot", "entry"), "entry\n");
      yield* cmd(directory, "add", "slot/entry");
      yield* cmd(directory, "commit", "-qm", "Directory");
      const a = (yield* board.inspect(leaf, base))!;
      const b = (yield* board.inspect(directory, base))!;
      expect((yield* board.conflicts(leaf, a.head, b.head))?.size).toBeGreaterThan(0);
      const steps = (yield* board.mergeSteps(leaf, [a.head.slice(0, 12), b.head]))!;
      expect(steps[0]!.size).toBe(0);
      expect(steps[1]!.size).toBeGreaterThan(0);
      // Three members: the third is checked against what the first two produce together.
      const one = yield* worktree("one");
      const two = yield* worktree("two");
      const three = yield* worktree("three");
      yield* fs.writeFileString(path.join(one, "small.ts"), lines(64, { 10: "one" }));
      yield* fs.writeFileString(path.join(two, "added.ts"), "two\n");
      yield* fs.writeFileString(path.join(three, "added.ts"), "three\n");
      yield* cmd(one, "commit", "-qam", "One");
      yield* cmd(two, "add", "added.ts");
      yield* cmd(two, "commit", "-qm", "Two");
      yield* cmd(three, "add", "added.ts");
      yield* cmd(three, "commit", "-qm", "Three");
      const heads = [
        (yield* board.inspect(one, base))!.head,
        (yield* board.inspect(two, base))!.head,
        (yield* board.inspect(three, base))!.head,
      ];
      const chain = (yield* board.mergeSteps(one, heads))!;
      expect(chain.map((step) => [...step])).toEqual([[], [], ["added.ts"]]);
    }).pipe(Effect.provide(layer)),
);

it.live("checks a single handoff against the lead target and stops after its conflict", () =>
  Effect.gen(function* () {
    const { fs, path, cmd, board, lead, worktree } = yield* setup;
    const sol = yield* worktree("sol");
    const later = yield* worktree("later");
    yield* fs.writeFileString(path.join(lead, "small.ts"), lines(64, { 10: "Lead" }));
    yield* cmd(lead, "commit", "-qam", "Lead");
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "Sol" }));
    yield* cmd(sol, "commit", "-qam", "Sol");
    const first = (yield* board.head(sol))!;
    const laterHead = (yield* board.head(later))!;
    const target = (yield* board.head(lead))!;
    expect(yield* board.mergeSteps(lead, [first], target)).toEqual([new Set(["small.ts"])]);
    expect(yield* board.mergeSteps(lead, [first, laterHead], target)).toEqual([
      new Set(["small.ts"]),
    ]);
    yield* fs.writeFileString(path.join(sol, "small.ts"), lines(64, { 10: "Sol revised" }));
    yield* cmd(sol, "commit", "-qam", "Sol revised", "--amend");
    expect(yield* board.head(lead, "sol")).not.toBe(first);
  }).pipe(Effect.provide(layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "lists the files of signed commits where Git is set to show signatures",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const board = yield* TeamBoardGit.TeamBoardGit;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "board-signed-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.teamBoard.signed", cwd, args });
      yield* git(["init", "-q"]);
      yield* git(["config", "user.name", "Fixture"]);
      yield* git(["config", "user.email", "fixture@example.test"]);
      yield* showSignatures(yield* fs.makeTempDirectoryScoped({ prefix: "board-signer-" }), git);
      yield* git(["commit", "-S", "--allow-empty", "-m", "Baseline"]);
      const base = (yield* board.head(cwd))!;
      expect(yield* board.worktreeBase(cwd)).toBe(base);
      yield* fs.writeFileString(path.join(cwd, "one.ts"), "one\n");
      yield* git(["add", "--all"]);
      yield* git(["commit", "-S", "-m", "One"]);
      expect((yield* board.inspect(cwd, base))?.committed).toEqual(new Set(["one.ts"]));
    }).pipe(Effect.provide(layer), Effect.scoped),
);
