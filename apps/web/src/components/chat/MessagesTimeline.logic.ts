import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { webSearchPatternHref } from "./externalLinkContextMenu";
import { formatWorkDuration } from "@t3tools/shared/orchestrationTiming";
import { selectSteerReasoningReplies, type SteerReasoningReply } from "@t3tools/shared/casualVoice";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { botActivityLabel, isShowCardTool } from "@t3tools/client-runtime/state/bots";
export { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { isLiveSubagentTurnItem } from "@t3tools/client-runtime/state/subagentRuntime";
import { notificationSubagent } from "@t3tools/client-runtime/state/thread-execution";
import {
  isMovedWake,
  mergeMonitorUpdates,
  privateMonitorSummary,
  privateSubagentSummary,
  monitorUpdateContinues,
} from "@t3tools/client-runtime/work-log/monitor-notification";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import {
  assistantCitationLabel,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { shallow } from "zustand/vanilla/shallow";
import { renderCodexDirectivesForCopy } from "@t3tools/shared/codexMarkdownDirectives";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { secretAnswerNoticeIds } from "@t3tools/client-runtime/secret-request";
import { runStops } from "@t3tools/client-runtime/state/chat-dividers";
import {
  isNewerRunningTool,
  liveActivityToolStatus,
  commandlessCommandLabel,
  liveToolActivityLabel,
  normalizeCompactToolLabel,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  toolGroupAction,
  toolGroupSummaryKind,
  type ToolGroupSummaryKind,
  isChatAttachmentImagePath,
  workEntryViewedImagePath,
} from "@t3tools/client-runtime/work-log/presentation";
export {
  normalizeCompactToolLabel,
  toolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import {
  deriveRevertTurnCountByUserMessageId,
  formatDuration,
  isStreamingMessageTextUpdate,
  isStreamingTurnItemTextUpdate,
  timelineEntryIsPersistentResourceCard,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workLogEntryIsToolLike,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import {
  type ChatMessage,
  type ProposedPlan,
  type ThreadShell,
  type TurnDiffSummary,
} from "../../types";
import {
  type MessageId,
  type WorktreeSetupSnapshot,
  type OrchestrationV2ProjectedTurnItem,
  type AssetResource,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItemStatus,
  type RunAttemptId,
  RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/shell";
import {
  matchesTimelineJump,
  type TimelineJumpTarget,
} from "@t3tools/client-runtime/state/thread-search";
import {
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
  type T3McpToolPresentation,
} from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, toolOutputImages } from "@t3tools/shared/toolOutput";
import {
  cardPresentationsEqual,
  resolveCardLockedState,
  type TimelineCardScanMessage,
  type AgentCardToolPresentation,
  type CardLockedState,
} from "@t3tools/shared/cards";
import { htmlRenderReferencesEqual, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { mcpAppReferencesEqual, type McpAppReference } from "@t3tools/shared/mcpApp";
import { dynamicToolTitle } from "@t3tools/shared/toolActivity";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import {
  collectToolFilePaths,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import {
  delegationCallsShownAsCards,
  type DelegationTimelineItem,
} from "@t3tools/client-runtime/t3ToolSummary";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import type { HandoffTimelineRun } from "@t3tools/client-runtime/handoff";
import {
  compareHistoryItems,
  type ThreadHistoryWindow,
} from "@t3tools/client-runtime/state/threads";
import {
  indexTimelineRuns,
  isRestartNoticeItem,
} from "@t3tools/client-runtime/work-log/restart-notice";

export type TimelineMessageRun = HandoffTimelineRun &
  Partial<
    Pick<
      OrchestrationV2Run,
      | "userMessageId"
      | "status"
      | "startedAt"
      | "workStartedAt"
      | "completedAt"
      | "restartContinuationOfRunId"
    >
  >;

/** Streaming runs contain much more than the timeline reads. Compare just
 * these fields without allocating a signature for every historical turn. */
export function stableTimelineRuns(
  previous: readonly TimelineMessageRun[],
  runs: readonly TimelineMessageRun[],
): readonly TimelineMessageRun[] {
  if (
    previous.length === runs.length &&
    runs.every((run, index) => {
      const old = previous[index]!;
      return (
        old.id === run.id &&
        old.userMessageId === run.userMessageId &&
        old.status === run.status &&
        old.restartContinuationOfRunId === run.restartContinuationOfRunId &&
        old.ordinal === run.ordinal &&
        old.providerInstanceId === run.providerInstanceId &&
        old.modelSelection.instanceId === run.modelSelection.instanceId &&
        old.modelSelection.model === run.modelSelection.model &&
        Equal.equals(old.startedAt, run.startedAt) &&
        Equal.equals(old.workStartedAt, run.workStartedAt) &&
        Equal.equals(old.completedAt, run.completedAt)
      );
    })
  )
    return previous;
  return runs.map((run) => ({
    id: run.id,
    ...(run.userMessageId === undefined ? {} : { userMessageId: run.userMessageId }),
    ...(run.status === undefined ? {} : { status: run.status }),
    ...(run.restartContinuationOfRunId === undefined
      ? {}
      : { restartContinuationOfRunId: run.restartContinuationOfRunId }),
    ordinal: run.ordinal,
    providerInstanceId: run.providerInstanceId,
    modelSelection: run.modelSelection,
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    ...(run.workStartedAt === undefined ? {} : { workStartedAt: run.workStartedAt }),
    ...(run.completedAt === undefined ? {} : { completedAt: run.completedAt }),
  }));
}

type TimelineRunTiming = Pick<
  TimelineMessageRun,
  "id" | "status" | "startedAt" | "workStartedAt" | "completedAt" | "restartContinuationOfRunId"
>;

/** Keep the live work clock across a restart. A queued run never started work. */
export function completedTimelineRunDuration(
  run: Pick<TimelineMessageRun, "startedAt" | "workStartedAt" | "completedAt"> | undefined,
): number | null {
  if (run?.startedAt == null || run.completedAt == null) return null;
  const duration =
    DateTime.toEpochMillis(run.completedAt) -
    DateTime.toEpochMillis(run.workStartedAt ?? run.startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

/** Bound previews by lines and characters without splitting a surrogate pair. */
export function toolOutputPreview(text: string): string {
  const maxLength = 2_400;
  const maxLines = 12;
  let end = Math.min(text.length, maxLength);
  const head = text.slice(0, end);
  let cursor = 0;
  for (let line = 0; line < maxLines; line += 1) {
    const newline = head.indexOf("\n", cursor);
    if (newline < 0 || newline >= end) break;
    if (line === maxLines - 1) end = newline;
    cursor = newline + 1;
  }
  if (end === text.length || text.slice(end).trim().length === 0) return text;
  if (text[end - 1] === "\r" && text[end] === "\n") end -= 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function timelineEntryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") {
    return entry.message.role === "assistant" ? (entry.message.runId ?? null) : null;
  }
  if (entry.kind === "proposed-plan") {
    return entry.proposedPlan.runId;
  }
  if (entry.kind === "html-render" || entry.kind === "mcp-app") return entry.runId;
  return entry.kind === "work" ? (entry.entry.runId ?? null) : null;
}

/** Whether the entry still represents live activity, not a settled result. */
function workEntryIsActiveTurnActivity(entry: WorkLogEntry): boolean {
  return (
    entry.toolLifecycleStatus === "inProgress" ||
    (entry.toolLifecycleStatus === undefined &&
      (entry.sourceActivityKind === "task.progress" || workLogEntryIsToolLike(entry)))
  );
}

type MonitorUpdateItem = Extract<
  NonNullable<WorkLogEntry["structuredPayload"]>,
  { type: "notification" }
>;

function monitorUpdateItem(entry: WorkLogEntry): MonitorUpdateItem | null {
  const item = entry.structuredPayload;
  return item?.type === "notification" &&
    item.source.kind === "monitor" &&
    item.outcome === "updated"
    ? item
    : null;
}

// The merged entry keeps its identity while its run of updates is unchanged, so the
// row is not drawn again on every projection update.
const mergedMonitorUpdateEntries = new WeakMap<
  WorkLogEntry,
  { readonly last: WorkLogEntry; readonly count: number; readonly entry: WorkLogEntry }
>();

function mergedMonitorUpdateEntry(updates: ReadonlyArray<WorkLogEntry>): WorkLogEntry {
  const first = updates[0]!;
  const last = updates[updates.length - 1]!;
  const cached = mergedMonitorUpdateEntries.get(first);
  if (cached?.last === last && cached.count === updates.length) return cached.entry;
  const item = mergeMonitorUpdates(
    updates.flatMap((update) => {
      const updateItem = monitorUpdateItem(update);
      return updateItem === null ? [] : [updateItem];
    }),
  );
  const entry: WorkLogEntry = {
    ...first,
    label: item.summary,
    structuredPayload: item,
    ...(first.projectedItem ? { projectedItem: { ...first.projectedItem, item } } : {}),
  };
  mergedMonitorUpdateEntries.set(first, { last, count: updates.length, entry });
  return entry;
}

export function singleToolCallLabel(entry: WorkLogEntry, workspaceRoot?: string): string {
  if (entry.itemType === "reasoning") return entry.detail?.trim().replace(/\s+/g, " ") || "Thought";
  const toolPresentation = resolveWorkEntryToolPresentation(entry, "completed");
  if (toolPresentation) return toolPresentation.displayName;
  const item = entry.structuredPayload;
  const title =
    item?.type === "dynamic_tool" ? dynamicToolTitle(item.toolName, item.input, item.title) : null;
  if (title) return title;
  // A lone web search keeps its heading; the query stays in its detail.
  if (entry.itemType === "web_search") return entry.toolTitle ?? "Web search";
  return workEntryDisplayLabel(entry, workspaceRoot);
}

function workEntryToolDataRecord(entry: WorkLogEntry): Record<string, unknown> | undefined {
  return entry.toolData !== null &&
    typeof entry.toolData === "object" &&
    !Array.isArray(entry.toolData)
    ? (entry.toolData as Record<string, unknown>)
    : undefined;
}

function workEntryReadRawPaths(entry: WorkLogEntry): readonly string[] {
  const fromChanged = entry.changedFiles ?? [];
  if (fromChanged.length > 0) return fromChanged;
  const structured = entry.structuredPayload;
  if (structured?.type === "dynamic_tool") {
    const structuredPaths = collectToolFilePaths({ input: structured.input });
    if (structuredPaths.length > 0) return structuredPaths;
  }
  return collectToolFilePaths(workEntryToolDataRecord(entry));
}

function workEntryReadPaths(entry: WorkLogEntry, workspaceRoot: string | undefined): string[] {
  return workEntryReadRawPaths(entry).map((filePath) =>
    formatWorkspaceRelativePath(filePath, workspaceRoot),
  );
}

/** Mask the target of an activity, keeping its verb and count. */
export function privateWorkFileLabel(
  hidden: boolean,
  entry: WorkLogEntry,
  label: string,
  workspaceRoot: string | undefined,
) {
  if (!hidden || entry.questionAnswer || entry.command) return label;
  const item = entry.projectedItem?.item ?? entry.structuredPayload;
  if (
    item?.type === "dynamic_tool" &&
    resolveT3McpToolDefinition(item.toolName)?.summaryAction === "x-post-read"
  ) {
    const { input } = item;
    const url = input !== null && typeof input === "object" && "url" in input ? input.url : null;
    if (typeof url === "string" && url) {
      return label.replace(url, privacyLabel(true, "Site", url, url));
    }
  }
  if (item?.type === "web_search" && item.patterns) {
    // A page can be both the target of a search and part of its live heading.
    const pages = item.patterns.filter(webSearchPatternHref).sort((a, b) => b.length - a.length);
    for (const page of pages)
      label = label.replaceAll(page, privacyLabel(true, "Site", page, page));
    return label;
  }
  if (item?.type === "notification")
    return item.source.kind === "monitor"
      ? privateMonitorSummary(item)
      : (privateSubagentSummary(item) ?? label);
  const read = label.startsWith("Read ");
  const paths = read ? workEntryReadRawPaths(entry) : entry.changedFiles;
  const path = paths?.[0];
  if (!path) return label;
  const prefix = read ? "Read " : "";
  const suffix = paths.length > 1 ? ` +${paths.length - 1} more` : "";
  const shown = formatWorkspaceRelativePath(path, workspaceRoot);
  if (label !== prefix + shown + suffix && label !== prefix + path + suffix) return label;
  return prefix + privacyLabel(true, "File", path, path) + suffix;
}

/** Only rearrange a known path. A tool title, command or diagnostic can also contain slashes. */
export function workEntryFileLabel(
  entry: WorkLogEntry,
  label: string,
  workspaceRoot: string | undefined,
) {
  if (!label.includes("/") || entry.command || entry.questionAnswer) return null;
  const read = label.startsWith("Read ");
  const paths = read ? workEntryReadRawPaths(entry) : entry.changedFiles;
  if (!paths?.[0]) return null;
  const prefix = read ? "Read " : "";
  const suffix = paths.length > 1 ? ` +${paths.length - 1} more` : "";
  const path = formatWorkspaceRelativePath(paths[0], workspaceRoot);
  if (label !== prefix + path + suffix) return null;
  const start = path.lastIndexOf("/") + 1;
  if (!start || start === path.length) return null;
  let folder = path.slice(0, start);
  // The folder stands apart from the name, so beside "+2 more" it must hold all of the files.
  for (const other of paths.slice(1)) {
    const otherPath = formatWorkspaceRelativePath(other, workspaceRoot);
    while (folder && !otherPath.startsWith(folder)) {
      folder = folder.slice(0, folder.slice(0, -1).lastIndexOf("/") + 1);
    }
  }
  if (!folder) return null;
  return { prefix, folder, name: path.slice(start), suffix };
}

export function workEntryDisplayLabel(entry: WorkLogEntry, workspaceRoot: string | undefined) {
  if (entry.itemType === "system_notice") return entry.label;
  if (entry.itemType === "reasoning" || entry.tone === "thinking") {
    const thought = entry.detail?.trim().replace(/\s+/g, " ");
    return thought || entry.label;
  }
  const toolPresentation = resolveWorkEntryToolPresentation(entry);
  if (toolPresentation) return toolPresentation.displayName;
  if (entry.command?.trim()) {
    const command = commandDisplayText(entry.command);
    if (entry.toolLifecycleStatus === "declined") return `Declined ${command}`;
    if (entry.toolLifecycleStatus === "stopped") return `Stopped ${command}`;
    return command;
  }
  const commandless = commandlessCommandLabel(entry);
  if (commandless !== null) return commandless;
  const action = toolGroupAction(entry);
  if (action === "code-search" || action === "search") {
    // Adapters title file searches with their target; the item keeps only the pattern.
    const searchLabel =
      entry.itemType === "file_search"
        ? entry.label
        : formatSearchToolLabel(workEntryToolDataRecord(entry));
    if (searchLabel) return searchLabel;
  }
  const readPaths = action === "read" ? workEntryReadPaths(entry, workspaceRoot) : [];
  if (action === "read" && readPaths[0]) {
    return formatReadToolLabel(readPaths[0], readPaths.length - 1);
  }
  // Retrying providers keep their progress label; other diagnostics expose
  // the retained message instead of a generic error heading. File bodies
  // are never a compact read label.
  const providerRetry =
    entry.projectedItem?.item.type === "error" && entry.projectedItem.item.retry !== undefined;
  const item = entry.structuredPayload;
  const title =
    item?.type === "dynamic_tool" ? dynamicToolTitle(item.toolName, item.input, item.title) : null;
  if (title) return title;
  const compactDetail = entry.detail?.trim();
  const detailIsSearchOutput =
    (action === "code-search" || action === "search") && /[\r\n]/.test(compactDetail ?? "");
  if (compactDetail && !providerRetry && action !== "read" && !detailIsSearchOutput) {
    return compactDetail;
  }
  const [firstPath] = entry.changedFiles ?? [];
  if (firstPath) {
    const path = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    return entry.changedFiles!.length === 1
      ? path
      : `${path} +${entry.changedFiles!.length - 1} more`;
  }
  if (action === "read" && !entry.viewedImagePath) {
    return "Read file";
  }
  const heading = normalizeCompactToolLabel(entry.toolTitle || entry.label);
  return `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`;
}

/** The trimmed thread id a `t3_thread_read` call targets, or null for any other entry. */
export function threadReadTargetId(entry: Pick<WorkLogEntry, "structuredPayload">) {
  const item = entry.structuredPayload;
  if (item?.type !== "dynamic_tool") return null;
  if (resolveT3McpToolDefinition(item.toolName)?.summaryAction !== "thread-read") return null;
  const input = item.input;
  const threadId =
    input !== null && typeof input === "object" && "threadId" in input ? input.threadId : null;
  return typeof threadId === "string" && threadId.trim().length > 0 ? threadId.trim() : null;
}

const THREAD_READ_OBJECT = " a chat";

export function threadReadTargetTitle(
  shell: Pick<ThreadShell, "title" | "archivedAt" | "deletedAt"> | null,
) {
  if (!shell || shell.archivedAt !== null || shell.deletedAt !== null) return null;
  return shell.title.trim() || null;
}

/**
 * Names the read thread in place of the generic object ("Read a chat" becomes
 * `Read chat “Title”`), keeping the label's tense. Null keeps the generic label.
 */
export function threadReadLabelPrefix(label: string) {
  return label.endsWith(THREAD_READ_OBJECT)
    ? `${label.slice(0, -THREAD_READ_OBJECT.length)} chat`
    : null;
}

/** Keep paths in the expanded row when they add information beyond the heading. */
export function workEntryReadOutput(
  entry: Pick<
    WorkLogEntry,
    "changedFiles" | "detail" | "viewedImagePath" | "structuredPayload" | "toolData"
  >,
  workspaceRoot: string | undefined,
  hidden = false,
): string | null {
  const paths = [
    ...new Set(
      workEntryReadRawPaths(entry as WorkLogEntry)
        .map((path) => {
          const trimmed = path.trim().replaceAll("\\", "/");
          if (!workspaceRoot || trimmed.startsWith("/") || isWindowsAbsolutePath(trimmed)) {
            return trimmed;
          }
          const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
          const relative = trimmed.replace(/^\.\//, "").replace(/^\/+/, "");
          return `${root}/${relative}`;
        })
        .filter((path) => path.length > 0),
    ),
  ];
  if (
    paths.length === 1 &&
    entry.structuredPayload?.type === "dynamic_tool" &&
    entry.structuredPayload.outputOmitted === true
  ) {
    return null;
  }
  if (paths.length > 0) {
    return (hidden ? paths.map((path) => privacyLabel(true, "File", path, path)) : paths).join(
      "\n",
    );
  }
  return null;
}

/** Says that an answer ends in the middle. Why it did stands in the row below it. */
export function unfinishedAnswerLabel(status: OrchestrationV2TurnItemStatus): string | null {
  switch (status) {
    case "cancelled":
    case "interrupted":
      return "Cut off";
    case "failed":
      return "Failed";
    default:
      return null;
  }
}

export function liveWorkEntryLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  active: boolean,
) {
  if (entry.itemType === "reasoning") {
    const status = liveActivityToolStatus(entry.toolLifecycleStatus, active);
    return (
      entry.detail?.trim().replace(/\s+/g, " ") ||
      (status === "inProgress" ? "Thinking" : "Thought")
    );
  }
  const live = liveToolActivityLabel(entry, active);
  // A provider may supply the absolute path while running. Keep custom tool
  // titles and commands, but format a file label as it will appear when done.
  if (
    live &&
    workspaceRoot &&
    (live.startsWith("Read ") || entry.itemType === "file_change") &&
    live === workEntryDisplayLabel(entry, undefined)
  ) {
    return workEntryDisplayLabel(entry, workspaceRoot);
  }
  return live ?? workEntryDisplayLabel(entry, workspaceRoot);
}

export function workEntryIsVisibleInGroup(
  entry: WorkLogEntry,
  expandedToolGroupEntry = false,
): boolean {
  if (entry.itemType === "reasoning") return Boolean(entry.detail?.trim());
  return (
    (expandedToolGroupEntry &&
      (entry.toolLifecycleStatus === "inProgress" ||
        entry.sourceActivityKind === "task.progress")) ||
    // A stopped call is an outcome ("Stopped sleep"), not an empty row.
    entry.toolLifecycleStatus === "stopped" ||
    !workEntryIndicatesToolNeutralStatus(entry)
  );
}
const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 3;
const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = "calc(100vh - 18rem)";
const TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48;

export interface WorkGroupScrollAnchor {
  readonly entryId: string;
  readonly offset: number;
}

/** Restore a visible tool, including a position partway through its expanded output. */
export function resolveWorkGroupScrollIndex(
  entries: ReadonlyArray<{ readonly id: string }>,
  anchor: WorkGroupScrollAnchor | undefined,
): { index: number; viewOffset: number } | undefined {
  if (!anchor) return undefined;
  const index = entries.findIndex((entry) => entry.id === anchor.entryId);
  return index < 0 ? undefined : { index, viewOffset: -anchor.offset };
}

/** Only newly appended calls may follow the end, never status or output updates. */
export function shouldFollowWorkGroupAppend(
  previous: ReadonlyArray<{ readonly id: string }>,
  entries: ReadonlyArray<{ readonly id: string }>,
  distanceFromEnd: number,
): boolean {
  return (
    previous.length > 0 &&
    entries.length > previous.length &&
    distanceFromEnd <= 1 &&
    previous.every((entry, index) => entry.id === entries[index]?.id)
  );
}

export interface TimelineEndState {
  readonly isAtEnd?: boolean;
  readonly isNearEnd?: boolean;
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
}

/**
 * The follow re-arm band (#5566): strict isAtEnd flickers false for a frame
 * while streaming content grows under the viewport, so follow re-arms within
 * this distance of the real content bottom instead.
 */
const TIMELINE_FOLLOW_REARM_THRESHOLD_PX = 40;

export function resolveTimelineIsAtEnd(state: TimelineEndState | undefined): boolean | undefined {
  if (!state) {
    return undefined;
  }
  const { contentLength, scroll, scrollLength } = state;
  if (contentLength === undefined || scroll === undefined || scrollLength === undefined) {
    return state.isAtEnd;
  }
  // contentLength includes the composer inset spacer, but the composer hides
  // the same amount of viewport, so the inset cancels: plain
  // contentLength - scroll - scrollLength is the gap between the last real row
  // and the visible edge above the composer. LegendList's own isAtEnd subtracts
  // the inset and is true anywhere in the bottom composer-height band, so it is
  // only a fallback here, never a short-circuit.
  return contentLength - scroll - scrollLength <= TIMELINE_FOLLOW_REARM_THRESHOLD_PX;
}

export function resolveTimelineMinimapHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(
    TIMELINE_MINIMAP_ITEM_SPACING,
    (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING,
  );
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
}

/** Show the turn rail once there are several prompts, or when a 1-2 turn chat spans multiple screens. */
export function shouldShowTimelineMinimap(input: {
  readonly itemCount: number;
  readonly hitStripWidth: number;
  readonly spansScreens: boolean;
}): boolean {
  if (input.itemCount <= 0 || input.hitStripWidth <= 0) {
    return false;
  }
  return input.itemCount >= TIMELINE_MINIMAP_MIN_ITEMS || input.spansScreens;
}

/** Only the first prompt can leave Previous with nowhere to go. */
export function timelineMinimapHasPrevious(
  currentIndex: number | null,
  pastFirstPrompt: () => boolean,
): boolean {
  return currentIndex !== null && (currentIndex > 0 || (currentIndex === 0 && pastFirstPrompt()));
}

/**
 * Target for the minimap's "Previous turn" button: when scrolled down inside a
 * long answer, jump back up to this turn's prompt first; once aligned at the
 * prompt, step to the preceding turn.
 */
export function resolveTimelineMinimapPreviousIndex(input: {
  readonly currentIndex: number | null;
  readonly scrolledPastCurrentPrompt: boolean;
}): number | null {
  if (input.currentIndex === null || input.currentIndex < 0) {
    return null;
  }
  if (input.scrolledPastCurrentPrompt) {
    return input.currentIndex;
  }
  return input.currentIndex > 0 ? input.currentIndex - 1 : null;
}

export function resolveTimelineMinimapTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) {
    return 0;
  }
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

export function resolveTimelineMinimapCurrentIndex(input: {
  readonly scrollTop: number;
  readonly scrollBottom: number;
  readonly itemCount: number;
  readonly topAt: (index: number) => number | null;
  readonly heightAt: (index: number) => number | null;
}): number | null {
  // Prompt rows are disjoint and in timeline order. Only the last prompt
  // starting above the viewport and the one after it can be first in view.
  // Probe the list lazily — long chats can have thousands of prompts.
  let low = 0;
  let high = input.itemCount;
  let preceding: number | null = null;
  let precedingTop = 0;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const top = input.topAt(middle);
    // During a relayout some positions may be unknown. Search just the
    // rest of this range in order, skipping gaps.
    if (top === null) break;
    if (top <= input.scrollTop) {
      preceding = middle;
      precedingTop = top;
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  if (
    preceding !== null &&
    precedingTop + Math.max(1, input.heightAt(preceding) ?? 1) > input.scrollTop
  ) {
    return preceding;
  }
  for (let i = low; i <= high && i < input.itemCount; i++) {
    const top = input.topAt(i);
    if (top === null) continue;
    if (top >= input.scrollBottom) break;
    if (top > input.scrollTop || top + Math.max(1, input.heightAt(i) ?? 1) > input.scrollTop)
      return i;
    preceding = i;
  }
  return preceding;
}

/**
 * Side gutter between the viewport edge and the centered content column.
 * `contentWidth` is the rendered column width, which follows the Chat width
 * setting, so callers measure it rather than assume a fixed maximum.
 */
function resolveTimelineSideGutter(viewportWidth: number, contentWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || !Number.isFinite(contentWidth)) {
    return 0;
  }
  return Math.max(0, (viewportWidth - Math.min(viewportWidth, contentWidth)) / 2);
}

export function resolveTimelineMinimapHasPersistentGutter(
  viewportWidth: number,
  contentWidth: number,
): boolean {
  return (
    resolveTimelineSideGutter(viewportWidth, contentWidth) >= TIMELINE_MINIMAP_PERSISTENT_GUTTER
  );
}

const TIMELINE_MINIMAP_HIT_STRIP_LEFT = 12;
const TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH = 40;
const TIMELINE_MINIMAP_EXPANDED_HIT_STRIP_WIDTH = "22rem";

/**
 * The minimap overlays the viewport's left edge while the content column is
 * centered, so the side gutter between them shrinks under browser zoom, a
 * narrow pane, or a wider Chat width setting. A fixed-width hover strip would then sit on top of the message
 * text and swallow its pointer events. Cap the strip's width so it never
 * extends past the gutter into the content column; 0 disables the strip.
 */
export function resolveTimelineMinimapHitStripWidth(
  viewportWidth: number,
  contentWidth: number,
): number {
  const sideGutter = resolveTimelineSideGutter(viewportWidth, contentWidth);
  return Math.max(
    0,
    Math.min(
      TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH,
      Math.floor(sideGutter) - TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    ),
  );
}

// The prev/next buttons are centered 4px into the strip and 20px wide, so
// their hitbox reaches 14px past the strip's left edge.
const TIMELINE_MINIMAP_NAVIGATION_REACH = 14;

/**
 * The prev/next buttons hang outside the strip's height, so the strip's own
 * width cap does not cover them. Keep them inert to the pointer unless the
 * gutter can hold them; keyboard focus still reaches them.
 */
export function resolveTimelineMinimapNavigationInteractive(collapsedWidth: number): boolean {
  return collapsedWidth >= TIMELINE_MINIMAP_NAVIGATION_REACH;
}

/**
 * Once the preview is open, keep the full preview and the space leading to it
 * interactive. The collapsed strip remains gutter-capped so it cannot block
 * selecting message text.
 */
export function resolveTimelineMinimapInteractiveWidth(
  collapsedWidth: number,
  expanded: boolean,
): number | string {
  return expanded ? TIMELINE_MINIMAP_EXPANDED_HIT_STRIP_WIDTH : collapsedWidth;
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null || a === b) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

export interface TimelineDurationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  updatedAt: string;
  streaming: boolean;
}

export type TimelineLatestRun = Pick<
  ThreadRunSummary,
  "runId" | "status" | "startedAt" | "completedAt"
>;

/**
 * Count line breaks near the end so the list doesn't mount several screens of
 * code or tables on its way to the last answer. A single tall answer may be
 * an outlier. Several in a row make the usual 240 px cap far too small.
 * The list measures each row and uses its own averages from there.
 */
export function openingTimelineRowHeight(rows: readonly MessagesTimelineRow[]) {
  const count = Math.min(12, rows.length);
  if (count === 0) return 90;
  let extraLines = 0;
  let tallReplies = 0;
  let extraTallLines = 0;
  for (let i = rows.length - count; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind !== "message" || row.message.role !== "assistant") continue;
    const lines = row.message.text.slice(0, 8_192).split("\n", 97).length - 1;
    extraLines += Math.min(24, lines);
    if (lines > 24) {
      tallReplies++;
      extraTallLines += lines - 24;
    }
  }
  if (tallReplies > 1) extraLines += extraTallLines;
  return Math.min(tallReplies > 1 ? 720 : 240, 90 + Math.round((extraLines * 24) / count));
}

// Keep very long messages from inflating LegendList's estimates for short ones.
export function timelineMessageLengthBucket(text: string): number {
  return Math.max(0, Math.floor(Math.log2(text.length / 1_000)));
}

const LIVE_ACTIVITY_ROW_ID = "live-activity-row";

export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly continuesWorkLog?: boolean;
  readonly dayDivider?: string | undefined;
  readonly unreadDivider?: boolean;
  readonly groupedMessage?: boolean;
  /** Discord mode: agent work that opens the agent's message group shows its header. */
  readonly startsAgentGroup?: boolean;
};

type MessagesTimelineRowContent =
  | {
      kind: "steer-reply";
      id: string;
      createdAt: string;
      reply: SteerReasoningReply;
      live: boolean;
    }
  | {
      kind: "worktree-setup";
      id: string;
      createdAt: string | null;
      snapshot: WorktreeSetupSnapshot;
      embedded: boolean;
      /** The failed turn's own row gives the reason, so the card need not. */
      reasonBelow: boolean;
    }
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
      isExpandedToolGroup: boolean;
      displayLabel?: string;
    }
  | {
      kind: "work-live";
      id: string;
      createdAt: string;
      entry: WorkLogEntry;
      groupedEntries: WorkLogEntry[];
      groupId: string;
      expanded: boolean;
      active: boolean;
      shimmer?: true;
      /** Latest reasoning in the live group, shown above the status line. */
      thought?: WorkLogEntry;
    }
  | {
      kind: "working";
      id: string;
      createdAt: string | null;
      /** The reaction row on its way out: it closes showing this, then is removed. */
      leaving?: "done" | "failed";
    }
  | {
      kind: "thinking";
      id: string;
      createdAt: string | null;
      /** Tool calls this row stands in for after the latest one failed. */
      groupId?: string;
      expanded?: boolean;
      /** The reply is streaming above this row: the agent is writing, not thinking. */
      writing?: true;
      runningTool?: WorkLogEntry;
    }
  | {
      kind: "work-toggle";
      id: string;
      createdAt: string;
      runId?: RunId | null;
      groupId: string;
      hiddenCount: number;
      expanded: boolean;
      summary: string;
      summaryKind: ToolGroupSummaryKind;
      toolSurface?: WorkLogEntry["toolSurface"];
      toolIcon?: WorkLogEntry["toolIcon"];
      summaryToolIcon?: "browser" | "computer" | "device" | "t3-code" | "pull-request" | "x-logo";
      hasFailure: boolean;
      /** Images the group's tools viewed, shown under the header without expanding it. */
      viewedImagePaths?: ReadonlyArray<string>;
      outputImages?: ReadonlyArray<Extract<AssetResource, { readonly _tag: "tool-output-image" }>>;
      imageNotices?: ReadonlyArray<string>;
    }
  | {
      kind: "turn-fold";
      id: string;
      createdAt: string;
      runId: RunId;
      label: string;
      expanded: boolean;
      /** False on a text-only turn: the row only shows how long it took. */
      hidesWork: boolean;
    }
  | {
      kind: "attempt-fold";
      id: string;
      createdAt: string;
      runId: RunId;
      attemptId: RunAttemptId;
      label: string;
      expanded: boolean;
    }
  | {
      kind: "context-compaction";
      id: string;
      createdAt: string;
      label: string;
      summary?: string;
      active: boolean;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      projectedItem?: OrchestrationV2ProjectedTurnItem;
      durationStart: string;
      showAssistantMeta: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      /** An agent message without its meta row, directly above a user bubble. */
      beforeUserBubble?: true;
      assistantTurnDiffSummary?: TurnDiffSummary | undefined;
      revertTurnCount?: number | undefined;
    }
  | {
      kind: "assistant-meta";
      projectedItem?: OrchestrationV2ProjectedTurnItem;
      id: string;
      createdAt: string;
      message: ChatMessage;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
    }
  | {
      kind: "event";
      id: string;
      createdAt: string;
      projectedItem: OrchestrationV2ProjectedTurnItem;
      subagents?: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
      resourceSummary?: boolean;
      /** On an interrupt marker a Stop asked for: that Stop's reason. Absent otherwise. */
      stopReason?: string;
      /** The interrupt only moved the work to another account; the work goes on. */
      stopForAccountMove?: true;
      /** A stopped turn's marker directly above the next user bubble. */
      beforeUserBubble?: true;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      kind: "agent-card";
      id: string;
      createdAt: string;
      sourceThreadId: ThreadId;
      itemId: TurnItemId;
      card: AgentCardToolPresentation;
      lockedState: CardLockedState;
    }
  | {
      kind: "html-render";
      id: string;
      createdAt: string;
      htmlRender: HtmlRenderReference;
    }
  | {
      kind: "mcp-app";
      id: string;
      createdAt: string;
      sourceThreadId: ThreadId;
      itemId: TurnItemId;
      revision: string;
      mcpApp: McpAppReference;
    };

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}

export interface TimelineMessageArrivals {
  readonly threadKey: string;
  readonly latestMessageId: string | null;
  readonly count: number;
}

/** Count appended messages, never stream chunks or pages prepended to history. */
export function observeTimelineMessageArrivals(
  previous: TimelineMessageArrivals | null,
  input: {
    threadKey: string;
    messages: ReadonlyArray<Pick<ChatMessage, "id">>;
    followingEnd: boolean;
  },
): TimelineMessageArrivals {
  const latestMessageId = input.messages.at(-1)?.id ?? null;
  if (
    previous?.threadKey === input.threadKey &&
    previous.latestMessageId === latestMessageId &&
    (!input.followingEnd || previous.count === 0)
  ) {
    return previous;
  }
  const previousIndex =
    !input.followingEnd &&
    previous?.threadKey === input.threadKey &&
    previous.latestMessageId !== null
      ? input.messages.findLastIndex((message) => message.id === previous.latestMessageId)
      : -1;
  return {
    threadKey: input.threadKey,
    latestMessageId,
    count: previousIndex < 0 ? 0 : previous!.count + input.messages.length - previousIndex - 1,
  };
}

function timelineEntryProjectedItem(entry: TimelineEntry) {
  return entry.kind === "message" || entry.kind === "event"
    ? entry.projectedItem
    : entry.kind === "work"
      ? entry.entry.projectedItem
      : undefined;
}

function rowProjectedItem(row: MessagesTimelineRow) {
  return "projectedItem" in row
    ? row.projectedItem
    : row.kind === "work" || row.kind === "work-live"
      ? row.groupedEntries[0]?.projectedItem
      : undefined;
}

/** First item of each loaded window preceded by an unloaded history gap. */
function historyGapStartIds<T>(
  items: ReadonlyArray<T>,
  windows: readonly ThreadHistoryWindow[] | undefined,
  projectedOf: (item: T) => OrchestrationV2ProjectedTurnItem | undefined,
  idOf: (item: T) => string,
): ReadonlySet<string> | undefined {
  if (!windows || windows.length < 2) return undefined;
  const ids = new Set<string>();
  let index = 0;
  for (let i = 1; i < windows.length; i++) {
    const { first, cursor, forkOrder } = windows[i]!;
    if (!cursor || !windows[i - 1]!.next) continue;
    while (index < items.length) {
      const projected = projectedOf(items[index]!);
      if (projected && compareHistoryItems(projected.item, first, forkOrder) >= 0) break;
      index++;
    }
    if (index < items.length) ids.add(idOf(items[index]!));
  }
  return ids.size > 0 ? ids : undefined;
}

export function computeMessageDurationStart(
  messages: ReadonlyArray<TimelineDurationMessage>,
  gapMessageIds?: ReadonlySet<string>,
): Map<string, string> {
  const result = new Map<string, string>();
  let lastBoundary: string | null = null;

  for (const message of messages) {
    if (gapMessageIds?.has(message.id)) {
      lastBoundary = null;
    }
    if (message.role === "user") {
      lastBoundary = message.createdAt;
    }
    result.set(message.id, lastBoundary ?? message.createdAt);
    if (message.role === "assistant" && !message.streaming) {
      lastBoundary = message.updatedAt;
    }
  }

  return result;
}

/**
 * A group is named after its first entry. An open one keeps the name it was opened under, since
 * loading the earlier part of its turn puts more entries in front.
 */
function workGroupId(
  firstEntryId: string,
  entries: ReadonlyArray<{ readonly id: string }>,
  expandedIds: ReadonlySet<string> | undefined,
): string {
  const id = `work-group:${firstEntryId}`;
  if (!expandedIds || expandedIds.size === 0 || expandedIds.has(id)) return id;
  const opened = entries.find((entry) => expandedIds.has(`work-group:${entry.id}`));
  return opened ? `work-group:${opened.id}` : id;
}

export type TimelineToolPresentation = T3McpToolPresentation;
export const resolveTimelineToolPresentation = resolveT3McpToolPresentation;

function expandedWorkGroupRow(
  groupId: string,
  createdAt: string,
  groupedEntries: WorkLogEntry[],
): Extract<MessagesTimelineRow, { kind: "work" }> {
  return {
    kind: "work",
    id: `${groupId}:details`,
    createdAt,
    groupedEntries,
    isExpandedToolGroup: true,
  };
}

/** The question answered last, whose row keeps the way to change its answer in sight. */
export function newestAnsweredRequestId(entries: ReadonlyArray<TimelineEntry>): string | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const answer =
      entry.kind === "message"
        ? entry.message.questionAnswer
        : entry.kind === "work"
          ? entry.entry.questionAnswer
          : undefined;
    if (answer !== undefined) return answer.requestId;
  }
  return null;
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const hasText = text !== null && text.trim().length > 0;
  const visible = showCopyButton && hasText && !streaming;
  return {
    text: hasText ? (visible ? renderCodexDirectivesForCopy(text) : text) : null,
    visible,
  };
}

