import type { LegendListState } from "@legendapp/list/react";

const LONG_TIMELINE_JUMP_SCREENS = 12;

export function isLongTimelineJumpOffset(
  state: Pick<LegendListState, "scroll" | "scrollLength"> | undefined,
  offset: number,
): boolean {
  if (!state?.scrollLength || !Number.isFinite(offset)) return false;
  return Math.abs(offset - state.scroll) > LONG_TIMELINE_JUMP_SCREENS * state.scrollLength;
}

/**
 * Animating through hundreds of screens makes LegendList mount and remeasure
 * intermediate rows until React hits its nested update limit. Jump directly
 * when the destination is far outside the current viewport.
 */
export function isLongTimelineJump(
  state: LegendListState | undefined,
  index?: number,
  gaps?: readonly { rowIndex: number }[],
): boolean {
  if (!state?.scrollLength) return false;
  // Rows on either side of an unloaded stretch can be thousands of turns apart.
  if (index !== undefined && gaps?.length) {
    const first = Math.min(state.start, index);
    const last = Math.max(state.start, index);
    if (gaps.some(({ rowIndex }) => first < rowIndex && rowIndex <= last)) return true;
  }
  const end = Math.max(0, state.contentLength - state.scrollLength);
  const measured = index === undefined ? end : state.positionAtIndex(index);
  // A row just appended to the end may not have a measured position yet.
  const target =
    measured === undefined && index !== undefined && index >= (state.data?.length ?? 0) - 1
      ? end
      : measured;
  return isLongTimelineJumpOffset(state, target);
}

// A gesture inside the timeline may belong to a nested tool result or code
// block. Only treat it as timeline navigation if it can chain to the outer list.
export function isTimelineScrollTarget(
  target: EventTarget | null,
  timeline: HTMLElement,
  deltaY: number,
): boolean {
  if (!(target instanceof Element) || !timeline.contains(target) || deltaY === 0) return false;

  for (
    let element: Element | null = target;
    element && element !== timeline;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;

    const canScroll =
      deltaY < 0
        ? element.scrollTop > 0
        : element.scrollTop < element.scrollHeight - element.clientHeight;
    if (
      canScroll ||
      style.overscrollBehaviorY === "contain" ||
      style.overscrollBehaviorY === "none"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Sandboxed iframe gestures are invisible to the parent; only their chained
 * scroll arrives. The browser also moves the timeline up on its own: rows
 * re-measured at send and at turn end shrink the content for a frame or more,
 * which clamps the scroll, and a smooth follow scroll can settle on that clamp
 * after the content has grown back. So an upward move counts only when
 * `readerInput` says the reader could be driving it; it is asked only then.
 */
export function createUpwardScrollDetector(initial: { top: number; height: number }) {
  let baseline = initial;
  return (next: {
    top: number;
    height: number;
    programmatic?: boolean;
    readerInput: () => boolean;
  }) => {
    if (next.programmatic || next.height < baseline.height || next.top > baseline.top) {
      baseline = { top: next.top, height: next.height };
      return false;
    }
    if (next.top < baseline.top - 1) {
      baseline = { top: next.top, height: next.height };
      return next.readerInput();
    }
    // A slow scroll can move under a pixel per event; let those moves add up.
    baseline = { top: baseline.top, height: next.height };
    return false;
  };
}

/** Whether an embedded frame in the timeline has the pointer or focus, so its input can chain out. */
export function timelineFrameHasInput(timeline: Element): boolean {
  const active = timeline.ownerDocument.activeElement;
  return (
    (active?.tagName === "IFRAME" && timeline.contains(active)) ||
    timeline.querySelector("iframe:hover") !== null
  );
}

/**
 * Whether upward wheel input means "stop following". A resting finger or a brush on a
 * trackpad sends a few pixels up, and breaking follow on that left a chat that looked pinned
 * but no longer followed (the "Jump to latest" pill then appeared mid-turn). Follow breaks
 * once about a line's worth of upward wheel arrives within a short window; a mouse notch or a
 * real swipe gets there on its first event. Wheeling down starts over.
 */
export function createUpwardWheelIntent(options?: { thresholdPx?: number; windowMs?: number }) {
  const thresholdPx = options?.thresholdPx ?? 24;
  const windowMs = options?.windowMs ?? 500;
  let upward = 0;
  let lastAt = Number.NEGATIVE_INFINITY;
  return (event: { deltaY: number; deltaMode: number; timeStamp: number }): boolean => {
    // Line and page modes (some mice, Firefox) are always deliberate steps.
    if (event.deltaMode !== 0) return event.deltaY < 0;
    if (event.deltaY >= 0 || event.timeStamp - lastAt > windowMs) upward = 0;
    lastAt = event.timeStamp;
    if (event.deltaY >= 0) return false;
    upward += -event.deltaY;
    return upward >= thresholdPx;
  };
}
