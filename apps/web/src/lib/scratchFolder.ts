const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");

const isInside = (path: string, root: string) => {
  const normalizedRoot = normalize(root);
  return path === normalizedRoot || path.startsWith(`${normalizedRoot}/`);
};

/**
 * The folder a "No project" thread was started in, when the user picked one.
 * Threads started without a folder get their own managed folder directly
 * under the scratch root, and agents put subagents and moved chats in the
 * app's own worktree folders (`t3-1a2b3c4d`, `mac-…`). Both are
 * implementation details nobody opens, so those return null.
 */
export function pickedScratchFolder(
  worktreePath: string | null | undefined,
  scratchWorkspaceRoot: string | null | undefined,
  worktreesRoots: ReadonlyArray<string> = [],
): string | null {
  if (!worktreePath) return null;
  const path = normalize(worktreePath);
  if (scratchWorkspaceRoot && isInside(path, scratchWorkspaceRoot)) return null;
  return worktreesRoots.some((root) => root !== "" && isInside(path, root)) ? null : worktreePath;
}
