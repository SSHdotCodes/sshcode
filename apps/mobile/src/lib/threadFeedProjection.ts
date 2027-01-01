import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  RunId,
} from "@t3tools/contracts";
import {
  isSingleRowReplacement,
  visibleTurnItemsRevision,
} from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { turnItemIsWorkspacePreparation } from "@t3tools/client-runtime/state/turn-item-presentation";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { isMovedWake } from "@t3tools/client-runtime/work-log/monitor-notification";
import { isNewerRunningTool } from "@t3tools/client-runtime/work-log/presentation";
import { cardFromToolItem, cardPresentationsEqual } from "@t3tools/shared/cards";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import {
  appendPresentedFeedEntry,
  applyContinuedWorkLogRows,
  buildThreadFeed,
  deriveThreadFeedPresentation,
  failedFeedRunIds,
  feedRowShowsRunningTool,
  filterDiscordThreadFeed,
  isWorkLogFeedRow,
  responseBoundaryRunId,
  threadFeedPresentationMeta,
  threadFeedRunIsUnsettled,
  toFeedActivity,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
  type ThreadFeedPresentationMeta,
  type ThreadFeedRunTiming,
} from "./threadActivity";

type MessageEntry = Extract<ThreadFeedEntry, { readonly type: "message" }>;

interface FeedRevision {
  readonly revision: object;
  readonly previousRevision: object | null;
  readonly originRevision: object;
  readonly index: number | null;
  /** Entries before this one are those of `previousRevision`; the ones from here on are new. */
  readonly tailFrom?: number;
  /** The new tail reads the same in `summarizeFeed` as the one it replaced. */
  readonly sameSummary?: boolean;
  readonly previousEntry?: MessageEntry;
  readonly originEntry?: MessageEntry;
}

const feedRevisions = new WeakMap<object, FeedRevision>();

export function threadFeedRevision(feed: object): FeedRevision {
  let revision = feedRevisions.get(feed);
  if (!revision) {
    const token = {};
    revision = { revision: token, originRevision: token, previousRevision: null, index: null };
    feedRevisions.set(feed, revision);
  }
  return revision;
}

function replaceStreamingMessage<T extends ThreadFeedEntry>(
  feed: ReadonlyArray<T>,
  index: number,
  entry: T,
): T[] {
  const previousEntry = feed[index];
  const next = feed.slice();
  next[index] = entry;
  const previous = threadFeedRevision(feed);
  feedRevisions.set(next, {
    revision: {},
    previousRevision: previous.revision,
    originRevision: previous.index === index ? previous.originRevision : previous.revision,
    index,
    ...(previousEntry?.type === "message"
      ? {
          previousEntry,
          originEntry: previous.index === index ? previous.originEntry : previousEntry,
        }
      : {}),
  });
  return next;
}

/** Whether two tails of one feed have the same replies, with nothing but plain work around them. */
function tailsSummarizeAlike(
  old: ReadonlyArray<ThreadFeedEntry>,
  next: ReadonlyArray<ThreadFeedEntry>,
): boolean {
  const read = (tail: ReadonlyArray<ThreadFeedEntry>) => {
    const replies: MessageEntry[] = [];
    for (const entry of tail) {
      if (entry.type === "message") {
        if (entry.message.role !== "assistant") return null;
        replies.push(entry);
      } else if (entry.type === "html-render") return null;
    }
    return replies;
  };
  const before = read(old);
  const after = read(next);
  return (
    before !== null &&
    after !== null &&
    before.length === after.length &&
    after.every(
      ({ id, message }, index) =>
        id === before[index]!.id && message.runId === before[index]!.message.runId,
    ) &&
    failedFeedRunIds(old, null).size + failedFeedRunIds(next, null).size === 0 &&
    ![...old, ...next].some(hasMovedWake)
  );
}

const hasMovedWake = (entry: ThreadFeedEntry) =>
  entry.type === "activity-group" &&
  entry.activities.some(({ projectedItem }) => isMovedWake(projectedItem.item));

/** Keeps the entries before `from` and puts `tail` in place of the ones after them. */
function replaceFeedTail(
  feed: ReadonlyArray<ThreadFeedEntry>,
  from: number,
  tail: ReadonlyArray<ThreadFeedEntry>,
  messageIndices: Map<string, number>,
): ThreadFeedEntry[] {
  for (let index = from; index < feed.length; index += 1) {
    const entry = feed[index]!;
    if (entry.type === "message") messageIndices.delete(entry.id);
  }
  const next = feed.slice(0, from);
  for (const entry of tail) {
    if (entry.type === "message") messageIndices.set(entry.id, next.length);
    next.push(entry);
  }
  const revision = {};
  feedRevisions.set(next, {
    revision,
    previousRevision: threadFeedRevision(feed).revision,
    originRevision: revision,
    index: null,
    tailFrom: from,
    sameSummary: from > 0 && tailsSummarizeAlike(feed.slice(from), tail),
  });
  return next;
}

