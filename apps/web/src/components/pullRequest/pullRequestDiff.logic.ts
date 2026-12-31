import type { FileDiffMetadata } from "@pierre/diffs";
import type { PullRequestDiffSide } from "@t3tools/contracts";

import { isEditableFocused } from "~/lib/editableFocus";

/**
 * Whether a conversation's line is really in this file's hunks.
 *
 * A thread naming a file is not the same as a thread the diff can show: its line may have moved
 * out of the change, or sit in a hunk the host withheld. Pinning it anyway would put the remark
 * against whatever code now occupies that line number, and silently dropping it would lose the
 * conversation, so the answer decides which of the two lists it belongs in.
 */
export function isLineInFileDiff(
  file: FileDiffMetadata,
  side: PullRequestDiffSide,
  line: number,
): boolean {
  return file.hunks.some((hunk) =>
    side === "left"
      ? line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount
      : line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount,
  );
}

/** The first line this file's hunks show, null for a file without any, such as a pure rename. */
export function firstLineInFileDiff(
  file: FileDiffMetadata,
): { readonly side: PullRequestDiffSide; readonly line: number } | null {
  const hunk = file.hunks[0];
  if (hunk === undefined) return null;
  return hunk.additionCount > 0
    ? { side: "right", line: hunk.additionStart }
    : { side: "left", line: hunk.deletionStart };
}

/**
 * Whether a box over the code may take the cursor when it is drawn. The diff draws its boxes
 * again when an agent pushes, and a reader typing somewhere else keeps the cursor there. `box`
 * is what the box's `data-kept-box` says, so that it gets back a cursor of its own.
 */
export function mayFocusKeptBox(box: string): boolean {
  return (
    !isEditableFocused() ||
    document.activeElement?.closest("[data-kept-box]")?.getAttribute("data-kept-box") === box
  );
}

/** What the toolbar last asked of every file at once, null being the reader asking nothing yet. */
export type DiffFoldOverride = "expanded" | "folded" | null;
