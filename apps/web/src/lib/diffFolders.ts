/** Closed folders in the most recently used chat and pull request diffs in this window. */
const closedFolders = new Map<string, Set<string>>();

export function closedDiffFolders(key: string) {
  const closed = closedFolders.get(key) ?? new Set<string>();
  closedFolders.delete(key);
  closedFolders.set(key, closed);
  // Pull requests can outlive the window and never send a deletion.
  if (closedFolders.size > 256) closedFolders.delete(closedFolders.keys().next().value!);
  return closed;
}

export function forgetDiffFolders(matches: (key: string) => boolean) {
  for (const key of closedFolders.keys()) {
    if (matches(key)) closedFolders.delete(key);
  }
}
