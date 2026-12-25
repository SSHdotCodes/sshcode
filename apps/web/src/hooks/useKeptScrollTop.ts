import { useCallback } from "react";

/** How far each area was scrolled when it was last on screen. Session-only. */
const scrollTops = new Map<string, number>();

/** A ref for an area that scrolls, or for the `ScrollArea` around it: opened again, it is where it was left. */
export function useKeptScrollTop(key: string | null) {
  return useCallback(
    (element: HTMLElement | null) => {
      if (!element || key === null) return;
      const area =
        element.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? element;
      area.scrollTop = scrollTops.get(key) ?? 0;
      return () => {
        scrollTops.set(key, area.scrollTop);
      };
    },
    [key],
  );
}
