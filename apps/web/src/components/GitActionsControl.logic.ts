import {
  TextGenerationError,
  type GitRunStackedActionResult,
  type VcsStatusResult,
  type GitStackedAction,
} from "@t3tools/contracts";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import * as Schema from "effect/Schema";
import { gitFailureDescription } from "@t3tools/client-runtime/state/vcs";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import * as GitActions from "@t3tools/client-runtime/state/vcs";

export interface GitActionMenuItem extends GitActions.GitActionMenuItem {
  kind: "open_dialog";
}

export interface GitQuickAction extends Omit<GitActions.GitQuickAction, "kind"> {
  kind: "run_action" | "run_pull" | "open_publish" | "show_hint";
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
  return GitActions.buildMenuItems(gitStatus, isBusy, hasPrimaryRemote).filter(
    (item): item is GitActionMenuItem =>
      item.kind === "open_dialog" && (hasPrimaryRemote || item.id === "commit"),
  );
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
): GitQuickAction {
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

  const { kind, ...action } = GitActions.resolveQuickAction(
    gitStatus,
    isBusy,
    isDefaultRef,
    hasPrimaryRemote,
  );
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
