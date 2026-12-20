import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { isOrchestrationV2TurnItemVisible } from "@t3tools/shared/orchestrationV2Timeline";

export type ThreadHistoryMeta = {
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** True after at least one older page was merged; skip monolithic cache growth. */
  readonly expanded: boolean;
  /**
   * Max local turn ordinal known for partial progressive windows. Null when
   * unknown (legacy cache) or when history meta is cleared for a full snapshot.
   */
  readonly latestLocalTurnOrdinal: number | null;
};

export const EMPTY_THREAD_HISTORY_META: ThreadHistoryMeta = {
  historyCursor: null,
  hasMoreHistory: false,
  loading: false,
  error: null,
  expanded: false,
  latestLocalTurnOrdinal: null,
};

/** Whether a history-page response still matches the cursor that started it. */
export function isActiveHistoryRequestCursor(
  requestCursor: string,
  history: { readonly historyCursor: string | null },
): boolean {
  return history.historyCursor === requestCursor;
}

/**
 * Clear history loading after an interrupted load-earlier only when the
 * request cursor is still active. Does not touch stream/status/error.
 */
export function clearActiveHistoryLoading(
  requestCursor: string,
  history: ThreadHistoryMeta,
): ThreadHistoryMeta {
  if (!isActiveHistoryRequestCursor(requestCursor, history) || !history.loading) {
    return history;
  }
  return { ...history, loading: false };
}

function projectedItemKey(row: OrchestrationV2ProjectedTurnItem): string {
  return `${row.sourceThreadId}:${row.sourceItemId}`;
}

function renumberVisible(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ProjectedTurnItem[] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

// A page is a contiguous history range, so current rows before its first
// visible row are older than the page start and new page rows sit just
// before the next row both lists share.
function interleavePage(
  current: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  page: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  pageKeys: ReadonlySet<string>,
): OrchestrationV2ProjectedTurnItem[] {
  const currentIndex = new Map(current.map((row, index) => [projectedItemKey(row), index]));
  const merged: OrchestrationV2ProjectedTurnItem[] = [];
  let pending: OrchestrationV2ProjectedTurnItem[] = [];
  let next = 0;
  const emitCurrentThrough = (end: number) => {
    for (; next < end; next += 1) {
      const row = current[next]!;
      if (!pageKeys.has(projectedItemKey(row))) merged.push(row);
    }
  };
  for (const row of page) {
    const index = currentIndex.get(projectedItemKey(row));
    if (index === undefined) {
      pending.push(row);
      continue;
    }
    emitCurrentThrough(index + 1);
    merged.push(...pending, row);
    pending = [];
  }
  merged.push(...pending);
  emitCurrentThrough(current.length);
  return merged;
}

/**
 * Merge an older history page into the live projection. Dedupes by
 * sourceThreadId + sourceItemId, keeps chronological order (older first), and
 * preserves newer live rows already present in state.
 */
export function mergeOlderHistoryIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ThreadProjection {
  if (olderItems.length === 0) {
    return projection;
  }

  const currentByKey = new Map(
    projection.visibleTurnItems.map((row) => [projectedItemKey(row), row]),
  );
  const turnItemById = new Map(projection.turnItems.map((item) => [String(item.id), item]));
  const pageKeys = new Set<string>();
  let overlaps = false;
  const page: OrchestrationV2ProjectedTurnItem[] = [];
  for (const pageRow of olderItems) {
    const key = projectedItemKey(pageRow);
    if (pageKeys.has(key)) continue;
    const current = currentByKey.get(key);
    if (current !== undefined) overlaps = true;
    let row = current ?? pageRow;
    if (
      current === undefined &&
      (row.visibility === "local" || row.sourceThreadId === projection.thread.id)
    ) {
      const currentItem = turnItemById.get(String(row.sourceItemId));
      // Hidden live items stay hidden. Cold snapshots also retain interrupt
      // requests outside the visible window; paging may reveal those requests.
      if (currentItem !== undefined) {
        if (
          currentItem.type !== "run_interrupt_request" ||
          !isOrchestrationV2TurnItemVisible({
            item: currentItem,
            runs: projection.runs,
            attempts: projection.attempts,
            items: projection.turnItems,
          })
        )
          continue;
        row = { ...row, item: currentItem };
      }
    }
    pageKeys.add(key);
    page.push(row);
    if (
      (row.visibility === "local" || row.sourceThreadId === projection.thread.id) &&
      !turnItemById.has(String(row.sourceItemId))
    )
      turnItemById.set(String(row.sourceItemId), row.item);
  }
  if (page.length === 0) return projection;
  // Server page order fills gaps between rows from a partial conversation load.
  // Existing rows supply live values; rows outside this range keep their order.
  const visible = overlaps
    ? interleavePage(projection.visibleTurnItems, page, pageKeys)
    : [...page, ...projection.visibleTurnItems];
  if (
    visible.length === projection.visibleTurnItems.length &&
    visible.every((row, index) => row === projection.visibleTurnItems[index])
  )
    return projection;
  return {
    ...projection,
    turnItems: [...turnItemById.values()],
    visibleTurnItems: renumberVisible(visible),
  };
}

export function applyHistoryPageMeta(
  current: ThreadHistoryMeta,
  page: {
    readonly nextCursor: string | null;
    readonly hasMoreHistory: boolean;
  },
): ThreadHistoryMeta {
  return {
    historyCursor: page.nextCursor,
    hasMoreHistory: page.hasMoreHistory,
    loading: false,
    error: null,
    expanded: true,
    // Preserve the partial-timeline watermark across load-earlier pages.
    latestLocalTurnOrdinal: current.latestLocalTurnOrdinal,
  };
}

/** Whether a client timeline should render its load-earlier control. */
export function shouldShowLoadEarlierControl(history: ThreadHistoryMeta): boolean {
  return history.hasMoreHistory || history.error !== null;
}

/** Ask for a page as the reader approaches the top. Never walk an entire
 * megathread on mount, on a layout correction, or after a failed request.
 * Several scroll events can arrive before the loading flag reaches React. */
export function createHistoryPrefetch() {
  let previousTop: number | undefined;
  let requested: string | undefined;
  let currentThread: string | undefined;
  return (
    threadKey: string,
    history:
      | Pick<ThreadHistoryMeta, "historyCursor" | "hasMoreHistory" | "loading" | "error">
      | undefined,
    top: number,
    viewport: number,
    userScroll: boolean,
    upwardAtStart = false,
  ): boolean => {
    if (threadKey !== currentThread) {
      currentThread = threadKey;
      previousTop = undefined;
      requested = undefined;
    }
    const movingUp = previousTop !== undefined && top < previousTop;
    previousTop = top;
    if (
      !history?.hasMoreHistory ||
      !history.historyCursor ||
      history.loading ||
      history.error !== null ||
      !userScroll ||
      !(movingUp || (upwardAtStart && top <= 1)) ||
      !(viewport > 0) ||
      top > Math.min(1400, viewport * 1.25) ||
      history.historyCursor === requested
    )
      return false;
    requested = history.historyCursor;
    return true;
  };
}
