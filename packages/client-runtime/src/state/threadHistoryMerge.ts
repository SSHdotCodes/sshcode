import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
} from "@t3tools/shared/orchestrationV2Timeline";

export type ThreadHistoryMeta = {
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** A deleted jump target leaves ordinary scrolling and other jumps available. */
  readonly unavailableEntryId?: string;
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

function hasHiddenTurnItemRules(projection: OrchestrationV2ThreadProjection): boolean {
  return (
    projection.runs.some(
      (run) =>
        run.status === "rolled_back" || (run.status === "cancelled" && !run.retainQueuedMessage),
    ) || projection.attempts.some((attempt) => attempt.status === "superseded")
  );
}

/**
 * Merge an older history page into the live projection. Dedupes by
 * sourceThreadId + sourceItemId, keeps chronological order (older first), and
 * preserves newer live rows already present in state.
 */
export function mergeOlderHistoryIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  olderCheckpoints: OrchestrationV2ThreadProjection["checkpoints"] = [],
): OrchestrationV2ThreadProjection {
  if (olderItems.length === 0) {
    return projection;
  }
  const knownCheckpoints = new Set(projection.checkpoints.map(({ id }) => id));
  const addedCheckpoints = olderCheckpoints.filter(({ id }) => !knownCheckpoints.has(id));
  const checkpoints =
    addedCheckpoints.length === 0
      ? projection.checkpoints
      : [...addedCheckpoints, ...projection.checkpoints];

  const currentByKey = new Map(
    projection.visibleTurnItems.map((row) => [projectedItemKey(row), row]),
  );
  const turnItemById = new Map(projection.turnItems.map((item) => [String(item.id), item]));
  const isVisible = hasHiddenTurnItemRules(projection)
    ? createOrchestrationV2TurnItemVisibility({
        runs: projection.runs,
        attempts: projection.attempts,
        items: [...projection.turnItems, ...olderItems.map((row) => row.item)],
      })
    : undefined;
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
      } else if (isVisible !== undefined && !isVisible(row.item)) {
        // An undo or attempt supersede that arrived while this page was in flight
        // already hid its run in projection state; never resurrect those rows.
        continue;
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
  const withCheckpoints =
    checkpoints === projection.checkpoints ? projection : { ...projection, checkpoints };
  if (page.length === 0) return withCheckpoints;
  // Server page order fills gaps between rows from a partial conversation load.
  // Existing rows supply live values; rows outside this range keep their order.
  const current = projection.visibleTurnItems;
  const isLocal = (row: OrchestrationV2ProjectedTurnItem) =>
    row.visibility === "local" && row.sourceThreadId === projection.thread.id;
  // A live update can bring back an old row (a command that just finished), which
  // then sits before rows a later page holds. Such a page goes in by ordinal.
  const crosses =
    !overlaps &&
    (current[0]?.item.ordinal ?? Infinity) < page.at(-1)!.item.ordinal &&
    current.every(isLocal) &&
    page.every(isLocal);
  const visible = overlaps
    ? interleavePage(current, page, pageKeys)
    : crosses
      ? [...page, ...current].sort((left, right) => left.item.ordinal - right.item.ordinal)
      : [...page, ...current];
  if (
    visible.length === projection.visibleTurnItems.length &&
    visible.every((row, index) => row === projection.visibleTurnItems[index])
  )
    return withCheckpoints;
  return {
    ...withCheckpoints,
    turnItems: [...turnItemById.values()],
    visibleTurnItems: renumberVisible(visible),
  };
}

/**
 * Consecutive local pages can share one renumbering of the already loaded rows.
 * The timeline prepends each page, while the underlying items append in arrival
 * order. Leave overlaps, inherited rows and late updates to the single-page merge.
 */
