import type { DesktopServerTrouble } from "@t3tools/contracts";

import { showBootMessage } from "./bootMessage";

/**
 * Follows what the desktop app knows to be wrong with its own server, starting with what is wrong
 * right now. Does nothing in a browser.
 */
export function watchServerTrouble(
  listener: (trouble: DesktopServerTrouble | null) => void,
): () => void {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (!bridge?.getServerTrouble || !bridge.onServerTrouble) return () => undefined;
  let watching = true;
  const stop = bridge.onServerTrouble(listener);
  void bridge.getServerTrouble().then(
    (trouble) => {
      if (watching && trouble !== null) listener(trouble);
    },
    () => undefined,
  );
  return () => {
    watching = false;
    stop();
  };
}

/** The one thing to press when the desktop app's own server needs help; null when none would. */
export function serverTroubleAction(trouble: DesktopServerTrouble) {
  if (trouble.kind === "disk-full") return null;
  return {
    label: trouble.kind === "not-answering" ? "Restart server" : "Try again",
    onClick: () => void window.desktopBridge?.restartServer?.().catch(() => undefined),
  };
}

/** Says it on the boot splash for as long as the app itself isn't on the page yet. */
export function showServerTroubleOnSplash(): void {
  let restoreSplash: (() => void) | null = null;
  const stop = watchServerTrouble((trouble) => {
    restoreSplash?.();
    restoreSplash = null;
    if (trouble === null) return;
    const action = serverTroubleAction(trouble);
    // Without an action the server works, and the page is about to say it.
    if (action === null) return;
    restoreSplash = showBootMessage([trouble.title, trouble.detail], action);
    if (restoreSplash === null) stop();
  });
}
