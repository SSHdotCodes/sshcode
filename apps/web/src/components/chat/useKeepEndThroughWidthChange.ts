import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { observeResize } from "~/lib/observeResize";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";

/** Longer than any chat takes to measure its rows again; only stops a chat that never rests. */
const MAX_FRAMES = 60;

/** Goes to the end until the list has rested there for three frames. Returns how to stop it. */
function settleAtEnd(
  listRef: RefObject<LegendListRef | null>,
  followingRef: RefObject<boolean>,
): () => void {
  let frame: number | null = null;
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
  frame = requestAnimationFrame(settle);
  return () => {
    if (frame !== null) cancelAnimationFrame(frame);
  };
}

/**
 * Brings a chat that follows its end there when the agent stops. A fast answer grows several
 * screens ahead of the smooth scroll, and once nothing works the list follows for one screen only.
 */
export function useKeepEndWhenWorkEnds({
  listRef,
  following,
  working,
}: {
  listRef: RefObject<LegendListRef | null>;
  following: boolean;
  working: boolean;
}) {
  const followingRef = useRef(following);
  const wasWorking = useRef(working);
  useLayoutEffect(() => {
    followingRef.current = following;
  }, [following]);
  useEffect(() => {
    const ended = wasWorking.current && !working;
    wasWorking.current = working;
    if (ended && followingRef.current) return settleAtEnd(listRef, followingRef);
  }, [listRef, working]);
}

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
  const width = useRef<number | null>(null);
  useLayoutEffect(() => {
    followingRef.current = following;
  }, [following]);
  useEffect(() => {
    if (!viewport) return;
    let stopSettling: (() => void) | null = null;
    const stopObserving = observeResize(viewport, () => {
      const nextWidth = viewport.getBoundingClientRect().width;
      const changed = width.current !== null && width.current !== nextWidth && nextWidth > 0;
      if (nextWidth > 0) width.current = nextWidth;
      if (!changed || !followingRef.current) return;
      // ResizeObserver runs after layout and before paint. Legend's scroll request
      // may wait for another frame, leaving the old offset on screen until then.
      const scroll = listRef.current?.getScrollableNode();
      if (scroll) scroll.scrollTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      stopSettling?.();
      stopSettling = settleAtEnd(listRef, followingRef);
    });
    return () => {
      stopObserving();
      stopSettling?.();
    };
  }, [listRef, viewport]);
}
