/** With more files than this a diff opens as a list of them. */
export const UNFOLDED_DIFF_MAX_FILES = 12;
export const UNFOLDED_FILE_MAX_LINES = 400;

/**
 * Whether a file of a diff opens folded, in a chat's changes and in a pull request alike: a small
 * one shows its lines, a big one does not.
 */
export function opensDiffFileFolded(input: {
  readonly diffFilesCollapsed: boolean;
  /** Files in the whole diff. */
  readonly fileCount: number;
  /** Lines added and removed in this file. */
  readonly changedLineCount: number;
  /** Only a part of the diff is here, so it is a big one. */
  readonly truncated?: boolean;
}): boolean {
  if (!input.diffFilesCollapsed) return false;
  if (input.truncated) return true;
  return (
    input.fileCount > UNFOLDED_DIFF_MAX_FILES || input.changedLineCount > UNFOLDED_FILE_MAX_LINES
  );
}

/** The same set when the file is that way already. */
export function withDiffFileFolded(
  folded: ReadonlySet<string>,
  fileKey: string,
  fold: boolean,
): ReadonlySet<string> {
  if (folded.has(fileKey) === fold) return folded;
  const next = new Set(folded);
  if (fold) next.add(fileKey);
  else next.delete(fileKey);
  return next;
}

export function areAllDiffFilesCollapsed(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): boolean {
  return fileKeys.length > 0 && fileKeys.every((fileKey) => collapsedFileKeys.has(fileKey));
}

export function toggleAllDiffFiles(
  fileKeys: ReadonlyArray<string>,
  collapsedFileKeys: ReadonlySet<string>,
): ReadonlySet<string> {
  return areAllDiffFilesCollapsed(fileKeys, collapsedFileKeys) ? new Set() : new Set(fileKeys);
}
