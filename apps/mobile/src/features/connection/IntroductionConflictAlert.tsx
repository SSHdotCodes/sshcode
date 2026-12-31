import { useAtomValue } from "@effect/atom-react";
import {
  introductionConflictMessage,
  introductionConflictTitle,
} from "@t3tools/client-runtime/connection";
import { useEffect } from "react";
import { Alert } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { subscribeConnectionCatalogNotices } from "../../connection/catalog-store";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * One alert per conflicting introduction, naming both sides: a saved computer named a different
 * key for a computer than this phone remembers, or than another saved computer introduced.
 */
export function IntroductionConflictAlert() {
  const { conflicts } = useAtomValue(environmentCatalog.introductionsValueAtom);
  const dismiss = useAtomCommand(environmentCatalog.dismissIntroductionConflict, {
    reportFailure: false,
  });

  useEffect(() => {
    for (const conflict of conflicts) {
      Alert.alert(introductionConflictTitle(conflict), introductionConflictMessage(conflict));
      void dismiss(conflict.environmentId);
    }
  }, [conflicts, dismiss]);

  useEffect(
    () =>
      subscribeConnectionCatalogNotices((notice) => {
        Alert.alert("Saved computers couldn't be read", notice);
      }),
    [],
  );

  return null;
}
