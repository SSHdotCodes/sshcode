import {
  type FocusEvent,
  type WheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";

import { observeResize } from "~/lib/observeResize";

export interface HorizontalScrollEdges {
  readonly start: boolean;
  readonly end: boolean;
}

export function measureHorizontalScrollEdges(target: {
  readonly scrollLeft: number;
  readonly clientWidth: number;
  readonly scrollWidth: number;
}): HorizontalScrollEdges {
  return {
    start: target.scrollLeft > 1,
    end: target.scrollLeft + target.clientWidth < target.scrollWidth - 1,
  };
}

export function horizontalScrollFadeClassName(edges: HorizontalScrollEdges): string | undefined {
  if (edges.start && edges.end) {
    return "[mask-image:linear-gradient(to_right,transparent,black_16px,black_calc(100%-16px),transparent)]";
  }
  if (edges.start) {
    return "[mask-image:linear-gradient(to_right,transparent,black_16px)]";
  }
  if (edges.end) {
    return "[mask-image:linear-gradient(to_right,black_calc(100%-16px),transparent)]";
  }
  return undefined;
}

/**
 * Translates a plain vertical wheel gesture into horizontal scrolling when the
 * target overflows horizontally and has no vertical scroll range.
 */
export function applyHorizontalWheelScroll(
  target: {
    scrollLeft: number;
    readonly clientWidth: number;
    readonly scrollWidth: number;
    readonly clientHeight: number;
    readonly scrollHeight: number;
  },
  deltaX: number,
  deltaY: number,
): boolean {
  if (Math.abs(deltaX) > Math.abs(deltaY) || deltaY === 0) return false;
  if (target.scrollWidth <= target.clientWidth + 1) return false;
  if (target.scrollHeight > target.clientHeight + 1) return false;
  const maxScrollLeft = Math.max(0, target.scrollWidth - target.clientWidth);
  const next = Math.max(0, Math.min(maxScrollLeft, target.scrollLeft + deltaY));
  if (next === target.scrollLeft) return false;
  target.scrollLeft = next;
  return true;
}

export function handleHorizontalWheel(event: WheelEvent<HTMLElement>): void {
  applyHorizontalWheelScroll(event.currentTarget, event.deltaX, event.deltaY);
}

// Browsers can leave a partially visible tab stop clipped. Keep its ring
// clear of the 16px edge fades without moving the surrounding page.
function revealFocusedControl({ currentTarget: strip, target }: FocusEvent<HTMLElement>) {
  if (!strip.contains(target) || !target.matches(":focus-visible")) return;
  const limit = strip.scrollWidth - strip.clientWidth;
  if (limit <= 1) return;
  const bounds = strip.getBoundingClientRect();
  const item = target.getBoundingClientRect();
  const edge = Math.max(0, Math.min(16, (bounds.width - item.width) / 2));
  if (item.left < bounds.left + edge) {
    strip.scrollLeft = Math.max(0, strip.scrollLeft + item.left - bounds.left - edge);
  } else if (item.right > bounds.right - edge) {
    strip.scrollLeft = Math.min(limit, strip.scrollLeft + item.right - bounds.right + edge);
  }
}

/** Tracks left/right horizontal overflow edges for edge-fade masks on a scrollable strip. */
export function useHorizontalScrollEdges() {
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [edges, setEdges] = useState<HorizontalScrollEdges>({ start: false, end: false });

  const measure = useCallback(() => {
    if (!scroller) return;
    const next = measureHorizontalScrollEdges(scroller);
    setEdges((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  }, [scroller]);

  useLayoutEffect(measure, [measure]);

  useEffect(() => {
    if (!scroller) return;
    const stopResize = observeResize(scroller, measure);
    if (typeof MutationObserver === "undefined") return stopResize;
    const observer = new MutationObserver(measure);
    observer.observe(scroller, { childList: true, subtree: true, characterData: true });
    return () => {
      stopResize();
      observer.disconnect();
    };
  }, [measure, scroller]);

  return {
    attachScroller: setScroller,
    edges,
    measure,
    fadeClassName: horizontalScrollFadeClassName(edges),
    onFocusCapture: revealFocusedControl,
    onWheel: handleHorizontalWheel,
  };
}