/** Item types whose in-place update can patch one activity without regrouping the feed. */
function patchableActivityItemType(type: OrchestrationV2TurnItem["type"]): boolean {
  return (
    type === "command_execution" ||
    type === "file_change" ||
    type === "file_search" ||
    type === "web_search" ||
    type === "dynamic_tool" ||
    type === "reasoning"
  );
}

/** A successful delegation can vanish from the feed once its output names the
    child, so delegate tools always take the full regrouping path. */
function isDelegateTool(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "dynamic_tool" &&
    resolveT3McpToolDefinition(item.toolName)?.summaryAction === "delegate"
  );
}

/** A dynamic tool carrying an interactive card, HTML render, or MCP App stands alone outside activity groups. */
function becomesStandaloneToolRow(item: OrchestrationV2TurnItem): boolean {
  if (item.type !== "dynamic_tool") return false;
  if (cardFromToolItem(item) !== undefined) return true;
  return (
    item.status === "completed" &&
    (htmlRenderFromToolItem(item) !== undefined || mcpAppFromToolItem(item) !== undefined)
  );
}

function streamingFlag(item: OrchestrationV2TurnItem): boolean {
  return "streaming" in item && typeof item.streaming === "boolean" ? item.streaming : false;
}

/** Items these types never produce feed rows, so their in-place updates change nothing. */
function neverFeedVisible(item: OrchestrationV2TurnItem, liveThoughts: boolean): boolean {
  return (
    item.type === "checkpoint" ||
    item.type === "run_interrupt_request" ||
    (item.type === "reasoning" && streamingFlag(item) && !liveThoughts)
  );
}

/** Work and replies only group with their neighbours, so what they change ends at a message. */
function groupsWithNeighboursOnly(item: OrchestrationV2TurnItem): boolean {
  return item.type === "assistant_message"
    ? item.cutText === undefined
    : (patchableActivityItemType(item.type) && !isDelegateTool(item)) ||
        item.type === "todo_list" ||
        item.type === "checkpoint";
}

type FeedOptions = Parameters<typeof buildThreadFeed>[1];
type FeedNodes = NonNullable<NonNullable<FeedOptions>["nodes"]>;

/**
 * The nodes that came with new items. Null when an older node moved: an item finds its attempt
 * through its node's parents, and a status is no part of that.
 */
function addedNodes(before: FeedNodes = [], after: FeedNodes = []): ReadonlySet<string> | null {
  const added = new Set<string>();
  if (before === after) return added;
  if (after.length < before.length) return null;
  for (let index = before.length; index < after.length; index += 1) added.add(after[index]!.id);
  for (let index = 0; index < before.length; index += 1) {
    const old = before[index]!;
    const node = after[index]!;
    if (
      (node !== old &&
        (node.id !== old.id ||
          node.rootNodeId !== old.rootNodeId ||
          node.parentNodeId !== old.parentNodeId)) ||
      (old.parentNodeId !== null && added.has(old.parentNodeId))
    )
      return null;
  }
  return added;
}

/**
 * The feed after work or replies were added or changed below some message: the entries up to that
 * message stay, the ones after it are built again. Null when more than that may have changed.
 */
function rebuildFeedTail(
  previous: {
    readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    readonly options: FeedOptions;
    readonly feed: ThreadFeedEntry[];
    readonly messageIndices: Map<string, number>;
  },
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  options: FeedOptions,
): ThreadFeedEntry[] | null {
  const added = addedNodes(previous.options?.nodes, options?.nodes);
  if (added === null) return null;
  const old = previous.rows;
  let changed = 0;
  while (changed < rows.length && rows[changed] === old[changed]) changed += 1;
  let lowestOrdinal = Number.POSITIVE_INFINITY;
  for (let index = changed; index < Math.max(old.length, rows.length); index += 1) {
    const before = old[index]?.item;
    const after = rows[index]?.item;
    if (before && !groupsWithNeighboursOnly(before)) return null;
    if (!after) continue;
    if (!groupsWithNeighboursOnly(after)) return null;
    lowestOrdinal = Math.min(lowestOrdinal, after.ordinal);
  }
  let start = changed;
  let from: number | undefined;
  for (; start > 0; start -= 1) {
    const { item } = rows[start - 1]!;
    if (item.type === "user_message" || item.type === "assistant_message") {
      from = previous.messageIndices.get(item.messageId);
      if (from !== undefined && !("cutText" in item && item.cutText !== undefined)) break;
    }
    if (!groupsWithNeighboursOnly(item)) return null;
  }
  if (from === undefined || start === 0) return null;
  let outOfOrder = false;
  for (let index = 0; index < start; index += 1) {
    const { item } = rows[index]!;
    if (item.nodeId !== null && added.has(item.nodeId)) return null;
    outOfOrder ||= item.ordinal > lowestOrdinal;
  }
  // The next item by number tells whether a restart was resumed. A forked chat's own items have
  // lower numbers than those it began with.
  if (outOfOrder && rows.slice(0, start).some(({ item }) => item.type === "system_notice"))
    return null;
  const tail = buildThreadFeed(rows.slice(start), options);
  const kept = previous.feed;
  if (
    kept.length === from + 1 + tail.length &&
    tail.every((entry, index) => entry === kept[from + 1 + index])
  )
    return kept;
  return replaceFeedTail(kept, from + 1, tail, previous.messageIndices);
}

