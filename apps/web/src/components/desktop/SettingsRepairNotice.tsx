import { useEffect } from "react";

import { subscribeConnectionCatalogNotices } from "../../connection/storage";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Says once when a damaged settings file or saved-computer list could not be read. */
export function SettingsRepairNotice() {
  useEffect(() => {
    const shown = new Set<string>();
    const show = (title: string, description: string) => {
      if (shown.has(description)) return;
      shown.add(description);
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title,
          description,
          timeout: 0,
        }),
      );
    };

    const unsubscribe = subscribeConnectionCatalogNotices((notice) => {
      show("Saved computers couldn't be read", notice);
    });

    void window.desktopBridge?.takeSettingsRepairs?.().then(
      (repairs) => {
        for (const repair of repairs) {
          show("Some settings couldn't be read", repair);
        }
      },
      () => undefined,
    );

    return unsubscribe;
  }, []);
  return null;
}
