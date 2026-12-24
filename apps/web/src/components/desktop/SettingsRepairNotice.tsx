import { useEffect } from "react";

import { stackedThreadToast, toastManager } from "../ui/toast";

/** Says once that the desktop app had to put a damaged settings file right. */
export function SettingsRepairNotice() {
  useEffect(() => {
    void window.desktopBridge?.takeSettingsRepairs?.().then(
      (repairs) => {
        for (const repair of repairs) {
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: "Some settings couldn't be read",
              description: repair,
              timeout: 0,
            }),
          );
        }
      },
      () => undefined,
    );
  }, []);
  return null;
}
