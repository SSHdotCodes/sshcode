/** The part of a web page's `document` used here. The phone app has none and pauses by itself. */
interface Page {
  readonly visibilityState: string;
  readonly addEventListener: (type: "visibilitychange", listener: () => void) => void;
  readonly removeEventListener: (type: "visibilitychange", listener: () => void) => void;
}

/**
 * Runs `run` once after `delayMs`. A window that is hidden, minimized or fully covered by then
 * waits, and runs it the moment it is shown, so what a person sees is never older than `delayMs`.
 * Returns the cancel.
 */
export function afterDelay(
  delayMs: number,
  run: () => void,
  { whileHidden = false }: { readonly whileHidden?: boolean } = {},
): () => void {
  let stopWaiting: (() => void) | undefined;
  // @effect-diagnostics-next-line globalTimers:off - Used by atoms, outside an Effect runtime.
  const timer = setTimeout(() => {
    const page = (globalThis as { readonly document?: Page }).document;
    if (whileHidden || page?.visibilityState !== "hidden") return run();
    const onChange = () => {
      if (page.visibilityState === "hidden") return;
      stopWaiting?.();
      run();
    };
    page.addEventListener("visibilitychange", onChange);
    stopWaiting = () => page.removeEventListener("visibilitychange", onChange);
  }, delayMs);
  return () => {
    clearTimeout(timer);
    stopWaiting?.();
  };
}