/** A token changes one message, not the grouping or ordering of the transcript. */
export function createThreadFeedProjector() {
  let previous:
    | {
        readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
        readonly version: ReturnType<typeof visibleTurnItemsRevision>;
        readonly options: Parameters<typeof buildThreadFeed>[1];
        readonly feed: ThreadFeedEntry[];
        readonly messageIndices: Map<string, number>;
      }
    | undefined;
  return (
    rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
    options?: Parameters<typeof buildThreadFeed>[1],
  ): ThreadFeedEntry[] => {
    const update = visibleTurnItemsRevision(rows);
    const sameQueuedIds =
      previous?.options?.queuedMessageIds === options?.queuedMessageIds ||
      ((previous?.options?.queuedMessageIds?.length ?? 0) ===
        (options?.queuedMessageIds?.length ?? 0) &&
        (previous?.options?.queuedMessageIds ?? []).every(
          (id, index) => id === options?.queuedMessageIds?.[index],
        ));
    const sameSettings =
      previous &&
      previous.options?.attempts === options?.attempts &&
      previous.options?.liveThoughts === options?.liveThoughts &&
      sameQueuedIds &&
      (previous.options?.anchoredMessages === options?.anchoredMessages ||
        (!previous.options?.anchoredMessages?.length && !options?.anchoredMessages?.length));
    const sameOptions = sameSettings && previous?.options?.nodes === options?.nodes;
    if (previous && sameOptions && previous.rows === rows) return previous.feed;
    if (
      previous &&
      sameOptions &&
      isSingleRowReplacement(previous.version, update) &&
      update.index !== null
    ) {
      const row = rows[update.index];
      const old = previous.rows[update.index];
      const item = row?.item;
      const index =
        item?.type === "assistant_message"
          ? previous.messageIndices.get(item.messageId)
          : undefined;
      const entry = index === undefined ? undefined : previous.feed[index];
      if (
        row &&
        old &&
        item?.type === "assistant_message" &&
        old.item.type === "assistant_message" &&
        item.streaming &&
        old.item.streaming &&
        item.messageId === old.item.messageId &&
        item.runId === old.item.runId &&
        row.visibility === old.visibility &&
        row.sourceThreadId === old.sourceThreadId &&
        row.sourceItemId === old.sourceItemId &&
        index !== undefined &&
        entry?.type === "message" &&
        entry.message.text.trim().length > 0 &&
        item.text.trim().length > 0 &&
        entry.createdAt === DateTime.formatIso(item.startedAt ?? item.updatedAt)
      ) {
        const feed = replaceStreamingMessage(previous.feed, index, {
          ...entry,
          message: {
            ...entry.message,
            text: item.text,
            attachments: item.attachments ?? [],
            updatedAt: DateTime.formatIso(item.updatedAt),
            projectedItem: row,
          },
        });
        previous = { ...previous, rows, version: update, options, feed };
        return feed;
      }
      if (
        row &&
        old &&
        item &&
        row.visibility === old.visibility &&
        row.sourceThreadId === old.sourceThreadId &&
        row.sourceItemId === old.sourceItemId
      ) {
        // Todos, checkpoints and hidden streaming thoughts never draw, so their
        // updates cannot change the feed.
        if (
          neverFeedVisible(item, options?.liveThoughts === true) &&
          neverFeedVisible(old.item, options?.liveThoughts === true)
        ) {
          previous = { ...previous, rows, version: update, options };
          return previous.feed;
        }
        // A streaming tool's output chunk rewrites one activity in one group;
        // grouping keys are unchanged, so the rest of the feed is untouched.
        if (
          patchableActivityItemType(item.type) &&
          old.item.type === item.type &&
          item.status === old.item.status &&
          streamingFlag(item) === streamingFlag(old.item) &&
          !isDelegateTool(item) &&
          !isDelegateTool(old.item) &&
          !turnItemIsWorkspacePreparation(item) &&
          !turnItemIsWorkspacePreparation(old.item) &&
          !becomesStandaloneToolRow(item) &&
          !becomesStandaloneToolRow(old.item) &&
          item.runId === old.item.runId &&
          item.nodeId === old.item.nodeId &&
          item.parentItemId === old.item.parentItemId &&
          (item.type !== "reasoning" || !(streamingFlag(item) && !options?.liveThoughts))
        ) {
          const activityId = `${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`;
          // Streaming work is tail work: scan the last few feed rows instead of
          // keeping a per-item index of the whole transcript.
          for (
            let feedIndex = previous.feed.length - 1;
            feedIndex >= 0 && feedIndex >= previous.feed.length - 8;
            feedIndex -= 1
          ) {
            const group = previous.feed[feedIndex];
            if (group?.type !== "activity-group") continue;
            const activityIndex = group.activities.findIndex(
              (activity) => activity.id === activityId,
            );
            if (activityIndex < 0) continue;
            const oldActivity = group.activities[activityIndex]!;
            const nextActivity = toFeedActivity(row, oldActivity.attemptId);
            if (
              options?.anchoredMessages?.length &&
              nextActivity.createdAt !== oldActivity.createdAt
            ) {
              break;
            }
            const activities = group.activities.slice();
            activities[activityIndex] = nextActivity;
            const feed = replaceStreamingMessage(previous.feed, feedIndex, {
              ...group,
              createdAt: activityIndex === 0 ? nextActivity.createdAt : group.createdAt,
              activities,
            });
            previous = { ...previous, rows, version: update, options, feed };
            return feed;
          }
        }
      }
    }
    if (previous && sameSettings && !options?.anchoredMessages?.length) {
      const feed = rebuildFeedTail(previous, rows, options);
      if (feed) {
        previous = { ...previous, rows, version: update, options, feed };
        return feed;
      }
    }
    const feed = buildThreadFeed(rows, options);
    previous = {
      rows,
      version: update,
      options,
      feed,
      messageIndices: new Map(
        feed.flatMap((entry, index) =>
          entry.type === "message" ? [[entry.id, index] as const] : [],
        ),
      ),
    };
    return feed;
  };
}

