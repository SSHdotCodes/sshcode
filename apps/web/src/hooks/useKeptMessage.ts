import { makeSendOnce } from "@t3tools/client-runtime/state/send-once";

import { type ComposerThreadDraftState, useComposerDraftStore } from "../composerDraftStore";
import { randomUUID } from "../lib/utils";
import { keptTextTarget, setKeptText } from "./useKeptText";

// A row or panel can close before a send is confirmed. Each edit replaces the
// draft object, even when the same words are typed again.
const attempts = new WeakMap<ComposerThreadDraftState, ReturnType<typeof makeSendOnce>>();

export function useKeptMessage(box: string) {
  const target = keptTextTarget(box);
  const draft = useComposerDraftStore((store) => store.getComposerDraft(target));
  const sendOnce: ReturnType<typeof makeSendOnce> = (words, attempt) => {
    let send = draft && attempts.get(draft);
    if (!send) {
      send = makeSendOnce(randomUUID);
      if (draft) attempts.set(draft, send);
    }
    return send(words, attempt);
  };
  const clearSent = () => {
    if (draft !== useComposerDraftStore.getState().getComposerDraft(target)) return false;
    setKeptText(box, "");
    return true;
  };
  return {
    text: draft?.prompt ?? "",
    setText: (text: string) => setKeptText(box, text),
    sendOnce,
    clearSent,
  };
}
