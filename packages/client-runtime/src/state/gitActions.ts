import type {
  GitRunStackedActionInput,
  GitStackedAction,
  VcsStatusResult,
} from "@t3tools/contracts";
import { type ChangeRequestTerminology, sourceControlClients } from "../sourceControlClients.ts";

export type GitActionIconName = "commit" | "push" | "pr";

export type GitDialogAction = "commit" | "push" | "create_pr";

export interface GitActionMenuItem {
  id: "commit" | "push" | "pr";
  label: string;
  disabled: boolean;
  icon: GitActionIconName;
  kind: "open_dialog" | "open_pr";
  dialogAction?: GitDialogAction;
}

export interface GitQuickAction {
  label: string;
  disabled: boolean;
  kind: "run_action" | "run_pull" | "open_pr" | "show_hint";
  action?: GitStackedAction;
  hint?: string;
  /** A client that can write into the chat offers this instead of the hint. */
  handoff?: GitHandoff;
  /** Both sides have new commits. A client whose server can join them offers a pull that does. */
  diverged?: true;
}

/** Git work no button can finish, because somebody has to know what the files are for. */
export interface GitHandoff {
  /** Why, in one sentence. */
  readonly reason: string;
  /** The task for the agent that works in this folder. */
  readonly prompt: string;
}

export interface DefaultBranchActionDialogCopy {
  title: string;
  description: string;
  continueLabel: string;
}

export type DefaultBranchConfirmableAction =
  | "push"
  | "create_pr"
  | "commit_push"
  | "commit_push_pr";

export type GitActionRequestInput = Pick<
  GitRunStackedActionInput,
  "action" | "expectedBranch" | "commitMessage" | "featureBranch" | "filePaths" | "reviewedPaths"
>;

/**
 * A commit of everything the person saw: the server refuses it once other files came along, for
 * example from an agent. A commit of chosen files names them already.
 */
export function withReviewedPaths(
  request: GitActionRequestInput,
  gitStatus: Pick<VcsStatusResult, "workingTree"> | null | undefined,
): GitActionRequestInput {
  return gitStatus &&
    request.action.startsWith("commit") &&
    !request.filePaths?.length &&
    !request.reviewedPaths
    ? { ...request, reviewedPaths: gitStatus.workingTree.files.map((file) => file.path) }
    : request;
}

/** What the repository's host calls a change request: PR on GitHub, MR on GitLab. */
export function changeRequestTerminology(
  gitStatus: VcsStatusResult | null,
): ChangeRequestTerminology {
  return sourceControlClients.get(gitStatus?.sourceControlProvider?.kind).changeRequest;
}

/** File and branch names come from the repository, so each stays one quoted word of the task. */
const quoted = (name: string) => `\`${name.replace(/[`\r\n]+/g, " ")}\``;
const MAX_NAMED_FILES = 20;
const KEEP_EVERYTHING =
  "Do not abort it, and do not throw away a change of either side. If something has to be decided, ask me.";

/**
 * What the agent is asked where Git stopped halfway: at conflicts, or in a rebase, cherry-pick or
 * revert that goes on commit by commit. Null when a button can do what is left.
 */
