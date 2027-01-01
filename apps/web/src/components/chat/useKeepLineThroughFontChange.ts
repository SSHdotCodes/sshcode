import type { LegendListRef } from "@legendapp/list/react";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { getClientSettings } from "~/hooks/useSettings";
import { CHAT_TIMELINE_ANCHOR_OFFSET } from "./timelineScrollAnchoring";

/** Finding the line lays out the page, so switching chats or opening another page skips it. */
const sizeMayChange = (fontSize: number) =>
  getClientSettings().fontSizeInterface !== fontSize ||
  /(^|#)\/settings(?=[/?#]|$)/u.test(location.pathname + location.hash);

// A single message, even a single paragraph, can be thousands of pixels high.
// Find the first character on the line being read before its wrapping changes.
function readingLine(scroll: HTMLElement, fontSize: number) {
  const viewport = scroll.getBoundingClientRect();
  const top = viewport.top + CHAT_TIMELINE_ANCHOR_OFFSET;
  const rows = [...scroll.querySelectorAll("[data-timeline-row-id]")]
    .map((row) => ({ row, box: row.getBoundingClientRect() }))
    .filter(({ box }) => box.bottom > top && box.top < viewport.bottom)
    .sort((a, b) => a.box.top - b.box.top);
  const line = document.createRange();
  for (const { row } of rows) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.nodeValue?.trim()) continue;
      line.selectNodeContents(text);
      const box = line.getBoundingClientRect();
      if (!box.width || box.bottom <= top || box.top >= viewport.bottom) continue;
      let start = 0;
      let end = text.nodeValue.length - 1;
      while (start < end) {
        const middle = Math.floor((start + end) / 2);
        line.setStart(text, middle);
        line.setEnd(text, middle + 1);
        if (line.getBoundingClientRect().bottom > top) end = middle;
        else start = middle + 1;
      }
      line.setStart(text, start);
      line.setEnd(text, start + 1);
      return {
        scroll,
        text,
        line,
        fontSize,
        offset: line.getBoundingClientRect().top - viewport.top,
      };
    }
  }
  return null;
}

/** The layout cleanup still sees the old text, including just before Settings hides the chat. */
export function useKeepLineThroughFontChange({
  listRef,
  following,
  fontSize,
}: {
  listRef: RefObject<Pick<LegendListRef, "getScrollableNode"> | null>;
  following: boolean;
  fontSize: number;
}) {
  const saved = useRef<ReturnType<typeof readingLine>>(null);
  const restoring = useRef(false);
  const followingRef = useRef(following);
  useLayoutEffect(() => {
    followingRef.current = following;
  }, [following]);
  useLayoutEffect(() => {
    const anchor = saved.current;
    saved.current = null;
    const controller = new AbortController();
    let frame = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      controller.abort();
      restoring.current = false;
    };
    if (anchor && anchor.fontSize !== fontSize && !followingRef.current) {
      const { scroll, text, line, offset } = anchor;
      restoring.current = true;
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
        scroll.addEventListener(type, stop, {
          passive: true,
          capture: true,
          signal: controller.signal,
        });
      }
      // Both the font change and the list's subsequent row measurements can move the line.
      let remaining = 5;
      const restore = () => {
        if (!text.isConnected || line.collapsed || followingRef.current) return stop();
        const movement =
          line.getBoundingClientRect().top - scroll.getBoundingClientRect().top - offset;
        if (Math.abs(movement) >= 1) scroll.scrollTop += movement;
        remaining -= 1;
        if (remaining > 0) frame = requestAnimationFrame(restore);
        else stop();
      };
      restore();
    }
    return () => {
      // Settings can reveal the same chat again before its layout has settled.
      if (restoring.current) {
        saved.current = anchor;
        stop();
        return;
      }
      if (followingRef.current || !sizeMayChange(fontSize)) return;
      const scroll = listRef.current?.getScrollableNode();
      if (scroll?.isConnected && scroll.scrollTop > 0 && scroll.clientHeight > 0) {
        saved.current = readingLine(scroll, fontSize);
      }
    };
  }, [fontSize, listRef]);
  return restoring;
}
