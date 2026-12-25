import type { FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { persistUnsentText } from "~/lib/storage";

/** A comment still being written, with its file as it was when the comment was begun. */
export interface DiffCommentDraft {
  readonly id: string;
  readonly range: SelectedLineRange;
  readonly rangeLabel: string;
  readonly text: string;
  readonly file: {
    /** Null after a reload when it was too long to save: then the file as it is now is used. */
    readonly fileDiff: FileDiffMetadata | null;
    readonly filePath: string;
    readonly fileKey: string;
    readonly fileVersion: number;
  };
}

interface DiffCommentDraftsState {
  readonly byScope: Readonly<Record<string, DiffCommentDraft>>;
  readonly setDraft: (scope: string, draft: DiffCommentDraft | null) => void;
  readonly setText: (scope: string, text: string) => void;
}

/** Comments nobody came back to do not pile up: only the ones begun last are saved. */
const MAX_SAVED_COMMENTS = 20;
/** Every saved draft shares a few MB of storage. */
const MAX_SAVED_FILE_CHARS = 100_000;

const isShort = ({ additionLines, deletionLines }: FileDiffMetadata) => {
  let chars = 0;
  for (const lines of [additionLines, deletionLines])
    for (const line of lines) chars += line.length;
  return chars <= MAX_SAVED_FILE_CHARS;
};

const worthSaving = (byScope: DiffCommentDraftsState["byScope"]) =>
  Object.fromEntries(
    Object.entries(byScope)
      .filter(([, draft]) => draft.text.trim() !== "")
      .slice(-MAX_SAVED_COMMENTS)
      .map(([scope, draft]) => [
        scope,
        draft.file.fileDiff === null || isShort(draft.file.fileDiff)
          ? draft
          : { ...draft, file: { ...draft.file, fileDiff: null } },
      ]),
  );

/**
 * The unfinished comment of each diff, one per scope: a chat and what of it is compared. Kept
 * outside the panel, which is unmounted by another tab or chat, and through a reload or restart.
 */
export const useDiffCommentDrafts = create<DiffCommentDraftsState>()(
  persist(
    (set) => ({
      byScope: {},
      setDraft: (scope, draft) =>
        set(({ byScope: { [scope]: _previous, ...others } }) => ({
          byScope: draft ? { ...others, [scope]: draft } : others,
        })),
      setText: (scope, text) =>
        set((state) => {
          const draft = state.byScope[scope];
          return draft ? { byScope: { ...state.byScope, [scope]: { ...draft, text } } } : state;
        }),
    }),
    {
      ...persistUnsentText<DiffCommentDraftsState, "byScope">(
        "t3code:diff-comment-drafts:v1",
        ({ byScope }) => ({ byScope: worthSaving(byScope) }),
      ),
      partialize: ({ byScope }) => ({ byScope }),
    },
  ),
);
