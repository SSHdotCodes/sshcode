import type { FileTree, FileTreeBatchOperation } from "@pierre/trees";

function pathDepth(path: string): number {
  return path.split("/").filter(Boolean).length;
}

export function buildFileTreePathUpdates(
  previousPaths: readonly string[],
  nextPaths: readonly string[],
): FileTreeBatchOperation[] {
  const previous = new Set(previousPaths);
  const next = new Set(nextPaths);
  const removedDirectoryRoots: string[] = [];
  const updates: FileTreeBatchOperation[] = [];

  const removedPaths = previousPaths
    .filter((path) => !next.has(path))
    .toSorted((left, right) => pathDepth(left) - pathDepth(right));
  for (const path of removedPaths) {
    if (removedDirectoryRoots.some((directory) => path.startsWith(directory))) continue;
    const recursive = path.endsWith("/");
    updates.push({ type: "remove", path, ...(recursive ? { recursive: true } : {}) });
    if (recursive) removedDirectoryRoots.push(path);
  }

  const addedPaths = nextPaths
    .filter((path) => !previous.has(path))
    .toSorted((left, right) => pathDepth(left) - pathDepth(right));
  for (const path of addedPaths) updates.push({ type: "add", path });

  return updates;
}

export function updateFileTreePaths(
  model: FileTree,
  previous: readonly string[],
  next: readonly string[],
) {
  const updates = buildFileTreePathUpdates(previous, next);
  if (updates.length === 0) return;
  // Pierre focuses the first match after a batch. Keep Enter on the row the user
  // already reached while the rest of the search was still on its way.
  const focused = model.isSearchOpen() ? model.getFocusedPath() : null;
  model.batch(updates);
  if (
    focused &&
    focused !== model.getFocusedPath() &&
    model.getSearchMatchingPaths().includes(focused)
  )
    model.focusPath(focused);
}
