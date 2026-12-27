import * as Effect from "effect/Effect";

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

/** Why a chat stays here while that waits, said the way the other reasons are. */
export const unfinishedGitWorkReason = (work: string) =>
  `Finish or abort the ${work} in its folder first`;
