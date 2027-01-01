import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
} from "@t3tools/shared/orchestrationV2Timeline";

type Jump = NonNullable<OrchestrationV2ThreadHistoryPage["jump"]>;
type ItemKey = Pick<Jump["anchor"], "id" | "ordinal" | "threadId"> & { readonly type?: string };
type ForkOrder = NonNullable<Jump["forkOrder"]>;

/** One contiguous stretch [first, next). Only the live tail has no upper bound. */
export type ThreadHistoryWindow = {
  readonly forkOrder?: ForkOrder;
  readonly first: ItemKey;
  readonly next: ItemKey | null;
  readonly cursor: string | null;
};

export type ThreadHistoryMeta = {
  /** While there are gaps, historyCursor continues the live tail for sequential readers. */
  readonly historyCursor: string | null;
  readonly windows?: readonly ThreadHistoryWindow[];
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** A deleted jump target leaves ordinary scrolling and other jumps available. */
  readonly unavailableEntryId?: string;
  /** True after at least one older page was merged; skip monolithic cache growth. */
  readonly expanded: boolean;
  /** Which rows to save after older pages have been added for reading. */
  readonly cacheWindow?: ThreadCacheWindow;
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

// Match the server's (ordinal, turn_item_id) index, including UTF-8 order
// for imported items with the same ordinal.
export function compareHistoryItems(left: ItemKey, right: ItemKey, forkOrder?: ForkOrder): number {
  // Ordinals restart in each fork. A synthetic marker belongs to the child
  // (item.threadId), even though its cursor names the parent.
  if (forkOrder && left.threadId && right.threadId) {
    if (left.threadId !== right.threadId)
      return forkOrder.indexOf(left.threadId) - forkOrder.indexOf(right.threadId);
    if ((left.type === "fork") !== (right.type === "fork")) return left.type === "fork" ? -1 : 1;
  }
  if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
  if (left.id === right.id) return 0;
  let index = 0;
  for (const character of left.id) {
    const difference = character.codePointAt(0)! - (right.id.codePointAt(index) ?? -1);
    if (difference) return difference;
    index += character.length;
  }
  return -1;
}

function renumberVisible(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ProjectedTurnItem[] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

/** Paging adds turn items, inherited rows and checkpoints. Keep only their original
 * keys for the offline copy, along with the cursor for fetching the rest again. */
export function threadCacheWindow(
  projection: OrchestrationV2ThreadProjection,
  historyCursor: string | null,
) {
  return {
    historyCursor,
    items: new Set(projection.turnItems.map((item) => item.id)),
    inherited: new Set(
      projection.visibleTurnItems
        .filter((row) => row.sourceThreadId !== projection.thread.id)
        .map(projectedItemKey),
    ),
    checkpoints: new Set(projection.checkpoints.map((checkpoint) => checkpoint.id)),
  };
}

type ThreadCacheWindow = ReturnType<typeof threadCacheWindow>;

export function projectionForCache(
  projection: OrchestrationV2ThreadProjection,
  window: ThreadCacheWindow,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    turnItems: projection.turnItems.filter((item) => window.items.has(item.id)),
    visibleTurnItems: renumberVisible(
      projection.visibleTurnItems.filter((row) =>
        row.sourceThreadId === projection.thread.id
          ? window.items.has(row.sourceItemId)
          : window.inherited.has(projectedItemKey(row)),
      ),
    ),
    checkpoints: projection.checkpoints.filter((checkpoint) =>
      window.checkpoints.has(checkpoint.id),
    ),
  };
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
  gaps?: Pick<ThreadHistoryWindow, "forkOrder">,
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
  const visible = gaps
    ? [...current.filter((row) => !pageKeys.has(projectedItemKey(row))), ...page].sort(
        (left, right) => compareHistoryItems(left.item, right.item, gaps.forkOrder),
      )
    : overlaps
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

type PageMeta = Pick<
  OrchestrationV2ThreadHistoryPage,
  "nextCursor" | "hasMoreHistory" | "jump" | "pageStart"
> & { readonly items?: OrchestrationV2ThreadHistoryPage["items"] };

function historyKey(row: OrchestrationV2ProjectedTurnItem, forkOrder?: ForkOrder): ItemKey {
  return {
    id: row.sourceItemId,
    ordinal: row.item.ordinal,
    ...(forkOrder && { threadId: row.item.threadId, type: row.item.type }),
  };
}

/** Insert a jump, or extend a window backwards. Overlap closes a gap, but
 * neither an interrupt dependency nor a conversation preview can close one. */
function extendHistoryWindows(
  current: ThreadHistoryMeta,
  page: PageMeta,
  cursor: string | null,
): readonly ThreadHistoryWindow[] | undefined {
  if (!current.windows && !page.jump) return undefined;
  const firstRow = page.pageStart
    ? page.items?.find((row) => row.sourceItemId === page.pageStart)
    : page.items?.[0];
  const forkOrder = current.windows?.[0]?.forkOrder ?? page.jump?.forkOrder;
  const order = forkOrder ? { forkOrder } : {};
  const windows: ThreadHistoryWindow[] = current.windows
    ? [...current.windows]
    : [{ ...order, first: page.jump!.anchor, cursor, next: null }];
  if (!firstRow) {
    // The last earlier row may have disappeared while we were scrolling.
    const index = windows.findIndex((window) => window.cursor === cursor);
    if (index < 0 || page.jump) return current.windows;
    windows[index] = { ...windows[index]!, cursor: page.nextCursor };
    return page.hasMoreHistory ? windows : windows.slice(index);
  }
  const first = historyKey(firstRow, forkOrder);
  let updated: ThreadHistoryWindow;
  if (page.jump) {
    updated = { ...order, first, cursor: page.nextCursor, next: page.jump.next };
    windows.push(updated);
  } else {
    const index = windows.findIndex((window) => window.cursor === cursor);
    if (index < 0) return current.windows;
    updated = { ...windows[index]!, first, cursor: page.nextCursor };
    windows[index] = updated;
  }
  windows.sort((a, b) => compareHistoryItems(a.first, b.first, forkOrder));
  const merged: ThreadHistoryWindow[] = [];
  for (const window of windows) {
    const last = merged.at(-1);
    if (!last || (last.next && compareHistoryItems(last.next, window.first, forkOrder) < 0)) {
      merged.push(window);
      continue;
    }
    const next =
      last.next && (!window.next || compareHistoryItems(last.next, window.next, forkOrder) < 0)
        ? window.next
        : last.next;
    const nextCursor =
      compareHistoryItems(last.first, window.first, forkOrder) === 0 &&
      (window.cursor === null || window === updated)
        ? window.cursor
        : last.cursor;
    if (next !== last.next || nextCursor !== last.cursor) {
      merged[merged.length - 1] = { ...last, next, cursor: nextCursor };
    }
  }
  return merged;
}

export function applyHistoryPageMeta(
  current: ThreadHistoryMeta,
  page: PageMeta,
  cursor = current.historyCursor,
): ThreadHistoryMeta {
  const windows = extendHistoryWindows(current, page, cursor);
  const tail = windows?.at(-1);
  return {
    historyCursor: tail ? tail.cursor : page.nextCursor,
    hasMoreHistory: tail ? tail.cursor !== null : page.hasMoreHistory,
    ...(windows && windows.length > 1 && { windows }),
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
 * they stay in front of it along with the cursor that continues them. A rollback
 * or replay repair can hide older rows even when the two windows still meet.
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
  // A subagent's card that came back from another chat is in a new place, so the two do not meet there.
  const start = rows.findIndex(
    (row) => projectedItemKey(row) === key && row.item.ordinal === first.item.ordinal,
  );
  if (start <= 0) return null;
  // What another chat took over since is gone here. What came back has a new place.
  const current = new Set(snapshot.visibleTurnItems.map(projectedItemKey));
  const moved = new Set<string>(
    snapshot.turnItems.flatMap((item) =>
      item.type === "system_notice" ? (item.movedSubagents?.taskIds ?? []) : [],
    ),
  );
  let prefix = rows
    .slice(0, start)
    .filter(
      (row) =>
        !current.has(projectedItemKey(row)) &&
        !(row.item.type === "subagent" && moved.has(row.item.subagentId)),
    );
  const before = previous.projection.rolledBackRuns;
  const after = snapshot.rolledBackRuns;
  if (after?.runIds) {
    const undone = new Set(after.runIds);
    prefix = prefix.filter(({ item }) => item.runId === null || !undone.has(item.runId));
  } else if (before?.count !== after?.count || before?.lastId !== after?.lastId) {
    // Rollbacks only accumulate. Keep the other rows if one new id
    // accounts for the entire difference. Otherwise page back afresh.
    if (!after || after.count !== (before?.count ?? 0) + 1 || after.lastId === before?.lastId)
      return null;
    prefix = prefix.filter((row) => row.item.runId !== after.lastId);
  }
  const older = settleMissedItems(prefix, snapshot.nodes);
  const olderCheckpointIds = new Set(
    older.flatMap(({ item }) => (item.type === "checkpoint" ? [item.checkpointId] : [])),
  );
  let history: ThreadHistoryMeta = { ...previous.history, error: null, latestLocalTurnOrdinal };
  if (previous.history.windows) {
    // Reconcile windows against the fresh snapshot's start: any gap it spans is now closed.
    const forkOrder = previous.history.windows[0]?.forkOrder;
    const firstKey = historyKey(first, forkOrder);
    const keptWindows: ThreadHistoryWindow[] = [];
    for (const window of previous.history.windows) {
      if (window.next && compareHistoryItems(window.next, firstKey, forkOrder) < 0) {
        keptWindows.push(window);
      } else if (compareHistoryItems(window.first, firstKey, forkOrder) <= 0) {
        keptWindows.push({ ...window, next: null });
        break;
      }
    }
    const tail = keptWindows.at(-1);
    if (!tail || tail.next !== null) return null;
    const { windows: _previousWindows, ...baseHistory } = history;
    history = {
      ...baseHistory,
      historyCursor: tail.cursor,
      hasMoreHistory: tail.cursor !== null,
      ...(keptWindows.length > 1 ? { windows: keptWindows } : {}),
    };
  }
  return {
    projection: mergeOlderHistoryIntoProjection(
      snapshot,
      older,
      previous.projection.checkpoints.filter(({ id }) => olderCheckpointIds.has(id)),
      previous.history.windows?.[0],
    ),
    history,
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
