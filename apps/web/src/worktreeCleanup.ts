import type { ThreadId, OrchestrationV2WorktreeThreadIds } from "@t3tools/contracts";

import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { ThreadShell } from "./types";

function normalizeWorktreePath(path: string | null): string | null {
  const trimmed = path?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed;
}

/** Adds every subagent under the chats in `leaving`: deleting a chat deletes those as well. */
export function addSubagents(
  leaving: Set<ThreadId>,
  subagentParents: Readonly<Record<string, ThreadId>>,
): void {
  const parents = Object.entries(subagentParents) as Array<[ThreadId, ThreadId]>;
  for (let size = -1; size !== leaving.size;) {
    size = leaving.size;
    for (const [threadId, parentId] of parents) if (leaving.has(parentId)) leaving.add(threadId);
  }
}

export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<Pick<ThreadShell, "id" | "worktreePath">>,
  threadId: ThreadShell["id"],
): string | null {
  const targetThread = threads.find((thread) => thread.id === threadId);
  if (!targetThread) {
    return null;
  }

  const targetWorktreePath = normalizeWorktreePath(targetThread.worktreePath);
  if (!targetWorktreePath) {
    return null;
  }

  const isShared = threads.some((thread) => {
    if (thread.id === threadId) {
      return false;
    }
    return normalizeWorktreePath(thread.worktreePath) === targetWorktreePath;
  });

  return isShared ? null : targetWorktreePath;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}

type DeletedChat = {
  readonly runtime?: ThreadShell["runtime"];
  readonly source: Pick<ThreadShell["source"], "longRunningWork">;
};

/** What the question about deleting a chat says; `thread` is null when nothing is known of it. */
export function chatDeletionQuestion(title: string, thread: DeletedChat | null): string {
  return [
    `Delete chat “${title}”?`,
    "The whole conversation is deleted. This can’t be undone.",
    ...unfinishedWorkLoss(thread === null ? [] : [thread]),
  ].join("\n");
}

export function chatsDeletionQuestion(count: number, threads: ReadonlyArray<DeletedChat>): string {
  return [
    `Delete ${count} chat${count === 1 ? "" : "s"}?`,
    "Their conversations are deleted. This can’t be undone.",
    ...unfinishedWorkLoss(threads),
  ].join("\n");
}

function unfinishedWorkLoss(threads: ReadonlyArray<DeletedChat>): ReadonlyArray<string> {
  let agents = 0;
  let monitors = 0;
  let subagents = 0;
  for (const { runtime, source } of threads) {
    if (threadRuntimeIsActive(runtime)) agents++;
    monitors += source.longRunningWork?.monitorCount ?? 0;
    subagents += source.longRunningWork?.runningSubagentCount ?? 0;
  }
  const losses: string[] = [];
  if (agents) losses.push(agents === 1 ? "The agent will stop." : `${agents} agents will stop.`);
  if (monitors) losses.push(`${monitors} ${monitors === 1 ? "monitor" : "monitors"} will stop.`);
  if (subagents)
    losses.push(
      subagents === 1
        ? "1 subagent is still working. It stops, and its work is lost."
        : `${subagents} subagents are still working. They stop, and their work is lost.`,
    );
  return losses;
}

/**
 * What the question about deleting a chat's worktree says; `uncommitted` is null when unknown.
 * `looseCommits` counts the commits that are on no branch.
 */
export function worktreeDeletionQuestion(
  worktreePath: string,
  uncommitted: number | null,
  looseCommits = 0,
  files?: Pick<
    OrchestrationV2WorktreeThreadIds,
    "ignoredEntries" | "moreIgnored" | "keptPath" | "nestedRepositories"
  >,
): string {
  const folder = formatWorktreePathForDisplay(worktreePath);
  if (files?.keptPath) {
    return [
      files.keptPath === "invalid rule"
        ? "The worktree stays, because Settings → Storage has an invalid kept-paths rule:"
        : `The worktree stays, because it contains ${JSON.stringify(files.keptPath)}:`,
      folder,
      "",
      "Delete this chat?",
    ].join("\n");
  }
  const repositories = files?.nestedRepositories;
  if (repositories === null) {
    return [
      "The worktree stays because SSHCode could not check it for other Git repositories.",
      folder,
      "",
      "Delete this chat?",
    ].join("\n");
  }
  const ignored = files?.ignoredEntries?.map((entry) => JSON.stringify(entry)).join(", ");
  const names = repositories?.paths.map((entry) => JSON.stringify(entry)).join(", ");
  const losses = [
    uncommitted === null
      ? "SSHCode could not check it for uncommitted changes."
      : uncommitted === 0
        ? null
        : `${uncommitted} ${uncommitted === 1 ? "file with uncommitted changes is" : "files with uncommitted changes are"} deleted with it.`,
    repositories && names
      ? `This deletes the Git ${repositories.paths.length === 1 && !repositories.more ? "repository" : "repositories"} in ${names}${repositories.more ? " and more" : ""}. Any work saved only there will be lost.`
      : null,
    ignored
      ? `This also deletes ${ignored}${files?.moreIgnored ? " and more" : ""} (ignored by Git).`
      : files?.moreIgnored || (files && !files.ignoredEntries)
        ? "Ignored files are deleted too. SSHCode could not list them."
        : null,
    looseCommits === 0
      ? null
      : `${looseCommits} ${looseCommits === 1 ? "commit that is on no branch is" : "commits that are on no branch are"} lost with it.`,
  ].filter((loss) => loss !== null);
  return [
    "This chat is the only one linked to this worktree:",
    folder,
    "",
    ...losses,
    "Delete the worktree too?",
  ].join("\n");
}