/**
 * The last agent message of each reply, and of each run's latest reply. A reply
 * ends with its run, or where a message reaches an agent that only waits on
 * background work (`agentWasWaiting`): that message starts a new reply.
 */
function deriveAssistantReplyEnds(timelineEntries: ReadonlyArray<TimelineEntry>) {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  const openReplyIdByRun = new Map<RunId, MessageId>();
  const replyCountByRun = new Map<string, number>();
  let nullTurnResponseIndex = 0;

  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "message") {
      if (
        timelineEntry.kind === "work" &&
        isMovedWake(
          timelineEntry.entry.projectedItem?.item ?? timelineEntry.entry.structuredPayload,
        )
      ) {
        nullTurnResponseIndex += 1;
      }
      continue;
    }
    const { message } = timelineEntry;
    if (message.role === "user") {
      nullTurnResponseIndex += 1;
      if (message.agentWasWaiting === true && message.runId) {
        replyCountByRun.set(message.runId, (replyCountByRun.get(message.runId) ?? 0) + 1);
        openReplyIdByRun.delete(message.runId);
      }
      continue;
    }
    if (message.role !== "assistant") {
      continue;
    }

    const responseKey = message.runId
      ? `turn:${message.runId}:${replyCountByRun.get(message.runId) ?? 0}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
    if (message.runId) openReplyIdByRun.set(message.runId, message.id);
  }

  return {
    terminalIds: new Set(lastAssistantMessageIdByResponseKey.values()),
    openReplyIdByRun,
  };
}

/** A user message drawn as the user's own bubble, not folded like a tool row. */
function rowIsUserBubble(row: MessagesTimelineRow | undefined): boolean {
  return (
    row?.kind === "message" &&
    row.message.role === "user" &&
    row.message.questionAnswer === undefined &&
    !row.message.id.startsWith("async-answer:") &&
    resolveUserMessagePresentation(row.message).attribution !== "agent"
  );
}

function timelineEntryIsInterruptRequest(entry: TimelineEntry | undefined): boolean {
  return entry?.kind === "event" && entry.projectedItem.item.type === "run_interrupt_request";
}

interface TurnFold {
  runId: RunId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  label: string;
}

interface SupersededAttemptFold {
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly anchorEntryId: string;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
}

/**
 * Final replies of superseded attempts that finished before the steer replaced
 * them. A steer stamps the attempt's completedAt when it is dispatched, and the
 * provider closes a reply it cut off only after that, so a reply whose item
 * completed earlier was whole. Item status alone cannot tell: an interrupted
 * stream also closes as `completed`. The reply must be the attempt's last
 * output; trailing tool or reasoning work means the attempt was still going.
 */
function completeSupersededReplyEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  const lastOutputByAttemptId = new Map<RunAttemptId, TimelineEntry>();
  for (const entry of timelineEntries) {
    if (
      entry.attempt?.status !== "superseded" ||
      (entry.kind === "message" && entry.message.role === "user") ||
      (entry.kind === "work" &&
        (entry.entry.itemType === "system_notice" || entry.entry.itemType === "notification")) ||
      (entry.kind !== "message" && entry.kind !== "work")
    ) {
      continue;
    }
    lastOutputByAttemptId.set(entry.attempt.id, entry);
  }
  const replyEntryIds = new Set<string>();
  for (const entry of lastOutputByAttemptId.values()) {
    const supersededAt = entry.attempt?.completedAt ?? null;
    const item = entry.kind === "message" ? entry.projectedItem?.item : undefined;
    if (
      entry.kind === "message" &&
      !entry.message.streaming &&
      item?.type === "assistant_message" &&
      item.status === "completed" &&
      item.completedAt !== null &&
      supersededAt !== null &&
      DateTime.isLessThan(item.completedAt, supersededAt)
    ) {
      replyEntryIds.add(entry.id);
    }
  }
  return replyEntryIds;
}

/**
 * Groups only provider output owned by an explicitly superseded V2 attempt
 * that the steer cut off. An attempt that had already finished its reply is
 * left in the timeline like any other turn output.
 * Attempts with assistant prose stay open so a steer cannot hide an answer
 * or fold tool calls across it. User inputs also remain visible.
 */
function deriveSupersededAttemptFolds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  unfoldedRunIds: ReadonlySet<RunId>,
  liveSubagentEntryIds: ReadonlySet<string>,
  completeReplyEntryIds: ReadonlySet<string>,
): ReadonlyMap<string, SupersededAttemptFold> {
  const visibleAttemptIds = new Set(
    timelineEntries.flatMap((entry) =>
      entry.attempt !== undefined &&
      (completeReplyEntryIds.has(entry.id) ||
        (entry.kind === "message" && entry.message.role === "assistant"))
        ? [entry.attempt.id]
        : [],
    ),
  );
  const entriesByAttemptId = new Map<RunAttemptId, TimelineEntry[]>();
  for (const entry of timelineEntries) {
    if (
      entry.attempt?.status !== "superseded" ||
      visibleAttemptIds.has(entry.attempt.id) ||
      unfoldedRunIds.has(entry.attempt.runId) ||
      (entry.kind === "message" && entry.message.role === "user") ||
      // A published page stays visible, as it does when its turn folds.
      entry.kind === "html-render" ||
      entry.kind === "mcp-app" ||
      timelineEntryIsPersistentResourceCard(entry) ||
      // A steer supersedes the attempt but leaves its children running.
      liveSubagentEntryIds.has(entry.id) ||
      (entry.kind === "work" && entry.entry.itemType === "system_notice") ||
      timelineEntryFailedItem(entry) !== null
    ) {
      continue;
    }
    const entries = entriesByAttemptId.get(entry.attempt.id) ?? [];
    entries.push(entry);
    entriesByAttemptId.set(entry.attempt.id, entries);
  }

  const foldsByAnchorEntryId = new Map<string, SupersededAttemptFold>();
  for (const entries of entriesByAttemptId.values()) {
    const firstEntry = entries[0];
    const attempt = firstEntry?.attempt;
    if (firstEntry === undefined || attempt === undefined) continue;
    foldsByAnchorEntryId.set(firstEntry.id, {
      runId: attempt.runId,
      attemptId: attempt.id,
      anchorEntryId: firstEntry.id,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds: new Set(entries.map((entry) => entry.id)),
    });
  }
  return foldsByAnchorEntryId;
}

/**
 * The latest turn counts as unsettled while it is still running (or has not
 * recorded a completion). This is deliberately keyed on the turn's own
 * lifecycle rather than transient working state: right after the user sends
 * a message, the previous turn is still the "active" one until the server
 * creates the new turn, and folding must not flicker through that window.
 */
function deriveUnsettledRunId(
  latestRun: TimelineLatestRun | null,
  runningRunId: RunId | null = null,
): RunId | null {
  if (runningRunId !== null) return runningRunId;
  if (!latestRun) {
    return null;
  }
  const isSettled =
    latestRun.completedAt !== null &&
    latestRun.status !== "running" &&
    latestRun.status !== "starting" &&
    latestRun.status !== "waiting";
  return isSettled ? null : latestRun.runId;
}

/**
 * Subagent cards that stay out of their turn's folds. A child can keep working
 * after its launching turn settles (or its attempt is superseded), and the
 * waiting footer counts it, so its card stays visible until the child ends.
 * Adjacent cards from one provider turn render as a single grouped row; the
 * whole group stays visible while any member is live, so a launch batch never
 * shows half of its children.
 */
function liveSubagentCardEntryIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  const visible = new Set<string>();
  let batch: Array<Extract<TimelineEntry, { kind: "event" }>> = [];
  const flush = () => {
    if (batch.length === 0) return;
    if (batch.some((entry) => isLiveSubagentTurnItem(entry.projectedItem.item))) {
      for (const entry of batch) visible.add(entry.id);
    }
    batch = [];
  };
  for (const entry of entries) {
    if (entry.kind !== "event" || entry.projectedItem.item.type !== "subagent") {
      flush();
      continue;
    }
    const item = entry.projectedItem.item;
    const previous = batch.at(-1)?.projectedItem.item;
    if (
      previous !== undefined &&
      (previous.runId !== item.runId || previous.providerTurnId !== item.providerTurnId)
    ) {
      flush();
    }
    batch.push(entry);
  }
  flush();
  return visible;
}

/** `runlessKey` stands in for the run of entries that have none. */
function timelineEntryFoldRunId(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (entry.kind === "work" && entry.entry.itemType === "system_notice") return null;
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === "event" &&
    (timelineEntryIsPersistentResourceCard(entry) || entry.projectedItem.item.type === "subagent")
  ) {
    return entry.projectedItem.item.runId ?? runlessKey;
  }
  return null;
}

/** An active steer keeps the header. Input to a parked turn starts a new visible response. */
function timelineEntryStartsResponse(entry: TimelineEntry): boolean {
  return (
    (entry.kind === "message" &&
      entry.message.role === "user" &&
      (entry.message.agentWasWaiting === true ||
        (entry.message.inputIntent !== "steer" &&
          entry.message.inputIntent !== "promoted_queued_to_steer"))) ||
    (entry.kind === "work" && entry.entry.itemType === "notification")
  );
}

function responseBoundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") return entry.message.runId ?? null;
  if (entry.kind === "work") return entry.entry.runId ?? null;
  return null;
}

/**
 * A promptless provider restart replaces the native turn without adding a
 * user message. Keep every provider turn since the initiating prompt in one
 * visual response until the replacement turn settles. Steers keep that
 * boundary; an automatic wake starts a new response with its notification.
 */
function lastResponseBoundaryIndex(timelineEntries: ReadonlyArray<TimelineEntry>): number {
  return timelineEntries.findLastIndex(timelineEntryStartsResponse);
}

function deriveActiveVisualResponseRunIds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  unsettledRunId: RunId | null;
  isWorking: boolean;
}): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  if (input.unsettledRunId === null) {
    return runIds;
  }

  runIds.add(input.unsettledRunId);
  if (!input.isWorking) {
    return runIds;
  }

  const latestResponseBoundaryIndex = lastResponseBoundaryIndex(input.timelineEntries);
  for (
    let index = latestResponseBoundaryIndex + 1;
    index < input.timelineEntries.length;
    index += 1
  ) {
    const runId = timelineEntryRunId(input.timelineEntries[index]!);
    if (runId !== null) {
      runIds.add(runId);
    }
  }
  return runIds;
}

function timelineEntryFailedItem(entry: TimelineEntry) {
  const item =
    entry.kind === "event"
      ? entry.projectedItem.item
      : entry.kind === "work"
        ? entry.entry.projectedItem?.item
        : null;
  return item?.type === "error" && item.status === "failed" && item.parentItemId === null
    ? item
    : null;
}

function failedTimelineRunIds(
  entries: ReadonlyArray<TimelineEntry>,
  latestRun: TimelineLatestRun | null,
  runs?: ReadonlyArray<Pick<TimelineMessageRun, "id" | "status">>,
) {
  const failed = new Set<RunId>();
  // An error that did not end its turn, such as a Pi extension's, leaves it a normal one.
  const completed = new Set<RunId>();
  if (latestRun?.status === "failed") failed.add(latestRun.runId);
  if (latestRun?.status === "completed") completed.add(latestRun.runId);
  for (const run of runs ?? []) {
    if (run.status === "failed") failed.add(run.id);
    if (run.status === "completed") completed.add(run.id);
  }
  for (const entry of entries) {
    const runId = timelineEntryFailedItem(entry)?.runId;
    if (runId && !completed.has(runId)) failed.add(runId);
  }
  return failed;
}

/** Notices, errors and edits of a linked chat keep a row of their own beside grouped tool calls. */
function workEntryStandsAlone(entry: WorkLogEntry): boolean {
  const item = entry.projectedItem?.item;
  return (
    entry.tone === "error" ||
    entry.sourceActivityKind === "runtime.error" ||
    entry.itemType === "system_notice" ||
    entry.itemType === "notification" ||
    (entry.itemType === "error" && entry.toolLifecycleStatus === "failed") ||
    (item?.type === "file_change" && item.linkedEdit !== undefined)
  );
}

/**
 * Settled turns fold work behind a "Worked for ..." row only when it does not
 * cross assistant prose. Interleaved responses keep their consecutive tool
 * groups in place. Runless responses follow the same rule.
 */
function deriveTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestRun: TimelineLatestRun | null;
  runs?: ReadonlyArray<TimelineRunTiming>;
  unfoldedRunIds: ReadonlySet<RunId>;
  /** Keeps the latest runless response open; V2 work must not reopen imported turns. */
  runlessWorkActive: boolean;
  liveSubagentEntryIds: ReadonlySet<string>;
  /** Finished replies a steer superseded; they answer their prompt, so they stay out. */
  completeSupersededReplyEntryIds: ReadonlySet<string>;
  /** A bot's home chat: each turn's tools fold into one plain-words row, cards stay out. */
  botChat?: boolean | undefined;
  /** First entry of each loaded window preceded by an unloaded history gap. */
  gapEntryIds?: ReadonlySet<string> | undefined;
}): ReadonlyMap<string, TurnFold> {
  const interruptedRunIds = new Set<RunId>();
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of input.timelineEntries.entries()) {
    if (timelineEntryStartsResponse(entry)) {
      const runId = responseBoundaryRunId(entry);
      if (runId !== null && !promptIndexByRunId.has(runId)) promptIndexByRunId.set(runId, index);
    }
    if (
      entry.kind === "event" &&
      entry.projectedItem.item.runId !== null &&
      (entry.projectedItem.item.type === "run_interrupt_request" ||
        entry.projectedItem.item.type === "run_interrupt_result")
    ) {
      interruptedRunIds.add(entry.projectedItem.item.runId);
    }
  }

  interface TurnGroup {
    entries: Array<TimelineEntry>;
    terminalEntry: Extract<TimelineEntry, { kind: "message" }> | null;
    hasStreamingMessage: boolean;
    /**
     * The user message or notification that kicked the turn off. Entry timestamps alone
     * undercount the duration (the first entry appears only once the
     * provider starts producing output), and a turn cut short by a steer may
     * hold a single instantaneous commentary message.
     */
    startBoundary: string | null;
    anchorEntryId: string;
  }
  const groupsByRunId = new Map<RunId, TurnGroup>();
  const runlessFailedKeys = new Set<RunId>();

  // Fold state is keyed by run, so each runless prompt lends its response a
  // stable key of its own. Decide per prompt, not per thread: a V1 thread's
  // first V2 run must not unfold every imported turn above it.
  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let pendingBoundary: { createdAt: string; anchorEntryId: string } | null = null;
  for (const [index, entry] of input.timelineEntries.entries()) {
    if (input.gapEntryIds?.has(entry.id)) {
      pendingBoundary = null;
      runlessKey = null;
      responseKey = null;
    }
    if (timelineEntryStartsResponse(entry)) {
      // A Stop's request draws no row, so a fold cannot start there.
      let nextIndex = index + 1;
      while (timelineEntryIsInterruptRequest(input.timelineEntries[nextIndex])) nextIndex += 1;
      const nextEntry = input.timelineEntries[nextIndex];
      pendingBoundary = nextEntry
        ? { createdAt: entry.createdAt, anchorEntryId: nextEntry.id }
        : null;
      const boundaryRunId = responseBoundaryRunId(entry);
      runlessKey = boundaryRunId == null ? RunId.make(`runless:${entry.id}`) : null;
      responseKey = boundaryRunId ?? runlessKey;
      continue;
    }
    const ownRunId = timelineEntryFoldRunId(entry, runlessKey);
    if (!ownRunId) {
      continue;
    }
    // Resuming a subagent moves its item to the resuming run, but the item
    // keeps its place in the turn that started it. It folds with that turn,
    // so the later run's fold still opens under its own prompt.
    const runId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    if (runId === runlessKey && timelineEntryFailedItem(entry) !== null) {
      runlessFailedKeys.add(runId);
    }
    let group = groupsByRunId.get(runId);
    if (!group) {
      group = {
        entries: [],
        terminalEntry: null,
        hasStreamingMessage: false,
        // Each user boundary starts at most one turn; a second turn after the
        // same user message (e.g. a steer-superseded continuation) falls back
        // to its own first entry.
        startBoundary: pendingBoundary?.createdAt ?? null,
        anchorEntryId: pendingBoundary?.anchorEntryId ?? entry.id,
      };
      pendingBoundary = null;
      groupsByRunId.set(runId, group);
    }
    group.entries.push(entry);
    if (entry.kind === "message") {
      if (input.terminalAssistantMessageIds.has(entry.message.id)) {
        group.terminalEntry = entry;
      }
      if (entry.message.streaming) {
        group.hasStreamingMessage = true;
      }
    }
  }

  const restartInterruptedRunIds = new Set<RunId>();
  for (const entry of input.timelineEntries) {
    if (entry.kind === "work" && entry.entry.projectedItem) {
      const item = entry.entry.projectedItem.item;
      if (isRestartNoticeItem(item)) restartInterruptedRunIds.add(item.runId);
    }
  }

  const { runsById, stoppedLabel } = indexTimelineRuns(input.runs, restartInterruptedRunIds);
  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  for (const [runId, group] of groupsByRunId) {
    if (
      input.unfoldedRunIds.has(runId) ||
      interruptedRunIds.has(runId) ||
      runlessFailedKeys.has(runId) ||
      (input.runlessWorkActive && runId === runlessKey)
    ) {
      continue;
    }
    if (group.hasStreamingMessage) {
      continue;
    }
    const hiddenEntryIds = new Set<string>();
    const terminalEntryIndex = group.terminalEntry
      ? group.entries.findIndex((entry) => entry.id === group.terminalEntry?.id)
      : group.entries.length;
    for (const [index, entry] of group.entries.entries()) {
      if (entry.kind === "message") {
        continue;
      }
      const isCompaction =
        entry.kind === "work" && entry.entry.sourceActivityKind === "context-compaction";
      const isFoldableTrailingActivity =
        entry.kind === "work" &&
        entry.entry.toolLifecycleStatus !== "inProgress" &&
        !workEntryDisplayIndicatesToolFailure(entry.entry);
      if (!isCompaction && index > terminalEntryIndex && !isFoldableTrailingActivity) {
        continue;
      }
      // Linked resources and still-working children can outlive their
      // launching run and stay visible after the surrounding work folds.
      if (
        timelineEntryIsPersistentResourceCard(entry) ||
        input.liveSubagentEntryIds.has(entry.id) ||
        input.completeSupersededReplyEntryIds.has(entry.id)
      ) {
        continue;
      }
      if (entry.kind === "work" && entry.entry.itemType === "notification") continue;
      if (timelineEntryFailedItem(entry) !== null) continue;
      if (input.botChat && isShowCardTool(timelineEntryToolName(entry))) continue;
      hiddenEntryIds.add(entry.id);
    }
    // A turn-wide fold would pull later tools above an answer. Let the normal
    // consecutive-work grouping handle these responses, during and after work.
    let hasProse = false;
    let crossesProse = false;
    for (const entry of group.entries) {
      if (entry.kind === "message") hasProse = true;
      else if (hasProse && hiddenEntryIds.has(entry.id)) {
        crossesProse = true;
        break;
      }
    }
    const textOnlyTurn = group.entries.every((entry) => entry.kind === "message");
    if ((hiddenEntryIds.size === 0 && !textOnlyTurn) || crossesProse) {
      continue;
    }
    // A lone compaction row stays visible on its own; it only folds away as
    // part of a turn that already folds other work.
    const hidesNonCompactionWork = group.entries.some(
      (entry) =>
        hiddenEntryIds.has(entry.id) &&
        !(entry.kind === "work" && entry.entry.sourceActivityKind === "context-compaction"),
    );
    if (!hidesNonCompactionWork && !textOnlyTurn) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const run = runsById.get(runId);
    const isInterruptedTurn =
      run?.status !== undefined
        ? run.status === "interrupted" || run.status === "cancelled"
        : input.latestRun?.runId === runId &&
          (input.latestRun.status === "interrupted" || input.latestRun.status === "cancelled");
    // A turn cut short by a steer leaves trailing work entries behind its
    // terminal message — take whichever ended last.
    const lastEntryEnd =
      lastEntry.kind === "message" ? lastEntry.message.updatedAt : lastEntry.createdAt;
    const runDurationMs = completedTimelineRunDuration(run);
    const elapsedMs =
      runDurationMs !== null
        ? runDurationMs
        : input.latestRun?.runId === runId &&
            input.latestRun.startedAt &&
            input.latestRun.completedAt
          ? computeElapsedMs(input.latestRun.startedAt, input.latestRun.completedAt)
          : computeElapsedMs(
              group.startBoundary ?? firstEntry.createdAt,
              maxIsoTimestamp(group.terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ??
                lastEntryEnd,
            );
    const duration = elapsedMs !== null ? formatDuration(elapsedMs) : null;
    const workLabel = isInterruptedTurn
      ? stoppedLabel(runId, duration)
      : elapsedMs !== null
        ? `Worked for ${formatWorkDuration(elapsedMs)}`
        : "Worked";
    // A bot turn reads as what it did ("Checked 4 chats"); a reply with no work has no row.
    const botToolNames = input.botChat
      ? group.entries.flatMap((entry) =>
          hiddenEntryIds.has(entry.id) ? botFoldToolNames(entry) : [],
        )
      : [];
    if (input.botChat && textOnlyTurn) continue;
    const label = botToolNames.length > 0 ? botActivityLabel(botToolNames) : workLabel;

    foldsByAnchorEntryId.set(group.anchorEntryId, {
      runId,
      anchorEntryId: group.anchorEntryId,
      createdAt: group.startBoundary ?? firstEntry.createdAt,
      hiddenEntryIds,
      label,
    });
  }
  return foldsByAnchorEntryId;
}

/**
 * When a settled turn ends with tool calls after its terminal text, treat the
 * text and tools as one visual response. The message metadata becomes the
 * footer for the whole block instead of separating the prose from the tools.
 */
function attachTrailingToolGroupsToAssistant(
  rows: ReadonlyArray<MessagesTimelineRow>,
): MessagesTimelineRow[] {
  const messageRowsWithoutMeta = new Set<string>();
  const metaRowsAfterIndex = new Map<
    number,
    Extract<MessagesTimelineRow, { kind: "assistant-meta" }>
  >();

  for (const [messageIndex, row] of rows.entries()) {
    const runId = row.kind === "message" ? (row.message.runId ?? null) : null;
    if (
      row.kind !== "message" ||
      row.message.role !== "assistant" ||
      !row.showAssistantMeta ||
      runId === null
    ) {
      continue;
    }

    let lastTrailingWorkIndex = -1;
    let hasTrailingToolGroup = false;
    for (let index = messageIndex + 1; index < rows.length; index += 1) {
      const candidate = rows[index];
      if (!candidate || candidate.kind === "message") {
        break;
      }
      if (candidate.kind === "work-toggle" && candidate.runId === runId) {
        hasTrailingToolGroup = true;
        lastTrailingWorkIndex = index;
        continue;
      }
      if (
        candidate.kind === "event" &&
        candidate.resourceSummary &&
        candidate.projectedItem.item.runId === runId
      ) {
        hasTrailingToolGroup = true;
        lastTrailingWorkIndex = index;
        continue;
      }
      if (
        candidate.kind === "work" &&
        candidate.groupedEntries.some((entry) => entry.runId === runId)
      ) {
        if (
          !candidate.isExpandedToolGroup &&
          candidate.groupedEntries.some(
            (entry) =>
              workLogEntryIsToolLike(entry) ||
              (entry.projectedItem?.item.type === "error" &&
                (entry.projectedItem.item.status === "failed" ||
                  entry.projectedItem.item.failure.code === "turn_stopped")),
          )
        ) {
          hasTrailingToolGroup = true;
        }
        if (hasTrailingToolGroup) {
          lastTrailingWorkIndex = index;
        }
      }
    }

    if (lastTrailingWorkIndex < 0) {
      continue;
    }

    messageRowsWithoutMeta.add(row.id);
    metaRowsAfterIndex.set(lastTrailingWorkIndex, {
      kind: "assistant-meta",
      id: `assistant-meta:${row.message.id}`,
      ...(row.projectedItem === undefined ? {} : { projectedItem: row.projectedItem }),
      createdAt: rows[lastTrailingWorkIndex]?.createdAt ?? row.message.updatedAt,
      message: row.message,
      showAssistantCopyButton: row.showAssistantCopyButton,
      assistantCopyStreaming: row.assistantCopyStreaming,
    });
  }

  const result: MessagesTimelineRow[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && messageRowsWithoutMeta.has(row.id)) {
      result.push({ ...row, showAssistantMeta: false, showAssistantCopyButton: false });
    } else {
      result.push(row);
    }
    const metaRow = metaRowsAfterIndex.get(index);
    if (metaRow) {
      result.push(metaRow);
    }
  }
  return result;
}

// A delegation whose subagent card is in the timeline shows as the card alone.
function withoutSubagentDelegationRows(entries: ReadonlyArray<TimelineEntry>) {
  const shownAsCards = delegationCallsShownAsCards(
    entries.map((entry): DelegationTimelineItem | null => {
      if (entry.kind === "event" && entry.projectedItem.item.type === "subagent") {
        const item = entry.projectedItem.item;
        return item.origin === "app_owned" && item.runId !== null
          ? {
              kind: "card",
              runId: item.runId,
              subagentId: item.subagentId,
              childThreadId: item.childThreadId,
            }
          : null;
      }
      if (entry.kind !== "work") return null;
      const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
      if (
        item?.type !== "dynamic_tool" ||
        item.runId === null ||
        resolveT3McpToolDefinition(item.toolName)?.summaryAction !== "delegate"
      )
        return null;
      const output = compactDynamicToolOutput(item.output);
      return {
        kind: "call",
        runId: item.runId,
        failed:
          (item.status !== "running" && item.status !== "completed") ||
          output?.isError === true ||
          workEntryDisplayIndicatesToolFailure(entry.entry),
        taskId: output?.taskId,
        childThreadId: output?.childThreadId,
      };
    }),
  );
  return entries.filter((_entry, index) => !shownAsCards.has(index));
}

const supersededReasoningEntries = new WeakMap<TimelineEntry, TimelineEntry>();

/** A steer or subsequent activity ends thinking even if the provider omits its completion. */
function settleSupersededReasoning(entries: ReadonlyArray<TimelineEntry>) {
  return entries.map((entry, index) => {
    if (
      index === entries.length - 1 ||
      entry.kind !== "work" ||
      entry.entry.itemType !== "reasoning" ||
      entry.entry.toolLifecycleStatus !== "inProgress"
    ) {
      return entry;
    }
    let settled = supersededReasoningEntries.get(entry);
    if (!settled) {
      settled = { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "completed" } };
      supersededReasoningEntries.set(entry, settled);
    }
    return settled;
  });
}

const repeatedSubagentNotices = new WeakMap<TimelineEntry, TimelineEntry>();

/**
 * Marks a notice about a subagent whose card already shows earlier in the same
 * turn (since the user's last message), so it draws as one line, not a second card.
 * A card folded away with its finished turn doesn't count: the notice then is the card.
 */
function markRepeatedSubagentNotices(
  entries: ReadonlyArray<TimelineEntry>,
  cardShown: (entryId: string) => boolean,
) {
  let cards: Array<{ readonly id: string; readonly childThreadId: ThreadId | null }> = [];
  return entries.map((entry) => {
    if (entry.kind === "message" && entry.message.role === "user") {
      cards = [];
      return entry;
    }
    if (entry.kind === "event" && entry.projectedItem.item.type === "subagent") {
      const item = entry.projectedItem.item;
      if (cardShown(entry.id))
        cards.push({ id: item.subagentId, childThreadId: item.childThreadId });
      return entry;
    }
    if (entry.kind !== "work") return entry;
    const item = entry.entry.projectedItem?.item;
    if (
      item?.type !== "notification" ||
      cards.length === 0 ||
      notificationSubagent(cards, item.source) === undefined
    ) {
      return entry;
    }
    let marked = repeatedSubagentNotices.get(entry);
    if (!marked) {
      marked = { ...entry, entry: { ...entry.entry, repeatsSubagentCard: true } };
      repeatedSubagentNotices.set(entry, marked);
    }
    return marked;
  });
}

function isBlankAssistantMessage(entry: TimelineEntry) {
  return (
    entry.kind === "message" &&
    entry.message.role === "assistant" &&
    entry.message.text.trim().length === 0 &&
    (entry.message.attachments?.length ?? 0) === 0
  );
}

function timelineRowEntries(entries: ReadonlyArray<TimelineEntry>) {
  // Blank provider text parts have no bubble and must not separate tools.
  return withoutSubagentDelegationRows(
    settleSupersededReasoning(entries.filter((entry) => !isBlankAssistantMessage(entry))),
  );
}

function timelineEntryToolName(entry: TimelineEntry): string | null {
  if (entry.kind !== "work") return null;
  const item = entry.entry.projectedItem?.item ?? entry.entry.structuredPayload;
  return item?.type === "dynamic_tool" ? item.toolName : null;
}

/** What one folded entry adds to a bot turn's label: its tool, a step, or nothing (thoughts). */
function botFoldToolNames(entry: TimelineEntry): ReadonlyArray<string> {
  if (entry.kind !== "work") return [];
  const toolName = timelineEntryToolName(entry);
  if (toolName !== null) return [toolName];
  const type = entry.entry.itemType;
  if (
    type === "reasoning" ||
    type === "notification" ||
    entry.entry.sourceActivityKind === "context-compaction" ||
    !workLogEntryIsToolLike(entry.entry) ||
    entry.entry.tone === "thinking"
  ) {
    return [];
  }
  return [type ?? "step"];
}

/** The turn folds the timeline would draw, before applying expansion state. */
function deriveTimelineTurnFolds(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "runs"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "botChat"
  >,
) {
  const timelineEntries = timelineRowEntries(input.timelineEntries);
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null, input.runs);
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  return deriveTurnFolds({
    timelineEntries,
    terminalAssistantMessageIds: deriveAssistantReplyEnds(timelineEntries).terminalIds,
    latestRun: input.latestRun ?? null,
    ...(input.runs === undefined ? {} : { runs: input.runs }),
    unfoldedRunIds: new Set([...activeVisualResponseRunIds, ...failedRunIds]),
    runlessWorkActive: input.isWorking && input.runlessWorkActive === true,
    liveSubagentEntryIds: liveSubagentCardEntryIds(timelineEntries),
    completeSupersededReplyEntryIds: completeSupersededReplyEntryIds(timelineEntries),
    botChat: input.botChat,
  });
}

export function deriveMessagesTimelineRows(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestRun?: TimelineLatestRun | null;
  runs?: ReadonlyArray<TimelineRunTiming>;
  runningRunId?: RunId | null;
  expandedRunIds?: ReadonlySet<RunId>;
  expandedAttemptIds?: ReadonlySet<RunAttemptId>;
  expandedWorkGroupIds?: ReadonlySet<string>;
  isWorking: boolean;
  /**
   * The live work has no app run (a provider-native subagent thread), so
   * runless entries are the current response instead of settled history.
   */
  runlessWorkActive?: boolean;
  activeTurnStartedAt?: string | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  supportsConversationRollback: boolean;
  /** Task ids of subagents still working, used by the active tool indicator. */
  liveAgentTaskIds?: ReadonlySet<string> | undefined;
  /** Live bootstrap progress. Renders a stage card under the first user message. */
  worktreeSetup?: WorktreeSetupSnapshot | null;
  /** A bot's home chat: settled turns fold their tools into one row named for what it did. */
  botChat?: boolean | undefined;
  /** Loaded history stretches when jumping left unloaded gaps between them. */
  historyWindows?: readonly ThreadHistoryWindow[] | undefined;
}): MessagesTimelineRow[] {
  // Repeated subagent notices are marked once the folds are known, below.
  let timelineEntries = timelineRowEntries(input.timelineEntries);
  // Requests are hidden rows, but they tell a Stop's marker from a run cut short some other way.
  const stops = runStops(
    input.timelineEntries
      .filter((entry) => entry.kind === "event")
      .map((entry) => entry.projectedItem.item),
  );
  // Keep turn boundaries intact even when the receipt replaces a key card.
  const redundantSecretRows = secretAnswerNoticeIds(
    timelineEntries.flatMap((entry) =>
      entry.kind === "event"
        ? [entry.projectedItem]
        : entry.kind === "work" && entry.entry.projectedItem !== undefined
          ? [entry.entry.projectedItem]
          : [],
    ),
  );
  const { terminalIds: terminalAssistantMessageIds, openReplyIdByRun } =
    deriveAssistantReplyEnds(timelineEntries);
  const turnDiffSummaryByAssistantMessageId = new Map<MessageId, TurnDiffSummary>();
  for (const summary of input.turnDiffSummaries) {
    if (summary.assistantMessageId) {
      // A retry can leave a withdrawn message at the end of the checkpoint's records.
      const id = terminalAssistantMessageIds.has(summary.assistantMessageId)
        ? summary.assistantMessageId
        : openReplyIdByRun.get(summary.runId);
      if (id) turnDiffSummaryByAssistantMessageId.set(id, summary);
    }
  }
  const revertTurnCountByUserMessageId = input.supportsConversationRollback
    ? deriveRevertTurnCountByUserMessageId({
        timelineEntries: timelineEntries,
        checkpoints: input.turnDiffSummaries,
      })
    : new Map<MessageId, number>();
  const nextRows: MessagesTimelineRow[] = [];
  /** Tool calls a row already names on its own, so the bottom status line needn't repeat them. */
  const toolsNamedInRows = new Set<string>();
  const gapEntryIds = historyGapStartIds(
    timelineEntries,
    input.historyWindows,
    timelineEntryProjectedItem,
    (entry) => entry.id,
  );
  const messageEntries = timelineEntries.filter(
    (entry): entry is Extract<TimelineEntry, { kind: "message" }> => entry.kind === "message",
  );
  const gapMessageIds = historyGapStartIds(
    messageEntries,
    input.historyWindows,
    (entry) => entry.projectedItem,
    (entry) => entry.message.id,
  );
  const durationStartByMessageId = computeMessageDurationStart(
    messageEntries.map((entry) => entry.message),
    gapMessageIds,
  );
  const unsettledRunId = deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null);
  const failedRunIds = failedTimelineRunIds(timelineEntries, input.latestRun ?? null, input.runs);
  const liveSubagentEntryIds = liveSubagentCardEntryIds(timelineEntries);
  const completeSupersededReplyIds = completeSupersededReplyEntryIds(timelineEntries);
  const supersededFoldsByAnchorEntryId = deriveSupersededAttemptFolds(
    timelineEntries,
    failedRunIds,
    liveSubagentEntryIds,
    completeSupersededReplyIds,
  );
  const activeVisualResponseRunIds = deriveActiveVisualResponseRunIds({
    timelineEntries: timelineEntries,
    unsettledRunId,
    isWorking: input.isWorking,
  });
  const runlessWorkActive = input.isWorking && input.runlessWorkActive === true;
  const foldsByAnchorEntryId = deriveTurnFolds({
    timelineEntries: timelineEntries,
    terminalAssistantMessageIds,
    latestRun: input.latestRun ?? null,
    ...(input.runs === undefined ? {} : { runs: input.runs }),
    unfoldedRunIds: new Set([...activeVisualResponseRunIds, ...failedRunIds]),
    runlessWorkActive,
    liveSubagentEntryIds,
    completeSupersededReplyEntryIds: completeSupersededReplyIds,
    botChat: input.botChat,
    gapEntryIds,
  });
  const collapsedEntryIds = new Set<string>();
  for (const fold of foldsByAnchorEntryId.values()) {
    if (!input.expandedRunIds?.has(fold.runId)) {
      for (const entryId of fold.hiddenEntryIds) {
        collapsedEntryIds.add(entryId);
      }
    }
  }
  const collapsedSupersededEntryIds = new Set<string>();
  for (const fold of supersededFoldsByAnchorEntryId.values()) {
    if (!input.expandedAttemptIds?.has(fold.attemptId)) {
      for (const entryId of fold.hiddenEntryIds) {
        collapsedSupersededEntryIds.add(entryId);
      }
    }
  }
  timelineEntries = markRepeatedSubagentNotices(
    timelineEntries,
    (entryId) => !collapsedEntryIds.has(entryId) && !collapsedSupersededEntryIds.has(entryId),
  );
  const runIdIsActiveResponse = (runId: RunId | null | undefined) =>
    runId == null ? runlessWorkActive : activeVisualResponseRunIds.has(runId);
  const workEntryIsInActiveRun = (entry: WorkLogEntry) =>
    input.isWorking &&
    entry.toolLifecycleStatus === "inProgress" &&
    (entry.runId == null ? runlessWorkActive : entry.runId === unsettledRunId);
  let runningTool: Extract<TimelineEntry, { kind: "work" }> | undefined;
  if (input.isWorking) {
    for (const entry of timelineEntries) {
      if (
        entry.kind === "work" &&
        workEntryIsInActiveRun(entry.entry) &&
        isNewerRunningTool(entry.entry, runningTool?.entry)
      ) {
        runningTool = entry;
      }
    }
  }

  // A steer continues the current turn. Keep its elapsed-time header below
  // the initiating prompt (or automatic wake), rather than moving it down.
  const activeTurnHeaderIndex = input.isWorking
    ? lastResponseBoundaryIndex(timelineEntries) + 1
    : timelineEntries.length;

  // Contiguous trailing work entries of the active run collapse into one live
  // row that survives between actions: while a tool runs it shows that tool,
  // and once everything settles it keeps the latest tool in past tense
  // instead of vanishing (#8984).
  const activeToolEntries: Array<Extract<TimelineEntry, { kind: "work" }>> = [];
  if (input.isWorking && (unsettledRunId !== null || runlessWorkActive)) {
    let tailAttemptId: string | null | undefined;
    for (let index = timelineEntries.length - 1; index >= activeTurnHeaderIndex; index -= 1) {
      const entry = timelineEntries[index]!;
      if (
        entry.kind !== "work" ||
        workEntryStandsAlone(entry.entry) ||
        !runIdIsActiveResponse(entry.entry.runId) ||
        entry.entry.sourceActivityKind === "context-compaction" ||
        collapsedEntryIds.has(entry.id) ||
        collapsedSupersededEntryIds.has(entry.id) ||
        foldsByAnchorEntryId.has(entry.id) ||
        supersededFoldsByAnchorEntryId.has(entry.id)
      ) {
        break;
      }
      if (tailAttemptId === undefined) {
        tailAttemptId = entry.attempt?.id ?? null;
      } else if ((entry.attempt?.id ?? null) !== tailAttemptId) {
        break;
      }
      activeToolEntries.push(entry);
    }
  }
  activeToolEntries.reverse();
  const visibleActiveToolEntries = activeToolEntries.filter((entry) =>
    workEntryIsVisibleInGroup(entry.entry, true),
  );
  const activeWorkAnchor = activeToolEntries[0];
  // The live row reports tool activity, as in the native apps. Thoughts stay as collapsed
  // rows in the transcript instead of joining the status line.
  const latestVisibleToolEntry = visibleActiveToolEntries.findLast(
    (entry) => entry.entry.itemType !== "reasoning",
  );
  const carriesRunningTool =
    runningTool !== undefined && visibleActiveToolEntries.includes(runningTool);
  const latestRunningToolEntry = carriesRunningTool
    ? runningTool
    : visibleActiveToolEntries.findLast((entry) => workEntryIsActiveTurnActivity(entry.entry));
  const latestToolKeepsActivityLive = latestRunningToolEntry !== undefined;
  // A failed latest tool is reached through the Thinking row, and a running
  // compaction takes that row's place. The tool then keeps a row of its own.
  const compactionRuns = timelineEntries.some(
    (entry) =>
      entry.kind === "work" &&
      entry.entry.sourceActivityKind === "context-compaction" &&
      workEntryIsInActiveRun(entry.entry),
  );
  const latestToolFailed =
    !compactionRuns &&
    runningTool === undefined &&
    latestRunningToolEntry === undefined &&
    latestVisibleToolEntry !== undefined &&
    latestVisibleToolEntry.entry.toolLifecycleStatus !== "declined" &&
    workEntryDisplayIndicatesToolFailure(latestVisibleToolEntry.entry);

  const activeWorkPlacementEntryId = latestVisibleToolEntry?.id;
  const activeWorkRow =
    activeWorkAnchor && latestVisibleToolEntry && !latestToolFailed
      ? (() => {
          const groupId = workGroupId(
            activeWorkAnchor.id,
            activeToolEntries,
            input.expandedWorkGroupIds,
          );
          return {
            kind: "work-live" as const,
            id: (runningTool === undefined ? latestToolKeepsActivityLive : carriesRunningTool)
              ? LIVE_ACTIVITY_ROW_ID
              : `work-live:${activeWorkAnchor.id}`,
            createdAt: activeWorkAnchor.createdAt,
            entry: (latestRunningToolEntry ?? latestVisibleToolEntry).entry,
            groupedEntries: visibleActiveToolEntries.map((entry) => entry.entry),
            groupId,
            expanded: input.expandedWorkGroupIds?.has(groupId) ?? false,
            active: latestToolKeepsActivityLive,
            ...(carriesRunningTool ? { shimmer: true as const } : {}),
          };
        })()
      : null;
  const activeWorkEntryIds = new Set(
    activeWorkRow !== null || latestToolFailed ? activeToolEntries.map((entry) => entry.id) : [],
  );
  const appendWorkingRow = () => {
    nextRows.push({
      kind: "working",
      id: "working-indicator-row",
      createdAt: input.activeTurnStartedAt ?? null,
    });
  };
  let hasTailActivityRow = false;
  let hasActiveCompaction = false;
  const appendActiveWorkRows = () => {
    if (activeWorkRow === null) return;
    nextRows.push(activeWorkRow);
    hasTailActivityRow ||= activeWorkRow.active;
    if (!activeWorkRow.expanded) return;
    nextRows.push(
      expandedWorkGroupRow(
        activeWorkRow.groupId,
        activeWorkRow.createdAt,
        activeWorkRow.groupedEntries,
      ),
    );
  };

  for (let index = 0; index < timelineEntries.length; index += 1) {
    const timelineEntry = timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (input.isWorking && index === activeTurnHeaderIndex) {
      appendWorkingRow();
    }

    if (timelineEntry.id === activeWorkPlacementEntryId) {
      appendActiveWorkRows();
    }

    // The terminal interrupt result is the useful timeline marker. The
    // preceding request is transient bookkeeping and duplicates that marker.
    if (timelineEntryIsInterruptRequest(timelineEntry)) {
      continue;
    }

    const turnFold = foldsByAnchorEntryId.get(timelineEntry.id);
    if (turnFold) {
      nextRows.push({
        kind: "turn-fold",
        id: `turn-fold:${turnFold.runId}`,
        createdAt: turnFold.createdAt,
        runId: turnFold.runId,
        label: turnFold.label,
        expanded: input.expandedRunIds?.has(turnFold.runId) ?? false,
        hidesWork: turnFold.hiddenEntryIds.size > 0,
      });
    }

    if (collapsedEntryIds.has(timelineEntry.id)) {
      continue;
    }

    const supersededFold = supersededFoldsByAnchorEntryId.get(timelineEntry.id);
    if (supersededFold) {
      nextRows.push({
        kind: "attempt-fold",
        id: `attempt-fold:${supersededFold.attemptId}`,
        createdAt: supersededFold.createdAt,
        runId: supersededFold.runId,
        attemptId: supersededFold.attemptId,
        label: "Superseded attempt",
        expanded: input.expandedAttemptIds?.has(supersededFold.attemptId) ?? false,
      });
    }

    if (collapsedSupersededEntryIds.has(timelineEntry.id)) {
      continue;
    }

    if (activeWorkEntryIds.has(timelineEntry.id) || redundantSecretRows.has(timelineEntry.id)) {
      continue;
    }

    if (
      timelineEntry.kind === "work" &&
      timelineEntry.entry.sourceActivityKind === "context-compaction"
    ) {
      const active = workEntryIsInActiveRun(timelineEntry.entry);
      hasActiveCompaction ||= active;
      const summary = timelineEntry.entry.detail?.trim();
      nextRows.push({
        kind: "context-compaction",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        label: timelineEntry.entry.label,
        ...(summary ? { summary } : {}),
        active,
      });
      continue;
    }

    if (timelineEntry.kind === "work") {
      // A monitor that reports several times in a row gets one row, not a wall of
      // rows that all begin with the same description.
      // A bot's wakes each read as their own notes.
      const firstUpdate = input.botChat ? null : monitorUpdateItem(timelineEntry.entry);
      if (firstUpdate !== null) {
        const updates = [timelineEntry.entry];
        let cursor = index + 1;
        while (cursor < timelineEntries.length) {
          const nextEntry = timelineEntries[cursor];
          const nextUpdate = nextEntry?.kind === "work" ? monitorUpdateItem(nextEntry.entry) : null;
          if (
            !nextEntry ||
            nextEntry.kind !== "work" ||
            nextUpdate === null ||
            !monitorUpdateContinues(firstUpdate, nextUpdate) ||
            nextEntry.attempt?.id !== timelineEntry.attempt?.id ||
            nextEntry.id === activeWorkPlacementEntryId ||
            (input.isWorking && cursor === activeTurnHeaderIndex) ||
            activeWorkEntryIds.has(nextEntry.id) ||
            collapsedEntryIds.has(nextEntry.id) ||
            collapsedSupersededEntryIds.has(nextEntry.id) ||
            foldsByAnchorEntryId.has(nextEntry.id) ||
            supersededFoldsByAnchorEntryId.has(nextEntry.id)
          ) {
            break;
          }
          updates.push(nextEntry.entry);
          cursor += 1;
        }
        if (updates.length > 1) {
          nextRows.push({
            kind: "work",
            id: timelineEntry.id,
            createdAt: timelineEntry.createdAt,
            groupedEntries: [mergedMonitorUpdateEntry(updates)],
            isExpandedToolGroup: false,
          });
          index = cursor - 1;
          continue;
        }
      }
      if (
        (timelineEntry.entry.runId != null && failedRunIds.has(timelineEntry.entry.runId)) ||
        workEntryStandsAlone(timelineEntry.entry)
      ) {
        nextRows.push({
          kind: "work",
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          groupedEntries: [timelineEntry.entry],
          isExpandedToolGroup: false,
        });
        continue;
      }
      const groupedEntries = [timelineEntry.entry];
      let cursor = index + 1;
      while (cursor < timelineEntries.length) {
        const nextEntry = timelineEntries[cursor];
        if (
          !nextEntry ||
          nextEntry.kind !== "work" ||
          nextEntry.entry.sourceActivityKind === "context-compaction" ||
          workEntryStandsAlone(nextEntry.entry) ||
          activeWorkEntryIds.has(nextEntry.id) ||
          collapsedEntryIds.has(nextEntry.id) ||
          collapsedSupersededEntryIds.has(nextEntry.id) ||
          foldsByAnchorEntryId.has(nextEntry.id) ||
          supersededFoldsByAnchorEntryId.has(nextEntry.id) ||
          (nextEntry.entry.runId ?? null) !== (timelineEntry.entry.runId ?? null) ||
          nextEntry.attempt?.id !== timelineEntry.attempt?.id
        ) {
          break;
        }
        groupedEntries.push(nextEntry.entry);
        cursor += 1;
      }
      const visibleGroupedEntries = groupedEntries.filter((entry) =>
        workEntryIsVisibleInGroup(entry, workEntryIsInActiveRun(entry)),
      );
      if (visibleGroupedEntries.length > 0) {
        const activeInProgressToolEntries = visibleGroupedEntries.filter(workEntryIsInActiveRun);
        if (activeInProgressToolEntries.length > 0) {
          const groupId = workGroupId(timelineEntry.id, groupedEntries, input.expandedWorkGroupIds);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const latestActiveToolEntry = activeInProgressToolEntries.at(-1)!;
          nextRows.push({
            kind: "work-live",
            id: `work-live:${timelineEntry.id}`,
            createdAt: timelineEntry.createdAt,
            entry: latestActiveToolEntry,
            groupedEntries: visibleGroupedEntries,
            groupId,
            expanded,
            active: true,
            // A thought shown live reads above the status line as it streams.
            ...(latestActiveToolEntry.liveThought ? { thought: latestActiveToolEntry } : {}),
          });
          hasTailActivityRow ||= cursor === timelineEntries.length;
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        } else if (
          visibleGroupedEntries.length === 1 &&
          workLogEntryIsToolLike(visibleGroupedEntries[0]!)
        ) {
          const singleEntry = visibleGroupedEntries[0]!;
          toolsNamedInRows.add(singleEntry.id);
          nextRows.push({
            kind: "work",
            id: timelineEntry.id,
            createdAt: timelineEntry.createdAt,
            groupedEntries: visibleGroupedEntries,
            isExpandedToolGroup: false,
            displayLabel:
              toolGroupAction(singleEntry) === "edit"
                ? summarizeToolGroup(visibleGroupedEntries).summary
                : singleToolCallLabel(singleEntry),
          });
        } else {
          const groupId = workGroupId(timelineEntry.id, groupedEntries, input.expandedWorkGroupIds);
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const summaryKind = toolGroupSummaryKind(visibleGroupedEntries);
          const primarySourceEntry = visibleGroupedEntries.find(
            (entry) => entry.toolSource !== undefined,
          );
          const primarySourceKey = primarySourceEntry?.toolSource?.key;
          const primarySourceIcon = primarySourceKey
            ? (visibleGroupedEntries.find(
                (entry) =>
                  entry.toolSource?.key === primarySourceKey && entry.toolIcon !== undefined,
              )?.toolIcon ?? primarySourceEntry?.toolSource?.icon)
            : undefined;
          const groupToolSurface =
            primarySourceEntry?.toolSurface ??
            visibleGroupedEntries.findLast((entry) => entry.toolSurface !== undefined)?.toolSurface;
          const groupToolIcon =
            primarySourceIcon ??
            visibleGroupedEntries.findLast((entry) => entry.toolIcon !== undefined)?.toolIcon;
          const latestToolEntry = visibleGroupedEntries.findLast(workLogEntryIsToolLike);
          const singleEntry =
            visibleGroupedEntries.length === 1 ? (visibleGroupedEntries[0] ?? null) : null;
          const usesSingleToolCallLabel =
            singleEntry !== null &&
            workLogEntryIsToolLike(singleEntry) &&
            toolGroupAction(singleEntry) !== "edit";
          const summaryToolIcon = usesSingleToolCallLabel
            ? resolveWorkEntryToolPresentation(singleEntry, "completed")?.icon
            : undefined;
          const viewedImagePaths = workGroupViewedImagePaths(visibleGroupedEntries);
          const outputImages = workGroupOutputImages(visibleGroupedEntries);
          const imageNotices = workGroupImageNotices(visibleGroupedEntries);
          if (singleEntry !== null) toolsNamedInRows.add(singleEntry.id);
          nextRows.push({
            kind: "work-toggle",
            id: `work-toggle:${timelineEntry.id}`,
            createdAt: timelineEntry.createdAt,
            runId: timelineEntry.entry.runId ?? null,
            groupId,
            hiddenCount: visibleGroupedEntries.length,
            expanded,
            summary: usesSingleToolCallLabel
              ? singleToolCallLabel(singleEntry)
              : singleEntry !== null && !workLogEntryIsToolLike(singleEntry)
                ? singleEntry.label
                : summarizeToolGroup(visibleGroupedEntries).summary,
            summaryKind,
            ...(groupToolSurface ? { toolSurface: groupToolSurface } : {}),
            ...(groupToolIcon ? { toolIcon: groupToolIcon } : {}),
            ...(summaryToolIcon ? { summaryToolIcon } : {}),
            hasFailure:
              latestToolEntry !== undefined &&
              workEntryDisplayIndicatesToolFailure(latestToolEntry),
            ...(viewedImagePaths.length > 0 ? { viewedImagePaths } : {}),
            ...(outputImages.length > 0 ? { outputImages } : {}),
            ...(imageNotices.length > 0 ? { imageNotices } : {}),
          });
          if (expanded) {
            nextRows.push(
              expandedWorkGroupRow(groupId, timelineEntry.createdAt, visibleGroupedEntries),
            );
          }
        }
      }
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === "proposed-plan") {
      nextRows.push({
        kind: "proposed-plan",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      continue;
    }

    if (timelineEntry.kind === "agent-card") {
      const subsequentUsers: TimelineCardScanMessage[] = [];
      for (let scan = index + 1; scan < timelineEntries.length; scan += 1) {
        const later = timelineEntries[scan];
        if (later?.kind === "message" && later.message.role === "user") {
          subsequentUsers.push({
            text: later.message.text,
            context: later.message.context,
            createdBy: later.message.createdBy,
            scheduledTaskId: later.message.scheduledTaskId,
          });
        }
      }
      const lockedState =
        timelineEntry.card.state === "ready" && timelineEntry.card.card
          ? resolveCardLockedState(
              String(timelineEntry.itemId),
              timelineEntry.card.card,
              subsequentUsers,
            )
          : { locked: false };
      nextRows.push({
        kind: "agent-card",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        sourceThreadId: timelineEntry.sourceThreadId,
        itemId: timelineEntry.itemId,
        card: timelineEntry.card,
        lockedState,
      });
      continue;
    }

    if (timelineEntry.kind === "html-render") {
      nextRows.push({
        kind: "html-render",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        htmlRender: timelineEntry.htmlRender,
      });
      continue;
    }

    if (timelineEntry.kind === "mcp-app") {
      nextRows.push({
        kind: "mcp-app",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        sourceThreadId: timelineEntry.sourceThreadId,
        itemId: timelineEntry.itemId,
        revision: timelineEntry.revision,
        mcpApp: timelineEntry.mcpApp,
      });
      continue;
    }

    if (timelineEntry.kind === "event") {
      const previous = nextRows.at(-1);
      if (
        timelineEntry.projectedItem.item.type === "subagent" &&
        previous?.kind === "event" &&
        previous.projectedItem.item.type === "subagent" &&
        previous.projectedItem.visibility === timelineEntry.projectedItem.visibility &&
        previous.projectedItem.sourceThreadId === timelineEntry.projectedItem.sourceThreadId &&
        previous.projectedItem.item.runId === timelineEntry.projectedItem.item.runId &&
        previous.projectedItem.item.providerTurnId ===
          timelineEntry.projectedItem.item.providerTurnId
      ) {
        nextRows[nextRows.length - 1] = {
          ...previous,
          subagents: [
            ...(previous.subagents ?? [previous.projectedItem]),
            timelineEntry.projectedItem,
          ],
        };
        continue;
      }
      const stop =
        timelineEntry.projectedItem.item.type === "run_interrupt_result" &&
        timelineEntry.projectedItem.item.runId !== null
          ? stops.get(timelineEntry.projectedItem.item.runId)
          : undefined;
      nextRows.push({
        kind: "event",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        projectedItem: timelineEntry.projectedItem,
        ...(stop === undefined ? {} : { stopReason: stop.reason }),
        ...(stop?.forAccountMove ? { stopForAccountMove: true as const } : {}),
      });
      continue;
    }

    // A reply that a message to the waiting agent followed has finished, even
    // while background work (a timer, a monitor) holds its run open.
    const replyEnded =
      timelineEntry.message.runId != null &&
      terminalAssistantMessageIds.has(timelineEntry.message.id) &&
      openReplyIdByRun.get(timelineEntry.message.runId) !== timelineEntry.message.id;
    const assistantResponseStillInProgress =
      timelineEntry.message.role === "assistant" &&
      !replyEnded &&
      runIdIsActiveResponse(timelineEntry.message.runId);

    const durationStart =
      durationStartByMessageId.get(timelineEntry.message.id) ?? timelineEntry.message.createdAt;

    // While the turn is still running, the latest assistant message is only
    // provisionally terminal — withhold the metadata row until the turn
    // settles so commentary doesn't flash timestamps mid-work.
    const showAssistantMeta =
      timelineEntry.message.role === "assistant" &&
      terminalAssistantMessageIds.has(timelineEntry.message.id) &&
      !assistantResponseStillInProgress;

    nextRows.push({
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message: timelineEntry.message,
      ...(timelineEntry.projectedItem === undefined
        ? {}
        : { projectedItem: timelineEntry.projectedItem }),
      durationStart,
      showAssistantMeta,
      showAssistantCopyButton: showAssistantMeta,
      assistantCopyStreaming: timelineEntry.message.streaming || assistantResponseStillInProgress,
      assistantTurnDiffSummary:
        timelineEntry.message.role === "assistant"
          ? turnDiffSummaryByAssistantMessageId.get(timelineEntry.message.id)
          : undefined,
      revertTurnCount:
        timelineEntry.message.role === "user"
          ? revertTurnCountByUserMessageId.get(timelineEntry.message.id)
          : undefined,
    });
  }

  // Until the agent's turn is live, the setup card sits under the send with
  // the working header above it (the header reads "Setting up worktree…" and
  // later swaps its text in place, so nothing moves at the handoff). "Live"
  // means the turn is in the timeline, not just that the server dispatched
  // it: the card must not vanish in the gap between. Once the turn is live
  // the stage list leaves the timeline; a script that is still running is
  // surfaced by the working header itself. A failed or cancelled setup stays
  // under the send so its outcome and actions remain reachable.
  const setupHandedOff =
    input.worktreeSetup !== null &&
    input.worktreeSetup !== undefined &&
    worktreeSetupAgentStarted(input.worktreeSetup) &&
    input.latestRun?.startedAt != null;
  // A finished setup keeps the slot until the turn is live, so the card does
  // not jump above the working header in the gap before the run starts.
  const setupOwnsWorkingSlot =
    !setupHandedOff &&
    (input.worktreeSetup?.phase === "running" || input.worktreeSetup?.phase === "done");
  if (input.worktreeSetup && (!setupHandedOff || input.worktreeSetup.phase !== "running")) {
    const reason = input.worktreeSetup.phase === "failed" ? input.worktreeSetup.error : null;
    const setupRow = {
      kind: "worktree-setup",
      id: WORKTREE_SETUP_ROW_ID,
      createdAt: input.worktreeSetup.startedAt,
      snapshot: input.worktreeSetup,
      embedded: setupHandedOff,
      reasonBelow:
        reason !== null &&
        timelineEntries.some((entry) => {
          const item = entry.kind === "work" ? entry.entry.projectedItem?.item : undefined;
          return item?.type === "error" && item.failure.message === reason;
        }),
    } as const;
    const firstUserRowIndex = nextRows.findIndex(
      (row) => row.kind === "message" && row.message.role === "user",
    );
    // While the setup runs, the working header leads the card in the same
    // slot it keeps once the agent's own turn takes over. The main pass may
    // already have placed that header (a bootstrap counts as working).
    const workingRowIndex = setupOwnsWorkingSlot
      ? nextRows.findIndex((row) => row.kind === "working")
      : -1;
    if (workingRowIndex >= 0) {
      nextRows.splice(workingRowIndex + 1, 0, setupRow);
    } else {
      const insertAt = firstUserRowIndex >= 0 ? firstUserRowIndex + 1 : nextRows.length;
      nextRows.splice(
        insertAt,
        0,
        ...(setupOwnsWorkingSlot
          ? [
              {
                kind: "working",
                id: "working-indicator-row",
                createdAt: input.worktreeSetup.startedAt,
              } as const,
              setupRow,
            ]
          : [setupRow]),
      );
    }
  }

  // A setup that owns the working slot sits under it and shows no activity
  // row of its own; every other state gets the usual tail.
  const hasWorkingRow = nextRows.some((row) => row.kind === "working");
  if (input.isWorking && !hasWorkingRow && activeTurnHeaderIndex === timelineEntries.length) {
    appendWorkingRow();
  }
  const showsActivityTail = input.isWorking && !setupOwnsWorkingSlot && !hasActiveCompaction;
  if (showsActivityTail && runningTool !== undefined && !carriesRunningTool) {
    // A tool higher in the transcript can keep running after newer output.
    // In that case the tail still needs a live row.
    const runningToolShown =
      toolsNamedInRows.has(runningTool.entry.id) ||
      nextRows.some(
        (row) =>
          (row.kind === "work-live" && row.entry.id === runningTool.entry.id) ||
          (row.kind === "work" &&
            row.groupedEntries.some((entry) => entry.id === runningTool.entry.id)),
      );
    if (!runningToolShown || !hasTailActivityRow) {
      nextRows.push({
        kind: "thinking",
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: input.activeTurnStartedAt ?? null,
        ...(runningToolShown ? {} : { runningTool: runningTool.entry }),
      });
    }
  } else if (showsActivityTail && (!hasTailActivityRow || latestToolFailed)) {
    // A failed latest tool hands the row back to thinking, but its group
    // stays reachable through the same disclosure the live row offers.
    const failedGroupAnchor = latestToolFailed ? activeWorkAnchor : undefined;
    if (failedGroupAnchor) {
      const groupId = workGroupId(
        failedGroupAnchor.id,
        activeToolEntries,
        input.expandedWorkGroupIds,
      );
      const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
      nextRows.push({
        kind: "thinking",
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: input.activeTurnStartedAt ?? null,
        groupId,
        expanded,
      });
      if (expanded) {
        nextRows.push(
          expandedWorkGroupRow(
            groupId,
            failedGroupAnchor.createdAt,
            visibleActiveToolEntries.map((entry) => entry.entry),
          ),
        );
      }
    } else {
      const above = nextRows[nextRows.length - 1];
      const writing =
        above?.kind === "message" && above.message.role === "assistant" && above.message.streaming;
      nextRows.push({
        kind: "thinking",
        id: LIVE_ACTIVITY_ROW_ID,
        createdAt: input.activeTurnStartedAt ?? null,
        ...(writing ? { writing: true as const } : {}),
      });
    }
  }

  const result = attachTrailingToolGroupsToAssistant(
    attachCreatedThreadSummaries(nextRows, timelineEntries),
  );
  return result.map((row, index) => {
    const next = result[index + 1];
    // The last line of a live turn swaps between "Thinking" and a running command. Both end flush,
    // or the swap changes the row's height and everything above it moves.
    const isLiveEnd = next === undefined && row.id === LIVE_ACTIVITY_ROW_ID;
    if (timelineRowIsWorkLog(row) && (isLiveEnd || timelineRowIsWorkLog(next))) {
      return { ...row, continuesWorkLog: true };
    }
    if (
      ((row.kind === "message" && row.message.role === "assistant" && !row.showAssistantMeta) ||
        (row.kind === "event" && row.projectedItem.item.type === "run_interrupt_result")) &&
      rowIsUserBubble(next)
    ) {
      return { ...row, beforeUserBubble: true as const };
    }
    return row;
  });
}

/** Images a group's tools viewed, once each in call order; failed reads have none to show. */
export function workGroupViewedImagePaths(entries: ReadonlyArray<WorkLogEntry>): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    if (workEntryDisplayIndicatesToolFailure(entry)) continue;
    const path = workEntryViewedImagePath(entry);
    if (path !== null && !isChatAttachmentImagePath(path)) paths.add(path);
  }
  return [...paths];
}

/** Generated-image markers carry asset identities without carrying image bytes. */
export function workGroupOutputImages(entries: ReadonlyArray<WorkLogEntry>) {
  return entries.flatMap((entry) => {
    const item = entry.projectedItem?.item;
    if (
      item?.type !== "dynamic_tool" ||
      item.toolName !== "image_gen" ||
      item.status !== "completed" ||
      entry.viewedImagePath
    )
      return [];
    return toolOutputImages(item.output).flatMap((image, index) =>
      image.unavailable
        ? []
        : [
            {
              _tag: "tool-output-image" as const,
              threadId: item.threadId,
              itemId: item.id,
              index,
            },
          ],
    );
  });
}

export function workGroupImageNotices(entries: ReadonlyArray<WorkLogEntry>): string[] {
  return [
    ...new Set(
      entries.flatMap((entry) => {
        const item = entry.projectedItem?.item;
        return item?.type === "dynamic_tool" &&
          item.toolName === "image_gen" &&
          item.title?.startsWith("Generated image: ")
          ? [item.title]
          : [];
      }),
    ),
  ];
}

function sameStrings(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

/** Adjacent work stays one visual list even when virtualization splits its groups. */
function timelineRowIsWorkLog(row: MessagesTimelineRow | undefined): boolean {
  return (
    row !== undefined &&
    (row.kind === "work" ||
      row.kind === "work-toggle" ||
      row.kind === "work-live" ||
      row.kind === "thinking")
  );
}

// Keep created chats below the final answer even when the work that created them folds away.
// A run held open by background work can hold several replies; each keeps the chats of its own part.
function attachCreatedThreadSummaries(
  rows: MessagesTimelineRow[],
  timelineEntries: ReadonlyArray<TimelineEntry>,
): MessagesTimelineRow[] {
  const replyEnds = new Set<MessageId>();
  const collapsedRuns = new Set<RunId>();
  for (const row of rows) {
    if (row.kind === "message" && row.showAssistantMeta && row.message.runId) {
      replyEnds.add(row.message.id);
    }
    if (row.kind === "turn-fold" && !row.expanded) collapsedRuns.add(row.runId);
  }
  type CreatedChatRow = Extract<MessagesTimelineRow, { kind: "event" }>;
  const createdByReply = new Map<MessageId, CreatedChatRow[]>();
  const pendingByRun = new Map<RunId, CreatedChatRow[]>();
  const replyByRun = new Map<RunId, MessageId>();
  const attached = new Set<string>();
  const createdAfterReply = new Set<string>();
  const attachPending = (runId: RunId, replyId: MessageId) => {
    const pending = pendingByRun.get(runId);
    if (pending === undefined) return;
    pendingByRun.delete(runId);
    createdByReply.set(replyId, [...(createdByReply.get(replyId) ?? []), ...pending]);
    for (const row of pending) attached.add(row.id);
  };
  const endReplyPart = (runId: RunId) => {
    const replyId = replyByRun.get(runId);
    if (replyId === undefined) return;
    replyByRun.delete(runId);
    for (const row of pendingByRun.get(runId) ?? []) createdAfterReply.add(row.id);
    attachPending(runId, replyId);
  };
  for (const entry of timelineEntries) {
    if (entry.kind === "message") {
      const { message } = entry;
      if (!message.runId) continue;
      if (message.role === "user" && message.agentWasWaiting === true) endReplyPart(message.runId);
      if (replyEnds.has(message.id)) {
        attachPending(message.runId, message.id);
        replyByRun.set(message.runId, message.id);
      }
      continue;
    }
    const projectedItem =
      entry.kind === "work"
        ? entry.entry.projectedItem
        : entry.kind === "event"
          ? entry.projectedItem
          : undefined;
    if (projectedItem?.item.type === "thread_created" && projectedItem.item.runId) {
      const { runId } = projectedItem.item;
      const pending = pendingByRun.get(runId) ?? [];
      pending.push({ kind: "event", id: entry.id, createdAt: entry.createdAt, projectedItem });
      pendingByRun.set(runId, pending);
    }
  }
  for (const runId of replyByRun.keys()) endReplyPart(runId);
  return rows.flatMap((row): MessagesTimelineRow[] => {
    if (row.kind === "event" && row.projectedItem.item.type === "thread_created") {
      const runId = row.projectedItem.item.runId;
      if (attached.has(row.id) && (collapsedRuns.has(runId!) || createdAfterReply.has(row.id)))
        return [];
    }
    if (row.kind === "message" && replyEnds.has(row.message.id)) {
      return [
        row,
        ...(createdByReply.get(row.message.id) ?? []).map((entry) => ({
          ...entry,
          id: `summary:${entry.id}`,
          resourceSummary: true,
        })),
      ];
    }
    return [row];
  });
}

const WORKTREE_SETUP_ROW_ID = "worktree-setup-row";

type MessagesTimelineRowsInput = Parameters<typeof deriveMessagesTimelineRows>[0];

export interface MessagesTimelineRowsProjection {
  readonly boundary?: ActiveTurnBoundary | undefined;
  readonly input: MessagesTimelineRowsInput;
  readonly rows: MessagesTimelineRow[];
}

/**
 * The turn fold that holds an entry, keyed as `expandedRunIds` expects. Runless
 * (imported V1) turns fold under a synthetic key, so the entry's own run id is
 * not enough to open them.
 */
export function timelineEntryTurnFoldRunId(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "runs"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "botChat"
  >,
  entryId: string,
): RunId | null {
  return timelineTurnFoldRunIdsByEntryId(input).get(entryId) ?? null;
}

const settledFindTarget = new WeakMap<
  ActiveTurnBoundary,
  {
    entryId: string;
    runId: RunId | null;
    attemptId: RunAttemptId | undefined;
  }
>();

/** A message or plan never hides in a turn fold. A subagent can, including under
 * a synthetic run key in imported history. Only resolve the selected entry. */
export function timelineFindTarget(
  { input, boundary }: MessagesTimelineRowsProjection,
  entryId: string,
) {
  const previous = boundary && settledFindTarget.get(boundary);
  if (previous?.entryId === entryId) return previous;
  const index = input.timelineEntries.findIndex((entry) => entry.id === entryId);
  const entry = input.timelineEntries[index];
  if (!entry) return;
  const settled = boundary && index < boundary.entryIndex;
  const target = {
    entryId,
    attemptId: entry.attempt?.id,
    runId:
      entry.kind === "work" || entry.kind === "event"
        ? timelineEntryTurnFoldRunId(
            boundary && !settled
              ? { ...input, timelineEntries: input.timelineEntries.slice(boundary.entryIndex) }
              : input,
            entryId,
          )
        : null,
  };
  if (settled) settledFindTarget.set(boundary, target);
  return target;
}

/** Every folded entry's fold key, computed once for callers that check many entries. */
export function timelineTurnFoldRunIdsByEntryId(
  input: Pick<
    MessagesTimelineRowsInput,
    | "timelineEntries"
    | "latestRun"
    | "runs"
    | "isWorking"
    | "runlessWorkActive"
    | "runningRunId"
    | "botChat"
  >,
): ReadonlyMap<string, RunId> {
  const byEntryId = new Map<string, RunId>();
  for (const fold of deriveTimelineTurnFolds(input).values()) {
    for (const entryId of fold.hiddenEntryIds) byEntryId.set(entryId, fold.runId);
  }
  return byEntryId;
}

export type TimelineJumpStep =
  | { readonly kind: "expand-run"; readonly runId: RunId }
  | { readonly kind: "expand-attempt"; readonly attemptId: RunAttemptId }
  | { readonly kind: "expand-work"; readonly groupId: string }
  | { readonly kind: "scroll"; readonly rowIndex: number; readonly rowId: string };

/**
 * What still has to open before the chat can scroll to `item`, one step at a time, or the row to
 * scroll to. Null while nothing in the timeline shows it. `foldRunIds` is what
 * `timelineTurnFoldRunIdsByEntryId` returns, read only once the item is found.
 */
export function timelineJumpStep(input: {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly item: TimelineJumpTarget;
  readonly foldRunIds: () => ReadonlyMap<string, RunId>;
}): TimelineJumpStep | null {
  const { entries, rows, item } = input;
  const entryIndex = entries.findIndex((entry) => {
    if (entry.kind === "message" || entry.kind === "event")
      return matchesTimelineJump(entry.projectedItem, item);
    if (entry.kind === "work") return matchesTimelineJump(entry.entry.projectedItem, item);
    // Pages and apps carry no projected item, only its id.
    return entry.id === item.sourceItemId;
  });
  const entry = entries[entryIndex];
  if (entry === undefined) return null;
  const foldRunId = input.foldRunIds().get(entry.id);
  if (
    foldRunId !== undefined &&
    rows.some((row) => row.kind === "turn-fold" && row.runId === foldRunId && !row.expanded)
  ) {
    return { kind: "expand-run", runId: foldRunId };
  }
  const attemptId = entry.kind === "message" ? undefined : entry.attempt?.id;
  if (
    attemptId !== undefined &&
    rows.some((row) => row.kind === "attempt-fold" && row.attemptId === attemptId && !row.expanded)
  ) {
    return { kind: "expand-attempt", attemptId };
  }
  const rowIndex = rows.findIndex(
    (row) =>
      row.id === entry.id ||
      (row.kind === "work" &&
        row.groupedEntries.some((work) => matchesTimelineJump(work.projectedItem, item))),
  );
  if (rowIndex >= 0) return { kind: "scroll", rowIndex, rowId: rows[rowIndex]!.id };
  // A closed group is named after its first call, which blank text can separate from this one.
  for (let index = entryIndex; index >= 0; index -= 1) {
    const candidate = entries[index]!;
    if (candidate.kind !== "work" && !isBlankAssistantMessage(candidate)) break;
    const groupId = `work-group:${candidate.id}`;
    const groupIndex = rows.findIndex(
      (row) =>
        (row.kind === "work-toggle" || row.kind === "work-live" || row.kind === "thinking") &&
        row.groupId === groupId,
    );
    const group = rows[groupIndex];
    if (group === undefined || !("expanded" in group)) continue;
    return group.expanded
      ? { kind: "scroll", rowIndex: groupIndex, rowId: group.id }
      : { kind: "expand-work", groupId };
  }
  return null;
}

function sameCheckpointSummaries(
  previous: MessagesTimelineRowsInput["turnDiffSummaries"],
  next: MessagesTimelineRowsInput["turnDiffSummaries"],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (const [index, summary] of previous.entries()) {
    if (!shallow(summary, next[index])) return false;
  }
  return true;
}

function sameWorkMetadata(
  previous: WorkLogEntry,
  next: WorkLogEntry,
  ignoreToolData = false,
): boolean {
  const {
    detail: _previousDetail,
    projectedItem: _previousItem,
    structuredPayload: _previousPayload,
    toolData: previousToolData,
    ...previousMetadata
  } = previous;
  const {
    detail: _nextDetail,
    projectedItem: _nextItem,
    structuredPayload: _nextPayload,
    toolData: nextToolData,
    ...nextMetadata
  } = next;
  return (
    Equal.equals(previousMetadata, nextMetadata) &&
    (ignoreToolData || Equal.equals(previousToolData, nextToolData))
  );
}

// Output-only updates to a running command or dynamic tool cannot change its identity or
// execution state. Other tool transitions still use the full projection.
function isRunningToolOutputUpdate(
  previous: OrchestrationV2ProjectedTurnItem,
  next: OrchestrationV2ProjectedTurnItem,
): boolean {
  const { item: before, ...beforeSource } = previous;
  const { item: after, ...afterSource } = next;
  if (
    (before.type !== "dynamic_tool" && before.type !== "command_execution") ||
    after.type !== before.type ||
    before.status !== "running" ||
    after.status !== "running" ||
    !shallow(beforeSource, afterSource)
  )
    return false;
  const { output: _beforeOutput, updatedAt: _beforeUpdatedAt, ...beforeMetadata } = before;
  const { output: _afterOutput, updatedAt: _afterUpdatedAt, ...afterMetadata } = after;
  return Equal.equals(beforeMetadata, afterMetadata);
}

/** Progress and result updates keep a card's group, delegation match and fold membership. */
function isSubagentCardContentUpdate(
  previous: Extract<TimelineEntry, { kind: "event" }>,
  next: Extract<TimelineEntry, { kind: "event" }>,
): boolean {
  const before = previous.projectedItem.item;
  const after = next.projectedItem.item;
  return (
    before.type === "subagent" &&
    after.type === "subagent" &&
    previous.id === next.id &&
    previous.createdAt === next.createdAt &&
    previous.attempt === next.attempt &&
    before.runId === after.runId &&
    before.providerTurnId === after.providerTurnId &&
    before.origin === after.origin &&
    before.subagentId === after.subagentId &&
    before.childThreadId === after.childThreadId &&
    isLiveSubagentTurnItem(before) === isLiveSubagentTurnItem(after)
  );
}

function replaceStreamingContentRows(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection,
): MessagesTimelineRow[] | null {
  const {
    timelineEntries: previousEntries,
    latestRun: previousRun,
    turnDiffSummaries: previousCheckpoints,
    expandedRunIds: previousExpandedRuns,
    expandedAttemptIds: previousExpandedAttempts,
    expandedWorkGroupIds: previousExpandedGroups,
    ...previousContext
  } = previous.input;
  const {
    timelineEntries,
    latestRun,
    turnDiffSummaries,
    expandedRunIds,
    expandedAttemptIds,
    expandedWorkGroupIds,
    ...context
  } = input;
  // V2 shell and checkpoint selectors produce fresh summaries for each event.
  // Equivalent summaries must not invalidate a text-only projection.
  if (
    timelineEntries.length !== previousEntries.length ||
    !shallow(previousContext, context) ||
    !shallow(previousRun, latestRun) ||
    !shallow(previousExpandedRuns, expandedRunIds) ||
    !shallow(previousExpandedAttempts, expandedAttemptIds) ||
    !shallow(previousExpandedGroups, expandedWorkGroupIds) ||
    !sameCheckpointSummaries(previousCheckpoints, turnDiffSummaries)
  ) {
    return null;
  }
  const replacements = new Map<ChatMessage, Extract<TimelineEntry, { kind: "message" }>>();
  const workUpdates = new Map<OrchestrationV2ProjectedTurnItem, WorkLogEntry>();
  const cardUpdates = new Map<OrchestrationV2ProjectedTurnItem, OrchestrationV2ProjectedTurnItem>();
  const runningTools = new Set<OrchestrationV2ProjectedTurnItem>();
  for (const [index, entry] of timelineEntries.entries()) {
    const previousEntry = previousEntries[index]!;
    if (entry === previousEntry) continue;
    if (
      entry.kind === "event" &&
      previousEntry.kind === "event" &&
      isSubagentCardContentUpdate(previousEntry, entry)
    ) {
      cardUpdates.set(previousEntry.projectedItem, entry.projectedItem);
      continue;
    }
    if (
      entry.kind === "work" &&
      previousEntry.kind === "work" &&
      entry.id === previousEntry.id &&
      entry.createdAt === previousEntry.createdAt &&
      entry.attempt === previousEntry.attempt &&
      entry.entry.projectedItem !== undefined &&
      previousEntry.entry.projectedItem !== undefined &&
      entry.entry.structuredPayload === entry.entry.projectedItem.item &&
      previousEntry.entry.structuredPayload === previousEntry.entry.projectedItem.item &&
      ((entry.entry.projectedItem.item.type === "reasoning" &&
        isStreamingTurnItemTextUpdate(
          previousEntry.entry.projectedItem,
          entry.entry.projectedItem,
        ) &&
        sameWorkMetadata(previousEntry.entry, entry.entry)) ||
        (isRunningToolOutputUpdate(previousEntry.entry.projectedItem, entry.entry.projectedItem) &&
          sameWorkMetadata(previousEntry.entry, entry.entry, true))) &&
      workEntryViewedImagePath(previousEntry.entry) === workEntryViewedImagePath(entry.entry) &&
      workEntryIsVisibleInGroup(previousEntry.entry, true) ===
        workEntryIsVisibleInGroup(entry.entry, true) &&
      workEntryIsVisibleInGroup(previousEntry.entry) === workEntryIsVisibleInGroup(entry.entry) &&
      workEntryDisplayIndicatesToolFailure(previousEntry.entry) ===
        workEntryDisplayIndicatesToolFailure(entry.entry)
    ) {
      workUpdates.set(previousEntry.entry.projectedItem, entry.entry);
      if (entry.entry.projectedItem.item.type !== "reasoning") {
        runningTools.add(previousEntry.entry.projectedItem);
      }
      continue;
    }
    if (
      entry.kind !== "message" ||
      previousEntry.kind !== "message" ||
      entry.id !== previousEntry.id ||
      entry.createdAt !== previousEntry.createdAt ||
      entry.attempt !== previousEntry.attempt
    ) {
      return null;
    }
    if (
      entry.projectedItem !== previousEntry.projectedItem &&
      (entry.projectedItem === undefined ||
        previousEntry.projectedItem === undefined ||
        !isStreamingTurnItemTextUpdate(previousEntry.projectedItem, entry.projectedItem))
    ) {
      return null;
    }
    if (
      entry.message === previousEntry.message &&
      entry.projectedItem === previousEntry.projectedItem
    )
      continue;
    if (!isStreamingMessageTextUpdate(previousEntry.message, entry.message)) return null;
    // A text chunk can introduce or remove a visible row and regroup tools.
    if (isBlankAssistantMessage(previousEntry) !== isBlankAssistantMessage(entry)) return null;
    replacements.set(previousEntry.message, entry);
  }
  // Only live groups can be updated without recomputing their summary and
  // viewed-image strip. Closed or folded groups use the canonical projection.
  if (runningTools.size > 0) {
    for (const tool of runningTools) {
      const live = previous.rows.find(
        (row) =>
          row.kind === "work-live" &&
          row.groupedEntries.some((entry) => entry.projectedItem === tool),
      );
      if (
        live === undefined ||
        live.kind !== "work-live" ||
        previous.rows.some((row) => row.kind === "work-toggle" && row.groupId === live.groupId)
      ) {
        return null;
      }
    }
  }
  if (replacements.size === 0 && workUpdates.size === 0 && cardUpdates.size === 0)
    return previous.rows;
  const replaceWorkEntry = (entry: WorkLogEntry): WorkLogEntry => {
    const next =
      entry.projectedItem === undefined ? undefined : workUpdates.get(entry.projectedItem);
    if (next === undefined) return entry;
    // Subsequent activity may have settled this thought locally even though
    // the provider keeps streaming it. Preserve that presentation decision.
    if (next.toolLifecycleStatus === entry.toolLifecycleStatus) return next;
    const { toolLifecycleStatus: _status, ...withoutStatus } = next;
    return entry.toolLifecycleStatus === undefined
      ? withoutStatus
      : { ...next, toolLifecycleStatus: entry.toolLifecycleStatus };
  };
  return previous.rows.map((row) => {
    if (
      cardUpdates.size > 0 &&
      row.kind === "event" &&
      row.projectedItem.item.type === "subagent"
    ) {
      const projectedItem = cardUpdates.get(row.projectedItem) ?? row.projectedItem;
      if (
        projectedItem === row.projectedItem &&
        !row.subagents?.some((item) => cardUpdates.has(item))
      )
        return row;
      return {
        ...row,
        projectedItem,
        ...(row.subagents === undefined
          ? {}
          : { subagents: row.subagents.map((item) => cardUpdates.get(item) ?? item) }),
      };
    }
    if (workUpdates.size > 0 && (row.kind === "work" || row.kind === "work-live")) {
      const groupedEntries = row.groupedEntries.map(replaceWorkEntry);
      if (groupedEntries.every((entry, index) => entry === row.groupedEntries[index])) return row;
      return row.kind === "work"
        ? {
            ...row,
            groupedEntries,
            ...(row.displayLabel !== undefined &&
            groupedEntries.length === 1 &&
            groupedEntries[0]!.itemType === "reasoning"
              ? { displayLabel: singleToolCallLabel(groupedEntries[0]!) }
              : {}),
          }
        : {
            ...row,
            groupedEntries,
            entry: replaceWorkEntry(row.entry),
            ...(row.thought === undefined ? {} : { thought: replaceWorkEntry(row.thought) }),
          };
    }
    if (row.kind !== "message" && row.kind !== "assistant-meta") return row;
    const entry = replacements.get(row.message);
    return entry
      ? {
          ...row,
          message: entry.message,
          ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
        }
      : row;
  });
}

interface ActiveTurnBoundary {
  readonly runId: RunId;
  readonly settledRuns: ReadonlySet<RunId>;
  readonly entryIndex: number;
  readonly rowIndex: number;
  readonly hasCards: boolean;
  readonly hasDelegations: boolean;
  readonly hasSubagents: boolean;
  readonly hasSecrets: boolean;
  readonly hasNotifications: boolean;
}

function entryRun(entry: TimelineEntry) {
  if (entry.kind === "message") return entry.message.runId;
  if (entry.kind === "event") return entry.projectedItem.item.runId;
  if (entry.kind === "agent-card") return entry.runId;
  return timelineEntryRunId(entry);
}

function isDelegation(entry: TimelineEntry) {
  const tool = timelineEntryToolName(entry);
  return tool !== null && resolveT3McpToolDefinition(tool)?.summaryAction === "delegate";
}

// A user prompt resets duration, grouping, response and fold boundaries.
// A handoff can precede the new prompt. In that case include the previous
// response in the tail so all rows of the new run stay together.
function activeTurnBoundary(
  input: MessagesTimelineRowsInput,
  rows: readonly MessagesTimelineRow[],
): ActiveTurnBoundary | undefined {
  const runId = input.runningRunId ?? input.latestRun?.runId;
  if (
    !runId ||
    input.runlessWorkActive ||
    input.worktreeSetup ||
    (input.latestRun && input.latestRun.runId !== runId)
  )
    return;
  const entries = input.timelineEntries;
  let entryIndex = entries.findIndex((entry) => entryRun(entry) === runId);
  while (entryIndex > 0) {
    const candidate = entries[entryIndex]!;
    if (candidate.kind === "message" && timelineEntryStartsResponse(candidate)) break;
    entryIndex--;
  }
  if (entryIndex <= 0) return;
  const prompt = entries[entryIndex]!;
  const rowIndex = rows.findLastIndex((row) => row.kind === "message" && row.id === prompt.id);
  if (rowIndex <= 0) return;

  const settledRuns = new Set<RunId>();
  let hasCards = false,
    hasDelegations = false,
    hasSubagents = false,
    hasSecrets = false,
    hasNotifications = false;
  for (let index = 0; index < entryIndex; index++) {
    const entry = entries[index]!;
    const id = entryRun(entry);
    if (id != null) settledRuns.add(id);
    else if (timelineEntryStartsResponse(entry)) settledRuns.add(RunId.make(`runless:${entry.id}`));
    if (entry.attempt) settledRuns.add(entry.attempt.runId);
    hasCards ||= entry.kind === "agent-card";
    hasDelegations ||= isDelegation(entry);
    hasSubagents ||= entry.kind === "event" && entry.projectedItem.item.type === "subagent";
    hasSecrets ||= entry.kind === "event" && entry.projectedItem.item.type === "secret_request";
    hasNotifications ||= entry.kind === "work" && entry.entry.itemType === "notification";
  }
  const boundary = {
    runId,
    settledRuns,
    entryIndex,
    rowIndex,
    hasCards,
    hasDelegations,
    hasSubagents,
    hasSecrets,
    hasNotifications,
  };
  return independentTurn(entries, boundary) ? boundary : undefined;
}

// A card can match an answer or a delegation in a different run. Rebuild
// both sides together whenever a match could cross the split.
function independentTurn(entries: readonly TimelineEntry[], boundary: ActiveTurnBoundary) {
  for (let i = boundary.entryIndex; i < entries.length; i++) {
    const entry = entries[i]!;
    const id = entryRun(entry);
    if (
      (id != null && boundary.settledRuns.has(id)) ||
      (entry.attempt && boundary.settledRuns.has(entry.attempt.runId))
    )
      return false;
    if (
      entry.kind === "message" &&
      entry.message.role === "user" &&
      i > boundary.entryIndex &&
      boundary.hasCards
    )
      return false;
    if (
      entry.kind === "work" &&
      ((boundary.hasSecrets && entry.entry.itemType === "notification") ||
        (boundary.hasSubagents && isDelegation(entry)))
    )
      return false;
    if (
      entry.kind === "event" &&
      ((boundary.hasDelegations && entry.projectedItem.item.type === "subagent") ||
        (boundary.hasNotifications && entry.projectedItem.item.type === "secret_request"))
    )
      return false;
  }
  return true;
}

// A finishing run changes status and gains a checkpoint. Those changes belong
// to the tail unless they also relabel a stopped turn or revise older history.
function sameSettledTurns(
  before: MessagesTimelineRowsInput,
  next: MessagesTimelineRowsInput,
  settled: ReadonlySet<RunId>,
) {
  if (
    next.runlessWorkActive ||
    next.worktreeSetup ||
    (next.latestRun && settled.has(next.latestRun.runId)) ||
    (next.runningRunId && settled.has(next.runningRunId)) ||
    next.supportsConversationRollback !== before.supportsConversationRollback ||
    next.botChat !== before.botChat ||
    next.historyWindows !== before.historyWindows ||
    !shallow(before.expandedRunIds, next.expandedRunIds) ||
    !shallow(before.expandedAttemptIds, next.expandedAttemptIds) ||
    !shallow(before.expandedWorkGroupIds, next.expandedWorkGroupIds)
  )
    return false;
  if (before.runs !== next.runs) {
    const affectsHistory = (run: TimelineRunTiming) =>
      settled.has(run.id) ||
      (run.restartContinuationOfRunId != null && settled.has(run.restartContinuationOfRunId));
    if (!Equal.equals(before.runs?.filter(affectsHistory), next.runs?.filter(affectsHistory)))
      return false;
  }
  if (before.turnDiffSummaries === next.turnDiffSummaries) return true;
  const historical = (summary: TurnDiffSummary) => settled.has(summary.runId);
  return sameCheckpointSummaries(
    before.turnDiffSummaries.filter(historical),
    next.turnDiffSummaries.filter(historical),
  );
}

function projectActiveTurn(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection,
  boundary: ActiveTurnBoundary,
) {
  const { timelineEntries } = input;
  const before = previous.input.timelineEntries;
  const { entryIndex, rowIndex } = boundary;
  // Starting or closing the attempt changes the prompt's wrapper. The
  // message itself still starts this turn and gives older cards the same answer.
  const prompt = timelineEntries[entryIndex];
  const prior = before[entryIndex];
  if (
    prompt?.kind !== "message" ||
    prior?.kind !== "message" ||
    prompt.message !== prior.message ||
    !sameSettledTurns(previous.input, input, boundary.settledRuns) ||
    !independentTurn(timelineEntries, boundary)
  )
    return;
  if (before !== timelineEntries) {
    for (let i = 0; i < entryIndex; i++) if (before[i] !== timelineEntries[i]) return;
  }
  const tail =
    input.historyWindows === undefined
      ? { ...input, timelineEntries: timelineEntries.slice(entryIndex) }
      : { ...input, timelineEntries: timelineEntries.slice(entryIndex), historyWindows: undefined };
  const previousTail =
    previous.input.historyWindows === undefined
      ? { ...previous.input, timelineEntries: before.slice(entryIndex) }
      : {
          ...previous.input,
          timelineEntries: before.slice(entryIndex),
          historyWindows: undefined,
        };
  const rows =
    replaceStreamingContentRows(tail, {
      input: previousTail,
      rows: previous.rows.slice(rowIndex),
    }) ?? deriveMessagesTimelineRows(tail);
  return previous.rows.slice(0, rowIndex).concat(rows);
}

/** Keep one projection per timeline. Rebuild the current turn with the same rules as history. */
export function deriveMessagesTimelineRowsWithState(
  input: MessagesTimelineRowsInput,
  previous: MessagesTimelineRowsProjection | null = null,
): MessagesTimelineRowsProjection {
  if (previous?.boundary) {
    const rows = projectActiveTurn(input, previous, previous.boundary);
    if (rows) {
      // Advance the split as the next prompt arrives, so the tail stays one turn long.
      const latest = input.runningRunId ?? input.latestRun?.runId;
      const boundary =
        latest && latest !== previous.boundary.runId
          ? (activeTurnBoundary(input, rows) ?? previous.boundary)
          : previous.boundary;
      return { input, rows, boundary };
    }
  }
  const rows =
    (previous === null ? null : replaceStreamingContentRows(input, previous)) ??
    deriveMessagesTimelineRows(input);
  return { input, rows, boundary: activeTurnBoundary(input, rows) };
}

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const next = new Map<string, MessagesTimelineRow>();
  let anyChanged = rows.length !== previous.byId.size;

  const result = rows.map((row, index) => {
    const prevRow = previous.byId.get(row.id);
    const nextRow = prevRow && isRowUnchanged(prevRow, row) ? prevRow : row;
    next.set(row.id, nextRow);
    if (!anyChanged && previous.result[index] !== nextRow) {
      anyChanged = true;
    }
    return nextRow;
  });

  return anyChanged ? { byId: next, result } : previous;
}

/** Shallow field comparison per row variant — avoids deep equality cost. */
function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (
    a.kind !== b.kind ||
    a.id !== b.id ||
    a.continuesWorkLog !== b.continuesWorkLog ||
    a.dayDivider !== b.dayDivider ||
    a.unreadDivider !== b.unreadDivider ||
    a.groupedMessage !== b.groupedMessage ||
    a.startsAgentGroup !== b.startsAgentGroup
  )
    return false;

  switch (a.kind) {
    case "steer-reply": {
      const br = b as typeof a;
      return (
        a.live === br.live &&
        a.reply.steer === br.reply.steer &&
        Equal.equals(a.reply.items, br.reply.items)
      );
    }
    case "working":
      return a.createdAt === (b as typeof a).createdAt && a.leaving === (b as typeof a).leaving;
    case "thinking": {
      const bt = b as typeof a;
      return (
        a.createdAt === bt.createdAt &&
        a.groupId === bt.groupId &&
        a.expanded === bt.expanded &&
        a.writing === bt.writing &&
        a.runningTool === bt.runningTool
      );
    }
    case "worktree-setup": {
      const bs = b as typeof a;
      return (
        a.snapshot === bs.snapshot && a.embedded === bs.embedded && a.reasonBelow === bs.reasonBelow
      );
    }

    case "assistant-meta": {
      const bm = b as typeof a;
      return (
        a.createdAt === bm.createdAt &&
        a.projectedItem === bm.projectedItem &&
        a.message === bm.message &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming
      );
    }

    case "turn-fold": {
      const bf = b as typeof a;
      return (
        a.createdAt === bf.createdAt &&
        a.label === bf.label &&
        a.expanded === bf.expanded &&
        a.hidesWork === bf.hidesWork
      );
    }

    case "attempt-fold": {
      const bf = b as typeof a;
      return a.createdAt === bf.createdAt && a.label === bf.label && a.expanded === bf.expanded;
    }

    case "context-compaction": {
      const bc = b as typeof a;
      return (
        a.createdAt === bc.createdAt &&
        a.label === bc.label &&
        a.active === bc.active &&
        a.summary === bc.summary
      );
    }

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "agent-card": {
      const ba = b as typeof a;
      return (
        a.createdAt === ba.createdAt &&
        a.itemId === ba.itemId &&
        cardPresentationsEqual(a.card, ba.card) &&
        JSON.stringify(a.lockedState) === JSON.stringify(ba.lockedState)
      );
    }

    case "html-render": {
      // Entries rebuild on any tool update; an equal page must keep its mounted frame.
      const bh = b as typeof a;
      return a.createdAt === bh.createdAt && htmlRenderReferencesEqual(a.htmlRender, bh.htmlRender);
    }

    case "mcp-app": {
      // Same reason: an equal app keeps its live frame and its state.
      const bm = b as typeof a;
      return (
        a.createdAt === bm.createdAt &&
        a.revision === bm.revision &&
        mcpAppReferencesEqual(a.mcpApp, bm.mcpApp)
      );
    }

    case "event":
      return (
        a.projectedItem === (b as typeof a).projectedItem &&
        a.resourceSummary === (b as typeof a).resourceSummary &&
        a.stopReason === (b as typeof a).stopReason &&
        a.stopForAccountMove === (b as typeof a).stopForAccountMove &&
        a.beforeUserBubble === (b as typeof a).beforeUserBubble &&
        Equal.equals(a.subagents, (b as typeof a).subagents)
      );

    case "work": {
      const bw = b as typeof a;
      return (
        a.isExpandedToolGroup === bw.isExpandedToolGroup &&
        a.displayLabel === bw.displayLabel &&
        Equal.equals(a.groupedEntries, bw.groupedEntries)
      );
    }

    case "work-live": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.groupId === bw.groupId &&
        a.expanded === bw.expanded &&
        a.active === bw.active &&
        a.shimmer === bw.shimmer &&
        Equal.equals(a.entry, bw.entry) &&
        Equal.equals(a.groupedEntries, bw.groupedEntries) &&
        Equal.equals(a.thought, bw.thought)
      );
    }

    case "work-toggle": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.runId === bw.runId &&
        a.groupId === bw.groupId &&
        a.hiddenCount === bw.hiddenCount &&
        a.expanded === bw.expanded &&
        a.summary === bw.summary &&
        a.summaryKind === bw.summaryKind &&
        a.toolSurface === bw.toolSurface &&
        Equal.equals(a.toolIcon, bw.toolIcon) &&
        a.summaryToolIcon === bw.summaryToolIcon &&
        a.hasFailure === bw.hasFailure &&
        sameStrings(a.viewedImagePaths, bw.viewedImagePaths) &&
        Equal.equals(a.outputImages, bw.outputImages) &&
        sameStrings(a.imageNotices, bw.imageNotices)
      );
    }

    case "message": {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        a.projectedItem === bm.projectedItem &&
        a.durationStart === bm.durationStart &&
        a.showAssistantMeta === bm.showAssistantMeta &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.beforeUserBubble === bm.beforeUserBubble &&
        a.assistantTurnDiffSummary === bm.assistantTurnDiffSummary &&
        a.revertTurnCount === bm.revertTurnCount
      );
    }
  }
}

/** A prompt folds past these; a subagent's brief is background and folds sooner. */
const COLLAPSED_MESSAGE_LIMITS = {
  message: { lines: 8, length: 600 },
  brief: { lines: 4, length: 360 },
} as const;
const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\((?:<[^>\n]*>|[^\s)]*)\)/g;

function visibleUserMessageText(text: string): string {
  const linkLabels = (segment: string) => segment.replace(MARKDOWN_LINK, "$1");
  let visible = "";
  let cursor = 0;
  for (const match of collectAssistantCitations(text)) {
    visible += linkLabels(text.slice(cursor, match.start)) + assistantCitationLabel(match.citation);
    cursor = match.end;
  }
  return visible + linkLabels(text.slice(cursor));
}

export function shouldCollapseUserMessage(
  text: string,
  kind: keyof typeof COLLAPSED_MESSAGE_LIMITS = "message",
): boolean {
  const visible = visibleUserMessageText(text);
  if (visible.trim().length === 0) {
    return false;
  }

  const limit = COLLAPSED_MESSAGE_LIMITS[kind];
  return visible.length > limit.length || visible.split("\n").length > limit.lines;
}

/** The message a chat opens on when an agent started it: its brief. */
export function openingBriefMessageId(entries: ReadonlyArray<TimelineEntry>): MessageId | null {
  const first = entries.find((entry) => entry.kind === "message");
  return first?.kind === "message" &&
    first.message.role === "user" &&
    // A linked chat's message is conversation, wherever it lands.
    first.message.linkedPeer === undefined &&
    resolveUserMessagePresentation(first.message).attribution === "agent"
    ? first.message.id
    : null;
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function timelineDayLabel(createdAt: string, now: Date): string {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return "";
  if (localDayKey(date) === localDayKey(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (localDayKey(date) === localDayKey(yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

export function discordMessageTimestamp(createdAt: string, now: Date): string {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return "";
  const day = timelineDayLabel(createdAt, now);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return day === "Today" || day === "Yesterday"
    ? `${day} at ${time}`
    : `${date.toLocaleDateString()} ${time}`;
}

/** The run behind agent output that isn't a message; undefined for rows that aren't agent output. */
export function agentActivityRunId(row: MessagesTimelineRow): RunId | null | undefined {
  switch (row.kind) {
    case "steer-reply":
      return row.reply.steer.runId;
    case "work":
      return row.groupedEntries.find((entry) => entry.runId)?.runId ?? null;
    case "work-live":
      return row.entry.runId ?? null;
    case "work-toggle":
      return row.runId ?? null;
    case "turn-fold":
    case "attempt-fold":
      return row.runId;
    case "working":
    case "proposed-plan":
    case "agent-card":
    case "html-render":
    case "mcp-app":
      return null;
    default:
      return undefined;
  }
}

// The boundary is shared only by projections with identical settled entries and rows.
// Keep the state immediately before the prompt, including a fold spanning midnight.
const decoratedHistory = new WeakMap<
  ActiveTurnBoundary,
  {
    context: object;
    includesVisit: boolean;
    unreadBoundaryLoaded: boolean;
    firstUnseen: TimelineEntry | undefined;
    rows: MessagesTimelineRow[];
    previousDay: string | null;
    previousAuthor: string | null;
    previousMessageAt: number;
    foldedRunId: RunId | null;
    foundUnread: boolean;
  }
>();

/** Decorates existing virtual rows, preserving ids and scroll anchors. */
export function decorateMessagesTimelineRows(
  rows: ReadonlyArray<MessagesTimelineRow>,
  options: {
    now: Date;
    lastVisitedAt: string | null;
    openedAt: string;
    discord: boolean;
    /** Insert steer replies. Discord mode does not insert them unless this is on. */
    casualVoice?: boolean;
    preserveWorkingRow?: boolean;
    hasMoreHistory?: boolean;
    historyWindows?: readonly ThreadHistoryWindow[] | undefined;
    timelineEntries?: ReadonlyArray<TimelineEntry>;
    providerByRunId?: ReadonlyMap<string, string>;
    runs?: ReadonlyArray<
      { readonly id: string; readonly status?: string | undefined } & Pick<
        TimelineMessageRun,
        "startedAt" | "completedAt"
      >
    >;
  },
  projection?: MessagesTimelineRowsProjection,
): MessagesTimelineRow[] {
  let previousDay: string | null = null;
  let previousAuthor: string | null = null;
  let previousMessageAt = NaN;
  let foldedRunId: RunId | null = null;
  let foundUnread = false;
  const visitedAt = options.lastVisitedAt === null ? NaN : Date.parse(options.lastVisitedAt);
  // Mark unread rewinds to one millisecond before the last finished turn completed, which can
  // be followed by one at work. Its reply is on the timeline by then: divide at its start.
  const markedUnread = options.runs?.findLast(
    (run) => run.completedAt && DateTime.toEpochMillis(run.completedAt) - 1 === visitedAt,
  );
  const watermark = markedUnread?.startedAt
    ? DateTime.toEpochMillis(markedUnread.startedAt) - 1
    : visitedAt;
  const openedAt = Date.parse(options.openedAt);
  // When older history has not yet loaded back to the last visit, every loaded
  // turn is newer than the watermark; wait to draw "New" until the real boundary
  // enters view (or all history is loaded) so it never lies at a page seam.
  const boundary =
    projection?.rows === rows &&
    projection.input.timelineEntries === options.timelineEntries &&
    !options.casualVoice
      ? projection.boundary
      : undefined;
  const context = {
    day: localDayKey(options.now),
    watermark,
    openedAt,
    hasMoreHistory: options.hasMoreHistory,
    historyWindows: options.historyWindows,
    markedUnread: markedUnread !== undefined,
    providerByRunId: options.providerByRunId,
    discord: options.discord,
    preserveWorkingRow: options.preserveWorkingRow,
  };
  const cached = boundary && decoratedHistory.get(boundary);
  const history = cached && shallow(cached.context, context) ? cached : undefined;
  const includesVisit = (entry: { createdAt: string | null }) =>
    entry.createdAt !== null && Date.parse(entry.createdAt) <= watermark;
  const ownMessage = (message: ChatMessage) =>
    message.role === "user" &&
    message.senderThreadId === undefined &&
    resolveUserMessagePresentation(message).attribution === null;
  const isUnseen = (entry: TimelineEntry) => {
    if (entry.kind !== "message") return false;
    const at = Date.parse(entry.createdAt);
    return (
      at > watermark &&
      at <= openedAt &&
      !ownMessage(entry.message) &&
      !isBlankAssistantMessage(entry)
    );
  };
  const hasHistoryGaps = (options.historyWindows?.length ?? 0) > 1;
  const entries = options.timelineEntries;
  const gapEntryIds = hasHistoryGaps
    ? historyGapStartIds(
        entries ?? [],
        options.historyWindows,
        timelineEntryProjectedItem,
        (entry) => entry.id,
      )
    : undefined;
  const past = boundary && !history ? entries?.slice(0, boundary.entryIndex) : undefined;
  const current = boundary ? entries?.slice(boundary.entryIndex) : entries;
  const checkVisit = options.hasMoreHistory && !markedUnread && Number.isFinite(watermark);
  const pastIncludesVisit = history?.includesVisit ?? (!!checkVisit && !!past?.some(includesVisit));
  let unreadBoundaryLoaded =
    !options.hasMoreHistory ||
    markedUnread !== undefined ||
    pastIncludesVisit ||
    (!!checkVisit && (current ?? rows).some(includesVisit));
  const pastUnseen =
    history?.firstUnseen ?? (Number.isFinite(watermark) ? past?.find(isUnseen) : undefined);
  let firstUnseen =
    unreadBoundaryLoaded && Number.isFinite(watermark)
      ? (pastUnseen ?? current?.find(isUnseen))
      : undefined;
  if (hasHistoryGaps && markedUnread === undefined && Number.isFinite(watermark)) {
    // Only draw "New" when the visit boundary falls inside a loaded contiguous window,
    // never at a gap seam whose preceding turns are still unloaded.
    let windowHasVisit = !options.hasMoreHistory;
    firstUnseen = undefined;
    unreadBoundaryLoaded = false;
    if (entries) {
      for (const entry of entries) {
        if (gapEntryIds?.has(entry.id)) windowHasVisit = false;
        if (includesVisit(entry)) windowHasVisit = true;
        if (isUnseen(entry)) {
          if (windowHasVisit) {
            firstUnseen = entry;
            unreadBoundaryLoaded = true;
          }
          break;
        }
      }
    } else {
      const rowGapIds = historyGapStartIds(
        rows,
        options.historyWindows,
        rowProjectedItem,
        (r) => r.id,
      );
      for (const row of rows) {
        if (rowGapIds?.has(row.id)) windowHasVisit = false;
        if (includesVisit(row)) windowHasVisit = true;
        const message = row.kind === "message" ? row.message : null;
        const at = row.createdAt === null ? NaN : Date.parse(row.createdAt);
        if (message !== null && at > watermark && at <= openedAt && !ownMessage(message)) {
          if (windowHasVisit) unreadBoundaryLoaded = true;
          break;
        }
      }
    }
  }
  const replies = options.casualVoice
    ? selectSteerReasoningReplies(
        (options.timelineEntries ?? []).flatMap((entry) => {
          const projected =
            entry.kind === "message" || entry.kind === "event"
              ? entry.projectedItem
              : entry.kind === "work"
                ? entry.entry.projectedItem
                : undefined;
          return projected ? [projected.item] : [];
        }),
        options.runs,
      ).filter((reply) => reply.closed)
    : [];
  const repliesByMessage = new Map(replies.map((reply) => [reply.steer.messageId, reply]));
  const displayedRows = replies.length
    ? rows.flatMap<MessagesTimelineRow>((row) => {
        const reply =
          row.kind === "message" && row.message.role === "user"
            ? repliesByMessage.get(row.message.id)
            : undefined;
        return reply
          ? [
              row,
              {
                kind: "steer-reply",
                id: `steer-reply:${reply.steer.id}`,
                createdAt: DateTime.formatIso(
                  reply.items[0]!.startedAt ?? reply.items[0]!.updatedAt,
                ),
                reply,
                live:
                  DateTime.toEpochMillis(reply.items[0]!.updatedAt) >= Date.parse(options.openedAt),
              },
            ]
          : [row];
      })
    : rows;
  const gapRowIds = hasHistoryGaps
    ? historyGapStartIds(displayedRows, options.historyWindows, rowProjectedItem, (row) => row.id)
    : undefined;
  const decorate = (row: MessagesTimelineRow): MessagesTimelineRow[] => {
    if (gapRowIds?.has(row.id)) {
      previousAuthor = null;
      previousMessageAt = NaN;
      if (row.kind !== "message" || row.message.runId !== foldedRunId) foldedRunId = null;
    }
    if (options.discord && row.kind === "working" && !options.preserveWorkingRow) return [];
    if (
      options.discord &&
      row.kind === "work" &&
      row.groupedEntries.every(
        (entry) => entry.itemType === "reasoning" || entry.tone === "thinking",
      )
    )
      return [];
    if (
      options.discord &&
      row.kind === "work-live" &&
      (row.entry.itemType === "reasoning" || row.entry.tone === "thinking")
    ) {
      const entry = row.groupedEntries.findLast(
        (entry) => entry.itemType !== "reasoning" && entry.tone !== "thinking",
      );
      // Hiding thought text must not hide the fact that the agent is working.
      if (!entry)
        return row.active ? [{ kind: "thinking", id: row.id, createdAt: row.createdAt }] : [];
      row = { ...row, entry };
    }
    if (options.discord && row.kind === "work-toggle" && row.summaryKind === "reasoning") return [];
    const message = row.kind === "message" ? row.message : null;
    const at = row.createdAt === null ? NaN : Date.parse(row.createdAt);
    // Metadata follows its message, and must not split the next author's group.
    if (row.kind === "assistant-meta") return options.discord ? [] : [row];
    if (row.kind === "turn-fold") {
      foldedRunId = row.runId;
      // Discord mode shows only the button that opens hidden work, not the time alone.
      if (options.discord && !row.hidesWork) return [];
    }
    // A reply stays with the turn it answers: a turn that runs past midnight must not have
    // the new day's divider wedged between its "Worked for" header and its reply.
    const replyUnderFold =
      message !== null &&
      message.role === "assistant" &&
      foldedRunId !== null &&
      message.runId === foldedRunId;
    const day =
      message !== null && Number.isFinite(at) && !replyUnderFold ? localDayKey(new Date(at)) : null;
    const dayDivider =
      day !== null &&
      day !== previousDay &&
      (previousDay !== null || day !== localDayKey(options.now))
        ? timelineDayLabel(row.createdAt!, options.now)
        : undefined;
    if (day !== null) previousDay = day;
    const unreadDivider =
      unreadBoundaryLoaded &&
      !foundUnread &&
      (firstUnseen?.kind === "message"
        ? message?.id === firstUnseen.message.id ||
          (row.kind === "turn-fold" && !row.expanded && row.runId === firstUnseen.message.runId) ||
          (row.kind === "attempt-fold" &&
            !row.expanded &&
            row.attemptId === firstUnseen.attempt?.id)
        : message !== null &&
          Number.isFinite(watermark) &&
          at > watermark &&
          at <= openedAt &&
          !ownMessage(message));
    if (unreadDivider) foundUnread = true;
    const activityRunId = options.discord && message === null ? agentActivityRunId(row) : undefined;
    const assistantAuthor = (id: RunId | null) =>
      // Work with no run joins whichever agent is talking.
      id === null ? "assistant:*" : `assistant:${options.providerByRunId?.get(id) ?? id}`;
    const author =
      activityRunId !== undefined
        ? assistantAuthor(activityRunId)
        : message === null
          ? null
          : message.role === "assistant"
            ? assistantAuthor(message.runId ?? null)
            : message.senderThreadId
              ? `agent:${message.senderThreadId}`
              : message.questionAnswer !== undefined || message.id.startsWith("async-answer:")
                ? `answer:${message.id}`
                : `user:${resolveUserMessagePresentation(message).attribution ?? "user"}`;
    const sameAuthor =
      author !== null &&
      previousAuthor !== null &&
      (author === previousAuthor ||
        (author.startsWith("assistant:") &&
          previousAuthor.startsWith("assistant:") &&
          (author === "assistant:*" || previousAuthor === "assistant:*")));
    const elapsed = at - previousMessageAt;
    const continues =
      options.discord &&
      sameAuthor &&
      !dayDivider &&
      !unreadDivider &&
      // Work rows are stamped when their first step began, so they may predate the last message.
      (activityRunId !== undefined
        ? !(elapsed >= 7 * 60_000)
        : elapsed >= 0 && elapsed < 7 * 60_000);
    const groupedMessage = message !== null && continues;
    const startsAgentGroup = activityRunId !== undefined && !continues;
    if (author !== "assistant:*" || !sameAuthor) previousAuthor = author;
    previousMessageAt = author === null ? NaN : Number.isFinite(at) ? at : previousMessageAt;
    return [
      {
        ...row,
        dayDivider,
        unreadDivider,
        groupedMessage,
        ...(startsAgentGroup ? { startsAgentGroup } : {}),
      },
    ];
  };
  if (!boundary) return displayedRows.flatMap(decorate);
  let prefix: MessagesTimelineRow[];
  if (history && history.unreadBoundaryLoaded === unreadBoundaryLoaded) {
    prefix = history.rows;
    ({ previousDay, previousAuthor, previousMessageAt, foldedRunId, foundUnread } = history);
  } else {
    prefix = displayedRows.slice(0, boundary.rowIndex).flatMap(decorate);
    decoratedHistory.set(boundary, {
      context,
      includesVisit: pastIncludesVisit,
      unreadBoundaryLoaded,
      firstUnseen: pastUnseen,
      rows: prefix,
      previousDay,
      previousAuthor,
      previousMessageAt,
      foldedRunId,
      foundUnread,
    });
  }
  return prefix.concat(displayedRows.slice(boundary.rowIndex).flatMap(decorate));
}

/** A selection wider than this (Select All, then a long scroll) is not kept mounted. */
export const MAX_SELECTION_PINNED_ROWS = 300;

/**
 * Ids of every row from the first to the last row a text selection touches.
 * Rows between the ends count even when they are not mounted.
 */
export function timelineSelectionSpanRowIds(
  rows: ReadonlyArray<{ readonly id: string }>,
  selectedRowIds: ReadonlyArray<string>,
): string[] {
  if (selectedRowIds.length === 0) return [];
  const selected = new Set(selectedRowIds);
  const first = rows.findIndex((row) => selected.has(row.id));
  if (first < 0) return [];
  const last = rows.findLastIndex((row) => selected.has(row.id));
  if (last - first >= MAX_SELECTION_PINNED_ROWS) return [];
  return rows.slice(first, last + 1).map((row) => row.id);
}
