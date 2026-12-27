import * as DateTime from "effect/DateTime";
import { applyThreadPullRequestLinkUpdate } from "@t3tools/shared/threadPullRequests";
import { isOrchestrationV2WorkActive, preservesThreadActivityTime } from "@t3tools/contracts";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import {
  restoreSubagentBodies,
  restoreTurnItemBodies,
  type DedupedBodySource,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
  rosterSelectsProviderThread,
  selectsProviderThread,
  withPreviousProviderTurnUsage,
} from "@t3tools/shared/orchestrationV2Timeline";

export type ApplyOrchestrationV2ProjectionEventOptions = {
  readonly partialTimeline?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
};

type VisibleTurnItems = OrchestrationV2ThreadProjection["visibleTurnItems"];

interface VisibleTurnItemsRevision {
  readonly revision: object;
  readonly previousRevision: object | null;
  readonly originRevision: object;
  readonly index: number | null;
  readonly appendedTo?: object | undefined;
}

// Stop only depends on the active run and interrupt requests. Carry a token
// across other deltas without retaining an old transcript.
const interruptRevisions = new WeakMap<OrchestrationV2ThreadProjection["turnItems"], object>();
export function interruptRevision(items: OrchestrationV2ThreadProjection["turnItems"]) {
  let revision = interruptRevisions.get(items);
  if (revision === undefined) interruptRevisions.set(items, (revision = {}));
  return revision;
}

// Streamed commands and text leave the prompts belonging to pending requests untouched.
const requestRevisions = new WeakMap<OrchestrationV2ThreadProjection["turnItems"], object>();
export function requestRevision(items: OrchestrationV2ThreadProjection["turnItems"]) {
  let revision = requestRevisions.get(items);
  if (revision === undefined) requestRevisions.set(items, (revision = {}));
  return revision;
}

function isRequestItem(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" || item?.type === "approval_request";
}

type TurnItems = OrchestrationV2ThreadProjection["turnItems"];

// Only maintain a selection for a transcript someone has actually read.
// A late item that newly qualifies needs a fresh pass to find its place.
function turnItemSelection(matches: (item: OrchestrationV2TurnItem) => boolean) {
  const selections = new WeakMap<TurnItems, TurnItems>();
  function read(items: TurnItems): TurnItems {
    let selected = selections.get(items);
    if (!selected) {
      selected = items.filter(matches);
      selections.set(items, selected);
    }
    return selected;
  }
  function update(
    before: TurnItems,
    after: TurnItems,
    previous: OrchestrationV2TurnItem | undefined,
    item: OrchestrationV2TurnItem,
  ) {
    const selected = selections.get(before);
    if (!selected) return;
    const include = matches(item);
    if (previous && matches(previous)) {
      const changed = selected.slice();
      const index = changed.indexOf(previous);
      if (include) changed[index] = item;
      else changed.splice(index, 1);
      selections.set(after, changed);
    } else if (!include) {
      selections.set(after, selected);
    } else if (!previous) {
      selections.set(after, selected.concat(item));
    }
  }
  return { read, update };
}

const userActions = turnItemSelection(
  (item) => item.type === "run_interrupt_request" || item.type === "user_message",
);
export const projectedUserActions = userActions.read;

// The Tasks tab can show a plan from thousands of commands ago.
const plans = turnItemSelection(
  (item) => item.type === "proposed_plan" || item.type === "todo_list",
);
export const projectedPlanItems = plans.read;

// A child can still be running when its parent's card has already settled.
// Leave the final decision (including rollback and deduplication) to the shared selector.
const background = turnItemSelection(
  (item) =>
    item.type === "subagent" ||
    ((item.type === "command_execution" || item.type === "dynamic_tool") &&
      isOrchestrationV2WorkActive(item.status)),
);
export const backgroundWorkCandidates = background.read;

type EntityIndexNode =
  | { readonly kind: "map"; readonly map: ReadonlyMap<unknown, number> }
  | {
      readonly kind: "append";
      readonly id: unknown;
      readonly index: number;
      readonly prev: EntityIndexNode;
      readonly depth: number;
    };

const MAX_INDEX_OVERLAY_DEPTH = 24;

interface VisibleTurnItemsMeta {
  readonly sequentiallyNumbered: boolean;
  readonly maxLocalOrdinal: number;
}