export function prependDisjointHistoryPages(
  projection: OrchestrationV2ThreadProjection,
  pages: readonly OrchestrationV2ThreadHistoryPage[],
): OrchestrationV2ThreadProjection | null {
  const hiddenRunIds = hasHiddenTurnItemRules(projection)
    ? new Set(
        projection.runs
          .filter(
            (run) =>
              run.status === "rolled_back" ||
              (run.status === "cancelled" && !run.retainQueuedMessage),
          )
          .map((run) => run.id),
      )
    : undefined;
  const hasSupersededAttempt =
    hiddenRunIds !== undefined &&
    projection.attempts.some((attempt) => attempt.status === "superseded");
  const ids = new Set<string>();
  const checkpoints = new Set(projection.checkpoints.map(({ id }) => id));
  const chronological: OrchestrationV2ThreadHistoryPage[] = [];
  let before = projection.visibleTurnItems[0]?.item.ordinal ?? Infinity;
  for (const page of pages) {
    if (page.items.length === 0) return null;
    chronological.unshift(page);
    for (const row of page.items) {
      if (
        row.visibility !== "local" ||
        row.sourceThreadId !== projection.thread.id ||
        row.sourceItemId !== row.item.id ||
        row.item.ordinal >= before ||
        ids.has(row.sourceItemId) ||
        (row.item.runId !== null && hiddenRunIds?.has(row.item.runId)) ||
        (hasSupersededAttempt && row.item.type === "run_interrupt_result")
      )
        return null;
      ids.add(row.sourceItemId);
    }
    before = page.items[0]!.item.ordinal;
    for (const checkpoint of page.checkpoints ?? []) {
      if (checkpoints.has(checkpoint.id)) return null;
      checkpoints.add(checkpoint.id);
    }
  }
  if (
    projection.turnItems.some((item) => ids.has(item.id)) ||
    projection.visibleTurnItems.some(
      (row) => row.sourceThreadId !== projection.thread.id || ids.has(row.sourceItemId),
    )
  )
    return null;
  const olderCheckpoints = chronological.flatMap((page) => page.checkpoints ?? []);
  return {
    ...projection,
    turnItems: [
      ...projection.turnItems,
      ...pages.flatMap((page) => page.items.map((row) => row.item)),
    ],
    visibleTurnItems: renumberVisible([
      ...chronological.flatMap((page) => page.items),
      ...projection.visibleTurnItems,
    ]),
    checkpoints:
      olderCheckpoints.length === 0
        ? projection.checkpoints
        : [...olderCheckpoints, ...projection.checkpoints],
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

/** A step still running when the connection dropped may have ended since. A snapshot has every node. */
function settleMissedItems(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  nodes: OrchestrationV2ThreadProjection["nodes"],
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  let nodeById: Map<string, OrchestrationV2ThreadProjection["nodes"][number]> | undefined;
  return rows.map((row) => {
    const { item } = row;
    if (item.nodeId === null || !isUnsettled(item.status)) return row;
    nodeById ??= new Map(nodes.map((node) => [String(node.id), node]));
    const node = nodeById.get(String(item.nodeId));
    if (node === undefined || isUnsettled(node.status)) return row;
    const status = node.status === "rolled_back" ? "interrupted" : node.status;
    return { ...row, item: { ...item, status, completedAt: node.completedAt } };
  });
}

function isUnsettled(
  status: OrchestrationV2ThreadProjection["nodes"][number]["status"],
): status is "idle" | "pending" | "running" | "waiting" {
  return status === "idle" || status === "pending" || status === "running" || status === "waiting";
}

/**
 * A fresh bounded snapshot holds only the newest turns. Rows the client already
 * has from before that window are still right, and may be what is on screen, so
 * they stay in front of it along with the cursor that continues them. Null when
 * the two do not meet: the client missed more than the window covers.
 */
export function keepOlderHistory(
  snapshot: OrchestrationV2ThreadProjection,
  latestLocalTurnOrdinal: number | null,
  previous: {
    readonly projection: OrchestrationV2ThreadProjection;
    readonly history: ThreadHistoryMeta;
  },
): {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly history: ThreadHistoryMeta;
} | null {
  const first = snapshot.visibleTurnItems[0];
  if (first === undefined) return null;
  const rows = previous.projection.visibleTurnItems;
  const key = projectedItemKey(first);
  const start = rows.findIndex((row) => projectedItemKey(row) === key);
  if (start <= 0) return null;
  const older = settleMissedItems(rows.slice(0, start), snapshot.nodes);
  const olderCheckpointIds = new Set(
    older.flatMap(({ item }) => (item.type === "checkpoint" ? [item.checkpointId] : [])),
  );
  return {
    projection: mergeOlderHistoryIntoProjection(
      snapshot,
      older,
      previous.projection.checkpoints.filter(({ id }) => olderCheckpointIds.has(id)),
    ),
    history: { ...previous.history, error: null, latestLocalTurnOrdinal },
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
    if (history?.error) requested = undefined;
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
