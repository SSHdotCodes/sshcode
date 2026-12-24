import type { ThreadShell } from "./types";

function normalizeWorktreePath(path: string | null): string | null {
  const trimmed = path?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed;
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

/** What the question about deleting a chat's worktree says; `uncommitted` is null when unknown. */
export function worktreeDeletionQuestion(worktreePath: string, uncommitted: number | null): string {
  const loss =
    uncommitted === null
      ? "SSHCode could not check it for uncommitted changes."
      : uncommitted === 0
        ? null
        : `${uncommitted} ${uncommitted === 1 ? "file with uncommitted changes is" : "files with uncommitted changes are"} deleted with it.`;
  return [
    "This chat is the only one linked to this worktree:",
    formatWorktreePathForDisplay(worktreePath),
    "",
    ...(loss === null ? [] : [loss]),
    "Delete the worktree too?",
  ].join("\n");
}