export function gitHandoff(
  gitStatus: VcsStatusResult,
  canFinishEmptyMerge = true,
): GitHandoff | null {
  const work = gitStatus.unfinishedWork;
  if (work?.kind === "bisect") return null;
  const conflicts = gitStatus.workingTree.files.filter((file) => file.conflicted);
  const named = work && `${work.kind}${work.branch ? ` of ${quoted(work.branch)}` : ""}`;
  if (conflicts.length > 0) {
    const files = conflicts.length === 1 ? "1 file" : `${conflicts.length} files`;
    const more = conflicts.length - MAX_NAMED_FILES;
    return {
      reason: work
        ? `The ${work.kind} stopped at conflicts in ${files}.`
        : `${files} ${conflicts.length === 1 ? "has" : "have"} conflicts.`,
      prompt: [
        named
          ? `The ${named} in this folder stopped at conflicts in:`
          : "These files in this folder have conflicts:",
        ...conflicts.slice(0, MAX_NAMED_FILES).map((file) => `- ${quoted(file.path)}`),
        ...(more > 0 ? [`- and ${more} more`] : []),
        "",
        `Settle them so that what both sides meant still works${work ? `, finish the ${work.kind}` : ""}, and run the tests that cover these files. Where only one version can stay, as with a picture or a deleted file, ask me which.`,
        work
          ? KEEP_EVERYTHING
          : "Do not throw away a change of either side, and keep the stash if they came from one.",
      ].join("\n"),
    };
  }
  if (
    work === undefined ||
    (work.kind === "merge" && (gitStatus.hasWorkingTreeChanges || canFinishEmptyMerge))
  )
    return null;
  return {
    reason: `The ${work.kind} in this folder is not finished.`,
    prompt: `The ${named} in this folder is not finished. Look at where it stopped, keep what was already settled by hand, and finish it. ${KEEP_EVERYTHING}`,
  };
}

/** The task when Git itself could not join a branch with its remote. */
export function divergedBranchPrompt(gitStatus: VcsStatusResult): string {
  const branch =
    gitStatus.refName === null ? "This branch" : `The branch ${quoted(gitStatus.refName)}`;
  return `${branch} and its remote both have new commits, and Git could not join them by itself. Bring the remote's commits in, settle what conflicts so that both sides' work stays, and run the tests that cover it. Do not force-push. If something has to be decided, ask me.`;
}

export function buildMenuItems(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  hasOriginRemote = true,
): GitActionMenuItem[] {
  if (!gitStatus) return [];
  const { shortLabel } = changeRequestTerminology(gitStatus);

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isBehind = gitStatus.behindCount > 0;
  const canPushWithoutUpstream = hasOriginRemote && !gitStatus.hasUpstream;
  const canCommit = !isBusy && hasChanges;
  const canPush =
    !isBusy &&
    hasBranch &&
    !isBehind &&
    gitStatus.aheadCount > 0 &&
    (gitStatus.hasUpstream || canPushWithoutUpstream);
  const canCreatePr =
    !isBusy &&
    hasBranch &&
    !hasOpenPr &&
    (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) > 0 &&
    !isBehind &&
    (gitStatus.hasUpstream || canPushWithoutUpstream);
  const canOpenPr = !isBusy && hasOpenPr;

  return [
    {
      id: "commit",
      label: "Commit",
      disabled: !canCommit,
      icon: "commit",
      kind: "open_dialog",
      dialogAction: "commit",
    },
    {
      id: "push",
      label: "Push",
      disabled: !canPush,
      icon: "push",
      kind: "open_dialog",
      dialogAction: "push",
    },
    hasOpenPr
      ? {
          id: "pr",
          label: `View ${shortLabel}`,
          disabled: !canOpenPr,
          icon: "pr",
          kind: "open_pr",
        }
      : {
          id: "pr",
          label: `Create ${shortLabel}`,
          disabled: !canCreatePr,
          icon: "pr",
          kind: "open_dialog",
          dialogAction: "create_pr",
        },
  ];
}

