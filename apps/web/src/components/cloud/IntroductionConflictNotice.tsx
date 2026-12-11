import { useAtomValue } from "@effect/atom-react";
import {
  introductionConflictMessage,
  introductionConflictTitle,
} from "@t3tools/client-runtime/connection";
import { useEffect } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";

/**
 * One notice per conflicting introduction, naming both sides: a saved computer named a different
 * key for a computer than this browser remembers, or than another saved computer introduced.
 */
export function IntroductionConflictNotice() {
  const { conflicts } = useAtomValue(environmentCatalog.introductionsValueAtom);
  const dismiss = useAtomCommand(environmentCatalog.dismissIntroductionConflict, {
    reportFailure: false,
  });

  useEffect(() => {
    for (const conflict of conflicts) {
      toastManager.add({
        type: "error",
        title: introductionConflictTitle(conflict),
        description: introductionConflictMessage(conflict),
      });
      void dismiss(conflict.environmentId);
    }
  }, [conflicts, dismiss]);

  return null;
}
