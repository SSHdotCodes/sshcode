import { useCallback, useRef } from "react";
import { create } from "zustand";
import { observeResize } from "~/lib/observeResize";

/**
 * The window's own buttons (side chat, panel toggles) sit fixed at the top right, over
 * whichever chat header is there. How wide they are depends on the focused chat, so a header
 * under them asks for the width instead of assuming three buttons.
 *
 * Kept out of the page's CSS variables: every element inherits one set on the root, so each
 * new chat, which has fewer buttons, restyled the whole window.
 */
const useWorkspaceControlsStore = create<{ readonly width: string }>()(() => ({
  width: "5.5rem",
}));

/** The end margin of a header that sits under the window's buttons. */
export function useWorkspaceControlsRoom(): string {
  return `calc(${useWorkspaceControlsStore((state) => state.width)} + 0.5rem)`;
}

/** A ref for the buttons' container: keeps the shared width equal to its own. */
export function useWorkspaceControlsWidthRef() {
  const stop = useRef<(() => void) | null>(null);
  return useCallback((element: HTMLElement | null) => {
    stop.current?.();
    stop.current = null;
    if (!element) return;
    // observeResize reports the first size too, after layout and before paint, so mounting a
    // chat does not force a layout here.
    stop.current = observeResize(element, () => {
      const width = `${Math.ceil(element.getBoundingClientRect().width)}px`;
      if (useWorkspaceControlsStore.getState().width !== width) {
        useWorkspaceControlsStore.setState({ width });
      }
    });
  }, []);
}