const visibleTurnItemsRevisions = new WeakMap<VisibleTurnItems, VisibleTurnItemsRevision>();
const visibleTurnItemIndices = new WeakMap<VisibleTurnItems, EntityIndexNode>();
const visibleTurnItemsMeta = new WeakMap<VisibleTurnItems, VisibleTurnItemsMeta>();
const entityIndices = new WeakMap<object, EntityIndexNode>();

function lookupIndexNode(node: EntityIndexNode, id: unknown): number {
  let current: EntityIndexNode = node;
  while (current.kind === "append") {
    if (current.id === id) return current.index;
    current = current.prev;
  }
  return current.map.get(id) ?? -1;
}

function appendIndexNode(
  previous: EntityIndexNode | undefined,
  id: unknown,
  index: number,
): EntityIndexNode | undefined {
  if (previous === undefined) return undefined;
  const depth = previous.kind === "append" ? previous.depth + 1 : 1;
  if (depth > MAX_INDEX_OVERLAY_DEPTH) return undefined;
  return { kind: "append", id, index, prev: previous, depth };
}

function entityIndex<T extends { readonly id: unknown }>(items: ReadonlyArray<T>, id: unknown) {
  let node = entityIndices.get(items);
  if (!node) {
    const next = new Map<unknown, number>();
    for (let index = 0; index < items.length; index++) {
      const itemId = items[index]!.id;
      if (!next.has(itemId)) next.set(itemId, index);
    }
    node = { kind: "map", map: next };
    entityIndices.set(items, node);
  }
  return lookupIndexNode(node, id);
}

/** The same roster index serves stream updates and cards reading the live subagent. */
export function findProjectedSubagent(
  subagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
  id: OrchestrationV2Subagent["id"],
): OrchestrationV2Subagent | undefined {
  return subagents?.[entityIndex(subagents, id)];
}

const latestSubagentByChild = new WeakMap<
  ReadonlyArray<OrchestrationV2Subagent>,
  ReadonlyMap<ThreadId, OrchestrationV2Subagent>
>();

function subagentRowTimestampMs(
  subagent: Pick<OrchestrationV2Subagent, "startedAt" | "updatedAt">,
) {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

/**
 * Latest app-owned subagent record for a child thread, falling back to `id` when
 * the row has no child thread or is provider-native.
 */
export function findLatestProjectedSubagent(
  subagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
  id: OrchestrationV2Subagent["id"],
  childThreadId: ThreadId | null,
): OrchestrationV2Subagent | undefined {
  if (subagents === undefined) return undefined;
  const direct = findProjectedSubagent(subagents, id);
  if (childThreadId === null) return direct;
  let byChild = latestSubagentByChild.get(subagents);
  if (byChild === undefined) {
    const map = new Map<ThreadId, OrchestrationV2Subagent>();
    for (const entry of subagents) {
      if (entry.origin !== "app_owned" || entry.childThreadId === null) continue;
      const previous = map.get(entry.childThreadId);
      if (
        previous === undefined ||
        subagentRowTimestampMs(entry) >= subagentRowTimestampMs(previous)
      ) {
        map.set(entry.childThreadId, entry);
      }
    }
    latestSubagentByChild.set(subagents, map);
    byChild = map;
  }
  return byChild.get(childThreadId) ?? direct;
}

/** Resolve only the queued messages, using the index already maintained for text updates. */
export function findProjectedMessage(
  messages: OrchestrationV2ThreadProjection["messages"],
  id: OrchestrationV2Run["userMessageId"],
) {
  return messages[entityIndex(messages, id)];
}

/** Cards can reuse the stream's item indexes. A cold lookup need not build either index. */
export function findProjectedTurnItem(
  {
    turnItems,
    visibleTurnItems,
  }: Pick<OrchestrationV2ThreadProjection, "turnItems" | "visibleTurnItems">,
  id: OrchestrationV2TurnItem["id"],
) {
  const local = entityIndices.get(turnItems);
  const item = local
    ? turnItems[lookupIndexNode(local, id)]
    : turnItems.find((item) => item.id === id);
  if (item !== undefined) return item;
  const visible = visibleTurnItemIndices.get(visibleTurnItems);
  return (
    visible
      ? visibleTurnItems[lookupIndexNode(visible, id)]
      : visibleTurnItems.find((row) => row.sourceItemId === id)
  )?.item;
}

function initVisibleTurnItemCaches(rows: VisibleTurnItems): {
  readonly node: EntityIndexNode;
  readonly meta: VisibleTurnItemsMeta;
} {
  const next = new Map<unknown, number>();
  let sequentiallyNumbered = true;
  let maxLocalOrdinal = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (!next.has(row.sourceItemId)) next.set(row.sourceItemId, index);
    if (row.position !== index) sequentiallyNumbered = false;
    if (row.visibility === "local" && row.item.ordinal > maxLocalOrdinal) {
      maxLocalOrdinal = row.item.ordinal;
    }
  }
  const node: EntityIndexNode = { kind: "map", map: next };
  const meta: VisibleTurnItemsMeta = { sequentiallyNumbered, maxLocalOrdinal };
  visibleTurnItemIndices.set(rows, node);
  visibleTurnItemsMeta.set(rows, meta);
  return { node, meta };
}