function sameUtc(
  left: ThreadFeedRunTiming["startedAt"],
  right: ThreadFeedRunTiming["startedAt"],
): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
}

function runTimingsEqual(
  left: ReadonlyArray<ThreadFeedRunTiming> | undefined,
  right: ReadonlyArray<ThreadFeedRunTiming> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return (left?.length ?? 0) === (right?.length ?? 0);
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.id !== b.id ||
      a.status !== b.status ||
      a.restartContinuationOfRunId !== b.restartContinuationOfRunId ||
      !sameUtc(a.workStartedAt ?? null, b.workStartedAt ?? null) ||
      !sameUtc(a.startedAt, b.startedAt) ||
      !sameUtc(a.completedAt, b.completedAt)
    ) {
      return false;
    }
  }
  return true;
}

const messageRunId = (entry: ThreadFeedEntry | undefined) =>
  entry?.type === "message" ? entry.message.runId : undefined;

/** Reuse folds and tool groups while only an already-visible streaming message changes. */
export function createThreadFeedPresentationProjector() {
  let previous:
    | {
        readonly version: FeedRevision;
        readonly options: readonly unknown[];
        readonly runs: ReadonlyArray<ThreadFeedRunTiming> | undefined;
        readonly input: ReadonlyArray<ThreadFeedEntry>;
        readonly feed: ThreadFeedEntry[];
        readonly messageIndices: Map<string, number>;
        readonly meta: ThreadFeedPresentationMeta | null;
      }
    | undefined;
  return (...args: Parameters<typeof deriveThreadFeedPresentation>): ThreadFeedEntry[] => {
    const [feed, run, expandedRuns, expandedGroups, startedAt, runless, runs, botChat] = args;
    const options = [
      run?.runId,
      run?.status,
      run?.startedAt,
      run?.completedAt,
      expandedRuns,
      expandedGroups,
      startedAt,
      runless,
      botChat,
    ];
    const update = threadFeedRevision(feed);
    const previousOptions = previous?.options;
    const sameOptions =
      previous !== undefined &&
      options.every((value, index) => value === previousOptions?.[index]) &&
      runTimingsEqual(previous.runs, runs);
    if (previous && sameOptions && previous.version.revision === update.revision)
      return previous.feed;
    if (
      previous &&
      isSingleRowReplacement(previous.version, update) &&
      update.index !== null &&
      sameOptions
    ) {
      const entry = feed[update.index];
      const index = entry?.type === "message" ? previous.messageIndices.get(entry.id) : undefined;
      if (index !== undefined && entry?.type === "message") {
        const presented = replaceStreamingMessage(previous.feed, index, entry);
        previous = { ...previous, version: update, input: feed, feed: presented };
        return presented;
      }
      const patched = patchActiveTailGroupPresentation(
        feed,
        update.index,
        previous,
        run,
        expandedGroups ?? new Set<string>(),
        startedAt ?? null,
      );
      if (patched !== null) {
        previous = { ...previous, version: update, input: feed, feed: patched };
        return patched;
      }
    }
    const from = update.tailFrom;
    // The turn at work does not fold, so its latest work and replies only draw their own rows.
    if (
      previous &&
      sameOptions &&
      from !== undefined &&
      update.previousRevision === previous.version.revision &&
      previous.meta?.activeRunFailed === false &&
      startedAt &&
      threadFeedRunIsUnsettled(run) &&
      run.status !== "preparing" &&
      // The first work after a restart without a prompt opens the turn above it again.
      (previous.input.length > from === feed.length > from ||
        messageRunId(feed[from - 1]) === run.runId) &&
      [...previous.input.slice(from), ...feed.slice(from)].every(
        (entry) =>
          responseBoundaryRunId(entry) === undefined &&
          (entry.type === "message"
            ? entry.message.runId === run.runId
            : entry.type === "activity-group" && entry.runId === run.runId),
      )
    ) {
      const boundary = previous.messageIndices.get(feed[from - 1]!.id);
      if (boundary !== undefined) {
        const rows = deriveThreadFeedPresentation(
          feed,
          run,
          expandedRuns,
          expandedGroups,
          startedAt,
          runless,
          runs,
          botChat,
          { from, rows: previous.feed.slice(0, boundary + 1) },
        );
        const presented = replaceFeedTail(
          previous.feed,
          boundary + 1,
          rows.slice(boundary + 1),
          previous.messageIndices,
        );
        previous = {
          ...previous,
          version: update,
          input: feed,
          feed: presented,
          meta: threadFeedPresentationMeta(rows),
        };
        return presented;
      }
    }
    const presented = deriveThreadFeedPresentation(...args);
    previous = {
      version: update,
      options,
      runs,
      input: feed,
      feed: presented,
      messageIndices: new Map(
        presented.flatMap((entry, index) =>
          entry.type === "message" ? [[entry.id, index] as const] : [],
        ),
      ),
      meta: threadFeedPresentationMeta(presented),
    };
    return presented;
  };
}

