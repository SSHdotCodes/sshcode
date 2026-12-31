import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ProcessRunner from "../processRunner.ts";

// A rebase that stopped at a conflict leaves the mark of a cherry-pick too, so it comes first.
const MARKS = [
  ["rebase-merge", "rebase"],
  // `git am` keeps its state where one kind of rebase does.
  ["rebase-apply/applying", "patch"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
] as const;

// Repositories that keep their branches in one database (`reftable`) keep these there, not in files.
const inDatabase = MARKS.filter(([mark]) => mark === "CHERRY_PICK_HEAD" || mark === "REVERT_HEAD");

/**
 * Shell that names what was begun in the checkout it runs in and Git still waits to finish. Its
 * state lies in the .git folder and names commits and branches of its own, so it can't go along to
 * another computer: there the files would look like plain edits, and a rebase would arrive without
 * its branch.
 */
export const unfinishedGitWorkScript = `git rev-parse ${MARKS.map(([mark]) => `--git-path ${mark}`).join(" ")} 2>/dev/null | { for name in ${MARKS.map(([, name]) => name).join(" ")}; do IFS= read -r mark || break; if test -e "$mark"; then echo "$name"; exit; fi; done; ${inDatabase.map(([mark, name]) => `if git rev-parse --quiet --verify ${mark} >/dev/null 2>&1; then echo ${name}; exit; fi`).join("; ")}; }`;

export const unfinishedGitWork = Effect.fnUntraced(
  function* (cwd: string) {
    const runner = yield* ProcessRunner.ProcessRunner;
    const { stdout } = yield* runner.run({
      cwd,
      command: "sh",
      args: ["-c", unfinishedGitWorkScript],
      timeout: "15 seconds",
    });
    return stdout.trim() || undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * What was begun in a checkout and Git still waits to finish, for a caller that asks Git for other
 * paths anyway: `pathArgs` go into the same `git rev-parse`, and each answers with one path.
 */
export const unfinishedWorkMarks = {
  pathArgs: [...MARKS.map(([mark]) => mark), "reftable"].flatMap((mark) => ["--git-path", mark]),
  read: Effect.fnUntraced(function* <E, R>(
    paths: ReadonlyArray<string>,
    /** Whether Git knows a ref of this name; asked only where such marks are in no file. */
    hasRef: (name: string) => Effect.Effect<boolean, E, R>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const exists = (file: string | undefined) =>
      file === undefined
        ? Effect.succeed(false)
        : fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    for (const [index, [, kind]] of MARKS.entries()) {
      const mark = paths[index];
      if (!(yield* exists(mark))) continue;
      if (kind !== "rebase") return { kind };
      // Git names no branch while it rebases one, so this is the only place that still does.
      const head = yield* fs
        .readFileString(`${mark}/head-name`)
        .pipe(Effect.orElseSucceed(() => ""));
      const branch = head.trim().replace(/^refs\/heads\//, "");
      return { kind, ...(branch && branch !== "detached HEAD" ? { branch } : {}) };
    }
    if (yield* exists(paths[MARKS.length]))
      for (const [mark, kind] of inDatabase) if (yield* hasRef(mark)) return { kind };
    return undefined;
  }),
};

/** Why a branch cannot be changed while that waits. */
export const switchLosesUnfinishedWork = (kind: string) =>
  `A ${kind} is not finished in this folder, and changing the branch now would lose it. Finish or abort the ${kind} first.`;

/** Why a chat stays here while that waits, said the way the other reasons are. */
export const unfinishedGitWorkReason = (work: string) =>
  `Finish or abort the ${work} in its folder first`;
