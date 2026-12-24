import { useEffect } from "react";

import { useServerTrouble } from "../../hooks/useServerTrouble";
import { serverTroubleAction } from "../../lib/serverTrouble";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Keeps what is wrong with the desktop app's own server in view until it is over. */
export function ServerTroubleNotice() {
  const trouble = useServerTrouble();
  useEffect(() => {
    if (trouble === null) return;
    const action = serverTroubleAction(trouble);
    const id = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: trouble.title,
        description: trouble.detail,
        timeout: 0,
        ...(action && { actionProps: { children: action.label, onClick: action.onClick } }),
      }),
    );
    return () => toastManager.close(id);
  }, [trouble]);
  return null;
}
