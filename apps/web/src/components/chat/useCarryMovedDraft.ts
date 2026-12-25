import type { ScopedThreadRef, ThreadMovedFrom } from "@t3tools/contracts";
import { useEffect } from "react";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";

/**
 * A half-written message follows its chat to the other computer, with the review comments,
 * terminal lines, browser notes and chats added to it: the original chat has no message box left
 * to send it from. Text already typed in the arrived chat wins.
 */
export function carryMovedDraft(from: ScopedThreadRef, to: ScopedThreadRef): void {
  const { getComposerDraft, moveComposerPromptAndImages } = useComposerDraftStore.getState();
  if (!composerDraftHasUserContent(getComposerDraft(from))) return;
  if (composerDraftHasUserContent(getComposerDraft(to))) return;
  moveComposerPromptAndImages(from, to);
}

/** Runs in the arrived chat, so a move started on a phone, by an agent or in another window counts. */
export function useCarryMovedDraft(
  from: ThreadMovedFrom | undefined,
  to: ScopedThreadRef | null,
): void {
  const fromEnvironmentId = from?.environmentId;
  const fromThreadId = from?.threadId;
  const toEnvironmentId = to?.environmentId;
  const toThreadId = to?.threadId;
  useEffect(() => {
    if (!fromEnvironmentId || !fromThreadId || !toEnvironmentId || !toThreadId) return;
    carryMovedDraft(
      { environmentId: fromEnvironmentId, threadId: fromThreadId },
      { environmentId: toEnvironmentId, threadId: toThreadId },
    );
  }, [fromEnvironmentId, fromThreadId, toEnvironmentId, toThreadId]);
}
