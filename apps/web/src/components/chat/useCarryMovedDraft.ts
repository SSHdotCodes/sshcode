import type { ScopedThreadRef, ThreadMovedFrom } from "@t3tools/contracts";
import { useEffect } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";

/**
 * A half-written message follows its chat to the other computer: the original chat has no
 * message box left to send it from. Text already typed in the arrived chat wins.
 */
export function carryMovedDraft(from: ScopedThreadRef, to: ScopedThreadRef): void {
  const { getComposerDraft, moveComposerPromptAndImages } = useComposerDraftStore.getState();
  const left = getComposerDraft(from);
  if (!left || (left.prompt.trim() === "" && left.images.length + left.files.length === 0)) return;
  const typed = getComposerDraft(to);
  if (typed && (typed.prompt.trim() !== "" || typed.images.length + typed.files.length > 0)) return;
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