export function resolveQuickAction(
  gitStatus: VcsStatusResult | null,
  isBusy: boolean,
  isDefaultBranch = false,
  hasOriginRemote = true,
  canFinishEmptyMerge = true,
): GitQuickAction {
  if (isBusy) {
    return { label: "Commit", disabled: true, kind: "show_hint", hint: "Git action in progress." };
  }

  if (!gitStatus) {
    return {
      label: "Commit",
      disabled: true,
      kind: "show_hint",
      hint: "Git status is unavailable.",
    };
  }

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isAhead = gitStatus.aheadCount > 0;
  const isBehind = gitStatus.behindCount > 0;
  const isDiverged = isAhead && isBehind;
  const { shortLabel, singular } = changeRequestTerminology(gitStatus);

  const handoff = gitHandoff(gitStatus, canFinishEmptyMerge);
  if (handoff) {
    const { kind } = gitStatus.unfinishedWork ?? {};
    return {
      label: gitStatus.workingTree.files.some((file) => file.conflicted)
        ? "Resolve conflicts"
        : `Finish ${kind}`,
      disabled: true,
      kind: "show_hint",
      hint: `${handoff.reason} Ask the agent to finish it.`,
      handoff,
    };
  }
  // Only the commit joins the two branches; its push comes next.
  if (gitStatus.unfinishedWork?.kind === "merge") {
    return { label: "Finish merge", disabled: false, kind: "run_action", action: "commit" };
  }

  if (!hasBranch) {
    return {
      label: "Commit",
      disabled: true,
      kind: "show_hint",
      hint: `Create a branch before pushing or opening a ${singular}.`,
    };
  }

  if (hasChanges) {
    if (!gitStatus.hasUpstream && !hasOriginRemote) {
      return { label: "Commit", disabled: false, kind: "run_action", action: "commit" };
    }
    // The remote refuses a push until its commits are taken in, which needs this commit first.
    if (isDiverged) {
      return { label: "Commit", disabled: false, kind: "run_action", action: "commit" };
    }
    if (hasOpenPr || isDefaultBranch) {
      return { label: "Commit & push", disabled: false, kind: "run_action", action: "commit_push" };
    }
    return {
      label: `Commit, push & ${shortLabel}`,
      disabled: false,
      kind: "run_action",
      action: "commit_push_pr",
    };
  }

  if (!gitStatus.hasUpstream) {
    if (!hasOriginRemote) {
      if (hasOpenPr && !isAhead) {
        return { label: `View ${shortLabel}`, disabled: false, kind: "open_pr" };
      }
      return {
        label: "Push",
        disabled: true,
        kind: "show_hint",
        hint: `Add an "origin" remote before pushing or creating a ${singular}.`,
      };
    }
    if (!isAhead) {
      if (hasOpenPr) {
        return { label: `View ${shortLabel}`, disabled: false, kind: "open_pr" };
      }
      return {
        label: "Push",
        disabled: true,
        kind: "show_hint",
        hint: "No local commits to push.",
      };
    }
    if (hasOpenPr || isDefaultBranch) {
      return {
        label: "Push",
        disabled: false,
        kind: "run_action",
        action: "push",
      };
    }
    return {
      label: `Push & create ${shortLabel}`,
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  if (isDiverged) {
    return {
      label: "Sync branch",
      disabled: true,
      kind: "show_hint",
      hint: divergedBranchHint(gitStatus.aheadCount, gitStatus.behindCount),
      diverged: true,
    };
  }

  if (isBehind) {
    return {
      label: "Pull",
      disabled: false,
      kind: "run_pull",
    };
  }

  if (isAhead) {
    if (hasOpenPr || isDefaultBranch) {
      return {
        label: "Push",
        disabled: false,
        kind: "run_action",
        action: "push",
      };
    }
    return {
      label: `Push & create ${shortLabel}`,
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  if (hasOpenPr) {
    return { label: `View ${shortLabel}`, disabled: false, kind: "open_pr" };
  }

  if (!isDefaultBranch && (gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) > 0) {
    return {
      label: `Create ${shortLabel}`,
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    };
  }

  return {
    label: "Commit",
    disabled: true,
    kind: "show_hint",
    hint: "Branch is up to date. No action needed.",
  };
}

export function getGitActionDisabledReason(input: {
  item: GitActionMenuItem;
  gitStatus: VcsStatusResult | null;
  isBusy: boolean;
  hasOriginRemote: boolean;
}): string | null {
  const { item, gitStatus, isBusy, hasOriginRemote } = input;
  if (!item.disabled) return null;
  if (isBusy) return "Git action in progress.";
  if (!gitStatus) return "Git status is unavailable.";

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isAhead = gitStatus.aheadCount > 0;
  const isBehind = gitStatus.behindCount > 0;
  const { shortLabel, singular } = changeRequestTerminology(gitStatus);

  if (item.id === "commit") {
    if (!hasChanges) {
      return "Worktree is clean. Make changes before committing.";
    }
    return "Commit is currently unavailable.";
  }

  const unfinished = gitStatus.unfinishedWork?.kind;
  if (!hasBranch && unfinished !== undefined) return `Finish the ${unfinished} first.`;

  if (item.id === "push") {
    if (!hasBranch) {
      return "No branch is checked out. Make one before pushing.";
    }
    if (isBehind) {
      return "The remote has new commits. Take them in before pushing.";
    }
    if (!gitStatus.hasUpstream && !hasOriginRemote) {
      return 'Add an "origin" remote before pushing.';
    }
    if (!isAhead) {
      return "No local commits to push.";
    }
    return "Push is currently unavailable.";
  }

  if (hasOpenPr) {
    return `View ${shortLabel} is currently unavailable.`;
  }
  if (!hasBranch) {
    return `No branch is checked out. Make one before creating a ${singular}.`;
  }
  if (!gitStatus.hasUpstream && !hasOriginRemote) {
    return `Add an "origin" remote before creating a ${singular}.`;
  }
  if (gitStatus.isDefaultRef && isAhead) {
    return `Create a branch before opening a ${singular}.`;
  }
  if ((gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) <= 0) {
    return `No local commits to include in a ${singular}.`;
  }
  if (isBehind) {
    return `The remote has new commits. Take them in before creating a ${singular}.`;
  }
  return `Create ${singular} is currently unavailable.`;
}

/** What to do with a branch that has commits its remote lacks, and the other way round. */
export function divergedBranchHint(aheadCount: number, behindCount: number): string {
  const commits = aheadCount === 1 ? "1 commit" : `${aheadCount} commits`;
  return `You have ${commits} the remote lacks, and it has ${behindCount} you lack. Ask the agent to rebase, then push.`;
}

export function requiresDefaultBranchConfirmation(
  action: GitStackedAction,
  isDefaultBranch: boolean,
): boolean {
  if (!isDefaultBranch) return false;
  return (
    action === "push" ||
    action === "create_pr" ||
    action === "commit_push" ||
    action === "commit_push_pr"
  );
}

/** A different checkout or a removed remote can leave the original confirmation out of date. */
export function gitConfirmationProblem(
  branch: string,
  status: VcsStatusResult | null,
): string | null {
  if (!status) return "Git status is unavailable.";
  if (branch !== status.refName)
    return "The branch changed. Check the current branch and try again.";
  if (!status.hasPrimaryRemote && !status.hasUpstream)
    return "There is no remote to push to. Check the remote and try again.";
  return null;
}

export function resolveDefaultBranchActionDialogCopy(input: {
  action: DefaultBranchConfirmableAction;
  branchName: string;
  includesCommit: boolean;
  terminology?: ChangeRequestTerminology;
}): DefaultBranchActionDialogCopy {
  const branchLabel = input.branchName;
  const suffix = ` "${branchLabel}". Go on there, or use a new branch.`;
  const { shortLabel, singular } = input.terminology ?? changeRequestTerminology(null);

  if (input.action === "push" || input.action === "commit_push") {
    if (input.includesCommit) {
      return {
        title: "Commit & push to default branch?",
        description: `This commits your changes and pushes them to${suffix}`,
        continueLabel: `Commit & push to ${branchLabel}`,
      };
    }
    return {
      title: "Push to default branch?",
      description: `This pushes your commits to${suffix}`,
      continueLabel: `Push to ${branchLabel}`,
    };
  }

  if (input.includesCommit) {
    return {
      title: `Commit, push & create ${shortLabel} from default branch?`,
      description: `This commits and pushes your changes and creates a ${singular} from${suffix}`,
      continueLabel: `Commit, push & create ${shortLabel}`,
    };
  }
  return {
    title: `Push & create ${shortLabel} from default branch?`,
    description: `This pushes your commits and creates a ${singular} from${suffix}`,
    continueLabel: `Push & create ${shortLabel}`,
  };
}
