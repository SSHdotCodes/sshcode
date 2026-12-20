const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");

const isInside = (path: string, root: string) => {
  const normalizedRoot = normalize(root);
  return path === normalizedRoot || path.startsWith(`${normalizedRoot}/`);
};

/**
 * Whether a folder is one the app made in its own worktree folders, such as a
 * subagent's copy.
 */
export function isAppMadeFolder(
  path: string | null | undefined,
  worktreesRoots: ReadonlyArray<string> = [],
): boolean {
  if (!path) return false;
  const normalized = normalize(path);
  return worktreesRoots.some((root) => root !== "" && isInside(normalized, root));
}

/**
 * The folder a "No project" thread was started in, when the user picked one.
 * Threads started without a folder get their own managed folder directly
 * under the scratch root, and agents put subagents in the app's own worktree
 * folders. Both are implementation details nobody opens, so those return null.
 */
export function pickedScratchFolder(
  worktreePath: string | null | undefined,
  scratchWorkspaceRoot: string | null | undefined,
  worktreesRoots: ReadonlyArray<string> = [],
): string | null {
  if (!worktreePath) return null;
  const path = normalize(worktreePath);
  if (scratchWorkspaceRoot && isInside(path, scratchWorkspaceRoot)) return null;
  return isAppMadeFolder(path, worktreesRoots) ? null : worktreePath;
}