/**
 * Patches the presented rows when one activity group in the active tail is
 * replaced in place. Returns null whenever anything the patch cannot prove
 * unchanged is involved, so the caller falls back to a full derive.
 */
function patchActiveTailGroupPresentation(
  feed: ReadonlyArray<ThreadFeedEntry>,
  index: number,
  previous: {
    readonly input: ReadonlyArray<ThreadFeedEntry>;
    readonly feed: ThreadFeedEntry[];
    readonly messageIndices: Map<string, number>;
    readonly meta: ThreadFeedPresentationMeta | null;
  },
  run: ThreadFeedLatestRun | null,
  expandedGroups: ReadonlySet<string>,
  startedAt: string | null,
): ThreadFeedEntry[] | null {
  const meta = previous.meta;
  const entry = feed[index];
  const oldEntry = previous.input[index];
  if (!meta || meta.tailEntryId === null || meta.activeRunFailed) return null;
  if (index !== feed.length - 1) return null;
  if (entry?.type !== "activity-group" || oldEntry?.type !== "activity-group") return null;
  if (entry.id !== oldEntry.id || entry.id !== meta.tailEntryId) return null;
  if (entry.runId === null || entry.runId !== oldEntry.runId) return null;
  if (entry.activities.length !== oldEntry.activities.length) return null;
  // The tail group must belong to the active run: settled runs fold, and a
  // folded group cannot be patched row-for-row.
  if (!threadFeedRunIsUnsettled(run) || run.runId !== entry.runId) return null;
  if (startedAt === null || run.status === "preparing") return null;
  const activeRunId = run.runId;
  let changedActivities = 0;
  for (let position = 0; position < entry.activities.length; position += 1) {
    const next = entry.activities[position]!;
    const old = oldEntry.activities[position]!;
    if (next === old) continue;
    changedActivities += 1;
    if (next.id !== old.id || next.lifecycleStatus !== old.lifecycleStatus) return null;
    if (next.workEntry.itemType !== old.workEntry.itemType) return null;
    // A severe provider error splits the group's rows and marks the run failed.
    if (next.workEntry.itemType === "error" && next.lifecycleStatus === "failed") return null;
  }
  if (changedActivities !== 1) return null;
  // The identity of the running tool decides live row treatment and the status
  // row; if it moved to another activity, only a full derive is correct.
  let runningTool: ThreadFeedActivity | undefined;
  for (const candidate of feed) {
    if (candidate.type !== "activity-group" || candidate.runId !== activeRunId) continue;
    for (const activity of candidate.activities) {
      if (isNewerRunningTool(activity.workEntry, runningTool?.workEntry)) runningTool = activity;
    }
  }
  if (runningTool === undefined || runningTool.id !== meta.runningToolId) return null;
  const tailRows: ThreadFeedEntry[] = [];
  appendPresentedFeedEntry(tailRows, entry, expandedGroups, activeRunId, true, true, runningTool);
  // The patch keeps the status row away only when the running tool is still
  // visible inside the new tail rows; anything else needs the full scan.
  if (meta.thinkingRowCount !== 0) return null;
  if (!tailRows.some((row) => feedRowShowsRunningTool(row, runningTool))) return null;
  const continuedTailRows = applyContinuedWorkLogRows(tailRows);
  const boundaryRow = meta.tailRowsStart > 0 ? previous.feed[meta.tailRowsStart - 1] : undefined;
  const shouldContinueBoundary =
    boundaryRow !== undefined &&
    isWorkLogFeedRow(boundaryRow) &&
    isWorkLogFeedRow(continuedTailRows[0]);
  // If the boundary row's continuation flipped (either gained or lost), fall back to a
  // full derive so prior rows are never mutated or left with stale continuesWorkLog flags.
  if (shouldContinueBoundary !== (boundaryRow?.continuesWorkLog === true)) return null;
  const previousTailRowCount = previous.feed.length - meta.tailRowsStart;
  if (continuedTailRows.length === 1 && previousTailRowCount === 1) {
    return replaceStreamingMessage(previous.feed, meta.tailRowsStart, continuedTailRows[0]!);
  }
  return replaceFeedTail(
    previous.feed,
    meta.tailRowsStart,
    continuedTailRows,
    previous.messageIndices,
  );
}