function visibleTurnItemIndex(rows: VisibleTurnItems, id: unknown) {
  let node = visibleTurnItemIndices.get(rows);
  if (!node) {
    node = initVisibleTurnItemCaches(rows).node;
  }
  return lookupIndexNode(node, id);
}

function getVisibleTurnItemsMeta(rows: VisibleTurnItems): VisibleTurnItemsMeta {
  let meta = visibleTurnItemsMeta.get(rows);
  if (!meta) {
    meta = initVisibleTurnItemCaches(rows).meta;
  }
  return meta;
}

/** Local change metadata, without retaining previous snapshots or changing the wire shape. */
export function visibleTurnItemsRevision(rows: VisibleTurnItems): VisibleTurnItemsRevision {
  let revision = visibleTurnItemsRevisions.get(rows);
  if (!revision) {
    const token = {};
    revision = { revision: token, originRevision: token, previousRevision: null, index: null };
    visibleTurnItemsRevisions.set(rows, revision);
  }
  return revision;
}

/** Consecutive chunks of one row may be coalesced before a client renders. */
export function isSingleRowReplacement(
  previous: VisibleTurnItemsRevision,
  next: VisibleTurnItemsRevision,
) {
  return (
    next.index !== null &&
    (next.previousRevision === previous.revision ||
      next.originRevision === previous.revision ||
      (next.index === previous.index && next.originRevision === previous.originRevision))
  );
}

/** An ordered append can be followed by several edits of that same new item before a render.
 * Keep replacement-only readers (including mobile) on their existing length-preserving path. */
export function visibleTurnItemChangeIndex(before: VisibleTurnItems, after: VisibleTurnItems) {
  const previous = visibleTurnItemsRevision(before);
  const next = visibleTurnItemsRevision(after);
  if (next.appendedTo === previous.revision) return before.length;
  return isSingleRowReplacement(previous, next) ? next.index : null;
}

function appendVisibleTurnItem(rows: VisibleTurnItems, row: VisibleTurnItems[number]) {
  const updated = rows.concat(row);
  const token = {};
  visibleTurnItemsRevisions.set(updated, {
    revision: token,
    originRevision: token,
    previousRevision: null,
    index: null,
    appendedTo: visibleTurnItemsRevision(rows).revision,
  });
  return updated;
}

/** Replacing a row in place preserves order and permits incremental client presentation. */
export function replaceVisibleTurnItem(
  rows: VisibleTurnItems,
  index: number,
  row: VisibleTurnItems[number],
): VisibleTurnItems {
  if (index === rows.length) return appendVisibleTurnItem(rows, row);
  const updated = rows.slice();
  updated[index] = row;
  const previous = visibleTurnItemsRevision(rows);
  visibleTurnItemsRevisions.set(updated, {
    revision: {},
    previousRevision: previous.revision,
    originRevision: previous.index === index ? previous.originRevision : previous.revision,
    appendedTo: index === rows.length - 1 ? previous.appendedTo : undefined,
    index,
  });
  const indices = visibleTurnItemIndices.get(rows);
  if (indices && rows[index]?.sourceItemId === row.sourceItemId) {
    visibleTurnItemIndices.set(updated, indices);
  }
  const meta = visibleTurnItemsMeta.get(rows);
  if (
    meta !== undefined &&
    rows[index]?.position === row.position &&
    rows[index]?.visibility === row.visibility &&
    rows[index]?.item.ordinal === row.item.ordinal
  ) {
    visibleTurnItemsMeta.set(updated, meta);
  }
  return updated;
}

