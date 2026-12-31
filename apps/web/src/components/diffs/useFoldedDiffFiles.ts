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

interface DiffFoldOptions {
  readonly scopeKey: string | null;
  readonly fileKeys: ReadonlyArray<string>;
  /** By the file's place in `fileKeys`. */
  readonly foldsNewFile: (index: number) => boolean;
  readonly foldsBigDiffs: boolean;
  /** A file with an unfinished comment, which is not folded away when the diff is opened again. */
  readonly commentedFileKey: string | undefined;
}

function resolveFolds(shown: DiffFolds | null, options: DiffFoldOptions): DiffFolds {
  const { scopeKey, fileKeys, foldsNewFile, foldsBigDiffs, commentedFileKey } = options;
  const none = { scopeKey, foldsBigDiffs, seen: NO_FILES, folded: NO_FILES, isChosen: false };
  const isOpen =
    shown?.scopeKey === scopeKey && (shown.isChosen || shown.foldsBigDiffs === foldsBigDiffs);
  const opened = isOpen
    ? shown
    : ((scopeKey === null ? undefined : chosenFolds.get(scopeKey)) ?? none);
  let folds = opened;
  if (fileKeys.some((fileKey) => !opened.seen.has(fileKey))) {
    const folded = new Set(opened.folded);
    fileKeys.forEach((fileKey, index) => {
      if (fileKey !== commentedFileKey && !opened.seen.has(fileKey) && foldsNewFile(index))
        folded.add(fileKey);
    });
    folds = { ...opened, seen: new Set([...opened.seen, ...fileKeys]), folded };
  }
  if (!isOpen && commentedFileKey !== undefined && folds.folded.has(commentedFileKey)) {
    const folded = new Set(folds.folded);
    folded.delete(commentedFileKey);
    folds = { ...folds, folded };
  }
  return folds;
}

/**
 * Which files of a diff are folded. `foldsNewFile` answers for files that were not in it before:
 * the others stay as they are while more arrive, so nothing folds or unfolds under a reader.
 */
export function useFoldedDiffFiles(options: DiffFoldOptions) {
  const [shown, setShown] = useState(() => resolveFolds(null, options));
  const folds = resolveFolds(shown, options);
  if (folds !== shown) setShown(folds);

  useEffect(() => {
    if (shown.isChosen && shown.scopeKey !== null) chosenFolds.set(shown.scopeKey, shown);
  }, [shown]);

  const setFolded = useCallback(
    (
      change: (folded: ReadonlySet<string>, seen: ReadonlySet<string>) => ReadonlySet<string>,
      source: "reader" | "default" = "reader",
    ) =>
      setShown((current) => {
        if (source === "default" && current.isChosen) return current;
        const folded = change(current.folded, current.seen);
        return folded === current.folded
          ? current
          : { ...current, folded, isChosen: source === "reader" };
      }),
    [],
  );
  return { folded: folds.folded, setFolded };
}