/** A user-role message drawn as the user's bubble, not folded like a tool row. */
function messageIsUserBubble({ message }: MessageEntry) {
  return (
    message.role === "user" &&
    message.questionAnswer === undefined &&
    !message.id.startsWith("async-answer:") &&
    resolveUserMessagePresentation(message).attribution !== "agent"
  );
}

function summarizeFeed(feed: ReadonlyArray<ThreadFeedEntry>) {
  // A reply ends with its run, or where a message reaches an agent that only
  // waits on background work (`agentWasWaiting`): that message starts a new reply.
  const replyCountByRun = new Map<string, number>();
  const terminalIdsByReply = new Map<string, string>();
  const openReplyIdByRun = new Map<string, string>();
  // Replies that came with a moved chat have no run here: the next user message or wake ends them.
  let runlessReplyCount = 0;
  let openRunlessReplyId: string | undefined;
  const assistantIdsBeforeUserBubble = new Set<string>();
  const messageIds = new Set<string>();
  let firstUserIndex = -1;
  let hasContent = false;
  let hasHtmlRenders = false;
  for (const [index, entry] of feed.entries()) {
    hasContent ||= entry.type !== "thinking";
    hasHtmlRenders ||= entry.type === "html-render";
    if (hasMovedWake(entry)) {
      runlessReplyCount += 1;
      openRunlessReplyId = undefined;
    }
    if (entry.type !== "message") continue;
    const { message } = entry;
    messageIds.add(message.id);
    if (message.role === "user") {
      if (firstUserIndex < 0) firstUserIndex = index;
      runlessReplyCount += 1;
      openRunlessReplyId = undefined;
      if (message.agentWasWaiting === true && message.runId) {
        replyCountByRun.set(message.runId, (replyCountByRun.get(message.runId) ?? 0) + 1);
        openReplyIdByRun.delete(message.runId);
      }
      const previous = feed[index - 1];
      if (
        previous?.type === "message" &&
        previous.message.role === "assistant" &&
        messageIsUserBubble(entry)
      ) {
        assistantIdsBeforeUserBubble.add(previous.id);
      }
      continue;
    }
    if (!message.runId) {
      terminalIdsByReply.set(`:${runlessReplyCount}`, entry.id);
      openRunlessReplyId = entry.id;
      continue;
    }
    terminalIdsByReply.set(`${message.runId}:${replyCountByRun.get(message.runId) ?? 0}`, entry.id);
    openReplyIdByRun.set(message.runId, entry.id);
  }
  return {
    firstUserIndex,
    messageIds,
    hasContent,
    hasHtmlRenders,
    /** The last agent message of each reply. */
    terminalAssistantMessageIds: new Set(terminalIdsByReply.values()),
    /** Per run, the last agent message of its latest reply. */
    openReplyIdByRun,
    /** The latest reply, when it belongs to no run. */
    openRunlessReplyId,
    /** Agent messages directly above a user bubble, which spaces itself off them. */
    assistantIdsBeforeUserBubble,
    failedRunIds: failedFeedRunIds(feed, null),
  };
}

const feedSummaries = new WeakMap<object, ReturnType<typeof summarizeFeed>>();

export function threadFeedSummary(feed: ReadonlyArray<ThreadFeedEntry>) {
  const update = threadFeedRevision(feed);
  let summary = feedSummaries.get(update.revision);
  if (!summary) {
    summary =
      ((update.index !== null || update.sameSummary) &&
        update.previousRevision &&
        feedSummaries.get(update.previousRevision)) ||
      feedSummaries.get(update.originRevision) ||
      summarizeFeed(feed);
    feedSummaries.set(update.revision, summary);
  }
  return summary;
}

