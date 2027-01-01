import {
  GitCommandError,
  WORKTREE_REPOSITORY_LIMIT,
  type ServerSettings,
  type WorktreeCleanupRules,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { keptWorktreePath } from "./keptWorktreePath.ts";

// What Git keeps in its directory while an operation is paused. Status can be clean meanwhile,
// with local edits only in the operation's autostash.
const PAUSED_OPERATION_STATES = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  // Holds the rest of a multi-commit pick or revert after `git commit` ends a conflict.
  "sequencer",
  "BISECT_LOG",
];

/** The checks that keep a checkout and the work it contains from being deleted. */
export const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  // Reftable repositories store a single stopped pick or revert as a ref, with no file.
  const pausedOperationRef = Effect.fn("StorageCleanup.pausedOperationRef")(function* (
    cwd: string,
  ) {
    for (const ref of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const result = yield* git.execute({
        operation: "StorageCleanup.pausedOperationRef",
        cwd,
        args: ["show-ref", "--exists", ref],
        allowNonZeroExit: true,
      });
      // Exit code 2 means the ref is missing. Keep the worktree on any other failure.
      if (result.exitCode !== 2) return true;
    }
    return false;
  });

  // Whether a checkout is busy or no longer on the expected branch. Two small Git reads,
  // since every worktree in a sweep is asked; statusDetailsLocal also diffs and
  // counts.
  const checkoutBlocked = Effect.fn("StorageCleanup.checkoutBlocked")(function* (
    cwd: string,
    // Nested worktrees and Review storage have no expected branch from a chat.
    branch?: string | null,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.checkoutBlocked",
        command: "git",
        cwd,
        detail,
      });
    // Null when cwd is not a repository, or is gone. Git's own messages are
    // matched, so they must not be translated.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.checkoutBlocked",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      // Newer Git reports a broken worktree link as an invalid gitfile, not "not a git repository".
      const stderr = result.stderr.toLowerCase();
      if (
        stderr.includes("not a git repository") ||
        stderr.includes("gitfile does not point to a valid repository")
      )
        return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    // Git refuses to remove a locked worktree or one with submodules, but does
    // not check either condition when removing the checkout that contains it.
    const markers =
      branch === undefined
        ? [...PAUSED_OPERATION_STATES, "locked", "modules"]
        : PAUSED_OPERATION_STATES;
    const paths = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      "--git-path",
      "reftable",
      ...markers.flatMap((name) => ["--git-path", name]),
    ]);
    if (paths === null) return true;
    const [index, reftable, ...states] = paths.stdout.trimEnd().split(/\r?\n/);
    if (!index || !reftable || states.length !== markers.length) return true;
    // Another Git process is writing to this checkout.
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    for (const state of states) {
      if (yield* fs.exists(path.resolve(cwd, state))) return true;
    }
    if ((yield* fs.exists(path.resolve(cwd, reftable))) && (yield* pausedOperationRef(cwd)))
      return true;
    if (branch === undefined) return false;
    // Exits 1 for a detached HEAD. Reads the full ref name, which is never
    // shortened to "heads/<branch>" when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    const ref = head.exitCode === 0 ? head.stdout.trim() : "";
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length).trim() : null;
    // Status output writes a detached HEAD as "(detached)", so a branch named
    // with a leading "(" has always been read as one.
    return (name?.startsWith("(") ? null : name) !== branch;
  });

  const keptPath = (cwd: string, settings: ServerSettings) =>
    keptWorktreePath(cwd, settings.storageCleanup.keptPaths).pipe(
      Effect.provideService(Path.Path, path),
    );

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: Pick<WorktreeCleanupRules, "worktreeKeepWhen">,
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=all",
      ],
      maxOutputBytes: 64 * 1024,
    });
    if (status.stdoutTruncated) return "it has too many local changes to check";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      count++;
      if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const ignored = yield* git.execute({
      operation: "StorageCleanup.ignoredFiles",
      cwd,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      maxOutputBytes: 64 * 1024,
    });
    if (ignored.stdoutTruncated) return "it has too many ignored files to check";
    const file = ignored.stdout
      .split("\0")
      .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
    return file === undefined ? null : `has ignored files (${file})`;
  });

  /** Repositories in `root` that Git does not track, in ignored folders too. Null: too many. */
  const innerRepositories = Effect.fn("WorktreeChecks.innerRepositories")(function* (
    root: string,
    skipPackages: boolean,
  ) {
    // Ignore no directories by default, even build output. Git reports embedded repositories
    // with a trailing slash. Ask for HEAD too, for bare repositories. These are the only
    // exclusions Git reads, so it can skip installed packages without walking them first.
    const nested = yield* git.execute({
      operation: "WorktreeChecks.nestedRepositories",
      cwd: root,
      args: [
        "ls-files",
        "--others",
        "--exclude=*",
        "--exclude=!*/",
        "--exclude=!.git",
        "--exclude=!HEAD",
        ...(skipPackages ? ["--exclude=node_modules/"] : []),
        "-z",
      ],
      maxOutputBytes: 64 * 1024,
    });
    if (nested.stdoutTruncated) return null;
    const repositories: string[] = [];
    for (const entry of nested.stdout.split("\0")) {
      if (!entry) continue;
      const target = path.resolve(root, entry);
      const repository = entry.endsWith("/") ? target : path.dirname(target);
      if (
        entry.endsWith("/") ||
        path.basename(entry) === ".git" ||
        (yield* fs.exists(path.join(repository, "objects")))
      )
        repositories.push(repository);
    }
    return repositories;
  });

  // Builds fetch repositories: Xcode and SwiftPM keep a mirror and a checkout of every package. In an
  // ignored folder, one that holds nothing of its own goes like the rest of the build.
  const isFetchedCopy = Effect.fn("StorageCleanup.isFetchedCopy")(function* (
    worktree: string,
    repository: string,
    skipPackages: boolean,
  ) {
    /** What Git prints, or null when it fails or prints too much. */
    const ask = (cwd: string, ...args: string[]) =>
      git
        .execute({
          operation: "StorageCleanup.isFetchedCopy",
          cwd,
          args,
          allowNonZeroExit: true,
          maxOutputBytes: 64 * 1024,
        })
        .pipe(
          Effect.map((result) =>
            result.exitCode === 0 && !result.stdoutTruncated ? result.stdout.trim() : null,
          ),
        );
    if ((yield* ask(worktree, "check-ignore", "--", repository)) === null) return false;
    const origin = yield* ask(repository, "config", "--get", "remote.origin.url");
    if (!origin) return false;
    // It may come from another folder, and be all that is left of it.
    if (
      !/^(?:https?|ssh|git):\/\/|^[\w.-]+@[\w.-]+:/u.test(origin) &&
      !(yield* fs.exists(path.resolve(repository, origin.replace(/^file:\/\//u, ""))))
    )
      return false;
    const worktrees = yield* ask(repository, "worktree", "list", "--porcelain");
    if (worktrees?.match(/^worktree /gmu)?.length !== 1) return false;
    if ((yield* ask(repository, "rev-parse", "--is-bare-repository")) !== "false")
      return (
        (yield* ask(repository, "config", "--get-all", "remote.origin.fetch")) === "+refs/*:refs/*"
      );
    const status = "status --porcelain --untracked-files=normal --ignore-submodules=none";
    const commits = "rev-list --max-count=1 HEAD --branches --not --remotes";
    for (const args of [
      status.split(" "),
      ["for-each-ref", "refs/stash"],
      commits.split(" "),
      [
        "submodule",
        "foreach",
        "--quiet",
        "--recursive",
        `git ${status} && git for-each-ref refs/stash && git ${commits}`,
      ],
    ])
      if ((yield* ask(repository, ...args)) !== "") return false;
    return (yield* innerRepositories(repository, skipPackages))?.length === 0;
  });

  const nestedWorktreeReason = Effect.fnUntraced(function* (
    candidate: string,
    rules: Pick<WorktreeCleanupRules, "worktreeKeepWhen">,
    settings: ServerSettings,
  ) {
    if (yield* checkoutBlocked(candidate))
      return "is locked, has submodules or has a paused Git operation";
    if (yield* keptPath(candidate, settings)) return "contains a kept file";
    if ((yield* git.countLooseCommits({ cwd: candidate })) > 0) return "has commits on no branch";
    return yield* localChangesReason(candidate, rules);
  });

  // Git says nothing of a worktree in an ignored folder, such as the one Claude gives a subagent,
  // and would remove it with this one.
  const repositoriesAtRisk = Effect.fn("WorktreeChecks.repositoriesAtRisk")(function* (
    cwd: string,
    rules: Pick<WorktreeCleanupRules, "worktreeKeepWhen">,
    serverSettings: ServerSettings,
    mode: "worktrees" | "cleanup" | "manual",
  ) {
    const root = yield* fs.realPath(cwd);
    // Cleanup only needs the first reason to stop. A person needs a short list of names.
    const manual = mode === "manual";
    const limit = manual ? WORKTREE_REPOSITORY_LIMIT + 1 : 1;
    const found: { path: string; reason: string }[] = [];
    const registered = new Set<string>();
    for (const folder of yield* git.listWorktreePaths(cwd)) {
      const realFolder = yield* fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
      const candidate = inside(root, realFolder)
        ? realFolder
        : inside(root, folder)
          ? folder
          : null;
      if (candidate === null) continue;
      registered.add(pathKey(candidate));
      const reason = yield* nestedWorktreeReason(candidate, rules, serverSettings);
      if (reason === null) continue;
      const relative = path.relative(root, candidate);
      found.push({ path: relative, reason: `a Git worktree inside it (${relative}) ${reason}` });
      if (found.length === limit) return found;
    }
    if (mode === "worktrees") return found;
    const repositories = yield* innerRepositories(root, manual);
    if (repositories === null) return null;
    for (const repository of repositories) {
      if (registered.has(pathKey(repository)) || (yield* isFetchedCopy(root, repository, manual)))
        continue;
      found.push({
        path: path.relative(root, repository),
        reason: "a separate Git repository is inside it",
      });
      if (found.length === limit) break;
    }
    return found;
  });

  const worktreeInsideReason = Effect.fn("StorageCleanup.worktreeInsideReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
    settings: ServerSettings,
    lookForRepositories = true,
  ) {
    const found = yield* repositoriesAtRisk(
      cwd,
      rules,
      settings,
      lookForRepositories ? "cleanup" : "worktrees",
    );
    return found === null
      ? "it has too many nested repositories to check"
      : (found[0]?.reason ?? null);
  });

  const nestedRepositories = Effect.fn("WorktreeChecks.nestedRepositories")(function* (
    cwd: string,
    settings: ServerSettings,
  ) {
    const found = yield* repositoriesAtRisk(
      cwd,
      { worktreeKeepWhen: "any-local-files" },
      settings,
      "manual",
    );
    if (found === null) return null;
    if (found.length === 0) return undefined;
    return {
      paths: found
        .slice(0, WORKTREE_REPOSITORY_LIMIT)
        .map((entry) => entry.path.split(path.sep).join("/")),
      more: found.length > WORKTREE_REPOSITORY_LIMIT,
    };
  });

  return {
    pathKey,
    inside,
    checkoutBlocked,
    keptPath,
    localChangesReason,
    worktreeInsideReason,
    nestedRepositories,
  };
});
