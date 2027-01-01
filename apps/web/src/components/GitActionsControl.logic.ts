import {
  TextGenerationError,
  type GitRunStackedActionResult,
  type VcsStatusResult,
  type GitStackedAction,
} from "@t3tools/contracts";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import * as Schema from "effect/Schema";
import { gitFailureDescription } from "@t3tools/client-runtime/state/vcs";
import * as GitActions from "@t3tools/client-runtime/state/vcs";

export interface GitActionMenuItem extends GitActions.GitActionMenuItem {
  kind: "open_dialog";
  useQuickAction?: true;
}

export interface GitQuickAction extends Omit<GitActions.GitQuickAction, "kind"> {
  kind: "run_action" | "run_pull" | "open_publish" | "review_commit" | "show_hint" | "ask_agent";
  /** The commit goes on a branch made for it. */
  newBranch?: true;
}

export interface GitActionProgressPresentation {
  readonly status: string;
  readonly output: string | null;
  readonly startedAtMs: number | null;
}

export interface GitActionResultToastTiming {
  readonly timeout: 0;
  readonly dismissAfterVisibleMs: number | null;
}

export const GIT_ACTION_SUCCESS_VISIBLE_MS = 10_000;

export function resolveGitActionResultToastTiming(
  type: "error" | "success",
): GitActionResultToastTiming {
  return {
    timeout: 0,
    dismissAfterVisibleMs: type === "success" ? GIT_ACTION_SUCCESS_VISIBLE_MS : null,
  };
}

export function resolveGitActionProgressPresentation(input: {
  readonly isRunning: boolean;
  readonly operation: string | null;
  readonly currentLabel: string | null;
  readonly lastOutputLine: string | null;
  readonly phaseStartedAtMs: number | null;
  readonly hookStartedAtMs: number | null;
}): GitActionProgressPresentation | null {
  if (
    !input.isRunning ||
    (input.operation !== "run_change_request" && input.operation !== "pull")
  ) {
    return null;
  }

  const currentLabel = input.currentLabel?.trim();
  const output = input.lastOutputLine?.trim();
  const isPull = input.operation === "pull";
  return {
    status:
      currentLabel && currentLabel !== "Running source control action"
        ? currentLabel
        : isPull
          ? "Pulling latest changes…"
          : "Starting source control action…",
    output: !isPull && output ? output : null,
    startedAtMs: isPull
      ? input.phaseStartedAtMs
      : (input.hookStartedAtMs ?? input.phaseStartedAtMs),
  };
}

