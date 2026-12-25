import { useCallback, useEffect, useState } from "react";

interface DiffFolds {
  readonly scopeKey: string | null;
  /** The setting for new files these were opened under. */
  readonly foldsBigDiffs: boolean;
  /** Every file that has been in this diff. A file is folded or not when it first shows up. */
  readonly seen: ReadonlySet<string>;
  readonly folded: ReadonlySet<string>;
  /** Whether the reader folded or unfolded something. */
  readonly isChosen: boolean;
}

const NO_FILES: ReadonlySet<string> = new Set();

/** What the reader folded in each diff, for when its panel is opened again. Session-only. */
const chosenFolds = new Map<string, DiffFolds>();

/**
 * Which files of a diff are folded. `foldNewFiles` answers for files that were not in it before:
 * the others stay as they are while an agent adds more, so nothing folds or unfolds under a reader.
 */
export function useFoldedDiffFiles(options: {
  readonly scopeKey: string | null;
  readonly fileKeys: ReadonlyArray<string>;
  readonly foldNewFiles: boolean;
  readonly foldsBigDiffs: boolean;
  /** A file with an unfinished comment, which is not folded away when the diff is opened again. */
  readonly commentedFileKey: string | undefined;
}) {
  const { scopeKey, fileKeys, foldNewFiles, foldsBigDiffs, commentedFileKey } = options;
  const none = { scopeKey, foldsBigDiffs, seen: NO_FILES, folded: NO_FILES, isChosen: false };
  const [shown, setShown] = useState<DiffFolds | null>(null);
  const isOpen =
    shown?.scopeKey === scopeKey && (shown.isChosen || shown.foldsBigDiffs === foldsBigDiffs);
  const opened = isOpen
    ? shown
    : ((scopeKey === null ? undefined : chosenFolds.get(scopeKey)) ?? none);
  const added = fileKeys.filter((fileKey) => !opened.seen.has(fileKey));
  let folds = opened;
  if (added.length > 0) {
    folds = {
      ...opened,
      seen: new Set([...opened.seen, ...added]),
      folded: foldNewFiles ? new Set([...opened.folded, ...added]) : opened.folded,
    };
  }
  if (!isOpen && commentedFileKey !== undefined && folds.folded.has(commentedFileKey)) {
    const folded = new Set(folds.folded);
    folded.delete(commentedFileKey);
    folds = { ...folds, folded };
  }
  if (folds !== shown) setShown(folds);

  useEffect(() => {
    if (shown?.isChosen && shown.scopeKey !== null) chosenFolds.set(shown.scopeKey, shown);
  }, [shown]);

  const setFolded = useCallback(
    (change: (folded: ReadonlySet<string>) => ReadonlySet<string>) =>
      setShown((current) => {
        if (current === null) return current;
        const folded = change(current.folded);
        return folded === current.folded ? current : { ...current, folded, isChosen: true };
      }),
    [],
  );
  return { folded: folds.folded, setFolded };
}