export function threadFeedFailedRunIds(
  summary: ReturnType<typeof threadFeedSummary>,
  latestRun: ThreadFeedLatestRun | null,
  runs?: ReadonlyArray<Pick<ThreadFeedRunTiming, "id" | "status">>,
) {
  let failed: Set<RunId> | null = null;
  if (latestRun?.status === "failed" && !summary.failedRunIds.has(latestRun.runId)) {
    failed = new Set(summary.failedRunIds);
    failed.add(latestRun.runId);
  }
  for (const run of runs ?? []) {
    if (run.status === "failed" && !summary.failedRunIds.has(run.id)) {
      failed ??= new Set(summary.failedRunIds);
      failed.add(run.id);
    }
    if (run.status === "completed" && summary.failedRunIds.has(run.id)) {
      failed ??= new Set(summary.failedRunIds);
      failed.delete(run.id);
    }
  }
  if (latestRun?.status === "completed" && summary.failedRunIds.has(latestRun.runId)) {
    failed ??= new Set(summary.failedRunIds);
    failed.delete(latestRun.runId);
  }
  return failed ?? summary.failedRunIds;
}

/**
 * Agent messages that end a finished reply, which show copy, fork and pin. Only
 * the reply the agent is still working on waits; a run held open by background
 * work alone (a timer, a monitor) has finished its reply. `runlessWork` says the
 * agent works without a run of this app, as a provider's own subagent does.
 */
export function threadFeedFinalAssistantMessageIds(
  summary: ReturnType<typeof threadFeedSummary>,
  workingRunId: string | null,
  runlessWork = false,
): ReadonlySet<string> {
  const openReplyId =
    workingRunId !== null
      ? summary.openReplyIdByRun.get(workingRunId)
      : runlessWork
        ? summary.openRunlessReplyId
        : undefined;
  if (openReplyId === undefined) return summary.terminalAssistantMessageIds;
  const ids = new Set(summary.terminalAssistantMessageIds);
  ids.delete(openReplyId);
  return ids;
}

/** Filters and tail appends leave existing messages intact, so a chunk keeps its revision. */
export function createMessagePreservingFeedProjector<
  T extends ThreadFeedEntry,
  Args extends readonly unknown[],
>(transform: (feed: ReadonlyArray<T>, ...args: Args) => ReadonlyArray<T>) {
  let previous:
    | {
        revision: FeedRevision;
        args: Args;
        rows: ReadonlyArray<T>;
        messageIndices: ReadonlyMap<string, number>;
      }
    | undefined;
  return (feed: ReadonlyArray<T>, ...args: Args): ReadonlyArray<T> => {
    const revision = threadFeedRevision(feed);
    const previousArgs = previous?.args;
    const sameArgs =
      previousArgs &&
      args.length === previousArgs.length &&
      args.every((arg, index) => arg === previousArgs[index]);
    if (previous && sameArgs && revision.revision === previous.revision.revision)
      return previous.rows;
    if (
      previous &&
      sameArgs &&
      isSingleRowReplacement(previous.revision, revision) &&
      revision.index !== null
    ) {
      const entry = feed[revision.index];
      const index = entry?.type === "message" ? previous.messageIndices.get(entry.id) : undefined;
      if (entry?.type === "message" && index !== undefined) {
        const rows = replaceStreamingMessage(previous.rows, index, entry);
        previous = { ...previous, revision, rows };
        return rows;
      }
    }
    const rows = transform(feed, ...args);
    previous = {
      revision,
      args,
      rows,
      messageIndices: new Map(
        rows.flatMap((entry, index) =>
          entry.type === "message" ? [[entry.id, index] as const] : [],
        ),
      ),
    };
    return rows;
  };
}

export function createDiscordThreadFeedProjector<T extends ThreadFeedEntry>() {
  return createMessagePreservingFeedProjector<T, []>(filterDiscordThreadFeed);
}

type StabilizableThreadFeedEntry = ThreadFeedEntry & {
  readonly pendingMessage?: unknown;
  readonly acknowledged?: boolean;
  readonly serverQueued?: boolean;
};

function sameFeedActivities(
  a: ReadonlyArray<ThreadFeedActivity>,
  b: ReadonlyArray<ThreadFeedActivity>,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.projectedItem !== right.projectedItem ||
      left.summary !== right.summary ||
      left.prominent !== right.prominent ||
      left.live !== right.live ||
      left.groupedToolDetail !== right.groupedToolDetail ||
      left.status !== right.status ||
      left.lifecycleStatus !== right.lifecycleStatus
    ) {
      return false;
    }
  }
  return true;
}

