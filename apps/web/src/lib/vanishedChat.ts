import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { stripInlineContextReferences } from "./composerContextReferences";

const deletedHere = new Set<string>();

/** Marks a chat this window deletes, so its going needs no word. The result takes it back. */
export function markChatDeletedHere(threadRef: ScopedThreadRef): () => void {
  const key = scopedThreadKey(threadRef);
  deletedHere.add(key);
  return () => deletedHere.delete(key);
}

/**
 * The open chat went away, as when another window or device deleted it: hands back what the person
 * had typed in it and not sent. Without this the words leave with the chat, unsaid.
 */
export function handBackWordsOfVanishedChat(threadRef: ScopedThreadRef): void {
  if (deletedHere.has(scopedThreadKey(threadRef))) return;
  const drafts = useComposerDraftStore.getState();
  const words = stripInlineContextReferences(
    drafts.getComposerDraft(threadRef)?.prompt ?? "",
  ).trim();
  if (words.length === 0) return;
  const toastId = toastManager.add({
    type: "warning",
    title: "This chat is gone",
    description: "What you had typed in it was not sent.",
    timeout: 0,
    actionProps: {
      children: "Copy text",
      onClick: () => {
        void writeTextToClipboard(words).then(
          () => toastManager.close(toastId),
          // The words stay on screen, so they can still be copied by hand.
          () =>
            toastManager.update(toastId, {
              title: "Your text could not be copied",
              description: words,
            }),
        );
      },
    },
  });
}
