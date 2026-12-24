import { useCallback } from "react";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";

/** Where one of the app's smaller boxes keeps its text. `box` names it and what it writes to. */
export const keptTextTarget = (box: string) => DraftId.make(`box:${box}`);

/**
 * The text of one of the app's smaller boxes. It is kept like a chat's draft until it is sent
 * or emptied: through leaving the view, a reload and a restart. Not for secrets.
 */
export function useKeptText(
  box: string,
): readonly [string, (text: string | ((current: string) => string)) => void] {
  const text = useComposerDraftStore(
    (store) => store.getComposerDraft(keptTextTarget(box))?.prompt ?? "",
  );
  const setText = useCallback(
    (next: string | ((current: string) => string)) => {
      const store = useComposerDraftStore.getState();
      const target = keptTextTarget(box);
      store.setPrompt(
        target,
        typeof next === "function" ? next(store.getComposerDraft(target)?.prompt ?? "") : next,
      );
    },
    [box],
  );
  return [text, setText];
}
