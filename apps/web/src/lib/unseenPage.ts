/**
 * While an agent captures a browser tab, the desktop app keeps its window drawing even when nobody
 * can see it, and Chromium then calls this page visible. The app says so beforehand, and the page
 * goes on reading as hidden: a screenshot must not mark the open chat as read or make everything
 * refresh as if someone came back.
 */
export function installUnseenPage(): () => void {
  const subscribe = window.desktopBridge?.onPageUnseen;
  if (subscribe === undefined) return () => undefined;
  let unseen = false;
  const native = (): DocumentVisibilityState =>
    Reflect.get(Document.prototype, "visibilityState", document);
  const current = () => (unseen ? "hidden" : native());
  let shown = current();
  let telling = false;
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: current },
    hidden: { configurable: true, get: () => current() === "hidden" },
  });
  const setUnseen = (next: boolean) => {
    unseen = next;
    if (shown === current()) return;
    shown = current();
    telling = true;
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    telling = false;
  };
  const listening = new AbortController();
  const options = { capture: true, passive: true, signal: listening.signal };
  // On the window and in the capture phase, so before every other listener.
  window.addEventListener(
    "visibilitychange",
    (event) => {
      if (telling) return;
      // The capture is over, and Chromium tells the truth again.
      if (native() === "hidden") unseen = false;
      if (shown === current()) event.stopImmediatePropagation();
      else shown = current();
    },
    options,
  );
  // Someone came back to the window during the capture.
  const seen = () => {
    if (unseen) setUnseen(false);
  };
  for (const type of ["focus", "pointermove", "pointerdown"] as const)
    window.addEventListener(type, seen, options);
  const unsubscribe = subscribe(setUnseen);
  return () => {
    unsubscribe();
    listening.abort();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(document, "hidden");
  };
}
