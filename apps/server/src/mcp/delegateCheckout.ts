import * as Effect from "effect/Effect";

import * as JoinNext from "../orchestration-v2/joinNext.ts";
import { branchNameFromHeadRef } from "../vcs/gitRefs.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** The checkout a delegated worktree starts from. */
export interface DelegateCheckout {
  /** Undefined when the folder has no commit to start from, or is no Git checkout. */
  readonly head: { readonly commitSha: string } | undefined;
  /** Empty on a detached HEAD. */
  readonly branch: string;
  /** Tracked files with uncommitted edits, which the child does not get. */
  readonly trackedChanges: number;
}

/** Reads `git status --porcelain=v2 --branch`. Undefined when it does not name the commit. */
export function parseCheckoutStatus(stdout: string): DelegateCheckout | undefined {
  const lines = stdout.split("\n").filter((line) => line !== "");
  const header = (name: string) =>
    lines.find((line) => line.startsWith(`# ${name} `))?.slice(name.length + 3);
  const commitSha = header("branch.oid");
  if (commitSha === undefined) return undefined;
  const branch = header("branch.head");
  return {
    head: commitSha === "(initial)" ? undefined : { commitSha },
    branch: branch === undefined || branch === "(detached)" ? "" : branch,
    trackedChanges: lines.filter((line) => !line.startsWith("# ")).length,
  };
}

/** Names one commit in one repository for `hasCommit`. */
export const commitKey = (cwd: string, commitSha: string) => `${commitSha} ${cwd}`;

export const makeCheckoutReads = Effect.fnUntraced(function* (
  git: Pick<GitVcsDriver.GitVcsDriver["Service"], "execute" | "resolveCommit">,
) {
  const readBranch = (cwd: string) =>
    git
      .execute({
        operation: "OrchestratorMcpService.delegateTask.baseBranch",
        cwd,
        args: ["symbolic-ref", "--quiet", "HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map(({ stdout }) => branchNameFromHeadRef(stdout) ?? ""),
        Effect.orElseSucceed(() => ""),
      );
  const readCheckout = yield* JoinNext.makeRead((cwd) =>
    git
      .execute({
        operation: "OrchestratorMcpService.delegateTask.checkout",
        cwd,
        args: ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=no"],
      })
      .pipe(
        Effect.map(({ stdout }) => parseCheckoutStatus(stdout)),
        Effect.orElseSucceed(() => undefined),
        // Status needs a working tree and a readable index. A start needs only the commit, so
        // an edits check that fails must not refuse the delegation.
        Effect.flatMap((checkout) =>
          checkout !== undefined
            ? Effect.succeed(checkout)
            : Effect.gen(function* () {
                const head = yield* git
                  .resolveCommit({ cwd, revision: "HEAD" })
                  .pipe(Effect.orElseSucceed(() => undefined));
                const branch = head === undefined ? "" : yield* readBranch(cwd);
                return { head, branch, trackedChanges: 0 } satisfies DelegateCheckout;
              }),
        ),
      ),
  );
  const hasCommit = yield* JoinNext.makeRead((key) => {
    const separator = key.indexOf(" ");
    return git
      .resolveCommit({ cwd: key.slice(separator + 1), revision: key.slice(0, separator) })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
  });
  return { readCheckout, readBranch, hasCommit };
});
