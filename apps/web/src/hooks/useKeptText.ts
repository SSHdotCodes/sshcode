import { useCallback } from "react";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";

/** Where one of the app's smaller boxes keeps its text. `box` names it and what it writes to. */
export const keptTextTarget = (box: string) => DraftId.make(`box:${box}`);

type NextText = string | ((current: string) => string);

/** Writes a box's kept text from outside the box, without following what is typed there. */
export function setKeptText(box: string, next: NextText): void {
  const store = useComposerDraftStore.getState();
  const target = keptTextTarget(box);
  store.setPrompt(
    target,
    typeof next === "function" ? next(store.getComposerDraft(target)?.prompt ?? "") : next,
  );
}

/**
 * The text of one of the app's smaller boxes. It is kept like a chat's draft until it is sent
 * or emptied: through leaving the view, a reload and a restart. Not for secrets.
 */
export function useKeptText(box: string): readonly [string, (text: NextText) => void] {
  const text = useComposerDraftStore(
    (store) => store.getComposerDraft(keptTextTarget(box))?.prompt ?? "",
  );
  const setText = useCallback((next: NextText) => setKeptText(box, next), [box]);
  return [text, setText];
}
