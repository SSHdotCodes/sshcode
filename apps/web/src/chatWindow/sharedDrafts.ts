import { useRecoveredQueuedEdits } from "../components/chat/recoveredQueuedEdits";
import { usePullRequestReviewStore } from "../components/pullRequest/pullRequestReviewStore";
import {
  applyComposerDraftFromOtherWindow,
  COMPOSER_DRAFT_STORAGE_KEY,
} from "../composerDraftStore";
import { usePendingUserInputDraftStore } from "../pendingUserInputDraftStore";
import { PROMPT_STASH_STORAGE_KEY, reloadPromptStash } from "../promptStashStore";

function onStorage(event: StorageEvent): void {
  if (event.key === null || event.storageArea !== window.localStorage) return;
  if (event.key.startsWith(`${COMPOSER_DRAFT_STORAGE_KEY}:`))
    applyComposerDraftFromOtherWindow(event.key, event.newValue);
  else if (event.key === PROMPT_STASH_STORAGE_KEY) reloadPromptStash();
  else
    for (const store of [
      useRecoveredQueuedEdits,
      usePendingUserInputDraftStore,
      usePullRequestReviewStore,
    ])
      if (event.key === store.persist.getOptions().name) void store.persist.rehydrate();
}

/** Saves what is typed now instead of a moment later, before another window needs it. */
export function flushDrafts(): void {
  window.dispatchEvent(new Event("t3code:flush-pending-storage"));
}

let sharing = false;

/**
 * Keeps unsent messages the same in every window. The main window and a chat's own window both
 * run this from the moment there are two; browser tabs alone go on as before.
 */
export function shareDraftsBetweenWindows(): void {
  if (sharing) return;
  sharing = true;
  window.addEventListener("storage", onStorage);
  // Going to the other window is quicker than the usual wait before a draft is saved.
  window.addEventListener("blur", flushDrafts);
  flushDrafts();
}
