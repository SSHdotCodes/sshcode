import {
  allowedPullRequestMergeMethods,
  type PullRequestActionSubject,
} from "@t3tools/client-runtime/pull-request-actions";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  PullRequestAction,
  PullRequestDetail,
  PullRequestMergeMethod,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import type { AppSymbolName } from "../../components/AppSymbol";

export const MERGE_METHODS = {
  squash: { title: "Squash and merge", description: "Combine the commits into one commit." },
  merge: {
    title: "Create a merge commit",
    description: "Keep the commits and add a merge commit.",
  },
  rebase: { title: "Rebase and merge", description: "Add the commits without a merge commit." },
} as const satisfies Record<PullRequestMergeMethod, { title: string; description: string }>;

export const PR_ACTION_LABELS = {
  merge: "Merge pull request",
  ready: "Mark ready for review",
  draft: "Convert to draft",
  close: "Close pull request",
  reopen: "Reopen pull request",
  "update-branch": "Update branch",
  "enable-auto-merge": "Enable auto-merge",
  "disable-auto-merge": "Disable auto-merge",
  revert: "Create revert pull request",
  "delete-branch": "Delete branch",
  "approve-workflows": "Approve workflows",
} as const satisfies Record<PullRequestAction, string>;

export const PR_ACTION_ICONS = {
  merge: "arrow.triangle.merge",
  ready: "checkmark.circle",
  draft: "pencil",
  close: "xmark",
  reopen: "arrow.clockwise",
  "update-branch": "arrow.up.circle",
  "enable-auto-merge": "clock",
  "disable-auto-merge": "xmark",
  revert: "arrow.uturn.backward",
  "delete-branch": "trash",
  "approve-workflows": "checkmark",
} as const satisfies Record<PullRequestAction, AppSymbolName>;

export const ALL_PR_ACTIONS: readonly PullRequestAction[] = [
  "merge",
  "ready",
  "draft",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
  "approve-workflows",
  "close",
  "reopen",
  "revert",
  "delete-branch",
];

export const MERGE_CONFLICT_REASON = "Resolve the branch conflicts before merging.";

export function mergeUnavailableReason(
  pr: PullRequestActionSubject,
  connectionAllowsWrites: boolean,
) {
  if (pr.state === "merged") return "This pull request has been merged.";
  if (pr.state === "closed") return "Reopen this pull request before merging.";
  if (!connectionAllowsWrites) return "This environment connection is read-only.";
  if (!pr.capabilities.actions.includes("merge"))
    return "This provider does not support merging here.";
  if (!pr.viewerPermissions.actions.includes("merge"))
    return "Your account cannot merge this pull request.";
  if (pr.isDraft) return "Mark this draft ready for review before merging.";
  if (pr.mergeability === "conflicting") return MERGE_CONFLICT_REASON;
  if (!allowedPullRequestMergeMethods(pr).length)
    return "This repository has no available merge methods.";
  return null;
}

export function mergeSummary(
  pr: PullRequestActionSubject & Pick<PullRequestDetail, "autoMergeMethod">,
  connectionAllowsWrites: boolean,
) {
  if (pr.state === "merged") return "Merged";
  if (pr.state === "closed") return "Closed";
  if (pr.isDraft) return "Draft";
  if (pr.mergeability === "conflicting") return "Has conflicts";
  if (!connectionAllowsWrites) return "Read-only connection";
  const allowed = allowedPullRequestMergeMethods(pr);
  const method = pr.autoMergeMethod ?? (allowed.includes("squash") ? "squash" : allowed[0]);
  const methodLabel = method ? `${method[0]?.toUpperCase()}${method.slice(1)}` : "Merge";
  if (pr.autoMergeEnabled) return `${methodLabel} · auto-merge on`;
  if (mergeUnavailableReason(pr, connectionAllowsWrites)) return "Unavailable";
  return `${methodLabel}${pr.autoMergeEnabled === false ? " · auto-merge off" : ""}`;
}

export const openOnProviderLabel = (provider: SourceControlProviderKind) =>
  `Open on ${sourceControlClients.get(provider).label}`;
