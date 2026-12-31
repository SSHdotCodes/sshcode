import type { LegendListRef } from "@legendapp/list/react";
import { HISTORY_TARGET_UNAVAILABLE } from "@t3tools/client-runtime/state/threads";
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { toastManager } from "../ui/toast";
import { observeResize } from "~/lib/observeResize";
import type { ThreadFindMatch } from "./threadFind";
import { useThreadFindHighlights } from "./threadFindHighlights";

const FIND_MATCH_VIEW_MARGIN = 96;

/** Materializes missing results and otherwise scrolls only enough to reveal the active text. */
export function useThreadFindNavigation({
  container,
  query,
  match,
  navigationId,
  rowIndex,
  entries,
  listRef,
  contentInsetEndAdjustment,
  listReady,
  historyControls,
}: {
  container: HTMLElement | null;
  query: string;
  match: ThreadFindMatch | null;
  navigationId: number;
  rowIndex: number;
  entries: readonly { readonly id: string }[];
  listRef: RefObject<LegendListRef | null>;
  contentInsetEndAdjustment: number;
  listReady: boolean;
  historyControls?:
    | {
        readonly hasMoreHistory: boolean;
        readonly historyCursor?: string | null | undefined;
        readonly loading: boolean;
        readonly error: string | null;
        readonly unavailableEntryId?: string | undefined;
        readonly onLoadEarlier: (throughEntryId?: string) => void;
      }
    | undefined;
}) {
  const matchKey = match ? `${navigationId}:${query}:${match.entryId}:${match.occurrence}` : null;
  const positioningRef = useRef<{
    key: string;
    rowIndex: number;
    entries: typeof entries;
  } | null>(null);
  const settledMatchRef = useRef<string | null>(null);
  const currentMatchKeyRef = useRef(matchKey);
  const activeRangeRef = useRef<Range | null>(null);
  const pagingPositionRef = useRef<{ key: string; entries: typeof entries; top: number } | null>(
    null,
  );
  /** A text cut to one line that was moved along to its match. */
  const movedLineRef = useRef<HTMLElement | null>(null);
  const currentEntriesRef = useRef(entries);
  useLayoutEffect(() => {
    currentEntriesRef.current = entries;
  }, [entries]);
  useEffect(() => {
    if (!container) return;
    const onScroll = () => {
      const position = pagingPositionRef.current;
      const range = activeRangeRef.current;
      if (
        !position ||
        position.entries !== currentEntriesRef.current ||
        !range?.startContainer.isConnected
      )
        return;
      const rect = range.getBoundingClientRect();
      const viewport = container.getBoundingClientRect();
      if (rect.bottom < viewport.top || rect.top > viewport.bottom)
        pagingPositionRef.current = null;
      else position.top = rect.top;
    };
    container.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => container.removeEventListener("scroll", onScroll, true);
  }, [container]);
  const revealRef = useRef<(range: Range | null) => void>(() => {});
  useLayoutEffect(() => {
    currentMatchKeyRef.current = matchKey;
    return () => {
      currentMatchKeyRef.current = null;
    };
  }, [matchKey]);
  const revealedMatchRef = useRef<{
    key: string;
    scroll: number | undefined;
    width: number;
    height: number;
  } | null>(null);
  const positionedEntriesRef = useRef<typeof entries | null>(null);
  const requestedPagesRef = useRef<{
    key: string | null;
    pages: Set<string>;
    unavailable?: boolean;
  }>({
    key: null,
    pages: new Set(),
  });
  useEffect(() => {
    if (requestedPagesRef.current.key !== matchKey)
      requestedPagesRef.current = { key: matchKey, pages: new Set() };
    if (
      !match ||
      !listReady ||
      rowIndex >= 0 ||
      entries.some((entry) => entry.id === match.entryId)
    )
      return;
    const request = requestedPagesRef.current;
    if (request.unavailable || historyControls?.loading || historyControls?.error) return;
    // Older servers can only tell us the target is missing at the end of history.
    if (
      historyControls?.unavailableEntryId === match.entryId ||
      (!historyControls?.hasMoreHistory && request.pages.size > 0)
    ) {
      request.unavailable = true;
      toastManager.add({ type: "info", title: HISTORY_TARGET_UNAVAILABLE });
      return;
    }
    if (!historyControls?.hasMoreHistory) return;
    const cursor = historyControls.historyCursor ?? entries[0]?.id ?? "first";
    if (request.pages.has(cursor)) return;
    request.pages.add(cursor);

    historyControls.onLoadEarlier(match.entryId);
  }, [entries, historyControls, listReady, match, matchKey, rowIndex]);
  const reveal = useCallback(
    (range: Range | null) => {
      activeRangeRef.current = range;
      const parent = range?.startContainer.parentElement;
      const line =
        parent?.closest<HTMLElement>(
          '.truncate, .chat-markdown-table-container[data-expanded="false"] :is(th, td)',
        ) ?? null;
      const movedLine = movedLineRef.current;
      if (movedLine !== null && movedLine !== line) {
        movedLine.scrollLeft = 0;
        movedLine.style.textOverflow = "";
        movedLineRef.current = null;
      }
      if (!matchKey) {
        positioningRef.current = null;
        settledMatchRef.current = null;
        revealedMatchRef.current = null;
        pagingPositionRef.current = null;
        return;
      }
      const pagingPosition = pagingPositionRef.current;
      if (pagingPosition && pagingPosition.key !== matchKey) pagingPositionRef.current = null;
      if (
        range?.startContainer.isConnected &&
        pagingPosition?.key === matchKey &&
        pagingPosition.entries !== entries
      ) {
        const restore = () => {
          const pinned = pagingPositionRef.current;
          const currentRange = activeRangeRef.current;
          if (
            currentMatchKeyRef.current !== matchKey ||
            !pinned ||
            !currentRange?.startContainer.isConnected
          )
            return;
          const delta = currentRange.getBoundingClientRect().top - pinned.top;
          const scroll = listRef.current?.getState?.().scroll;
          if (Math.abs(delta) >= 1 && typeof scroll === "number")
            listRef.current?.scrollToOffset({ offset: scroll + delta, animated: false });
        };
        pagingPosition.entries = entries;
        restore();
        // The list measures newly inserted activity after the first layout pass.
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            restore();
            if (!historyControls?.loading && pagingPositionRef.current === pagingPosition)
              pagingPositionRef.current = null;
          }),
        );
      }
      if (historyControls?.error) pagingPositionRef.current = null;
      if (revealedMatchRef.current?.key === matchKey) return;
      if (!listReady || rowIndex < 0) return;
      const materialize = () => {
        const list = listRef.current;
        const previous = positioningRef.current;
        if (
          !list ||
          (previous?.key === matchKey &&
            previous.rowIndex === rowIndex &&
            previous.entries === entries)
        )
          return;
        // Activity can insert rows while LegendList waits for layout. Retarget the
        // pending jump instead of treating the first requested index as final.
        const request = { key: matchKey, rowIndex, entries };
        positioningRef.current = request;

        void list
          .scrollToIndex({
            index: rowIndex,
            animated: false,
            viewOffset: FIND_MATCH_VIEW_MARGIN,
          })
          .then(() => {
            if (positioningRef.current !== request || currentMatchKeyRef.current !== matchKey)
              return;

            positionedEntriesRef.current = entries;
            settledMatchRef.current = matchKey;
            revealRef.current(activeRangeRef.current);
          });
      };
      if (!range) {
        if (container) materialize();
        return;
      }

      // A wide table can clip the cell's text as well as the column. Reveal the text
      // first, then measure it again to move the column clear of the table's edge fade.
      const tableViewport = parent?.closest<HTMLElement>(
        '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
      );
      for (const sideScroller of [parent?.closest("pre") ?? line, tableViewport]) {
        if (!sideScroller) continue;
        const rect = range.getBoundingClientRect();
        const viewport = sideScroller.getBoundingClientRect();
        const fade = sideScroller === tableViewport ? 24 : 0;
        const padding = Math.max(16, fade);
        // The last 16 px of a cut line can hold its "…".
        if (rect.left < viewport.left + fade) {
          sideScroller.scrollLeft += rect.left - viewport.left - padding;
        } else if (rect.right > viewport.right - (sideScroller === line ? 16 : fade)) {
          if (sideScroller === line) {
            // Browsers draw nothing past the "…", not even once it is scrolled into view.
            line.style.textOverflow = "clip";
            movedLineRef.current = line;
          }
          sideScroller.scrollLeft += rect.right - viewport.right + padding;
        }
      }
      const rect = range.getBoundingClientRect();
      if (!container) return;
      const viewport = container.getBoundingClientRect();
      if (rect.height === 0) {
        // A narrow window leaves a team's results out of its lines; the line itself is there.
        if (viewport.height > 0) materialize();
        return;
      }
      // Shrink the margin when the band above the composer is short, so the match stays inside it.
      const margin = Math.min(
        FIND_MATCH_VIEW_MARGIN,
        Math.max(0, (viewport.height - contentInsetEndAdjustment - rect.height) / 2),
      );
      const top = viewport.top + margin;
      const bottom = viewport.bottom - margin - contentInsetEndAdjustment;
      const delta =
        rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0;
      // A new list can expose DOM text before its virtual row sizes settle.
      // Await row positioning before measuring an offscreen occurrence.
      if (
        Math.abs(delta) >= 1 &&
        positionedEntriesRef.current !== entries &&
        settledMatchRef.current !== matchKey
      ) {
        materialize();
        return;
      }
      const scroll = listRef.current?.getState?.().scroll;
      positionedEntriesRef.current = entries;

      revealedMatchRef.current = {
        key: matchKey,
        scroll,
        width: viewport.width,
        height: viewport.height,
      };
      if (historyControls?.loading)
        pagingPositionRef.current = { key: matchKey, entries, top: rect.top - delta };
      if (Math.abs(delta) >= 1 && typeof scroll === "number") {
        listRef.current?.scrollToOffset({ offset: scroll + delta, animated: false });
        // Scrolling can mount rows whose measured heights move the selected text again.
        requestAnimationFrame(() => {
          if (currentMatchKeyRef.current !== matchKey) return;
          if (
            listRef.current?.getState?.().scroll === scroll &&
            range.getBoundingClientRect().top === rect.top
          )
            return;
          revealedMatchRef.current = null;
          revealRef.current(activeRangeRef.current);
        });
      }
    },
    [
      container,
      contentInsetEndAdjustment,
      entries,
      historyControls?.loading,
      historyControls?.error,
      listRef,
      listReady,
      matchKey,
      rowIndex,
    ],
  );

  useLayoutEffect(() => {
    revealRef.current = reveal;
  }, [reveal]);

  // Rewrapping a long answer can move the selected word by several screens. Leave
  // the reader alone if they have scrolled since Find positioned the result.
  const finding = matchKey !== null;
  useEffect(() => {
    if (!container || !finding) return;
    let frame: number | null = null;
    const reflow = () => {
      frame = null;
      const last = revealedMatchRef.current;
      if (!last || last.key !== currentMatchKeyRef.current) return;
      const { width, height } = container.getBoundingClientRect();
      if (!width || !height || (last.width === width && last.height === height)) return;
      if (last.scroll === undefined || last.scroll !== listRef.current?.getState?.().scroll) return;
      revealedMatchRef.current = null;
      settledMatchRef.current = null;
      // The rewrap can push the row so far away that the list drops it. Then it is a new jump.
      positioningRef.current = null;
      const range = activeRangeRef.current;
      revealRef.current(range?.startContainer.isConnected ? range : null);
    };
    // The same resize also changes the chat layout and virtual row measurements.
    const stop = observeResize(container, () => {
      if (frame === null) frame = requestAnimationFrame(reflow);
    });
    return () => {
      stop();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [container, finding, listRef]);

  useThreadFindHighlights({
    container,
    query,
    activeRowId: match?.entryId ?? null,
    activeOccurrence: match?.occurrence ?? 0,
    onActiveRange: reveal,
  });
}
