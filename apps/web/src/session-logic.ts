import { visibleTurnItemChangeIndex } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { planItemTime } from "@t3tools/client-runtime/state/proposed-plan";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import {
  ASSISTANT_TURN_FRAMING_NOTICE_PREFIX,
  type AssetResource,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  PROVIDER_WAIT_CODE,
  type MessageId,
  type RunId,
  type ToolActivitySurface,
  type ToolActivityIcon,
  type ToolActivitySource,
  type ThreadId,
  type TurnItemId,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { extractToolActivityPresentation } from "@t3tools/client-runtime/work-log/tool-presentation";
import {
  classifyToolActivity,
  collectToolFilePaths,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { readAnswerChange } from "@t3tools/shared/answerChange";
import { cardFromToolItem, type AgentCardToolPresentation } from "@t3tools/shared/cards";
import { providerErrorPresentation } from "@t3tools/client-runtime/state/provider-error-presentation";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { senderLabelField } from "@t3tools/client-runtime/user-message";
import { monitorNotificationLabel } from "@t3tools/client-runtime/work-log/monitor-notification";
import {
  isRestartNoticeItem,
  resumedRestartNoticeIds,
} from "@t3tools/client-runtime/work-log/restart-notice";
import {
  teamBoardNote,
  teamBoardNoteAsNotification,
} from "@t3tools/client-runtime/work-log/team-board-note";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import {
  contextCompactionLabel,
  workEntryIndicatesToolFailure,
} from "@t3tools/client-runtime/work-log/presentation";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ThreadRunSummary, ThreadRuntimeSummary } from "@t3tools/client-runtime/state/shell";
import { threadRuntimeHasInterruptibleRun } from "@t3tools/client-runtime/state/thread-execution";
import {
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "@t3tools/client-runtime/state/turn-item-presentation";

import {
  isImageAttachment,
  type ChatAttachment,
  type ChatMessage,
  type ProposedPlan,
  type SessionPhase,
  type TurnDiffSummary,
} from "./types";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import { shallow } from "zustand/vanilla/shallow";

export { formatDuration } from "@t3tools/shared/orchestrationTiming";
export {
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolFailure,
} from "@t3tools/client-runtime/work-log/presentation";

export type WorkLogToolLifecycleStatus =
  | "idle"
  | "inProgress"
  | "completed"
  | "failed"
  | "declined"
  | "stopped";

export interface WorkLogEntry {
  readonly questionAnswer?: import("@t3tools/contracts").UserInputAttachmentAnswerPayload;
  readonly id: string;
  readonly createdAt: string;
  readonly runId?: RunId | null;
  readonly label: string;
  readonly detail?: string;
  readonly command?: string;
  readonly rawCommand?: string;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly tone: "thinking" | "tool" | "info" | "error";
  readonly toolTitle?: string;
  readonly toolCallId?: string;
  readonly viewedImagePath?: string;
  readonly toolSurface?: ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
  readonly sourceActivityKind?: string;
  readonly taskId?: string;
  readonly agentRole?: string;
  readonly toolData?: unknown;
  readonly requestKind?: string;
  readonly itemType?: OrchestrationV2TurnItem["type"];
  readonly toolLifecycleStatus?: WorkLogToolLifecycleStatus;
  readonly structuredPayload?: OrchestrationV2TurnItem;
  readonly sourceItemType?: OrchestrationV2TurnItem["type"];
  readonly projectedItem?: OrchestrationV2ProjectedTurnItem;
  /** A thought still streaming, shown as it grows (`liveThoughts`). */
  readonly liveThought?: boolean;
  /** On an Antigravity cut notice: the text cut from the reply it follows. */
  readonly cutText?: string;
  /** On a subagent notice: that subagent's card already shows earlier in this turn. */
  readonly repeatsSubagentCard?: boolean;
}

export type PendingApproval = ThreadPendingApproval;
export type PendingUserInput = ThreadPendingUserInput;

export interface ActivePlanState {
  readonly createdAt: string;
  readonly runId: RunId | null;
  readonly explanation?: string | null;
  readonly steps: Array<{
    readonly step: string;
    readonly status: "pending" | "inProgress" | "completed";
    readonly durationMs?: number;
  }>;
}

export type TimelineAttempt = Pick<
  OrchestrationV2RunAttempt,
  "id" | "runId" | "attemptOrdinal" | "rootNodeId" | "status" | "completedAt"
>;

export type TimelineEntry = (
  | {
      readonly id: string;
      readonly kind: "message";
      readonly createdAt: string;
      readonly message: ChatMessage;
      readonly projectedItem?: OrchestrationV2ProjectedTurnItem;
    }
  | {
      readonly id: string;
      readonly kind: "proposed-plan";
      readonly createdAt: string;
      readonly proposedPlan: ProposedPlan;
    }
  | {
      /** A page a completed `html_render` call published, shown where the call happened. */
      readonly id: string;
      readonly kind: "html-render";
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly htmlRender: HtmlRenderReference;
    }
  | {
      /** A native interactive card rendered from a `show_card` tool call. */
      readonly id: string;
      readonly kind: "agent-card";
      readonly createdAt: string;
      readonly runId: RunId | null;
      readonly sourceThreadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly card: AgentCardToolPresentation;
    }
  | {
      /** An MCP App a completed tool call captured, hosted where the call happened. */
      readonly id: string;
      readonly kind: "mcp-app";
      readonly createdAt: string;
      readonly runId: RunId | null;
      /** The thread and item that own the app; a fork's inherited app is its source's. */
      readonly sourceThreadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly revision: string;
      readonly mcpApp: McpAppReference;
    }
  | {
      readonly id: string;
      readonly kind: "work";
      readonly createdAt: string;
      readonly entry: WorkLogEntry;
    }
  | {
      readonly id: string;
      readonly kind: "event";
      readonly createdAt: string;
      readonly projectedItem: OrchestrationV2ProjectedTurnItem;
    }
) & {
  /** V2 identity resolved from the item's execution node, when locally available. */
  readonly attempt?: TimelineAttempt;
};

export function workLogEntryIsToolLike(entry: WorkLogEntry): boolean {
  return (
    entry.tone === "tool" ||
    entry.tone === "thinking" ||
    entry.tone === "error" ||
    entry.command !== undefined ||
    entry.requestKind !== undefined
  );
}

/** Severe failures keep the red treatment ordinary tool failures lost: provider
 *  runtime errors mean the turn or a core side effect broke, not that a
 *  command exited nonzero. */
export function workEntrySignalsSevereFailure(entry: WorkLogEntry): boolean {
  return entry.itemType === "error";
}

export function workEntryIndicatesToolSuccess(entry: WorkLogEntry): boolean {
  if (
    !workLogEntryIsToolLike(entry) ||
    workEntryIndicatesToolFailure(entry) ||
    (entry.tone === "thinking" && entry.itemType !== "reasoning")
  ) {
    return false;
  }
  const status = entry.toolLifecycleStatus;
  return (
    status !== "failed" &&
    status !== "declined" &&
    status !== "inProgress" &&
    status !== "stopped" &&
    status !== "idle"
  );
}

/** Tool-like row with neither clear success nor failure (empty, incomplete, in progress, etc.). */
export function workEntryIndicatesToolNeutralStatus(entry: WorkLogEntry): boolean {
  return (
    workLogEntryIsToolLike(entry) &&
    !workEntryIndicatesToolFailure(entry) &&
    !workEntryIndicatesToolSuccess(entry)
  );
}

export function isLatestRunSettled(
  latestRun: Pick<ThreadRunSummary, "runId" | "startedAt" | "completedAt" | "status"> | null,
  runtime: Pick<ThreadRuntimeSummary, "status" | "activeRunId"> | null,
): boolean {
  if (latestRun === null) return false;
  if (
    latestRun.status === "preparing" ||
    latestRun.status === "queued" ||
    latestRun.status === "starting" ||
    latestRun.status === "running" ||
    latestRun.status === "waiting"
  )
    return false;
  return runtime?.activeRunId !== latestRun.runId;
}

export function deriveActiveWorkStartedAt(
  latestRun: Pick<
    ThreadRunSummary,
    "runId" | "startedAt" | "requestedAt" | "completedAt" | "status"
  > | null,
  runtime: Pick<ThreadRuntimeSummary, "status" | "activeRunId" | "activityStartedAt"> | null,
  sendStartedAt: string | null,
): string | null {
  const startedAt = resolveThreadWorkingStartedAt({ latestRun, runtime });
  // Local dispatch has a clock only until the server supplies the owning run.
  return startedAt ?? (runtime?.activeRunId == null ? sendStartedAt : null);
}

export function derivePendingApprovals(
  approvals: ReadonlyArray<ThreadPendingApproval>,
): ThreadPendingApproval[] {
  return [...approvals].toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function derivePendingUserInputs(
  inputs: ReadonlyArray<ThreadPendingUserInput>,
): ThreadPendingUserInput[] {
  return [...inputs].toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function deriveActivePlanState(
  projection: OrchestrationV2ThreadProjection | null,
  latestRunId: RunId | undefined,
): ActivePlanState | null {
  if (projection === null) return null;
  const plans = projection.plans.filter((plan) => plan.kind === "todo_list");
  const plan =
    [...plans].toReversed().find((candidate) => candidate.runId === latestRunId) ??
    plans.at(-1) ??
    null;
  if (plan === null || plan.steps.length === 0) return null;
  return {
    createdAt: planItemTime(projection, plan.id),
    runId: plan.runId,
    explanation: plan.explanation ?? null,
    steps: plan.steps.map(({ text, status, durationMs }) => ({
      step: text,
      status: status === "running" ? "inProgress" : status,
      ...(durationMs === undefined ? {} : { durationMs }),
    })),
  };
}

const STANDALONE_V2_ITEM_TYPES = new Set<OrchestrationV2ProjectedTurnItem["item"]["type"]>([
  "fork",
  "handoff",
  "run_interrupt_request",
  "run_interrupt_result",
  "secret_request",
  "subagent",
]);

const PERSISTENT_RESOURCE_V2_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "fork",
  "thread_created",
  // Still answerable after a steer supersedes the attempt that asked.
  "secret_request",
]);

export function timelineEntryIsPersistentResourceCard(entry: TimelineEntry): boolean {
  return (
    entry.kind === "event" && PERSISTENT_RESOURCE_V2_ITEM_TYPES.has(entry.projectedItem.item.type)
  );
}

function projectedItemCreatedAt(row: OrchestrationV2ProjectedTurnItem): string {
  return DateTime.formatIso(row.item.startedAt ?? row.item.updatedAt);
}

function projectedWorkEntryStatus(
  item: OrchestrationV2TurnItem,
): NonNullable<WorkLogEntry["toolLifecycleStatus"]> {
  // Codex records a refusal as cancelled and Claude records it as failed.
  switch (item.toolNonExecutionKind) {
    case "declined":
    case "denied":
    case "permission_denied":
    case "permission-rule":
      return "declined";
  }
  switch (item.status) {
    case "pending":
    case "running":
    case "waiting":
      return "inProgress";
    case "completed":
      return "completed";
    case "idle":
      return "idle";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
  }
}

function projectedWorkEntryTone(item: OrchestrationV2TurnItem): WorkLogEntry["tone"] {
  if (item.type === "error") return "info";
  if (item.type === "reasoning") return "thinking";
  switch (item.type) {
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
    case "dynamic_tool":
    case "subagent":
    case "thread_created":
    case "user_input_request":
    case "approval_request":
      return "tool";
    default:
      return "info";
  }
}

function projectedWorkEntry(
  row: OrchestrationV2ProjectedTurnItem,
  createdAt: string,
): WorkLogEntry {
  const { item } = row;
  const title = item.title?.trim() || null;
  const common = {
    id: item.id,
    createdAt,
    runId: item.runId,
    tone: projectedWorkEntryTone(item),
    itemType: item.type,
    toolLifecycleStatus: projectedWorkEntryStatus(item),
    structuredPayload: item,
    projectedItem: row,
    ...extractToolActivityPresentation(item),
  } as const;

  switch (item.type) {
    case "thread_created":
      return {
        ...common,
        label: "Created chat",
      };
    case "compaction":
      return {
        ...common,
        label: contextCompactionLabel(item),
        sourceActivityKind: "context-compaction",
        ...(item.summary ? { detail: item.summary } : {}),
      };
    case "reasoning":
      return {
        ...common,
        label: title ?? "Thinking",
        ...(item.text ? { detail: item.text } : {}),
        ...(item.streaming ? { liveThought: true } : {}),
      };
    case "command_execution":
      return {
        ...common,
        label: title ?? "Ran command",
        command: item.input,
        rawCommand: item.input,
        toolTitle: title ?? "Command",
        toolData: item,
      };
    case "file_change": {
      return {
        ...common,
        label:
          title ??
          (item.changes !== undefined && item.changes.length > 1
            ? `Changed ${item.changes.length} files`
            : `Changed ${item.fileName}`),
        changedFiles: item.changes?.map((change) => change.path) ?? [item.fileName],
        toolTitle: title ?? "File change",
        toolData: item,
      };
    }
    case "file_search":
      return {
        ...common,
        label: title ?? formatSearchToolLabel(item) ?? "Searched files",
        ...(item.pattern ? { detail: item.pattern } : {}),
        toolTitle: title ?? "File search",
        toolData: item,
      };
    case "web_search":
      return {
        ...common,
        label: title ?? "Searched the web",
        ...(item.patterns?.length ? { detail: item.patterns.join(", ") } : {}),
        toolTitle: title ?? "Web search",
        toolData: item,
      };
    case "checkpoint":
      return {
        ...common,
        label: title ?? "Checkpoint captured",
        changedFiles: item.files.map((file) => file.path),
        toolData: item,
      };
    case "system_notice":
      return {
        ...common,
        label: item.message,
        sourceActivityKind: "runtime.warning",
      };
    case "error": {
      const presentation = providerErrorPresentation(item);
      return {
        ...common,
        ...presentation,
        ...(item.failure.class === "usage_limit" && item.status !== "completed"
          ? { sourceActivityKind: "runtime.warning" }
          : item.retry === undefined && item.failure.code !== PROVIDER_WAIT_CODE
            ? { sourceActivityKind: "runtime.error" }
            : {}),
        toolData: item,
      };
    }
    case "dynamic_tool": {
      const classified = classifyToolActivity({
        itemType: "dynamic_tool_call",
        data: { toolName: item.toolName ?? undefined, input: item.input },
      });
      const [readPath] = collectToolFilePaths({ input: item.input });
      return {
        ...common,
        label:
          title ??
          (classified === "read"
            ? formatReadToolLabel(readPath ?? "")
            : classified === "search"
              ? (formatSearchToolLabel({ input: item.input }) ?? item.toolName ?? "Tool call")
              : (item.toolName ?? "Tool call")),
        toolTitle: title ?? item.toolName ?? "Tool",
        toolData: { input: item.input, output: item.output },
      };
    }
    case "approval_request":
      return {
        ...common,
        label: title ?? "Approval requested",
        detail: item.prompt ?? item.requestKind,
        toolData: item,
      };
    case "user_input_request":
      return {
        ...common,
        label: title ?? (item.questionAnswer ? "Answered questions" : "Input requested"),
        ...(item.questionAnswer ? { questionAnswer: item.questionAnswer } : {}),
        toolData: item,
      };
    default:
      return {
        ...common,
        label: title ?? item.type.replaceAll("_", " "),
        toolData: item,
      };
  }
}

/**
 * Builds the web timeline in the exact order committed by `visibleTurnItems`.
 * Committed rows are presented directly from their projected item. Queued
 * input is absent by construction until dispatch creates its user turn item.
 * Persistent client-owned messages are inserted by timestamp without sorting
 * the canonical sequence. True optimistic sends remain appended afterward.
 */
export interface TimelineEntriesInput {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly optimisticMessages: ReadonlyArray<ChatMessage>;
  readonly anchoredMessages?: ReadonlyArray<ChatMessage>;
  readonly attachmentUrlById?: ReadonlyMap<string, string>;
  readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly nodes?: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly plans?: ReadonlyArray<OrchestrationV2PlanArtifact>;
  /** What the queue above the message box shows. Only that stays out of the chat. */
  readonly queuedMessageIds?: ReadonlyArray<MessageId>;
  /**
   * Show thoughts while they stream, not only once finished, for models that
   * send their full thinking and whose long replies are otherwise silent for
   * minutes.
   */
  readonly liveThoughts?: boolean;
}

export interface TimelineEntriesProjection {
  readonly input: TimelineEntriesInput;
  readonly entries: TimelineEntry[];
  readonly resumedRestartNotices: ReadonlySet<string> | null;
}

function restartNotices(rows: TimelineEntriesInput["visibleTurnItems"]) {
  return rows.some(({ item }) => isRestartNoticeItem(item)) ? resumedRestartNoticeIds(rows) : null;
}

// Queued messages belong to the composer until the server starts their turns.
const appearsInTimeline = (message: ChatMessage) => message.inputIntent !== "queued_turn";

/** Read once per message, so its row keeps the same answer while others stream. */
const answerChanges = new WeakMap<object, UserInputAttachmentAnswerPayload | null>();

/** What makes a message a folded answer row: it answers a card, or changes an earlier answer. */
function answerFields(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  answerByMessageId: ReadonlyMap<string, UserInputAttachmentAnswerPayload>,
): Pick<ChatMessage, "questionAnswer" | "answerChanged"> {
  const answer = answerByMessageId.get(item.messageId);
  if (answer !== undefined) return { questionAnswer: answer };
  if (item.createdBy !== "user" || item.linkedPeer !== undefined || !item.context) return {};
  let change = answerChanges.get(item);
  if (change === undefined) answerChanges.set(item, (change = readAnswerChange(item)));
  return change === null ? {} : { questionAnswer: change, answerChanged: true };
}

export function deriveTimelineEntriesFromVisibleTurnItems(
  input: TimelineEntriesInput,
  previous?: readonly TimelineEntry[],
  resumedRestartNotices = restartNotices(input.visibleTurnItems),
): TimelineEntry[] {
  const committedMessageIds = new Set<string>();
  const entries: TimelineEntry[] = [];
  const attemptByRootNodeId = new Map(
    (input.attempts ?? []).map((attempt) => [attempt.rootNodeId, attempt] as const),
  );
  const nodeById = new Map((input.nodes ?? []).map((node) => [node.id, node] as const));
  const planById = new Map((input.plans ?? []).map((plan) => [plan.id, plan] as const));
  // Cut notices follow the reply they cut. An ask_user answer arrives as a
  // separate message and replaces the original question with a folded row.
  const cutTextByItemId = new Map<string, string>();
  const answerByMessageId = new Map<string, UserInputAttachmentAnswerPayload>();
  for (const { item } of input.visibleTurnItems) {
    if (item.type === "assistant_message" && item.cutText !== undefined) {
      cutTextByItemId.set(item.id, item.cutText);
    } else if (item.type === "user_input_request" && item.questionAnswer) {
      answerByMessageId.set(`async-answer:${item.questionAnswer.requestId}`, item.questionAnswer);
    }
  }
  const cutNoticeByReplyId = new Map<string, OrchestrationV2ProjectedTurnItem>();
  const loadedAnswerMessageIds = new Set<string>();
  // Both halves can arrive in either order. Most chats have neither.
  if (cutTextByItemId.size > 0 || answerByMessageId.size > 0) {
    for (const row of input.visibleTurnItems) {
      const replyId = cutNoticeReplyId(row.item);
      if (replyId !== undefined && cutTextByItemId.has(replyId))
        cutNoticeByReplyId.set(replyId, row);
      if (row.item.type === "user_message" && answerByMessageId.has(row.item.messageId)) {
        loadedAnswerMessageIds.add(row.item.messageId);
      }
    }
  }
  const pushCutNotice = (replyId: string) => {
    const row = cutNoticeByReplyId.get(replyId);
    if (row === undefined) return;
    const attempt = resolveAttempt(row.item);
    const createdAt = projectedItemCreatedAt(row);
    entries.push({
      id: row.item.id,
      kind: "work",
      createdAt,
      entry: { ...projectedWorkEntry(row, createdAt), cutText: cutTextByItemId.get(replyId)! },
      ...(attempt === undefined ? {} : { attempt }),
    });
  };

  const resolveAttempt = (item: OrchestrationV2TurnItem): TimelineAttempt | undefined => {
    if (item.nodeId === null || item.runId === null) return undefined;
    let nodeId: OrchestrationV2ExecutionNode["id"] | null = item.nodeId;
    const visited = new Set<OrchestrationV2ExecutionNode["id"]>();
    while (nodeId !== null && !visited.has(nodeId)) {
      visited.add(nodeId);
      const directAttempt = attemptByRootNodeId.get(nodeId);
      if (directAttempt?.runId === item.runId) return directAttempt;
      const node = nodeById.get(nodeId);
      if (node === undefined) return undefined;
      const rootAttempt = attemptByRootNodeId.get(node.rootNodeId);
      if (rootAttempt?.runId === item.runId) return rootAttempt;
      nodeId = node.parentNodeId;
    }
    return undefined;
  };

  for (const row of input.visibleTurnItems) {
    // A team board note is never something the person said; older chats recorded it as one.
    const boardNote = teamBoardNote(row.item);
    if (boardNote?.routine) continue;
    const item =
      boardNote === undefined
        ? row.item
        : (teamBoardNoteAsNotification(row.item, boardNote) ?? row.item);
    if (turnItemIsWorkspacePreparation(item) || turnItemIsWithdrawnReply(item)) continue;
    if (
      item.type === "user_input_request" &&
      item.questionAnswer &&
      loadedAnswerMessageIds.has(`async-answer:${item.questionAnswer.requestId}`)
    )
      continue;
    if (resumedRestartNotices?.has(item.id)) continue;
    const noticeReplyId = cutNoticeReplyId(item);
    if (noticeReplyId !== undefined && cutNoticeByReplyId.has(noticeReplyId)) continue;
    // Task progress belongs in the composer, not between conversation entries.
    if (item.type === "todo_list" || item.type === "checkpoint") continue;
    // A thought joins the transcript as a collapsed row once it is complete; while it
    // streams, the live activity row shows it, unless thoughts show live.
    if (item.type === "reasoning" && item.streaming && !input.liveThoughts) continue;
    const attempt = resolveAttempt(item);
    // A late step, a new attempt or an optimistic prompt requires another pass.
    // Once visibility and attempt ownership are known, a retained tool or card
    // still presents the same immutable item. Cut notices read another row.
    const existing = previous?.[entries.length];
    if (
      existing &&
      existing.attempt === attempt &&
      ((existing.kind === "work" &&
        existing.entry.projectedItem === row &&
        existing.entry.cutText === undefined) ||
        (existing.kind === "event" && existing.projectedItem === row))
    ) {
      entries.push(existing);
      continue;
    }
    const createdAt = projectedItemCreatedAt(row);
    const attemptMetadata = attempt === undefined ? {} : { attempt };
    if (item.type === "notification") {
      entries.push({
        id: item.id,
        kind: "work",
        createdAt,
        entry: {
          id: item.id,
          createdAt,
          runId: item.runId,
          label: monitorNotificationLabel(item),
          tone: "info",
          itemType: item.type,
          structuredPayload: item,
          projectedItem: item === row.item ? row : { ...row, item },
        },
        ...attemptMetadata,
      });
      continue;
    }
    if (item.type === "user_message" || item.type === "assistant_message") {
      // A steer that fell back to the queue replaces the optimistic steer, but belongs
      // only in the composer until the server dispatches it.
      if (item.type === "user_message" && input.queuedMessageIds?.includes(item.messageId)) {
        committedMessageIds.add(item.messageId);
        continue;
      }
      if (item.type === "assistant_message" && item.cutText !== undefined && item.text === "") {
        committedMessageIds.add(item.messageId);
        pushCutNotice(item.id);
        continue;
      }
      const message: ChatMessage = {
        id: item.messageId,
        role: item.type === "user_message" ? "user" : "assistant",
        text: item.text,
        ...(item.type === "user_message" && item.context ? { context: item.context } : {}),
        ...((item.attachments?.length ?? 0) > 0
          ? {
              attachments: (item.attachments ?? []).map((attachment) => {
                const previewUrl = input.attachmentUrlById?.get(attachment.id);
                return previewUrl ? { ...attachment, previewUrl } : attachment;
              }),
            }
          : {}),
        runId: item.runId,
        streaming: item.type === "assistant_message" && item.streaming,
        ...(item.type === "user_message"
          ? {
              createdBy: item.createdBy,
              creationSource: item.creationSource,
              ...(item.senderThreadId !== undefined ? { senderThreadId: item.senderThreadId } : {}),
              ...senderLabelField(item),
              ...(item.linkedPeer === undefined ? {} : { linkedPeer: item.linkedPeer }),
              ...(item.scheduledTaskId !== undefined
                ? { scheduledTaskId: item.scheduledTaskId }
                : {}),
            }
          : {}),
        createdAt,
        updatedAt:
          item.startedAt === null || DateTime.Equivalence(item.startedAt, item.updatedAt)
            ? createdAt
            : DateTime.formatIso(item.updatedAt),
        ...(item.type === "user_message" ? { inputIntent: item.inputIntent } : {}),
        ...(item.type === "user_message" && item.agentWasWaiting === true
          ? { agentWasWaiting: true as const }
          : {}),
        ...(item.type === "user_message" ? answerFields(item, answerByMessageId) : {}),
      };
      committedMessageIds.add(message.id);
      entries.push({
        id: message.id,
        kind: "message",
        createdAt,
        message,
        projectedItem: row,
        ...attemptMetadata,
      });
      if (item.type === "assistant_message") pushCutNotice(item.id);
      continue;
    }

    if (item.type === "proposed_plan") {
      const plan = planById.get(item.planId);
      const proposedPlan = {
        id: item.planId,
        runId: item.runId,
        planMarkdown: item.markdown,
        status: plan?.kind === "proposed_plan" ? plan.status : ("active" as const),
        createdAt,
        updatedAt: DateTime.formatIso(item.updatedAt),
      };
      entries.push({
        id: item.id,
        kind: "proposed-plan",
        createdAt,
        proposedPlan,
        ...attemptMetadata,
      });
      continue;
    }

    const agentCard = item.type === "dynamic_tool" ? cardFromToolItem(item) : undefined;
    if (agentCard !== undefined) {
      entries.push({
        id: item.id,
        kind: "agent-card",
        createdAt,
        runId: item.runId,
        sourceThreadId: row.sourceThreadId,
        itemId: row.sourceItemId,
        card: agentCard,
        ...attemptMetadata,
      });
      continue;
    }

    const htmlRender =
      item.type === "dynamic_tool" && item.status === "completed"
        ? htmlRenderFromToolItem(item)
        : undefined;
    if (htmlRender !== undefined) {
      entries.push({
        id: item.id,
        kind: "html-render",
        createdAt,
        runId: item.runId,
        htmlRender,
        ...attemptMetadata,
      });
      continue;
    }

    const mcpApp =
      item.type === "dynamic_tool" && item.status === "completed"
        ? mcpAppFromToolItem(item)
        : undefined;
    if (mcpApp !== undefined) {
      entries.push({
        id: item.id,
        kind: "mcp-app",
        createdAt,
        runId: item.runId,
        sourceThreadId: row.sourceThreadId,
        itemId: row.sourceItemId,
        revision: turnItemDetailRevision(item),
        mcpApp,
        ...attemptMetadata,
      });
      continue;
    }

    if (STANDALONE_V2_ITEM_TYPES.has(item.type)) {
      entries.push({
        id: item.id,
        kind: "event",
        createdAt,
        projectedItem: row,
        ...attemptMetadata,
      });
      continue;
    }

    entries.push({
      id: item.id,
      kind: "work",
      createdAt,
      entry: projectedWorkEntry(row, createdAt),
      ...attemptMetadata,
    });
  }

  const retainedMessageIds = new Set([...committedMessageIds, ...answerByMessageId.keys()]);
  for (const message of input.anchoredMessages ?? []) {
    if (retainedMessageIds.has(message.id)) continue;
    retainedMessageIds.add(message.id);
    const entry: TimelineEntry = {
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      message,
    };
    const insertionIndex = entries.findIndex(
      (candidate) => candidate.createdAt > message.createdAt,
    );
    if (insertionIndex === -1) {
      entries.push(entry);
    } else {
      entries.splice(insertionIndex, 0, entry);
    }
  }

  for (const message of input.optimisticMessages) {
    if (appearsInTimeline(message) && !retainedMessageIds.has(message.id)) {
      retainedMessageIds.add(message.id);
      entries.push({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      });
    }
  }

  return entries;
}

type AttachmentResource = Extract<AssetResource, { readonly _tag: "attachment" }>;
const EMPTY_IMAGE_RESOURCES = Object.freeze<ReadonlyArray<AttachmentResource>>([]);

/** A mounted row requests its stored images. Local previews keep their existing URLs. */
export function selectMessageImageResources(
  attachments: ChatMessage["attachments"],
): ReadonlyArray<AttachmentResource> {
  const attachmentIds = new Set<string>();
  for (const attachment of attachments ?? []) {
    if (!isImageAttachment(attachment)) continue;
    const previewUrl = attachment.previewUrl;
    if (previewUrl?.startsWith("blob:") || previewUrl?.startsWith("data:")) continue;
    attachmentIds.add(attachment.id);
  }
  return attachmentIds.size === 0
    ? EMPTY_IMAGE_RESOURCES
    : Array.from(attachmentIds, (attachmentId) => ({ _tag: "attachment", attachmentId }));
}

/** Handoffs need server URLs even while their message rows are unmounted. */
export function selectHandoffImageResources(
  messages: ReadonlyArray<Pick<ChatMessage, "id" | "role" | "attachments">> | undefined,
  handoffs: Readonly<Record<string, ReadonlyArray<string | undefined>>>,
): ReadonlyArray<AttachmentResource> {
  if (Object.keys(handoffs).length === 0) return EMPTY_IMAGE_RESOURCES;
  const attachmentIds = new Set<string>();
  for (const message of messages ?? []) {
    if (message.role !== "user" || !handoffs[message.id]?.length) continue;
    for (const attachment of message.attachments ?? []) {
      if (isImageAttachment(attachment)) attachmentIds.add(attachment.id);
    }
  }
  return attachmentIds.size === 0
    ? EMPTY_IMAGE_RESOURCES
    : Array.from(attachmentIds, (attachmentId) => ({ _tag: "attachment", attachmentId }));
}

/** Own one mapper per preview stage. Immutable messages retain unchanged preview objects. */
export function createMessageAttachmentPreviewProjector() {
  const attachmentsBySource = new WeakMap<
    ReadonlyArray<ChatAttachment>,
    ReadonlyArray<ChatAttachment>
  >();
  const messagesBySource = new WeakMap<ChatMessage, ChatMessage>();
  return (
    message: ChatMessage,
    previewUrlFor: (attachment: ChatAttachment) => string | undefined,
  ): ChatMessage => {
    const source = message.attachments;
    if (!source || source.length === 0) return message;
    const previous = attachmentsBySource.get(source) ?? source;
    let changed: ChatAttachment[] | undefined;
    let hasOverrides = false;
    for (const [index, attachment] of source.entries()) {
      const previewUrl = previewUrlFor(attachment);
      const sourceUrl = "previewUrl" in attachment ? attachment.previewUrl : undefined;
      const previousAttachment = previous[index]!;
      const previousUrl =
        "previewUrl" in previousAttachment ? previousAttachment.previewUrl : undefined;
      const next =
        !previewUrl || previewUrl === sourceUrl
          ? attachment
          : previewUrl === previousUrl
            ? previousAttachment
            : { ...attachment, previewUrl };
      hasOverrides ||= next !== attachment;
      if (next !== previousAttachment) {
        changed ??= previous.slice();
        changed[index] = next;
      }
    }
    const attachments = hasOverrides ? (changed ?? previous) : source;
    attachmentsBySource.set(source, attachments);
    if (attachments === source) {
      messagesBySource.delete(message);
      return message;
    }
    const previousMessage = messagesBySource.get(message);
    if (previousMessage?.attachments === attachments) return previousMessage;
    const result = { ...message, attachments };
    messagesBySource.set(message, result);
    return result;
  };
}

/** Text and update time do not change a streaming assistant message's row structure. */
export function isStreamingMessageTextUpdate(previous: ChatMessage, next: ChatMessage): boolean {
  if (
    previous.role !== "assistant" ||
    next.role !== "assistant" ||
    !previous.streaming ||
    !next.streaming
  ) {
    return false;
  }
  const { text: _previousText, updatedAt: _previousUpdatedAt, ...previousMetadata } = previous;
  const { text: _nextText, updatedAt: _nextUpdatedAt, ...nextMetadata } = next;
  return shallow(previousMetadata, nextMetadata);
}

/** Text-only assistant/thought chunks keep provenance and execution metadata unchanged. */
export function isStreamingTurnItemTextUpdate(
  previous: OrchestrationV2ProjectedTurnItem,
  next: OrchestrationV2ProjectedTurnItem,
): boolean {
  const { item: previousItem, ...previousSource } = previous;
  const { item: nextItem, ...nextSource } = next;
  if (
    (previousItem.type !== "assistant_message" && previousItem.type !== "reasoning") ||
    (nextItem.type !== "assistant_message" && nextItem.type !== "reasoning") ||
    previousItem.type !== nextItem.type ||
    !previousItem.streaming ||
    !nextItem.streaming ||
    !shallow(previousSource, nextSource) ||
    projectedItemCreatedAt(previous) !== projectedItemCreatedAt(next)
  ) {
    return false;
  }
  const { text: _previousText, updatedAt: _previousUpdatedAt, ...previousMetadata } = previousItem;
  const { text: _nextText, updatedAt: _nextUpdatedAt, ...nextMetadata } = nextItem;
  // Wire decoding can recreate timestamps and attachments on each update.
  // Compare only the changed item's metadata, never the entire transcript.
  return Equal.equals(previousMetadata, nextMetadata);
}

function isIndependentItemUpdate(
  previous: OrchestrationV2ProjectedTurnItem,
  next: OrchestrationV2ProjectedTurnItem,
): boolean {
  if (
    previous.position !== next.position ||
    previous.visibility !== next.visibility ||
    previous.sourceThreadId !== next.sourceThreadId ||
    previous.sourceItemId !== next.sourceItemId ||
    previous.item.id !== next.item.id ||
    previous.item.type !== next.item.type ||
    previous.item.ordinal !== next.item.ordinal ||
    projectedItemCreatedAt(previous) !== projectedItemCreatedAt(next)
  )
    return false;
  // These items cannot answer, deduplicate, or change another entry. Lifecycle
  // and output updates still rebuild grouping, but only reproject their own item.
  switch (next.item.type) {
    case "assistant_message":
      return (
        previous.item.type === "assistant_message" &&
        previous.item.messageId === next.item.messageId &&
        !readsCutText(previous.item)
      );
    case "reasoning":
    case "command_execution":
    case "dynamic_tool":
    case "file_change":
    case "file_search":
    case "web_search":
    case "subagent":
      return true;
    default:
      return false;
  }
}

/** The reply an Antigravity cut notice belongs to. */
function cutNoticeReplyId(item: OrchestrationV2TurnItem) {
  return item.type === "system_notice" && item.id.startsWith(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX)
    ? item.id.slice(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX.length)
    : undefined;
}

/** A cut notice reads its reply's cut text, so a change to either needs the full projection. */
function readsCutText(item: OrchestrationV2TurnItem) {
  return (
    (item.type === "assistant_message" && item.cutText !== undefined) ||
    item.id.startsWith(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX)
  );
}

/**
 * Whether `rows` belong to the same attempts under `next` as under `previous`. Each tool updates
 * its step as it starts and ends, but a row's attempt only depends on where steps sit in the tree.
 */
function stepsKeepAttempts(
  previous: TimelineEntriesInput["nodes"],
  next: TimelineEntriesInput["nodes"],
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): boolean {
  if (previous === next) return true;
  if (previous === undefined || next === undefined || next.length < previous.length) return false;
  for (const [index, before] of previous.entries()) {
    const node = next[index]!;
    if (
      before !== node &&
      (before.id !== node.id ||
        before.rootNodeId !== node.rootNodeId ||
        before.parentNodeId !== node.parentNodeId)
    ) {
      return false;
    }
  }
  if (next.length === previous.length) return true;
  // A row or step can come before the step it names, which then completes its way to an attempt.
  const added = new Set(next.slice(previous.length).map((node) => node.id));
  return !(
    rows.some(({ item }) => item.nodeId !== null && added.has(item.nodeId)) ||
    previous.some((node) => node.parentNodeId !== null && added.has(node.parentNodeId))
  );
}

function reuseTimelineEntries(
  input: TimelineEntriesInput,
  previous: TimelineEntriesProjection,
): TimelineEntry[] | null {
  const before = previous.input;
  if (
    input.visibleTurnItems.length < before.visibleTurnItems.length ||
    (input.optimisticMessages !== before.optimisticMessages &&
      !shallow(
        input.optimisticMessages.filter(appearsInTimeline),
        before.optimisticMessages.filter(appearsInTimeline),
      )) ||
    !shallow(input.anchoredMessages, before.anchoredMessages) ||
    !shallow(input.attachmentUrlById, before.attachmentUrlById) ||
    !shallow(input.attempts, before.attempts) ||
    !stepsKeepAttempts(before.nodes, input.nodes, before.visibleTurnItems) ||
    !shallow(input.plans, before.plans) ||
    !shallow(input.queuedMessageIds, before.queuedMessageIds) ||
    input.liveThoughts !== before.liveThoughts
  ) {
    return null;
  }
  if (input.visibleTurnItems === before.visibleTurnItems) return previous.entries;
  const appended = input.visibleTurnItems.length > before.visibleTurnItems.length;
  // Anchored and optimistic messages need to be interleaved/deduplicated when
  // committed items arrive. Keep the full projection for that transition.
  if (
    appended &&
    (input.optimisticMessages.some(appearsInTimeline) || (input.anchoredMessages?.length ?? 0) > 0)
  ) {
    return null;
  }
  // An answer or a late restart notice may have its other half in the retained prefix.
  if (
    appended &&
    input.visibleTurnItems
      .slice(before.visibleTurnItems.length)
      .some(
        ({ item }) =>
          (item.type === "user_input_request" && item.questionAnswer !== undefined) ||
          (item.type === "user_message" && item.messageId.startsWith("async-answer:")) ||
          isRestartNoticeItem(item) ||
          readsCutText(item),
      )
  )
    return null;
  // A resume can hide a notice. An item delivered out of order can also
  // displace the wake after a restart, bringing the notice back.
  if (
    appended &&
    previous.resumedRestartNotices !== null &&
    !shallow(previous.resumedRestartNotices, resumedRestartNoticeIds(input.visibleTurnItems))
  )
    return null;
  const replacements = new Map<
    OrchestrationV2ProjectedTurnItem,
    OrchestrationV2ProjectedTurnItem
  >();
  const single = visibleTurnItemChangeIndex(before.visibleTurnItems, input.visibleTurnItems);
  const end = single === null || appended ? before.visibleTurnItems.length : single + 1;
  for (let index = single ?? 0; index < end; index++) {
    const previousItem = before.visibleTurnItems[index]!;
    const item = input.visibleTurnItems[index]!;
    if (item === previousItem) continue;
    if (readsCutText(item.item)) return null;
    // A streaming thought has no entry yet, so its text changes nothing.
    if (
      !input.liveThoughts &&
      previousItem.item.type === "reasoning" &&
      item.item.type === "reasoning" &&
      previousItem.item.id === item.item.id &&
      previousItem.item.streaming &&
      item.item.streaming
    ) {
      continue;
    }
    if (!isIndependentItemUpdate(previousItem, item)) return null;
    replacements.set(previousItem, item);
  }
  if (replacements.size === 0 && !appended) return previous.entries;
  // A projected item can be absent from the entries or displaced by hidden
  // work. Walk from the live end until every replacement has been accounted for.
  const entries = appended
    ? previous.entries.concat(
        deriveTimelineEntriesFromVisibleTurnItems({
          ...input,
          visibleTurnItems: input.visibleTurnItems.slice(before.visibleTurnItems.length),
        }),
      )
    : previous.entries.slice();
  for (let index = previous.entries.length - 1; index >= 0 && replacements.size; index--) {
    const entry = entries[index]!;
    const source =
      entry.kind === "message" || entry.kind === "event"
        ? entry.projectedItem
        : entry.kind === "work"
          ? entry.entry.projectedItem
          : undefined;
    if (!source) continue;
    const row = replacements.get(source);
    if (!row) continue;
    replacements.delete(source);
    if (
      entry.kind === "message" &&
      row.item.type === "assistant_message" &&
      isStreamingTurnItemTextUpdate(source, row)
    ) {
      entries[index] = {
        ...entry,
        projectedItem: row,
        message: {
          ...entry.message,
          text: row.item.text,
          updatedAt: DateTime.formatIso(row.item.updatedAt),
        },
      };
    } else {
      const rebuilt = deriveTimelineEntriesFromVisibleTurnItems({
        ...input,
        visibleTurnItems: [row],
        optimisticMessages: [],
        anchoredMessages: [],
      });
      if (rebuilt.length !== 1) return null;
      entries[index] = rebuilt[0]!;
    }
  }
  // A hidden thought becoming visible needs the full projection to place it.
  if (replacements.size) return null;
  return entries;
}

/** Reuse immutable entries during streaming without reordering the canonical v2 sequence. */
export function deriveTimelineEntriesFromVisibleTurnItemsWithState(
  input: TimelineEntriesInput,
  previous: TimelineEntriesProjection | null = null,
): TimelineEntriesProjection {
  if (previous !== null) {
    const entries = reuseTimelineEntries(input, previous);
    if (entries !== null)
      return { input, entries, resumedRestartNotices: previous.resumedRestartNotices };
  }
  const resumedRestartNotices = restartNotices(input.visibleTurnItems);
  const entries = deriveTimelineEntriesFromVisibleTurnItems(
    input,
    previous?.entries,
    resumedRestartNotices,
  );
  if (previous === null || !shallow(input.attachmentUrlById, previous.input.attachmentUrlById)) {
    return { input, entries, resumedRestartNotices };
  }
  // Tool output and lifecycle changes rebuild grouping, but unchanged message
  // objects and previews still let memoized history rows stay mounted.
  const previousMessages = new Map(
    previous.entries.flatMap((entry) =>
      entry.kind === "message" ? [[entry.id, entry] as const] : [],
    ),
  );
  return {
    input,
    resumedRestartNotices,
    entries: entries.map((entry) => {
      if (entry.kind !== "message" || entry.projectedItem === undefined) return entry;
      const before = previousMessages.get(entry.id);
      if (before?.projectedItem !== entry.projectedItem) return entry;
      // A question loaded after its answer turns the plain message into an answer row.
      if (before.message.questionAnswer !== entry.message.questionAnswer) return entry;
      return before.attempt === entry.attempt ? before : { ...entry, message: before.message };
    }),
  };
}

export function inferCheckpointTurnCountByRunId(
  summaries: ReadonlyArray<ThreadCheckpointSummary>,
): Record<string, number> {
  return Object.fromEntries(
    summaries.flatMap((summary) =>
      summary.runId === null ? [] : [[summary.runId, summary.checkpointTurnCount] as const],
    ),
  );
}

export function deriveRevertTurnCountByUserMessageId(input: {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly checkpoints: ReadonlyArray<ThreadCheckpointSummary>;
}): Map<ChatMessage["id"], number> {
  // A missing checkpoint means no git repository: the edit still rewinds the
  // conversation and leaves files alone.
  const rewindableCheckpointByRunId = new Map<RunId, ThreadCheckpointSummary>();
  for (const checkpoint of input.checkpoints) {
    if (checkpoint.status === "ready" || checkpoint.status === "missing") {
      rewindableCheckpointByRunId.set(checkpoint.runId, checkpoint);
    }
  }
  const byUserMessageId = new Map<ChatMessage["id"], number>();
  for (const entry of input.timelineEntries) {
    if (entry.kind !== "message" || entry.message.role !== "user") continue;
    if (entry.message.inputIntent !== "turn_start" && entry.message.inputIntent !== "queued_turn") {
      continue;
    }
    if (entry.message.runId === null) continue;
    const checkpoint = rewindableCheckpointByRunId.get(entry.message.runId);
    if (checkpoint === undefined) continue;
    byUserMessageId.set(entry.message.id, Math.max(0, checkpoint.checkpointTurnCount - 1));
  }
  return byUserMessageId;
}

export function derivePhase(runtime: ThreadRuntimeSummary | null): SessionPhase {
  if (runtime === null) return "disconnected";
  if (
    runtime.status === "preparing" ||
    runtime.status === "starting" ||
    runtime.status === "queued"
  )
    return "connecting";
  if (
    runtime.status === "running" ||
    runtime.status === "waiting" ||
    (runtime.status === "idle" && threadRuntimeHasInterruptibleRun(runtime))
  )
    return "running";
  return "ready";
}

/**
 * Whether web and desktop offer Stop for the active thread. The server settles
 * a preparing or starting run on `run.interrupt` (Orchestrator.dispatchRunInterrupt),
 * so Stop must not wait for the phase to reach "running". A queued thread offers
 * Stop only while an earlier run is still interruptible; Stop targets that run.
 */
export function deriveCanInterruptRunningThread(
  hasActiveThread: boolean,
  runtime: ThreadRuntimeSummary | null,
): boolean {
  return (
    hasActiveThread &&
    (derivePhase(runtime) === "running" || threadRuntimeHasInterruptibleRun(runtime))
  );
}

export type { TurnDiffSummary };
