import { createContext, useCallback } from "react";

// While find is active, folded content stays mounted (hidden) so its text can be
// matched. Nothing opens until the selected match lies inside it.
export const MarkdownFindContext = createContext(false);

/**
 * The sections of a chat's answers the reader opened or closed. A long chat
 * drops rows that scroll away, and a section must come back as it was left.
 */
export const MarkdownToggledSectionsContext = createContext<Set<string> | null>(null);

/**
 * Find dispatches `beforematch` on hidden or clipped ancestors of the selected
 * match, like the browser's own find-in-page. `onReveal` must be stable.
 */
export function useFindRevealRef(onReveal: () => void) {
  return useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      element.addEventListener("beforematch", onReveal);
      return () => element.removeEventListener("beforematch", onReveal);
    },
    [onReveal],
  );
}
