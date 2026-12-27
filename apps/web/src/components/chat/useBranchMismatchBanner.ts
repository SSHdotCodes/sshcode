import { useState } from "react";

import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { shouldShowBranchMismatchBanner } from "../ChatView.logic";

export function useBranchMismatchBanner(
  target: ComposerThreadTarget,
  key: string | null,
  dismissed: boolean,
) {
  const [revealed, setRevealed] = useState<string | null>(null);
  // Reading the draft for an unchanged branch redraws all of ChatView on the first letter.
  // Once revealed, this warning stays up even if the user clears the draft.
  const watching = key !== null && !dismissed && revealed !== key;
  const composerHasContent = useComposerDraftStore(
    (store) => watching && composerDraftHasUserContent(store.getComposerDraft(target)),
  );
  const shown = shouldShowBranchMismatchBanner({
    hasMismatch: key !== null,
    isDismissed: dismissed,
    composerHasContent,
    wasShownForCurrentMismatch: revealed !== null && revealed === key,
  });
  // A resolved or different mismatch starts over, even if the same branch returns later.
  if (revealed !== key) {
    if (shown) setRevealed(key);
    else if (revealed !== null) setRevealed(null);
  }
  return shown;
}