function upsertEntity<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = entityIndex(items, item.id);
  const previousNode = entityIndices.get(items);
  if (index === -1) {
    const next = [...items, item];
    const appended = appendIndexNode(previousNode, item.id, items.length);
    if (appended !== undefined) entityIndices.set(next, appended);
    return next;
  }
  const next = items.slice();
  next[index] = item;
  if (previousNode !== undefined) entityIndices.set(next, previousNode);
  return next;
}

/**
 * Runs stay in the order they ran, as the server lists them, because readers take the last one
 * as the latest. A queued run that starts after a newer one went ahead gets a new ordinal.
 */
function upsertRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): ReadonlyArray<OrchestrationV2Run> {
  const next = upsertEntity(runs, run);
  const index = entityIndex(next, run.id);
  const inOrder =
    (next[index - 1]?.ordinal ?? -Infinity) <= run.ordinal &&
    run.ordinal <= (next[index + 1]?.ordinal ?? Infinity);
  // A copy and `sort`: phones have no `toSorted`.
  return inOrder ? next : [...next].sort((left, right) => left.ordinal - right.ordinal);
}

// A deduped item repeats a record the stream already sent; resolve via entity index in O(1).
function latestBodies(projection: OrchestrationV2ThreadProjection): DedupedBodySource {
  return {
    messageText: (id) => findProjectedMessage(projection.messages, id)?.text,
    checkpointFiles: (id) => projection.checkpoints[entityIndex(projection.checkpoints, id)]?.files,
    subagent: (id) => findProjectedSubagent(projection.subagents, id),
  };
}

function removeVisibleItem(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  sourceItemId: OrchestrationV2TurnItem["id"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const index = visibleTurnItemIndex(rows, sourceItemId);
  if (index === -1) return rows;
  return renumberVisibleItems([...rows.slice(0, index), ...rows.slice(index + 1)]);
}

function renumberVisibleItems(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function shouldShowLocalTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
): boolean {
  return isOrchestrationV2TurnItemVisible({
    item,
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
}

function activeVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  let next: Array<(typeof rows)[number]> | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const keep = row.visibility !== "local" || isVisible(row.item);
    if (!keep) {
      next ??= rows.slice(0, index);
      continue;
    }
    next?.push(row);
  }
  return next === null ? rows : renumberVisibleItems(next);
}

function oldestLocalTurnOrdinal(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): number | null {
  let oldest: number | null = null;
  for (const row of rows) {
    if (row.visibility !== "local") continue;
    if (oldest === null || row.item.ordinal < oldest) {
      oldest = row.item.ordinal;
    }
  }
  return oldest;
}

const UNFINISHED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

function shouldDropMissingPartialTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (visibleTurnItemIndex(projection.visibleTurnItems, item.id) !== -1) {
    return false;
  }
  if (item.runId === null) {
    return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
  }
  // A queued run keeps the ordinal it got when queued, so a steer sent later
  // can raise the watermark past it. Items of a run that has not finished are
  // new, not unloaded history: the first lands while the run is still queued,
  // and a bounded window can start after the ones before it.
  if (
    projection.runs.some((run) => run.id === item.runId && UNFINISHED_RUN_STATUSES.has(run.status))
  ) {
    return false;
  }
  // Later items of a run already in the window can raise the watermark first.
  if (
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "local" &&
        row.item.runId === item.runId &&
        row.item.ordinal <= item.ordinal,
    )
  ) {
    return false;
  }
  return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
}

function isBelowPartialWindow(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (
    latestLocalTurnOrdinal !== null &&
    latestLocalTurnOrdinal !== undefined &&
    item.ordinal <= latestLocalTurnOrdinal
  ) {
    return true;
  }
  const oldest = oldestLocalTurnOrdinal(projection.visibleTurnItems);
  return oldest !== null && item.ordinal < oldest;
}

function upsertVisibleTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  partialTimeline: boolean,
  latestLocalTurnOrdinal: number | null | undefined,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const index = visibleTurnItemIndex(rows, item.id);
  const next = {
    position: 0,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
  const previous = index === -1 ? undefined : rows[index]!;
  if (
    previous !== undefined &&
    previous.visibility === next.visibility &&
    previous.sourceThreadId === next.sourceThreadId &&
    previous.sourceItemId === next.sourceItemId &&
    previous.item === item
  ) {
    return rows;
  }
  if (
    previous !== undefined &&
    previous.visibility === "local" &&
    previous.sourceThreadId === item.threadId &&
    previous.item.ordinal === item.ordinal
  ) {
    return replaceVisibleTurnItem(rows, index, { ...next, position: previous.position });
  }
  if (
    index === -1 &&
    partialTimeline &&
    shouldDropMissingPartialTurnItem(projection, item, latestLocalTurnOrdinal)
  ) {
    return rows;
  }
  // The common replay append needs no splice or renumbering. Partial history can
  // contain gaps and queued rows, so check cached sequential numbering & max ordinal.
  if (index === -1) {
    const meta = getVisibleTurnItemsMeta(rows);
    if (meta.sequentiallyNumbered && item.ordinal > meta.maxLocalOrdinal) {
      const updated = appendVisibleTurnItem(rows, { ...next, position: rows.length });
      const appended = appendIndexNode(visibleTurnItemIndices.get(rows), item.id, rows.length);
      if (appended !== undefined) visibleTurnItemIndices.set(updated, appended);
      visibleTurnItemsMeta.set(updated, {
        sequentiallyNumbered: true,
        maxLocalOrdinal: item.ordinal,
      });
      return updated;
    }
  }
  const updated = index === -1 ? [...rows] : [...rows.slice(0, index), ...rows.slice(index + 1)];
  const insertionIndex = updated.findIndex(
    (row) =>
      row.visibility === "local" &&
      (row.item.ordinal > item.ordinal ||
        (row.item.ordinal === item.ordinal &&
          String(row.item.id).localeCompare(String(item.id)) > 0)),
  );
  updated.splice(insertionIndex === -1 ? updated.length : insertionIndex, 0, next);
  return renumberVisibleItems(updated);
}

/** Drops tasks that moved to another chat, with their nodes and cards. */
function withoutMovedSubagents(
  projection: OrchestrationV2ThreadProjection,
  taskIds: ReadonlySet<string>,
): OrchestrationV2ThreadProjection {
  const isMovedCard = (item: OrchestrationV2TurnItem) =>
    item.type === "subagent" && taskIds.has(item.subagentId);
  return {
    ...projection,
    subagents: projection.subagents.filter((task) => !taskIds.has(task.id)),
    nodes: projection.nodes.filter((node) => !taskIds.has(node.id)),
    turnItems: projection.turnItems.filter((item) => !isMovedCard(item)),
    visibleTurnItems: renumberVisibleItems(
      projection.visibleTurnItems.filter((row) => !isMovedCard(row.item)),
    ),
  };
}

