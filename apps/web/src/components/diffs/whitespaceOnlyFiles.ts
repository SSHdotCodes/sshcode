import type { ReviewDiffPreviewSource, VcsStatusResult } from "@t3tools/contracts";

/**
 * How many changed files a diff that hides whitespace changes leaves out, because nothing else in
 * them changed. A commit still takes them, so the list must not look complete without a word.
 */
export function whitespaceOnlyFileCount(
  source: Pick<ReviewDiffPreviewSource, "kind" | "baseRef" | "files"> | undefined,
  status: Pick<VcsStatusResult, "branchChanges" | "workingTree"> | null | undefined,
): number {
  if (!source?.files || !status) return 0;
  if (source.kind === "branch-range") {
    const changed = status.branchChanges;
    return changed?.files !== undefined && changed.baseRef === source.baseRef
      ? Math.max(0, changed.files - source.files.length)
      : 0;
  }
  const shown = new Set(source.files.flatMap((file) => [file.path, file.previousPath]));
  // Git's status names a new folder once, with a slash at its end, instead of its files.
  return status.workingTree.files.filter(({ path }) => !path.endsWith("/") && !shown.has(path))
    .length;
}
