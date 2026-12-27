import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { pullRequestReviewKey } from "./pullRequestReviewStore";

/** What stands in the box, and the words it was opened on. */
interface PullRequestEdit {
  readonly from: string;
  readonly text: string;
}

/** Names the title or description of a pull request, or one of its remarks by the host's id. */
export const pullRequestEditKey = (
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  what: "title" | "description" | { readonly commentId: string },
) =>
  `${environmentId}:${pullRequestReviewKey(reference)}:${typeof what === "string" ? what : `comment:${what.commentId}`}`;

/**
 * The titles, descriptions and remarks being rewritten. A box goes away with its tab, with the chat beside
 * it and when its row scrolls off the screen, so its words are kept here, and a view shows the box
 * again while there are some. An edit counts only for the words it was opened on; a comment's stays,
 * and says so when it is saved. Session-only: found days later, it would replace what others wrote
 * since.
 */
export const usePullRequestEdits = create<Readonly<Record<string, PullRequestEdit>>>()(() => ({}));

export const keepPullRequestEdit = (key: string, edit: PullRequestEdit) =>
  usePullRequestEdits.setState({ [key]: edit });

/**
 * The words a comment's edit was opened on, or undefined while nobody rewrites it. They can be
 * older than the comment, which may change on the host meanwhile. Words that are the comment by now
 * were saved, and only the answer got lost.
 */
export const commentEditFrom = (edit: PullRequestEdit | undefined, comment: string) =>
  edit === undefined || (edit.from !== comment && edit.text.trim() === comment.trim())
    ? undefined
    : edit.from;

/**
 * Whether the comment changed on the host since its edit was opened. The reader is told, and
 * saving once more replaces the newer words.
 */
export function commentChangedMeanwhile(key: string, comment: string, text: string): boolean {
  const from = commentEditFrom(usePullRequestEdits.getState()[key], comment);
  if (from === undefined || from === comment) return false;
  keepPullRequestEdit(key, { from: comment, text });
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "Could not save the comment",
      description: "Someone changed the comment while you were editing. Save again to replace it.",
    }),
  );
  return true;
}

/** A save may finish after a different view has already started the next edit. */
export function dropPullRequestEdit(key: string, savedText?: string): void {
  const edits = usePullRequestEdits.getState();
  if (savedText !== undefined && edits[key]?.text !== savedText) return;
  const { [key]: _dropped, ...others } = edits;
  usePullRequestEdits.setState(others, true);
}