/** Applies one committed event to a matching thread projection. */
export function applyOrchestrationV2ProjectionEvent(
  projection: OrchestrationV2ThreadProjection | null,
  event: OrchestrationV2DomainEvent,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  if (projection === null || event.threadId !== projection.thread.id) return projection;

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const base = preservesThreadActivityTime(event)
    ? projection
    : { ...projection, updatedAt: event.occurredAt };
  switch (event.type) {
    case "thread.pull-request-link-updated":
      return {
        ...base,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return { ...base, thread: event.payload };
    // Visited tracking is read state, not activity: skip the updatedAt bump.
    case "thread.visited":
    case "thread.tool-overrides-updated":
    case "thread.marked-unread":
      return { ...projection, thread: event.payload };
    case "run.created":
    case "run.updated": {
      const { providerThreadId } = event.payload;
      const next = {
        ...base,
        thread:
          providerThreadId !== base.thread.activeProviderThreadId &&
          selectsProviderThread(base.runs[entityIndex(base.runs, event.payload.id)], event.payload)
            ? { ...base.thread, activeProviderThreadId: providerThreadId }
            : base.thread,
        runs: upsertRun(base.runs, event.payload),
      };
      // Only rolled_back and unretained cancelled runs can hide already-visible rows.
      if (
        event.payload.status === "rolled_back" ||
        (event.payload.status === "cancelled" && !event.payload.retainQueuedMessage)
      ) {
        return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
      }
      return next;
    }
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated": {
      const next = { ...base, attempts: upsertEntity(base.attempts, event.payload) };
      // Only superseded attempts can hide already-visible interrupt result rows.
      if (event.payload.status === "superseded") {
        return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
      }
      return next;
    }
    case "node.updated":
      return { ...base, nodes: upsertEntity(base.nodes, event.payload) };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertEntity(
          base.subagents,
          restoreSubagentBodies(
            event.payload,
            findProjectedSubagent(base.subagents, event.payload.id),
          ),
        ),
      };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertEntity(base.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...base,
        providerSessions: base.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread: rosterSelectsProviderThread(base.thread, event.payload)
          ? { ...base.thread, activeProviderThreadId: event.payload.id }
          : base.thread,
        providerThreads: upsertEntity(base.providerThreads, event.payload),
      };
    case "provider-turn.updated": {
      // Updates that omit live usage or the generation rate keep the last ones reported.
      const currentIndex = entityIndex(base.providerTurns, event.payload.id);
      const current = currentIndex === -1 ? undefined : base.providerTurns[currentIndex];
      if (
        current !== undefined &&
        event.payload.status === "running" &&
        event.payload.steeringUnavailable === true
      ) {
        return {
          ...base,
          providerTurns: upsertEntity(base.providerTurns, {
            ...current,
            steeringUnavailable: true,
          }),
        };
      }
      const tokenUsage = withPreviousProviderTurnUsage(current, event.payload).tokenUsage;
      const generation = event.payload.generation ?? current?.generation;
      const steeringUnavailable = event.payload.steeringUnavailable ?? current?.steeringUnavailable;
      return {
        ...base,
        providerTurns: upsertEntity(base.providerTurns, {
          ...event.payload,
          ...(tokenUsage === undefined ? {} : { tokenUsage }),
          ...(generation === undefined ? {} : { generation }),
          ...(steeringUnavailable === undefined ? {} : { steeringUnavailable }),
        }),
      };
    }
    case "runtime-request.updated":
      return { ...base, runtimeRequests: upsertEntity(base.runtimeRequests, event.payload) };
    case "message.updated":
      return { ...base, messages: upsertEntity(base.messages, event.payload) };
    case "plan.updated":
      return { ...base, plans: upsertEntity(base.plans, event.payload) };
    case "turn-item.updated": {
      const notice = event.payload;
      if (notice.type === "system_notice" && notice.movedSubagents?.taskIds.length) {
        const moved = notice.movedSubagents;
        return applyOrchestrationV2ProjectionEvent(
          withoutMovedSubagents(projection, new Set(moved.taskIds)),
          { ...event, payload: { ...notice, movedSubagents: { ...moved, taskIds: [] } } },
          options,
        );
      }
      const payload = restoreTurnItemBodies(event.payload, latestBodies(projection));
      if (
        partialTimeline &&
        entityIndex(projection.turnItems, payload.id) === -1 &&
        shouldDropMissingPartialTurnItem(projection, payload, latestLocalTurnOrdinal)
      ) {
        return projection;
      }
      const next = { ...base, turnItems: upsertEntity(base.turnItems, payload) };
      // Only interrupt requests can change another item's visibility. Streaming
      // text/tool updates must not recheck every row against every run.
      const previous = projection.turnItems[entityIndex(projection.turnItems, event.payload.id)];
      background.update(base.turnItems, next.turnItems, previous, payload);
      plans.update(base.turnItems, next.turnItems, previous, payload);
      userActions.update(base.turnItems, next.turnItems, previous, payload);
      const interruptChanged =
        payload.type === "run_interrupt_request" || previous?.type === "run_interrupt_request";
      if (!interruptChanged) {
        const revision = interruptRevisions.get(base.turnItems);
        if (revision) interruptRevisions.set(next.turnItems, revision);
      }
      if (!isRequestItem(payload) && !isRequestItem(previous)) {
        const revision = requestRevisions.get(base.turnItems);
        if (revision) requestRevisions.set(next.turnItems, revision);
      }
      const visible = interruptChanged
        ? { ...next, visibleTurnItems: activeVisibleTurnItems(next) }
        : next;
      return {
        ...next,
        visibleTurnItems: shouldShowLocalTurnItem(next, payload)
          ? upsertVisibleTurnItem(visible, payload, partialTimeline, latestLocalTurnOrdinal)
          : removeVisibleItem(visible.visibleTurnItems, payload.id),
      };
    }
    case "checkpoint-scope.created":
      return { ...base, checkpointScopes: upsertEntity(base.checkpointScopes, event.payload) };
    case "checkpoint.captured":
      return { ...base, checkpoints: upsertEntity(base.checkpoints, event.payload) };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return { ...base, contextHandoffs: upsertEntity(base.contextHandoffs, event.payload) };
    case "context-transfer.created":
    case "context-transfer.updated":
      return { ...base, contextTransfers: upsertEntity(base.contextTransfers, event.payload) };
  }
}