function sameFeedEntry(a: StabilizableThreadFeedEntry, b: StabilizableThreadFeedEntry): boolean {
  if (a === b) return true;
  if (
    a.type !== b.type ||
    a.id !== b.id ||
    a.createdAt !== b.createdAt ||
    a.continuesWorkLog !== b.continuesWorkLog ||
    a.pendingMessage !== b.pendingMessage ||
    a.acknowledged !== b.acknowledged ||
    a.serverQueued !== b.serverQueued
  ) {
    return false;
  }
  switch (a.type) {
    case "message": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "message" }>;
      return (
        a.message.projectedItem === right.message.projectedItem &&
        a.message.text === right.message.text &&
        a.message.updatedAt === right.message.updatedAt &&
        a.message.streaming === right.message.streaming &&
        a.message.role === right.message.role &&
        a.message.runId === right.message.runId &&
        a.message.attachments === right.message.attachments &&
        a.message.context === right.message.context &&
        a.message.questionAnswer === right.message.questionAnswer &&
        a.message.inputIntent === right.message.inputIntent &&
        a.message.agentWasWaiting === right.message.agentWasWaiting
      );
    }
    case "activity-group": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "activity-group" }>;
      return a.runId === right.runId && sameFeedActivities(a.activities, right.activities);
    }
    case "work-toggle": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "work-toggle" }>;
      return (
        a.runId === right.runId &&
        a.groupId === right.groupId &&
        a.hiddenCount === right.hiddenCount &&
        a.expanded === right.expanded &&
        a.summary === right.summary &&
        a.summaryKind === right.summaryKind &&
        a.toolSurface === right.toolSurface &&
        a.toolIcon === right.toolIcon &&
        a.summaryToolIcon === right.summaryToolIcon &&
        a.hasFailure === right.hasFailure &&
        a.live === right.live &&
        a.shimmer === right.shimmer &&
        a.toolStartedAt === right.toolStartedAt &&
        sameFeedActivities(a.activities, right.activities)
      );
    }
    case "viewed-images": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "viewed-images" }>;
      return a.runId === right.runId && sameFeedActivities(a.activities, right.activities);
    }
    case "run-fold": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "run-fold" }>;
      return (
        a.runId === right.runId &&
        a.label === right.label &&
        a.expanded === right.expanded &&
        a.subagentItemIds === right.subagentItemIds
      );
    }
    case "thinking": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "thinking" }>;
      return (
        a.runId === right.runId &&
        a.label === right.label &&
        a.shimmer === right.shimmer &&
        a.toolStartedAt === right.toolStartedAt
      );
    }
    case "agent-card": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "agent-card" }>;
      return (
        a.runId === right.runId &&
        a.sourceThreadId === right.sourceThreadId &&
        a.itemId === right.itemId &&
        cardPresentationsEqual(a.card, right.card) &&
        JSON.stringify(a.lockedState) === JSON.stringify(right.lockedState)
      );
    }
    case "html-render": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "html-render" }>;
      return a.runId === right.runId && a.render === right.render;
    }
    case "mcp-app": {
      const right = b as Extract<ThreadFeedEntry, { readonly type: "mcp-app" }>;
      return (
        a.runId === right.runId &&
        a.sourceThreadId === right.sourceThreadId &&
        a.itemId === right.itemId &&
        a.revision === right.revision &&
        a.app === right.app
      );
    }
  }
}

/**
 * Preserve unchanged row object references across full feed rebuilds (tool
 * updates, work-group toggles, new items) so memoized list rows bail out when
 * only another row changed.
 */
export function createStableThreadFeedProjector<T extends StabilizableThreadFeedEntry>() {
  let previous:
    | {
        input: ReadonlyArray<T>;
        inputRevision: FeedRevision;
        output: ReadonlyArray<T>;
        byId: Map<string, T>;
      }
    | undefined;

  return (feed: ReadonlyArray<T>): ReadonlyArray<T> => {
    const inputRevision = threadFeedRevision(feed);
    if (
      previous &&
      (previous.input === feed || previous.inputRevision.revision === inputRevision.revision)
    ) {
      return previous.output;
    }
    if (
      previous &&
      isSingleRowReplacement(previous.inputRevision, inputRevision) &&
      inputRevision.index !== null &&
      feed.length === previous.output.length
    ) {
      const replacement = feed[inputRevision.index]!;
      const output =
        previous.output === previous.input
          ? feed
          : replaceStreamingMessage(previous.output, inputRevision.index, replacement);
      previous.byId.set(replacement.id, replacement);
      previous = { input: feed, inputRevision, output, byId: previous.byId };
      return output;
    }

    const byId = new Map<string, T>();
    const prevById = previous?.byId;
    let allSameAsPreviousOutput = previous !== undefined && feed.length === previous.output.length;
    let reusedAny = false;
    const stabilized = new Array<T>(feed.length);

    for (let i = 0; i < feed.length; i++) {
      const next = feed[i]!;
      const prev = prevById?.get(next.id);
      const chosen = prev && sameFeedEntry(prev, next) ? prev : next;
      if (chosen !== next) reusedAny = true;
      if (allSameAsPreviousOutput && chosen !== previous!.output[i]) {
        allSameAsPreviousOutput = false;
      }
      stabilized[i] = chosen;
      byId.set(chosen.id, chosen);
    }

    const output = allSameAsPreviousOutput ? previous!.output : reusedAny ? stabilized : feed;
    previous = { input: feed, inputRevision, output, byId };
    return output;
  };
}
