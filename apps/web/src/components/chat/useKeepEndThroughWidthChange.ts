import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { observeResize } from "~/lib/observeResize";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";

/** Longer than any chat takes to measure its rows again; only stops a chat that never rests. */
const MAX_FRAMES = 60;

/**
 * Keeps a chat that follows its end there when its column gets another width, as when a pane opens
 * beside it. The list gives up following once the rows in view grow by more than a screen at a
 * time, which long answers do in half the width.
 */
export function useKeepEndThroughWidthChange({
  viewport,
  listRef,
  following,
}: {
  viewport: HTMLElement | null;
  listRef: RefObject<LegendListRef | null>;
  following: boolean;
}) {
  const followingRef = useRef(following);
  useLayoutEffect(() => {
    followingRef.current = following;
  }, [following]);
  useEffect(() => {
    if (!viewport) return;
    let width: number | null = null;
    let frame: number | null = null;
    const stopObserving = observeResize(viewport, () => {
      const nextWidth = viewport.getBoundingClientRect().width;
      const changed = width !== null && width !== nextWidth && nextWidth > 0;
      if (nextWidth > 0) width = nextWidth;
      if (!changed || !followingRef.current) return;
      let framesAtEnd = 0;
      let frames = 0;
      const settle = () => {
        frame = null;
        const list = listRef.current;
        if (!list || !followingRef.current) return;
        if (resolveTimelineIsAtEnd(list.getState()) === false) {
          framesAtEnd = 0;
          void list.scrollToEnd({ animated: false });
        } else {
          framesAtEnd = framesAtEnd + 1;
        }
        frames = frames + 1;
        if (framesAtEnd < 3 && frames < MAX_FRAMES) frame = requestAnimationFrame(settle);
      };
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(settle);
    });
    return () => {
      stopObserving();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [listRef, viewport]);
}