export function formatGitActionElapsed(startedAtMs: number | null, nowMs: number): string | null {
  if (startedAtMs === null) {
    return null;
  }

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000));
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s`;
  }

  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

/**
 * The Git menu. Without a remote there is only the commit, and an open change
 * request has its own row next to the menu, so it needs no entry here.
 */
export function buildMenuItems(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  hasPrimaryRemote = true,
): GitActionMenuItem[] {
  const items = GitActions.buildMenuItems(gitStatus, isBusy, hasPrimaryRemote).filter(
    (item): item is GitActionMenuItem =>
      item.kind === "open_dialog" && (hasPrimaryRemote || item.id === "commit"),
  );
  // An empty merge has no files to pick. The quick action also knows when an older
  // computer needs the agent to finish it.
  if (gitStatus?.unfinishedWork?.kind !== "merge" || gitStatus.hasWorkingTreeChanges) return items;
  return items.map((item) =>
    item.id === "commit"
      ? { ...item, label: "Finish merge", disabled: isBusy, useQuickAction: true }
      : item,
  );
}

/**
 * Whether the last commit may still be on this computer alone. The server looks again before it
 * takes one back, so this only keeps the menu from offering what cannot work.
 */
export function mayUndoCommit(gitStatus: VcsStatusResult | null): boolean {
  if (
    !gitStatus?.isRepo ||
    gitStatus.unfinishedWork ||
    gitStatus.headCommit === null ||
    gitStatus.headHasSingleParent === false
  )
    return false;
  return gitStatus.aheadCount > 0 || !(gitStatus.hasUpstream || gitStatus.hasPrimaryRemote);
}

/**
 * The Git button. It can publish a repository that has no remote yet, and rests
 * while a change request is open because that one has its own row.
 */
export function resolveQuickAction(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  isDefaultRef = false,
  hasPrimaryRemote = true,
  canFinishEmptyMerge = true,
): GitQuickAction {
  const { kind, ...action } = GitActions.resolveQuickAction(
    gitStatus,
    isBusy,
    isDefaultRef,
    hasPrimaryRemote,
    canFinishEmptyMerge,
  );
  // The chat's agent works in this folder, so the button can hand it what needs judgement.
  if (action.handoff) {
    return { ...action, disabled: false, hint: action.handoff.reason, kind: "ask_agent" };
  }
  if (action.diverged) return { ...action, disabled: false, kind: "run_pull" };
  if (kind === "run_action" && gitStatus?.unfinishedWork?.kind === "merge")
    return { ...action, kind };
  if (
    !isBusy &&
    !hasPrimaryRemote &&
    gitStatus &&
    gitStatus.refName !== null &&
    !gitStatus.hasWorkingTreeChanges &&
    !gitStatus.hasUpstream
  ) {
    return { label: "Publish repository", disabled: false, kind: "open_publish" };
  }

  // Without a branch only this keeps the commit where it can be found and pushed.
  if (!isBusy && gitStatus?.refName === null && gitStatus.hasWorkingTreeChanges) {
    return {
      label: "Commit on new branch",
      disabled: false,
      kind: "run_action",
      action: "commit",
      newBranch: true,
    };
  }
  return kind === "open_pr"
    ? {
        label: "Commit",
        disabled: true,
        kind: "show_hint",
        hint: "Branch is up to date. No action needed.",
      }
    : { ...action, kind };
}

export function resolveThreadBranchUpdate(
  result: GitRunStackedActionResult,
): { branch: string } | null {
  if (result.branch.status !== "created" || !result.branch.name) {
    return null;
  }

  return {
    branch: result.branch.name,
  };
}

export function resolveThreadBranchMetadataPatch(
  branch: string | null,
  expectedBranch: string | null,
): {
  branch: string | null;
  expectedBranch: string | null;
} {
  return { branch, expectedBranch };
}

export function resolveLiveThreadBranchUpdate(input: {
  threadBranch: string | null;
  gitStatus: VcsStatusResult | null;
}): { branch: string | null } | null {
  if (!input.gitStatus) {
    return null;
  }

  if (input.gitStatus.refName === null && input.threadBranch !== null) {
    return null;
  }

  if (input.threadBranch === input.gitStatus.refName) {
    return null;
  }

  if (
    input.threadBranch !== null &&
    input.gitStatus.refName !== null &&
    !isTemporaryWorktreeBranch(input.threadBranch) &&
    isTemporaryWorktreeBranch(input.gitStatus.refName)
  ) {
    return null;
  }

  return {
    branch: input.gitStatus.refName,
  };
}

// Re-export from shared for backwards compatibility in this module's exports
export { resolveAutoFeatureBranchName } from "@t3tools/shared/git";

const isTextGenerationError = Schema.is(TextGenerationError);
const GENERATED_TEXT_FAILURES: Partial<Record<string, string>> = {
  generateCommitMessage: "Could not write the commit message",
  generatePrContent: "Could not write the pull request text",
  generateBranchName: "Could not name the branch",
};

/** Which step of an action failed, by the operation its error names. */
function failedGitStep(error: unknown): "branch" | "commit" | "push" | "pull-request" | null {
  const operation =
    typeof error === "object" && error !== null && "operation" in error ? error.operation : null;
  if (typeof operation !== "string") return null;
  if (operation === "runFeatureBranchStep") return "branch";
  if (operation === "runPrStep") return "pull-request";
  if (operation.startsWith("GitVcsDriver.pushCurrentBranch")) return "push";
  return /^GitVcsDriver\.(?:commit|prepareCommitContext)\b/.test(operation) ? "commit" : null;
}

const SINGLE_STEP: Partial<Record<GitStackedAction, ReturnType<typeof failedGitStep>>> = {
  commit: "commit",
  push: "push",
  create_pr: "pull-request",
};

/** Names the step that failed, and what an action of several steps already did before it. */
function failedGitActionTitle(error: unknown, action: GitStackedAction | undefined): string {
  switch (failedGitStep(error) ?? (action && SINGLE_STEP[action])) {
    case "branch":
      return "Could not make the branch";
    case "commit":
      return "Could not commit";
    case "push":
      return action?.startsWith("commit_") ? "Committed, but not pushed" : "Could not push";
    case "pull-request":
      return "Could not open the pull request";
    default:
      return "Action failed";
  }
}

/** What the toast says when a git action fails; `hookOutput` is what its last hook printed. */
export function describeGitActionFailure(
  error: unknown,
  hookOutput?: string,
  action?: GitStackedAction,
): { title: string; description: string } {
  if (isTextGenerationError(error)) {
    const ownMessage =
      error.operation === "generateCommitMessage"
        ? " To type the message yourself, choose Commit in the Git menu."
        : "";
    return {
      title: GENERATED_TEXT_FAILURES[error.operation] ?? "Could not generate text",
      description: `${error.detail.replace(/[.\s]+$/, "")}.${ownMessage} To use another model, open Settings \u203a Source control.`,
    };
  }
  return {
    title: failedGitActionTitle(error, action),
    description: gitFailureDescription(error, hookOutput),
  };
}
