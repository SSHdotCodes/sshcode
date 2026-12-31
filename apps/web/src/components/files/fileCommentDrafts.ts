import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { composerTargetKey, type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { persistUnsentText } from "~/lib/storage";
import { fileCommentSectionId } from "~/reviewCommentContext";

import type { FileCommentAnnotationEntry } from "./fileCommentAnnotations";

/** A comment still being written on a line of a project's file. */
export interface FileCommentDraft {
  readonly entry: FileCommentAnnotationEntry;
  /** The file as it was, to find the line again. Null after a reload when it was too long to save. */
  readonly contents: string | null;
}

interface FileCommentDraftsState {
  readonly byFile: Readonly<Record<string, FileCommentDraft>>;
  readonly setDraft: (key: string, draft: FileCommentDraft) => void;
  /** Forgets this comment. Another one, begun in another window meanwhile, stays. */
  readonly finishDraft: (key: string, commentId: string) => void;
}

/** Comments nobody came back to do not pile up: only the ones begun last are saved. */
const MAX_SAVED_COMMENTS = 20;
/** Every saved draft shares a few MB of storage. */
const MAX_SAVED_FILE_CHARS = 20_000;

const without = (byFile: FileCommentDraftsState["byFile"], key: string) => {
  const { [key]: _gone, ...others } = byFile;
  return others;
};

const worthSaving = (byFile: FileCommentDraftsState["byFile"]) =>
  Object.fromEntries(
    Object.entries(byFile)
      .filter(([, draft]) => draft.entry.text.trim() !== "")
      .slice(-MAX_SAVED_COMMENTS)
      .map(([key, draft]) => [
        key,
        (draft.contents?.length ?? 0) <= MAX_SAVED_FILE_CHARS
          ? draft
          : { ...draft, contents: null },
      ]),
  );

/**
 * The unfinished comment of each file, one per chat and file. Kept outside the panel, which is
 * unmounted by another tab or chat, and through a reload or restart.
 */
export const useFileCommentDrafts = create<FileCommentDraftsState>()(
  persist(
    (set) => ({
      byFile: {},
      setDraft: (key, draft) =>
        set(({ byFile }) => ({
          byFile:
            byFile[key]?.entry.id === draft.entry.id
              ? { ...byFile, [key]: draft }
              : { ...without(byFile, key), [key]: draft },
        })),
      finishDraft: (key, commentId) =>
        set((state) =>
          state.byFile[key]?.entry.id === commentId
            ? { byFile: without(state.byFile, key) }
            : state,
        ),
    }),
    {
      ...persistUnsentText<FileCommentDraftsState, "byFile">(
        "t3code:file-comment-drafts:v1",
        ({ byFile }) => ({ byFile: worthSaving(byFile) }),
      ),
      partialize: ({ byFile }) => ({ byFile }),
    },
  ),
);

/** Begins with the chat, like the keys of everything else that is unsent in it. */
export const fileCommentDraftKey = (
  chat: ScopedThreadRef | DraftId,
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
) => `${composerTargetKey(chat)}:${JSON.stringify([environmentId, cwd, relativePath])}`;

/** Takes the unfinished comments of a renamed file, or of the files in a renamed folder, along. */
export function moveFileCommentDrafts(
  environmentId: EnvironmentId,
  cwd: string,
  from: string,
  to: string,
): void {
  const project = `:${JSON.stringify([environmentId, cwd]).slice(0, -1)},`;
  const { byFile, setDraft, finishDraft } = useFileCommentDrafts.getState();
  for (const [key, draft] of Object.entries(byFile)) {
    const pathAt = key.indexOf(project) + project.length;
    if (pathAt < project.length) continue;
    const path = JSON.parse(key.slice(pathAt, -1)) as string;
    if (path !== from && !path.startsWith(`${from}/`)) continue;
    finishDraft(key, draft.entry.id);
    setDraft(`${key.slice(0, pathAt)}${JSON.stringify(to + path.slice(from.length))}]`, draft);
  }
}

/** Has the comments waiting in a chat's message box name a file as it is called now. */
export function moveFileCommentsInMessageBox(
  chat: ScopedThreadRef,
  from: string,
  to: string,
): void {
  const { getComposerDraft, addReviewComment } = useComposerDraftStore.getState();
  for (const comment of getComposerDraft(chat)?.reviewComments ?? []) {
    const { filePath, sectionId } = comment;
    // A comment on a diff belongs to that diff, where the file still has its old name.
    if (sectionId !== fileCommentSectionId(filePath)) continue;
    if (filePath !== from && !filePath.startsWith(`${from}/`)) continue;
    const path = to + filePath.slice(from.length);
    addReviewComment(chat, { ...comment, filePath: path, sectionId: fileCommentSectionId(path) });
  }
}
