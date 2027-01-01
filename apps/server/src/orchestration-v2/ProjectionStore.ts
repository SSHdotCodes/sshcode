import { overviewThreadWaitFields } from "../overview/overviewThreadWait.ts";
import { threadLinkShell, withLinkStateOf } from "./ThreadLinks.ts";
import { armedBySetting } from "./limitWait.ts";
import { makeMessageDispatchHistory } from "./MessageDispatchHistory.ts";
import {
  compactMessageSql,
  javascriptTrimWhitespace,
  linkedPullRequestSql,
  retryStatusSql,
  startedAtSql,
} from "../persistence/turnStartSql.ts";
import {
  providerThreadNativeIdSql,
  subagentParentThreadIdSql,
  subagentRootThreadIdSql,
  subagentThreadSql,
  userAuthoredMessageSql,
} from "../persistence/shellReadSql.ts";
import {
  pendingAccountMoveThreadSql,
  pendingProviderThreadSql,
  resultDeliveryRunSql,
  routableSubagentSql,
  shellLiveChildSubagentSql,
  turnDeliverySubagentSql,
  undeliveredSubagentSql,
} from "../persistence/startupLookupSql.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import { isProviderRetryDue, latestProviderRetryAt } from "./ProviderRetry.ts";
import { isShownRunItem } from "./modelSwitch.ts";
import { nodePayloadSql } from "./nodePayload.ts";
import {
  encodeNode,
  isStreamedRowEvent,
  makeStreamedRowStore,
  type StreamedRowEvent,
  touchThread,
} from "./StreamedRows.ts";
import { omitIdleSubagentShells, type IdleSubagentOmission } from "./ShellStream.ts";
import { delegatedTaskRuns, followupRunsByMessage } from "./DelegatedTaskProgress.ts";
import { DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX } from "./delegatedTaskQuestionNotice.ts";
import type { ExecutionResource } from "../execution/ExecutionResources.ts";
import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { MESSAGE_PREVIEW_SCAN_CHARS, messagePreviewLine } from "@t3tools/shared/messagePreview";
import { makeFastEffectDecoder } from "@t3tools/client-runtime/rpc/fast-codec";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import { threadMediaIndex } from "@t3tools/client-runtime/thread-media";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  readToolOutputImage,
} from "@t3tools/shared/toolOutput";
import { applyThreadPullRequestLinkUpdate } from "@t3tools/shared/threadPullRequests";
import { COMMAND_OUTPUT_FAILURE_SCAN_CHARS, projectTurnItemForWire } from "./WireProjection.ts";
import { mapSnapshotRows, shouldYieldSnapshot } from "./mapSnapshotRows.ts";
import * as SubagentRankings from "../subagentRankings/SubagentRankings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { terminalRunRecord } from "../subagentRankings/recording.ts";
import { FLAG_ONLY_GRADING_SINCE } from "../subagentRankings/records.ts";
import { completedFollowUpsSince, rankedRunTaskIds } from "../subagentRankings/runTaskIds.ts";
import * as Stream from "effect/Stream";
import { makeThreadFind, findProjectedThreadItems, type FindRow } from "./ThreadFind.ts";
import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  ThreadMediaPage,
  ChatAttachment,
} from "@t3tools/contracts";
import {
  runRanAfter,
  latestExecutedRun,
  latestRootProviderFailureItem,
  latestUnheldRun,
  providerRetryShellField,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "@t3tools/shared/threadPullRequests";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type {
  ModelSelection,
  CheckpointId,
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  PlanId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellStep,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
} from "@t3tools/contracts";
import {
  AssetResource,
  ChatImageOriginal,
  ImageAttachmentDimensions,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  getThreadMovedFrom,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  isProviderSendTurnSupportedImageMimeType,
  OrchestrationV2AppThreadJson as OrchestrationV2AppThreadJsonSchema,
  OrchestrationV2CheckpointJson as OrchestrationV2CheckpointJsonSchema,
  OrchestrationV2CheckpointScopeJson as OrchestrationV2CheckpointScopeJsonSchema,
  OrchestrationV2ContextHandoffJson as OrchestrationV2ContextHandoffJsonSchema,
  OrchestrationV2ContextTransferJson as OrchestrationV2ContextTransferJsonSchema,
  OrchestrationV2ConversationMessageJson as OrchestrationV2ConversationMessageJsonSchema,
  OrchestrationV2ExecutionNodeJson as OrchestrationV2ExecutionNodeJsonSchema,
  OrchestrationV2PlanArtifact as OrchestrationV2PlanArtifactSchema,
  OrchestrationV2ProviderSessionJson as OrchestrationV2ProviderSessionJsonSchema,
  OrchestrationV2ProviderThreadJson as OrchestrationV2ProviderThreadJsonSchema,
  OrchestrationV2ProviderTurnJson as OrchestrationV2ProviderTurnJsonSchema,
  OrchestrationV2ProviderFailure as OrchestrationV2ProviderFailureSchema,
  OrchestrationV2RunAttemptJson as OrchestrationV2RunAttemptJsonSchema,
  OrchestrationV2RunJson as OrchestrationV2RunJsonSchema,
  OrchestrationV2RuntimeRequestJson as OrchestrationV2RuntimeRequestJsonSchema,
  OrchestrationV2SubagentJson as OrchestrationV2SubagentJsonSchema,
  OrchestrationV2TurnItemJson as OrchestrationV2TurnItemJsonSchema,
  orchestrationV2RunWorkStartedAt,
  preservesThreadActivityTime,
  isOrchestrationV2WorkActive,
  isTerminalRunStatus,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  MessageId,
  RuntimeRequestId,
  CheckpointScopeId,
  ThreadId,
  TurnItemId,
  EnvironmentId,
  NodeId,
  isOverviewThreadId,
  OVERVIEW_THREAD_ID_PREFIX,
} from "@t3tools/contracts";
import {
  createOrchestrationV2TurnItemVisibility,
  rosterSelectsProviderThread,
  selectsProviderThread,
  withPreviousProviderTurnUsage,
  isOrchestrationV2SupersededInterrupt,
} from "@t3tools/shared/orchestrationV2Timeline";
import {
  nativeSubagentActivity,
  derivePendingBackgroundWork,
  deriveTurnWait,
  longRunningWorkForShell,
  type PendingBackgroundChildRun,
  type PendingBackgroundWorkSubagent,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as EffectArray from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { sessionBoxAttention } from "@t3tools/shared/replyAttention";
import { sessionBoxNow } from "@t3tools/shared/sessionBoxes";
import { isClaudeSignedOutMessage } from "../provider/Drivers/ClaudeHome.ts";
import * as BoxFaces from "../sessionBoxes/boxFaces.ts";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import * as ScheduledTaskShells from "../scheduledTasks/ScheduledTaskShells.ts";
import {
  isRepeatingScheduleMessage,
  repeatingScheduleMessageSql,
} from "../scheduledTasks/scheduleMessageId.ts";
import * as ChatTabs from "../sessionBoxes/chatTabs.ts";
import { lookupBoxNaming } from "../sessionBoxes/boxNamerCache.ts";
import { appMonitorCount, appMonitorTasks } from "../monitors/appMonitorCounts.ts";
import { shellLiveProgress } from "../liveProgress/liveProgressStore.ts";
import {
  threadHtmlRenderAttachmentIds,
  threadQuestionImageAttachmentIds,
} from "../attachmentStore.ts";
import {
  decodeThreadHistoryCursor,
  decodeThreadMediaCursor,
  encodeThreadMediaCursor,
  isThreadHistoryUserTurn,
  isConversationHistoryItem,
  matchesHistoryTarget,
  threadHistoryTurnStarts,
  THREAD_HISTORY_MAX_RAW_TURNS,
  THREAD_JUMP_PAGE_POLICY,
  missingInterruptRequests,
  OLDER_THREAD_USER_TURN_LIMIT,
  TARGETED_THREAD_MAX_TURN_ITEMS,
  THREAD_HISTORY_MAX_CHECKPOINT_FILES,
  projectedRowEncodedBytes,
  reachingHistoryPagePolicy,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  type ThreadHistoryPagePolicy,
} from "./threadHistoryPaging.ts";

export class ProjectionStoreApplyEventError extends Schema.TaggedError<ProjectionStoreApplyEventError>()(
  "ProjectionStoreApplyEventError",
  {
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to apply orchestration projection event ${this.eventType}.`;
  }
}

export class ProjectionStoreSetupError extends Schema.TaggedError<ProjectionStoreSetupError>()(
  "ProjectionStoreSetupError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to initialize orchestration projection store.";
  }
}

export class ProjectionStoreThreadNotFoundError extends Schema.TaggedError<ProjectionStoreThreadNotFoundError>()(
  "ProjectionStoreThreadNotFoundError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `No orchestration projection exists for thread ${this.threadId}.`;
  }
}

export class ProjectionStoreHistoryTargetNotFoundError extends Schema.TaggedError<ProjectionStoreHistoryTargetNotFoundError>()(
  "ProjectionStoreHistoryTargetNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "That message is no longer here";
  }
}

export class ProjectionStoreReadError extends Schema.TaggedError<ProjectionStoreReadError>()(
  "ProjectionStoreReadError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read orchestration projection for thread ${this.threadId}.`;
  }
}

/** A stored row that this build cannot read, as opposed to a read that failed. */
export const unreadableRow = (error: unknown): Schema.SchemaError | undefined => {
  let cause = error;
  for (let depth = 0; depth < 4 && Predicate.isObject(cause); depth += 1) {
    if (Schema.isSchemaError(cause)) return cause;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return undefined;
};

/** Logs what a list cannot read of a chat, without its content, and goes on without it. */
export const withoutUnreadable =
  (threadId: string) =>
  <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
    read.pipe(
      Effect.asSome,
      Effect.catch((error) => {
        const unreadable = unreadableRow(error);
        return unreadable === undefined
          ? Effect.fail(error)
          : Effect.logWarning("Left unreadable data of a chat out of the chat list.", {
              threadId,
              issue: unreadable.message,
            }).pipe(Effect.as(Option.none<A>()));
      }),
    );

export class ProjectionStoreNativeSessionReadError extends Schema.TaggedError<ProjectionStoreNativeSessionReadError>()(
  "ProjectionStoreNativeSessionReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to read native session bindings.";
  }
}

export const ProjectionStoreV2Error = Schema.Union([
  ProjectionStoreSetupError,
  ProjectionStoreApplyEventError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreHistoryTargetNotFoundError,
  ProjectionStoreReadError,
  ProjectionStoreNativeSessionReadError,
]);
export type ProjectionStoreV2Error = typeof ProjectionStoreV2Error.Type;

export type ProjectionRecoveryKind =
  | "queued-runs"
  | "steer-when-live"
  | "question-notices"
  | "runtime"
  | "subagent-activity"
  | "subagent-results"
  | "delegated-completions"
  | "unread-steers"
  | "unread-wakes";

interface SubagentActivityState {
  readonly task: OrchestrationV2Subagent;
  readonly item: OrchestrationV2TurnItem | undefined;
  readonly run: OrchestrationV2Run | undefined;
  readonly result: string | null;
}

function activityOnNewestCard(
  cards: ReadonlyArray<Pick<SubagentActivityState, "task" | "item">>,
  run?: OrchestrationV2Run,
  result: string | null = null,
): ReadonlyArray<SubagentActivityState> {
  return cards.flatMap(({ task, item }, index) => {
    const displayed = index === 0 ? run : undefined;
    if (!displayed && !task.childActivity && !(item?.type === "subagent" && item.childActivity))
      return [];
    return [{ task, item, run: displayed, result: displayed ? result : null }];
  });
}

/**
 * The task's own work, such as its turn resumed after a restart, and no activity after its result.
 * A turn the card already shows stays there: with the clock set back it ends before the result too.
 */
const endedWithTask = (run: OrchestrationV2Run, task: OrchestrationV2Subagent) =>
  task.childActivity?.runId !== run.id &&
  isTerminalRunStatus(run.status) &&
  run.completedAt !== null &&
  task.completedAt !== null &&
  DateTime.isLessThanOrEqualTo(run.completedAt, task.completedAt);

/** Persisted state needed for limit recovery, without transcript or fork history. */
export type ProjectionLimitRecoveryCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "lineage"
  | "creationSource"
  | "id"
  | "status"
  | "lastErrorClass"
  | "latestRunId"
  | "usageLimitResetAt"
  | "archivedAt"
  | "settledOverride"
  | "pendingRuntimeRequest"
  | "latestRunCompletedAt"
  | "updatedAt"
  | "limitRecovery"
  | "snoozedUntil"
> & {
  /** Its owner asked it to go on after a usage limit whose time has already passed. */
  readonly autoResumeAtLimit?: true;
};

/** A chat whose latest run stopped because its provider was signed out. */
export interface ProjectionSignedOutStop {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly completedAt: DateTime.Utc;
}

/** Includes legacy remote tasks whose lead was not recorded in lineage. */
export function isLeadManagedTask(
  thread: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "creationSource">,
): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource !== "provider";
}

/** Revalidate after provider I/O, which may outlive the failure or the user's selection. */
export function isCurrentRecoveryStop(
  stop: ProjectionSignedOutStop,
  thread: OrchestrationV2ThreadShell | null,
  // Kept for callers; snooze no longer blocks recovery, so nothing reads the clock.
  _now: DateTime.Utc,
): boolean {
  return (
    thread !== null &&
    !isLeadManagedTask(thread) &&
    thread.status === "failed" &&
    thread.latestRunId === stop.runId &&
    thread.providerInstanceId === stop.providerInstanceId &&
    modelSelectionsEqual(thread.modelSelection, stop.modelSelection) &&
    thread.pendingRuntimeRequest === null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.settledOverride !== "settled"
  );
}

/** Whether Stop, or an agent's interrupt, asked for this run's end. An account move's does not count. */
export const stopWasRequested = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
  turnItems.some((item) => item.type === "run_interrupt_request" && !item.forAccountMove);

/** Whether Stop ended the subagents and monitors too, unlike Send now and Stop reply. */
export const allWorkWasStopped = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
  turnItems.some(
    (item) =>
      item.type === "run_interrupt_request" &&
      !item.forAccountMove &&
      !item.keepHelpers &&
      !item.sendsNext,
  );

/** What tells whether `waitsForSignIn`, read with the run's id. */
export const SIGN_IN_WAIT_ITEMS = [
  "error",
  "run_interrupt_request",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** Whether a sign-out ended this run and nobody has stopped it since, so sign-in goes on with it. */
export const waitsForSignIn = (
  run: Pick<OrchestrationV2Run, "status">,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
) =>
  run.status === "failed" &&
  turnItems.some(
    (item) =>
      item.type === "error" &&
      (item.failure.class === "authentication_error" ||
        isClaudeSignedOutMessage(item.failure.message)),
  ) &&
  !stopWasRequested(turnItems);

/** The thread fields pull request sync reads, for a thread with at least one link. */
export type ProjectionThreadPullRequests = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt" | "pullRequests"
>;

/**
 * Thread activity needed by settlement, without transcript or fork history.
 * Settlement always loads `latestUserAuthoredMessageAt`, so it is required here.
 */
export type ProjectionSettlementCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "lastVisitedAt"
  | "branch"
  | "worktreePath"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "createdAt"
  | "updatedAt"
  | "archivedAt"
  | "settledOverride"
  | "pinnedAt"
  | "autoSettleDisabledAt"
  | "createdBy"
  | "creationSource"
  | "lineage"
  | "snoozedUntil"
  | "snoozedAt"
  | "latestRunId"
  | "limitRecovery"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestUserMessageAt"
  | "status"
  | "activityRunStartedAt"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
> &
  Pick<OrchestrationV2AppThread, "lastSnoozeWakeAt"> & {
    readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  };

const ProjectionCheckpointContext = Schema.Struct({
  runs: Schema.Array(
    OrchestrationV2RunJsonSchema.mapFields(({ id, ordinal, status }) => ({ id, ordinal, status })),
  ),
  checkpointScopes: Schema.Array(
    OrchestrationV2CheckpointScopeJsonSchema.mapFields(({ id, runId, kind, cwd }) => ({
      id,
      runId,
      kind,
      cwd,
    })),
  ),
  checkpoints: Schema.Array(
    OrchestrationV2CheckpointJsonSchema.mapFields(
      ({ scopeId, runId, appRunOrdinal, status, ref }) => ({
        scopeId,
        runId,
        appRunOrdinal,
        status,
        ref,
      }),
    ),
  ),
});
export type ProjectionCheckpointContext = typeof ProjectionCheckpointContext.Type;
const decodeCheckpointContext = Schema.decodeUnknownEffect(ProjectionCheckpointContext);

/** Durable capture targets, without transcript or checkpoint file payloads. */
export interface ProjectionCheckpointCaptureContext {
  readonly run: OrchestrationV2Run | undefined;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  /** Of the ones a capture can ask about: the chat's start, the run before and the run itself. */
  readonly readyCheckpointOrdinals: ReadonlyArray<number>;
  /** Which of those have a checkpoint that belongs to a run, whatever its status. */
  readonly runCheckpointOrdinals: ReadonlyArray<number>;
}

/** Exact durable targets used by interrupt, restart, and steering effects. */
export interface ProjectionProviderControlContext {
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] | undefined;
  readonly providerTurn: OrchestrationV2ProviderTurn | undefined;
  readonly attempt: OrchestrationV2ThreadProjection["attempts"][number] | undefined;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  readonly run: OrchestrationV2Run | undefined;
}

export interface ProjectionProviderControlTarget {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId?: RunAttemptId;
  readonly messageId?: MessageId;
}

export type ProjectionRuntimeRecoveryState = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "attempts"
  | "nodes"
  | "subagents"
  | "providerSessions"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "messages"
  | "turnItems"
> & {
  readonly sharedSessionIds?: ReadonlySet<ProviderSessionId>;
  /** Still needs cleanup, but the client already detached it from this thread. */
  readonly detachedSessionIds?: ReadonlySet<ProviderSessionId>;
};

export type ProjectionPendingUserInputs = Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "nodes" | "turnItems"
>;

export type ProjectionThreadProviderContext = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerSessions" | "providerThreads"
>;
export interface ProjectionRuntimeResponseContext {
  readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined;
  readonly node: OrchestrationV2ThreadProjection["nodes"][number] | undefined;
  readonly item: OrchestrationV2ThreadProjection["turnItems"][number] | undefined;
  readonly session: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
}

/** A question pending on a delegated child thread, with the run that asked it. */
export interface ProjectionPendingChildQuestion {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number];
}

/** Control rows used to accept a send, including a stale explicit steering target. */
export interface MessageDispatchRead {
  readonly messageId?: MessageId | undefined;
  readonly queuedStart?: boolean;
  /** The run whose subagents' results this send delivers. */
  readonly resultDeliveryOf?: RunId | undefined;
  readonly resumeQueue?: boolean;
  readonly followupTaskId?: NodeId;
  readonly checkMaintenanceHistory?: boolean;
  readonly targetRunId?: RunId | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly needsRunHistory: boolean;
  readonly pendingHistoryEdits?: boolean;
}
export interface OwnSubagentId {
  readonly id: NodeId;
  readonly childThreadId: ThreadId | null;
  readonly runId: RunId | null;
}
export interface ProjectionRecordFilter {
  /** The request checks the target. Execution also disposes later snapshots, even on retry. */
  readonly rollback?: {
    readonly checkpointId: CheckpointId;
    readonly phase: "request" | "execute";
  };
  /** Resolve a fork or merge source and its native references in one snapshot. */
  readonly forkSource?: OrchestrationV2ThreadForkSourcePoint;
  /** Archive cancels queued runs, delete cancels all live runs. Both dispose app-owned results. */
  readonly closing?: "archive" | "delete";
  /**
   * What Stop and the settling after it decide by, however long the chat is: the runs a send
   * reads, the named runs (or these attempts' runs) with whatever continues them, and the
   * subagents, provider turns and provider threads with work or a result left. Those named here
   * or by a running item come too.
   */
  readonly stopWork?: {
    readonly runIds?: ReadonlyArray<RunId>;
    readonly attemptIds?: ReadonlyArray<RunAttemptId>;
    readonly subagentIds?: ReadonlyArray<NodeId>;
  };
  readonly activeRunsOnly?: boolean;
  /** The newest runs (at least one for status), the active turn even behind a queue, and the total. */
  readonly recentRunLimit?: number;
  /** A wait starts with the latest run or a named run and follows any later continuations. */
  readonly runsFrom?: "latest" | { readonly runId: RunId };
  /** Runs cancelled at exactly this time: what archiving a chat took out of its queue. */
  readonly runsCancelledAt?: DateTime.Utc;
  /** Runs whose automatic retry is still to come. */
  readonly scheduledRetryRunsOnly?: boolean;
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly providerTurnIds?: ReadonlyArray<ProviderTurnId>;
  readonly providerTurnAttemptIds?: ReadonlyArray<RunAttemptId | null>;
  /** The provider turns of these runs' attempts. */
  readonly providerTurnRunIds?: ReadonlyArray<RunId>;
  /** Only provider turns currently in `running` status. */
  readonly runningProviderTurnsOnly?: boolean;
  /** The provider threads these runs are on. */
  readonly providerThreadRunIds?: ReadonlyArray<RunId>;
  /** Identity-based command decisions do not consume transcript order. */
  readonly unorderedMessages?: boolean;
  readonly nodeIds?: ReadonlyArray<NodeId>;
  readonly nodeRunIds?: ReadonlyArray<RunId>;
  readonly liveNodesOnly?: boolean;
  readonly attemptRunIds?: ReadonlyArray<RunId>;
  readonly runtimeRequestId?: RuntimeRequestId;
  readonly pendingRuntimeRequestsOnly?: boolean;
  /** Resolve pending runtime requests and their matching nodes/cards in one snapshot. */
  readonly pendingRuntimeRequestControls?: boolean;
  readonly pendingIncomingTransfersOnly?: boolean;
  readonly incomingContextTransferSourceThreadId?: ThreadId;
  readonly activeSubagentsOnly?: boolean;
  /** Subagents that failed at this time or later. */
  readonly subagentsFailedSince?: DateTime.Utc;
  readonly unfinishedTaskRunId?: RunId;
  /** The subagents these runs asked for. */
  readonly subagentRunIds?: ReadonlyArray<RunId>;
  readonly subagentChildThreadId?: ThreadId;
  readonly subagentIds?: ReadonlyArray<NodeId>;
  /** Unfinished result deliveries, including those held for a later turn. */
  readonly recoverySubagentsOnly?: boolean;
  /** Turns that carried results, or whose input is a still-open delivery. */
  readonly recoveryRuns?: "carriers" | "consumers";
  /** Runs with a subagent result on its way to the chat. */
  readonly resultDeliveryRunsOnly?: boolean;
  /**
   * One message on its way to the model, in one snapshot: the message and the run it is on, with
   * that run's root node and attempts. For a delivery of subagent results also the run that
   * spawned them, the subagents that run spawned or the delivery names (`taskIds`, else as
   * stored), and both runs' active provider turns.
   */
  readonly messageDelivery?: {
    readonly messageId?: MessageId | undefined;
    readonly parentRunId?: RunId;
    readonly taskIds?: ReadonlyArray<NodeId>;
  };
  /** Resolve the selected queued runs and their records in the same snapshot. */
  readonly queuedControls?: boolean;
  readonly turnItemIds?: ReadonlyArray<OrchestrationV2TurnItem["id"]>;
  readonly turnItemNodeIds?: ReadonlyArray<NodeId>;
  readonly turnItemMessageIds?: ReadonlyArray<MessageId>;
  readonly checkpointScopeIds?: ReadonlyArray<CheckpointScopeId>;
  readonly messageRoles?: ReadonlyArray<OrchestrationV2ConversationMessage["role"]>;
  readonly turnItemRunId?: RunId;
  readonly messageIds?: ReadonlyArray<MessageId>;
  readonly messageRunIds?: ReadonlyArray<RunId>;
  /** Only the last message the user wrote; what a repeating schedule sent in their name is not. */
  readonly latestOwnMessageOnly?: boolean;
  readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
  /** Only work merged from forks into these runs, without earlier provider summaries. */
  readonly mergedIntoRunIds?: ReadonlyArray<RunId | null>;
  readonly runIds?: ReadonlyArray<RunId>;
  readonly turnItemTypes?: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly turnItemStatuses?: ReadonlyArray<OrchestrationV2TurnItem["status"]>;
  // Skips finished tool call, assistant message and reasoning nodes of finished
  // runs. Command decisions only read root, subagent and active-run nodes.
  readonly omitSettledLeafNodes?: boolean;
}

const queueFilter = (runs: readonly OrchestrationV2Run[], filter: ProjectionRecordFilter) => {
  const messageIds = runs.map((run) => run.userMessageId);
  const runIds = runs.map((run) => run.id);
  return {
    ...filter,
    runIds,
    messageIds,
    turnItemMessageIds: messageIds,
    nodeIds: runs.flatMap((run) => (run.rootNodeId === null ? [] : [run.rootNodeId])),
    attemptRunIds: runIds,
    unorderedMessages: true,
  };
};
// The slice orchestration_v2_projection_turn_items_recovery_idx covers.
const ACTIVE_BACKGROUND_WORK_TYPES = ["command_execution", "dynamic_tool", "subagent"] as const;
const ACTIVE_BACKGROUND_WORK_STATUSES = ["pending", "running", "waiting"] as const;
const hasExactly = (
  values: ReadonlyArray<string> | undefined,
  wanted: ReadonlyArray<string>,
): boolean =>
  values !== undefined &&
  values.length === wanted.length &&
  wanted.every((value) => values.includes(value));
type ProjectionNode = OrchestrationV2ThreadProjection["nodes"][number];
type ProjectionRun = OrchestrationV2ThreadProjection["runs"][number];
const settledLeafNodeKinds: ReadonlySet<ProjectionNode["kind"]> = new Set([
  "tool_call",
  "assistant_message",
  "reasoning",
]);
const settledNodeStatuses: ReadonlySet<ProjectionNode["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const activeRunStatuses: ReadonlySet<ProjectionRun["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

// In-memory twin of the omitSettledLeafNodes SQL clause in readCanonicalProjection.
const isSettledLeafNode = (node: ProjectionNode, runs: ReadonlyArray<ProjectionRun>) =>
  settledLeafNodeKinds.has(node.kind) &&
  settledNodeStatuses.has(node.status) &&
  node.runId !== null &&
  !runs.some((run) => run.id === node.runId && activeRunStatuses.has(run.status));
export type ProjectionRecordField = Exclude<
  keyof OrchestrationV2ThreadProjection,
  "thread" | "updatedAt" | "visibleTurnItems" | "openingImages" | "rolledBackRuns"
>;
export type ProjectionRecords<K extends ProjectionRecordField> = Pick<
  OrchestrationV2ThreadProjection,
  K
> & {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly totalRunCount?: number;
};

export interface ProjectionTimelinePageOptions {
  readonly afterPosition?: number;
  readonly fromEnd?: boolean;
  readonly beforePosition?: number;
  readonly itemId?: TurnItemId;
  readonly view?: "messages" | "activity";
  /** In the messages view, the notices between the messages too. */
  readonly includeNotifications?: boolean;
  readonly limit: number;
}
export interface ProjectionTimelinePage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly totalItems: number;
  readonly hasMore: boolean;
}

/** One long-lived chat can own thousands of subagents, and leaving any out understates its usage. */
const USAGE_FAMILY_THREADS_MAX = 16_384;

export interface ShellSnapshotOptions {
  readonly location?: "active" | "archive";
  /** Just the chats that changed in one live list update. Fork sources still contribute counts. */
  readonly threadIds?: ReadonlyArray<ThreadId>;
  /**
   * Reads only this project's threads. Fork sources in other projects still
   * load, so visible item counts match the unscoped snapshot.
   */
  readonly projectId?: ProjectId;
  /**
   * For background sweeps, not clients: skips settled threads before any of
   * their run, item or session rows are read.
   */
  readonly unsettledOnly?: boolean;
  /** Restrict board scans to shells with an activeRunId, including older interruptible runs. */
  readonly interruptibleRunsOnly?: boolean;
  /** Background readers that never display session boxes can skip the preview queries. */
  readonly skipSessionBoxReads?: boolean;
  /** For compact lists without previews or item totals. Both counts are left at zero. */
  readonly skipItemCounts?: boolean;
  /** Navigation still needs previews and whether each chat has any visible history. */
  readonly itemCountLimit?: 1 | undefined;
  /** Overview only uses finished replies newer than its cutoff. Live work remains visible. */
  readonly completedRepliesSince?: number | undefined;
  /**
   * Only the subagent threads sharing this thread's `lineage.rootThreadId`. The thread may be
   * deleted: forks keep a deleted source's root, and their subagent trees still need it.
   */
  readonly subagentFamilyOf?: ThreadId;
  readonly allSubagentThreads?: boolean;
  /** Only chats with a turn that ended since then (ISO, UTC) or has not ended. */
  readonly ranSince?: string;
  /** Leaves subagent threads out before their rows are read. Fork sources still load. */
  readonly excludeSubagents?: boolean;
  /** With `excludeSubagents`, still keep subagents that currently wait on a runtime or secret request. */
  readonly includePendingSubagents?: boolean;
  readonly omitIdleSubagents?: IdleSubagentOmission | undefined;
  readonly worktreePath?: string;
  /**
   * For lists people look at: a damaged chat is left out and logged instead of failing them all.
   * Never for a read that takes a missing chat for a deleted one, such as a worktree clean-up.
   */
  readonly leaveOutUnreadable?: boolean;
}

/** A chat's read mark: when someone last opened it. */
export interface ProjectionReadMark {
  readonly threadId: ThreadId;
  readonly lastVisitedAt: DateTime.Utc | null;
}

/** What the chat visit log records at each opening. */
export interface ProjectionChatVisitSnapshot {
  /** Unarchived, unsettled chats other than subagents, in shell snapshot order. */
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Every unarchived, unsettled chat's read mark, subagents included. */
  readonly readMarks: ReadonlyArray<ProjectionReadMark>;
}

interface NativeSessionBinding {
  readonly providerInstanceId: string;
  readonly nativeId: string;
  readonly threadId: ThreadId;
}

export interface UsageProjectionBinding {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
  readonly parentThreadId: ThreadId | null;
}

export interface InheritedBackgroundTurnItemRoute {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly nodeId: NodeId | null;
}

interface InheritedBackgroundRouteInput {
  readonly threadId: ThreadId;
  readonly currentProviderThreadId: ProviderThreadId;
  readonly currentRunOrdinal: number;
}

/** Match the durable provider thread and only live items from failed or interrupted runs. */
export function selectInheritedBackgroundTurnItems(
  input: InheritedBackgroundRouteInput & {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
): ReadonlyArray<InheritedBackgroundTurnItemRoute> {
  const eligibleRuns = new Set(
    input.runs
      .filter(
        (run) =>
          run.threadId === input.threadId &&
          run.ordinal < input.currentRunOrdinal &&
          (run.status === "interrupted" || run.status === "failed" || run.status === "cancelled"),
      )
      .map((run) => run.id),
  );
  return input.turnItems.flatMap((item) =>
    item.threadId === input.threadId &&
    item.providerThreadId === input.currentProviderThreadId &&
    item.runId !== null &&
    eligibleRuns.has(item.runId) &&
    (item.type === "command_execution" ||
      item.type === "dynamic_tool" ||
      item.type === "subagent") &&
    isOrchestrationV2WorkActive(item.status)
      ? [{ id: item.id, runId: item.runId, nodeId: item.nodeId }]
      : [],
  );
}

export interface HandoffRow {
  readonly automated: number | null;
  readonly fileName: string | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly id: TurnItemId;
  readonly runId: RunId | null;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly payload: string | null;
}

export interface ProjectionStoreV2Shape {
  /** The selector must read any needed bodies inside this same snapshot. */
  readonly withHandoffItems?: <A>(
    threadId: ThreadId,
    runIds: ReadonlyArray<RunId | null>,
    use: (rows: ReadonlyArray<HandoffRow>, load: (row: HandoffRow) => OrchestrationV2TurnItem) => A,
  ) => Effect.Effect<A, ProjectionStoreV2Error>;
  readonly getUsageSubagentRuns: (threadIds: readonly ThreadId[]) => Effect.Effect<
    {
      readonly runs: readonly {
        readonly id: string;
        readonly threadId: ThreadId;
        readonly model: string;
      }[];
      readonly truncated: boolean;
    },
    ProjectionStoreV2Error
  >;
  /** How many subagents of these chats ran on another computer, which has their transcripts. */
  readonly countSubagentsElsewhere: (
    threadIds: readonly ThreadId[],
  ) => Effect.Effect<number, ProjectionStoreV2Error>;

  /** Hard bounds keep panel reads off large history scans on the shared reader. */
  readonly getUsageBindings: (
    threadId: ThreadId,
    instanceIds: readonly ProviderInstanceId[],
    options?: {
      readonly sessionIds?: readonly string[];
      readonly skipFamily?: boolean;
    },
  ) => Effect.Effect<
    { readonly bindings: readonly UsageProjectionBinding[]; readonly truncated: boolean },
    ProjectionStoreV2Error
  >;
  readonly getUsageCompactions: (threadId: ThreadId) => Effect.Effect<
    {
      readonly items: readonly Extract<OrchestrationV2TurnItem, { type: "compaction" }>[];
      readonly truncated: boolean;
    },
    ProjectionStoreV2Error
  >;
  readonly findNativeSessionThreads: (
    sessions: ReadonlyArray<Pick<NativeSessionBinding, "providerInstanceId" | "nativeId">>,
  ) => Effect.Effect<ReadonlyArray<NativeSessionBinding>, ProjectionStoreNativeSessionReadError>;
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  readonly getThreadAttachmentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionStoreV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean | "if-target" | "around" | "around-local",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, ProjectionStoreV2Error>;
  readonly getThreadMediaPage: (
    threadId: ThreadId,
    cursor: string,
  ) => Effect.Effect<ThreadMediaPage, ProjectionStoreV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, ProjectionStoreV2Error>;
  readonly getMessageDispatchProjection: (
    threadId: ThreadId,
    input: MessageDispatchRead,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly hasMessages: (threadId: ThreadId) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly hasStartedRunAfter: (
    threadId: ThreadId,
    ordinal: number,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getLatestProviderTurnOrdinal: (
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getNextTurnItemOrdinal: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** One persisted turn item, or null when the thread has no such item. */
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, ProjectionStoreV2Error>;
  readonly getRunProviderRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "nodes" | "attempts" | "providerTurns">,
    ProjectionStoreV2Error
  >;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ProjectionStoreV2Error>;

  readonly getDelegatedCompletionActivity: (
    threadId: ThreadId,
  ) => Effect.Effect<
    { readonly leadIsLive: boolean; readonly hasWorkingSubagents: boolean },
    ProjectionStoreV2Error
  >;

  /** Newest assignment and any older cards whose display activity needs clearing. */
  readonly getSubagentActivityState: (
    childThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<SubagentActivityState>, ProjectionStoreV2Error>;

  /** Read metadata in the transaction; return a save that runs only after commit, without SQL. */
  readonly prepareSubagentRankings?: (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) => Effect.Effect<Effect.Effect<void>>;
  /**
   * Same contract: returns what clears the shell's cached message boxes for the
   * events' threads. A transaction that applies events must run it after commit.
   */
  readonly prepareMessageBoxInvalidation?: (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) => Effect.Effect<Effect.Effect<void>>;
  /** The direct form takes streamed rows only. */
  readonly apply: NodeSqliteClient.WithDirect<
    (event: OrchestrationV2DomainEvent) => Effect.Effect<void, ProjectionStoreV2Error>,
    (db: NodeSqliteClient.DirectSql, events: ReadonlyArray<StreamedRowEvent>) => void
  >;
  readonly getPullRequestSnapshot: (options: {
    readonly threadId?: ThreadId;
    readonly unsettledOnly?: boolean;
    readonly excludeUnlinkedSubagents?: boolean;
  }) => Effect.Effect<
    {
      readonly snapshotSequence: number;
      readonly threads: ReadonlyArray<typeof PullRequestThread.Type>;
    },
    ProjectionStoreV2Error
  >;
  /** Project and optional worktree of every non-deleted chat, archived chats included. */
  readonly getThreadWorkspaces: () => Effect.Effect<
    ReadonlyArray<typeof ThreadWorkspace.Type>,
    ProjectionStoreV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>;
  /**
   * The unsettled unarchived shell snapshot's top-level chats and every chat's read mark,
   * from one read. Subagents, most of the unsettled list, cost one payload field each
   * instead of their item counts, runs and messages. When restoring prior visits
   * at startup, readMarksOnly skips the candidates and returns an empty threads list.
   */
  readonly getChatVisitSnapshot: (options?: {
    readonly readMarksOnly?: boolean;
  }) => Effect.Effect<ProjectionChatVisitSnapshot, ProjectionStoreV2Error>;
  /**
   * Unarchived chats with a turn in flight, and the model each is set to. It reads
   * the few unfinished runs from their index, so a poll that only wants live chats
   * never pays for the whole chat list on the connection every write shares.
   */
  readonly getLiveThreadModels: () => Effect.Effect<
    ReadonlyArray<LiveThreadModel>,
    ProjectionStoreV2Error
  >;
  /**
   * One row per unfinished run of a live chat (archived ones included: archiving doesn't
   * stop a run), with its id and status, from the same index. Model slots use it
   * to tell runs still on their way to a slot from runs already using one.
   */
  readonly getLiveThreadRuns: () => Effect.Effect<
    ReadonlyArray<LiveThreadRun>,
    ProjectionStoreV2Error
  >;
  /**
   * The named runs, settled or not, archived or not, each with its attempts still
   * underway (the attempt, or its provider turn, pending or running). Model slots
   * end a run's claim only once none of its attempts is active.
   */
  readonly getRunActivity: (
    runIds: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<RunActivity>, ProjectionStoreV2Error>;
  /**
   * Runs the shell snapshot's SQL reads and returns the step that decodes them.
   * Callers that combine the shell with other reads run this inside their own
   * transaction and the returned decode after it commits, so the shared
   * connection is not held while thousands of rows are converted.
   */
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>,
    ProjectionStoreV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, ProjectionStoreV2Error>;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>;
  readonly getProviderRetryCandidates: (
    now: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;
  /**
   * Child threads of local app-owned tasks still recorded as working, whose child has had
   * no queued, starting or running run, and whose task record has not changed, since
   * `idleSince`.
   */
  readonly getIdleDelegatedTaskThreadIds: (
    idleSince: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /**
   * Chats (not deleted) with app-owned subagents another chat could take over: still
   * working or holding an unread result, outside workflows. `count` is their child chats.
   */
  readonly getSubagentTakeoverSources: (options?: {
    readonly includeRemote?: boolean;
    readonly excludeChildThreadIds?: ReadonlyArray<ThreadId>;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly count: number }>,
    ProjectionStoreV2Error
  >;
  /** Current owning chat for a subagent task id, or null when no record exists. */
  readonly getSubagentOwnerThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** The ids of the subagents a chat started itself, oldest first, without reading their records. */
  readonly getOwnSubagentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OwnSubagentId>, ProjectionStoreV2Error>;
  readonly getLimitRecoveryCandidates: (options: {
    readonly now: DateTime.Utc;
    readonly autoResume: boolean;
    readonly snooze: boolean;
    /** With auto-resume, runs that ended since then count although their reset has passed. */
    readonly missedSince?: DateTime.Utc | undefined;
  }) => Effect.Effect<ReadonlyArray<ProjectionLimitRecoveryCandidate>, ProjectionStoreV2Error>;
  /**
   * Chats whose latest run failed since `since` with an error whose message
   * starts with `messagePrefix` (or contains `messageContains`), and that
   * nothing else has picked up: no newer run, no pending request, not
   * archived, settled, snoozed, or a provider's own subagent. Oldest first.
   */
  readonly getSignedOutStops: (
    options: { readonly since: DateTime.Utc } & (
      | { readonly messagePrefix: string }
      | { readonly messageContains: string }
      | { readonly failureClass: OrchestrationV2ProviderFailureClass }
    ),
  ) => Effect.Effect<ReadonlyArray<ProjectionSignedOutStop>, ProjectionStoreV2Error>;
  /** The text of a run's last assistant message, or null. One indexed read. */
  readonly getRunFinalReply: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<string | null, ProjectionStoreV2Error>;
  /** Every candidate, or only `threadId` when a sweep checks one thread. */
  readonly getSettlementCandidates: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionSettlementCandidate>, ProjectionStoreV2Error>;
  /**
   * Active (not deleted, not archived) threads with at least one pull request
   * link, in shell snapshot order, or only `threadId` when given. Skips run,
   * message and item reads.
   */
  readonly getThreadsWithPullRequests: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadPullRequests>, ProjectionStoreV2Error>;
  /** Admissions committed with the child's launch effects, including deleted owners. */
  readonly getExecutionResources: (
    threadId?: ThreadId,
    pinsOnly?: boolean,
  ) => Effect.Effect<ReadonlyArray<ExecutionResource>, ProjectionStoreV2Error>;
  /**
   * The given subagent threads with work left in their subtree: a live run, live background tool
   * work, an unfinished subagent, or one of `liveThreadIds` (monitor owners). Stop skips the rest.
   */
  readonly getSubagentThreadsWithLiveWork: (
    threadIds: ReadonlyArray<ThreadId>,
    liveThreadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlySet<ThreadId>, ProjectionStoreV2Error>;
  /**
   * Active (not deleted, not archived) threads that have a worktree path, the
   * same threads as the shell snapshot's `threads`. Reads only the thread rows,
   * so callers can check who uses a path without a shell snapshot.
   */
  readonly getThreadWorktreePaths: (options?: {
    /** Before cleanup, fail if a chat in this project or an unknown project has no readable path. */
    readonly protectProjectId?: ProjectId;
    readonly includeArchived?: boolean;
    /** Deleted threads too; one the user deleted may have kept its checkout. */
    readonly includeDeleted?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
    ProjectionStoreV2Error
  >;
  /**
   * Every folder a chat (not deleted; archived ones too) has as its worktree, in a checkpoint or
   * in a session that has not stopped, with the chats that use it. `folder` is null for chats
   * without a worktree: they work in their project's folder.
   */
  readonly getChatFolders: () => Effect.Effect<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly folder: string | null;
      readonly threadIds: ReadonlyArray<ThreadId>;
    }>,
    ProjectionStoreV2Error
  >;
  /**
   * What starting this run decides by. `runs`, with their attempts and provider turns, are the
   * ones those decisions name, not the chat's whole history.
   */
  readonly getTurnStartContext: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "messages"
      | "checkpointScopes"
      | "contextHandoffs"
      | "contextTransfers"
      | "turnItems"
    > & {
      readonly hasConversation: boolean;
      /** Finished subagents whose late messages this turn may still route; `subagents` holds only those with a result to deliver. */
      readonly relatedThreadIds: ReadonlyArray<ThreadId>;
      readonly relatedProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    },
    ProjectionStoreV2Error
  >;
  readonly getTurnStartHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  /**
   * Adds up `cost` over a chat's turn-start history, newest first and a slice at a time, so a
   * chat with tens of thousands of items does not hold up the server. Stops once the sum passes
   * `enough`; until then the result is the cost of the whole history.
   */
  readonly sumTurnStartHistory: (
    threadId: ThreadId,
    cost: (items: ReadonlyArray<OrchestrationV2TurnItem>) => number,
    enough: number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly getInheritedBackgroundTurnItems: (
    input: InheritedBackgroundRouteInput,
  ) => Effect.Effect<ReadonlyArray<InheritedBackgroundTurnItemRoute>, ProjectionStoreV2Error>;
  readonly getRuntimeRecoveryProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRuntimeRecoveryState, ProjectionStoreV2Error>;
  readonly getRunAttemptState: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<OrchestrationV2Run, "status" | "activeAttemptId"> | undefined,
    ProjectionStoreV2Error
  >;
  /** One run's status and the provider and model it runs on, by key; undefined when absent. */
  readonly getRunModel: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    | {
        readonly status: OrchestrationV2Run["status"];
        readonly providerInstanceId: string;
        readonly model: string;
      }
    | undefined,
    ProjectionStoreV2Error
  >;
  readonly getPendingNativeUserInputs: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<ProjectionPendingUserInputs, ProjectionStoreV2Error>;
  readonly getPlan: (
    threadId: ThreadId,
    planId: PlanId,
  ) => Effect.Effect<OrchestrationV2PlanArtifact | undefined, ProjectionStoreV2Error>;
  /** Proposed plans that still wait for the user; they mark their chat "Plan ready". */
  readonly getOpenProposedPlans: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2PlanArtifact>, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest: (
    threadId: ThreadId,
    requestId: TurnItemId,
    resultId: TurnItemId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** True when the projection already stores this exact node, so a write would change nothing. */
  readonly isNodeStored: (
    node: OrchestrationV2ExecutionNode,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getRuntimeRequest: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<
    OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined,
    ProjectionStoreV2Error
  >;
  /** Pending delegated questions, newest first; the cursor excludes the last returned row. */
  readonly getPendingChildQuestions: (
    limit: number,
    before?: { readonly createdAt: DateTime.Utc; readonly requestId: RuntimeRequestId },
  ) => Effect.Effect<ReadonlyArray<ProjectionPendingChildQuestion>, ProjectionStoreV2Error>;
  /** Every open secret card in a chat that is neither archived nor deleted, oldest first. */
  readonly getOpenSecretRequests: Effect.Effect<
    ReadonlyArray<Extract<OrchestrationV2TurnItem, { type: "secret_request" }>>,
    ProjectionStoreV2Error
  >;
  readonly getProviderControlContext: (
    threadId: ThreadId,
    target: ProjectionProviderControlTarget,
  ) => Effect.Effect<ProjectionProviderControlContext, ProjectionStoreV2Error>;
  readonly getRunningTurnContext: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<ProjectionProviderControlContext, "run" | "providerThread" | "providerTurn">,
    ProjectionStoreV2Error
  >;
  readonly getThreadProviderContext: (
    threadId: ThreadId,
    targetInstanceId?: ProviderInstanceId,
  ) => Effect.Effect<ProjectionThreadProviderContext, ProjectionStoreV2Error>;
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, ProjectionStoreV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, ProjectionStoreV2Error>;
  readonly getCheckpointCaptureContext: (
    threadId: ThreadId,
    target: { readonly runId: RunId; readonly scopeId: CheckpointScopeId },
  ) => Effect.Effect<ProjectionCheckpointCaptureContext, ProjectionStoreV2Error>;
  readonly getRunMessage: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, ProjectionStoreV2Error>;
  readonly canStartQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /**
   * The context window this provider instance last reported for any thread, for providers
   * that report it only after a turn. Undefined when none has, or the read fails.
   */
  readonly getReportedContextWindow?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<number | undefined>;
  readonly getRecoveryThreadIds: (
    kind: ProjectionRecoveryKind,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /** Chats with a pending question asked or kept open at `since` or later. */
  readonly getOpenQuestionThreadIds: (
    since: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly getUnreadableThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  /** Transcript reads need only the thread and its full visible timeline. */
  readonly getThreadSnapshot: (
    threadId: ThreadId,
    view?: "transcript",
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: {
      /** Row fallback for histories without turn starts. */
      readonly rowLimit: number;
      /** User-turn window, with extra anchors for the inclusive cursor and has-more check. */
      readonly userTurnLimit?: number | undefined;
      readonly anchorItemId?: TurnItemId | undefined;
      readonly anchorThreadId?: ThreadId | undefined;
      readonly requiredRunId?: RunId | undefined;
      /** Trim fields discarded by wire projection before crossing the SQLite worker boundary. */
      readonly forWire?: boolean | undefined;
    },
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
}

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "t3/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

/** A follow-up task, not the child's original one, whose unbound run has ended. */
function lostFollowupSettled(
  child: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  task: OrchestrationV2Subagent,
): boolean {
  const forkedFrom = child.thread.forkedFrom;
  return (
    forkedFrom?.type === "node" &&
    task.id !== forkedFrom.nodeId &&
    followupRunsByMessage(child, task).some((run) => isTerminalRunStatus(run.status))
  );
}

/**
 * Whether a start may send this queued run by itself. A message held by hand, by a failure or by an
 * old build waits for the user, often for months, so a start need not open its chat. Overview has
 * no queue to resume, and a start clears what old servers left there.
 */
const startCanReleaseRun = (
  run: Pick<OrchestrationV2Run, "threadId" | "queueHeld" | "queueHoldReason">,
) =>
  run.queueHeld !== true ||
  run.queueHoldReason?.kind === "restart" ||
  run.queueHoldReason?.kind === "background_work" ||
  isOverviewThreadId(run.threadId);

function needsRecovery(
  projection: OrchestrationV2ThreadProjection,
  kind: ProjectionRecoveryKind,
  parent?: Pick<OrchestrationV2ThreadProjection, "subagents" | "contextTransfers">,
): boolean {
  if (projection.thread.deletedAt !== null) return false;
  switch (kind) {
    case "subagent-activity":
      return (
        (projection.thread.lineage.relationshipToParent === "subagent" &&
          projection.runs.some((run) => !isTerminalRunStatus(run.status))) ||
        projection.turnItems.some(
          (item) => item.type === "subagent" && item.childActivity?.status === "running",
        )
      );
    case "queued-runs":
      return (
        projection.thread.archivedAt === null &&
        projection.runs.some((run) => run.status === "queued" && startCanReleaseRun(run)) &&
        !projection.runs.some((run) =>
          ["preparing", "starting", "running", "waiting"].includes(run.status),
        )
      );
    case "steer-when-live":
      return projection.runs.some(
        (run) => run.status === "queued" && run.steerWhenLiveRunId !== undefined,
      );
    case "question-notices":
      return projection.runs.some(
        (run) =>
          run.status === "queued" &&
          run.userMessageId.startsWith(DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX),
      );
    case "unread-steers":
      return projection.turnItems.some(
        (item) =>
          item.type === "user_message" &&
          item.status === "pending" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
          projection.runs.some((run) => run.id === item.runId && isTerminalRunStatus(run.status)),
      );
    case "unread-wakes": {
      const latest = latestExecutedRun(projection.runs);
      return (
        (latest?.status === "cancelled" ||
          latest?.status === "completed" ||
          latest?.status === "interrupted") &&
        projection.turnItems.some(
          (item) =>
            item.type === "notification" &&
            item.runId === latest.id &&
            (latest.status === "cancelled" || item.status === "pending"),
        )
      );
    }
    case "delegated-completions":
      return (
        projection.runs.some((run) => run.delegatedCompletion?.delivery != null) ||
        projection.subagents.some(
          (task) =>
            task.origin === "app_owned" &&
            (task.completionDelivery?.withNextTurn ||
              (task.completionWake ?? "settled_only") === "settled_only") &&
            ["completed", "failed", "cancelled", "interrupted"].includes(task.status) &&
            !["acknowledged", "delivered", "disposed"].includes(
              task.completionDelivery?.state ?? "pending",
            ),
        )
      );
    case "subagent-results": {
      const parentThreadId = projection.thread.lineage.parentThreadId;
      return (
        projection.thread.lineage.relationshipToParent === "subagent" &&
        projection.thread.lineage.parentEnvironmentId === undefined &&
        parentThreadId !== null &&
        projection.thread.forkedFrom?.type === "node" &&
        ((parent?.subagents ?? []).some(
          (task) =>
            task.origin === "app_owned" &&
            task.result === null &&
            task.childThreadId === projection.thread.id &&
            projection.runs.some(
              (run) =>
                run.delegatedTaskId === task.id &&
                ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
                  run.status,
                ),
            ),
        ) ||
          (parent?.subagents ?? []).some(
            (task) =>
              task.origin === "app_owned" &&
              task.result === null &&
              task.childThreadId === projection.thread.id &&
              lostFollowupSettled(projection, task),
          ) ||
          (["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
            latestUnheldRun(projection.runs)?.status ?? "idle",
          ) &&
            ![...projection.contextTransfers, ...(parent?.contextTransfers ?? [])].some(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === projection.thread.id &&
                transfer.targetThreadId === parentThreadId,
            )))
      );
    }
    case "runtime":
      return (
        projection.runs.some(
          (run) =>
            ["preparing", "starting", "running", "waiting"].includes(run.status) ||
            (run.status === "queued" && run.queueHeld !== true),
        ) ||
        projection.runtimeRequests.some(
          (request) =>
            request.status === "pending" && request.responseCapability.type !== "message",
        ) ||
        projection.subagents.some(
          (subagent) =>
            subagent.origin === "provider_native" &&
            ["pending", "running", "waiting"].includes(subagent.status),
        ) ||
        projection.providerSessions.some(
          (session) => session.status !== "stopped" && session.status !== "error",
        ) ||
        projection.providerThreads.some(
          (thread) =>
            thread.status === "active" || (thread.pendingBackgroundTasks?.length ?? 0) > 0,
        ) ||
        projection.turnItems.some(
          (item) =>
            ["command_execution", "dynamic_tool", "subagent"].includes(item.type) &&
            ["pending", "running", "waiting"].includes(item.status) &&
            !projection.runs.some((run) => run.id === item.runId && run.status === "rolled_back"),
        )
      );
  }
}

function upsertById<T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }

  const updated = [...items];
  updated[index] = next;
  return updated;
}

export function upsertProviderTurn(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): Array<OrchestrationV2ProviderTurn> {
  const current = turns.find((turn) => turn.id === next.id);
  // A declined steer only updates availability. A terminal provider event
  // may have committed since the orchestrator read the running turn.
  if (current !== undefined && next.status === "running" && next.steeringUnavailable === true) {
    return upsertById(turns, {
      ...current,
      steeringUnavailable: true,
    });
  }
  const tokenUsage = withPreviousProviderTurnUsage(current, next).tokenUsage;
  const generation = next.generation ?? current?.generation;
  const steeringUnavailable = next.steeringUnavailable ?? current?.steeringUnavailable;
  return upsertById(turns, {
    ...next,
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
    ...(generation === undefined ? {} : { generation }),
    ...(steeringUnavailable === undefined ? {} : { steeringUnavailable }),
  });
}

/** A stale run snapshot must not erase fields that other events recorded on the run. */
/**
 * A run an older server undid has no record of when. A later update, as when its chat is archived,
 * must not guess it: chats forked before or after that undo would gain or lose turns.
 */
const undoneAtUnknownTime = (current: typeof StoredRun.Type | undefined) =>
  current?.status === "rolled_back" && current.rolledBackAfterOrdinal === undefined;

function preserveRunRecordedFields(
  current: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): OrchestrationV2Run {
  if (current === undefined) return next;
  return {
    ...next,
    // A follow-up can bind its task to a run that is already going (a message
    // steered into it). That run's own later updates come from an older copy
    // and must not drop the binding, or the task never settles.
    ...(next.delegatedTaskId === undefined && current.delegatedTaskId !== undefined
      ? { delegatedTaskId: current.delegatedTaskId }
      : {}),
    ...(next.delegatedLimitContinuationOfRunId === undefined &&
    current.delegatedLimitContinuationOfRunId !== undefined
      ? { delegatedLimitContinuationOfRunId: current.delegatedLimitContinuationOfRunId }
      : {}),
    ...(next.carriedTaskIds === undefined && current.carriedTaskIds !== undefined
      ? { carriedTaskIds: current.carriedTaskIds }
      : {}),
    ...(next.carriedStopTaskIds === undefined && current.carriedStopTaskIds !== undefined
      ? { carriedStopTaskIds: current.carriedStopTaskIds }
      : {}),
    ...(next.delegatedCompletion === undefined && current.delegatedCompletion !== undefined
      ? { delegatedCompletion: current.delegatedCompletion }
      : {}),
    ...(next.restartCancelledBackgroundWork === undefined &&
    current.restartCancelledBackgroundWork !== undefined
      ? { restartCancelledBackgroundWork: current.restartCancelledBackgroundWork }
      : {}),
    ...(next.explicitQueue === undefined && current.explicitQueue !== undefined
      ? { explicitQueue: current.explicitQueue }
      : {}),
  };
}

function preserveCompletionDelivery(
  current: OrchestrationV2Subagent | undefined,
  next: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (next.completionDelivery !== undefined || current?.completionDelivery === undefined) {
    return next;
  }
  return { ...next, completionDelivery: current.completionDelivery };
}

export function emptyProjection<
  E extends Pick<
    Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
    "payload" | "occurredAt"
  >,
>(event: E): OrchestrationV2ThreadProjection {
  return {
    thread: event.payload,
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: event.occurredAt,
  };
}

export function applyToProjection(
  projection: OrchestrationV2ThreadProjection,
  event: OrchestrationV2DomainEvent,
): OrchestrationV2ThreadProjection {
  const base = preservesThreadActivityTime(event)
    ? projection
    : {
        ...projection,
        thread: { ...projection.thread, updatedAt: event.occurredAt },
        updatedAt: event.occurredAt,
      };

  switch (event.type) {
    case "thread.pull-request-link-updated":
      return {
        ...base,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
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
      return {
        ...base,
        thread:
          event.threadLinkChanged === true
            ? event.payload
            : withLinkStateOf(event.payload, projection.thread),
      };
    case "thread.created":
      return { ...base, thread: withLinkStateOf(event.payload, undefined) };
    // Visited tracking is read state, not activity: skip the updatedAt bump so
    // viewing a thread does not surface it as recently active.
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.marked-unread":
      return {
        ...projection,
        thread: withLinkStateOf(event.payload, projection.thread),
      };
    case "run.created":
    case "run.updated": {
      const current: typeof StoredRun.Type | undefined = base.runs.find(
        (run) => run.id === event.payload.id,
      );
      const run = preserveRunRecordedFields(current, event.payload);
      const stored =
        run.status === "rolled_back" && !undoneAtUnknownTime(current)
          ? {
              ...run,
              rolledBackAfterOrdinal:
                current?.rolledBackAfterOrdinal ??
                // A copy hidden at startup was never part of any later fork.
                (event.cleanup
                  ? run.ordinal
                  : base.runs.reduce(
                      (last, candidate) =>
                        isTerminalRunStatus(candidate.status)
                          ? Math.max(last, candidate.ordinal)
                          : last,
                      run.ordinal,
                    )),
            }
          : run;
      return withLocalVisibleTurnItems({
        ...base,
        thread: selectsProviderThread(current, event.payload)
          ? { ...base.thread, activeProviderThreadId: event.payload.providerThreadId }
          : base.thread,
        runs: upsertById(base.runs, stored),
      });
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
    case "run-attempt.updated":
      return withLocalVisibleTurnItems({
        ...base,
        attempts: upsertById(base.attempts, event.payload),
      });
    case "node.updated":
      return {
        ...base,
        nodes: upsertById(base.nodes, event.payload),
      };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertById(
          base.subagents,
          preserveCompletionDelivery(
            base.subagents.find((task) => task.id === event.payload.id),
            event.payload,
          ),
        ),
      };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertById(base.providerSessions, event.payload),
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
        providerThreads: upsertById(base.providerThreads, event.payload),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertProviderTurn(base.providerTurns, event.payload),
      };
    case "runtime-request.updated":
      return {
        ...base,
        runtimeRequests: upsertById(base.runtimeRequests, event.payload),
      };
    case "message.updated":
      return {
        ...base,
        messages: upsertById(base.messages, event.payload),
      };
    case "turn-item.updated":
      return withLocalVisibleTurnItems({
        ...base,
        turnItems: upsertById(base.turnItems, event.payload),
      });
    case "plan.updated":
      return {
        ...base,
        plans: upsertById(base.plans, event.payload),
      };
    case "checkpoint-scope.created":
      return {
        ...base,
        checkpointScopes: upsertById(base.checkpointScopes, event.payload),
      };
    case "checkpoint.captured":
      return {
        ...base,
        checkpoints: upsertById(base.checkpoints, event.payload),
      };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return {
        ...base,
        contextHandoffs: upsertById(base.contextHandoffs, event.payload),
      };
    case "context-transfer.created":
    case "context-transfer.updated":
      return {
        ...base,
        contextTransfers: upsertById(base.contextTransfers, event.payload),
      };
  }
}

/**
 * Replay state for entities whose persisted projection is shared across thread bindings.
 *
 * Provider sessions are process-scoped: one session row can be bound to several app
 * threads. Updating that row changes what every bound thread reads, even though the
 * application event itself belongs to one thread stream. Keeping the binding index here
 * makes in-memory replay match the normalized SQL projection without scanning every
 * thread for every session event.
 */
/**
 * Whether the thread's queue holds a run the settle command would refuse: a
 * queued run whose user message is a regular one. Notifications and delegated
 * completions are automatic messages the settle command cancels, so they do
 * not block. Mirrors the settle command's queue check and the SQL candidate
 * query's queued-run exclusion; keep the three in step.
 */
export function projectionHasBlockingQueuedRun(projection: {
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["runs"][number], "status" | "userMessageId">
  >;
  readonly messages: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["messages"][number],
      "id" | "notification" | "delegatedCompletion"
    >
  >;
}): boolean {
  const automaticMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.notification !== undefined || message.delegatedCompletion !== undefined,
      )
      .map((message) => message.id),
  );
  return projection.runs.some(
    (run) => run.status === "queued" && !automaticMessageIds.has(run.userMessageId),
  );
}

export interface ProjectionReplayState {
  readonly projections: Map<ThreadId, OrchestrationV2ThreadProjection>;
  readonly providerSessionThreadIds: Map<ProviderSessionId, ReadonlySet<ThreadId>>;
}

function makeProjectionReplayState(): ProjectionReplayState {
  return {
    projections: new Map(),
    providerSessionThreadIds: new Map(),
  };
}

function applyToProjectionReplayState(
  state: ProjectionReplayState,
  event: OrchestrationV2DomainEvent,
): boolean {
  if (event.type === "thread.created" && !state.projections.has(event.threadId)) {
    state.projections.set(event.threadId, emptyProjection(event));
    return true;
  }

  const current = state.projections.get(event.threadId);
  if (current === undefined) {
    return false;
  }

  let next = applyToProjection(current, event);
  if (event.type === "provider-session.updated") {
    const boundThreadIds = state.providerSessionThreadIds.get(event.payload.id);
    if (boundThreadIds?.has(event.threadId) !== true) {
      // The SQL projection updates the global session row but does not implicitly
      // create a thread binding for an update event.
      next = { ...next, providerSessions: current.providerSessions };
    }
  }
  state.projections.set(event.threadId, next);

  switch (event.type) {
    case "provider-session.attached": {
      const boundThreadIds = new Set(state.providerSessionThreadIds.get(event.payload.id) ?? []);
      boundThreadIds.add(event.threadId);
      state.providerSessionThreadIds.set(event.payload.id, boundThreadIds);
      for (const threadId of boundThreadIds) {
        if (threadId === event.threadId) continue;
        const projection = state.projections.get(threadId);
        if (projection === undefined) continue;
        state.projections.set(threadId, {
          ...projection,
          providerSessions: upsertById(projection.providerSessions, event.payload),
        });
      }
      break;
    }
    case "provider-session.updated": {
      const boundThreadIds = state.providerSessionThreadIds.get(event.payload.id) ?? [];
      for (const threadId of boundThreadIds) {
        if (threadId === event.threadId) continue;
        const projection = state.projections.get(threadId);
        if (projection === undefined) continue;
        state.projections.set(threadId, {
          ...projection,
          providerSessions: upsertById(projection.providerSessions, event.payload),
        });
      }
      break;
    }
    case "provider-session.detached": {
      const boundThreadIds = new Set(
        state.providerSessionThreadIds.get(event.payload.providerSessionId) ?? [],
      );
      boundThreadIds.delete(event.threadId);
      if (boundThreadIds.size === 0) {
        state.providerSessionThreadIds.delete(event.payload.providerSessionId);
      } else {
        state.providerSessionThreadIds.set(event.payload.providerSessionId, boundThreadIds);
      }
      break;
    }
  }

  return true;
}

type PayloadRow = {
  readonly payload_json: string;
};

type ShellThreadRow = {
  readonly thread_id: string;
  readonly payload_json: string;
  readonly forked_from_run_source_thread_id: string | null;
  readonly fork_run_id: string | null;
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly latest_run_requested_at: string | null;
  readonly latest_run_started_at: string | null;
  readonly latest_run_completed_at: string | null;
  readonly active_run_id: string | null;
  readonly active_run_provider_instance_id: string | null;
  readonly activity_run_status: string | null;
  readonly active_run_status: string | null;
  readonly activity_run_started_at: string | null;
  readonly last_error: string | null;
  readonly terminal_failure_payload_json: string | null;
  readonly blocking_run_id: string | null;
  readonly blocking_run_requested_at: string | null;
  readonly blocking_run_started_at: string | null;
  readonly blocking_run_completed_at: string | null;
  readonly blocking_failure_payload_json: string | null;
  readonly pending_request_payload_json: string | null;
  readonly pending_secret_request_payload_json: string | null;
  readonly latest_user_message_at: string | null;
  readonly latest_user_authored_message_at: string | null;
  readonly has_actionable_proposed_plan: number;
  readonly item_count: number;
  readonly runless_item_count: number;
};

type ShellLiveChildSubagentRow = {
  readonly finished_siblings: number;
  readonly failed_siblings: number;
  readonly stopped_siblings: number;
  readonly subagent_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly child_thread_id: string | null;
  readonly started_at: string | null;
  readonly limit_reset_at: string | null;
  readonly limit_plan_name: string | null;
  readonly status: OrchestrationV2Subagent["status"];
  readonly child_status: OrchestrationV2Subagent["status"] | null;
  readonly wake_state: NonNullable<OrchestrationV2Subagent["completionDelivery"]>["state"] | null;
  readonly title: string | null;
  readonly prompt: string | null;
  readonly remote_environment_id: string | null;
};

type SettlementThreadRow = Pick<
  ShellThreadRow,
  | "thread_id"
  | "payload_json"
  | "latest_run_id"
  | "latest_run_status"
  | "latest_run_requested_at"
  | "latest_run_started_at"
  | "latest_run_completed_at"
  | "latest_user_message_at"
  | "latest_user_authored_message_at"
>;

type ShellRunItemCountRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly item_count: number;
};

const isAssetResource = Schema.is(AssetResource);
const decodeImageOriginal = Schema.decodeUnknownOption(Schema.fromJsonString(ChatImageOriginal));
const decodeSentSize = Schema.decodeUnknownOption(Schema.fromJsonString(ImageAttachmentDimensions));
const decodeRankingFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderFailureSchema),
);
const decodeMarkdownOccurrence = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Literal("markdown"), Schema.Number])),
);

type MediaTimelineRow = Parameters<typeof threadMediaIndex>[0]["visibleTurnItems"][number];

/** Bound metadata and never emit inline data URLs in a media history response. */
export function selectThreadMediaPage(input: {
  readonly rows: ReadonlyArray<MediaTimelineRow>;
  readonly cursor: string;
  readonly end?: number;
  readonly wide?: boolean;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
}): ThreadMediaPage {
  let partial = false;
  const items = threadMediaIndex(
    { visibleTurnItems: input.rows, messages: [] },
    { workspaceRoot: "." },
  ).flatMap((item): Array<ThreadMediaPage["items"][number]> => {
    if (item.id.length > 4096 || item.mimeType.length > 100) {
      partial = true;
      return [];
    }
    if (item.target.type === "url") {
      if (
        /^data:image\//i.test(item.target.url) &&
        isProviderSendTurnSupportedImageMimeType(item.mimeType)
      ) {
        const occurrence = Option.getOrNull(decodeMarkdownOccurrence(item.id));
        const comma = item.target.url.indexOf(",");
        if (
          occurrence &&
          Number.isSafeInteger(occurrence[2]) &&
          occurrence[2] >= 0 &&
          comma > 0 &&
          comma < 128 &&
          /;base64$/i.test(item.target.url.slice(0, comma)) &&
          item.target.url.length - comma - 1 <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH &&
          /^[a-z0-9+/]*={0,2}$/i.test(item.target.url.slice(comma + 1))
        ) {
          return [
            {
              ...item,
              name: "Embedded image",
              target: {
                type: "asset" as const,
                resource: {
                  _tag: "message-inline-image" as const,
                  threadId: item.sourceThreadId,
                  itemId: item.sourceItemId,
                  index: occurrence[2],
                },
              },
            },
          ];
        }
      }
      if (!/^(?:https?:\/\/|\/\/)/i.test(item.target.url) || item.target.url.length > 2048) {
        partial = true;
        return [];
      }
    } else if (
      !isAssetResource(item.target.resource) ||
      (item.target.srcFragment?.length ?? 0) > 1024
    ) {
      partial = true;
      return [];
    }
    return [{ ...item, name: item.name.slice(0, 255) }];
  });
  const end = Math.min(input.end ?? items.length, items.length);
  const start = Math.max(0, end - 64);
  return {
    items: items.slice(start, end),
    nextCursor:
      start > 0 ? encodeThreadMediaCursor(input.cursor, start, input.wide) : input.nextCursor,
    hasMoreHistory: start > 0 || input.hasMoreHistory,
    ...(partial ? { partial: true as const } : {}),
  };
}

const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, id: Schema.String })),
  ),
);
const encodeNativeSessionSelectors = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ providerInstanceId: Schema.String, nativeId: Schema.String })),
  ),
);
const encodeNullableIds = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
);
const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const encodeThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
const encodeRunPayload = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2RunJsonSchema));
const encodeRestartCancelledBackgroundWork = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.restartCancelledBackgroundWork),
);
const encodeRunAttemptPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const nodePayload = nodePayloadSql();
const nodePayloadOfNode = nodePayloadSql("node");
export const encodeSubagentPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const encodeProviderSessionPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
// Both statements bind the same columns in insert order. A progress update usually keeps
// the same chat, owner and session. Leave their indexes alone unless a binding changes.
const UPDATE_PROVIDER_THREAD = `
  UPDATE orchestration_v2_projection_provider_threads
  SET status = ?8, first_run_ordinal = ?9, last_run_ordinal = ?10, updated_at = ?11, payload_json = ?12
  WHERE provider_thread_id = ?1 AND thread_id IS ?2 AND owner_node_id IS ?3
    AND provider IS ?4 AND driver IS ?5 AND provider_instance_id IS ?6 AND provider_session_id IS ?7`;
const UPSERT_PROVIDER_THREAD = `
  INSERT INTO orchestration_v2_projection_provider_threads (
    provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
    provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(provider_thread_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    owner_node_id = excluded.owner_node_id,
    provider = excluded.provider,
    driver = excluded.driver,
    provider_instance_id = excluded.provider_instance_id,
    provider_session_id = excluded.provider_session_id,
    status = excluded.status,
    first_run_ordinal = excluded.first_run_ordinal,
    last_run_ordinal = excluded.last_run_ordinal,
    updated_at = excluded.updated_at,
    payload_json = excluded.payload_json`;
/** Encodes a provider thread exactly as its projection row stores `payload_json`. */
export const encodeProviderThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
const encodeProviderTurnPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
const encodeRuntimeRequestPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
const encodePlanPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2PlanArtifactSchema),
);
export const encodeTurnItemPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const encodeCheckpointScopePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
const encodeCheckpointPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointJsonSchema),
);
const encodeContextHandoffPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
const encodeContextTransferPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const PullRequestThread = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({
    id,
    projectId,
    lineage,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }) => ({
    id,
    projectId,
    lineage,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }),
);
const decodePullRequestThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestThread),
);

const ThreadWorkspace = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({ id, projectId, worktreePath }) => ({ id, projectId, worktreePath }),
);
const decodeThreadIds = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ThreadId)));
const decodeRunIds = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(RunId)));
const decodeThreadWorkspace = Schema.decodeUnknownOption(ThreadWorkspace);

const LiveThreadModelPayload = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({ id, modelSelection }) => ({ id, modelSelection }),
);
const decodeLiveThreadModel = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LiveThreadModelPayload),
);
export interface LiveThreadModel {
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
}
/** A live run with the model it was started on, which the thread's next pick doesn't change. */
export interface LiveThreadRun extends LiveThreadModel {
  readonly runId: RunId;
  readonly status: "preparing" | "starting" | "running" | "waiting";
}
/** A run and its attempts still underway, by provider instance (see `getRunActivity`). */
export interface RunActivity {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly status: OrchestrationV2Run["status"];
  /** The instance the run is on now (a steering restart can move it while an attempt runs). */
  readonly providerInstanceId: string;
  readonly attempts: ReadonlyArray<{
    readonly providerInstanceId: string;
    /** Its provider turn is running. */
    readonly serving: boolean;
  }>;
}
const UNDERWAY_STATUSES = new Set<string>(["pending", "running"]);
const decodeLiveRunModel = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    OrchestrationV2RunJsonSchema.mapFields(({ modelSelection }) => ({ modelSelection })),
  ),
);
const LIVE_RUN_STATUSES = new Set<string>(["preparing", "starting", "running", "waiting"]);
const isLiveRunStatus = (status: string): status is LiveThreadRun["status"] =>
  LIVE_RUN_STATUSES.has(status);
/** A chat counts as live under the same run states its sidebar row shows as activity. */
const liveThreadModelsOf = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<LiveThreadModel> =>
  threads.flatMap((thread) =>
    (thread.activityRunStatus ?? null) === null
      ? []
      : [{ threadId: thread.id, modelSelection: thread.modelSelection }],
  );

const localExecutionResource = (
  task: Pick<OrchestrationV2Subagent, "id" | "threadId" | "childThreadId" | "status">,
  cwd: string | null,
): ExecutionResource => {
  const released = ["completed", "failed", "cancelled", "interrupted"].includes(task.status);
  return {
    id: task.id,
    owner: { threadId: task.threadId, taskId: task.id },
    workspace: { type: "local", cwd },
    state: released ? "released" : task.status === "pending" ? "admitted" : "running",
    cleanupPin: !released,
    stop: { type: "subagent", threadId: task.childThreadId! },
  };
};

const storedThreadPayload = Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema);
const decodeStoredThreadPayload = Schema.decodeUnknownEffect(storedThreadPayload);
// The first list after restart has no cached rows. Compile its storage schema once.
// As on the client, a rejected entry goes through the original schema for the full error.
const decodeListEntry = makeFastEffectDecoder(storedThreadPayload);
const decodeThreadPayload = (payload: string, decode = decodeStoredThreadPayload) =>
  decode(payload).pipe(
    Effect.map((thread) => {
      if (getThreadMovedFrom(thread, thread.movedFrom) === thread.movedFrom) return thread;
      const { movedFrom: _inherited, ...ownThread } = thread;
      return ownThread;
    }),
  );
/** Decoded chats kept for the next list read. A very heavy user's list has about 3,600. */
const LISTED_THREADS_MAX = 6_000;
/** An opening window names the undone turns up to this many. A few kilobytes at most. */
const SNAPSHOT_MAX_UNDONE_RUN_IDS = 100;

/**
 * `decodeThreadPayload` for reads that go over the whole chat list again and again, where few
 * chats have changed since the last time. A kept chat is used only while its stored text is the
 * same, character for character, so nothing has to tell this about a write, rollback or import.
 */
const makeThreadListDecoder = (max: number) => {
  const decoded = new Map<
    string,
    {
      readonly payload: string;
      readonly thread: Effect.Success<ReturnType<typeof decodeThreadPayload>>;
    }
  >();
  return (threadId: string, payload: string) =>
    Effect.suspend(() => {
      const known = decoded.get(threadId);
      if (known?.payload === payload) return Effect.succeed(known.thread);
      return Effect.map(decodeThreadPayload(payload, decodeListEntry), (thread) => {
        decoded.delete(threadId);
        decoded.set(threadId, { payload, thread });
        if (decoded.size > max) {
          const oldest = decoded.keys().next().value;
          if (oldest !== undefined) decoded.delete(oldest);
        }
        return thread;
      });
    });
};
// The thread payload's own `lastVisitedAt` field, read alone.
const decodeReadMark = Schema.decodeUnknownEffect(
  OrchestrationV2AppThreadJsonSchema.fields.lastVisitedAt,
);
// Projection-only. An undo belongs after the last finished run, even if the clock
// stepped back or the next message was already queued. Replaying the events rebuilds it.
const StoredRun = OrchestrationV2RunJsonSchema.mapFields((fields) => ({
  ...fields,
  rolledBackAfterOrdinal: Schema.optionalKey(Schema.Int),
}));
export const decodeRunPayload = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredRun));
const decodeRunAttemptPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const decodeNodePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
/** Decodes a subagent's projection row `payload_json`. */
export const decodeSubagentPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const decodeProviderSessionPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
/** Decodes a provider thread's projection row `payload_json`. */
export const decodeProviderThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
const decodeProviderTurnPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
const decodeRuntimeRequestPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
const decodeMessagePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
const decodePlanArtifact = Schema.decodeUnknownEffect(OrchestrationV2PlanArtifactSchema);
const decodePlanPayload = (json: string) => decodePlanArtifact(parseEncodedPayload(json));
const decodeHandoffItem = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const decodeTurnItemPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const decodeCheckpointScopePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
const decodeCheckpointPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointJsonSchema),
);
const decodeContextHandoffPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
const decodeContextTransferPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isHistoryTargetNotFoundError = Schema.is(ProjectionStoreHistoryTargetNotFoundError);
const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);

function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

function stringField(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : String(value);
}

function nullableStringField(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

function booleanInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

/** What a turn start reads of a chat's history: the items a handoff may carry. */
const TURN_START_HISTORY_TYPES: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "user_message",
  "assistant_message",
  "command_execution",
  "error",
  "run_interrupt_result",
  "file_change",
  "proposed_plan",
];
/** About 10 ms of decoding. */
const TURN_START_HISTORY_SLICE = 200;
// Tool outputs parsed at once while looking for the pages they published.
const ATTACHMENT_SCAN_BYTES = 8 * 1024 * 1024;

const decodeRows =
  <A, E>(decode: (json: string) => Effect.Effect<A, E>, threadId: ThreadId) =>
  (rows: ReadonlyArray<PayloadRow>): Effect.Effect<Array<A>, ProjectionStoreReadError> =>
    Effect.forEach(rows, (row) => decode(row.payload_json)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectionStoreReadError({
            threadId,
            cause,
          }),
      ),
    );

function messageIdForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.messageId;
    default:
      return null;
  }
}

function sortMessagesByTurnItemOrder(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  messageOrdinals = new Map<string, number>(),
): Array<OrchestrationV2ConversationMessage> {
  for (const turnItem of turnItems) {
    const messageId = messageIdForTurnItem(turnItem);
    if (messageId === null) {
      continue;
    }
    const existing = messageOrdinals.get(messageId);
    if (existing === undefined || turnItem.ordinal < existing) {
      messageOrdinals.set(messageId, turnItem.ordinal);
    }
  }

  return messages.toSorted((left, right) => {
    const leftOrdinal = messageOrdinals.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrdinal = messageOrdinals.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) {
      return leftOrdinal - rightOrdinal;
    }

    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }

    return left.id.localeCompare(right.id);
  });
}

function visibleLocalItems(projection: OrchestrationV2ThreadProjection) {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  return projection.turnItems.filter(isVisible);
}

function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return visibleLocalItems(projection).map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

function localVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return activeLocalTurnItems(projection);
}

function inheritedVisibleTurnItemsFromLocalItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  return items.map((item) => ({
    visibility: "inherited" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

function withLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    visibleTurnItems: localVisibleTurnItems(projection),
  };
}

function renumberVisibleTurnItems(
  rows: ReadonlyArray<Omit<OrchestrationV2ProjectedTurnItem, "position">>,
): Array<OrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => ({ ...row, position }));
}

function makeForkMarkerTurnItem(input: {
  readonly targetProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Extract<OrchestrationV2TurnItem, { type: "fork" }> {
  const createdAt = input.targetProjection.thread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetProjection.thread.id}`),
    threadId: input.targetProjection.thread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetProjection.thread.id,
  };
}

export function isTurnItemAtOrBeforeRun(input: {
  readonly historyOrigin: OrchestrationV2ThreadProjection["thread"]["historyOrigin"];
  readonly itemRunId: OrchestrationV2TurnItem["runId"];
  readonly runOrdinalById: ReadonlyMap<NonNullable<OrchestrationV2TurnItem["runId"]>, number>;
  readonly sourceRunOrdinal: number;
}): boolean {
  if (input.itemRunId === null) {
    return input.historyOrigin === "v1_import";
  }
  const ordinal = input.runOrdinalById.get(input.itemRunId);
  return ordinal !== undefined && ordinal <= input.sourceRunOrdinal;
}

// Only when both runs were already undone on an older server do we have
// just the timestamps to tell whether the first undo preceded the fork point.
export function forkRunOrdinals(
  runs: readonly (typeof StoredRun.Type)[],
  source: typeof StoredRun.Type,
) {
  const ordinals = new Map<RunId, number>();
  for (const run of runs) {
    if (run.status === "rolled_back" && run.ordinal < source.ordinal) {
      const undoneBeforeFork =
        run.rolledBackAfterOrdinal !== undefined
          ? run.rolledBackAfterOrdinal < source.ordinal
          : source.status !== "rolled_back" ||
            source.rolledBackAfterOrdinal !== undefined ||
            (run.completedAt !== null &&
              run.completedAt.epochMilliseconds <
                (source.startedAt ?? source.requestedAt).epochMilliseconds);
      if (undoneBeforeFork) continue;
    }
    ordinals.set(run.id, run.ordinal);
  }
  return ordinals;
}

function visibleTurnItemsThroughRun(input: {
  readonly sourceProjection: OrchestrationV2ThreadProjection;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  const sourceRun = input.sourceProjection.runs.find((run) => run.id === input.sourceRunId);
  if (sourceRun === undefined) {
    return [];
  }

  const runOrdinalById = forkRunOrdinals(input.sourceProjection.runs, sourceRun);
  const inheritedPrefix = input.sourceProjection.visibleTurnItems
    .filter(
      (row) => row.item.threadId !== input.sourceProjection.thread.id || row.item.type === "fork",
    )
    .map((row) => ({
      visibility: "inherited" as const,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: row.item,
    }));
  const localPrefix = inheritedVisibleTurnItemsFromLocalItems(
    input.sourceProjection.turnItems.filter((item) => {
      if (
        isOrchestrationV2SupersededInterrupt({
          item,
          attempts: input.sourceProjection.attempts,
          items: input.sourceProjection.turnItems,
        })
      ) {
        return false;
      }
      return isTurnItemAtOrBeforeRun({
        historyOrigin: input.sourceProjection.thread.historyOrigin,
        itemRunId: item.runId,
        runOrdinalById,
        sourceRunOrdinal: sourceRun.ordinal,
      });
    }),
  );

  return [...inheritedPrefix, ...localPrefix];
}

function buildVisibleTurnItems(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sourceProjection: OrchestrationV2ThreadProjection | null;
}): Array<OrchestrationV2ProjectedTurnItem> {
  const forkedFrom = input.projection.thread.forkedFrom;
  if (forkedFrom?.type !== "run" || input.sourceProjection === null) {
    return localVisibleTurnItems(input.projection);
  }

  const inherited = visibleTurnItemsThroughRun({
    sourceProjection: input.sourceProjection,
    sourceRunId: forkedFrom.runId,
  });
  const markerItem = makeForkMarkerTurnItem({
    targetProjection: input.projection,
    sourceThreadId: forkedFrom.threadId,
    sourceRunId: forkedFrom.runId,
  });
  const local = activeLocalTurnItems(input.projection).map((row) => ({
    visibility: "local" as const,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    item: row.item,
  }));

  return renumberVisibleTurnItems([
    ...inherited,
    {
      visibility: "synthetic",
      sourceThreadId: forkedFrom.threadId,
      sourceItemId: markerItem.id,
      item: markerItem,
    },
    ...local,
  ]);
}

/** The first id past every secret card's: the prefix with its last character advanced. */
const SECRET_REQUEST_TURN_ITEM_ID_PREFIX_END =
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX.slice(0, -1) +
  String.fromCharCode(
    SECRET_REQUEST_TURN_ITEM_ID_PREFIX.charCodeAt(SECRET_REQUEST_TURN_ITEM_ID_PREFIX.length - 1) +
      1,
  );

/**
 * A pending secret still needs user input while the agent keeps working,
 * so the shell reports it as pending user input. Secret requests have no
 * runtime request of their own; this stands one in for the shell summary
 * only, keyed by the card's turn item.
 */
function secretRequestAsPendingInput(
  item: OrchestrationV2TurnItem | null,
): OrchestrationV2ThreadProjection["runtimeRequests"][number] | null {
  if (item?.type !== "secret_request" || item.nodeId === null) return null;
  return {
    id: RuntimeRequestId.make(item.id),
    nodeId: item.nodeId,
    providerTurnId: item.providerTurnId,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: item.startedAt ?? item.updatedAt,
    resolvedAt: null,
  };
}

type PendingInput = OrchestrationV2ThreadProjection["runtimeRequests"][number];

/**
 * The one request a chat shows and alerts for. An agent goes on after it asks a question or for a
 * key, so both can wait at once and the newest leads: behind an older question, a key it asked for
 * later would reach nobody. An approval holds the agent, so it always comes before a key.
 */
export function shownPendingInput(
  request: PendingInput | null,
  secretRequest: PendingInput | null,
): PendingInput | null {
  if (request === null || secretRequest === null) return request ?? secretRequest;
  return request.kind === "user_input" &&
    DateTime.toEpochMillis(secretRequest.createdAt) > DateTime.toEpochMillis(request.createdAt)
    ? secretRequest
    : request;
}

// Session boxes show the agent's latest step; these item types are steps.
const SHELL_STEP_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "reasoning",
  "assistant_message",
  "compaction",
]);
const SHELL_STEP_DETAIL_CHARS = 200;
// A live child named from its subagent row: enough of the brief to label it.
const SHELL_SUBAGENT_PROMPT_CHARS = 280;
const SHELL_REPLY_TAIL_CHARS = 600;
// Enough of the latest request for its first sentence; the box shows its opening.
const SHELL_REQUEST_CHARS = 400;

function shellStepDetail(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution":
      return item.input.slice(0, SHELL_STEP_DETAIL_CHARS);
    case "file_change":
      return item.fileName;
    case "file_search":
      return item.pattern ?? null;
    case "web_search":
      return item.patterns?.[0] ?? null;
    case "dynamic_tool":
      return item.toolName;
    default:
      return null;
  }
}

/** A finished step must not displace a parallel tool that is still running. */
function shellCurrentStep(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: RunId | null,
): OrchestrationV2ThreadShellStep | null {
  if (runId === null) return null;
  let latest: OrchestrationV2TurnItem | null = null;
  let tool: OrchestrationV2TurnItem | null = null;
  for (const item of turnItems) {
    if (
      item.runId !== runId ||
      !SHELL_STEP_ITEM_TYPES.has(item.type) ||
      turnItemIsWithdrawnReply(item)
    )
      continue;
    if (latest === null || item.ordinal >= latest.ordinal) latest = item;
    if (
      (item.type === "command_execution" || item.type === "dynamic_tool") &&
      isOrchestrationV2WorkActive(item.status) &&
      (tool === null || item.ordinal >= tool.ordinal)
    )
      tool = item;
  }
  if (tool && latest && !isOrchestrationV2WorkActive(latest.status)) latest = tool;
  return latest === null
    ? null
    : {
        itemType: latest.type,
        detail: shellStepDetail(latest),
        startedAt: latest.startedAt,
        running: isOrchestrationV2WorkActive(latest.status),
        ...(latest.type === "command_execution" && isOrchestrationV2WorkActive(latest.status)
          ? { lastCommandUpdateAt: DateTime.formatIso(latest.updatedAt) }
          : {}),
      };
}

/** Presentation only (see `deriveTurnWait`): sent while the activity run is running. */
function turnWaitShellField(input: Parameters<typeof deriveTurnWait>[0]): {
  readonly turnWait?: OrchestrationV2ThreadShell["turnWait"];
} {
  const turnWait = deriveTurnWait(input);
  return turnWait === undefined ? {} : { turnWait };
}

function antigravityCommandWaitFields(input: {
  readonly runId: RunId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): Pick<OrchestrationV2ThreadShell, "antigravityCommandQuietSince"> {
  if (input.runId === null || input.providerThreadId === null) return {};
  let oldestProgressMs = Infinity;
  for (const item of input.turnItems) {
    if (
      item.type === "command_execution" &&
      item.status === "running" &&
      item.runId === input.runId &&
      item.providerThreadId === input.providerThreadId &&
      item.parentItemId === null &&
      item.nativeItemRef?.driver === "antigravity" &&
      item.wakesAgent === true
    ) {
      oldestProgressMs = Math.min(oldestProgressMs, DateTime.toEpochMillis(item.updatedAt));
    }
  }
  if (!Number.isFinite(oldestProgressMs)) return {};
  // Streaming output needs at most one shell update per minute. Round up so the
  // warning never starts early.
  return {
    antigravityCommandQuietSince: DateTime.formatIso(
      DateTime.makeUnsafe(Math.ceil(oldestProgressMs / 60_000) * 60_000),
    ),
  };
}

/** What a finished run's final reply asks of the user. */
function shellReplyAttention(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  run: { readonly id: RunId; readonly status: string } | null,
): OrchestrationV2ThreadShell["replyAttention"] {
  if (run === null || run.status !== "completed") return null;
  let latest: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> | null = null;
  for (const item of turnItems) {
    if (
      item.type !== "assistant_message" ||
      item.runId !== run.id ||
      turnItemIsWithdrawnReply(item)
    )
      continue;
    if (latest === null || item.ordinal >= latest.ordinal) latest = item;
  }
  return latest === null ? null : sessionBoxAttention(latest.text.slice(-SHELL_REPLY_TAIL_CHARS));
}

/**
 * One plain line for chat list rows: how a finished run's final reply opens, or, while a
 * run works, how the agent's latest message in it opens (what it last said it is doing).
 */
function shellReplyPreview(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  run: { readonly id: RunId; readonly status: string } | null,
  activityRunId: RunId | null,
): string | null {
  const runId = activityRunId ?? (run !== null && run.status === "completed" ? run.id : null);
  return runId === null ? null : runReplyPreview(turnItems, runId);
}

/** How the agent's latest message in one run opens, or null when it wrote none. */
export function runReplyPreview(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: RunId,
): string | null {
  let latest: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> | null = null;
  for (const item of turnItems) {
    if (item.type !== "assistant_message" || item.runId !== runId || turnItemIsWithdrawnReply(item))
      continue;
    if (latest === null || item.ordinal >= latest.ordinal) latest = item;
  }
  return latest === null ? null : messagePreviewLine(latest.text);
}

/** The user's latest typed request: its id and opening. */
type ShellRequest = { readonly id: string; readonly text: string };

/** Each request's "now" line under the title it was compared with; the list asks for all of them. */
const requestNowLines = new WeakMap<
  ShellRequest,
  { readonly title: string; readonly now: string | null }
>();
const requestNowLine = (request: ShellRequest, title: string): string | null => {
  const known = requestNowLines.get(request);
  if (known?.title === title) return known.now;
  const now = sessionBoxNow(request.text.slice(0, SHELL_REQUEST_CHARS), title);
  requestNowLines.set(request, { title, now });
  return now;
};

/**
 * A box's name and "now" line. The local box-namer model writes them when it is installed
 * and has read this request; until then the "now" line is the opening of the user's latest
 * typed request, when the chat has moved on from its title. Answers to agent questions
 * come from the server and carry the question instead, so they never count as requests.
 */
function shellBoxNaming(
  threadId: ThreadId,
  title: string,
  request: ShellRequest | null,
): Pick<OrchestrationV2ThreadShell, "latestRequest" | "boxName"> {
  if (request === null) return { latestRequest: null, boxName: null };
  const model = lookupBoxNaming(threadId, { title, requestId: request.id });
  return {
    latestRequest: model?.now !== undefined ? model.now : requestNowLine(request, title),
    boxName: model?.name ?? null,
  };
}

/** The app's own monitors run outside the transcript; the monitor service counts them per chat. */
function withAppMonitors(
  work: OrchestrationV2ThreadShell["longRunningWork"],
  threadId: string,
): OrchestrationV2ThreadShell["longRunningWork"] {
  const count = appMonitorCount(threadId);
  if (count === 0) return work;
  return {
    monitorCount: (work?.monitorCount ?? 0) + count,
    backgroundTaskCount: work?.backgroundTaskCount ?? 0,
    runningSubagentCount: work?.runningSubagentCount ?? 0,
  };
}

type SiblingOutcomes = { completed: number; failed: number; stopped: number };
type ShellSubagent = PendingBackgroundWorkSubagent & {
  readonly outcomes?: SiblingOutcomes;
  readonly remote?: OrchestrationV2Subagent["remote"];
};

function isNewerSubagentRow(
  candidate: Pick<PendingBackgroundWorkSubagent, "startedAt" | "runId">,
  previous: Pick<PendingBackgroundWorkSubagent, "startedAt" | "runId">,
  runOrdinals?: ReadonlyMap<string, number>,
): boolean {
  const candidateStart = candidate.startedAt ? DateTime.toEpochMillis(candidate.startedAt) : -1;
  const previousStart = previous.startedAt ? DateTime.toEpochMillis(previous.startedAt) : -1;
  if (candidateStart !== previousStart) return candidateStart > previousStart;
  const candidateOrdinal = candidate.runId ? (runOrdinals?.get(candidate.runId) ?? -1) : -1;
  const previousOrdinal = previous.runId ? (runOrdinals?.get(previous.runId) ?? -1) : -1;
  if (candidateOrdinal !== previousOrdinal) return candidateOrdinal > previousOrdinal;
  return true;
}

/** The newest row of each child: a retry or a follow-up is a row of its own. */
function newestSubagentRows(
  subagents: ReadonlyArray<ShellSubagent>,
  runOrdinals: ReadonlyMap<string, number> | undefined,
  include: (row: ShellSubagent) => boolean,
) {
  const newest = new Map<ThreadId, ShellSubagent>();
  for (const row of subagents) {
    if (!row.childThreadId || !include(row)) continue;
    const previous = newest.get(row.childThreadId);
    if (previous === undefined || isNewerSubagentRow(row, previous, runOrdinals))
      newest.set(row.childThreadId, row);
  }
  return newest;
}

/** The full projection has child records. The shell query already aggregated them per run. */
function siblingOutcomes(
  subagents: ReadonlyArray<ShellSubagent>,
  runId: string,
  newest: ReadonlyMap<ThreadId, ShellSubagent>,
  newestLive: ReadonlyMap<ThreadId, ShellSubagent>,
) {
  const runChildren = new Set<ThreadId>();
  for (const { origin, childThreadId, runId: launchedBy } of subagents)
    if (origin === "app_owned" && childThreadId && launchedBy === runId)
      runChildren.add(childThreadId);
  const counts: SiblingOutcomes = { completed: 0, failed: 0, stopped: 0 };
  for (const childId of runChildren) {
    // Counted with the later run that works with it now.
    if ((newestLive.get(childId)?.runId ?? runId) !== runId) continue;
    const latest = newest.get(childId);
    const status = latest?.childActivity?.status ?? latest?.status;
    if (status === "completed") counts.completed++;
    if (status === "failed") counts.failed++;
    if (status === "cancelled" || status === "interrupted") counts.stopped++;
  }
  return counts;
}

function withFinishedSiblings(
  tasks: NonNullable<OrchestrationV2ThreadShell["pendingBackgroundTasks"]>,
  subagents: ReadonlyArray<ShellSubagent>,
  runOrdinals?: ReadonlyMap<string, number>,
) {
  if (!tasks.some((task) => task.kind === "subagent")) return tasks;
  // A later result does not end an earlier assignment. Anchor the group to the
  // row that is still working and keep that child out of all finished counts.
  const children = newestSubagentRows(
    subagents,
    runOrdinals,
    (row) =>
      row.origin === "app_owned" &&
      (row.usageLimitPause !== undefined ||
        isOrchestrationV2WorkActive(row.childActivity?.status ?? row.status)) &&
      (!row.runId || runOrdinals === undefined || runOrdinals.has(row.runId)),
  );
  const liveRunIds = new Set<string>();
  for (const task of tasks) {
    if (task.kind !== "subagent" || task.held || task.usageLimitPause || !task.childThreadId)
      continue;
    const child = children.get(task.childThreadId);
    if (child?.runId) liveRunIds.add(child.runId);
  }
  let finished: ReturnType<typeof newestSubagentRows> | undefined;
  let newestLive: ReturnType<typeof newestSubagentRows> | undefined;
  const countedRuns = new Set<string>();
  return tasks.map((task) => {
    if (task.kind !== "subagent" || task.held || task.usageLimitPause || !task.childThreadId)
      return task;
    const child = children.get(task.childThreadId);
    const member = child?.remote
      ? { ...task, remoteEnvironmentId: child.remote.environmentId }
      : task;
    if (!child?.runId || countedRuns.has(child.runId)) return member;
    countedRuns.add(child.runId);
    const counts =
      child.outcomes ??
      siblingOutcomes(
        subagents,
        child.runId,
        (finished ??= newestSubagentRows(
          subagents,
          runOrdinals,
          (row) =>
            row.origin === "app_owned" && !!row.childThreadId && !children.has(row.childThreadId),
        )),
        (newestLive ??= newestSubagentRows(
          subagents,
          runOrdinals,
          (row) => row.origin === "app_owned" && !!row.runId && liveRunIds.has(row.runId),
        )),
      );
    return {
      ...member,
      ...(counts.completed ? { finishedSiblingCount: counts.completed } : {}),
      ...(counts.failed ? { failedSiblingCount: counts.failed } : {}),
      ...(counts.stopped ? { stoppedSiblingCount: counts.stopped } : {}),
    };
  });
}

type SessionBoxStores = {
  readonly boxFaces: BoxFaces.BoxFaces["Service"];
  readonly chatTabs: ChatTabs.ChatTabs["Service"];
  readonly chatControls: ChatControls.ChatControls["Service"];
  readonly shellSchedules?: ScheduledTaskShells.ScheduledTaskShells["Service"];
};

function createdChatPreview(messages: OrchestrationV2ThreadProjection["messages"]) {
  let visible = 0;
  for (let i = messages.length - 1; i >= 0 && visible < 2; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") visible++;
    else if (message.text !== "") return message.text.slice(0, 280);
  }
  return "";
}

/** Older subagents began with a copy of their lead's pins, which are older than the chat itself. */
function ownPins({
  lineage,
  createdAt,
  pinnedMessages = [],
}: OrchestrationV2ThreadProjection["thread"]) {
  const pins =
    lineage.relationshipToParent === "subagent"
      ? pinnedMessages.filter((pin) => DateTime.isGreaterThanOrEqualTo(pin.pinnedAt, createdAt))
      : pinnedMessages;
  return pins.length === 0 ? {} : { pinnedMessages: pins };
}

export function threadShellFromProjection(
  projection: OrchestrationV2ThreadProjection,
  children?: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>,
  stores?: SessionBoxStores,
): OrchestrationV2ThreadShell {
  const providerSession =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  const limitedRun = usageLimitRunPresentedAsLatest(
    projection.runs,
    projection.turnItems,
    providerSession?.lastError ?? null,
  );
  const latestRun =
    limitedRun?.providerInstanceId === projection.thread.providerInstanceId
      ? limitedRun
      : latestUnheldRun(projection.runs);
  const failureItem = latestRootProviderFailureItem(latestRun, projection.turnItems);
  const failure = failureItem?.failure ?? null;
  const activeRun =
    projection.runs
      .filter(isInterruptibleRunForShell)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const activityRun =
    projection.runs
      .filter(isActivityRunForShell)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const nativeActivity = activityRun === null ? nativeSubagentActivity(projection) : null;
  const pendingRuntimeRequest = shownPendingInput(
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
      )[0] ?? null,
    secretRequestAsPendingInput(
      projection.turnItems
        .filter(
          (item) =>
            item.type === "secret_request" &&
            item.status === "waiting" &&
            item.secretStatus === "pending",
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
        )[0] ?? null,
    ),
  );
  const userMessages = projection.messages
    .filter((message) => message.role === "user")
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
  const latestUserMessage = userMessages[0] ?? null;
  const backgroundInput = {
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems.map(projectTurnItemForWire),
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs: projection.runs,
    pullRequests: projection.thread.pullRequests,
    subagents: projection.subagents,
    childRuns: [
      ...new Set(
        projection.turnItems.flatMap((item) =>
          item.type === "subagent" && item.childThreadId !== null ? [item.childThreadId] : [],
        ),
      ),
    ].flatMap((id) => children?.get(id)?.runs ?? []),
  };
  const pendingBackgroundTasks = derivePendingBackgroundWork(backgroundInput);
  const longRunningWork = withAppMonitors(
    longRunningWorkForShell(backgroundInput),
    projection.thread.id,
  );
  return {
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    appearance: projection.thread.appearance,
    detectedPicture: projection.thread.detectedPicture,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    ...threadLinkShell(projection.thread),
    pullRequests: threadPullRequestsOf(projection.thread),
    ...ownPins(projection.thread),
    ...(projection.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: projection.thread.linkedPullRequest }),
    ...(projection.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: projection.thread.branchPullRequest }),
    ...(projection.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: projection.thread.activeOrderKey }),
    lineage: projection.thread.lineage,
    forkedFrom: projection.thread.forkedFrom,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    ...(projection.thread.movedFrom === undefined
      ? {}
      : { movedFrom: projection.thread.movedFrom }),
    ...(projection.thread.movedTo === undefined ? {} : { movedTo: projection.thread.movedTo }),
    ...(projection.thread.accountTipDismissed === true ? { accountTipDismissed: true } : {}),
    ...(projection.thread.moveImport === undefined
      ? {}
      : { moveImport: projection.thread.moveImport }),
    ...(projection.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: projection.thread.historyOrigin }),
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    activeRunId: activeRun?.id ?? null,
    ...(activeRun ? { activeRunProviderInstanceId: activeRun.providerInstanceId } : {}),
    activityRunStatus: activityRun?.status ?? nativeActivity?.activityRunStatus ?? null,
    activityRunStartedAt:
      activityRun === null
        ? (nativeActivity?.activityRunStartedAt ?? null)
        : orchestrationV2RunWorkStartedAt(activityRun),
    status: latestRun?.status ?? "idle",
    ...threadErrorSummary(
      failure?.class === "usage_limit" &&
        latestRun?.providerInstanceId !== projection.thread.providerInstanceId
        ? null
        : failure,
      providerSession?.lastError ?? null,
    ),
    ...providerRetryShellField(failureItem),
    pendingRuntimeRequest:
      pendingRuntimeRequest === null
        ? null
        : {
            id: pendingRuntimeRequest.id,
            kind: pendingRuntimeRequest.kind,
            createdAt: pendingRuntimeRequest.createdAt,
          },
    // Thread detail owns message bodies. Keeping them out of shell rows makes
    // initial hydration and streaming updates independent of transcript size.
    latestVisibleMessage: null,
    ...(projection.thread.createdBy === "agent" &&
    projection.thread.creationSource === "mcp" &&
    projection.thread.lineage.parentThreadId === null
      ? { createdChatPreview: createdChatPreview(projection.messages) }
      : {}),
    currentStep: shellCurrentStep(projection.turnItems, activityRun?.id ?? null),
    ...shellLiveProgress(
      projection.thread.id,
      activityRun !== null || (longRunningWork?.runningSubagentCount ?? 0) > 0,
    ),
    replyAttention: shellReplyAttention(projection.turnItems, latestRun),
    replyPreview: shellReplyPreview(projection.turnItems, latestRun, activityRun?.id ?? null),
    ...shellBoxNaming(
      projection.thread.id,
      projection.thread.title,
      userMessages.find(
        (message) => message.createdBy === "user" && message.creationSource !== "server",
      ) ?? null,
    ),
    boxFace: stores?.boxFaces.get(projection.thread.id) ?? null,
    chatTab: stores?.chatTabs.get(projection.thread.id) ?? null,
    ...chatControlShellFields(stores?.chatControls, projection.thread, [
      latestRun?.requestedAt,
      userMessages.find((message) => message.createdBy === "user")?.updatedAt,
    ]),
    comparison: stores?.chatTabs.comparison(projection.thread.id) ?? null,
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    latestUserAuthoredMessageAt:
      userMessages.find((message) => message.createdBy === "user")?.updatedAt ?? null,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    ...overviewThreadWaitFields({ activeRun, turnItems: backgroundInput.turnItems }),
    ...turnWaitShellField({
      activeRun,
      turnItems: backgroundInput.turnItems,
      runningSubagentCount: longRunningWork?.runningSubagentCount ?? 0,
    }),
    ...antigravityCommandWaitFields({
      runId: activeRun?.status === "running" ? activeRun.id : null,
      providerThreadId: projection.thread.activeProviderThreadId,
      turnItems: backgroundInput.turnItems,
    }),
    pendingBackgroundTasks: [
      ...withFinishedSiblings(
        pendingBackgroundTasks,
        projection.subagents,
        new Map(
          projection.runs
            .filter((run) => run.status !== "rolled_back")
            .map((run) => [run.id, run.ordinal]),
        ),
      ),
      ...(activeRun == null ? appMonitorTasks(projection.thread.id) : []),
    ],
    longRunningWork,
    nextScheduledRunAt: stores?.shellSchedules?.nextRunAt(projection.thread.id) ?? null,
    providerInstanceHistory: providerInstanceHistoryForShell({
      threadId: projection.thread.id,
      providerThreads: projection.providerThreads,
    }),
    ...activeProviderFieldsForShell(
      projection.providerThreads,
      projection.thread.activeProviderThreadId,
    ),
    itemCount: activeLocalTurnItems(projection).length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: projection.thread.createdAt,
    updatedAt: projection.updatedAt,
    archivedAt: projection.thread.archivedAt,
    settledOverride: projection.thread.settledOverride,
    settledAt: projection.thread.settledAt,
    unsettledAt: projection.thread.unsettledAt ?? null,
    snoozedUntil: projection.thread.snoozedUntil ?? null,
    snoozedAt: projection.thread.snoozedAt ?? null,
    pinnedAt: projection.thread.pinnedAt ?? null,
    ...(projection.thread.notificationsMuted === true ? { notificationsMuted: true } : {}),
    autoSettleDisabledAt: projection.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: projection.thread.pinOrderKey ?? null,
    ...(projection.thread.toolOverrides === undefined
      ? {}
      : { toolOverrides: projection.thread.toolOverrides }),
    lastVisitedAt: projection.thread.lastVisitedAt,
    titleRegeneration: projection.thread.titleRegeneration ?? null,
    ...(projection.thread.titleRegenerationFailure
      ? { titleRegenerationFailure: projection.thread.titleRegenerationFailure }
      : {}),
    limitRecovery: projection.thread.limitRecovery ?? null,
    deletedAt: projection.thread.deletedAt,
  };
}

/**
 * Provider instances that have owned this thread's root conversation, oldest
 * first. Subagent provider threads carry an owner node and are excluded so a
 * delegated Codex child does not make a Claude thread look handed off.
 */
function providerInstanceHistoryForShell(input: {
  readonly threadId: ThreadId;
  readonly providerThreads: ReadonlyArray<
    OrchestrationV2ThreadProjection["providerThreads"][number]
  >;
}): ReadonlyArray<ProviderInstanceId> {
  const history: Array<ProviderInstanceId> = [];
  for (const providerThread of input.providerThreads
    .filter(
      (thread) =>
        thread.appThreadId === input.threadId &&
        thread.ownerNodeId === null &&
        // A model picked and abandoned in the menu leaves an empty session; it never ran.
        (thread.firstRunOrdinal !== null || thread.nativeThreadRef !== null),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
        left.id.localeCompare(right.id),
    )) {
    if (!history.includes(providerThread.providerInstanceId)) {
      history.push(providerThread.providerInstanceId);
    }
  }
  return history;
}

function activeProviderFieldsForShell(
  providerThreads: ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>,
  activeProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"],
) {
  const active = providerThreads.find((thread) => thread.id === activeProviderThreadId);
  return {
    goal: active?.goal ?? null,
    ...(active?.waitingOnBackgroundWork && active.backgroundWaitStartedAt
      ? { backgroundWaitStartedAt: active.backgroundWaitStartedAt }
      : {}),
  };
}

function isInterruptibleRunForShell(run: OrchestrationV2ThreadProjection["runs"][number]): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

type ShellActivityRunStatus = "preparing" | "running" | "starting" | "waiting";

function isActivityRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
): run is OrchestrationV2ThreadProjection["runs"][number] & {
  readonly status: ShellActivityRunStatus;
} {
  return isInterruptibleRunForShell(run) || run.status === "waiting";
}

type ShellBoxReply = {
  readonly attention: OrchestrationV2ThreadShell["replyAttention"];
  readonly preview: string | null;
};

/** Per-run step and reply details for session boxes, read alongside shell rows. */
type ShellBoxData = {
  readonly createdChatPreviewByThreadId: ReadonlyMap<ThreadId, string>;
  readonly stepByRunId: ReadonlyMap<RunId, OrchestrationV2ThreadShellStep>;
  readonly repliesByRunId: ReadonlyMap<RunId, ShellBoxReply>;
  /** The user's latest typed request per thread, cut to its opening. */
  readonly requestByThreadId: ReadonlyMap<ThreadId, ShellRequest>;
};

type ShellThreadState = {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly latestRunId: RunId | null;
  readonly latestRunStatus: OrchestrationV2ShellThreadStatus;
  readonly latestRunRequestedAt: DateTime.Utc | null;
  readonly latestRunStartedAt: DateTime.Utc | null;
  readonly latestRunCompletedAt: DateTime.Utc | null;
  readonly activeRunId: RunId | null;
  readonly activeRunProviderInstanceId?: ProviderInstanceId;
  readonly activityRunStatus: ShellActivityRunStatus | null;
  readonly activityRunStartedAt: DateTime.Utc | null;
  readonly lastError: string | null;
  readonly lastErrorClass: OrchestrationV2ThreadShell["lastErrorClass"];
  readonly usageLimitResetAt: OrchestrationV2ThreadShell["usageLimitResetAt"];
  readonly providerRetryAt?: string;
  readonly pendingRuntimeRequest: OrchestrationV2ThreadProjection["runtimeRequests"][number] | null;
  readonly latestUserMessageAt: DateTime.Utc | null;
  readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  readonly hasActionableProposedPlan: boolean;
  readonly blockedOnThreadWait?: boolean;
  readonly turnWait?: OrchestrationV2ThreadShell["turnWait"];
  readonly overviewWaitTargets?: OrchestrationV2ThreadShell["overviewWaitTargets"];
  readonly pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  readonly backgroundWaitStartedAt?: string;
  readonly antigravityCommandQuietSince?: OrchestrationV2ThreadShell["antigravityCommandQuietSince"];
  readonly longRunningWork: OrchestrationV2ThreadShell["longRunningWork"];
  readonly providerInstanceHistory: OrchestrationV2ThreadShell["providerInstanceHistory"];
  readonly goal: OrchestrationV2ThreadShell["goal"];
  readonly itemCount: number;
  readonly runlessItemCount: number;
  readonly updatedAt: OrchestrationV2ThreadProjection["updatedAt"];
  readonly prefixCountByRunId: ReadonlyMap<RunId, number>;
};

function shellStatusFromStoredRunStatus(status: string | null): OrchestrationV2ShellThreadStatus {
  switch (status) {
    case null:
      return "idle";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "interrupted":
    case "failed":
    case "cancelled":
    case "rolled_back":
      return status;
    default:
      return "failed";
  }
}

function itemCountThroughRun(input: {
  readonly state: ShellThreadState;
  readonly runId: RunId;
}): number {
  const prefix = input.state.prefixCountByRunId.get(input.runId);
  if (prefix === undefined) return 0;
  return (
    prefix + (input.state.thread.historyOrigin === "v1_import" ? input.state.runlessItemCount : 0)
  );
}

function visibleItemCountForShell(input: {
  readonly threadId: ThreadId;
  readonly statesByThreadId: ReadonlyMap<ThreadId, ShellThreadState>;
  readonly seenThreadIds?: ReadonlySet<ThreadId>;
  readonly itemCountLimit?: 1 | undefined;
}): number {
  const state = input.statesByThreadId.get(input.threadId);
  if (state === undefined) {
    return 0;
  }

  const forkedFrom = state.thread.forkedFrom;
  if (forkedFrom?.type !== "run") {
    return state.itemCount;
  }

  const seenThreadIds = input.seenThreadIds ?? new Set<ThreadId>();
  if (seenThreadIds.has(state.thread.id)) {
    return state.itemCount;
  }

  const sourceState = input.statesByThreadId.get(forkedFrom.threadId);
  if (sourceState === undefined) {
    return state.itemCount;
  }
  // Even an empty inherited prefix contributes the fork marker.
  if (input.itemCountLimit === 1) return 1;

  const sourceForkedFrom = sourceState.thread.forkedFrom;
  const inheritedPrefixCount =
    sourceForkedFrom?.type === "run"
      ? visibleItemCountForShell({
          threadId: sourceState.thread.id,
          statesByThreadId: input.statesByThreadId,
          seenThreadIds: new Set([...seenThreadIds, state.thread.id]),
        }) - sourceState.itemCount
      : 0;

  return (
    inheritedPrefixCount +
    itemCountThroughRun({ state: sourceState, runId: forkedFrom.runId }) +
    1 +
    state.itemCount
  );
}

function shellFromState(input: {
  readonly state: ShellThreadState;
  readonly visibleItemCount: number;
  readonly boxes?: ShellBoxData;
  readonly stores: SessionBoxStores;
  readonly parseUtc?: (iso: string) => DateTime.Utc;
}): OrchestrationV2ThreadShell {
  const activeRunId = input.state.activityRunStatus === null ? null : input.state.activeRunId;
  const latestRunId = input.state.latestRunId;
  return {
    createdBy: input.state.thread.createdBy,
    creationSource: input.state.thread.creationSource,
    id: input.state.thread.id,
    projectId: input.state.thread.projectId,
    title: input.state.thread.title,
    appearance: input.state.thread.appearance,
    detectedPicture: input.state.thread.detectedPicture,
    providerInstanceId: input.state.thread.providerInstanceId,
    modelSelection: input.state.thread.modelSelection,
    runtimeMode: input.state.thread.runtimeMode,
    interactionMode: input.state.thread.interactionMode,
    branch: input.state.thread.branch,
    worktreePath: input.state.thread.worktreePath,
    ...threadLinkShell(input.state.thread),
    pullRequests: threadPullRequestsOf(input.state.thread),
    ...ownPins(input.state.thread),
    ...(input.state.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: input.state.thread.linkedPullRequest }),
    ...(input.state.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: input.state.thread.branchPullRequest }),
    ...(input.state.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: input.state.thread.activeOrderKey }),
    lineage: input.state.thread.lineage,
    forkedFrom: input.state.thread.forkedFrom,
    activeProviderThreadId: input.state.thread.activeProviderThreadId,
    ...(input.state.thread.movedFrom === undefined
      ? {}
      : { movedFrom: input.state.thread.movedFrom }),
    ...(input.state.thread.movedTo === undefined ? {} : { movedTo: input.state.thread.movedTo }),
    ...(input.state.thread.accountTipDismissed === true ? { accountTipDismissed: true } : {}),
    ...(input.state.thread.moveImport === undefined
      ? {}
      : { moveImport: input.state.thread.moveImport }),
    ...(input.state.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: input.state.thread.historyOrigin }),
    latestRunId: input.state.latestRunId,
    latestRunRequestedAt: input.state.latestRunRequestedAt,
    latestRunStartedAt: input.state.latestRunStartedAt,
    latestRunCompletedAt: input.state.latestRunCompletedAt,
    activeRunId: input.state.activeRunId,
    ...(input.state.activeRunProviderInstanceId
      ? { activeRunProviderInstanceId: input.state.activeRunProviderInstanceId }
      : {}),
    activityRunStatus: input.state.activityRunStatus,
    activityRunStartedAt: input.state.activityRunStartedAt,
    status: input.state.latestRunStatus,
    lastError: input.state.lastError,
    lastErrorClass: input.state.lastErrorClass,
    usageLimitResetAt: input.state.usageLimitResetAt,
    ...(input.state.providerRetryAt === undefined
      ? {}
      : { providerRetryAt: input.state.providerRetryAt }),
    pendingRuntimeRequest:
      input.state.pendingRuntimeRequest === null
        ? null
        : {
            id: input.state.pendingRuntimeRequest.id,
            kind: input.state.pendingRuntimeRequest.kind,
            createdAt: input.state.pendingRuntimeRequest.createdAt,
          },
    latestVisibleMessage: null,
    ...(input.boxes?.createdChatPreviewByThreadId.has(input.state.thread.id)
      ? { createdChatPreview: input.boxes.createdChatPreviewByThreadId.get(input.state.thread.id)! }
      : {}),
    currentStep: activeRunId === null ? null : (input.boxes?.stepByRunId.get(activeRunId) ?? null),
    ...shellLiveProgress(
      input.state.thread.id,
      activeRunId !== null || (input.state.longRunningWork?.runningSubagentCount ?? 0) > 0,
    ),
    replyAttention:
      input.state.latestRunStatus !== "completed" || latestRunId === null
        ? null
        : (input.boxes?.repliesByRunId.get(latestRunId)?.attention ?? null),
    replyPreview:
      activeRunId !== null
        ? (input.boxes?.repliesByRunId.get(activeRunId)?.preview ?? null)
        : input.state.latestRunStatus !== "completed" || latestRunId === null
          ? null
          : (input.boxes?.repliesByRunId.get(latestRunId)?.preview ?? null),
    ...shellBoxNaming(
      input.state.thread.id,
      input.state.thread.title,
      input.boxes?.requestByThreadId.get(input.state.thread.id) ?? null,
    ),
    boxFace: input.stores.boxFaces.get(input.state.thread.id),
    chatTab: input.stores.chatTabs.get(input.state.thread.id),
    ...chatControlShellFields(
      input.stores.chatControls,
      input.state.thread,
      [input.state.latestRunRequestedAt, input.state.latestUserAuthoredMessageAt],
      input.parseUtc,
    ),
    comparison: input.stores.chatTabs.comparison(input.state.thread.id),
    latestUserMessageAt: input.state.latestUserMessageAt,
    latestUserAuthoredMessageAt: input.state.latestUserAuthoredMessageAt,
    hasActionableProposedPlan: input.state.hasActionableProposedPlan,
    ...(input.state.blockedOnThreadWait === true ? { blockedOnThreadWait: true as const } : {}),
    ...(input.state.turnWait === undefined ? {} : { turnWait: input.state.turnWait }),
    ...(input.state.overviewWaitTargets === undefined
      ? {}
      : { overviewWaitTargets: input.state.overviewWaitTargets }),
    pendingBackgroundTasks: [
      ...(input.state.pendingBackgroundTasks ?? []),
      ...(input.state.activeRunId === null ? appMonitorTasks(input.state.thread.id) : []),
    ],
    ...(input.state.backgroundWaitStartedAt
      ? { backgroundWaitStartedAt: input.state.backgroundWaitStartedAt }
      : {}),
    ...(input.state.antigravityCommandQuietSince === undefined
      ? {}
      : { antigravityCommandQuietSince: input.state.antigravityCommandQuietSince }),
    longRunningWork: withAppMonitors(input.state.longRunningWork, input.state.thread.id),
    nextScheduledRunAt: input.stores.shellSchedules?.nextRunAt(input.state.thread.id) ?? null,
    providerInstanceHistory: input.state.providerInstanceHistory,
    goal: input.state.goal,
    itemCount: input.state.itemCount,
    visibleItemCount: input.visibleItemCount,
    createdAt: input.state.thread.createdAt,
    updatedAt: input.state.updatedAt,
    archivedAt: input.state.thread.archivedAt,
    settledOverride: input.state.thread.settledOverride,
    settledAt: input.state.thread.settledAt,
    unsettledAt: input.state.thread.unsettledAt ?? null,
    snoozedUntil: input.state.thread.snoozedUntil ?? null,
    snoozedAt: input.state.thread.snoozedAt ?? null,
    pinnedAt: input.state.thread.pinnedAt ?? null,
    ...(input.state.thread.notificationsMuted === true ? { notificationsMuted: true } : {}),
    autoSettleDisabledAt: input.state.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: input.state.thread.pinOrderKey ?? null,
    ...(input.state.thread.toolOverrides === undefined
      ? {}
      : { toolOverrides: input.state.thread.toolOverrides }),
    lastVisitedAt: input.state.thread.lastVisitedAt,
    titleRegeneration: input.state.thread.titleRegeneration ?? null,
    ...(input.state.thread.titleRegenerationFailure
      ? { titleRegenerationFailure: input.state.thread.titleRegenerationFailure }
      : {}),
    limitRecovery: input.state.thread.limitRecovery ?? null,
    deletedAt: input.state.thread.deletedAt,
  };
}

function chatControlShellFields(
  chatControls: ChatControls.ChatControls["Service"] | undefined,
  { id: threadId, deletedAt }: Pick<OrchestrationV2AppThread, "id" | "deletedAt">,
  instants: ReadonlyArray<DateTime.Utc | null | undefined>,
  parseUtc: (iso: string) => DateTime.Utc = DateTime.makeUnsafe,
) {
  if (chatControls === undefined) return {};
  const formatted = instants.map((value) => (value == null ? null : DateTime.formatIso(value)));
  // A deleted chat's record was dropped (ForgetDeletedChats); a late read must not bring it back.
  if (deletedAt === null) chatControls.observeActivity(threadId, formatted);
  const view = chatControls.view(threadId);
  let activityLastAt: DateTime.Utc | undefined;
  if (view.lastActiveAt !== null) {
    const matchedIndex = formatted.indexOf(view.lastActiveAt);
    activityLastAt =
      (matchedIndex >= 0 ? instants[matchedIndex] : undefined) ?? parseUtc(view.lastActiveAt);
  }
  return {
    ...(view.override === null ? {} : { longRunningOverride: view.override }),
    ...(view.dayCount === 0 ? {} : { activityDayCount: view.dayCount }),
    ...(activityLastAt === undefined ? {} : { activityLastAt }),
    ...(view.subagentsEnabled ? {} : { subagentsEnabled: false as const }),
    ...(view.firstSubagentAsk === null
      ? {}
      : { firstSubagentAsk: NodeId.make(view.firstSubagentAsk) }),
  };
}

export const layer: Layer.Layer<ProjectionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const boxFaces = Option.getOrElse(
      yield* Effect.serviceOption(BoxFaces.BoxFaces),
      () => BoxFaces.make().store,
    );
    const chatTabs = Option.getOrElse(
      yield* Effect.serviceOption(ChatTabs.ChatTabs),
      () => ChatTabs.make().store,
    );
    const chatControls = Option.getOrElse(
      yield* Effect.serviceOption(ChatControls.ChatControls),
      () => ChatControls.make().store,
    );
    const shellSchedules = Option.getOrUndefined(
      yield* Effect.serviceOption(ScheduledTaskShells.ScheduledTaskShells),
    );
    const stores = {
      boxFaces,
      chatTabs,
      chatControls,
      ...(shellSchedules === undefined ? {} : { shellSchedules }),
    };
    const sql = yield* SqlClient.SqlClient;
    const rankings = yield* Effect.serviceOption(SubagentRankings.SubagentRankings);
    const rankingProviders = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    // Past activity is indexed once, after startup settles. Hour buckets
    // map onto this machine's local days (exactly where its offsets are whole hours), and
    // every user message starts a run, so runs alone carry the history. Later
    // activity is recorded from timestamps already on the shell.
    const indexActivity = Effect.gen(function* () {
      if (!chatControls.needsActivityIndex()) return;
      const rows = yield* sql<{ readonly thread_id: string; readonly hour: string }>`
        SELECT DISTINCT thread_id, substr(requested_at, 1, 13) AS hour
        FROM orchestration_v2_projection_runs
        WHERE requested_at IS NOT NULL
      `.pipe(NodeSqliteClient.backgroundRead);
      chatControls.mergeActivity(
        rows.map((row) => ({
          threadId: row.thread_id,
          at: `${row.hour.replace(" ", "T")}:00:00.000Z`,
        })),
      );
      chatControls.markActivityIndexed();
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not index chat activity.", { cause })),
    );
    yield* Effect.sleep("30 seconds").pipe(Effect.andThen(indexActivity), Effect.forkScoped);
    // Grades saved before follow-ups shared their original's run, or before a run was recorded,
    // wait in the rankings file. Attach those whose run the projection now names exactly, and
    // record follow-ups that finished before their completions were kept.
    if (Option.isSome(rankings))
      yield* Effect.sleep("30 seconds").pipe(
        Effect.andThen(
          rankings.value.attachPending((taskIds) =>
            rankedRunTaskIds(taskIds).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              NodeSqliteClient.backgroundRead,
            ),
          ),
        ),
        // Follow-ups that completed before their completion was recorded on the original run.
        // This reads every subagent with its prompt and report, which took the main thread
        // seconds on a long history.
        Effect.tap(() =>
          completedFollowUpsSince(FLAG_ONLY_GRADING_SINCE).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            NodeSqliteClient.backgroundRead,
            Effect.flatMap((followUps) => rankings.value.record([], followUps)),
          ),
        ),
        Effect.tap((result) => Effect.logInfo("subagent-rankings.pending-grades", result)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not attach waiting subagent grades.", { cause }),
        ),
        Effect.forkScoped,
      );

    // Keep the bounded history window and both shell counts in step with forkRunOrdinals.
    const undoneBeforeFork = sql`run.ordinal < fork.ordinal AND COALESCE(
      json_extract(run.payload_json, '$.rolledBackAfterOrdinal') < fork.ordinal,
      fork.status <> 'rolled_back' OR json_type(fork.payload_json, '$.rolledBackAfterOrdinal') IS NOT NULL
        OR (run.completed_at IS NOT NULL AND run.completed_at < COALESCE(json_extract(fork.payload_json, '$.startedAt'), fork.requested_at))
    )`;

    // For run upserts: a snapshot without `path` keeps the value another event recorded there.

    const keepRecordedRunField = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(excluded.payload_json, ${path}) IS NULL
          AND json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          orchestration_v2_projection_runs.payload_json -> ${path}
        )
        ELSE ${payload}
      END
    `;

    // Latest user-authored request and MCP-created chat preview per thread.
    // Invalidated once a write to a thread's messages has committed: a reader
    // snapshot taken before the commit cannot see it, so clearing earlier would
    // let such a reader cache the old value under a key the commit keeps. A
    // reader caches only if no invalidation landed since before its snapshot.
    const SHELL_MESSAGE_BOX_CACHE_MAX = 4_000;
    let messageBoxWriteEpoch = 0;
    const latestRequestCache = new Map<
      ThreadId,
      { readonly key: string; readonly request: ShellRequest | null }
    >();
    const createdChatPreviewCache = new Map<
      ThreadId,
      { readonly key: string; readonly preview: string | null }
    >();
    const rememberLatestRequest = (
      threadId: ThreadId,
      key: string,
      request: ShellRequest | null,
    ) => {
      latestRequestCache.set(threadId, { key, request });
      if (latestRequestCache.size > SHELL_MESSAGE_BOX_CACHE_MAX) {
        const oldest = latestRequestCache.keys().next();
        if (oldest.done !== true) latestRequestCache.delete(oldest.value);
      }
    };
    const rememberCreatedChatPreview = (
      threadId: ThreadId,
      key: string,
      preview: string | null,
    ) => {
      createdChatPreviewCache.set(threadId, { key, preview });
      if (createdChatPreviewCache.size > SHELL_MESSAGE_BOX_CACHE_MAX) {
        const oldest = createdChatPreviewCache.keys().next();
        if (oldest.done !== true) createdChatPreviewCache.delete(oldest.value);
      }
    };
    const invalidateMessageBoxes = (threadIds: Iterable<ThreadId>) => {
      messageBoxWriteEpoch += 1;
      for (const threadId of threadIds) {
        latestRequestCache.delete(threadId);
        createdChatPreviewCache.delete(threadId);
      }
    };
    const messageBoxThreadIds = (events: ReadonlyArray<OrchestrationV2DomainEvent>) => {
      const threadIds = new Set<ThreadId>();
      for (const event of events) {
        if (event.type === "message.updated") threadIds.add(event.payload.threadId);
        else if (event.type === "thread.created" || event.type === "thread.deleted") {
          threadIds.add(event.payload.id);
        }
      }
      return threadIds;
    };
    const prepareMessageBoxInvalidation = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.sync(() => {
        const threadIds = messageBoxThreadIds(events);
        return threadIds.size === 0
          ? Effect.void
          : Effect.sync(() => invalidateMessageBoxes(threadIds));
      });
    // A write outside a transaction has committed by the time its statement
    // returns. Inside one, the committer runs `prepareMessageBoxInvalidation`.
    const invalidateMessageBoxesIfCommitted = (threadId: ThreadId) =>
      Effect.map(Effect.serviceOption(sql.transactionService), (transaction) => {
        if (Option.isNone(transaction)) invalidateMessageBoxes([threadId]);
      });

    const decodeListedThread = makeThreadListDecoder(LISTED_THREADS_MAX);
    const dispatchHistory = yield* makeMessageDispatchHistory;
    const streamedRows = makeStreamedRowStore();
    const applyRows: NonNullable<ProjectionStoreV2Shape["apply"]["now"]> = (db, events) => {
      for (const event of events) {
        streamedRows.store(db, event);
        dispatchHistory.observe(event);
      }
      streamedRows.touchThreads(db, events);
    };
    const apply: ProjectionStoreV2Shape["apply"] = (event) =>
      Effect.gen(function* () {
        if (isStreamedRowEvent(event)) {
          yield* NodeSqliteClient.direct(sql, (db) => applyRows(db, [event]), identity);
          if (event.type === "message.updated")
            yield* invalidateMessageBoxesIfCommitted(event.payload.threadId);
          return;
        }
        dispatchHistory.observe(event);
        switch (event.type) {
          case "thread.pull-request-link-updated": {
            const thread = yield* getThread(event.threadId);
            yield* apply({
              ...event,
              type: "thread.pull-request-synced",
              payload: applyThreadPullRequestLinkUpdate(thread, event.payload),
            });
            break;
          }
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
          case "thread.tool-overrides-updated":
          case "thread.visited":
          case "thread.marked-unread":
          case "thread.metadata-updated":
          case "thread.pull-request-synced":
          case "thread.runtime-mode-updated":
          case "thread.interaction-mode-updated":
          case "thread.model-selection-updated":
          case "thread.provider-switched": {
            const payloadJson = yield* encodeThreadPayload(
              event.type === "thread.created"
                ? withLinkStateOf(event.payload, undefined)
                : event.payload,
            );
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id,
                project_id,
                title,
                default_provider,
                provider_instance_id,
                runtime_mode,
                interaction_mode,
                active_provider_thread_id,
                created_at,
                updated_at,
                archived_at,
                deleted_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.projectId},
                ${event.payload.title},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.runtimeMode},
                ${event.payload.interactionMode},
                ${event.payload.activeProviderThreadId},
                ${stringField(payload, "createdAt")},
                ${stringField(payload, "updatedAt")},
                ${nullableStringField(payload, "archivedAt")},
                ${nullableStringField(payload, "deletedAt")},
                ${payloadJson}
              )
              ON CONFLICT(thread_id)
              DO UPDATE SET
                project_id = excluded.project_id,
                title = excluded.title,
                default_provider = excluded.default_provider,
                provider_instance_id = excluded.provider_instance_id,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                active_provider_thread_id = excluded.active_provider_thread_id,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at,
                deleted_at = excluded.deleted_at,
                payload_json = CASE
                  WHEN ${event.type !== "thread.created" && event.threadLinkChanged === true ? 1 : 0} THEN excluded.payload_json
                  -- Routine updates keep the stored link state: every link, the mirror and the guard.
                  WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.threadLink') IS NOT NULL
                    OR json_type(orchestration_v2_projection_threads.payload_json, '$.threadLinks') IS NOT NULL
                    OR json_type(orchestration_v2_projection_threads.payload_json, '$.threadLinkGuard') IS NOT NULL
                    OR json_type(orchestration_v2_projection_threads.payload_json, '$.linkedSteerNotes') IS NOT NULL
                    OR json_type(orchestration_v2_projection_threads.payload_json, '$.linkedEditNote') IS NOT NULL
                    OR json_type(excluded.payload_json, '$.threadLink') IS NOT NULL
                    OR json_type(excluded.payload_json, '$.threadLinks') IS NOT NULL
                    OR json_type(excluded.payload_json, '$.threadLinkGuard') IS NOT NULL
                    OR json_type(excluded.payload_json, '$.linkedSteerNotes') IS NOT NULL
                    OR json_type(excluded.payload_json, '$.linkedEditNote') IS NOT NULL
                    THEN json_remove(
                      json_set(
                        json_remove(excluded.payload_json, '$.threadLink', '$.threadLinks', '$.threadLinkGuard', '$.linkedEditNote', '$.linkedSteerNotes'),
                        '$.threadLink', json_extract(orchestration_v2_projection_threads.payload_json, '$.threadLink'),
                        '$.threadLinks', json_extract(orchestration_v2_projection_threads.payload_json, '$.threadLinks'),
                        '$.threadLinkGuard', json_extract(orchestration_v2_projection_threads.payload_json, '$.threadLinkGuard'),
                        '$.linkedSteerNotes', json_extract(orchestration_v2_projection_threads.payload_json, '$.linkedSteerNotes'),
                        '$.linkedEditNote', json_extract(orchestration_v2_projection_threads.payload_json, '$.linkedEditNote')
                      ),
                      CASE WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.threadLink') IS NULL THEN '$.threadLink' ELSE '$.__kept' END,
                      CASE WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.threadLinks') IS NULL THEN '$.threadLinks' ELSE '$.__kept' END,
                      CASE WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.threadLinkGuard') IS NULL THEN '$.threadLinkGuard' ELSE '$.__kept' END,
                      CASE WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.linkedSteerNotes') IS NULL THEN '$.linkedSteerNotes' ELSE '$.__kept' END,
                      CASE WHEN json_type(orchestration_v2_projection_threads.payload_json, '$.linkedEditNote') IS NULL THEN '$.linkedEditNote' ELSE '$.__kept' END
                    )
                  ELSE excluded.payload_json
                END
            `;
            if (event.type === "thread.created" || event.type === "thread.deleted") {
              yield* invalidateMessageBoxesIfCommitted(event.payload.id);
            }
            break;
          }
          case "run.created":
          case "run.updated": {
            const currentRows =
              event.payload.providerThreadId !== null &&
              ["preparing", "starting", "running", "waiting"].includes(event.payload.status)
                ? yield* sql<PayloadRow>`
                    SELECT payload_json FROM orchestration_v2_projection_runs
                    WHERE run_id = ${event.payload.id}
                  `
                : [];
            const current =
              currentRows[0] === undefined
                ? undefined
                : yield* decodeRunPayload(currentRows[0].payload_json);
            const payloadJson = yield* encodeRunPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            // See undoneAtUnknownTime.
            const stored =
              event.payload.status !== "rolled_back"
                ? sql`${payloadJson}`
                : sql`CASE WHEN EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE run_id = ${event.payload.id} AND status = 'rolled_back'
                  AND json_type(payload_json, '$.rolledBackAfterOrdinal') IS NULL
              ) THEN ${payloadJson} ELSE json_set(${payloadJson}, '$.rolledBackAfterOrdinal', COALESCE(
                (SELECT json_extract(payload_json, '$.rolledBackAfterOrdinal')
                 FROM orchestration_v2_projection_runs WHERE run_id = ${event.payload.id}),
                ${event.cleanup ? event.payload.ordinal : null},
                (SELECT ordinal FROM orchestration_v2_projection_runs
                   INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
                 WHERE thread_id = ${event.threadId} AND ordinal > ${event.payload.ordinal}
                   AND status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
                 ORDER BY ordinal DESC LIMIT 1),
                ${event.payload.ordinal}
              )) END`;
            yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id,
                thread_id,
                ordinal,
                provider,
                provider_instance_id,
                provider_thread_id,
                status,
                requested_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.ordinal},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.status},
                ${stringField(payload, "requestedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${stored}
              )
              ON CONFLICT(run_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                ordinal = excluded.ordinal,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                status = excluded.status,
                requested_at = excluded.requested_at,
                completed_at = excluded.completed_at,
                payload_json = ${keepRecordedRunField(
                  keepRecordedRunField(
                    keepRecordedRunField(
                      keepRecordedRunField(
                        keepRecordedRunField(
                          keepRecordedRunField(sql`excluded.payload_json`, "$.delegatedTaskId"),
                          "$.carriedStopTaskIds",
                        ),
                        "$.carriedTaskIds",
                      ),
                      "$.delegatedCompletion",
                    ),
                    "$.restartCancelledBackgroundWork",
                  ),
                  "$.explicitQueue",
                )}
            `;
            dispatchHistory.observe(event);
            if (selectsProviderThread(current, event.payload)) {
              yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET active_provider_thread_id = ${event.payload.providerThreadId},
                  payload_json = json_set(payload_json, '$.activeProviderThreadId', ${event.payload.providerThreadId})
                WHERE thread_id = ${event.payload.threadId}
              `;
            }
            break;
          }
          case "run.background-work-cancelled": {
            // Only this field changes, so a concurrent lifecycle write is never regressed.
            const workJson = yield* encodeRestartCancelledBackgroundWork(
              event.payload.restartCancelledBackgroundWork,
            );
            yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.restartCancelledBackgroundWork',
                json(${workJson})
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "run-attempt.created":
          case "run-attempt.updated": {
            const payloadJson = yield* encodeRunAttemptPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_run_attempts (
                attempt_id,
                thread_id,
                run_id,
                attempt_ordinal,
                root_node_id,
                provider,
                provider_instance_id,
                provider_thread_id,
                provider_turn_id,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.runId},
                ${event.payload.attemptOrdinal},
                ${event.payload.rootNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.status},
                ${payloadJson}
              )
              ON CONFLICT(attempt_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                attempt_ordinal = excluded.attempt_ordinal,
                root_node_id = excluded.root_node_id,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                status = excluded.status,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "subagent.updated": {
            const payloadJson = yield* encodeSubagentPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_subagents (
                subagent_id,
                thread_id,
                run_id,
                parent_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_thread_id,
                child_thread_id,
                origin,
                status,
                started_at,
                completed_at,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.childThreadId},
                ${event.payload.origin},
                ${event.payload.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(subagent_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                parent_node_id = excluded.parent_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                child_thread_id = excluded.child_thread_id,
                origin = excluded.origin,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                updated_at = excluded.updated_at,
                payload_json = CASE
                  WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                    AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS NOT NULL
                  THEN json_set(
                    excluded.payload_json,
                    '$.completionDelivery',
                    json_extract(
                      orchestration_v2_projection_subagents.payload_json,
                      '$.completionDelivery'
                    )
                  )
                  ELSE excluded.payload_json
                END
            `;
            break;
          }
          case "provider-session.attached":
          case "provider-session.updated": {
            const payloadJson = yield* encodeProviderSessionPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_provider_sessions (
                provider_session_id,
                thread_id,
                provider,
                driver,
                provider_instance_id,
                status,
                model,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.status},
                ${event.payload.model},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(provider_session_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                status = excluded.status,
                model = excluded.model,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
              -- A newly attached session often reports its initial state again. Keep both
              -- events and all bindings, without rewriting the session and its four indexes.
              WHERE (thread_id, provider, driver, provider_instance_id, status, model, updated_at, payload_json)
                IS NOT (excluded.thread_id, excluded.provider, excluded.driver, excluded.provider_instance_id,
                        excluded.status, excluded.model, excluded.updated_at, excluded.payload_json)
            `;
            if (event.type === "provider-session.attached") {
              yield* sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
                  provider_session_id,
                  thread_id
                )
                VALUES (${event.payload.id}, ${event.threadId})
              `;
            }
            break;
          }
          case "provider-session.detached": {
            yield* sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${event.payload.providerSessionId}
                AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "provider-thread.updated": {
            const payloadJson = yield* encodeProviderThreadPayload(event.payload);
            const providerThread = event.payload;
            yield* NodeSqliteClient.direct(
              sql,
              (db) => {
                const values = [
                  providerThread.id,
                  providerThread.appThreadId,
                  providerThread.ownerNodeId,
                  providerThread.providerInstanceId,
                  providerThread.driver,
                  providerThread.providerInstanceId,
                  providerThread.providerSessionId,
                  providerThread.status,
                  providerThread.firstRunOrdinal,
                  providerThread.lastRunOrdinal,
                  DateTime.formatIso(providerThread.updatedAt),
                  payloadJson,
                ];
                if (db.run(UPDATE_PROVIDER_THREAD, ...values).changes === 0)
                  db.run(UPSERT_PROVIDER_THREAD, ...values);
              },
              identity,
            );
            if (event.payload.appThreadId !== null) {
              const threadRows = yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${event.payload.appThreadId}
                  AND active_provider_thread_id IS NULL
                LIMIT 1
              `;
              const threadRow = threadRows[0];
              if (threadRow !== undefined) {
                const thread = yield* decodeThreadPayload(threadRow.payload_json);
                if (rosterSelectsProviderThread(thread, event.payload)) {
                  const updatedThreadPayloadJson = yield* encodeThreadPayload({
                    ...thread,
                    activeProviderThreadId: event.payload.id,
                  });
                  yield* sql`
                    UPDATE orchestration_v2_projection_threads
                    SET
                      active_provider_thread_id = ${event.payload.id},
                      payload_json = ${updatedThreadPayloadJson}
                    WHERE thread_id = ${event.payload.appThreadId}
                      AND active_provider_thread_id IS NULL
                  `;
                }
              }
            }
            break;
          }
          case "provider-turn.updated": {
            const existingRows = yield* sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_turns
                    WHERE provider_turn_id = ${event.payload.id}
                    LIMIT 1
                  `;
            const existing = existingRows[0];
            const providerTurn =
              existing === undefined
                ? event.payload
                : upsertProviderTurn(
                    [yield* decodeProviderTurnPayload(existing.payload_json)],
                    event.payload,
                  )[0]!;
            const payloadJson = yield* encodeProviderTurnPayload(providerTurn);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_provider_turns (
                provider_turn_id,
                thread_id,
                provider_thread_id,
                node_id,
                run_attempt_id,
                ordinal,
                status,
                started_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${providerTurn.providerThreadId},
                ${providerTurn.nodeId},
                ${providerTurn.runAttemptId},
                ${providerTurn.ordinal},
                ${providerTurn.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${payloadJson}
              )
              ON CONFLICT(provider_turn_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider_thread_id = excluded.provider_thread_id,
                node_id = excluded.node_id,
                run_attempt_id = excluded.run_attempt_id,
                ordinal = excluded.ordinal,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                payload_json = excluded.payload_json
            `;
            dispatchHistory.observe(event);
            break;
          }
          case "runtime-request.updated": {
            const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_runtime_requests (
                runtime_request_id,
                thread_id,
                node_id,
                provider_turn_id,
                kind,
                status,
                created_at,
                resolved_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.nodeId},
                ${event.payload.providerTurnId},
                ${event.payload.kind},
                ${event.payload.status},
                ${stringField(payload, "createdAt")},
                ${nullableStringField(payload, "resolvedAt")},
                ${payloadJson}
              )
              ON CONFLICT(runtime_request_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                node_id = excluded.node_id,
                provider_turn_id = excluded.provider_turn_id,
                kind = excluded.kind,
                status = excluded.status,
                created_at = excluded.created_at,
                resolved_at = excluded.resolved_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "plan.updated": {
            const payloadJson = yield* encodePlanPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_plans (
                plan_id,
                thread_id,
                run_id,
                node_id,
                kind,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${payloadJson}
              )
              ON CONFLICT(plan_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                kind = excluded.kind,
                status = excluded.status,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "checkpoint-scope.created": {
            const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_checkpoint_scopes (
                scope_id,
                thread_id,
                run_id,
                node_id,
                parent_scope_id,
                provider_thread_id,
                kind,
                ordinal_within_parent,
                advances_app_run_count,
                created_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.parentScopeId},
                ${event.payload.providerThreadId},
                ${event.payload.kind},
                ${event.payload.ordinalWithinParent},
                ${booleanInt(event.payload.advancesAppRunCount)},
                ${stringField(payload, "createdAt")},
                ${payloadJson}
              )
              ON CONFLICT(scope_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                parent_scope_id = excluded.parent_scope_id,
                provider_thread_id = excluded.provider_thread_id,
                kind = excluded.kind,
                ordinal_within_parent = excluded.ordinal_within_parent,
                advances_app_run_count = excluded.advances_app_run_count,
                created_at = excluded.created_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "checkpoint.captured": {
            const payloadJson = yield* encodeCheckpointPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_checkpoints (
                checkpoint_id,
                thread_id,
                scope_id,
                run_id,
                node_id,
                parent_checkpoint_id,
                ordinal_within_scope,
                app_run_ordinal,
                status,
                captured_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.scopeId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.parentCheckpointId},
                ${event.payload.ordinalWithinScope},
                ${event.payload.appRunOrdinal},
                ${event.payload.status},
                ${stringField(payload, "capturedAt")},
                ${payloadJson}
              )
              ON CONFLICT(checkpoint_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                scope_id = excluded.scope_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                parent_checkpoint_id = excluded.parent_checkpoint_id,
                ordinal_within_scope = excluded.ordinal_within_scope,
                app_run_ordinal = excluded.app_run_ordinal,
                status = excluded.status,
                captured_at = excluded.captured_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "checkpoint.rollback-requested":
            break;
          case "context-handoff.updated": {
            const payloadJson = yield* encodeContextHandoffPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_context_handoffs (
                context_handoff_id,
                thread_id,
                target_run_id,
                to_provider_thread_id,
                strategy,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.targetRunId},
                ${event.payload.toProviderThreadId},
                ${event.payload.strategy},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(context_handoff_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                target_run_id = excluded.target_run_id,
                to_provider_thread_id = excluded.to_provider_thread_id,
                strategy = excluded.strategy,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "context-transfer.created":
          case "context-transfer.updated": {
            const payloadJson = yield* encodeContextTransferPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            yield* sql`
              INSERT INTO orchestration_v2_projection_context_transfers (
                context_transfer_id,
                source_thread_id,
                target_thread_id,
                target_run_id,
                type,
                status,
                source_provider,
                target_provider,
                source_provider_instance_id,
                target_provider_instance_id,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.sourceThreadId},
                ${event.payload.targetThreadId},
                ${event.payload.targetRunId},
                ${event.payload.type},
                ${event.payload.status},
                ${event.payload.sourceProviderInstanceId},
                ${event.payload.targetProviderInstanceId},
                ${event.payload.sourceProviderInstanceId},
                ${event.payload.targetProviderInstanceId},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(context_transfer_id)
              DO UPDATE SET
                source_thread_id = excluded.source_thread_id,
                target_thread_id = excluded.target_thread_id,
                target_run_id = excluded.target_run_id,
                type = excluded.type,
                status = excluded.status,
                source_provider = excluded.source_provider,
                target_provider = excluded.target_provider,
                source_provider_instance_id = excluded.source_provider_instance_id,
                target_provider_instance_id = excluded.target_provider_instance_id,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
        }

        if (
          !preservesThreadActivityTime(event) &&
          event.type !== "thread.created" &&
          event.type !== "thread.archived" &&
          event.type !== "thread.unarchived" &&
          event.type !== "thread.deleted" &&
          event.type !== "thread.settled" &&
          event.type !== "thread.unsettled" &&
          event.type !== "thread.snoozed" &&
          event.type !== "thread.unsnoozed" &&
          event.type !== "thread.auto-settle-set" &&
          event.type !== "thread.pinned" &&
          event.type !== "thread.unpinned" &&
          event.type !== "thread.pin-reordered" &&
          event.type !== "thread.tool-overrides-updated" &&
          event.type !== "thread.visited" &&
          event.type !== "thread.marked-unread" &&
          event.type !== "thread.metadata-updated" &&
          event.type !== "thread.runtime-mode-updated" &&
          event.type !== "thread.interaction-mode-updated" &&
          event.type !== "thread.model-selection-updated" &&
          event.type !== "thread.provider-switched"
        ) {
          yield* NodeSqliteClient.direct(
            sql,
            (db) => touchThread(db, event.threadId, event.occurredAt),
            identity,
          );
        }
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectionStoreApplyEventError({
              eventType: event.type,
              cause,
            }),
        ),
      );

    // SQLite trim defaults to ASCII space; use exactly JavaScript's trim set so
    // outputOmitted also survives an all-whitespace prefix and a nonblank tail.
    const wireWhitespace =
      "\u0009\u000a\u000b\u000c\u000d \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
    const wireTurnItemPayload = sql`
      CASE item.type
        WHEN 'handoff' THEN json_remove(item.payload_json, '$.summary')
        WHEN 'file_change' THEN CASE
          WHEN item.status = 'failed'
            THEN json_remove(item.payload_json, '$.oldStr', '$.newStr')
          WHEN length(trim(json_extract(item.payload_json, '$.diffStr'), ${wireWhitespace})) > 0
            THEN json_set(
              json_remove(item.payload_json, '$.oldStr', '$.newStr', '$.diffStr'),
              '$.diffOmitted', json('true')
            )
          ELSE json_remove(item.payload_json, '$.oldStr', '$.newStr', '$.diffStr')
          END
        WHEN 'command_execution' THEN (
          SELECT CASE
          -- substr counts Unicode code points, so this preserves at least the
          -- UTF-16 prefix the wire failure scan needs, including when a later
          -- NUL stops SQLite's length/substr. Shorter prefixes stay intact.
          WHEN json_type(payload, '$.output') = 'text'
            AND length(substr(json_extract(payload, '$.output'), 1, ${COMMAND_OUTPUT_FAILURE_SCAN_CHARS + 1})) > ${COMMAND_OUTPUT_FAILURE_SCAN_CHARS}
          THEN json_patch(
            json_set(jsonb_remove(payload, '$.output'),
              '$.output', substr(json_extract(payload, '$.output'), 1, ${COMMAND_OUTPUT_FAILURE_SCAN_CHARS})),
            CASE WHEN length(trim(substr(json_extract(payload, '$.output'), 1, ${COMMAND_OUTPUT_FAILURE_SCAN_CHARS}), ${wireWhitespace})) > 0
                OR length(trim(json_extract(payload, '$.output'), ${wireWhitespace})) > 0
                OR instr(json_extract(payload, '$.output'), char(0)) > 0
              THEN '{"outputOmitted":true}' ELSE '{}' END
          ) ELSE item.payload_json END
          -- A per-row coroutine parses the large JSON once. OFFSET prevents
          -- flattening from duplicating jsonb() at every field access.
          FROM (SELECT jsonb(item.payload_json) AS payload LIMIT -1 OFFSET 0)
        )
        ELSE item.payload_json
      END
    `;

    const readProviderTurnRows = (
      threadId: ThreadId,
      filter: Statement.Fragment = sql``,
      index: Statement.Fragment = sql`INDEXED BY orchestration_v2_projection_provider_turns_thread_idx`,
    ) => sql<PayloadRow>`
      -- Sort row IDs before loading the payloads into JavaScript.
      SELECT (
        SELECT payload_json FROM orchestration_v2_projection_provider_turns
        WHERE rowid = ordered.turn_rowid
      ) AS payload_json
      FROM (
        SELECT rowid AS turn_rowid FROM orchestration_v2_projection_provider_turns ${index}
        WHERE thread_id = ${threadId} ${filter}
        ORDER BY provider_thread_id ASC, ordinal ASC
      ) AS ordered
    `;

    /** Whether a provider thread is the chat's own, a node's of it, or one of its subagents'. */
    const ownsProviderThread = (threadId: ThreadId, name: string) => {
      const row = sql.literal(name);
      return sql`(${row}.thread_id = ${threadId}
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes AS n
          WHERE n.node_id = ${row}.owner_node_id AND n.thread_id = ${threadId})
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents AS s
          INDEXED BY orchestration_v2_projection_subagents_provider_thread_idx
          WHERE s.provider_thread_id = ${row}.provider_thread_id AND s.thread_id = ${threadId}))`;
    };

    const readCanonicalProjection = (
      threadId: ThreadId,
      window?: {
        readonly rowLimit: number;
        readonly userTurnLimit?: number | undefined;
        readonly anchorItemId?: TurnItemId | undefined;
        readonly requiredRunId?: RunId | undefined;
        readonly suppressLocal?: boolean | undefined;
        readonly forWire?: boolean | undefined;
      },
      fields?: ReadonlyArray<ProjectionRecordField>,
      filter?: ProjectionRecordFilter,
    ) =>
      Effect.gen(function* () {
        // Where a partial index covers exactly the wanted slice, spell it
        // with literals and name the index outright, so the read seeks
        // matching items instead of walking every item the thread holds.
        // Run-bounded reads keep the run index.
        const failedErrors =
          filter?.turnItemTypes?.length === 1 &&
          filter.turnItemTypes[0] === "error" &&
          filter.turnItemStatuses?.length === 1 &&
          filter.turnItemStatuses[0] === "failed";
        // Secret cards share a primary-key prefix, so seeking that range avoids
        // walking the thread's full tool history when no narrower key is given.
        const secretRequests =
          filter?.turnItemIds === undefined &&
          filter?.turnItemNodeIds === undefined &&
          filter?.turnItemRunId === undefined &&
          filter?.turnItemRunIds === undefined &&
          filter?.turnItemTypes?.length === 1 &&
          filter.turnItemTypes[0] === "secret_request";
        // Background work still running, which Stop and the Waiting strip read thread-wide.
        const activeBackgroundWork =
          filter?.turnItemRunId === undefined &&
          filter?.turnItemRunIds === undefined &&
          filter?.turnItemNodeIds === undefined &&
          hasExactly(filter?.turnItemTypes, ACTIVE_BACKGROUND_WORK_TYPES) &&
          hasExactly(filter?.turnItemStatuses, ACTIVE_BACKGROUND_WORK_STATUSES);
        const turnItemIndexHint =
          filter?.turnItemIds !== undefined || secretRequests
            ? sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_turn_items_1`
            : failedErrors
              ? sql`INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx`
              : activeBackgroundWork
                ? sql`INDEXED BY orchestration_v2_projection_turn_items_recovery_idx`
                : filter?.turnItemNodeIds !== undefined
                  ? sql`INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx`
                  : filter?.turnItemRunId !== undefined || filter?.turnItemRunIds !== undefined
                    ? sql`INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx`
                    : filter?.turnItemTypes?.length === 1 &&
                        filter.turnItemTypes[0] === "user_message"
                      ? sql`INDEXED BY orchestration_v2_projection_turn_items_user_message_idx`
                      : sql``;
        const readTurnItems =
          (fields !== undefined && !fields.includes("turnItems")) ||
          (window === undefined &&
            (filter?.turnItemIds?.length === 0 ||
              filter?.turnItemNodeIds?.length === 0 ||
              filter?.turnItemTypes?.length === 0 ||
              filter?.turnItemMessageIds?.length === 0 ||
              filter?.turnItemStatuses?.length === 0 ||
              filter?.turnItemRunIds?.length === 0))
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json
                FROM ${filter?.turnItemRunIds === undefined ? sql`orchestration_v2_projection_turn_items` : sql`(SELECT value AS wanted_run FROM json_each(${encodeNullableIds([...new Set(filter.turnItemRunIds)])})) CROSS JOIN orchestration_v2_projection_turn_items`} ${turnItemIndexHint}
                WHERE thread_id = ${threadId}
                  ${filter?.turnItemIds === undefined ? sql`` : sql`AND turn_item_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemIds)}))`}
                  ${secretRequests ? sql`AND turn_item_id >= ${SECRET_REQUEST_TURN_ITEM_ID_PREFIX} AND turn_item_id < ${SECRET_REQUEST_TURN_ITEM_ID_PREFIX_END}` : sql``}
                  ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
                  ${filter?.turnItemTypes === undefined ? sql`` : activeBackgroundWork ? sql`AND type IN ('command_execution', 'dynamic_tool', 'subagent')` : secretRequests ? sql`AND type = 'secret_request'` : filter.turnItemTypes.length === 1 && filter.turnItemTypes[0] === "user_message" ? sql`AND type = 'user_message'` : filter.turnItemTypes.length === 1 && filter.turnItemTypes[0] === "error" ? sql`AND type = 'error'` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
                  ${filter?.turnItemMessageIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemMessageIds)}))`}
                  ${filter?.turnItemStatuses === undefined ? sql`` : activeBackgroundWork ? sql`AND status IN ('pending', 'running', 'waiting')` : filter.turnItemStatuses.length === 1 && filter.turnItemStatuses[0] === "failed" ? sql`AND status = 'failed'` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
                  ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
                  ${filter?.turnItemRunIds === undefined ? sql`` : sql`AND run_id IS wanted_run`}
                ORDER BY ordinal ASC, turn_item_id ASC
              `
              : sql<PayloadRow>`
                WITH eligible AS NOT MATERIALIZED (
                  SELECT item.rowid AS item_rowid, item.payload_json, item.ordinal, item.turn_item_id,
                    item.run_id, item.node_id, item.type
                  FROM orchestration_v2_projection_turn_items AS item
                  LEFT JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = item.run_id
                  WHERE item.thread_id = ${threadId}
                    AND item.ordinal <= COALESCE(
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${threadId}
                          AND turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    AND (
                      (${window.requiredRunId ?? null} IS NOT NULL AND (
                        run.status IS NOT 'rolled_back' OR NOT EXISTS (
                          SELECT 1 FROM orchestration_v2_projection_runs fork
                          WHERE fork.run_id = ${window.requiredRunId ?? null} AND ${undoneBeforeFork}
                        )
                      ))
                      OR (
                        (run.status IS NULL OR run.status <> 'rolled_back')
                        AND NOT (
                          item.type = 'user_message'
                          AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
                          AND run.status IS 'cancelled'
                          AND COALESCE(json_extract(run.payload_json, '$.retainQueuedMessage'), 0) = 0
                        )
                      )
                    )
                    AND (
                      ${window.requiredRunId ?? null} IS NULL
                      OR (
                        item.run_id IS NULL
                        AND EXISTS (
                          SELECT 1
                          FROM orchestration_v2_projection_threads AS source_thread
                          WHERE source_thread.thread_id = item.thread_id
                            AND json_extract(source_thread.payload_json, '$.historyOrigin') = 'v1_import'
                        )
                      )
                      OR run.ordinal <= (
                        SELECT required_run.ordinal
                        FROM orchestration_v2_projection_runs AS required_run
                        WHERE required_run.thread_id = item.thread_id
                          AND required_run.run_id = ${window.requiredRunId ?? null}
                        LIMIT 1
                      )
                    )
                    AND NOT (
                      item.type = 'run_interrupt_result'
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_run_attempts AS attempt
                        WHERE attempt.run_id = item.run_id
                          AND attempt.root_node_id = item.node_id
                          AND attempt.status = 'superseded'
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS request
                        WHERE request.thread_id = item.thread_id
                          AND request.run_id = item.run_id
                          AND request.type = 'run_interrupt_request'
                      )
                    )
                ), run_starts AS (
                  -- A wake (PR watch, task completion) starts its run with a
                  -- notification instead of a user message. Read the first
                  -- input of each run, newest run first, and add the
                  -- notifications to the user-message turn starts. A run
                  -- without an eligible first input (queued, rolled back) is
                  -- skipped, so it cannot hide older turns. CROSS JOIN keeps
                  -- the runs as the outer loop, and each probe reads only the
                  -- first rows of a run.
                  SELECT start.ordinal, start.type
                  FROM orchestration_v2_projection_runs AS recent_run
                  CROSS JOIN eligible AS start ON start.item_rowid = (
                    SELECT first_input.rowid
                    FROM orchestration_v2_projection_turn_items AS first_input
                    WHERE first_input.run_id = recent_run.run_id
                      AND first_input.type IN ('user_message', 'notification')
                    ORDER BY first_input.ordinal
                    LIMIT 1
                  )
                  WHERE recent_run.thread_id = ${threadId}
                    AND recent_run.ordinal <= COALESCE(
                      (SELECT ordinal FROM orchestration_v2_projection_runs
                       WHERE thread_id = ${threadId} AND run_id = ${window.requiredRunId ?? null}),
                      (
                        SELECT anchor_run.ordinal
                        FROM orchestration_v2_projection_turn_items AS anchor_item
                        JOIN orchestration_v2_projection_runs AS anchor_run
                          ON anchor_run.run_id = anchor_item.run_id
                        WHERE anchor_item.thread_id = ${threadId}
                          AND anchor_item.turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    AND ${window.userTurnLimit ?? null} IS NOT NULL
                  ORDER BY recent_run.ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), turn_anchors AS (
                  SELECT ordinal, payload_json
                  FROM (
                    SELECT ordinal, payload_json
                    FROM eligible
                    WHERE type = 'user_message'
                      AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
                      AND ${window.userTurnLimit ?? null} IS NOT NULL
                    ORDER BY ordinal DESC
                    LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                  )
                  UNION ALL
                  SELECT ordinal, NULL FROM run_starts WHERE type = 'notification'
                  ORDER BY ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), user_anchors AS (
                  SELECT ordinal
                  FROM turn_anchors
                  WHERE json_extract(payload_json, '$.createdBy') = 'user'
                  ORDER BY ordinal DESC
                  LIMIT ${(window.userTurnLimit ?? 0) + 2}
                ), boundary AS (
                  SELECT CASE
                    WHEN COUNT(*) >= ${(window.userTurnLimit ?? 0) + 2} THEN MIN(ordinal)
                    WHEN (SELECT COUNT(*) FROM turn_anchors) >= ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                      THEN (SELECT MIN(ordinal) FROM turn_anchors)
                    ELSE 0
                  END AS ordinal
                  FROM user_anchors
                ), latest_user_turn AS (
                  -- Mirrors selectOlderTimelinePage: whole turns while the
                  -- newest user turn fits the turn row budget, otherwise the
                  -- window pages from inside that turn with the row limit.
                  SELECT COUNT(*) AS row_count
                  FROM (
                    SELECT 1
                    FROM eligible
                    WHERE ordinal >= (SELECT MAX(ordinal) FROM user_anchors)
                    LIMIT ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1}
                  )
                ), selected AS (
                  -- Choose and sort rows by ID, then fetch payloads in that
                  -- order. A turn window can hold megabytes of tool output, and
                  -- carrying it through the union and sort cost about a second.
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM eligible
                  WHERE ordinal >= (SELECT ordinal FROM boundary)
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT CASE
                    WHEN ${window.rowLimit} = 0 THEN 0
                    WHEN (SELECT row_count FROM latest_user_turn)
                      BETWEEN 1 AND ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems}
                      THEN ${THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT}
                    ELSE ${window.rowLimit}
                  END
                ), retained AS MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id FROM selected
                  UNION
                  SELECT request.rowid AS item_rowid, request.ordinal, request.turn_item_id
                  FROM orchestration_v2_projection_turn_items AS request
                  WHERE request.run_id IN (
                      SELECT run_id FROM selected
                      WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
                    )
                    AND request.type = 'run_interrupt_request'
                  UNION
                  SELECT rowid AS item_rowid, ordinal, turn_item_id
                  FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                  WHERE thread_id = ${threadId}
                    AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND status IN ('pending', 'running', 'waiting')
                    AND type = 'subagent' AND json_type(payload_json, '$.childActivity') = 'object'
                    AND ${window.anchorItemId ?? null} IS NULL
                    AND ${window.requiredRunId ?? null} IS NULL
                  UNION
                  -- A question or approval still waiting for an answer renders
                  -- from its request item, however many turns ago it was asked.
                  -- Without it the chat shows no card while the chat list still
                  -- says it needs an answer.
                  SELECT item.rowid AS item_rowid, item.ordinal, item.turn_item_id
                  -- CROSS JOIN keeps the few open requests as the outer loop:
                  -- without statistics SQLite may walk every item of the chat.
                  FROM orchestration_v2_projection_runtime_requests AS request
                    INDEXED BY orchestration_v2_projection_runtime_requests_thread_status_idx
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
                    ON item.node_id = request.node_id AND item.thread_id = request.thread_id
                  WHERE request.thread_id = ${threadId}
                    AND request.status = 'pending'
                    AND item.type IN ('user_input_request', 'approval_request')
                    AND ${window.rowLimit} > 0
                    AND ${window.anchorItemId ?? null} IS NULL
                    AND ${window.requiredRunId ?? null} IS NULL
                  UNION
                  SELECT latest.item_rowid, latest.ordinal, latest.turn_item_id
                  FROM (
                    SELECT rowid AS item_rowid, ordinal, turn_item_id
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId}
                      AND ${window.anchorItemId ?? null} IS NULL
                      AND ${window.requiredRunId ?? null} IS NULL
                    ORDER BY ordinal DESC, turn_item_id DESC
                    LIMIT 1
                  ) AS latest
                  ORDER BY ordinal ASC, turn_item_id ASC
                )
                -- CROSS JOIN keeps the sorted IDs as the outer loop, so SQLite
                -- skips sorting again once the payloads are attached. Carry the
                -- rowid through selection to avoid a second string-key index lookup.
                SELECT ${window.forWire === true ? wireTurnItemPayload : sql`item.payload_json`} AS payload_json
                FROM retained
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.rowid = retained.item_rowid
                ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
              `;
        const [[threadRow], boundedTurnItemRows] = yield* NodeSqliteClient.readTogether([
          sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
            LIMIT 1
          `,
          readTurnItems,
        ]);
        if (threadRow === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        // Reuse the decoded items for cohort IDs and the resulting projection.
        // Parsing these rows separately duplicates every retained tool output.
        const turnItems = yield* decodeRows(decodeTurnItemPayload, threadId)(boundedTurnItemRows);
        // The same run, provider turn or node can own hundreds of retained
        // items. Send each ID to SQLite once so keyed joins don't repeat work.
        const cohortJson = (field: string) => {
          if (window === undefined) return "[]";
          const ids = new Set<string>();
          for (const item of turnItems) {
            const id = nullableStringField(item, field);
            if (id !== null) ids.add(id);
          }
          return JSON.stringify([...ids]);
        };
        const cohortRunIds = cohortJson("runId");
        // Both the node walk and the snapshot need these attempts. The thread index
        // cannot seek by status, so collect the roots and the retained bodies in one pass.
        const windowAttempts =
          window === undefined
            ? undefined
            : NodeSqliteClient.keepRows(sql<PayloadRow & { root_node_id: string }>`
            SELECT root_node_id, payload_json FROM orchestration_v2_projection_run_attempts
              INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds})))
            ORDER BY run_id ASC, attempt_ordinal ASC
          `);
        // A run can contain thousands of completed nodes. Load the visible
        // nodes and live control dependencies, then walk only their ancestors.
        const windowNodes =
          window === undefined ||
          windowAttempts === undefined ||
          (fields !== undefined &&
            fields.every(
              (field) => field === "runs" || field === "attempts" || field === "turnItems",
            ))
            ? undefined
            : NodeSqliteClient.keepRows(sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT value FROM json_each(${windowAttempts.ids("root_node_id")})
              ${
                window.requiredRunId === undefined
                  ? sql``
                  : sql`UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND run_id = ${window.requiredRunId}`
              }
              UNION
              SELECT json_extract(run.payload_json, '$.rootNodeId')
              FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_recovery_idx
              WHERE run.thread_id = ${threadId}
                AND run.status IN ('queued','preparing','starting','running','waiting')
              UNION
              SELECT json_extract(run.payload_json, '$.rootNodeId')
              FROM json_each(${cohortRunIds}) AS wanted
              CROSS JOIN orchestration_v2_projection_runs AS run
                ON run.run_id = wanted.value
              WHERE run.thread_id = ${threadId}
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId')
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND run_id = ${window.requiredRunId ?? null}
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
                INDEXED BY orchestration_v2_projection_runtime_requests_thread_status_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            -- Sort IDs before fetching bodies, so large payloads never enter
            -- SQLite's temporary sort. The node read restores this order by key.
            SELECT retained.node_id
            FROM retained
            LEFT JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.node_id AND node.thread_id = ${threadId}
            WHERE retained.node_id IS NOT NULL
            ORDER BY COALESCE(node.started_at, ''), retained.node_id ASC
          `);
        const cohortNodeIds = windowNodes?.ids("node_id") ?? cohortJson("nodeId");
        const cohortProviderThreadIds = cohortJson("providerThreadId");
        const cohortProviderTurnIds = cohortJson("providerTurnId");
        const cohortMessageIds = cohortJson("messageId");
        const cohortPlanIds = cohortJson("planId");
        const cohortCheckpointIds = cohortJson("checkpointId");
        const cohortHandoffIds = cohortJson("contextHandoffId");
        // Asked where the index can answer: a lead chat has a transfer for every subagent it had.
        const transferIsWanted =
          window === undefined
            ? sql``
            : sql`AND (
                status IN ('pending','running','waiting')
                OR target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                ${
                  cohortHandoffIds === "[]"
                    ? sql``
                    : sql`OR json_extract(payload_json, '$.contextHandoffId') IN
                  (SELECT value FROM json_each(${cohortHandoffIds}))`
                })`;

        const [
          windowAttemptRows,
          ,
          thread,
          runRows,
          chosenAttemptRows,
          nodeRows,
          subagentRows,
          providerSessionRows,
          providerThreadRows,
          providerTurnRows,
          runtimeRequestRows,
          messageRows,
          planRows,
          checkpointScopeRows,
          checkpointRows,
          contextHandoffRows,
          contextTransferRows,
        ] = yield* NodeSqliteClient.readTogether([
          // In front of the reads that use the ids of these two.
          windowAttempts?.read ?? Effect.succeed([]),
          windowNodes?.read ?? Effect.succeed([]),
          decodeThreadPayload(threadRow.payload_json),
          fields !== undefined && !fields.includes("runs")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs ${filter?.activeRunsOnly ? sql`INDEXED BY orchestration_v2_projection_runs_thread_status_idx` : filter?.resultDeliveryRunsOnly ? sql`INDEXED BY orchestration_v2_projection_runs_delivery_idx` : filter?.scheduledRetryRunsOnly ? sql`INDEXED BY orchestration_v2_projection_runs_dispatch_idx` : filter?.runsCancelledAt !== undefined ? sql`INDEXED BY orchestration_v2_projection_runs_thread_status_idx` : filter?.runIds === undefined ? sql`` : sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1`}
            WHERE thread_id = ${threadId}
              ${filter?.resultDeliveryRunsOnly ? sql`AND ${sql.literal(resultDeliveryRunSql)}` : sql``}
              ${
                filter?.recoveryRuns === "carriers"
                  ? sql`AND CASE WHEN json_valid(payload_json)
                    THEN json_array_length(payload_json, '$.carriedTaskIds') > 0 ELSE 0 END`
                  : sql``
              }
              ${
                filter?.recoveryRuns === "consumers"
                  ? sql`AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.userMessageId') END IN (
                      SELECT json_extract(payload_json, '$.delegatedCompletion.delivery.messageId')
                      FROM orchestration_v2_projection_runs
                        INDEXED BY orchestration_v2_projection_runs_delivery_idx
                      WHERE thread_id = ${threadId} AND ${sql.literal(resultDeliveryRunSql)}
                    )`
                  : sql``
              }
              ${filter?.scheduledRetryRunsOnly ? sql`AND ${sql.literal(retryStatusSql)} = 'scheduled' AND status <> 'rolled_back'` : sql``}
              ${
                filter?.closing
                  ? sql`AND (
                ${filter.closing === "archive" ? sql`status = 'queued'` : sql`status IN ('queued','preparing','starting','running','waiting')`}
                OR json_type(payload_json, '$.delegatedCompletion') = 'object'
                OR run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND origin = 'app_owned'
                )
              )`
                  : sql``
              }
              ${filter?.activeRunsOnly ? sql`AND status IN ('queued','preparing','starting','running','waiting')` : sql``}
              ${filter?.runsCancelledAt === undefined ? sql`` : sql`AND status = 'cancelled' AND completed_at = ${DateTime.formatIso(filter.runsCancelledAt)}`}
              ${filter?.runIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.runIds)}))`}
              ${
                filter?.runsFrom === undefined
                  ? sql``
                  : filter.runsFrom === "latest"
                    ? sql`AND ordinal = (
                        SELECT MAX(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
                      )`
                    : sql`AND ordinal >= (
                        SELECT ordinal FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId} AND run_id = ${filter.runsFrom.runId}
                      )`
              }
            ORDER BY ordinal ASC
          `
              : sql<PayloadRow>`
            SELECT run.payload_json
            FROM (
              SELECT run_id
              FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_recovery_idx
              WHERE thread_id = ${threadId}
                AND status IN ('queued','preparing','starting','running','waiting')
              UNION
              SELECT run.run_id
              FROM json_each(${cohortRunIds}) AS wanted
              CROSS JOIN orchestration_v2_projection_runs AS run
                ON run.run_id = wanted.value
              WHERE run.thread_id = ${threadId}
              UNION
              SELECT run_id
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND run_id = ${window.requiredRunId ?? null}
            ) AS retained
            CROSS JOIN orchestration_v2_projection_runs AS run
              ON run.run_id = retained.run_id
            ORDER BY run.ordinal ASC
          `,
          fields !== undefined && !fields.includes("attempts")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
              INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
            WHERE thread_id = ${threadId}
              ${
                filter?.closing === "delete"
                  ? sql`AND run_id IN (
                SELECT run_id FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND status IN ('queued','preparing','starting','running','waiting')
              )`
                  : filter?.closing === "archive"
                    ? sql`AND status IN ('pending','running') AND run_id IN (
                SELECT run_id FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND status = 'queued'
              )`
                    : sql``
              }
              ${filter?.attemptRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.attemptRunIds)}))`}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
              : Effect.succeed(undefined),
          (fields !== undefined && !fields.includes("nodes")) ||
          (window === undefined &&
            (filter?.nodeIds?.length === 0 || filter?.nodeRunIds?.length === 0))
            ? Effect.succeed([])
            : window === undefined
              ? sql<
                  PayloadRow & {
                    readonly node_id: string;
                    readonly started_at: string | null;
                  }
                >`
            SELECT ${sql.literal(nodePayloadOfNode)} AS payload_json, node.node_id, node.started_at
            FROM orchestration_v2_projection_nodes AS node ${filter?.nodeIds !== undefined ? sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1` : filter?.nodeRunIds !== undefined ? sql`INDEXED BY orchestration_v2_projection_nodes_thread_run_idx` : filter?.liveNodesOnly === true ? sql`INDEXED BY orchestration_v2_projection_nodes_live_idx` : sql``}
            WHERE node.thread_id = ${threadId}
              ${filter?.nodeIds === undefined ? sql`` : sql`AND node.node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))`}
              ${filter?.nodeRunIds === undefined ? sql`` : sql`AND node.run_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeRunIds)}))`}
              ${filter?.liveNodesOnly === true ? sql`AND node.status IN ('pending', 'starting', 'running', 'waiting')` : sql``}
              ${
                filter?.omitSettledLeafNodes === true
                  ? sql`AND NOT (
                      node.kind IN ('tool_call', 'assistant_message', 'reasoning')
                      AND node.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                      AND node.run_id IS NOT NULL
                      -- Build the small live-run set once rather than seeking
                      -- the run for every finished leaf in the chat.
                      AND node.run_id NOT IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                    )`
                  : sql``
              }
              `.pipe(
                  // SQLite's synchronous temporary sort copies every payload.
                  // Sort references by the same keys after reading the bodies.
                  Effect.map((rows) =>
                    rows.toSorted((left, right) => {
                      const leftStart = left.started_at ?? "";
                      const rightStart = right.started_at ?? "";
                      if (leftStart !== rightStart) return leftStart < rightStart ? -1 : 1;
                      return left.node_id < right.node_id
                        ? -1
                        : left.node_id > right.node_id
                          ? 1
                          : 0;
                    }),
                  ),
                )
              : sql<PayloadRow & { readonly position: number }>`
            -- Keep retained IDs outermost so SQLite looks up each node by its
            -- primary key instead of scanning every historical node in the thread.
            SELECT ${sql.literal(nodePayloadOfNode)} AS payload_json, retained.key AS position
            FROM json_each(${cohortNodeIds}) AS retained
            CROSS JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.value
            WHERE node.thread_id = ${threadId}
          `.pipe(
                  Effect.map((rows) =>
                    rows.toSorted((left, right) => left.position - right.position),
                  ),
                ),
          fields !== undefined && !fields.includes("subagents")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents
              ${filter?.subagentIds !== undefined || filter?.recoverySubagentsOnly ? sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_subagents_1` : filter?.subagentChildThreadId !== undefined ? sql`INDEXED BY orchestration_v2_projection_subagents_child_thread_idx` : filter?.unfinishedTaskRunId !== undefined || filter?.subagentRunIds !== undefined ? sql`INDEXED BY orchestration_v2_projection_subagents_run_idx` : sql`INDEXED BY orchestration_v2_projection_subagents_thread_idx`}
            WHERE thread_id = ${threadId}
              ${filter?.closing ? sql`AND origin = 'app_owned'` : sql``}
              ${
                filter?.unfinishedTaskRunId === undefined
                  ? sql``
                  : sql`AND run_id = ${filter.unfinishedTaskRunId}
                AND status NOT IN ('completed','failed','cancelled','interrupted')`
              }
              ${filter?.subagentRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentRunIds)}))`}
              ${filter?.activeSubagentsOnly ? sql`AND status IN ('pending', 'running', 'waiting')` : sql``}
              ${filter?.subagentsFailedSince === undefined ? sql`` : sql`AND status = 'failed' AND completed_at >= ${DateTime.formatIso(filter.subagentsFailedSince)}`}
              ${filter?.subagentChildThreadId === undefined ? sql`` : sql`AND child_thread_id = ${filter.subagentChildThreadId}`}
              ${
                filter?.recoverySubagentsOnly
                  ? sql`AND subagent_id IN (
                    -- A parent can have thousands of reports. Look up just those
                    -- still owed, including claims from older builds.
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                      INDEXED BY orchestration_v2_projection_subagents_undelivered_idx
                    WHERE thread_id = ${threadId} AND ${sql.literal(undeliveredSubagentSql)}
                    UNION
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                      INDEXED BY orchestration_v2_projection_subagents_turn_delivery_idx
                    WHERE thread_id = ${threadId} AND ${sql.literal(turnDeliverySubagentSql())}
                  )`
                  : sql``
              }
              ${filter?.subagentIds === undefined ? sql`` : sql`AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentIds)}))`}
            ORDER BY started_at ASC, subagent_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
              INDEXED BY orchestration_v2_projection_subagents_thread_idx
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY started_at ASC, subagent_id ASC
          `,
          fields !== undefined && !fields.includes("providerSessions")
            ? Effect.succeed([])
            : sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
              ${
                window === undefined
                  ? sql``
                  : sql`AND (
                sessions.status IN ('starting','running','waiting')
                OR sessions.provider_session_id IN (
                  SELECT provider.provider_session_id FROM json_each(${cohortProviderThreadIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_provider_threads AS provider
                    INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_threads_1
                    ON provider.provider_thread_id = wanted.value
                )
              )`
              }
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
          (fields !== undefined && !fields.includes("providerThreads")) ||
          (window === undefined && filter?.providerThreadIds?.length === 0)
            ? Effect.succeed([])
            : window === undefined &&
                (filter?.providerThreadIds !== undefined ||
                  filter?.providerThreadRunIds !== undefined)
              ? sql<PayloadRow>`
            SELECT owned.payload_json
            FROM orchestration_v2_projection_provider_threads owned
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_threads_1
            WHERE owned.provider_thread_id IN (${
              filter.providerThreadIds !== undefined
                ? sql`SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)})`
                : sql`SELECT provider_thread_id FROM orchestration_v2_projection_runs
                    WHERE run_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadRunIds ?? [])}))`
            })
              AND ${ownsProviderThread(threadId, "owned")}
            ORDER BY COALESCE(owned.first_run_ordinal, 0), owned.provider_thread_id ASC
          `
              : window === undefined
                ? sql<PayloadRow>`
            SELECT owned.payload_json
            -- The OR of these owners can scan every provider thread. Seek each
            -- ownership index, deduplicate IDs, then fetch only matching payloads.
            FROM (
              SELECT provider_thread_id
              FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
              WHERE thread_id = ${threadId}
              UNION
              SELECT provider.provider_thread_id
              -- A long chat can have hundreds of thousands of nodes but few
              -- owned provider threads. Start with non-null owners in the
              -- existing index, then seek their nodes by primary key.
              FROM orchestration_v2_projection_provider_threads provider
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
              CROSS JOIN orchestration_v2_projection_nodes node
                INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
                ON node.node_id = provider.owner_node_id
              WHERE provider.owner_node_id IS NOT NULL AND node.thread_id = ${threadId}
              UNION
              SELECT provider_thread_id
              FROM orchestration_v2_projection_subagents
                INDEXED BY orchestration_v2_projection_subagents_thread_idx
              WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
            ) owners
            CROSS JOIN orchestration_v2_projection_provider_threads owned
              ON owned.provider_thread_id = owners.provider_thread_id
            ORDER BY COALESCE(owned.first_run_ordinal, 0), owned.provider_thread_id ASC
          `
                : sql<PayloadRow>`
            SELECT owned.payload_json
            FROM (
              SELECT provider_thread_id
              FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
              WHERE thread_id = ${threadId} AND status = 'active'
              UNION
              SELECT value FROM json_each(${cohortProviderThreadIds})
              UNION
              SELECT provider.provider_thread_id
              FROM json_each(${cohortNodeIds}) retained
              CROSS JOIN orchestration_v2_projection_provider_threads provider
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                ON provider.owner_node_id = retained.value
            ) owners
            CROSS JOIN orchestration_v2_projection_provider_threads owned
              ON owned.provider_thread_id = owners.provider_thread_id
            ORDER BY COALESCE(owned.first_run_ordinal, 0), owned.provider_thread_id ASC
          `,
          (fields !== undefined && !fields.includes("providerTurns")) ||
          (window === undefined && filter?.providerTurnAttemptIds?.length === 0)
            ? Effect.succeed([])
            : window === undefined
              ? readProviderTurnRows(
                  threadId,
                  sql`
                    ${filter?.providerTurnIds === undefined ? sql`` : sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnIds)}))`}
                    ${filter?.providerTurnAttemptIds === undefined ? sql`` : sql`AND (run_attempt_id IN (SELECT value FROM json_each(${encodeNullableIds(filter.providerTurnAttemptIds)})) ${filter.providerTurnAttemptIds.includes(null) ? sql`OR run_attempt_id IS NULL` : sql``})`}
                    ${filter?.providerTurnRunIds === undefined ? sql`` : sql`AND run_attempt_id IN (SELECT attempt_id FROM orchestration_v2_projection_run_attempts WHERE run_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnRunIds)})))`}
                    ${filter?.runningProviderTurnsOnly ? sql`AND status = 'running'` : sql``}
                    ${filter?.closing === "delete" ? sql`AND status IN ('pending','running')` : sql``}
                  `,
                  filter?.providerTurnIds !== undefined
                    ? sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_turns_1`
                    : filter?.providerTurnRunIds !== undefined ||
                        (filter?.providerTurnAttemptIds !== undefined &&
                          !filter.providerTurnAttemptIds.includes(null))
                      ? sql`INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx`
                      : undefined,
                )
              : readProviderTurnRows(
                  threadId,
                  sql`AND (status IN ('starting','running','waiting')
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))`,
                ),
          fields !== undefined && !fields.includes("runtimeRequests")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runtime_requests ${filter?.pendingRuntimeRequestsOnly ? sql`INDEXED BY orchestration_v2_projection_requests_recovery_idx` : sql``}
            WHERE thread_id = ${threadId}
              ${filter?.runtimeRequestId === undefined ? sql`` : sql`AND runtime_request_id = ${filter.runtimeRequestId}`}
              ${filter?.pendingRuntimeRequestsOnly ? sql`AND status = 'pending'` : sql``}
            ORDER BY created_at ASC, runtime_request_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
              INDEXED BY orchestration_v2_projection_runtime_requests_thread_status_idx
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
          (fields !== undefined && !fields.includes("messages")) ||
          (window === undefined &&
            (filter?.messageIds?.length === 0 ||
              filter?.messageRunIds?.length === 0 ||
              filter?.messageRoles?.length === 0))
            ? Effect.succeed([])
            : window === undefined && filter?.latestOwnMessageOnly === true
              ? sql<PayloadRow>`
                SELECT message.payload_json FROM orchestration_v2_projection_messages message
                  INDEXED BY orchestration_v2_projection_messages_latest_user_authored_idx
                WHERE message.thread_id = ${threadId} AND message.role = 'user'
                  AND ${sql.literal(userAuthoredMessageSql("message"))}
                  AND NOT ${sql.literal(repeatingScheduleMessageSql("message"))}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              `
              : window === undefined
                ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_messages ${filter?.messageIds !== undefined ? sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_messages_1` : filter?.messageRunIds !== undefined ? sql`INDEXED BY orchestration_v2_projection_messages_run_idx` : sql``}
                WHERE thread_id = ${threadId}
                  ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                  ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                  ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                ORDER BY created_at ASC, message_id ASC
              `
                : sql<PayloadRow>`
                SELECT message.payload_json
                FROM (
                  SELECT message.message_id
                  FROM json_each(${cohortMessageIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                  UNION
                  SELECT message.message_id
                  FROM orchestration_v2_projection_runs AS run
                    INDEXED BY orchestration_v2_projection_runs_recovery_idx
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.run_id = run.run_id
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND message.thread_id = ${threadId}
                  -- An automatic wake has no message row in the timeline. Without its message
                  -- nothing tells that the last run was a wake, and its empty reply would
                  -- stand in for the report written before it.
                  UNION
                  SELECT json_extract(latest.payload_json, '$.userMessageId')
                  FROM (
                    SELECT run.payload_json FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId}
                    ORDER BY run.ordinal DESC LIMIT 1
                  ) AS latest
                  UNION
                  SELECT json_extract(completed.payload_json, '$.userMessageId')
                  FROM (
                    SELECT run.payload_json FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId} AND run.status = 'completed'
                    ORDER BY run.ordinal DESC LIMIT 1
                  ) AS completed
                ) AS retained
                CROSS JOIN orchestration_v2_projection_messages AS message
                  ON message.message_id = retained.message_id
                ORDER BY message.created_at ASC, message.message_id ASC
              `,
          fields !== undefined && !fields.includes("plans")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} ORDER BY plan_id ASC
              `
              : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans AS plan
                WHERE plan.thread_id = ${threadId}
                  AND (
                    plan.status = 'active'
                    OR plan.plan_id IN (
                      SELECT value FROM json_each(${cohortPlanIds})
                    )
                  )
                ORDER BY plan_id ASC
              `,
          fields !== undefined && !fields.includes("checkpointScopes")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoint_scopes ${filter?.checkpointScopeIds === undefined ? sql`` : sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_checkpoint_scopes_1`}
            WHERE thread_id = ${threadId}
              ${filter?.checkpointScopeIds === undefined ? sql`` : sql`AND scope_id IN (SELECT value FROM json_each(${encodeIdList(filter.checkpointScopeIds)}))`}
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `,
          fields !== undefined && !fields.includes("checkpoints")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','capturing')
                OR checkpoint_id IN (SELECT value FROM json_each(${cohortCheckpointIds}))
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `,
          fields !== undefined && !fields.includes("contextHandoffs")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId}
                ${
                  filter?.mergedIntoRunIds === undefined
                    ? sql``
                    : sql`
                  AND strategy = 'fork_delta_summary' AND status = 'ready'
                  AND target_run_id IN (SELECT value FROM json_each(${encodeNullableIds(filter.mergedIntoRunIds)}))`
                }
                ORDER BY rowid ASC
              `
              : sql<PayloadRow>`
                -- Settled handoffs stay in status 'ready' permanently. Loading
                -- all ready handoffs for a long chat ships hundreds of KB of
                -- history on every bounded open; load only pending handoffs and
                -- those referenced by the window's items or active/window runs.
                SELECT handoff.payload_json
                FROM (
                  SELECT rowid AS handoff_rowid
                  FROM orchestration_v2_projection_context_handoffs
                  WHERE thread_id = ${threadId}
                    AND status = 'pending'
                  UNION
                  SELECT handoff.rowid AS handoff_rowid
                  FROM json_each(${cohortHandoffIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_context_handoffs AS handoff
                    ON handoff.context_handoff_id = wanted.value
                  WHERE handoff.thread_id = ${threadId}
                  UNION
                  SELECT handoff.rowid AS handoff_rowid
                  FROM json_each(${cohortRunIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_context_handoffs AS handoff
                    INDEXED BY orchestration_v2_projection_context_handoffs_target_run_idx
                    ON handoff.target_run_id = wanted.value
                  WHERE handoff.thread_id = ${threadId}
                  UNION
                  SELECT handoff.rowid AS handoff_rowid
                  FROM orchestration_v2_projection_runs AS run
                    INDEXED BY orchestration_v2_projection_runs_recovery_idx
                  CROSS JOIN orchestration_v2_projection_context_handoffs AS handoff
                    INDEXED BY orchestration_v2_projection_context_handoffs_target_run_idx
                    ON handoff.target_run_id = run.run_id
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND handoff.thread_id = ${threadId}
                ) AS retained
                CROSS JOIN orchestration_v2_projection_context_handoffs AS handoff
                  ON handoff.rowid = retained.handoff_rowid
                ORDER BY handoff.rowid ASC
              `,
          fields !== undefined && !fields.includes("contextTransfers")
            ? Effect.succeed([])
            : window === undefined && filter?.incomingContextTransferSourceThreadId !== undefined
              ? sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
              INDEXED BY orchestration_v2_projection_context_transfers_source_thread_idx
            WHERE source_thread_id = ${filter.incomingContextTransferSourceThreadId}
              AND target_thread_id = ${threadId}
              ${filter.pendingIncomingTransfersOnly ? sql`AND status = 'pending'` : sql``}
            ORDER BY rowid ASC
          `
              : window === undefined && filter?.pendingIncomingTransfersOnly
                ? sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
              INDEXED BY orchestration_v2_projection_context_transfers_target_thread_idx
            WHERE target_thread_id = ${threadId} AND status = 'pending'
            ORDER BY rowid ASC
          `
                : sql<PayloadRow>`
            -- The OR and rowid ordering let SQLite choose a table walk.
            -- Seek both directions and deduplicate self-transfers by rowid.
            WITH retained AS (
              SELECT rowid FROM orchestration_v2_projection_context_transfers
                INDEXED BY orchestration_v2_projection_context_transfers_source_thread_idx
              WHERE source_thread_id = ${threadId} ${transferIsWanted}
              UNION
              SELECT rowid FROM orchestration_v2_projection_context_transfers
                INDEXED BY orchestration_v2_projection_context_transfers_target_thread_idx
              WHERE target_thread_id = ${threadId} ${transferIsWanted}
            )
            SELECT transfer.payload_json
            FROM retained
            CROSS JOIN orchestration_v2_projection_context_transfers AS transfer ON transfer.rowid = retained.rowid
            ORDER BY transfer.rowid ASC
          `,
        ]);

        const [
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          plans,
          checkpointScopes,
          checkpoints,
          contextHandoffs,
          contextTransfers,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(runRows),
          decodeRows(decodeRunAttemptPayload, threadId)(chosenAttemptRows ?? windowAttemptRows),
          decodeRows(decodeNodePayload, threadId)(nodeRows),
          decodeRows(decodeSubagentPayload, threadId)(subagentRows),
          decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
          decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
          decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
          decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
          decodeRows(decodeMessagePayload, threadId)(messageRows),
          decodeRows(decodePlanPayload, threadId)(planRows),
          decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
          decodeRows(decodeCheckpointPayload, threadId)(checkpointRows),
          decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
          decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
        ]);
        // A metadata read must preserve message ordering without decoding tool output.
        const messageOrdinals = new Map<string, number>();
        if (
          !filter?.unorderedMessages &&
          fields !== undefined &&
          fields.includes("messages") &&
          messages.length > 1
        ) {
          // Every writer gives a message's turn items the message's run and its role's
          // item type, so a lookup may seek only those runs and that type.
          const allUserMessages = messages.every((message) => message.role === "user");
          const allAssistantMessages = messages.every((message) => message.role === "assistant");
          const neededTurnItemTypes: ReadonlyArray<"user_message" | "assistant_message"> =
            allUserMessages
              ? ["user_message"]
              : allAssistantMessages
                ? ["assistant_message"]
                : ["user_message", "assistant_message"];
          const loadedRunIds = messages.every((message) => message.runId !== null)
            ? [...new Set(messages.map((message) => message.runId!))]
            : undefined;
          const turnItemsCoverMessages =
            fields.includes("turnItems") &&
            window === undefined &&
            filter?.turnItemIds === undefined &&
            filter?.turnItemNodeIds === undefined &&
            filter?.turnItemStatuses === undefined &&
            filter?.turnItemMessageIds === undefined &&
            (filter?.turnItemTypes === undefined ||
              neededTurnItemTypes.every((type) => filter.turnItemTypes!.includes(type))) &&
            ((filter?.turnItemRunId === undefined && filter?.turnItemRunIds === undefined) ||
              (loadedRunIds !== undefined &&
                loadedRunIds.every(
                  (runId) =>
                    (filter?.turnItemRunId === undefined || filter.turnItemRunId === runId) &&
                    (filter?.turnItemRunIds === undefined || filter.turnItemRunIds.includes(runId)),
                )));
          if (!turnItemsCoverMessages) {
            // Broad role reads keep the original query to avoid per-ID lookup overhead.
            const loadedMessageIds =
              filter?.messageIds === undefined &&
              filter?.messageRunIds === undefined &&
              (filter?.messageRoles === undefined ||
                (filter.messageRoles.includes("user") && filter.messageRoles.includes("assistant")))
                ? undefined
                : messages.map((message) => message.id);
            const seekRunIds =
              (filter?.messageIds !== undefined || filter?.messageRunIds !== undefined) &&
              loadedRunIds !== undefined &&
              loadedRunIds.length > 0 &&
              (!allUserMessages || loadedRunIds.length <= 32)
                ? loadedRunIds
                : undefined;
            const typeCondition = allUserMessages
              ? sql`item.type = 'user_message'`
              : allAssistantMessages
                ? sql`item.type = 'assistant_message'`
                : sql`item.type IN ('user_message', 'assistant_message')`;
            const rows =
              seekRunIds !== undefined
                ? yield* sql<{ message_id: string; ordinal: number }>`
                    SELECT json_extract(item.payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
                    FROM (SELECT value AS wanted_run FROM json_each(${encodeIdList(seekRunIds)})) AS wanted
                    CROSS JOIN orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                    WHERE item.thread_id = ${threadId}
                      AND item.run_id = wanted.wanted_run
                      AND ${typeCondition}
                      ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(item.payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
                    GROUP BY json_extract(item.payload_json, '$.messageId')
                  `
                : yield* sql<{ message_id: string; ordinal: number }>`
                    SELECT json_extract(item.payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
                    FROM orchestration_v2_projection_turn_items AS item
                      ${allUserMessages ? sql`INDEXED BY orchestration_v2_projection_turn_items_user_message_idx` : sql``}
                    WHERE item.thread_id = ${threadId} AND ${typeCondition}
                      ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(item.payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
                    GROUP BY json_extract(item.payload_json, '$.messageId')
                  `;
            for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
          }
        }
        const orderedMessages = filter?.unorderedMessages
          ? messages
          : sortMessagesByTurnItemOrder(messages, turnItems, messageOrdinals);
        const projection = {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages: orderedMessages,
          plans,
          turnItems,
          checkpointScopes,
          checkpoints,
          contextHandoffs,
          contextTransfers,
          visibleTurnItems: [],
          updatedAt: thread.updatedAt,
        } satisfies OrchestrationV2ThreadProjection;
        return projection;
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({
                threadId,
                cause,
              }),
        ),
      );

    const forkItemCeiling = (threadId: ThreadId, runId: RunId) => sql`
      WITH fork_run AS (
        SELECT ordinal
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
          AND run_id = ${runId}
        LIMIT 1
      ), boundaries AS (
        -- Run order does not imply item order. Probe the last key
        -- of each run without walking later runs or reading bodies.
        SELECT MAX((
          SELECT item.ordinal
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.run_id = run.run_id
          ORDER BY item.ordinal DESC
          LIMIT 1
        )) AS ordinal
        FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = ${threadId}
          AND run.ordinal <= (SELECT ordinal FROM fork_run)
        UNION ALL
        SELECT MAX(ordinal)
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
        WHERE thread_id = ${threadId} AND run_id IS NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
              AND json_extract(payload_json, '$.historyOrigin') = 'v1_import'
          )
      )
      -- At the newest run the last item key already bounds every run.
      SELECT CASE WHEN (SELECT ordinal FROM fork_run) = (
        SELECT MAX(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
      ) THEN (
        SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}
      ) ELSE (SELECT MAX(ordinal) FROM boundaries) END
    `;

    const readProjection = (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: {
        readonly rowLimit: number;
        readonly userTurnLimit?: number | undefined;
        readonly anchorItemId?: TurnItemId | undefined;
        readonly requiredRunId?: RunId | undefined;
        readonly suppressLocal?: boolean | undefined;
        readonly forWire?: boolean | undefined;
        readonly historyAnchor?:
          | { readonly threadId: ThreadId; readonly itemId: TurnItemId }
          | undefined;
      },
      view?: "transcript",
    ): Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> =>
      Effect.gen(function* () {
        const localWindow =
          window?.suppressLocal === true ||
          (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
            ? { ...window, rowLimit: 0, anchorItemId: undefined }
            : window;
        // Transcripts and windowed ancestors need runs and attempts for fork
        // boundaries and visibility, but no duplicate messages or provider state.
        const projection = yield* readCanonicalProjection(
          threadId,
          localWindow,
          view === "transcript" || (window !== undefined && seenThreadIds.size > 0)
            ? ["runs", "attempts", "turnItems"]
            : undefined,
        );
        const forkedFrom = projection.thread.forkedFrom;
        if (
          forkedFrom?.type !== "run" ||
          forkedFrom.threadId === threadId ||
          seenThreadIds.has(forkedFrom.threadId)
        ) {
          return withLocalVisibleTurnItems(projection);
        }

        let sourceRowLimit = window?.rowLimit ?? 0;
        if (
          window?.userTurnLimit !== undefined &&
          localWindow !== undefined &&
          localWindow.rowLimit > 0
        ) {
          // The latest local item is also read for its ordinal, even if undone.
          // Counting a hidden prompt here would let an inherited prompt widen
          // the page past rows we never read. Ancestors use the fork's visibility.
          const segment =
            localWindow.requiredRunId === undefined
              ? visibleLocalItems(projection)
              : projection.turnItems;
          // A page with a user turn holds more rows. The source must fill it, or the chat
          // would look complete where the source was cut.
          if (segment.some(isThreadHistoryUserTurn))
            sourceRowLimit = Math.max(sourceRowLimit, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
          // A row-limited segment without turn anchors must finish paging locally
          // before inherited user turns can influence the page boundary.
          else if (segment.length >= localWindow.rowLimit)
            return withLocalVisibleTurnItems(projection);
        }

        const sourceWindow =
          window === undefined
            ? undefined
            : yield* Effect.gen(function* () {
                const historyAnchor = window.historyAnchor;
                const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
                const rows = yield* sql<{ readonly turn_item_id: string }>`
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${forkedFrom.threadId}
                    AND ordinal <= (${forkItemCeiling(forkedFrom.threadId, forkedFrom.runId)})
                    AND ordinal <= COALESCE(
                      (SELECT ordinal FROM orchestration_v2_projection_turn_items
                       WHERE thread_id = ${forkedFrom.threadId}
                         AND turn_item_id = ${anchorBelongsToSource ? historyAnchor.itemId : null}),
                      9223372036854775807
                    )
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT 1
                `;
                const anchor = rows[0]?.turn_item_id;
                const anchorIsInDescendant =
                  historyAnchor !== undefined &&
                  historyAnchor.threadId !== threadId &&
                  historyAnchor.threadId !== forkedFrom.threadId;
                return {
                  rowLimit: sourceRowLimit,
                  userTurnLimit: window.userTurnLimit,
                  forWire: window.forWire,
                  requiredRunId: forkedFrom.runId,
                  suppressLocal: anchor === undefined || anchorIsInDescendant,
                  ...(anchor === undefined || anchorIsInDescendant
                    ? {}
                    : { anchorItemId: TurnItemId.make(anchor) }),
                  ...(historyAnchor === undefined || historyAnchor.threadId === threadId
                    ? {}
                    : { historyAnchor }),
                };
              });

        const sourceProjection = yield* readProjection(
          forkedFrom.threadId,
          new Set([...seenThreadIds, threadId]),
          sourceWindow,
          view,
        );
        return {
          ...projection,
          visibleTurnItems: buildVisibleTurnItems({
            projection,
            sourceProjection,
          }),
        };
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getProviderRetryCandidates: ProjectionStoreV2Shape["getProviderRetryCandidates"] = (
      now,
    ) =>
      Effect.gen(function* () {
        // CASE keeps SQLite from parsing every chat's metadata on each five-second
        // sweep. Check settlement only for a due retry. The dispatch lock rechecks
        // source ownership, model selection, requests, and Stop before continuing.
        // A live request blocks dispatch. Leave the retry scheduled until its
        // answer arrives, or dispatch would cancel it as a stale continuation.
        const rows = yield* sql<{ readonly payload_json: string }>`
          SELECT r.payload_json
          FROM orchestration_v2_projection_threads t
          CROSS JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx
            ON r.thread_id = t.thread_id
          WHERE r.status IN ('failed', 'cancelled')
            AND t.deleted_at IS NULL
            AND t.archived_at IS NULL
            AND CASE
              WHEN NOT json_valid(r.payload_json) THEN 0
              WHEN json_extract(r.payload_json, '$.automaticProviderRetry.status') = 'scheduled'
                AND (json_extract(r.payload_json, '$.automaticProviderRetry.scheduledAt') <= ${DateTime.formatIso(now)}
                  OR json_extract(r.payload_json, '$.automaticProviderRetry.scheduledAt') > ${DateTime.formatIso(latestProviderRetryAt(now))})
              THEN json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                    INDEXED BY orchestration_v2_projection_requests_recovery_idx
                  WHERE request.thread_id = t.thread_id AND request.status = 'pending'
                    AND CASE WHEN json_valid(request.payload_json)
                      THEN json_extract(request.payload_json, '$.responseCapability.type') = 'live'
                      ELSE 0 END
                )
              ELSE 0 END
          ORDER BY r.thread_id, r.ordinal
        `;
        return yield* Effect.forEach(rows, (row) => decodeRunPayload(row.payload_json));
      }).pipe(
        NodeSqliteClient.backgroundRead,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getIdleDelegatedTaskThreadIds: ProjectionStoreV2Shape["getIdleDelegatedTaskThreadIds"] = (
      idleSince,
    ) =>
      Effect.gen(function* () {
        const cutoff = DateTime.formatIso(idleSince);
        // The thread index holds status. Walking the child index for DISTINCT instead
        // opens every finished task's row, often on a separate page with its report.
        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT DISTINCT task.child_thread_id AS thread_id
          FROM orchestration_v2_projection_subagents AS task
            INDEXED BY orchestration_v2_projection_subagents_thread_idx
          CROSS JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = task.child_thread_id
          WHERE task.status IN ('pending', 'running', 'waiting')
            AND task.origin = 'app_owned'
            AND task.updated_at <= ${cutoff}
            AND json_extract(task.payload_json, '$.remote') IS NULL
            AND child.deleted_at IS NULL
            AND NOT (
              json_extract(child.payload_json, '$.limitRecovery.autoResume') IS 1
              AND json_extract(child.payload_json, '$.limitRecovery.delegated.resetAt') IS NOT NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = task.child_thread_id
                AND (
                  run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  OR run.completed_at > ${cutoff}
                )
            )
          ORDER BY task.child_thread_id
        `;
        return rows.map((row) => ThreadId.make(row.thread_id));
      }).pipe(
        NodeSqliteClient.backgroundRead,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getSubagentTakeoverSources: ProjectionStoreV2Shape["getSubagentTakeoverSources"] = (
      options,
    ) =>
      sql<{ readonly thread_id: string; readonly count: number }>`
        SELECT task.thread_id AS thread_id, COUNT(DISTINCT task.child_thread_id) AS count
        FROM orchestration_v2_projection_subagents AS task
        JOIN orchestration_v2_projection_threads AS lead ON lead.thread_id = task.thread_id
        LEFT JOIN orchestration_v2_projection_threads AS child
          ON child.thread_id = task.child_thread_id
        WHERE task.origin = 'app_owned'
          AND task.child_thread_id IS NOT NULL
          AND task.child_thread_id NOT IN (
            SELECT value FROM json_each(${encodeIdList(options?.excludeChildThreadIds ?? [])})
          )
          AND (
            task.status IN ('pending', 'running', 'waiting')
            OR COALESCE(json_extract(task.payload_json, '$.completionDelivery.state'), 'pending')
              IN ('pending', 'claimed')
          )
          AND (
            ${options?.includeRemote === true ? 1 : 0} = 1
            OR json_extract(task.payload_json, '$.remote') IS NULL
          )
          AND json_extract(task.payload_json, '$.workflow') IS NULL
          AND lead.deleted_at IS NULL
          AND (
            json_extract(task.payload_json, '$.remote') IS NOT NULL
            OR (child.thread_id IS NOT NULL AND child.deleted_at IS NULL)
          )
        GROUP BY task.thread_id
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ threadId: ThreadId.make(row.thread_id), count: Number(row.count) })),
        ),
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getSubagentOwnerThreadId: ProjectionStoreV2Shape["getSubagentOwnerThreadId"] = (taskId) =>
      sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_subagents
        WHERE subagent_id = ${taskId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => (rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id))),
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getOwnSubagentIds: ProjectionStoreV2Shape["getOwnSubagentIds"] = (threadId) =>
      sql<{
        readonly subagent_id: string;
        readonly child_thread_id: string | null;
        readonly run_id: string | null;
      }>`
        SELECT subagent_id, child_thread_id, run_id
        FROM orchestration_v2_projection_subagents
          INDEXED BY orchestration_v2_projection_subagents_thread_idx
        WHERE thread_id = ${threadId} AND origin = 'app_owned'
        ORDER BY started_at, subagent_id
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            id: NodeId.make(row.subagent_id),
            childThreadId: row.child_thread_id === null ? null : ThreadId.make(row.child_thread_id),
            runId: row.run_id === null ? null : RunId.make(row.run_id),
          })),
        ),
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    // Both recovery sweeps can start with the sparse error index. A run may
    // have several failures, but must be considered only once. Keep it ahead
    // of thread payloads and history checks so unrelated chats cost no reads.
    const failedRunsWithErrors = sql`(
      SELECT DISTINCT thread_id, run_id FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
      WHERE type = 'error' AND status = 'failed'
    ) AS candidates
    CROSS JOIN orchestration_v2_projection_runs r
      ON r.run_id = candidates.run_id AND r.thread_id = candidates.thread_id
        AND r.status = 'failed'`;

    // `armedBySetting` of limitWait.ts, for a wait its lead does not manage.
    const limitArmedBySetting = sql`(
      json_extract(t.payload_json, '$.limitRecovery.delegated') IS NULL
      AND (json_extract(t.payload_json, '$.limitRecovery.requestId') GLOB 'limit-arm:*'
        OR json_extract(t.payload_json, '$.limitRecovery.requestId') GLOB 'delegated-reset:*')
    )`;
    const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
      function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
        // Indexed latest-run and root-error lookups avoid reading run histories,
        // counting transcript items, or walking fork ancestors on scheduler ticks.
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly payload_json: string;
          readonly run_id: string;
          readonly completed_at: string | null;
          readonly failure_payload_json: string;
          readonly last_error: string | null;
          readonly auto_resume_at_limit: number | null;
        }>`
          SELECT t.thread_id, t.payload_json, r.run_id, r.completed_at,
            json_extract(r.payload_json, '$.autoResumeAtLimit') AS auto_resume_at_limit,
            item.payload_json AS failure_payload_json,
            (
              SELECT CASE WHEN json_valid(session.payload_json)
                THEN json_extract(session.payload_json, '$.lastError') END
              -- Keep bindings outermost: one provider instance can hold every session.
              FROM orchestration_v2_projection_provider_session_bindings binding
              CROSS JOIN orchestration_v2_projection_provider_sessions session
                ON session.provider_session_id = binding.provider_session_id
              WHERE binding.thread_id = t.thread_id
                AND session.provider_instance_id = t.provider_instance_id
              ORDER BY session.updated_at DESC, session.provider_session_id DESC
              LIMIT 1
            ) AS last_error
          FROM ${failedRunsWithErrors}
          CROSS JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = r.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
            AND r.provider_instance_id = t.provider_instance_id
          -- JOIN conditions may run after WHERE expressions that read these fields.
          WHERE json_valid(r.payload_json)
            AND json_valid(item.payload_json)
            AND json_valid(t.payload_json)
            AND t.deleted_at IS NULL
            AND t.archived_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            AND json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
            AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(COALESCE(r.completed_at, json_extract(t.payload_json, '$.updatedAt')))
            AND (
              (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
                AND json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
                AND CASE WHEN json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
                  THEN julianday(json_extract(item.payload_json, '$.failure.resetAt')) <= julianday(${DateTime.formatIso(options.now)})
                    OR (NOT ${booleanInt(options.autoResume)} AND ${limitArmedBySetting})
                  -- The setting was turned on while the chat waits for its reset.
                  ELSE ${booleanInt(options.autoResume)} AND ${limitArmedBySetting}
                    AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
                  END
              )
              OR (
                (
                  json_extract(t.payload_json, '$.limitRecovery.runId') IS NOT r.run_id
                  OR json_extract(t.payload_json, '$.limitRecovery.resetAt') IS NOT json_extract(item.payload_json, '$.failure.resetAt')
                )
                AND (
                  -- The worker also needs this run if the setting was turned off since it stopped.
                  json_extract(r.payload_json, '$.autoResumeAtLimit') IS 1
                  OR (
                    julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
                    AND (${booleanInt(options.autoResume)} OR ${booleanInt(options.snooze)})
                  )
                  OR (
                    ${booleanInt(options.autoResume && options.missedSince !== undefined)}
                    AND julianday(r.completed_at) >= julianday(${DateTime.formatIso(options.missedSince ?? options.now)})
                  )
                )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                INDEXED BY orchestration_v2_projection_requests_recovery_idx
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
                AND (json_extract(t.payload_json, '$.limitRecovery.delegated') IS NULL
                  OR request.kind <> 'user_input'
                  OR CASE WHEN json_valid(request.payload_json)
                    THEN json_extract(request.payload_json, '$.responseCapability.type') IS NOT 'message'
                    ELSE 1 END)
            )
            AND r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
                AND latest.status <> 'queued'
                AND NOT (
                  latest.status = 'cancelled'
                  AND CASE WHEN json_valid(latest.payload_json)
                    THEN json_extract(latest.payload_json, '$.startedAt') IS NULL
                    ELSE 0 END
                )
              -- latestExecutedRun: the run that ended last (runRanAfter).
              ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
                latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
          ORDER BY t.thread_id
        `;
        const candidates: Array<ProjectionLimitRecoveryCandidate> = [];
        for (const row of rows) {
          // One undecodable thread must not hide the others' limits.
          const decoded = yield* Effect.all([
            decodeThreadPayload(row.payload_json),
            decodeTurnItemPayload(row.failure_payload_json),
          ]).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Skipped an unreadable thread during usage-limit recovery", {
                threadId: row.thread_id,
                cause,
              }),
            ),
            Effect.option,
          );
          if (Option.isNone(decoded)) continue;
          const [thread, item] = decoded.value;
          const summary = threadErrorSummary(
            item.type === "error" ? item.failure : null,
            row.last_error,
          );
          if (summary.lastErrorClass !== "usage_limit") continue;
          candidates.push({
            id: thread.id,
            lineage: thread.lineage,
            creationSource: thread.creationSource,
            status: "failed",
            lastErrorClass: summary.lastErrorClass,
            usageLimitResetAt: summary.usageLimitResetAt,
            latestRunId: RunId.make(row.run_id),
            latestRunCompletedAt:
              row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
            updatedAt: thread.updatedAt,
            archivedAt: thread.archivedAt,
            settledOverride: thread.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: thread.limitRecovery ?? null,
            snoozedUntil: thread.snoozedUntil ?? null,
            ...(row.auto_resume_at_limit === 1 ? { autoResumeAtLimit: true as const } : {}),
          });
        }
        return candidates;
      },
      NodeSqliteClient.backgroundRead,
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getSignedOutStops = Effect.fn("ProjectionStore.getSignedOutStops")(
      function* (options: Parameters<ProjectionStoreV2Shape["getSignedOutStops"]>[0]) {
        // LIKE treats % and _ as wildcards; literal text escapes them.
        const escape = (text: string) => text.replace(/[!%_]/g, "!$&");
        const matches =
          "failureClass" in options
            ? sql`json_extract(error.payload_json, '$.failure.class') = ${options.failureClass}`
            : sql`json_extract(error.payload_json, '$.failure.message') LIKE ${
                "messagePrefix" in options
                  ? `${escape(options.messagePrefix)}%`
                  : `%${escape(options.messageContains)}%`
              } ESCAPE '!'`;
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly provider_instance_id: string;
          readonly run_id: string;
          readonly completed_at: string;
          readonly run_payload_json: string;
        }>`
          SELECT t.thread_id, r.provider_instance_id, r.run_id, r.completed_at,
            r.payload_json AS run_payload_json
          FROM ${failedRunsWithErrors}
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
          WHERE r.completed_at IS NOT NULL
            AND julianday(r.completed_at) >= julianday(${DateTime.formatIso(options.since)})
            -- Check the failure text before ordering this thread's run history.
            AND r.run_id = CASE WHEN EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items error
              WHERE error.thread_id = r.thread_id AND error.run_id = r.run_id
                AND error.type = 'error' AND error.status = 'failed'
                AND ${matches}
            ) THEN (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = r.thread_id
                AND latest.status <> 'queued'
                AND NOT (
                  latest.status = 'cancelled'
                  AND json_extract(latest.payload_json, '$.startedAt') IS NULL
                )
              ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
                latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            ) END
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs pending
              WHERE pending.thread_id = r.thread_id
                AND pending.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            -- Stopped since: the user or an agent wants it to stay so.
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items stop
              WHERE stop.thread_id = r.thread_id AND stop.run_id = r.run_id
                AND stop.type = 'run_interrupt_request'
                AND json_extract(stop.payload_json, '$.forAccountMove') IS NOT 1
            )
            AND t.deleted_at IS NULL
            AND t.archived_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND NOT (
              json_extract(t.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
              AND json_extract(t.payload_json, '$.creationSource') IS 'provider'
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY r.completed_at, t.thread_id
        `;
        return yield* Effect.forEach(rows, (row) =>
          Effect.gen(function* () {
            const run = yield* decodeRunPayload(row.run_payload_json);
            return {
              threadId: ThreadId.make(row.thread_id),
              runId: RunId.make(row.run_id),
              providerInstanceId: ProviderInstanceId.make(row.provider_instance_id),
              modelSelection: run.modelSelection,
              completedAt: DateTime.makeUnsafe(row.completed_at),
            } satisfies ProjectionSignedOutStop;
          }),
        );
      },
      NodeSqliteClient.backgroundRead,
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getRunFinalReply: ProjectionStoreV2Shape["getRunFinalReply"] = (threadId, runId) =>
      sql<{ readonly text: string | null }>`
        SELECT json_extract(payload_json, '$.text') AS text
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
        WHERE run_id = ${runId} AND thread_id = ${threadId} AND type = 'assistant_message'
          AND (status <> 'cancelled' OR json_extract(payload_json, '$.text') <> ''
            OR COALESCE(json_array_length(payload_json, '$.attachments'), 0) > 0)
        ORDER BY ordinal DESC
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows[0]?.text ?? null),
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
      function* (kind: ProjectionRecoveryKind) {
        yield* Effect.annotateCurrentSpan("recovery.kind", kind);
        const candidates = (() => {
          switch (kind) {
            case "subagent-activity":
              return sql`
                -- Only a subagent's chat has a card in another chat to bring up to date. A held
                -- message is no activity: with nothing else left, the card matters only when it
                -- still says running.
                SELECT child.thread_id
                FROM (
                  SELECT thread_id, MIN(CASE WHEN status = 'queued' AND json_valid(payload_json)
                    THEN json_extract(payload_json, '$.queueHeld') IS 1 ELSE 0 END) AS held
                  FROM orchestration_v2_projection_runs
                    INDEXED BY orchestration_v2_projection_runs_recovery_idx
                  WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  GROUP BY thread_id
                ) AS run
                CROSS JOIN orchestration_v2_projection_threads AS child
                  ON child.thread_id = run.thread_id
                WHERE CASE WHEN json_valid(child.payload_json)
                  THEN json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  ELSE 0 END
                  AND (run.held = 0 OR EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents AS task
                      INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
                    WHERE task.child_thread_id = child.thread_id
                      AND CASE WHEN json_valid(task.payload_json)
                        THEN json_extract(task.payload_json, '$.childActivity.status') = 'running'
                        ELSE 0 END
                  ))
                UNION
                SELECT json_extract(payload_json, '$.childThreadId') AS thread_id
                FROM orchestration_v2_projection_turn_items
                WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                  AND type = 'subagent'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_type(payload_json, '$.childActivity') = 'object'
                    ELSE 0 END
              `;
            case "queued-runs":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND status = 'queued'
                  -- startCanReleaseRun. A hold for background work is stored as a manual one
                  -- that names its session.
                  AND CASE WHEN json_valid(payload_json) THEN
                    json_extract(payload_json, '$.queueHeld') IS NOT 1
                    OR json_extract(payload_json, '$.queueHoldReason.kind') IN ('restart', 'background_work')
                    OR json_extract(payload_json, '$.queueHoldReason.providerSessionId') IS NOT NULL
                    OR thread_id GLOB ${`${OVERVIEW_THREAD_ID_PREFIX}*`}
                  ELSE 1 END
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = orchestration_v2_projection_runs.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
            case "steer-when-live":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND status = 'queued'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.steerWhenLiveRunId') IS NOT NULL
                    ELSE 0 END
              `;
            case "question-notices":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND status = 'queued'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.userMessageId')
                      GLOB ${`${DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX}*`}
                    ELSE 0 END
              `;
            case "unread-steers":
              return sql`
                SELECT pending.thread_id
                FROM orchestration_v2_pending_user_messages AS pending
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.turn_item_id = pending.turn_item_id
                CROSS JOIN orchestration_v2_projection_runs AS run
                  ON run.run_id = pending.run_id
                WHERE item.type = 'user_message' AND item.status = 'pending'
                  AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                  AND CASE WHEN json_valid(item.payload_json)
                    THEN json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
                    ELSE 0 END
              `;
            case "unread-wakes":
              // Power can fail after a turn commits its end and before its unread
              // news returns to the queue. Also check cancelled turns, including
              // older servers' rows with no pending lookup. Start from these threads,
              // not the week's worth of steers, and look only at the run each ended with.
              return sql`
                SELECT run.thread_id
                FROM (
                  SELECT thread_id FROM orchestration_v2_projection_runs
                    INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                  WHERE status = 'cancelled'
                  UNION
                  SELECT pending.thread_id
                  FROM orchestration_v2_pending_user_messages AS pending
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.turn_item_id = pending.turn_item_id
                  WHERE item.type = 'notification' AND item.status = 'pending'
                ) AS cut
                CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = (
                  -- Compare end times in the index. Only cancelled runs need the payload check.
                  SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
                    INDEXED BY orchestration_v2_projection_runs_dispatch_idx
                  WHERE latest.thread_id = cut.thread_id AND latest.status <> 'queued'
                    AND NOT (
                      latest.status = 'cancelled'
                      AND CASE WHEN json_valid(latest.payload_json)
                        THEN json_extract(latest.payload_json, '$.startedAt') IS NULL
                        ELSE 0 END
                    )
                  -- latestExecutedRun: the run that ended last (runRanAfter).
                  ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
                    latest.ordinal DESC, latest.run_id DESC
                  LIMIT 1
                )
                WHERE (run.status IN ('completed', 'interrupted')
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_pending_user_messages AS pending
                    CROSS JOIN orchestration_v2_projection_turn_items AS item
                      ON item.turn_item_id = pending.turn_item_id
                    WHERE pending.thread_id = run.thread_id AND pending.run_id = run.run_id
                      AND item.type = 'notification' AND item.status = 'pending'
                  )) OR (run.status = 'cancelled'
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_effect_outbox AS steer
                      INDEXED BY orchestration_v2_effect_outbox_thread_status_idx
                    CROSS JOIN orchestration_v2_projection_provider_turns AS turn
                      ON turn.provider_turn_id = CASE WHEN json_valid(steer.payload_json)
                        THEN json_extract(steer.payload_json, '$.providerTurnId') END
                    CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
                      ON attempt.attempt_id = turn.run_attempt_id
                    WHERE steer.thread_id = run.thread_id
                      AND steer.effect_type = 'provider-turn.steer'
                      AND attempt.run_id = run.run_id
                  ))
              `;
            case "delegated-completions":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                  ELSE 0 END
                UNION
                SELECT thread_id FROM orchestration_v2_projection_subagents
                WHERE status IN ('completed', 'failed', 'cancelled', 'interrupted')
                  AND CASE WHEN json_valid(payload_json) THEN
                    json_extract(payload_json, '$.origin') = 'app_owned'
                    AND (COALESCE(json_extract(payload_json, '$.completionWake'), 'settled_only') = 'settled_only'
                      OR json_extract(payload_json, '$.completionDelivery.withNextTurn') = 1)
                    AND COALESCE(json_extract(payload_json, '$.completionDelivery.state'), 'pending') NOT IN ('acknowledged', 'delivered', 'disposed')
                  ELSE 0 END
              `;
            case "subagent-results":
              return sql`
                SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
                  INDEXED BY orchestration_v2_projection_threads_local_child_idx
                WHERE child.deleted_at IS NULL
                  AND CASE WHEN json_valid(child.payload_json) THEN
                  json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.lineage.parentEnvironmentId') IS NULL
                  AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                  AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                ELSE 0 END
                AND (EXISTS (
                    -- A settled assignment needs no run or transcript lookup. A
                    -- new follow-up can still need a result after an earlier delivery.
                    SELECT 1 FROM orchestration_v2_projection_subagents AS task
                      INDEXED BY orchestration_v2_projection_subagents_open_result_idx
                    WHERE task.child_thread_id = child.thread_id
                      AND CASE WHEN json_valid(task.payload_json) THEN
                        json_extract(task.payload_json, '$.origin') = 'app_owned'
                        AND json_extract(task.payload_json, '$.result') IS NULL
                      ELSE 0 END
                      AND (EXISTS (
                        -- On a freshly migrated database the Mac's planner
                        -- otherwise scans every run for each unresolved task.
                        SELECT 1 FROM orchestration_v2_projection_runs AS requested
                          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                        WHERE requested.thread_id = child.thread_id
                          AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                          AND CASE WHEN json_valid(requested.payload_json)
                            THEN json_extract(requested.payload_json, '$.delegatedTaskId') = task.subagent_id
                            ELSE 0 END
                      ) OR (
                        task.subagent_id IS NOT json_extract(child.payload_json, '$.forkedFrom.nodeId')
                        AND EXISTS (
                          -- Older follow-ups can lose the task binding but keep their own message.
                          SELECT 1 FROM orchestration_v2_projection_messages AS message
                            INDEXED BY orchestration_v2_projection_messages_thread_created_idx
                          JOIN orchestration_v2_projection_runs AS sent ON sent.run_id = message.run_id
                          WHERE message.thread_id = child.thread_id AND message.role = 'user'
                            AND message.created_at = task.started_at
                            AND CASE WHEN json_valid(message.payload_json) AND json_valid(sent.payload_json)
                              THEN json_extract(message.payload_json, '$.text') = json_extract(task.payload_json, '$.prompt')
                                AND json_extract(sent.payload_json, '$.delegatedTaskId') IS NULL
                              ELSE 0 END
                            AND sent.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                        )
                      ))
                  ) OR (
                    -- A parent can have hundreds of results. Look up the child's
                    -- own transfers before fetching the latest unheld run.
                    NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_context_transfers
                        INDEXED BY orchestration_v2_projection_context_transfers_source_thread_idx
                      WHERE source_thread_id = child.thread_id
                        AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                        AND type = 'subagent_result'
                    )
                    AND (SELECT status FROM orchestration_v2_projection_runs
                         WHERE thread_id = child.thread_id
                           AND NOT (status = 'queued' AND CASE WHEN json_valid(payload_json)
                             THEN json_extract(payload_json, '$.queueHeld') IS 1 ELSE 0 END)
                         ORDER BY ordinal DESC LIMIT 1
                        ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                ))
              `;
            case "runtime":
              return sql`
                WITH pending_provider_threads AS MATERIALIZED (
                  SELECT provider_thread_id, thread_id, owner_node_id
                  FROM orchestration_v2_projection_provider_threads
                    INDEXED BY orchestration_v2_projection_provider_threads_recovery_idx
                  WHERE ${sql.literal(pendingProviderThreadSql())}
                ),
                live_sessions AS MATERIALIZED (
                  SELECT provider_session_id, thread_id
                  FROM orchestration_v2_projection_provider_sessions
                    INDEXED BY orchestration_v2_projection_provider_sessions_live_idx
                  WHERE status NOT IN ('stopped', 'error')
                )
                SELECT thread_id FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND status <> 'queued'
                UNION
                -- A held queue already went through recovery; rereading it on
                -- every boot costs a projection read per held thread.
                SELECT thread_id FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND status = 'queued'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                    ELSE 1 END
                UNION
                -- A card the user answers with a message outlives every process, some for
                -- months: a restart changes nothing about it.
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                  INDEXED BY orchestration_v2_projection_requests_recovery_idx
                WHERE status = 'pending'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.responseCapability.type') IS NOT 'message'
                    ELSE 1 END
                UNION
                -- One binding is enough to stop a session. Chats with unfinished
                -- work are selected separately, even if they share this session.
                SELECT thread_id FROM (
                  SELECT bindings.thread_id, ROW_NUMBER() OVER (
                    PARTITION BY sessions.provider_session_id
                    ORDER BY bound.updated_at ASC, bound.thread_id ASC
                  ) AS visit_order
                  FROM live_sessions AS sessions
                  CROSS JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  CROSS JOIN orchestration_v2_projection_threads AS bound
                    ON bound.thread_id = bindings.thread_id AND bound.deleted_at IS NULL
                )
                WHERE visit_order = 1
                UNION
                -- A detach drops the binding but keeps the session's status.
                SELECT sessions.thread_id
                FROM live_sessions AS sessions
                WHERE sessions.thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
                UNION
                SELECT thread_id FROM pending_provider_threads
                UNION
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                -- A delegated task's provider thread belongs to its child thread.
                WHERE subagents.origin = 'provider_native'
                UNION
                -- Drive from live root nodes instead of scanning every historical subagent.
                SELECT node.thread_id
                FROM orchestration_v2_projection_nodes AS node
                  INDEXED BY orchestration_v2_projection_nodes_live_idx
                WHERE node.status IN ('pending', 'starting', 'running', 'waiting')
                  AND +node.run_id IS NULL
                  AND node.kind = 'root_turn'
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents AS subagents
                      INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
                    WHERE subagents.child_thread_id = node.thread_id
                  )
                UNION
                -- No native subagent outlives the provider process that ran it.
                SELECT thread_id FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_native_live_idx
                WHERE origin = 'provider_native'
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT thread_id FROM orchestration_v2_projection_threads
                  INDEXED BY orchestration_v2_projection_threads_pending_account_move_idx
                WHERE ${sql.literal(pendingAccountMoveThreadSql())}
                UNION
                SELECT thread_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              `;
          }
        })();
        // With years of chats these take seconds when the computer has just started, so they leave
        // the event loop free. A server that stops waits for "runtime": never behind long reads.
        const search = sql<{ readonly thread_id: string }>`
          WITH candidates AS MATERIALIZED (${candidates})
          SELECT t.thread_id
          FROM (SELECT DISTINCT thread_id FROM candidates) AS wanted
          CROSS JOIN orchestration_v2_projection_threads AS t ON t.thread_id = wanted.thread_id
          WHERE t.deleted_at IS NULL
            ${kind === "queued-runs" ? sql`AND t.archived_at IS NULL` : sql``}
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const rows = yield* kind === "runtime" ? search : NodeSqliteClient.readOnly(search);
        return rows.map((row) => ThreadId.make(row.thread_id));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getOpenQuestionThreadIds: ProjectionStoreV2Shape["getOpenQuestionThreadIds"] = (since) =>
      sql<{ readonly thread_id: string }>`
        SELECT DISTINCT request.thread_id
        FROM orchestration_v2_projection_runtime_requests AS request
          INDEXED BY orchestration_v2_projection_requests_recovery_idx
        CROSS JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = request.thread_id AND thread.deleted_at IS NULL
        WHERE request.status = 'pending' AND request.kind = 'user_input'
          AND (request.created_at >= ${DateTime.formatIso(since)} OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
            WHERE item.node_id = request.node_id AND item.thread_id = request.thread_id
              AND item.type = 'user_input_request' AND item.updated_at >= ${DateTime.formatIso(since)}
              AND CASE WHEN json_valid(item.payload_json) THEN json_extract(item.payload_json, '$.requestId') END = request.runtime_request_id
          ))
        ORDER BY request.thread_id
      `.pipe(
        Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    // Decode every canonical row once. Full thread reads repeat shared sessions,
    // provider threads, transfers, and inherited fork histories for each owner.
    const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
      function* () {
        const actualThreadIds = new Set<ThreadId>();
        const unreadable = new Set<ThreadId>();
        const forkChildren = new Map<ThreadId, Array<ThreadId>>();
        const tables: ReadonlyArray<{
          readonly name: string;
          readonly id: string;
          readonly decode: (payload: string, entityId: string) => Effect.Effect<unknown, unknown>;
        }> = [
          {
            name: "threads",
            id: "thread_id",
            decode: (payload: string, entityId: string) =>
              decodeThreadPayload(payload).pipe(
                Effect.tap((thread) =>
                  Effect.sync(() => {
                    if (thread.forkedFrom?.type !== "run") return;
                    const sourceId = thread.forkedFrom.threadId;
                    const children = forkChildren.get(sourceId) ?? [];
                    children.push(ThreadId.make(entityId));
                    forkChildren.set(sourceId, children);
                  }),
                ),
              ),
          },
          { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
          {
            name: "run_attempts",
            id: "attempt_id",
            decode: (payload) => decodeRunAttemptPayload(payload),
          },
          { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
          {
            name: "subagents",
            id: "subagent_id",
            decode: (payload) => decodeSubagentPayload(payload),
          },
          {
            name: "provider_sessions",
            id: "provider_session_id",
            decode: (payload) => decodeProviderSessionPayload(payload),
          },
          {
            name: "provider_threads",
            id: "provider_thread_id",
            decode: (payload) => decodeProviderThreadPayload(payload),
          },
          {
            name: "provider_turns",
            id: "provider_turn_id",
            decode: (payload) => decodeProviderTurnPayload(payload),
          },
          {
            name: "runtime_requests",
            id: "runtime_request_id",
            decode: (payload) => decodeRuntimeRequestPayload(payload),
          },
          {
            name: "messages",
            id: "message_id",
            decode: (payload) => decodeMessagePayload(payload),
          },
          { name: "plans", id: "plan_id", decode: decodePlanPayload },
          {
            name: "turn_items",
            id: "turn_item_id",
            decode: (payload) => decodeTurnItemPayload(payload),
          },
          {
            name: "checkpoint_scopes",
            id: "scope_id",
            decode: (payload) => decodeCheckpointScopePayload(payload),
          },
          {
            name: "checkpoints",
            id: "checkpoint_id",
            decode: (payload) => decodeCheckpointPayload(payload),
          },
          {
            name: "context_handoffs",
            id: "context_handoff_id",
            decode: (payload) => decodeContextHandoffPayload(payload),
          },
          {
            name: "context_transfers",
            id: "context_transfer_id",
            decode: (payload) => decodeContextTransferPayload(payload),
          },
        ];
        const pageSize = 500;
        for (const table of tables) {
          let afterRowId = 0;
          while (true) {
            const rows = yield* sql<{
              readonly row_id: number;
              readonly entity_id: string;
              readonly thread_id: string | null;
              readonly target_thread_id: string | null;
              readonly payload_json: string;
            }>`
              SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
                ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
                ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
                ${table.name === "nodes" ? sql.literal(nodePayload) : sql`payload_json`} AS payload_json
              FROM ${sql(`orchestration_v2_projection_${table.name}`)}
              WHERE rowid > ${afterRowId}
              ORDER BY rowid ASC LIMIT ${pageSize}
            `;
            for (const row of rows) {
              if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
              const decoded = yield* Effect.exit(
                Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
              );
              if (decoded._tag === "Success") continue;
              if (table.name === "provider_sessions") {
                const bindings = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                  WHERE provider_session_id = ${row.entity_id}
                `;
                for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
              } else {
                if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
                if (row.target_thread_id !== null)
                  unreadable.add(ThreadId.make(row.target_thread_id));
              }
              if (table.name === "provider_threads") {
                const owners = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_nodes
                  WHERE node_id = (
                    SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${row.entity_id}
                  )
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_subagents
                  WHERE provider_thread_id = ${row.entity_id}
                `;
                for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
              }
            }
            if (rows.length < pageSize) break;
            afterRowId = rows[rows.length - 1]!.row_id;
            yield* Effect.yieldNow;
          }
        }
        // A full fork projection also reads its source. Propagate decode failures
        // and missing sources through the same ancestry without loading history.
        const pending = [
          ...unreadable,
          ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
        ];
        for (let index = 0; index < pending.length; index += 1) {
          for (const childId of forkChildren.get(pending[index]!) ?? []) {
            if (unreadable.has(childId)) continue;
            unreadable.add(childId);
            pending.push(childId);
          }
        }
        return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    /** Whether a message may have gone without notes; `messageIdsWithoutNotes` decides. */
    const maybeWithoutNotes = (message: Statement.Fragment) => sql`(
      substr(ltrim(json_extract(${message}.payload_json, '$.text'), ${javascriptTrimWhitespace}), 1, 1) = '/'
      OR json_extract(${message}.payload_json, '$.creationSource') = 'provider')`;

    // Read a consistent snapshot first, then release the shared connection before
    // decoding execution history. Handoffs and transfers are limited to those
    // that can affect this run's provider thread or native fork.
    /**
     * The runs a turn start decides by, however long the chat is: unfinished, failed and rolled
     * back runs, runs linked to another, and of the finished rest only the ones that answer
     * "the last one that...". TurnStartHistory.differential.test.ts holds every decision against
     * the whole history; add the runs a new decision needs here.
     */
    const turnStartRunIds = (threadId: ThreadId, runId: RunId) => {
      const providerThreadId = sql`(SELECT provider_thread_id FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId})`;
      const nativeThreadId = sql`(SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId')
          FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${providerThreadId})`;
      // A run of which one attempt at least got to its end in the agent's session.
      const reachedAgent = sql`EXISTS (
          SELECT 1 FROM (
            SELECT candidate.attempt_id AS attempt_id
            UNION ALL SELECT attempt_id FROM orchestration_v2_projection_run_attempts
            WHERE run_id = candidate.run_id
          ) AS attempt
          CROSS JOIN orchestration_v2_projection_provider_turns AS turn
            INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
            ON turn.run_attempt_id = attempt.attempt_id AND turn.thread_id = ${threadId}
          WHERE turn.status = 'completed' AND turn.provider_thread_id = ${providerThreadId}
        )`;
      const linked = NodeSqliteClient.keepRows(sql<{ readonly run_id: string }>`
          WITH pending_reports AS MATERIALIZED (
            SELECT subagent_id FROM orchestration_v2_projection_subagents
              INDEXED BY orchestration_v2_projection_subagents_turn_delivery_idx
            WHERE thread_id = ${threadId} AND ${sql.literal(turnDeliverySubagentSql())}
          ), history AS MATERIALIZED (
            SELECT run_id, ordinal, status, provider_thread_id, completed_at,
              json_extract(payload_json, '$.startedAt') AS started_at,
              CASE WHEN status = 'completed' AND EXISTS (SELECT 1 FROM pending_reports)
                THEN json_extract(payload_json, '$.carriedTaskIds') END AS carried_tasks,
              json_extract(payload_json, '$.promptRecoveryOfRunId') AS recovers,
              json_extract(payload_json, '$.carriesRequestOfRunId') AS carries,
              json_extract(payload_json, '$.restartContinuationOfRunId') AS continues,
              json_extract(payload_json, '$.userMessageId') AS message_id,
              json_extract(payload_json, '$.activeAttemptId') AS attempt_id,
              json_array_length(payload_json, '$.restartCancelledBackgroundWork') > 0 AS lost_work
            FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
            WHERE thread_id = ${threadId}
          ), earlier AS MATERIALIZED (
            SELECT * FROM history WHERE ordinal < (SELECT ordinal FROM history WHERE run_id = ${runId})
          ), lost AS MATERIALIZED (
            SELECT run_id FROM history WHERE lost_work AND provider_thread_id = ${providerThreadId}
          ), prompted AS NOT MATERIALIZED (
            SELECT *, (SELECT ${maybeWithoutNotes(sql`sent`)} FROM orchestration_v2_projection_messages AS sent
                WHERE sent.message_id = history.message_id) IS 1 AS maybe_without_notes
            FROM history
            WHERE EXISTS (SELECT 1 FROM lost) AND provider_thread_id = ${providerThreadId}
              AND run_id <> ${runId} AND attempt_id IS NOT NULL AND continues IS NULL
              AND status <> 'rolled_back'
          ), told AS MATERIALIZED (
            SELECT run_id, completed_at FROM (
              SELECT * FROM prompted
              ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC LIMIT -1 OFFSET 0
            ) AS candidate
            WHERE NOT maybe_without_notes AND ${reachedAgent} LIMIT 1
          )
          SELECT ${runId} AS run_id
          UNION SELECT run_id FROM history
            WHERE status NOT IN ('completed', 'cancelled') OR recovers IS NOT NULL
              OR carries IS NOT NULL OR continues IS NOT NULL
              -- More than one turn can finish before the listener acknowledges
              -- a report. Keep the turn that delivered it until then.
              OR (carried_tasks IS NOT NULL AND EXISTS (
                SELECT 1 FROM json_each(carried_tasks)
                WHERE value IN (SELECT subagent_id FROM pending_reports)
              ))
          UNION SELECT recovers FROM history WHERE recovers IS NOT NULL
          UNION SELECT carries FROM history WHERE carries IS NOT NULL
          UNION SELECT continues FROM history WHERE continues IS NOT NULL
          UNION SELECT target_run_id FROM orchestration_v2_projection_context_handoffs
            WHERE thread_id = ${threadId} AND to_provider_thread_id = ${providerThreadId}
          -- Results whose wake failed go with this turn, whatever session they were told in.
          UNION SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_delivery_idx
            WHERE thread_id = ${threadId} AND ${sql.literal(resultDeliveryRunSql)}
          -- MAX in SQLite takes the other columns from the row it picks.
          UNION SELECT run_id FROM (SELECT run_id, MAX(ordinal) FROM history)
          UNION SELECT run_id FROM (SELECT run_id, MAX(ordinal) FROM earlier GROUP BY status)
          UNION SELECT run_id FROM (SELECT run_id, MAX(ordinal) FROM earlier GROUP BY provider_thread_id)
          UNION SELECT run_id FROM (
            SELECT run_id, MAX(ordinal) FROM earlier
            WHERE started_at IS NOT NULL AND status <> 'rolled_back'
              -- Read above, and what this run repeats of them doesn't count.
              AND run_id NOT IN (SELECT continues FROM history WHERE continues IS NOT NULL)
            GROUP BY provider_thread_id, status
          )
          -- Work a restart cancelled is told once: the last prompted turn after it settles that.
          UNION SELECT run_id FROM lost
          UNION SELECT run_id FROM told
          -- Every run since that may have taken no note along: the turn start knows which did.
          UNION SELECT run_id FROM prompted AS candidate
            WHERE maybe_without_notes AND (completed_at IS NULL
              OR completed_at >= COALESCE((SELECT completed_at FROM told), ''))
              AND ${reachedAgent}
        `);
      // Walks back from the newest run, so a chat's own session answers at once.
      const lastSent = (condition: Statement.Fragment) => sql`
          SELECT run.run_id FROM orchestration_v2_projection_runs AS run
            INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
            INDEXED BY orchestration_v2_projection_run_attempts_run_ordinal_idx
            ON attempt.run_id = run.run_id AND attempt.thread_id = ${threadId}
          WHERE run.thread_id = ${threadId} AND attempt.provider_thread_id = ${providerThreadId}
            AND ${condition}
          ORDER BY run.ordinal DESC LIMIT 1`;
      const sentTo = sql`json_extract(attempt.payload_json, '$.nativeThreadId')`;
      // An attempt from before sessions were recorded has no such field at all.
      const recorded = sql`json_type(attempt.payload_json, '$.nativeThreadId')`;
      const reached = sql`run.status <> 'rolled_back' AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
            INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
          WHERE turn.run_attempt_id = attempt.attempt_id AND turn.thread_id = ${threadId}
            AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1)`;
      const all = NodeSqliteClient.keepRows(sql<{ readonly run_id: string | null }>`
          SELECT value AS run_id FROM json_each(${linked.ids("run_id")})
          UNION SELECT (${lastSent(sql`run.run_id <> ${runId}`)}) AS run_id
          UNION SELECT (${lastSent(sql`${sentTo} = ${nativeThreadId}`)})
          UNION SELECT (${lastSent(sql`${sentTo} = ${nativeThreadId} AND ${reached}`)})
          UNION SELECT COALESCE(
            (${lastSent(sql`${recorded} IS NOT NULL AND ${reached}`)}),
            (${lastSent(sql`${recorded} IS NULL AND ${reached}`)})
          )
          UNION SELECT (
            SELECT attempt.run_id FROM (
              SELECT run_attempt_id, node_id,
                json_extract(payload_json, '$.tokenUsage.updatedAt') AS measured_at
              FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_thread_ordinal_idx
              WHERE provider_thread_id = ${providerThreadId} AND thread_id = ${threadId}
              ORDER BY measured_at DESC, ordinal ASC LIMIT -1 OFFSET 0
            ) AS measured
            CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
              ON attempt.attempt_id = measured.run_attempt_id
            CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
            WHERE measured.measured_at IS NOT NULL AND run.status <> 'rolled_back'
              AND attempt.provider_thread_id = ${providerThreadId}
              AND attempt.root_node_id = measured.node_id AND ${sentTo} = ${nativeThreadId}
            LIMIT 1
          )
        `);
      // Both go in front of the reads that use the ids.
      return { linked: linked.read, all: all.read, ids: all.ids("run_id") };
    };

    const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const { linked, all, ids: runIds } = turnStartRunIds(threadId, runId);
            const { conversation, ...rows } = yield* NodeSqliteClient.readTogether({
              thread: getThread(threadId),
              nodes: sql<PayloadRow>`
              SELECT ${sql.literal(nodePayload)} AS payload_json FROM orchestration_v2_projection_nodes
              WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `,
              // Only subagents carrying a pending/claimed next-turn delivery need
              // their full payload (prompt + report). Routable completed subagents
              // only contribute thread IDs from the covering partial index.
              subagents: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_subagents
                INDEXED BY orchestration_v2_projection_subagents_turn_delivery_idx
              WHERE thread_id = ${threadId} AND ${sql.literal(turnDeliverySubagentSql())}
              ORDER BY subagent_id ASC
            `,
              routableSubagents: sql<{
                readonly child_thread_id: string | null;
                readonly provider_thread_id: string | null;
              }>`
              SELECT child_thread_id, provider_thread_id
              FROM orchestration_v2_projection_subagents
                INDEXED BY orchestration_v2_projection_subagents_routable_idx
              WHERE thread_id = ${threadId} AND ${sql.literal(routableSubagentSql())}
              ORDER BY subagent_id ASC
            `,
              providerThreads: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `,
              checkpointScopes: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN (SELECT checkpoint_scope_id FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId})) ORDER BY ordinal_within_parent ASC, scope_id ASC
            `,
              contextHandoffs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} AND (
                target_run_id = ${runId} OR to_provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND run_id = ${runId}
                )
              ) ORDER BY rowid ASC
            `,
              contextTransfers: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE target_thread_id = ${threadId} AND target_run_id = ${runId}
                AND type = 'fork' AND status = 'pending'
              ORDER BY rowid ASC
            `,
              turnItems: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `,
              providerSessions: sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `,
              linkedRunIds: linked,
              runIds: all,
              // Find the IDs first. OR-ing a marker check into the outer
              // query forced every new turn to read every prior message.
              messages: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_messages
                INDEXED BY sqlite_autoindex_orchestration_v2_projection_messages_1
              WHERE thread_id = ${threadId} AND message_id IN (
                SELECT json_extract(payload_json, '$.userMessageId')
                FROM orchestration_v2_projection_runs
                  INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1
                WHERE thread_id = ${threadId} AND run_id IN (
                  ${runId},
                  (SELECT json_extract(payload_json, '$.promptRecoveryOfRunId')
                   FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId})
                )
                UNION ALL
                SELECT message_id FROM orchestration_v2_projection_messages
                  INDEXED BY orchestration_v2_projection_messages_compact_idx
                WHERE thread_id = ${threadId} AND ${sql.literal(compactMessageSql)}
                UNION ALL
                -- Messages of those runs that may have gone without notes.
                SELECT message_id FROM json_each(${runIds}) AS wanted
                CROSS JOIN orchestration_v2_projection_runs AS run
                  INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1
                  ON run.run_id = wanted.value
                CROSS JOIN orchestration_v2_projection_messages AS sent
                  INDEXED BY sqlite_autoindex_orchestration_v2_projection_messages_1
                  ON sent.message_id = json_extract(run.payload_json, '$.userMessageId')
                WHERE ${maybeWithoutNotes(sql`sent`)}
              ) ORDER BY created_at ASC, message_id ASC
            `,
              conversation: sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages AS m
                  INDEXED BY orchestration_v2_projection_messages_latest_user_idx
                WHERE m.thread_id = ${threadId} AND m.role = 'user'
                    AND (lower(trim(json_extract(m.payload_json, '$.text'), ${javascriptTrimWhitespace})) <> '/compact'
                      OR json_array_length(m.payload_json, '$.attachments') > 0)
                    AND (m.run_id = ${runId} OR NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id = m.run_id
                        AND (r.status IN ('queued', 'rolled_back') OR
                          (r.status = 'cancelled' AND json_extract(r.payload_json, '$.startedAt') IS NULL))
                    ))
              ) AS present
            `,
              runs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
                INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1
              WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${runIds}))
              ORDER BY ordinal ASC
            `,
              attempts: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${runIds}))
              ORDER BY run_id ASC, attempt_ordinal ASC
            `,
              // Those runs' turns, the newest turn of the session (the next one counts on from
              // it), and one turn without a run whose prompt was sent.
              providerTurns: readProviderTurnRows(
                threadId,
                sql`AND provider_turn_id IN (
                SELECT turn.provider_turn_id FROM json_each(${runIds}) AS wanted
                CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
                  INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
                  ON attempt.thread_id = ${threadId} AND attempt.run_id = wanted.value
                CROSS JOIN orchestration_v2_projection_provider_turns AS turn
                  INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
                  ON turn.run_attempt_id = attempt.attempt_id
                UNION ALL SELECT * FROM (
                  SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
                    INDEXED BY orchestration_v2_projection_provider_turns_thread_ordinal_idx
                  WHERE thread_id = ${threadId} AND provider_thread_id = (
                    SELECT provider_thread_id FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
                  ) ORDER BY ordinal DESC LIMIT 1
                )
                UNION ALL SELECT * FROM (
                  SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
                    INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
                  WHERE run_attempt_id IS NULL AND thread_id = ${threadId}
                    AND json_extract(payload_json, '$.promptDropped') IS NOT 1 LIMIT 1
                )
              )`,
                sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_turns_1`,
              ),
            });
            return { hasConversation: conversation[0]?.present === 1, ...rows };
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) =>
            Effect.gen(function* () {
              const relatedThreadIds = rows.routableSubagents.flatMap((row) =>
                row.child_thread_id === null ? [] : [ThreadId.make(row.child_thread_id)],
              );
              const relatedProviderThreadIds = rows.routableSubagents.flatMap((row) =>
                row.provider_thread_id === null
                  ? []
                  : [ProviderThreadId.make(row.provider_thread_id)],
              );
              return {
                hasConversation: rows.hasConversation,
                thread: rows.thread,
                runs: yield* decodeRows(decodeRunPayload, threadId)(rows.runs),
                attempts: yield* decodeRows(decodeRunAttemptPayload, threadId)(rows.attempts),
                nodes: yield* decodeRows(decodeNodePayload, threadId)(rows.nodes),
                subagents: yield* decodeRows(decodeSubagentPayload, threadId)(rows.subagents),
                providerThreads: yield* decodeRows(
                  decodeProviderThreadPayload,
                  threadId,
                )(rows.providerThreads),
                providerTurns: yield* decodeRows(
                  decodeProviderTurnPayload,
                  threadId,
                )(rows.providerTurns),
                checkpointScopes: yield* decodeRows(
                  decodeCheckpointScopePayload,
                  threadId,
                )(rows.checkpointScopes),
                contextHandoffs: yield* decodeRows(
                  decodeContextHandoffPayload,
                  threadId,
                )(rows.contextHandoffs),
                contextTransfers: yield* decodeRows(
                  decodeContextTransferPayload,
                  threadId,
                )(rows.contextTransfers),
                turnItems: yield* decodeRows(decodeTurnItemPayload, threadId)(rows.turnItems),
                providerSessions: yield* decodeRows(
                  decodeProviderSessionPayload,
                  threadId,
                )(rows.providerSessions),
                messages: yield* decodeRows(decodeMessagePayload, threadId)(rows.messages),
                relatedThreadIds,
                relatedProviderThreadIds,
              };
            }).pipe(Effect.withSpan("ProjectionStore.getTurnStartContext.decode")),
          ),
          Effect.withSpan("ProjectionStore.getTurnStartContext"),
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = (threadId, runIds) =>
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
            ${runIds === undefined ? sql`` : sql`INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx`}
          WHERE thread_id = ${threadId}
            AND type IN ${sql.in(TURN_START_HISTORY_TYPES)}
            AND ${runIds === undefined ? sql`1` : sql`run_id IN ${sql.in(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
      }).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const sumTurnStartHistory: ProjectionStoreV2Shape["sumTurnStartHistory"] = (
      threadId,
      cost,
      enough,
    ) =>
      Effect.gen(function* () {
        let sum = 0;
        let before: { readonly ordinal: number; readonly id: string } | undefined;
        while (true) {
          const rows = yield* sql<
            PayloadRow & { readonly ordinal: number; readonly turn_item_id: string }
          >`
            SELECT ordinal, turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId}
              AND type IN ${sql.in(TURN_START_HISTORY_TYPES)}
              ${before === undefined ? sql`` : sql`AND (ordinal, turn_item_id) < (${before.ordinal}, ${before.id})`}
            ORDER BY ordinal DESC, turn_item_id DESC
            LIMIT ${TURN_START_HISTORY_SLICE}
          `.pipe(NodeSqliteClient.readOnly);
          sum += cost(yield* decodeRows(decodeTurnItemPayload, threadId)(rows));
          const last = rows.at(-1);
          if (sum > enough || last === undefined || rows.length < TURN_START_HISTORY_SLICE)
            return sum;
          before = { ordinal: last.ordinal, id: last.turn_item_id };
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.withSpan("ProjectionStore.sumTurnStartHistory"),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
      sql.withTransaction(readProjection(threadId, new Set())).pipe(
        // Full projections can read thousands of historical rows. Keep the reads
        // in one snapshot on the reader without blocking the server or its writer.
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getRuntimeRecoveryProjection: ProjectionStoreV2Shape["getRuntimeRecoveryProjection"] = (
      threadId,
    ) =>
      Effect.gen(function* () {
        const threadRows = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `;
        if (threadRows[0] === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        const [
          thread,
          runRows,
          attemptRows,
          nodeRows,
          subagentRows,
          providerSessionRows,
          providerThreadRows,
          providerTurnRows,
          runtimeRequestRows,
          messageRows,
          turnItemRows,
        ] = yield* Effect.all([
          decodeThreadPayload(threadRows[0].payload_json),
          sql<PayloadRow>`
              -- Choose IDs first. Testing each condition against the whole chat walks
              -- every past turn even if only the most recent run needs recovery.
              SELECT payload_json FROM orchestration_v2_projection_runs AS run
                INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1
              WHERE run.thread_id = ${threadId}
                AND run.run_id IN (
                  SELECT live.run_id FROM orchestration_v2_projection_runs AS live
                    INDEXED BY orchestration_v2_projection_runs_recovery_idx
                  WHERE live.thread_id = ${threadId}
                    AND live.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  UNION ALL
                  SELECT (
                    SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
                    WHERE latest.thread_id = ${threadId}
                      AND NOT (latest.status = 'cancelled'
                        AND json_extract(latest.payload_json, '$.startedAt') IS NULL)
                    ORDER BY latest.ordinal DESC LIMIT 1
                  )
                  -- An account move goes on from its source, or from a wake that ran after
                  -- it. A queued message is newer than both and hides them above.
                  UNION ALL
                  SELECT json_extract(moving.payload_json, '$.pendingAccountMove.sourceRunId')
                  FROM orchestration_v2_projection_threads AS moving
                  WHERE moving.thread_id = ${threadId}
                  UNION ALL
                  SELECT (
                    SELECT ran.run_id FROM orchestration_v2_projection_runs AS ran
                    WHERE ran.thread_id = moving.thread_id AND ran.status <> 'queued'
                      AND NOT (ran.status = 'cancelled'
                        AND json_extract(ran.payload_json, '$.startedAt') IS NULL)
                    -- Match latestExecutedRun even when a wake began ahead of held input.
                    ORDER BY ran.completed_at IS NULL DESC, ran.completed_at DESC, ran.ordinal DESC
                    LIMIT 1
                  )
                  FROM orchestration_v2_projection_threads AS moving
                  WHERE moving.thread_id = ${threadId}
                    AND json_type(moving.payload_json, '$.pendingAccountMove') = 'object'
                  -- Retain the latest run for each provider thread with lost
                  -- background work, including owners used before a handoff.
                  UNION ALL
                  SELECT (
                    SELECT ended.run_id FROM orchestration_v2_projection_runs AS ended
                      INDEXED BY orchestration_v2_projection_runs_provider_thread_idx
                    WHERE ended.thread_id = ${threadId}
                      AND ended.provider_thread_id = roster.provider_thread_id
                      AND ended.status NOT IN ('queued', 'rolled_back')
                      AND NOT (ended.status = 'cancelled'
                        AND json_extract(ended.payload_json, '$.startedAt') IS NULL)
                    ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                      ended.ordinal DESC
                    LIMIT 1
                  )
                  FROM orchestration_v2_projection_provider_threads AS roster
                    INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
                  WHERE roster.thread_id = ${threadId}
                    AND CASE WHEN json_valid(roster.payload_json)
                      THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                  UNION ALL
                  SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
                    -- IS NOT NULL otherwise makes SQLite prefer the broad
                    -- (thread_id, run_id) index over the pending-work slice.
                    INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                  WHERE item.thread_id = ${threadId}
                    AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND item.status IN ('pending', 'running', 'waiting')
                    AND item.run_id IS NOT NULL
                )
              ORDER BY run.ordinal ASC
            `,
          sql<PayloadRow>`
              SELECT attempt.payload_json
              FROM orchestration_v2_projection_run_attempts AS attempt
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE attempt.thread_id = ${threadId}
                AND attempt.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
            `,
          sql<PayloadRow>`
              SELECT ${sql.literal(nodePayloadOfNode)} AS payload_json
              FROM orchestration_v2_projection_nodes AS node
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      -- The recovery index's own terms, so the planner reads
                      -- only live items instead of every item in the thread.
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND item.type = 'subagent'
                  )
                  OR node.node_id IN (
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                    WHERE thread_id = ${threadId} AND origin = 'provider_native'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
            `,
          sql<PayloadRow>`
              SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.thread_id = ${threadId}
                AND subagent.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  subagent.origin = 'provider_native'
                  OR subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      -- The recovery index's own terms, so the planner reads
                      -- only live items instead of every item in the thread.
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND item.type = 'subagent'
                  )
                )
              ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
            `,
          sql<PayloadRow & { readonly shared: number; readonly detached: number }>`
              SELECT session.payload_json, EXISTS (
                SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS other
                WHERE other.provider_session_id = session.provider_session_id
                  AND other.thread_id <> ${threadId}
              ) AS shared, NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                WHERE binding.provider_session_id = session.provider_session_id
                  AND binding.thread_id = ${threadId}
              ) AS detached
              FROM orchestration_v2_projection_provider_sessions AS session
              WHERE (
                  session.provider_session_id IN (
                    SELECT binding.provider_session_id
                    FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.thread_id = ${threadId}
                  )
                  AND (
                    session.status NOT IN ('stopped', 'error')
                    OR session.provider_session_id IN (
                      SELECT provider_thread.provider_session_id
                      FROM orchestration_v2_projection_provider_threads AS provider_thread
                        INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_threads_1
                      WHERE provider_thread.provider_thread_id IN (
                        SELECT run.provider_thread_id
                        FROM orchestration_v2_projection_runs AS run
                        WHERE run.thread_id = ${threadId}
                          AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                    )
                  )
                )
                -- This thread detached it, which keeps its status. Its process
                -- did not outlive the server either, so recovery stops it.
                OR (
                  session.thread_id = ${threadId}
                  AND session.status NOT IN ('stopped', 'error')
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.provider_session_id = session.provider_session_id
                  )
                )
              ORDER BY session.updated_at ASC, session.provider_session_id ASC
            `,
          sql<PayloadRow>`
              SELECT provider_thread.payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
                INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_threads_1
              WHERE provider_thread.provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                    INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
                  WHERE thread_id = ${threadId}
                  UNION
                  -- Start with non-null owners; a thread can have a large settled node history.
                  SELECT owned.provider_thread_id
                  FROM orchestration_v2_projection_provider_threads AS owned
                    INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                  CROSS JOIN orchestration_v2_projection_nodes AS owner
                    ON owner.node_id = owned.owner_node_id
                  WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
                  UNION
                  SELECT provider_thread_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
                    AND origin = 'provider_native'
                )
                AND (
                  provider_thread.status = 'active'
                  OR CASE WHEN json_valid(provider_thread.payload_json)
                    THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId}
                      AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR provider_thread.provider_thread_id IN (
                    -- Seek the same indexed pending-item cohorts as the pending_items query below
                    -- instead of scanning every historical turn item in the thread.
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                    UNION
                    -- A native child can have its own provider thread. Keep the waiting parent too.
                    SELECT run.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                    CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                    WHERE item.thread_id = ${threadId} AND run.thread_id = item.thread_id
                      -- Match the partial index predicate, then narrow it to native children.
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND item.type = 'subagent' AND json_extract(item.payload_json, '$.origin') = 'provider_native'
                    UNION
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_runs AS run
                      INDEXED BY orchestration_v2_projection_runs_recovery_idx
                    CROSS JOIN orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                      ON item.thread_id = run.thread_id AND item.run_id = run.run_id
                    WHERE run.thread_id = ${threadId}
                      AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      AND item.status IN ('pending', 'running', 'waiting')
                    UNION
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_nodes AS node
                      INDEXED BY orchestration_v2_projection_nodes_live_idx
                    CROSS JOIN orchestration_v2_projection_turn_items AS item
                      INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
                      ON item.node_id = node.node_id
                    WHERE node.thread_id = ${threadId} AND node.run_id IS NULL
                      AND node.kind = 'root_turn'
                      AND node.status IN ('pending', 'starting', 'running', 'waiting')
                      AND node.status <> 'starting'
                      AND item.thread_id = node.thread_id AND item.run_id IS NULL
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
            `,
          sql<PayloadRow>`
              SELECT provider_turn.payload_json
              FROM orchestration_v2_projection_provider_turns AS provider_turn
              WHERE provider_turn.thread_id = ${threadId}
                AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  provider_turn.run_attempt_id IN (
                    SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                  )
                  OR (
                    provider_turn.run_attempt_id IS NULL
                    AND provider_turn.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
            `,
          sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runtime_requests
                INDEXED BY orchestration_v2_projection_requests_recovery_idx
              WHERE thread_id = ${threadId} AND status = 'pending'
              ORDER BY created_at ASC, runtime_request_id ASC
            `,
          // CROSS JOIN keeps empty run cohorts out of message history; the run index bounds each lookup.
          sql<PayloadRow>`
              SELECT message.payload_json FROM orchestration_v2_projection_runs AS run
              CROSS JOIN orchestration_v2_projection_messages AS message
                INDEXED BY orchestration_v2_projection_messages_run_idx ON message.run_id = run.run_id
              WHERE run.thread_id = ${threadId}
                AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND message.thread_id = ${threadId} AND message.streaming = 1
              ORDER BY message.created_at ASC, message.message_id ASC
            `,
          sql<PayloadRow>`
              -- Seek each pending cohort independently and deduplicate row IDs
              -- before fetching the payloads.
              WITH pending_items AS (
                SELECT rowid AS item_rowid
                FROM orchestration_v2_projection_turn_items
                  INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                WHERE thread_id = ${threadId}
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT item.rowid
                FROM orchestration_v2_projection_runs AS run
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                  ON item.thread_id = run.thread_id AND item.run_id = run.run_id
                WHERE run.thread_id = ${threadId}
                  AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND item.status IN ('pending', 'running', 'waiting')
                UNION
                SELECT item.rowid
                FROM orchestration_v2_projection_nodes AS node
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
                  ON item.node_id = node.node_id
                WHERE node.thread_id = ${threadId} AND node.run_id IS NULL
                  AND node.kind = 'root_turn'
                  AND node.status IN ('pending', 'running', 'waiting')
                  AND item.thread_id = node.thread_id AND item.run_id IS NULL
                  AND item.status IN ('pending', 'running', 'waiting')
              )
              SELECT item.payload_json
              FROM pending_items
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                ON item.rowid = pending_items.item_rowid
              ORDER BY item.ordinal ASC, item.turn_item_id ASC
            `,
        ]);
        const [
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(runRows),
          decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
          decodeRows(decodeNodePayload, threadId)(nodeRows),
          decodeRows(decodeSubagentPayload, threadId)(subagentRows),
          decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
          decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
          decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
          decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
          decodeRows(decodeMessagePayload, threadId)(messageRows),
          decodeRows(decodeTurnItemPayload, threadId)(turnItemRows),
        ]);
        return {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          detachedSessionIds: new Set(
            providerSessions
              .filter((_, i) => providerSessionRows[i]?.detached)
              .map((session) => session.id),
          ),
          sharedSessionIds: new Set(
            providerSessions
              .filter((_, i) => providerSessionRows[i]?.shared)
              .map((session) => session.id),
          ),
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        } satisfies ProjectionRuntimeRecoveryState;
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getInheritedBackgroundTurnItems: ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"] =
      Effect.fn("ProjectionStore.getInheritedBackgroundTurnItems")(
        function* (input) {
          const sqlRead = Effect.gen(function* () {
            const [, rows] = yield* NodeSqliteClient.readTogether([
              requireThread(input.threadId),
              sql<{
                readonly turn_item_id: string;
                readonly run_id: string;
                readonly node_id: string | null;
              }>`
                SELECT item.turn_item_id, item.run_id, item.node_id
                FROM orchestration_v2_projection_turn_items item
                  INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                CROSS JOIN orchestration_v2_projection_runs run
                  ON run.thread_id = item.thread_id AND run.run_id = item.run_id
                WHERE item.thread_id = ${input.threadId}
                  AND item.provider_thread_id = ${input.currentProviderThreadId}
                  AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND item.status IN ('pending', 'running', 'waiting')
                  AND run.ordinal < ${input.currentRunOrdinal}
                  AND run.status IN ('interrupted', 'failed', 'cancelled')
                ORDER BY item.ordinal ASC, item.turn_item_id ASC
              `,
            ]);
            return rows.map(({ turn_item_id, run_id, node_id }) => ({
              id: TurnItemId.make(turn_item_id),
              runId: RunId.make(run_id),
              nodeId: node_id === null ? null : NodeId.make(node_id),
            }));
          });
          return yield* sql.withTransaction(sqlRead).pipe(NodeSqliteClient.readOnly);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProjectionStoreThreadNotFoundError(cause)
                ? cause
                : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          ),
      );

    const getThread: ProjectionStoreV2Shape["getThread"] = (threadId) =>
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
        `;
        if (rows[0] === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        return yield* decodeThreadPayload(rows[0].payload_json);
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const requireThread = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
        if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      });
    const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
      isProjectionStoreThreadNotFoundError(cause)
        ? cause
        : new ProjectionStoreReadError({ threadId, cause });

    const getRunAttemptState: ProjectionStoreV2Shape["getRunAttemptState"] = (threadId, runId) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          readonly status: OrchestrationV2Run["status"] | null;
          readonly active_attempt_id: RunAttemptId | null;
        }>`
          SELECT run.status, json_extract(run.payload_json, '$.activeAttemptId') AS active_attempt_id
          FROM orchestration_v2_projection_threads AS thread
          LEFT JOIN orchestration_v2_projection_runs AS run
            ON run.run_id = ${runId} AND run.thread_id = thread.thread_id
          WHERE thread.thread_id = ${threadId}
        `;
        if (row === undefined) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        if (row.status === null) return undefined;
        return { status: row.status, activeAttemptId: row.active_attempt_id };
      }).pipe(Effect.mapError(controlReadError(threadId)));

    const getRunModel: ProjectionStoreV2Shape["getRunModel"] = (threadId, runId) =>
      sql<{
        readonly status: OrchestrationV2Run["status"];
        readonly provider_instance_id: string;
        readonly model: string;
      }>`
        SELECT status,
          json_extract(payload_json, '$.providerInstanceId') AS provider_instance_id,
          json_extract(payload_json, '$.modelSelection.model') AS model
        FROM orchestration_v2_projection_runs
        WHERE run_id = ${runId} AND thread_id = ${threadId}
      `.pipe(
        Effect.map(([row]) =>
          row === undefined
            ? undefined
            : {
                status: row.status,
                providerInstanceId: row.provider_instance_id,
                model: row.model,
              },
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    const getPendingNativeUserInputs: ProjectionStoreV2Shape["getPendingNativeUserInputs"] = (
      threadId,
      providerTurnId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND kind = 'user_input' AND status = 'pending'
        `;
            const runtimeRequests = (yield* decodeRows(
              decodeRuntimeRequestPayload,
              threadId,
            )(rows)).filter((request) => request.responseCapability.type !== "message");
            if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
            const nodeRows = yield* sql<PayloadRow>`
          SELECT ${sql.literal(nodePayload)} AS payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND ${sql.in(
            "node_id",
            runtimeRequests.map((request) => request.nodeId),
          )}
        `;
            const itemRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND type = 'user_input_request'
        `;
            const requestIds = new Set(runtimeRequests.map((request) => request.id));
            return {
              runtimeRequests,
              nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
                (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
              ),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodePlanPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getOpenProposedPlans: ProjectionStoreV2Shape["getOpenProposedPlans"] = (threadId) =>
      Effect.gen(function* () {
        const rows =
          yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          INDEXED BY orchestration_v2_projection_plans_thread_idx
          WHERE thread_id = ${threadId} AND kind = 'proposed_plan' AND status = 'active'`;
        return yield* Effect.forEach(rows, (row) => decodePlanPayload(row.payload_json));
      }).pipe(Effect.mapError(controlReadError(threadId)));

    const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
      (threadId, requestId, resultId) =>
        Effect.gen(function* () {
          const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}
        ) AS pending
      `;
          return rows[0]?.pending === 1;
        }).pipe(Effect.mapError(controlReadError(threadId)));

    // Asked for every node an agent reports, many times a second for each. Most are new or have
    // another status, which the row says without either side's JSON.
    const SELECT_SAME_NODE = `
      SELECT CASE WHEN status = ? THEN ${nodePayload} END AS payload_json
      FROM orchestration_v2_projection_nodes
      WHERE node_id = ?`;
    const isNodeStored: ProjectionStoreV2Shape["isNodeStored"] = (node) =>
      NodeSqliteClient.direct(
        sql,
        (db) => {
          const stored = db.get<{ readonly payload_json: string | null }>(
            SELECT_SAME_NODE,
            node.status,
            node.id,
          )?.payload_json;
          return typeof stored === "string" && stored === encodeNode(node);
        },
        controlReadError(node.threadId),
      );

    const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
            return rows[0] === undefined
              ? undefined
              : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getPendingChildQuestions = Effect.fn("ProjectionStore.getPendingChildQuestions")(
      function* (
        limit: number,
        before?: { readonly createdAt: DateTime.Utc; readonly requestId: RuntimeRequestId },
      ) {
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string | null;
          readonly payload_json: string;
        }>`
          SELECT request.thread_id, node.run_id, request.payload_json
          FROM orchestration_v2_projection_runtime_requests AS request
          INNER JOIN orchestration_v2_projection_threads AS thread
            ON thread.thread_id = request.thread_id
          LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = request.node_id
          WHERE request.status = 'pending' AND request.kind = 'user_input'
            AND thread.deleted_at IS NULL
            AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_extract(thread.payload_json, '$.lineage.parentThreadId') IS NOT NULL
            AND json_extract(thread.payload_json, '$.lineage.parentEnvironmentId') IS NULL
            ${
              before === undefined
                ? sql``
                : sql`AND (request.created_at < ${DateTime.formatIso(before.createdAt)}
              OR (request.created_at = ${DateTime.formatIso(before.createdAt)} AND request.runtime_request_id < ${before.requestId}))`
            }
          ORDER BY request.created_at DESC, request.runtime_request_id DESC
          LIMIT ${limit}
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeRuntimeRequestPayload(row.payload_json).pipe(
            Effect.map((request): ProjectionPendingChildQuestion => ({
              threadId: ThreadId.make(row.thread_id),
              runId: row.run_id === null ? null : RunId.make(row.run_id),
              request,
            })),
          ),
        );
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getOpenSecretRequests: ProjectionStoreV2Shape["getOpenSecretRequests"] = sql<{
      readonly payload_json: string;
    }>`
      SELECT secret.payload_json
      FROM orchestration_v2_pending_secret_requests AS pending
      CROSS JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = pending.thread_id
      CROSS JOIN orchestration_v2_projection_turn_items AS secret
        ON secret.turn_item_id = pending.turn_item_id
      WHERE thread.archived_at IS NULL AND thread.deleted_at IS NULL
      ORDER BY pending.updated_at, pending.turn_item_id
    `.pipe(
      // One damaged card must not hide the others.
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) => Effect.option(decodeTurnItemPayload(row.payload_json))),
      ),
      Effect.map((items) =>
        EffectArray.getSomes(items).flatMap((item) =>
          item.type === "secret_request" && item.secretStatus === "pending" ? [item] : [],
        ),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      Effect.withSpan("ProjectionStore.getOpenSecretRequests"),
    );

    const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            // Match the full projection's ownership scope, but fetch only the target
            // records. Transcript items and fork ancestors are never read here.
            const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT owned.payload_json FROM orchestration_v2_projection_provider_threads AS owned
            WHERE owned.provider_thread_id = ${target.providerThreadId}
              AND ${ownsProviderThread(threadId, "owned")}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
              target.attemptId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
              target.messageId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
            ]);
            const providerThread =
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
            const providerTurn =
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
            const attempt =
              attemptRows[0] === undefined
                ? undefined
                : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
            const message =
              messageRows[0] === undefined
                ? undefined
                : yield* decodeMessagePayload(messageRows[0].payload_json);
            let run: OrchestrationV2Run | undefined;
            if (target.messageId !== undefined && providerTurn !== undefined) {
              // The attempt names its run. Search the chat's runs only when that run has moved on
              // to another attempt, or the turn has none.
              const named =
                yield* sql<PayloadRow>`SELECT run.payload_json FROM orchestration_v2_projection_run_attempts AS attempt
            CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
            WHERE attempt.attempt_id = ${providerTurn.runAttemptId} AND run.thread_id = ${threadId}
              AND json_extract(run.payload_json, '$.activeAttemptId') IS attempt.attempt_id`;
              const rows =
                named.length > 0
                  ? named
                  : yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.activeAttemptId') IS ${providerTurn.runAttemptId}
            ORDER BY ordinal ASC LIMIT 1`;
              if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
            }
            return { providerThread, providerTurn, attempt, message, run };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
            const run =
              rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
            if (run === undefined)
              return { run, providerThread: undefined, providerTurn: undefined };
            const threadRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
            const turnIds =
              run.activeAttemptId === null
                ? []
                : yield* dispatchHistory.providerTurnIds(threadId, [run.activeAttemptId]);
            const turnRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_turns_1
          WHERE provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(turnIds)})) AND provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running' ORDER BY ordinal LIMIT 1`;
            return {
              run,
              providerThread:
                threadRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
              providerTurn:
                turnRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
      threadId,
      targetInstanceId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const sessionRows = yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `;
            const threadRows =
              targetInstanceId === undefined
                ? []
                : yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${thread.activeProviderThreadId}
             OR provider_thread_id = (
               SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
               WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                 AND provider_instance_id = ${targetInstanceId}
               ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
             )
          ORDER BY updated_at ASC, provider_thread_id ASC
        `;
            return {
              thread,
              providerSessions: yield* decodeRows(
                decodeProviderSessionPayload,
                threadId,
              )(sessionRows),
              providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
      threadId,
      requestId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const request = yield* getRuntimeRequest(threadId, requestId);
            if (request === undefined)
              return { request, node: undefined, item: undefined, session: undefined };
            const nodeRows =
              yield* sql<PayloadRow>`SELECT ${sql.literal(nodePayload)} AS payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
            const itemRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
            const sessionRows =
              request.responseCapability.type !== "live"
                ? []
                : yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
            return {
              request,
              node:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              item:
                itemRows[0] === undefined
                  ? undefined
                  : yield* decodeTurnItemPayload(itemRows[0].payload_json),
              session:
                sessionRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointContext: ProjectionStoreV2Shape["getCheckpointContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threads = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} LIMIT 1
          `;
            if (threads.length === 0) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            // Checkpoint diffs need no transcript or fork ancestry. Select just the
            // metadata columns so large run/checkpoint JSON payloads stay in SQLite.
            const [runs, checkpointScopes, checkpoints] = yield* Effect.all([
              sql`
              SELECT run_id AS id, ordinal, status
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
              ORDER BY ordinal ASC
            `,
              sql`
              SELECT scope_id AS id, run_id AS "runId", kind,
                json_extract(payload_json, '$.cwd') AS cwd
              FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId}
              ORDER BY ordinal_within_parent ASC, scope_id ASC
            `,
              sql`
              SELECT scope_id AS "scopeId", run_id AS "runId",
                app_run_ordinal AS "appRunOrdinal", status,
                json_extract(payload_json, '$.ref') AS ref
              FROM orchestration_v2_projection_checkpoints
              WHERE thread_id = ${threadId}
              ORDER BY scope_id ASC, ordinal_within_scope ASC
            `,
            ]);
            return yield* decodeCheckpointContext({ runs, checkpointScopes, checkpoints });
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getCheckpointCaptureContext: ProjectionStoreV2Shape["getCheckpointCaptureContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const runRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${target.runId}`;
            const run =
              runRows[0] === undefined
                ? undefined
                : yield* decodeRunPayload(runRows[0].payload_json);
            const [nodeRows, scopeRows, providerRows, readyRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT ${sql.literal(nodePayload)} AS payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND node_id = ${run?.rootNodeId ?? null}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
              sql<PayloadRow>`SELECT owned.payload_json FROM orchestration_v2_projection_provider_threads AS owned
            WHERE owned.provider_thread_id = ${run?.providerThreadId ?? null}
              AND ${ownsProviderThread(threadId, "owned")}`,
              sql<{
                readonly ordinal: number;
                readonly status: string;
                readonly ofRun: number;
              }>`SELECT ordinal_within_scope AS ordinal, status, run_id IS NOT NULL AS "ofRun"
            FROM orchestration_v2_projection_checkpoints
              INDEXED BY orchestration_v2_projection_checkpoints_scope_ordinal_idx
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}
              AND ordinal_within_scope IN (0, ${Math.max(0, (run?.ordinal ?? 0) - 1)}, ${run?.ordinal ?? 0})
              AND (status = 'ready' OR run_id IS NOT NULL)`,
            ]);
            return {
              run,
              rootNode:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              scope:
                scopeRows[0] === undefined
                  ? undefined
                  : yield* decodeCheckpointScopePayload(scopeRows[0].payload_json),
              providerThread:
                providerRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(providerRows[0].payload_json),
              readyCheckpointOrdinals: readyRows
                .filter(({ status }) => status === "ready")
                .map(({ ordinal }) => ordinal),
              runCheckpointOrdinals: readyRows
                .filter(({ ofRun }) => ofRun === 1)
                .map(({ ordinal }) => ordinal),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND json_extract(payload_json, '$.queueHeld') IS NOT 1)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`;
            return rows.length > 0;
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getReportedContextWindow: NonNullable<
      ProjectionStoreV2Shape["getReportedContextWindow"]
    > = (instanceId) =>
      sql<{ readonly max_tokens: number | null }>`
        SELECT json_extract(payload_json, '$.contextUsage.maxTokens') AS max_tokens
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_instance_id = ${instanceId}
          AND json_extract(payload_json, '$.contextUsage.maxTokens') > 0
        ORDER BY updated_at DESC
        LIMIT 1`.pipe(
        Effect.map((rows) => {
          const value = Number(rows[0]?.max_tokens);
          return Number.isFinite(value) && value > 0 ? value : undefined;
        }),
        Effect.orElseSucceed(() => undefined),
      );

    const hasMessages: ProjectionStoreV2Shape["hasMessages"] = (threadId) =>
      sql`SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId} LIMIT 1`.pipe(
        Effect.map((rows) => rows.length !== 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const hasStartedRunAfter: ProjectionStoreV2Shape["hasStartedRunAfter"] = (threadId, ordinal) =>
      sql`SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = ${threadId} AND run.ordinal > ${ordinal} AND run.status <> 'queued'
          AND EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
            WHERE item.thread_id = ${threadId} AND item.run_id = run.run_id AND item.type IN ('user_message','notification'))
        LIMIT 1`.pipe(
        Effect.map((rows) => rows.length !== 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getLatestProviderTurnOrdinal: ProjectionStoreV2Shape["getLatestProviderTurnOrdinal"] = (
      threadId,
      providerThreadId,
    ) =>
      sql<{ ordinal: number }>`SELECT ordinal FROM orchestration_v2_projection_provider_turns
        INDEXED BY orchestration_v2_projection_provider_turns_thread_ordinal_idx
        WHERE provider_thread_id = ${providerThreadId} AND thread_id = ${threadId}
        ORDER BY ordinal DESC LIMIT 1`.pipe(
        Effect.map((rows) => rows[0]?.ordinal ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
      sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
        Effect.mapError(controlReadError(threadId)),
      );

    const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
      sql<{ payload_json: string }>`SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined
            ? Effect.succeed(null)
            : decodeTurnItemPayload(rows[0].payload_json),
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    // The thread index doesn't cover type. Collect ask_user cards in the same walk as
    // html_render pages and captured MCP Apps, even in chats with no attachments.
    const readTurnAttachments = Effect.fnUntraced(function* (threadId: ThreadId) {
      const matches = yield* sql<{ id: string; bytes: number; card: string | null }>`
        SELECT turn_item_id AS id, octet_length(payload_json) AS bytes,
          CASE WHEN type = 'user_input_request' THEN payload_json END AS card
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND (
          (type = 'dynamic_tool'
            AND (payload_json LIKE '%htmlRender%' OR payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}))
          OR (type = 'user_input_request'
            AND (payload_json LIKE '%attachmentId%' OR payload_json LIKE '%attachmentsByQuestionId%'))
        )
      `;
      // Any tool output that quotes the marker matches, such as source code an agent read, so the
      // matches can total gigabytes. They are read in parts, and only the ids of each part are kept.
      const rows = matches.filter((row) => row.card === null);
      const attachmentIds: Array<string> = [];
      for (let start = 0, end = 0; start < rows.length; start = end) {
        let bytes = 0;
        while (
          end < rows.length &&
          end - start < 500 &&
          (end === start || bytes + rows[end]!.bytes <= ATTACHMENT_SCAN_BYTES)
        )
          bytes += rows[end++]!.bytes;
        const part = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE ${sql.in(
            "turn_item_id",
            rows.slice(start, end).map((row) => row.id),
          )}
        `;
        attachmentIds.push(
          ...threadHtmlRenderAttachmentIds(
            threadId,
            part.map((row) => {
              const item = parseEncodedPayload(row.payload_json);
              return {
                toolName: typeof item.toolName === "string" ? item.toolName : null,
                output: item.output,
              };
            }),
          ),
        );
      }
      return {
        renders: attachmentIds,
        cards: matches.flatMap(({ card }) => (card === null ? [] : [card])),
      };
    });

    const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = (threadId) =>
      NodeSqliteClient.readTogether([
        sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
    `,
        readTurnAttachments(threadId),
      ]).pipe(
        sql.withTransaction,
        NodeSqliteClient.readOnly,
        Effect.map(([messages, { renders, cards }]) => [
          ...new Set([
            ...messages.map((row) => row.id),
            ...renders,
            ...threadQuestionImageAttachmentIds(threadId, cards.map(parseEncodedPayload)),
          ]),
        ]),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    // Older turns can be linked from the attempt without pointing back to it.
    const readAttemptTurns = Effect.fnUntraced(function* (
      threadId: ThreadId,
      attemptId: RunAttemptId,
      attempts: readonly OrchestrationV2RunAttempt[],
    ) {
      const linked = attempts.find((attempt) => attempt.id === attemptId)?.providerTurnId;
      const ids = yield* dispatchHistory.providerTurnIds(threadId, [attemptId]);
      if (linked) ids.push(linked);
      if (!ids.length) return [];
      return yield* readProviderTurnRows(
        threadId,
        sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))
          AND (run_attempt_id = ${attemptId} OR provider_turn_id = ${linked ?? null})`,
        sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_turns_1`,
      ).pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
    });

    const getRunProviderRecords: ProjectionStoreV2Shape["getRunProviderRecords"] = (
      threadId,
      runId,
      nodeId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const { thread, runs, nodes, attempts } = yield* readCanonicalProjection(
              threadId,
              undefined,
              ["runs", "nodes", "attempts"],
              { runIds: [runId], nodeIds: [nodeId], attemptRunIds: [runId] },
            );
            const active = runs[0]?.activeAttemptId;
            const providerTurns =
              active == null ? [] : yield* readAttemptTurns(threadId, active, attempts);
            return { thread, runs, nodes, attempts, providerTurns };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    /**
     * The records behind `ProjectionRecordFilter.stopWork`. BigChatCommands.differential.test.ts
     * runs the same commands on these and on the whole chat; extend both together.
     */
    const readStopWorkIds = (
      threadId: ThreadId,
      stopWork: NonNullable<ProjectionRecordFilter["stopWork"]>,
      turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
      version: number | undefined,
    ) =>
      Effect.gen(function* () {
        const recent = yield* dispatchHistory.runIds(threadId, undefined, version);
        const restart = "effect:restart-continuation:";
        // Stop can reach a run through what continues it: a retry, a restart, an account move.
        const named = sql`named AS MATERIALIZED (
          SELECT run_id, ordinal, provider_thread_id,
            json_extract(payload_json, '$.userMessageId') AS message_id
          FROM orchestration_v2_projection_runs
            INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1
          WHERE thread_id = ${threadId} AND run_id IN (
            SELECT value FROM json_each(${encodeIdList(stopWork.runIds ?? [])})
            UNION SELECT run_id FROM orchestration_v2_projection_run_attempts
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_run_attempts_1
            WHERE attempt_id IN (SELECT value FROM json_each(${encodeIdList(stopWork.attemptIds ?? [])}))
          )
        ), reached AS MATERIALIZED (
          SELECT run_id, provider_thread_id, message_id FROM named
          UNION SELECT run_id, provider_thread_id, json_extract(payload_json, '$.userMessageId')
          FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          WHERE thread_id = ${threadId} AND ordinal > (SELECT MIN(ordinal) FROM named)
            AND COALESCE(
              json_extract(payload_json, '$.providerRetryContinuationOfRunId'),
              json_extract(payload_json, '$.restartContinuationOfRunId'),
              json_extract(payload_json, '$.delegatedLimitContinuationOfRunId')
            ) IS NOT NULL
        ), cohorts AS MATERIALIZED (
          SELECT run_id FROM reached
          UNION SELECT json_extract(message.payload_json, '$.delegatedCompletion.parentRunId')
          FROM reached
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = reached.message_id
        ), tasks AS MATERIALIZED (
          SELECT subagent_id, run_id FROM orchestration_v2_projection_subagents
            INDEXED BY orchestration_v2_projection_subagents_undelivered_idx
          WHERE thread_id = ${threadId} AND ${sql.literal(undeliveredSubagentSql)}
          UNION SELECT subagent_id, run_id FROM orchestration_v2_projection_subagents
            INDEXED BY orchestration_v2_projection_subagents_shell_live_idx
          WHERE thread_id = ${threadId} AND ${sql.literal(shellLiveChildSubagentSql())}
          UNION SELECT subagent_id, run_id FROM orchestration_v2_projection_subagents
            INDEXED BY orchestration_v2_projection_subagents_native_live_idx
          WHERE thread_id = ${threadId} AND origin = 'provider_native'
            AND status IN ('pending', 'running', 'waiting')
        )`;
        const runIds = [
          ...new Set([
            ...recent,
            ...turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
            ...(yield* sql<{ readonly run_id: string | null }>`
              WITH ${named}
              SELECT run_id FROM cohorts
              UNION SELECT run_id FROM tasks
              UNION SELECT run_id FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_delivery_idx
              WHERE thread_id = ${threadId} AND ${sql.literal(resultDeliveryRunSql)}
              UNION SELECT substr(effect_id, ${restart.length + 1}) FROM orchestration_v2_effect_outbox
                INDEXED BY orchestration_v2_effect_outbox_thread_status_idx
              WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
                AND substr(effect_id, 1, ${restart.length}) = ${restart}
            `).flatMap((row) => (row.run_id === null ? [] : [RunId.make(row.run_id)])),
          ]),
        ];
        const subagentIds = (yield* sql<{ readonly subagent_id: string }>`
          WITH ${named}
          SELECT subagent_id FROM tasks
          UNION SELECT value FROM json_each(${encodeIdList([
            ...(stopWork.subagentIds ?? []),
            ...turnItems.flatMap((item) => (item.type === "subagent" ? [item.subagentId] : [])),
          ])})
          UNION SELECT task.subagent_id FROM cohorts
            CROSS JOIN orchestration_v2_projection_subagents AS task
              INDEXED BY orchestration_v2_projection_subagents_run_idx ON task.run_id = cohorts.run_id
          -- A follow-up can move a task to a later run than its node's.
          UNION SELECT task.subagent_id FROM reached
            CROSS JOIN orchestration_v2_projection_nodes AS node
              INDEXED BY orchestration_v2_projection_nodes_thread_run_idx
              ON node.thread_id = ${threadId} AND node.run_id = reached.run_id
            CROSS JOIN orchestration_v2_projection_subagents AS task
              ON task.subagent_id = node.node_id
          -- One is enough to know the chat has subagents of its own to stop.
          UNION SELECT * FROM (
            SELECT subagent_id FROM orchestration_v2_projection_subagents
              INDEXED BY orchestration_v2_projection_subagents_thread_idx
            WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
            LIMIT 1
          )
        `).map((row) => NodeId.make(row.subagent_id));
        const turns = yield* sql<{
          readonly turn_id: ProviderTurnId;
          readonly thread_id: ProviderThreadId;
        }>`
          WITH ${named}
          SELECT turn.provider_turn_id AS turn_id, turn.provider_thread_id AS thread_id
          FROM json_each(${encodeIdList(runIds)}) AS wanted
          CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
            INDEXED BY orchestration_v2_projection_run_attempts_run_ordinal_idx
            ON attempt.run_id = wanted.value
          CROSS JOIN orchestration_v2_projection_provider_turns AS turn
            INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
            ON turn.run_attempt_id = attempt.attempt_id AND turn.thread_id = ${threadId}
          UNION SELECT provider_turn_id, provider_thread_id
          FROM orchestration_v2_projection_provider_turns
            INDEXED BY sqlite_autoindex_orchestration_v2_projection_provider_turns_1
          WHERE thread_id = ${threadId} AND provider_turn_id IN (
            SELECT value FROM json_each(${encodeIdList(
              turnItems.flatMap((item) =>
                item.providerTurnId == null ? [] : [item.providerTurnId],
              ),
            )})
            -- Background work that outlived its run is stopped at its session's latest turn.
            UNION SELECT (
              SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_thread_ordinal_idx
              WHERE provider_thread_id = reached.provider_thread_id AND thread_id = ${threadId}
              ORDER BY ordinal DESC LIMIT 1
            ) FROM reached
          )
        `;
        const providerThreadIds = (yield* sql<{ readonly provider_thread_id: string | null }>`
          SELECT provider_thread_id FROM orchestration_v2_projection_runs
          WHERE run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
          UNION SELECT value FROM json_each(${encodeIdList([
            ...turns.map((row) => row.thread_id),
            ...turnItems.flatMap((item) =>
              item.providerThreadId == null ? [] : [item.providerThreadId],
            ),
          ])})
          -- Few sessions of the whole server have work left; the read keeps this chat's.
          UNION SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
            INDEXED BY orchestration_v2_projection_provider_threads_recovery_idx
          WHERE (${sql.literal(pendingProviderThreadSql())})
            AND CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END
        `).flatMap((row) =>
          row.provider_thread_id === null ? [] : [ProviderThreadId.make(row.provider_thread_id)],
        );
        return {
          runIds,
          attemptRunIds: runIds,
          subagentIds,
          providerTurnIds: turns.map((row) => row.turn_id),
          providerThreadIds,
        } satisfies ProjectionRecordFilter;
      });

    // The selection needs ids in order, even for omitted items. Keep the large
    // bodies off this path until the selector actually considers their text.
    // Keep the kinds in sync with handoffMessage, including rows whose body
    // determines whether to omit them or to report pending work.
    const withHandoffItems: NonNullable<ProjectionStoreV2Shape["withHandoffItems"]> = (
      threadId,
      runIds,
      use,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Returning arrays avoids allocating a dictionary per item in the SQLite binding.
            const values = yield* sql`
              SELECT turn_item_id, run_id, provider_thread_id, type, status,
                CASE WHEN type='user_message' THEN
                  json_extract(payload_json, '$.createdBy') <> 'user'
                  OR json_extract(payload_json, '$.scheduledTaskId') IS NOT NULL END AS automated,
                CASE WHEN type='file_change' THEN json_extract(payload_json, '$.fileName') END AS file_name,
                CASE WHEN type IN ('notification','web_search','subagent')
                  OR (type IN ('assistant_message','proposed_plan') AND status='cancelled')
                  OR (type IN ('command_execution','dynamic_tool') AND status IN ('running','pending','waiting'))
                  THEN payload_json END AS payload_json
              FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
              WHERE thread_id = ${threadId}
                AND (run_id IN (SELECT value FROM json_each(${encodeNullableIds(runIds)}))
                  OR (run_id IS NULL AND ${runIds.includes(null) ? 1 : 0}))
                AND (type <> 'file_change' OR json_type(payload_json, '$.linkedEdit') IS NULL)
                AND type IN ('user_message','notification','assistant_message','proposed_plan','command_execution',
                  'error','run_interrupt_result','file_change','dynamic_tool','web_search','subagent')
              ORDER BY ordinal, turn_item_id
            `.values;
            const rows = values.map(
              ([id, runId, providerThreadId, type, status, automated, fileName, payload]) =>
                ({
                  id,
                  runId,
                  providerThreadId,
                  type,
                  status,
                  automated,
                  fileName,
                  payload,
                }) as HandoffRow,
            );
            return yield* NodeSqliteClient.direct(
              sql,
              (db) =>
                use(rows, (row) => {
                  const json =
                    row.payload ??
                    db.get<PayloadRow>(
                      "SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ? AND thread_id = ?",
                      row.id,
                      threadId,
                    )!.payload_json;
                  return decodeHandoffItem(json);
                }),
              identity,
            );
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (
      threadId,
      fields,
      filter,
    ) =>
      Effect.flatMap(Effect.serviceOption(sql.transactionService), (outer) =>
        sql.withTransaction(
          Effect.gen(function* () {
            if (filter?.rollback) {
              const { checkpointId, phase } = filter.rollback;
              const checkpoints = yield* sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_checkpoints
                WHERE thread_id = ${threadId} AND checkpoint_id = ${checkpointId}
              `.pipe(Effect.flatMap(decodeRows(decodeCheckpointPayload, threadId)));
              const target = checkpoints[0];
              if (target && phase === "execute") {
                // A baseline may stand for an earlier run. Execution resolves it from the runs.
                const later = yield* sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_checkpoints
                  WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}
                    AND checkpoint_id <> ${checkpointId}
                    ${target.appRunOrdinal === null ? sql`` : sql`AND COALESCE(app_run_ordinal, ordinal_within_scope) > ${target.appRunOrdinal}`}
                  ORDER BY ordinal_within_scope
                `.pipe(Effect.flatMap(decodeRows(decodeCheckpointPayload, threadId)));
                for (const checkpoint of later) checkpoints.push(checkpoint);
                // A baseline can stand after an earlier one that is undone too.
                checkpoints.sort((a, b) => a.ordinalWithinScope - b.ordinalWithinScope);
              }
              const remaining = fields.filter((field) => field !== "checkpoints");
              if (!remaining.length) {
                const base = yield* readCanonicalProjection(threadId, undefined, remaining);
                return { ...base, checkpoints };
              }
              // Adapters count native turns, including those before the checkpoint. Multiple
              // sessions can each need an earlier answer, so keep their full history as well.
              const base = yield* readCanonicalProjection(
                threadId,
                undefined,
                remaining.filter((field) => field !== "runs" && field !== "attempts"),
              );
              const only = base.providerThreads[0];
              const ordinal = target?.appRunOrdinal;
              let ids: RunId[] | undefined;
              if (
                ordinal != null &&
                base.providerThreads.length === 1 &&
                only &&
                fields.some((field) => field === "providerTurns") &&
                base.providerTurns.every((turn) => turn.providerThreadId === only.id)
              ) {
                const rows = yield* sql<{
                  run_id: RunId;
                  ordinal: number;
                  status: string;
                  provider_thread_id: string | null;
                }>`
                  SELECT run_id, ordinal, status, provider_thread_id
                  FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND (ordinal >= ${ordinal} OR status IN ('queued', 'rolled_back'))
                `;
                // A completed answer stops the backwards search. Keep queued runs for
                // rollbackScope and prior undos to exclude their turns from the adapter's count.
                if (
                  rows.some(
                    (row) =>
                      row.ordinal === ordinal &&
                      row.status === "completed" &&
                      row.provider_thread_id === only.id,
                  )
                )
                  ids = rows.map((row) => row.run_id);
              }
              const { runs, attempts } = yield* readCanonicalProjection(
                threadId,
                undefined,
                fields.filter((field) => field === "runs" || field === "attempts"),
                ids === undefined ? undefined : { attemptRunIds: ids, runIds: ids },
              );
              return { ...base, checkpoints, runs, attempts };
            }
            if (filter?.forkSource) {
              const point = filter.forkSource;
              const checkpoints =
                point.type === "checkpoint"
                  ? yield* sql<PayloadRow>`
                    SELECT payload_json FROM orchestration_v2_projection_checkpoints
                    WHERE thread_id = ${threadId} AND checkpoint_id = ${point.checkpointId}
                  `.pipe(Effect.flatMap(decodeRows(decodeCheckpointPayload, threadId)))
                  : [];
              // Match latestStableRun. A newer completed run can still lack a checkpoint.
              const runId =
                point.type === "run"
                  ? point.runId
                  : point.type === "checkpoint"
                    ? checkpoints[0]?.runId
                    : (yield* sql<{ readonly run_id: RunId }>`
                    SELECT run_id FROM orchestration_v2_projection_runs
                      INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
                    WHERE thread_id = ${threadId} AND status = 'completed'
                      AND json_extract(payload_json, '$.checkpointId') IS NOT NULL
                    ORDER BY ordinal DESC LIMIT 1
                  `)[0]?.run_id;
              const runIds = runId == null ? [] : [runId];
              const source = yield* readCanonicalProjection(
                threadId,
                undefined,
                fields.filter((field) => field !== "providerTurns" && field !== "checkpoints"),
                { runIds, attemptRunIds: runIds, providerThreadRunIds: runIds },
              );
              const active = source.runs[0]?.activeAttemptId;
              const providerTurns =
                active == null ? [] : yield* readAttemptTurns(threadId, active, source.attempts);
              return { ...source, checkpoints, providerTurns };
            }
            if (filter?.recentRunLimit !== undefined) {
              const rows = yield* sql<{ run_id: RunId; total: number }>`
                WITH recent AS (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} ORDER BY ordinal DESC LIMIT ${Math.max(1, filter.recentRunLimit)}
                ), wanted AS (
                  SELECT run_id FROM recent
                  UNION ALL
                  SELECT run_id FROM orchestration_v2_projection_runs
                    INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                  WHERE thread_id = ${threadId} AND status IN ('preparing','starting','running','waiting')
                )
                SELECT run_id, (SELECT COUNT(*) FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}) AS total FROM wanted
              `;
              const records = yield* readCanonicalProjection(threadId, undefined, fields, {
                ...filter,
                runIds: rows.map((row) => row.run_id),
              });
              return { ...records, totalRunCount: rows[0]?.total ?? 0 };
            }
            if (filter?.pendingRuntimeRequestControls) {
              const rows = yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_runtime_requests
                  INDEXED BY orchestration_v2_projection_requests_recovery_idx
                WHERE thread_id = ${threadId} AND status = 'pending'
                ORDER BY created_at ASC, runtime_request_id ASC
              `;
              const runtimeRequests = yield* decodeRows(
                decodeRuntimeRequestPayload,
                threadId,
              )(rows);
              const requestNodeIds = [...new Set(runtimeRequests.map((request) => request.nodeId))];
              const records = yield* readCanonicalProjection(
                threadId,
                undefined,
                fields.filter((field) => field !== "runtimeRequests"),
                {
                  ...filter,
                  pendingRuntimeRequestsOnly: true,
                  nodeIds: requestNodeIds,
                  turnItemNodeIds: requestNodeIds,
                },
              );
              return { ...records, runtimeRequests };
            }
            if (filter?.messageDelivery) {
              const { messageId, parentRunId, taskIds } = filter.messageDelivery;
              const wants = (field: ProjectionRecordField) => fields.some((name) => name === field);
              const { messages } = yield* readCanonicalProjection(
                threadId,
                undefined,
                ["messages"],
                {
                  messageIds: messageId === undefined ? [] : [messageId],
                  unorderedMessages: true,
                },
              );
              const message = messages[0];
              const spawnedBy = parentRunId ?? message?.delegatedCompletion?.parentRunId;
              const { runs } = yield* readCanonicalProjection(threadId, undefined, ["runs"], {
                runIds: [spawnedBy, message?.runId].flatMap((id) => (id ? [id] : [])),
              });
              const carriedBy = runs.find((run) => run.id === message?.runId);
              const base = yield* readCanonicalProjection(
                threadId,
                undefined,
                fields.filter(
                  (field) => !["messages", "runs", "providerTurns", "subagents"].includes(field),
                ),
                {
                  ...filter,
                  nodeIds: carriedBy?.rootNodeId == null ? [] : [carriedBy.rootNodeId],
                  attemptRunIds: carriedBy === undefined ? [] : [carriedBy.id],
                },
              );
              const { providerTurns } = !wants("providerTurns")
                ? base
                : yield* readCanonicalProjection(threadId, undefined, ["providerTurns"], {
                    providerTurnAttemptIds: runs.flatMap((run) =>
                      run.activeAttemptId === null ? [] : [run.activeAttemptId],
                    ),
                  });
              const named =
                taskIds ??
                runs.find((run) => run.id === spawnedBy)?.delegatedCompletion?.delivery?.taskIds;
              const subagents = !wants("subagents")
                ? []
                : yield* sql<PayloadRow>`
                    SELECT task.payload_json FROM (
                      SELECT subagent_id FROM orchestration_v2_projection_subagents
                        INDEXED BY orchestration_v2_projection_subagents_run_idx
                      WHERE run_id = ${spawnedBy ?? null}
                      UNION SELECT value FROM json_each(${encodeIdList(named ?? [])})
                    ) AS wanted
                    CROSS JOIN orchestration_v2_projection_subagents AS task
                      ON task.subagent_id = wanted.subagent_id
                    WHERE task.thread_id = ${threadId}
                    ORDER BY task.started_at ASC, task.subagent_id ASC`.pipe(
                    Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)),
                  );
              return { ...base, messages, runs, providerTurns, subagents };
            }
            if (filter?.stopWork) {
              const { stopWork, ...others } = filter;
              const base = yield* readCanonicalProjection(
                threadId,
                undefined,
                fields.filter(
                  (field) =>
                    !["runs", "attempts", "subagents", "providerThreads", "providerTurns"].includes(
                      field,
                    ),
                ),
                others,
              );
              const version = Option.isNone(outer) ? yield* dispatchHistory.dataVersion : undefined;
              const records = yield* readStopWorkIds(threadId, stopWork, base.turnItems, version);
              const work = yield* readCanonicalProjection(
                threadId,
                undefined,
                fields.filter((field) =>
                  ["runs", "attempts", "subagents", "providerThreads", "providerTurns"].includes(
                    field,
                  ),
                ),
                records,
              );
              return {
                ...base,
                runs: work.runs,
                attempts: work.attempts,
                subagents: work.subagents,
                providerThreads: work.providerThreads,
                providerTurns: work.providerTurns,
              };
            }
            if (!filter?.queuedControls)
              return yield* readCanonicalProjection(threadId, undefined, fields, filter);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs ${filter.runIds ? sql`INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1` : sql`INDEXED BY orchestration_v2_projection_runs_thread_status_idx`}
          WHERE thread_id = ${threadId} AND status = 'queued'
            ${filter.runIds ? sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.runIds)}))` : sql``}
          ORDER BY ordinal
        `;
            const runs = yield* decodeRows(decodeRunPayload, threadId)(rows);
            const scoped = queueFilter(runs, filter);
            if (
              fields.some((field) => field === "turnItems") &&
              scoped.turnItemTypes?.length &&
              scoped.turnItemMessageIds.length
            ) {
              const version = Option.isNone(outer) ? yield* dispatchHistory.dataVersion : undefined;
              scoped.turnItemMessageIds = yield* Effect.filter(scoped.turnItemMessageIds, (id) =>
                dispatchHistory.mayHaveUserItem(threadId, id, version),
              );
            }
            const records = yield* readCanonicalProjection(
              threadId,
              undefined,
              fields.filter((field) => field !== "runs"),
              scoped,
            );
            return { ...records, runs };
          }),
        ),
      ).pipe(
        // Transfers, recovery and waits for old turns can visit years of history.
        // Keep the small control reads and the writer's dispatch hints on their usual path.
        (read) =>
          (filter === undefined &&
            fields.some((field) =>
              ["runs", "subagents", "providerTurns", "messages", "turnItems"].includes(field),
            )) ||
          // An account move selects only live nodes but still reads every provider turn.
          (filter?.liveNodesOnly && fields.some((field) => field === "providerTurns")) ||
          filter?.recoveryRuns !== undefined ||
          filter?.closing === "delete" ||
          filter?.rollback ||
          (filter?.runsFrom !== undefined && filter.runsFrom !== "latest")
            ? NodeSqliteClient.readOnly(read)
            : read,
        Effect.map(
          (projection) =>
            Object.fromEntries([
              ["thread", projection.thread],
              ...("totalRunCount" in projection
                ? [["totalRunCount", projection.totalRunCount]]
                : []),
              ...fields.map((field) => [field, projection[field]]),
            ]) as ProjectionRecords<(typeof fields)[number]>,
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    // Provider selection considers root provider threads. An explicitly referenced
    // provider thread can also belong to this chat through its node or subagent.
    const dispatchProviderThreads = (threadId: ThreadId, ids: readonly ProviderThreadId[]) =>
      sql<PayloadRow>`SELECT owned.payload_json FROM (
        SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
          WHERE thread_id = ${threadId} AND owner_node_id IS NULL
        UNION SELECT value FROM json_each(${encodeIdList(ids)})
      ) wanted CROSS JOIN orchestration_v2_projection_provider_threads owned ON owned.provider_thread_id = wanted.provider_thread_id
      WHERE ${ownsProviderThread(threadId, "owned")}
      ORDER BY COALESCE(owned.first_run_ordinal, 0), owned.provider_thread_id`.pipe(
        Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)),
      );

    const getMessageDispatchProjection = (
      threadId: ThreadId,
      input: MessageDispatchRead,
      onReader = input.needsRunHistory,
    ): Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> =>
      Effect.flatMap(Effect.serviceOption(sql.transactionService), (outer) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const base = yield* readCanonicalProjection(
              threadId,
              undefined,
              input.followupTaskId
                ? []
                : input.resumeQueue
                  ? ["providerSessions"]
                  : ["providerSessions", "contextTransfers"],
              { pendingIncomingTransfersOnly: true },
            );
            const nativeId = base.thread.activeProviderThreadId;
            let providerThreads =
              input.resumeQueue || input.followupTaskId
                ? []
                : yield* dispatchProviderThreads(threadId, nativeId ? [nativeId] : []);
            const activeProvider = providerThreads.find(
              (row) => row.id === base.thread.activeProviderThreadId,
            );
            // Handoffs summarize a range of previous runs. Recovery commands compare
            // historical attempts, failures and ownership. Their run metadata is input.
            let fullRunHistory =
              input.needsRunHistory ||
              base.contextTransfers.length > 0 ||
              // An orphaned chat needs its complete transcript even on the same provider.
              (!input.resumeQueue &&
                !input.followupTaskId &&
                activeProvider?.providerInstanceId !==
                  (input.instanceId ?? base.thread.modelSelection.instanceId));
            // A provider switch can be discovered only after reading the thread. End the
            // writer transaction and repeat the whole decision on one reader snapshot.
            // An empty chat also has no provider, but has no history to move.
            const standaloneWriter = !onReader && Option.isNone(outer);
            if (
              standaloneWriter &&
              fullRunHistory &&
              (yield* sql`SELECT 1 FROM orchestration_v2_projection_runs
                 WHERE thread_id = ${threadId} LIMIT 1`).length > 0
            )
              return undefined;
            // A reader's data_version is unrelated to the writer's dispatch caches.
            const version =
              standaloneWriter && !fullRunHistory ? yield* dispatchHistory.dataVersion : undefined;
            // A result's send also decides by the runs with a delivery under way, and by the run
            // its message is already on when an earlier steer was refused.
            const deliveryRunIds =
              input.resultDeliveryOf === undefined
                ? []
                : (yield* sql<{ run_id: RunId | null }>`
                    SELECT run_id FROM orchestration_v2_projection_runs
                      INDEXED BY orchestration_v2_projection_runs_delivery_idx
                    WHERE thread_id = ${threadId} AND ${sql.literal(resultDeliveryRunSql)}
                    UNION SELECT run_id FROM orchestration_v2_projection_messages
                    WHERE message_id = ${input.messageId ?? null} AND thread_id = ${threadId}
                    UNION SELECT ${input.resultDeliveryOf}`).flatMap((row) =>
                    row.run_id === null ? [] : [row.run_id],
                  );
            const runIds = fullRunHistory
              ? undefined
              : [
                  ...new Set([
                    ...(yield* dispatchHistory.runIds(threadId, input.targetRunId, version)),
                    ...deliveryRunIds,
                  ]),
                ];
            let { runs } = yield* readCanonicalProjection(
              threadId,
              undefined,
              ["runs"],
              runIds === undefined ? undefined : { runIds },
            );
            if (input.followupTaskId) {
              const subagents =
                yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_subagents
                WHERE subagent_id = ${input.followupTaskId} AND thread_id = ${threadId}`.pipe(
                  Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)),
                );
              const owner =
                runs.findLast(
                  (run) => activeRunStatuses.has(run.status) && run.status !== "queued",
                ) ?? latestExecutedRun(runs);
              if (!owner || !owner.activeAttemptId) return { ...base, runs, subagents };
              const { attempts } = yield* readCanonicalProjection(
                threadId,
                undefined,
                ["attempts"],
                { attemptRunIds: [owner.id] },
              );
              const providerTurns = yield* readAttemptTurns(
                threadId,
                owner.activeAttemptId,
                attempts,
              );
              return { ...base, runs, subagents, attempts, providerTurns };
            }
            if (input.resumeQueue) {
              const failed = latestExecutedRun(runs);
              const failures =
                failed?.status !== "failed"
                  ? []
                  : (yield* readCanonicalProjection(threadId, undefined, ["turnItems"], {
                      turnItemTypes: ["error"],
                      turnItemStatuses: ["failed"],
                      turnItemRunId: failed.id,
                    })).turnItems;
              return { ...base, runs, turnItems: failures };
            }
            if (input.queuedStart && !fullRunHistory) {
              const previous = runs.findLast((run) =>
                ["completed", "failed", "interrupted"].includes(run.status),
              );
              if (
                previous &&
                runs.some(
                  (run) =>
                    run.status === "queued" &&
                    run.providerInstanceId !== previous.providerInstanceId,
                )
              ) {
                if (standaloneWriter) return undefined;
                fullRunHistory = true;
                runs = (yield* readCanonicalProjection(threadId, undefined, ["runs"])).runs;
              }
            }
            const active = runs.filter(
              (run) => activeRunStatuses.has(run.status) || run.id === input.targetRunId,
            );
            const controls = fullRunHistory ? runs : active;
            if (fullRunHistory) {
              providerThreads = (yield* readCanonicalProjection(threadId, undefined, [
                "providerThreads",
              ])).providerThreads;
            } else {
              const required = active.flatMap((run) =>
                run.providerThreadId === null ? [] : [run.providerThreadId],
              );
              if (required.some((id) => !providerThreads.some((row) => row.id === id)))
                providerThreads = yield* dispatchProviderThreads(
                  threadId,
                  nativeId ? [...required, nativeId] : required,
                );
            }
            const latestCandidate = runs.reduce<OrchestrationV2Run | undefined>(
              (latest, run) =>
                run.status !== "rolled_back" &&
                run.status !== "queued" &&
                (latest === undefined || runRanAfter(run, latest))
                  ? run
                  : latest,
              undefined,
            );
            const itemRunIds = [
              ...new Set([
                ...active.map((run) => run.id),
                ...(latestCandidate ? [latestCandidate.id] : []),
              ]),
            ];
            const attemptIds = [
              ...new Set(
                [...controls, ...runs.filter((run) => deliveryRunIds.includes(run.id))].map(
                  (run) => run.activeAttemptId,
                ),
              ),
            ];
            const turnFilter = fullRunHistory
              ? {}
              : {
                  providerTurnAttemptIds: attemptIds,
                  providerTurnIds: yield* dispatchHistory.providerTurnIds(threadId, attemptIds),
                };
            const details = yield* readCanonicalProjection(
              threadId,
              undefined,
              [
                "messages",
                "nodes",
                "attempts",
                "providerTurns",
                "runtimeRequests",
                "turnItems",
                ...(input.needsRunHistory ? ["subagents" as const] : []),
              ],
              {
                ...(input.pendingHistoryEdits
                  ? {}
                  : {
                      messageIds: [
                        ...new Set([
                          ...(input.messageId === undefined ? [] : [input.messageId]),
                          ...active.map((run) => run.userMessageId),
                        ]),
                      ],
                    }),
                messageRoles: ["user"],
                unorderedMessages: true,
                nodeIds: active.flatMap((run) => (run.rootNodeId === null ? [] : [run.rootNodeId])),
                attemptRunIds: controls.map((run) => run.id),
                ...turnFilter,
                pendingRuntimeRequestsOnly: true,
                turnItemRunIds: itemRunIds,
                turnItemTypes: ["user_message"],
              },
            );
            const messages = [...details.messages];
            // Results are told from the subagents their delivery names, whichever turn spawned them.
            const told = input.queuedStart
              ? messages.flatMap((message) => message.delegatedCompletion ?? [])
              : [];
            const delivered = runs.find((run) => run.id === input.resultDeliveryOf)
              ?.delegatedCompletion?.delivery?.taskIds;
            const toldTaskIds = [...told.flatMap(({ taskIds }) => taskIds), ...(delivered ?? [])];
            const subagents =
              input.needsRunHistory || toldTaskIds.length === 0
                ? details.subagents
                : (yield* readCanonicalProjection(threadId, undefined, ["subagents"], {
                    subagentIds: [
                      ...toldTaskIds.map((id) => NodeId.make(id)),
                      // Their row counts them against all that turn started: "2 of 3 finished".
                      ...(yield* sql<{ readonly subagent_id: string }>`
                        SELECT subagent_id FROM orchestration_v2_projection_subagents
                          INDEXED BY orchestration_v2_projection_subagents_run_idx
                        WHERE run_id IN (SELECT value FROM json_each(${encodeIdList([
                          ...told.map(({ parentRunId }) => parentRunId),
                          ...(delivered === undefined || input.resultDeliveryOf === undefined
                            ? []
                            : [input.resultDeliveryOf]),
                        ])}))
                      `).map((row) => NodeId.make(row.subagent_id)),
                    ],
                  })).subagents;
            // One ordinary user message disproves maintenance-only history. Read
            // further only when the newest prompts are all /compact or /logout.
            if (
              input.checkMaintenanceHistory &&
              !input.pendingHistoryEdits &&
              messages.every(isNativeMaintenanceCommand)
            ) {
              let before: { updated_at: string; message_id: string } | undefined;
              for (;;) {
                const rows: ReadonlyArray<PayloadRow & { updated_at: string; message_id: string }> =
                  yield* sql<PayloadRow & { updated_at: string; message_id: string }>`
              SELECT payload_json, updated_at, message_id FROM orchestration_v2_projection_messages
                INDEXED BY orchestration_v2_projection_messages_latest_user_idx
              WHERE thread_id = ${threadId} AND role = 'user'
                ${before ? sql`AND (updated_at, message_id) < (${before.updated_at}, ${before.message_id})` : sql``}
              ORDER BY updated_at DESC, message_id DESC LIMIT 8
            `;
                let witness: OrchestrationV2ConversationMessage | undefined;
                for (const row of rows) {
                  const message = yield* decodeMessagePayload(row.payload_json);
                  if (messages.length === 0) messages.push(message);
                  if (!isNativeMaintenanceCommand(message)) {
                    witness = message;
                    break;
                  }
                }
                if (witness !== undefined && !messages.some((row) => row.id === witness.id))
                  messages.push(witness);
                if (witness !== undefined || rows.length < 8) break;
                before = rows[rows.length - 1]!;
              }
            }
            let turnItems = details.turnItems;
            let decisionRuns = runs;
            // An unseen latest run (a compact, cancelled queue entry or wake) may
            // put the visible model boundary earlier. Preserve the existing ordering
            // across legacy item IDs, rollbacks and reordered queued runs.
            if (input.pendingHistoryEdits) {
              turnItems = (yield* readCanonicalProjection(threadId, undefined, ["turnItems"], {
                turnItemTypes: ["user_message"],
              })).turnItems;
            } else if (
              latestCandidate &&
              latestCandidate.contextHandoffId === null &&
              !turnItems.some((item) => item.runId === latestCandidate.id && isShownRunItem(item))
            ) {
              // A /compact or a wake can hide the latest user row. Walk run
              // metadata in execution order and stop at the first displayed run.
              // Probe only that run's rows, even for noncanonical imported IDs.
              const id = yield* dispatchHistory.latestShownRun(threadId, runIds, version);
              if (id) {
                const witness = yield* readCanonicalProjection(
                  threadId,
                  undefined,
                  decisionRuns.some((run) => run.id === id) ? ["turnItems"] : ["turnItems", "runs"],
                  {
                    runIds: [id],
                    turnItemRunId: id,
                    turnItemTypes: ["user_message", "notification"],
                  },
                );
                if (witness.runs.length)
                  decisionRuns = [...decisionRuns, ...witness.runs].sort(
                    (a, b) => a.ordinal - b.ordinal,
                  );
                turnItems = [
                  ...turnItems.filter((item) => item.runId !== id),
                  ...witness.turnItems,
                ];
              }
            }
            if (
              !input.pendingHistoryEdits &&
              input.messageId !== undefined &&
              (active.length > 0 ||
                runs.some(
                  (run) =>
                    run.workspacePreparation?.type === "worktree" &&
                    (run.status === "interrupted" || run.status === "failed"),
                ))
            ) {
              // A replayed mailbox message can have a legacy item ID or an item
              // attached to an older run. Queueing moves its first user row.
              const possible = yield* dispatchHistory.mayHaveUserItem(
                threadId,
                input.messageId,
                version,
              );
              const prior = !possible
                ? []
                : yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_turn_items INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
            WHERE thread_id = ${threadId} AND type = 'user_message' AND json_extract(payload_json, '$.messageId') = ${input.messageId}
            ORDER BY ordinal, turn_item_id LIMIT 1
          `;
              if (prior[0]) {
                const item = yield* decodeTurnItemPayload(prior[0].payload_json);
                turnItems = [item, ...turnItems.filter((other) => other.id !== item.id)];
              }
            }
            if (
              input.needsRunHistory ||
              input.queuedStart ||
              input.resultDeliveryOf !== undefined
            ) {
              const failureRunIds = [latestExecutedRun(runs), latestUnheldRun(runs)].flatMap(
                (run) => (run?.status === "failed" ? [run.id] : []),
              );
              const failures = (yield* readCanonicalProjection(threadId, undefined, ["turnItems"], {
                turnItemTypes: ["error"],
                turnItemStatuses: ["failed"],
                ...(input.pendingHistoryEdits ? {} : { turnItemRunIds: failureRunIds }),
              })).turnItems;
              turnItems = [...turnItems, ...failures].sort(
                (a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
              );
            }
            return {
              ...base,
              providerThreads,
              checkpointScopes: input.queuedStart
                ? (yield* readCanonicalProjection(threadId, undefined, ["checkpointScopes"], {
                    checkpointScopeIds: details.nodes.flatMap((node) =>
                      node.checkpointScopeId === null ? [] : [node.checkpointScopeId],
                    ),
                  })).checkpointScopes
                : [],
              nodes: details.nodes,
              attempts: details.attempts,
              providerTurns: details.providerTurns,
              runtimeRequests: details.runtimeRequests,
              subagents,
              messages,
              runs: decisionRuns,
              turnItems,
            };
          }),
        ),
      ).pipe(
        (read) => (onReader ? NodeSqliteClient.readOnly(read) : read),
        Effect.mapError(controlReadError(threadId)),
        Effect.flatMap((projection) =>
          projection !== undefined
            ? Effect.succeed(projection)
            : getMessageDispatchProjection(threadId, input, true),
        ),
      );

    const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId, view) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const projection = yield* readProjection(threadId, new Set(), undefined, view);
            const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
          `;
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
              projection,
            };
          }),
        )
        .pipe(
          // Opening a chat reads off the event loop, so it neither waits behind
          // nor stalls streaming writes.
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    // Only the timeline index is assembled across fork ancestry. Payloads are read
    // after page selection, so history and MCP pages hydrate only the requested rows.
    type TimelineIndexItem = Pick<
      OrchestrationV2TurnItem,
      "id" | "threadId" | "runId" | "nodeId" | "type"
    > & {
      readonly ordinal?: number;
      readonly inputIntent?: Extract<
        OrchestrationV2TurnItem,
        { type: "user_message" }
      >["inputIntent"];
      readonly createdBy?: "user" | "agent" | "system";
      readonly messageId?: MessageId;
    };
    type TimelineIndexRow = {
      readonly sourceThreadId: ThreadId;
      readonly sourceItemId: TurnItemId;
      readonly payloadBytes?: number;
      readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
      readonly item: TimelineIndexItem;
      readonly synthetic?: OrchestrationV2TurnItem;
    };
    type IndexedHistoryRow = TimelineIndexRow & {
      readonly position: number;
      readonly canonicalPosition: number;
      readonly startsTurn?: boolean;
    };
    // SQLite orders TEXT columns by BINARY (UTF-8 byte order). JS `<` compares UTF-16
    // code units, which reverses U+E000..U+FFFF relative to U+10000+ surrogate pairs.
    const compareSqliteBinary = (left: string, right: string): number => {
      if (left === right) return 0;
      const minLen = Math.min(left.length, right.length);
      let i = 0;
      while (i < minLen && left.charCodeAt(i) === right.charCodeAt(i)) {
        i++;
      }
      if (i === minLen) return left.length - right.length;
      const leftUnit = left.charCodeAt(i);
      const rightUnit = right.charCodeAt(i);
      if (
        leftUnit < 0xd800 &&
        rightUnit < 0xd800 &&
        (i === 0 || left.charCodeAt(i - 1) < 0xd800 || left.charCodeAt(i - 1) > 0xdbff)
      ) {
        return leftUnit - rightUnit;
      }
      return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
    };
    const compareTimelineCursor = (
      left: { readonly ordinal: number; readonly turn_item_id: string },
      right: { readonly ordinal: number; readonly turn_item_id: string },
    ) =>
      left.ordinal !== right.ordinal
        ? left.ordinal - right.ordinal
        : compareSqliteBinary(left.turn_item_id, right.turn_item_id);
    const readHiddenTimelineItems = (threadId: ThreadId, inheritedRuns?: Statement.Fragment) =>
      Effect.gen(function* () {
        // A fork uses the runs at its source point, regardless of later cancellations
        // and undos. Superseded interrupts are hidden in both kinds of history.
        const [runs, attempts] = yield* NodeSqliteClient.readTogether([
          inheritedRuns
            ? Effect.succeed([])
            : sql<{
                readonly run_id: RunId;
                readonly status: "rolled_back" | "cancelled";
                readonly retain_queued_message: number;
              }>`
          SELECT run_id, status, COALESCE(json_extract(payload_json, '$.retainQueuedMessage'), 0)
            AS retain_queued_message
          FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE thread_id = ${threadId} AND status IN ('rolled_back', 'cancelled')
        `,
          sql<{ readonly run_id: RunId; readonly root_node_id: NodeId }>`
          SELECT run_id, root_node_id FROM orchestration_v2_projection_run_attempts
            INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
          WHERE thread_id = ${threadId} AND status = 'superseded'
            ${inheritedRuns ?? sql``}
        `,
        ]);
        const rolledBackRunIds = new Set<string>(
          runs.filter((run) => run.status === "rolled_back").map((run) => run.run_id),
        );
        const unretainedCancelledRunIds = new Set<string>(
          runs
            .filter((run) => run.status === "cancelled" && run.retain_queued_message !== 1)
            .map((run) => run.run_id),
        );
        const supersededRoots = new Map<string, Set<string>>();
        for (const attempt of attempts) {
          let roots = supersededRoots.get(attempt.run_id);
          if (roots === undefined) supersededRoots.set(attempt.run_id, (roots = new Set()));
          roots.add(attempt.root_node_id);
        }
        const candidateRunIds = [
          ...new Set([
            ...rolledBackRunIds,
            ...unretainedCancelledRunIds,
            ...supersededRoots.keys(),
          ]),
        ];
        if (candidateRunIds.length === 0) {
          return {
            hiddenItems: [] as ReadonlyArray<{
              readonly ordinal: number;
              readonly turn_item_id: string;
            }>,
            hiddenIdSet: new Set<string>(),
          };
        }
        const rows = yield* sql<{
          readonly turn_item_id: string;
          readonly ordinal: number;
          readonly run_id: string | null;
          readonly node_id: string | null;
          readonly type: OrchestrationV2TurnItem["type"];
          readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
        }>`
          SELECT item.turn_item_id, item.ordinal, item.run_id, item.node_id, item.type,
            CASE
              WHEN item.type = 'user_message'
                THEN json_extract(item.payload_json, '$.inputIntent')
            END AS input_intent
          FROM (SELECT value AS wanted_run FROM json_each(${encodeIdList(candidateRunIds)})) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE item.thread_id = ${threadId}
            AND item.run_id = wanted.wanted_run
            ${inheritedRuns ? sql`AND item.type IN ('run_interrupt_request', 'run_interrupt_result')` : sql``}
        `;
        const interruptRuns = new Set<string>();
        for (const row of rows) {
          if (row.type === "run_interrupt_request" && row.run_id !== null) {
            interruptRuns.add(row.run_id);
          }
        }
        const hiddenItems: Array<{ readonly ordinal: number; readonly turn_item_id: string }> = [];
        for (const row of rows) {
          if (row.run_id === null) continue;
          const hidden =
            rolledBackRunIds.has(row.run_id) ||
            (unretainedCancelledRunIds.has(row.run_id) &&
              row.type === "user_message" &&
              row.input_intent === "queued_turn") ||
            (row.type === "run_interrupt_result" &&
              row.node_id !== null &&
              supersededRoots.get(row.run_id)?.has(row.node_id) === true &&
              !interruptRuns.has(row.run_id));
          if (hidden) {
            hiddenItems.push({ ordinal: row.ordinal, turn_item_id: row.turn_item_id });
          }
        }
        hiddenItems.sort(compareTimelineCursor);
        return {
          hiddenItems,
          hiddenIdSet: new Set(hiddenItems.map((item) => item.turn_item_id)),
        };
      });
    // From the oldest source to the requested chat. Follow only stored fork links.
    // A missing fork run cuts off that entire prefix, including its own ancestors.
    type TimelineSegment = {
      readonly thread: OrchestrationV2AppThread;
      readonly inherited?: {
        readonly runs: (key?: Statement.Fragment) => Statement.Fragment;
        readonly ceiling: number;
      };
    };
    const readTimelineSegments = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      const segments: TimelineSegment[] = [{ thread }];
      const seen = new Set([thread.id]);
      let fork = thread.forkedFrom;
      while (fork?.type === "run" && !seen.has(fork.threadId)) {
        const { threadId, runId } = fork;
        const source = yield* getThread(threadId);
        const [boundary] = yield* sql<{ readonly ceiling: number }>`
          SELECT COALESCE((${forkItemCeiling(threadId, runId)}), -1) AS ceiling
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${runId}`;
        if (!boundary) break;
        // A page checks just the run of each key it seeks. For a count or
        // search, SQLite can build the set once instead of probing per item.
        const inheritedRuns = (key?: Statement.Fragment) => sql`AND (
          ${key ? sql`EXISTS` : sql`run_id IN`} (
            SELECT run.run_id FROM orchestration_v2_projection_runs fork
            JOIN orchestration_v2_projection_runs run ON run.thread_id = fork.thread_id
            WHERE fork.thread_id = ${threadId} AND fork.run_id = ${runId}
              ${key ? sql`AND run.run_id = ${key}` : sql``}
              AND run.ordinal <= fork.ordinal
              AND (run.status <> 'rolled_back' OR NOT (${undoneBeforeFork}))
          )
          ${source.historyOrigin === "v1_import" ? sql`OR run_id IS NULL` : sql``}
        )`;
        segments.push({
          thread: source,
          inherited: { runs: inheritedRuns, ceiling: boundary.ceiling },
        });
        seen.add(threadId);
        fork = source.forkedFrom;
      }
      return segments.toReversed();
    });

    const { searchThread, searchThreadStream } = yield* makeThreadFind(
      Effect.fnUntraced(function* (threadId, { inherited, types, columns }) {
        const matches: FindRow[] = [];
        if (inherited) {
          const segments = yield* readTimelineSegments(yield* getThread(threadId));
          // Searchable types exclude interrupts. Only the fork's run boundary
          // affects their inherited visibility, even after a later undo.
          for (const segment of segments) {
            if (segment.inherited === undefined) continue;
            const sourceThreadId = segment.thread.id;
            const rows = yield* sql<FindRow>`
              SELECT ${columns} FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
              WHERE thread_id = ${sourceThreadId} AND ordinal <= ${segment.inherited.ceiling}
                ${segment.inherited.runs()} AND type IN ${sql.in(types)}
              ORDER BY ordinal, turn_item_id`;
            for (const row of rows) matches.push(row);
          }
        }
        // Filter before extracting message fields: an undone item may no longer decode.
        const { hiddenIdSet } = yield* readHiddenTimelineItems(threadId);
        const rows = yield* sql<FindRow>`
          SELECT ${columns} FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND type IN ${sql.in(types)}
            ${hiddenIdSet.size === 0 ? sql`` : sql`AND turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList([...hiddenIdSet])}))`}
          ORDER BY ordinal, turn_item_id
        `;
        return matches.length ? matches.concat(rows) : rows;
      }),
    );

    const historySequence = (threadId: ThreadId) =>
      sql<{ sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]?.sequence ?? 0));
    // The opening window has relative positions. Only reuse absolute positions
    // we sent ourselves, while both the chat and the source of the rows are unchanged.
    const recentCursors = new Map<string, { requestedId: ThreadId; sourceSequence: number }>();

    type ItemKey = { readonly ordinal: number; readonly turn_item_id: TurnItemId };
    // A null key is just before the segment's fork marker. The end of the
    // timeline is the start of the (nonexistent) segment after the last one.
    type HistoryPoint = { readonly segment: number; readonly key: ItemKey | null };

    const readVisibleSegments = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      const segments = yield* readTimelineSegments(thread);
      return yield* Effect.forEach(segments, ({ thread: owner, inherited }, index) =>
        Effect.gen(function* () {
          const threadId = owner.id;
          const { hiddenIdSet } = yield* readHiddenTimelineItems(
            threadId,
            inherited?.runs(sql`orchestration_v2_projection_run_attempts.run_id`),
          );
          const hidden = encodeIdList([...hiddenIdSet]);
          const isShown = (id: Statement.Fragment) =>
            hiddenIdSet.size === 0
              ? sql``
              : sql`AND ${id} NOT IN (SELECT value FROM json_each(${hidden}))`;
          const visible = sql`thread_id = ${threadId} ${isShown(sql`turn_item_id`)}`;
          const ceiling = inherited ? sql`AND ordinal <= ${inherited.ceiling}` : sql``;
          const where = inherited ? sql`${visible} ${ceiling} ${inherited.runs()}` : visible;
          const seek = inherited
            ? sql`${visible} ${inherited.runs(sql`orchestration_v2_projection_turn_items.run_id`)}`
            : visible;
          const fork = owner.forkedFrom;
          let marker: TimelineIndexRow | undefined;
          if (
            fork?.type === "run" &&
            (index > 0 || !segments.some((part) => part.thread.id === fork.threadId))
          ) {
            const item = makeForkMarkerTurnItem({
              targetProjection: { thread: owner },
              sourceThreadId: fork.threadId,
              sourceRunId: fork.runId,
            });
            marker = {
              sourceThreadId: fork.threadId,
              sourceItemId: item.id,
              visibility: inherited ? "inherited" : "synthetic",
              item,
              synthetic: item,
            };
          }
          return {
            threadId,
            where,
            seek,
            ceiling,
            isShown,
            marker,
            visibility: inherited ? ("inherited" as const) : ("local" as const),
          };
        }),
      );
    });

    const countVisible = (where: Statement.Fragment) =>
      sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
        WHERE ${where}
      `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

    /** Read at most one page of metadata, walking back across fork markers as needed. */
    const readPageIndex = Effect.fn("ProjectionStore.readPageIndex")(function* (
      requestedId: ThreadId,
      encoded: string,
      snapshotSequence: number,
      throughEntryId?: string,
      around?: "around" | "around-local",
    ) {
      const cursor = yield* Effect.try({
        try: () => decodeThreadHistoryCursor(encoded),
        catch: (cause) => new ProjectionStoreReadError({ threadId: requestedId, cause }),
      });
      const thread = yield* getThread(requestedId);
      if (thread.deletedAt !== null)
        return yield* new ProjectionStoreThreadNotFoundError({ threadId: requestedId });
      const segments = yield* readVisibleSegments(thread);
      const before = (index: number, point: HistoryPoint) =>
        index < point.segment
          ? sql``
          : index === point.segment && point.key
            ? sql`AND (ordinal, turn_item_id) < (${point.key.ordinal}, ${point.key.turn_item_id})`
            : sql`AND 0`;
      const count = Effect.fnUntraced(function* (index: number, point?: HistoryPoint) {
        const part = segments[index]!;
        if (point && index === point.segment && !point.key) return 0;
        const rows = yield* countVisible(
          point ? sql`${part.where} ${before(index, point)}` : part.where,
        );
        return rows + (part.marker ? 1 : 0);
      });
      // Legacy cursors keep their absolute position as a fallback if an
      // anchor was removed or hidden. Never follow an untrusted source id.
      const resolveCursor = Effect.fnUntraced(function* () {
        for (const [segment, part] of segments.entries()) {
          if (part.marker?.sourceThreadId === cursor.st && part.marker.sourceItemId === cursor.si)
            return { segment, key: null, exact: true };
          if (part.threadId !== cursor.st) continue;
          // A subagent card can move to another chat, and come back further down. The cursor's
          // own sort key still tells where to go on.
          if (cursor.o !== undefined)
            return {
              segment,
              key: { ordinal: cursor.o, turn_item_id: TurnItemId.make(cursor.si) },
              exact: true,
            };
          const [key] = yield* sql<ItemKey>`
            SELECT ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${cursor.si} AND ${part.seek}`;
          if (key) return { segment, key, exact: true };
          // An undone turn hides its rows but keeps them, so they still tell where to go on. The
          // position cannot: in an opening window it counts from that window's first row, and
          // would skip to the start of the chat.
          const [hidden] = yield* sql<ItemKey>`
            SELECT ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${cursor.si} AND thread_id = ${part.threadId} ${part.ceiling}`;
          if (hidden) return { segment, key: hidden, exact: true };
        }
        let offset = cursor.p;
        for (const [segment, part] of segments.entries()) {
          const size = yield* count(segment);
          if (offset >= size) {
            offset -= size;
            continue;
          }
          if (part.marker) {
            if (offset === 0) return { segment, key: null, exact: false };
            offset--;
          }
          const [key] = yield* sql<ItemKey>`
            SELECT ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
            WHERE ${part.where} ORDER BY ordinal, turn_item_id LIMIT 1 OFFSET ${offset}`;
          return { segment, key: key ?? null, exact: false };
        }
        return { segment: segments.length, key: null, exact: false };
      });
      const { exact, ...boundary } = yield* resolveCursor();
      const findTarget = Effect.fnUntraced(function* (id: string) {
        for (const [segment, part] of segments.entries()) {
          if (part.marker?.sourceItemId === id) return { segment, key: null };
          const [key] = yield* sql<ItemKey>`
            SELECT ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${id} AND ${part.seek}`;
          if (key) return { segment, key };
        }
        // A message usually gives us a run to seek within. Imports can have
        // only the items. An undone message is not a visible target.
        const [message] = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string | null;
        }>`
          SELECT thread_id, run_id FROM orchestration_v2_projection_messages WHERE message_id = ${id}`;
        for (const [segment, part] of segments.entries()) {
          if (message && message.thread_id !== part.threadId) continue;
          const [key] = yield* sql<ItemKey>`
            SELECT ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
              ${message ? sql`INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx` : sql``}
            WHERE ${message ? sql`${part.seek} AND run_id IS ${message.run_id}` : part.where}
              AND type IN ('user_message', 'assistant_message')
              AND json_extract(payload_json, '$.messageId') = ${id}
            ORDER BY ordinal, turn_item_id LIMIT 1`;
          if (key) return { segment, key };
        }
        return yield* new ProjectionStoreHistoryTargetNotFoundError({ threadId: requestedId });
      });
      const isEarlier = (point: HistoryPoint) =>
        point.segment < boundary.segment ||
        (point.segment === boundary.segment &&
          boundary.key !== null &&
          (point.key === null || compareTimelineCursor(point.key, boundary.key) < 0));

      // Seek a short distance past the target, then read backwards as usual.
      // Each fork starts a fresh ordinal space. Its marker precedes even ordinal zero.
      const canJump =
        exact &&
        (around === "around" || (around === "around-local" && thread.forkedFrom?.type !== "run"));
      const target =
        canJump && boundary.segment < segments.length && throughEntryId !== undefined
          ? yield* findTarget(throughEntryId)
          : undefined;
      const seek = target && isEarlier(target) ? target : undefined;
      let anchor = boundary;
      if (seek) {
        const ahead = THREAD_JUMP_PAGE_POLICY.maxItems / 2;
        let items = 0;
        let turns = 0;
        let bytes = 0;
        for (let index = seek.segment; index <= boundary.segment; index++) {
          if (index === boundary.segment && !boundary.key) break;
          const part = segments[index]!;
          const from = index === seek.segment ? seek.key : null;
          if (!from && part.marker) {
            if (items === ahead || bytes > THREAD_JUMP_PAGE_POLICY.maxEncodedBytes / 2) {
              anchor = { segment: index, key: null };
              break;
            }
            items++;
          }
          const following = yield* sql<ItemKey & { readonly type: string; readonly bytes: number }>`
            SELECT ordinal, turn_item_id, type, octet_length(payload_json) AS bytes
            FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
            WHERE ${part.seek} ${index < boundary.segment ? part.ceiling : sql``}
              ${from ? sql`AND (ordinal, turn_item_id) >= (${from.ordinal}, ${from.turn_item_id})` : sql``}
              ${before(index, boundary)}
            ORDER BY ordinal, turn_item_id LIMIT ${ahead + 1 - items}`;
          for (const row of following) {
            bytes += row.bytes;
            if (row.type === "user_message") turns++;
            // An oversized target travels alone.
            if (
              items > 0 &&
              (turns > THREAD_JUMP_PAGE_POLICY.maxUserTurns / 2 ||
                items === ahead ||
                bytes > THREAD_JUMP_PAGE_POLICY.maxEncodedBytes / 2)
            ) {
              anchor = { segment: index, key: row };
              break;
            }
            items++;
          }
          if (anchor !== boundary) break;
        }
      }
      const limit = seek
        ? THREAD_JUMP_PAGE_POLICY.maxItems + 1
        : throughEntryId === undefined
          ? THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1
          : TARGETED_THREAD_MAX_TURN_ITEMS + 1;
      const newest: Array<TimelineIndexRow & { readonly startsTurn?: boolean }> = [];
      for (let index = Math.min(anchor.segment, segments.length - 1); index >= 0; index--) {
        if (index === anchor.segment && !anchor.key) continue;
        const { threadId, seek: visible, ceiling, isShown, visibility, marker } = segments[index]!;
        const rows = yield* sql<{
          readonly turn_item_id: TurnItemId;
          readonly ordinal: number;
          readonly run_id: RunId | null;
          readonly node_id: NodeId | null;
          readonly type: TimelineIndexItem["type"];
          readonly input_intent: TimelineIndexItem["inputIntent"] | null;
          readonly created_by: TimelineIndexItem["createdBy"] | null;
          readonly notification_starts_turn: number | null;
          readonly message_id?: MessageId | null;
          readonly payload_bytes: number;
        }>`
          WITH page AS MATERIALIZED (
            SELECT rowid AS item_rowid
            FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
            WHERE ${visible} ${index < anchor.segment ? ceiling : before(index, anchor)}
            ORDER BY ordinal DESC, turn_item_id DESC
            LIMIT ${limit - newest.length}
          )
          SELECT item.turn_item_id, item.ordinal, item.run_id, item.node_id, item.type, octet_length(item.payload_json) AS payload_bytes,
            CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
            CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
            CASE WHEN item.type = 'notification' THEN item.run_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items AS prior
                INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE prior.run_id = item.run_id AND prior.thread_id = item.thread_id
                AND prior.type IN ('user_message', 'notification')
                AND (prior.ordinal, prior.turn_item_id) < (item.ordinal, item.turn_item_id)
                ${isShown(sql`prior.turn_item_id`)}
            ) END AS notification_starts_turn
            ${throughEntryId === undefined ? sql`` : sql`, CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id`}
          FROM page
          CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.rowid = page.item_rowid
          ORDER BY item.ordinal DESC, item.turn_item_id DESC
        `;
        for (const row of rows) {
          newest.push({
            sourceThreadId: threadId,
            sourceItemId: row.turn_item_id,
            visibility,
            payloadBytes: row.payload_bytes,
            ...(row.notification_starts_turn === null
              ? {}
              : { startsTurn: row.notification_starts_turn === 1 }),
            item: {
              id: row.turn_item_id,
              ordinal: row.ordinal,
              threadId,
              runId: row.run_id,
              nodeId: row.node_id,
              type: row.type,
              ...(row.input_intent == null ? {} : { inputIntent: row.input_intent }),
              ...(row.created_by == null ? {} : { createdBy: row.created_by }),
              ...(row.message_id == null ? {} : { messageId: row.message_id }),
            },
          });
        }
        if (newest.length < limit && marker) newest.push(marker);
        if (newest.length === limit) break;
      }

      let sourceSequence = snapshotSequence;
      for (const part of segments) {
        if (part.threadId !== requestedId)
          sourceSequence = Math.max(sourceSequence, yield* historySequence(part.threadId));
      }
      let startPosition = 0;
      if (newest.length === limit) {
        const known = anchor === boundary ? recentCursors.get(encoded) : undefined;
        if (
          cursor.seq === snapshotSequence &&
          known?.requestedId === requestedId &&
          known.sourceSequence === sourceSequence &&
          cursor.p >= newest.length
        ) {
          startPosition = cursor.p - newest.length;
        } else {
          // Count keys once so a later lost anchor can resume at its original position.
          for (let index = 0; index <= anchor.segment && index < segments.length; index++)
            startPosition += yield* count(index, anchor);
          startPosition -= newest.length;
        }
      }
      const indexed = newest.toReversed().map((row, offset): IndexedHistoryRow => ({
        ...row,
        position: startPosition + offset,
        canonicalPosition: startPosition + offset,
      }));
      let policy: ThreadHistoryPagePolicy = {
        ...THREAD_HISTORY_PAGE_POLICY,
        maxUserTurns: OLDER_THREAD_USER_TURN_LIMIT,
      };
      if (seek) {
        policy = THREAD_JUMP_PAGE_POLICY;
      } else if (throughEntryId !== undefined && !target) {
        const offset = indexed.findIndex((row) => matchesHistoryTarget(row, throughEntryId));
        if (offset !== -1) {
          policy = reachingHistoryPagePolicy(policy, indexed.slice(offset));
        } else if (isEarlier(yield* findTarget(throughEntryId))) {
          policy = reachingHistoryPagePolicy(policy, indexed);
        }
      }

      const hasUserTurnBefore = Effect.gen(function* () {
        if (indexed.some((row) => isThreadHistoryUserTurn(row.item))) return true;
        if (newest.length < limit) return false;
        for (const [index, part] of segments.entries()) {
          if (index > anchor.segment) break;
          const [match] = yield* sql`
            SELECT 1 FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
            WHERE ${part.where} AND type = 'user_message' ${before(index, anchor)}
              AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
              AND json_extract(payload_json, '$.createdBy') = 'user' LIMIT 1`;
          if (match) return true;
        }
        return false;
      });
      /** An interrupt result needs its run's request, which can lie before the rows read. */
      const withInterruptRequests = Effect.fnUntraced(function* (
        page: ReadonlyArray<IndexedHistoryRow>,
      ) {
        const dependencies: IndexedHistoryRow[] = [];
        for (const { threadId, visibility } of segments) {
          const interruptedRunIds = page.flatMap((row) =>
            row.sourceThreadId === threadId &&
            row.item.type === "run_interrupt_result" &&
            row.item.runId !== null
              ? [row.item.runId]
              : [],
          );
          if (interruptedRunIds.length === 0) continue;
          const requests = yield* sql<{
            readonly turn_item_id: TurnItemId;
            readonly run_id: RunId;
            readonly node_id: NodeId | null;
          }>`
            SELECT item.turn_item_id, item.run_id, item.node_id
            FROM (SELECT DISTINCT value AS run_id FROM json_each(${encodeIdList(interruptedRunIds)})) AS wanted
            CROSS JOIN orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
            WHERE item.run_id = wanted.run_id AND item.thread_id = ${threadId}
              AND item.type = 'run_interrupt_request'
            ORDER BY item.ordinal ASC, item.turn_item_id ASC`;
          const read = new Set(indexed.map((row) => row.sourceItemId));
          for (const row of requests) {
            if (read.has(row.turn_item_id)) continue;
            dependencies.push({
              sourceThreadId: threadId,
              sourceItemId: row.turn_item_id,
              visibility,
              position: 0,
              canonicalPosition: 0,
              item: {
                id: row.turn_item_id,
                threadId,
                runId: row.run_id,
                nodeId: row.node_id,
                type: "run_interrupt_request",
              },
            });
          }
        }
        return dependencies.length ? [...dependencies, ...indexed] : indexed;
      });
      const remember = (next: string | null) => {
        if (next === null) return;
        if (recentCursors.size >= 32) recentCursors.delete(recentCursors.keys().next().value!);
        recentCursors.set(next, { requestedId, sourceSequence });
      };
      const forkOrder =
        thread.forkedFrom?.type === "run" ? segments.map((part) => part.threadId) : undefined;
      const itemKey = ({ segment, key }: HistoryPoint) => {
        const part = segments[segment]!;
        return {
          id: key?.turn_item_id ?? part.marker!.sourceItemId,
          ordinal: key?.ordinal ?? 0,
          ...(forkOrder && { threadId: part.threadId }),
          ...(key === null && { type: "fork" as const }),
        };
      };
      const jump =
        anchor === boundary
          ? undefined
          : {
              anchor: itemKey(boundary),
              next: itemKey(anchor),
              ...(forkOrder && { forkOrder }),
            };
      return { indexed, policy, hasUserTurnBefore, withInterruptRequests, remember, jump };
    });

    const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
      threadId,
      cursor,
      throughEntryId,
      preview,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const snapshotSequence = yield* historySequence(threadId);
            const selection = yield* readPageIndex(
              threadId,
              cursor,
              snapshotSequence,
              throughEntryId,
              preview === "around" || preview === "around-local" ? preview : undefined,
            );
            const { policy } = selection;
            const page = selectRecentTimelineWindow({
              items: selection.indexed,
              snapshotSequence,
              rowEncodedBytes: () => 0,
              policy,
            });
            const indexed = yield* selection.withInterruptRequests(page.items);
            const hasUserTurns =
              !!preview &&
              preview !== "around" &&
              preview !== "around-local" &&
              (yield* selection.hasUserTurnBefore);
            // A jump used to read this exact page twice even when the target
            // was further back. Decide before reading any of the item bodies.
            const includesActivity =
              preview === "around" ||
              preview === "around-local" ||
              (preview === "if-target" &&
                throughEntryId !== undefined &&
                !page.items.some((row) => matchesHistoryTarget(row, throughEntryId)));
            const conversationOnly = preview && !includesActivity;
            const materialize = Effect.fn("ProjectionStore.materializeHistoryRows")(function* (
              rows: ReadonlyArray<IndexedHistoryRow>,
            ) {
              if (rows.length === 0) return [];
              const sources = yield* encodeTimelineSources(
                rows
                  .filter((row) => !row.synthetic)
                  .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
              );
              // No client lists a checkpoint row, but its files can fill a page: a turn may
              // have changed thousands.
              const payloads = yield* sql<{
                thread_id: string;
                turn_item_id: string;
                payload_json: string;
              }>`
          SELECT item.thread_id, item.turn_item_id, CASE item.type WHEN 'checkpoint'
            THEN json_set(item.payload_json, '$.files', json('[]'))
            ELSE ${throughEntryId === undefined ? sql`item.payload_json` : wireTurnItemPayload} END AS payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
              const byIdentity = new Map(
                payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
              );
              return yield* Effect.forEach(rows, (row) =>
                Effect.gen(function* () {
                  const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                  const item =
                    row.synthetic ??
                    (payload === undefined
                      ? yield* new ProjectionStoreReadError({ threadId })
                      : yield* decodeTurnItemPayload(payload));
                  return {
                    position: row.canonicalPosition,
                    visibility: row.visibility,
                    sourceThreadId: row.sourceThreadId,
                    sourceItemId: row.sourceItemId,
                    item:
                      item.type === "checkpoint"
                        ? { ...item, filesOmitted: true as const }
                        : projectTurnItemForWire(item),
                  };
                }),
              );
            });
            const candidates =
              conversationOnly && hasUserTurns
                ? page.items.filter((row) => isConversationHistoryItem(row.item))
                : page.items;
            const bounded = yield* Effect.gen(function* () {
              // Work backwards from the cursor, limiting both the stored and projected bytes.
              const items: OrchestrationV2ProjectedTurnItem[] = [];
              let bytes = 0;
              let end = candidates.length;
              while (end > 0 && bytes < policy.maxEncodedBytes) {
                // A single oversized answer must still make progress. Don't read a batch of them.
                let start = end;
                let rawBytes = 0;
                while (start > 0 && end - start < 64) {
                  rawBytes += candidates[start - 1]!.payloadBytes ?? 0;
                  if (start < end && rawBytes > policy.maxEncodedBytes) break;
                  start--;
                }
                const batch = yield* materialize(candidates.slice(start, end));
                for (let i = batch.length - 1; i >= 0; i--) {
                  const row = batch[i]!;
                  bytes += projectedRowEncodedBytes(row);
                  if (items.length > 0 && bytes > policy.maxEncodedBytes) break;
                  items.push(row);
                  end--;
                }
              }
              return selectRecentTimelineWindow({
                items: items.toReversed(),
                hasMoreBefore: end > 0,
                snapshotSequence,
                policy,
                rowEncodedBytes: () => 0,
              });
            });
            const requests = yield* materialize(missingInterruptRequests(indexed, bounded.items));
            const pageItems = [...requests, ...bounded.items].map((row, position) => ({
              ...row,
              position,
            }));
            const checkpointIds = conversationOnly
              ? []
              : pageItems.flatMap(({ item }) =>
                  item.type === "checkpoint" && item.threadId === threadId
                    ? [item.checkpointId]
                    : [],
                );
            const checkpoints =
              checkpointIds.length === 0
                ? []
                : yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoints
              WHERE thread_id = ${threadId}
                AND checkpoint_id IN (SELECT value FROM json_each(${encodeIdList(checkpointIds)}))
                AND json_array_length(payload_json, '$.files') <= ${THREAD_HISTORY_MAX_CHECKPOINT_FILES}
              ORDER BY scope_id ASC, ordinal_within_scope ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointPayload, threadId)));
            const nextCursor = bounded.hasMoreHistory ? bounded.nextCursor : page.nextCursor;
            selection.remember(nextCursor);
            return {
              snapshotSequence,
              ...(includesActivity ? { includesActivity: true as const } : {}),
              ...(selection.jump && { jump: selection.jump }),
              ...(requests.length > 0 && { pageStart: bounded.items[0]!.sourceItemId }),
              ...(checkpoints.length === 0 ? {} : { checkpoints }),
              items: conversationOnly
                ? pageItems.filter((row) => isConversationHistoryItem(row.item))
                : pageItems,
              nextCursor,
              hasMoreHistory: bounded.hasMoreHistory || page.hasMoreHistory,
            };
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) =>
            isHistoryTargetNotFoundError(cause) ? cause : controlReadError(threadId)(cause),
          ),
        );

    const getThreadMediaPage: ProjectionStoreV2Shape["getThreadMediaPage"] = (
      threadId,
      mediaCursor,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const { cursor, end, wide } = yield* Effect.try({
              try: () => decodeThreadMediaCursor(mediaCursor),
              catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
            });
            const snapshotSequence = yield* historySequence(threadId);
            // Older servers counted 75 rows, including commands. An offset within such
            // a page must still refer to those exact rows after an update.
            const expanded = end === undefined || wide === true;
            const canHaveMedia = (row: TimelineIndexRow) =>
              row.item.type === "user_message" ||
              row.item.type === "assistant_message" ||
              row.item.type === "dynamic_tool";
            const { maxItems, maxTurnItems, maxEncodedBytes } = THREAD_HISTORY_PAGE_POLICY;
            const window = {
              snapshotSequence,
              // Walk the metadata already read, charging only rows that need a body lookup.
              // The minimum charge still limits those lookups to 75.
              rowEncodedBytes: (row: TimelineIndexRow) =>
                expanded && canHaveMedia(row)
                  ? Math.min(
                      maxEncodedBytes,
                      Math.max(Math.floor(maxEncodedBytes / maxItems), row.payloadBytes ?? 0),
                    )
                  : 0,
              policy: { maxItems: expanded ? maxTurnItems : maxItems, maxEncodedBytes },
            };
            const local = yield* readPageIndex(threadId, cursor, snapshotSequence);
            const page = selectRecentTimelineWindow({ ...window, items: local.indexed });
            const selected = page.items.filter(canHaveMedia);
            const sources = yield* encodeTimelineSources(
              selected
                .filter((row) => !row.synthetic)
                .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
            );
            const fields = yield* sql<{
              thread_id: string;
              turn_item_id: string;
              item_type: string;
              message_id: MessageId | null;
              text: string | null;
              title: string | null;
              viewed_path: string | null;
            }>`
          SELECT item.thread_id, item.turn_item_id, item.type AS item_type,
            json_extract(item.payload_json, '$.messageId') AS message_id,
            json_extract(item.payload_json, '$.text') AS text,
            json_extract(item.payload_json, '$.title') AS title,
            json_extract(item.payload_json, '$.viewedImagePath') AS viewed_path
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
            ON item.thread_id = json_extract(wanted.value, '$.threadId') AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
            const attachments = yield* sql<{
              thread_id: string;
              turn_item_id: string;
              id: string;
              type: ChatAttachment["type"];
              name: string;
              mime_type: string;
              size_bytes: number;
              original: string | null;
              sent_size: string | null;
            }>`
          SELECT item.thread_id, item.turn_item_id, json_extract(a.value, '$.id') AS id,
            json_extract(a.value, '$.type') AS type, json_extract(a.value, '$.name') AS name,
            json_extract(a.value, '$.mimeType') AS mime_type, json_extract(a.value, '$.sizeBytes') AS size_bytes,
            json_extract(a.value, '$.original') AS original, json_extract(a.value, '$.sentSize') AS sent_size
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted ON item.thread_id = json_extract(wanted.value, '$.threadId') AND item.turn_item_id = json_extract(wanted.value, '$.id') JOIN json_each(item.payload_json, '$.attachments') a WHERE a.type = 'object'`;
            type ImageRow = {
              thread_id: string;
              turn_item_id: string;
              source_type: string | null;
              source_object: number;
              source_mime: string | null;
              mime_type: string | null;
              unavailable: number | null;
              position: number;
            };
            const imageMimeTypes = encodeIdList(PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES);
            const images = yield* sql<ImageRow>`
          WITH candidates AS (
          SELECT item.thread_id, item.turn_item_id,
            substr(json_extract(block.value, '$.source.type'), 1, 32) AS source_type,
            json_type(block.value, '$.source') = 'object' AS source_object,
            substr(json_extract(block.value, '$.source.media_type'), 1, 100) AS source_mime,
            substr(json_extract(block.value, '$.mimeType'), 1, 100) AS mime_type,
            json_extract(block.value, '$.imageUnavailable') AS unavailable,
            CAST(block.key AS INTEGER) AS position
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted ON item.thread_id = json_extract(wanted.value, '$.threadId') AND item.turn_item_id = json_extract(wanted.value, '$.id') JOIN json_each(item.payload_json, '$.output') block
          WHERE json_type(item.payload_json, '$.output') = 'array' AND block.type = 'object' AND json_extract(block.value, '$.type') = 'image'
          UNION ALL
          SELECT item.thread_id, item.turn_item_id,
            substr(json_extract(block.value, '$.source.type'), 1, 32),
            json_type(block.value, '$.source') = 'object',
            substr(json_extract(block.value, '$.source.media_type'), 1, 100),
            substr(json_extract(block.value, '$.mimeType'), 1, 100),
            json_extract(block.value, '$.imageUnavailable'), CAST(block.key AS INTEGER)
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted ON item.thread_id = json_extract(wanted.value, '$.threadId') AND item.turn_item_id = json_extract(wanted.value, '$.id') JOIN json_each(item.payload_json, '$.output.content') block
          WHERE json_type(item.payload_json, '$.output.content') = 'array' AND block.type = 'object' AND json_extract(block.value, '$.type') = 'image'
          UNION ALL
          SELECT item.thread_id, item.turn_item_id,
            substr(json_extract(item.payload_json, '$.output.source.type'), 1, 32),
            json_type(item.payload_json, '$.output.source') = 'object',
            substr(json_extract(item.payload_json, '$.output.source.media_type'), 1, 100),
            substr(json_extract(item.payload_json, '$.output.mimeType'), 1, 100),
            json_extract(item.payload_json, '$.output.imageUnavailable'), 0
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted ON item.thread_id = json_extract(wanted.value, '$.threadId') AND item.turn_item_id = json_extract(wanted.value, '$.id')
          WHERE json_extract(item.payload_json, '$.output.type') = 'image'
          ), accepted AS (
            SELECT *, ROW_NUMBER() OVER (PARTITION BY thread_id, turn_item_id ORDER BY position) AS image_number
            FROM candidates
            WHERE (COALESCE(source_object, 0) = 0 OR source_type = 'base64')
              AND lower(CASE WHEN source_object = 1 THEN source_mime ELSE mime_type END) IN (SELECT value FROM json_each(${imageMimeTypes}))
          ) SELECT thread_id, turn_item_id, source_type, source_object, source_mime, mime_type, unavailable, position FROM accepted WHERE image_number <= ${MAX_TOOL_OUTPUT_IMAGES} ORDER BY position`;
            const rows = selected.flatMap((row): MediaTimelineRow[] => {
              if (row.synthetic) return [{ ...row, item: projectTurnItemForWire(row.synthetic) }];
              const field = fields.find(
                (entry) =>
                  entry.thread_id === row.sourceThreadId && entry.turn_item_id === row.sourceItemId,
              );
              if (!field) return [];
              const outputImages = images
                .filter(
                  (image) =>
                    image.thread_id === row.sourceThreadId &&
                    image.turn_item_id === row.sourceItemId,
                )
                .flatMap((image) => {
                  if (image.source_object && image.source_type !== "base64") return [];
                  const block = {
                    type: "image",
                    mimeType: image.source_type === "base64" ? image.source_mime : image.mime_type,
                    imageUnavailable: image.unavailable === 1,
                  };
                  const parsed = readToolOutputImage(block);
                  return parsed
                    ? [
                        {
                          mimeType: parsed.mimeType,
                          ...(parsed.unavailable ? { unavailable: true } : {}),
                        },
                      ]
                    : [];
                })
                .slice(0, MAX_TOOL_OUTPUT_IMAGES);
              const item = {
                id: row.sourceItemId,
                threadId: row.sourceThreadId,
                type: row.item.type,
                ...(field.message_id === null ? {} : { messageId: field.message_id }),
                text: field.text ?? "",
                title: field.title ?? "",
                viewedImagePath: field.viewed_path ?? undefined,
                outputImages,
                outputOmitted: true,
                attachments: attachments
                  .filter(
                    (attachment) =>
                      attachment.thread_id === row.sourceThreadId &&
                      attachment.turn_item_id === row.sourceItemId,
                  )
                  .map((attachment) => ({
                    id: attachment.id,
                    type: attachment.type,
                    name: attachment.name,
                    mimeType: attachment.mime_type,
                    sizeBytes: attachment.size_bytes,
                    original:
                      attachment.original === null
                        ? undefined
                        : Option.getOrUndefined(decodeImageOriginal(attachment.original)),
                    sentSize:
                      attachment.sent_size === null
                        ? undefined
                        : Option.getOrUndefined(decodeSentSize(attachment.sent_size)),
                  })),
                // Media indexing reads only these fields; the full turn-item type is wider.
              } as unknown as MediaTimelineRow["item"];
              return [{ ...row, item }];
            });
            local.remember(page.nextCursor);
            return selectThreadMediaPage({
              rows,
              cursor,
              wide: expanded,
              ...(end === undefined ? {} : { end }),
              nextCursor: page.nextCursor,
              hasMoreHistory: page.hasMoreHistory,
            });
          }),
        )
        .pipe(NodeSqliteClient.readOnly, Effect.mapError(controlReadError(threadId)));

    const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threadRows = yield* sql<{ readonly fork_type: string | null }>`
              SELECT json_extract(payload_json, '$.forkedFrom.type') AS fork_type
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${threadId}
              LIMIT 1
            `;
            // Non-forked threads (the common case) seek directly on the covering
            // (thread_id, ordinal, turn_item_id) index and walk bounded chunks
            // instead of scanning every item in the thread.
            if (
              threadRows[0] !== undefined &&
              threadRows[0].fork_type !== "run" &&
              (options.limit > 0 ||
                (options.limit === 0 &&
                  options.view === "activity" &&
                  options.itemId === undefined &&
                  options.fromEnd !== true &&
                  options.beforePosition === undefined))
            ) {
              const { hiddenItems, hiddenIdSet } = yield* readHiddenTimelineItems(threadId);
              const countRows = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM orchestration_v2_projection_turn_items
                  INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
                WHERE thread_id = ${threadId}
              `;
              const totalRaw = countRows[0]?.count ?? 0;
              const totalVisible = Math.max(0, totalRaw - hiddenItems.length);
              if (options.itemId !== undefined) {
                const targetRows = yield* sql<{
                  readonly turn_item_id: string;
                  readonly ordinal: number;
                  readonly payload_json: string;
                }>`
                  SELECT turn_item_id, ordinal, payload_json
                  FROM orchestration_v2_projection_turn_items
                    INDEXED BY sqlite_autoindex_orchestration_v2_projection_turn_items_1
                  WHERE thread_id = ${threadId}
                    AND turn_item_id = ${options.itemId}
                  LIMIT 1
                `;
                const target = targetRows[0];
                if (target === undefined || hiddenIdSet.has(target.turn_item_id)) {
                  return { items: [], totalItems: totalVisible, hasMore: false };
                }
                const beforeRows = yield* sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
                  WHERE thread_id = ${threadId}
                    AND (ordinal, turn_item_id) < (${target.ordinal}, ${target.turn_item_id})
                `;
                let hiddenBefore = 0;
                for (const hidden of hiddenItems) {
                  if (compareTimelineCursor(hidden, target) < 0) hiddenBefore++;
                  else break;
                }
                const item = yield* decodeTurnItemPayload(target.payload_json).pipe(
                  Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
                );
                return {
                  items: [
                    {
                      position: (beforeRows[0]?.count ?? 0) - hiddenBefore,
                      sourceThreadId: threadId,
                      sourceItemId: TurnItemId.make(target.turn_item_id),
                      visibility: "local" as const,
                      item,
                    },
                  ],
                  totalItems: totalVisible,
                  hasMore: false,
                };
              }

              const startInclusive = Math.max(0, Math.floor(options.afterPosition ?? -1) + 1);
              const endExclusive =
                options.beforePosition === undefined
                  ? totalVisible
                  : Math.min(totalVisible, Math.max(0, Math.ceil(options.beforePosition)));
              if (startInclusive >= endExclusive) {
                return { items: [], totalItems: totalVisible, hasMore: false };
              }
              // A forward activity count needs no cursor or hydrated items.
              if (options.limit === 0)
                return { items: [], totalItems: totalVisible, hasMore: true };
              const backwards = options.fromEnd === true || options.beforePosition !== undefined;
              const seekVisibleCursor = (targetVisiblePos: number) =>
                Effect.gen(function* () {
                  const fromEnd = totalVisible - 1 - targetVisiblePos < targetVisiblePos;
                  const targetSkip = fromEnd
                    ? totalVisible - 1 - targetVisiblePos
                    : targetVisiblePos;
                  let rawOffset = targetSkip;
                  while (true) {
                    const probeRows = fromEnd
                      ? yield* sql<{ readonly ordinal: number; readonly turn_item_id: string }>`
                          SELECT ordinal, turn_item_id
                          FROM orchestration_v2_projection_turn_items
                            INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
                          WHERE thread_id = ${threadId}
                          ORDER BY ordinal DESC, turn_item_id DESC
                          LIMIT 1 OFFSET ${rawOffset}
                        `
                      : yield* sql<{ readonly ordinal: number; readonly turn_item_id: string }>`
                          SELECT ordinal, turn_item_id
                          FROM orchestration_v2_projection_turn_items
                            INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
                          WHERE thread_id = ${threadId}
                          ORDER BY ordinal ASC, turn_item_id ASC
                          LIMIT 1 OFFSET ${rawOffset}
                        `;
                    const row = probeRows[0];
                    if (row === undefined) return undefined;
                    let hiddenSkipped = 0;
                    for (const hidden of hiddenItems) {
                      const cmp = compareTimelineCursor(hidden, row);
                      if (fromEnd ? cmp > 0 : cmp < 0) hiddenSkipped++;
                    }
                    const visibleSkipped = rawOffset - hiddenSkipped;
                    const isHidden = hiddenIdSet.has(row.turn_item_id);
                    if (visibleSkipped === targetSkip && !isHidden) return row;
                    rawOffset += targetSkip - visibleSkipped + (isHidden ? 1 : 0);
                  }
                });

              const selected: Array<{ readonly position: number; readonly turn_item_id: string }> =
                [];
              const activity = options.view === "activity";
              const direction = sql.literal(backwards ? "DESC" : "ASC");
              const atEdge = backwards ? endExclusive === totalVisible : startInclusive === 0;
              let position = backwards ? endExclusive - 1 : startInclusive;
              let cursor = atEdge ? undefined : yield* seekVisibleCursor(position);
              let inclusive = true;
              let hasMore = activity && endExclusive - startInclusive > options.limit;
              // The first seek includes the row at the requested position. Subsequent chunks
              // start strictly past the last key, even when several items share an ordinal.
              while (position >= startInclusive && position < endExclusive) {
                const comparison = sql.literal(
                  backwards ? (inclusive ? "<=" : "<") : inclusive ? ">=" : ">",
                );
                const limit = activity
                  ? Math.min(256, options.limit - selected.length + hiddenItems.length)
                  : 256;
                const chunk = yield* sql<{
                  readonly ordinal: number;
                  readonly turn_item_id: string;
                  readonly type?: OrchestrationV2TurnItem["type"];
                }>`
                  SELECT ordinal, turn_item_id ${activity ? sql`` : sql`, type`}
                  FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
                  WHERE thread_id = ${threadId}
                    ${cursor === undefined ? sql`` : sql`AND (ordinal, turn_item_id) ${comparison} (${cursor.ordinal}, ${cursor.turn_item_id})`}
                  ORDER BY ordinal ${direction}, turn_item_id ${direction}
                  LIMIT ${limit}`;
                for (const row of chunk) {
                  if (hiddenIdSet.has(row.turn_item_id)) continue;
                  if (position < startInclusive || position >= endExclusive) break;
                  if (
                    activity ||
                    row.type === "user_message" ||
                    row.type === "assistant_message" ||
                    row.type === "proposed_plan" ||
                    (row.type === "notification" && options.includeNotifications === true)
                  ) {
                    if (selected.length >= options.limit) {
                      hasMore = true;
                      break;
                    }
                    selected.push({ position, turn_item_id: row.turn_item_id });
                  }
                  position += backwards ? -1 : 1;
                  if (activity && selected.length >= options.limit) break;
                }
                if (chunk.length < limit || (activity ? selected.length >= options.limit : hasMore))
                  break;
                cursor = chunk.at(-1);
                inclusive = false;
              }
              if (backwards) selected.reverse();
              if (selected.length === 0) {
                return { items: [], totalItems: totalVisible, hasMore };
              }
              const payloads = yield* sql<{
                readonly turn_item_id: string;
                readonly payload_json: string;
              }>`
                SELECT item.turn_item_id, item.payload_json
                FROM json_each(${encodeIdList(selected.map((row) => row.turn_item_id))}) AS wanted
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  INDEXED BY sqlite_autoindex_orchestration_v2_projection_turn_items_1
                  ON item.turn_item_id = wanted.value
                WHERE item.thread_id = ${threadId}
              `;
              const byId = new Map(payloads.map((row) => [row.turn_item_id, row.payload_json]));
              const items = yield* Effect.forEach(selected, (row) =>
                Effect.gen(function* () {
                  const payload = byId.get(row.turn_item_id);
                  if (payload === undefined)
                    return yield* new ProjectionStoreReadError({
                      threadId,
                      cause: "Timeline item disappeared during snapshot",
                    });
                  const item = yield* decodeTurnItemPayload(payload).pipe(
                    Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
                  );
                  return {
                    position: row.position,
                    sourceThreadId: threadId,
                    sourceItemId: TurnItemId.make(row.turn_item_id),
                    visibility: "local" as const,
                    item,
                  };
                }),
              );
              return { items, totalItems: totalVisible, hasMore };
            }

            const segments = yield* readVisibleSegments(yield* getThread(threadId));
            const parts = [];
            let totalItems = 0;
            for (const segment of segments) {
              const start = totalItems + (segment.marker ? 1 : 0);
              totalItems = start + (yield* countVisible(segment.where));
              parts.push({ ...segment, start, end: totalItems });
            }

            const backwards = options.fromEnd === true || options.beforePosition !== undefined;
            const direction = sql.literal(backwards ? "DESC" : "ASC");
            const selected: Array<
              Pick<
                TimelineIndexRow,
                "sourceThreadId" | "sourceItemId" | "visibility" | "synthetic"
              > & { position: number }
            > = [];
            for (const part of backwards ? parts.toReversed() : parts) {
              const { threadId: sourceThreadId, where, marker, visibility, start, end } = part;
              if (options.itemId !== undefined) {
                if (marker?.sourceItemId === options.itemId) {
                  selected.push({ ...marker, position: start - 1 });
                  break;
                }
                const [target] = yield* sql<ItemKey>`
                  SELECT ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
                  WHERE turn_item_id = ${options.itemId} AND ${part.seek}`;
                if (!target) continue;
                const prior = yield* countVisible(sql`${where}
                  AND (ordinal, turn_item_id) < (${target.ordinal}, ${target.turn_item_id})`);
                selected.push({
                  sourceThreadId,
                  sourceItemId: target.turn_item_id,
                  visibility,
                  position: start + prior,
                });
                break;
              }

              const first = Math.max(start, Math.floor(options.afterPosition ?? -1) + 1);
              const last = Math.min(end, Math.ceil(options.beforePosition ?? end));
              const includeMarker =
                marker &&
                options.view === "activity" &&
                start - 1 > (options.afterPosition ?? -1) &&
                start - 1 < (options.beforePosition ?? Infinity);
              if (includeMarker && !backwards) selected.push({ ...marker, position: start - 1 });
              if (last > first && selected.length <= options.limit) {
                // Positions include the activity between messages. Number the ordered
                // keys before filtering, stopping after one extra match for hasMore.
                const rows = yield* sql<{
                  readonly turn_item_id: TurnItemId;
                  readonly distance: number;
                }>`
                  SELECT turn_item_id, distance FROM (
                    SELECT turn_item_id, type,
                      ROW_NUMBER() OVER (ORDER BY ordinal ${direction}, turn_item_id ${direction}) - 1 AS distance
                    FROM orchestration_v2_projection_turn_items
                      INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
                    WHERE ${where}
                    LIMIT ${last - first} OFFSET ${backwards ? end - last : first - start}
                  )
                  ${
                    options.view === "activity"
                      ? sql``
                      : sql`WHERE type IN ('user_message', 'assistant_message', 'proposed_plan')
                    ${options.includeNotifications ? sql`OR type = 'notification'` : sql``}`
                  }
                  LIMIT ${options.limit + 1 - selected.length}`;
                for (const row of rows) {
                  selected.push({
                    sourceThreadId,
                    sourceItemId: row.turn_item_id,
                    visibility,
                    position: backwards ? end - 1 - row.distance : start + row.distance,
                  });
                }
              }
              if (includeMarker && backwards) selected.push({ ...marker, position: start - 1 });
              if (selected.length > options.limit) break;
            }
            const matches = selected.slice(0, options.limit);
            const page = backwards ? matches.toReversed() : matches;
            const sources = yield* encodeTimelineSources(
              page
                .filter((row) => row.synthetic === undefined)
                .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
            );
            const payloads = yield* sql<{
              thread_id: string;
              turn_item_id: string;
              payload_json: string;
            }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
            const byIdentity = new Map(
              payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
            );
            const items = yield* Effect.forEach(page, (row) =>
              Effect.gen(function* () {
                if (row.synthetic !== undefined)
                  return {
                    position: row.position,
                    sourceThreadId: row.sourceThreadId,
                    sourceItemId: row.sourceItemId,
                    visibility: row.visibility,
                    item: row.synthetic,
                  };
                const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                if (payload === undefined)
                  return yield* new ProjectionStoreReadError({
                    threadId,
                    cause: "Timeline item disappeared during snapshot",
                  });
                const item = yield* decodeTurnItemPayload(payload).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectionStoreReadError({ threadId: row.sourceThreadId, cause }),
                  ),
                );
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item,
                };
              }),
            );
            return {
              items,
              totalItems,
              hasMore: selected.length > page.length,
            };
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getThreadSnapshotWindow: ProjectionStoreV2Shape["getThreadSnapshotWindow"] = (
      threadId,
      options,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const historyAnchor =
              options.anchorItemId === undefined
                ? undefined
                : {
                    itemId: options.anchorItemId,
                    threadId:
                      options.anchorThreadId ??
                      (yield* sql<{ readonly thread_id: string }>`
                        SELECT thread_id
                        FROM orchestration_v2_projection_turn_items
                        WHERE turn_item_id = ${options.anchorItemId}
                        LIMIT 1
                      `).map((row) => ThreadId.make(row.thread_id))[0] ??
                      threadId,
                  };
            const [projection, rows] = yield* NodeSqliteClient.readTogether([
              readProjection(threadId, new Set(), {
                rowLimit: options.rowLimit,
                userTurnLimit: options.userTurnLimit,
                forWire: options.forWire,
                ...(historyAnchor?.threadId === threadId
                  ? { anchorItemId: historyAnchor.itemId }
                  : {}),
                ...(historyAnchor === undefined ? {} : { historyAnchor }),
              }),
              sql<{
                readonly snapshot_sequence: number | null;
                readonly rolled_back: number;
                readonly last_hidden: RunId | null;
                readonly hidden_ids: string;
              }>`
              SELECT MAX(sequence) AS snapshot_sequence, (
                SELECT COUNT(*) FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE thread_id = ${threadId} AND status = 'rolled_back'
              ) AS rolled_back, (
                -- The index ends in rowid, so we can name one stable member
                -- of the set without reading or sorting the other runs.
                SELECT run_id FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE thread_id = ${threadId} AND status = 'rolled_back'
                ORDER BY rowid DESC LIMIT 1
              ) AS last_hidden, (
                SELECT json_group_array(run_id) FROM (
                  SELECT run_id FROM orchestration_v2_projection_runs
                    INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                  WHERE thread_id = ${threadId} AND status = 'rolled_back'
                  LIMIT ${SNAPSHOT_MAX_UNDONE_RUN_IDS}
                )
              ) AS hidden_ids
              FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            `,
            ]);
            const row = rows[0];
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: row?.snapshot_sequence ?? 0,
              projection: row?.last_hidden
                ? {
                    ...projection,
                    rolledBackRuns: {
                      count: row.rolled_back,
                      lastId: row.last_hidden,
                      ...(row.rolled_back <= SNAPSHOT_MAX_UNDONE_RUN_IDS && {
                        runIds: yield* decodeRunIds(row.hidden_ids),
                      }),
                    },
                  }
                : projection,
            };
          }),
        )
        .pipe(
          // Opening a chat reads off the event loop, so it neither waits behind
          // nor stalls streaming writes.
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    // Shared by the shell and the visit log's read marks, so both name the same chats.
    const unsettledThreadsOnly = () =>
      sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`;

    // Both the list and the alert baseline must keep a chat whose work may still wake it.
    // A superset: shellThreadStateFromRow decides its exact state. Requires pending_secret.
    const mayHaveWork = (namedInWaits: ReadonlyArray<string>) => sql`(
                json_extract(t.payload_json, '$.linkedPullRequest') IS NOT NULL
                OR json_extract(t.payload_json, '$.branchPullRequest') IS NOT NULL
                OR json_array_length(t.payload_json, '$.pullRequests') > 0
                OR (
                  t.active_provider_thread_id IS NOT NULL
                  AND json_extract(t.payload_json, '$.creationSource') IS NOT 'provider'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
                  )
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes n
                    INDEXED BY orchestration_v2_projection_nodes_live_idx
                  WHERE n.thread_id = t.thread_id
                    AND n.status IN ('pending', 'starting', 'running', 'waiting')
                    AND n.kind = 'root_turn' AND n.run_id IS NULL
                )
                OR t.thread_id IN (SELECT thread_id FROM pending_secret)
                OR t.thread_id IN (
                  SELECT thread_id FROM orchestration_v2_effect_outbox
                  WHERE status IN ('pending', 'running') AND effect_type = 'provider-runtime.continue'
                )
                ${namedInWaits.length === 0 ? sql`` : sql`OR t.thread_id IN ${sql.in(namedInWaits)}`}
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs r
                  WHERE r.thread_id = t.thread_id
                    AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting', 'failed')
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                  WHERE request.thread_id = t.thread_id AND request.status = 'pending'
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_plans plan
                  WHERE plan.thread_id = t.thread_id AND plan.kind = 'proposed_plan' AND plan.status = 'active'
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_provider_threads provider
                    INDEXED BY orchestration_v2_projection_provider_threads_recovery_idx
                  WHERE provider.thread_id = t.thread_id
                    AND (${sql.literal(pendingProviderThreadSql("provider"))})
                    AND json_array_length(provider.payload_json, '$.pendingBackgroundTasks') > 0
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items item
                  WHERE item.thread_id = t.thread_id
                    AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents s
                    INDEXED BY orchestration_v2_projection_subagents_shell_live_idx
                  WHERE s.thread_id = t.thread_id
                    AND ${sql.literal(shellLiveChildSubagentSql("s"))}
                )
              )`;

    const shellThreadScope = (
      threadId?: ThreadId,
      {
        location,
        threadIds,
        projectId,
        unsettledOnly = false,
        interruptibleRunsOnly = false,
        subagentFamilyOf,
        allSubagentThreads,
        excludeSubagents = false,
        includePendingSubagents = false,
        worktreePath,
        ranSince,
        omitIdleSubagents,
        leaveOutUnreadable,
      }: ShellSnapshotOptions = {},
      selectedThreadIds?: ReadonlyArray<ThreadId>,
      skipPendingSecret = false,
      namedInWaits: ReadonlyArray<string> = [],
    ) => {
      // A truncated row can abort json_extract before the per-chat decoder gets a chance
      // to skip it. Check it when picking ids, including both arms of the recursive list.
      const readable = leaveOutUnreadable ? sql` AND json_valid(t.payload_json)` : sql``;
      const preselect =
        selectedThreadIds === undefined &&
        (interruptibleRunsOnly || (omitIdleSubagents === "all" && location === "active"));
      // The id range uses the existing primary key. Keep only the winning identity per
      // thread and fetch its JSON after thread selection. Secrets can outlive their runs.
      const withCandidates =
        skipPendingSecret && !preselect
          ? sql``
          : sql`
            WITH RECURSIVE pending_secret AS MATERIALIZED (
              SELECT thread_id, turn_item_id,
                ROW_NUMBER() OVER (
                  PARTITION BY thread_id ORDER BY updated_at DESC, turn_item_id DESC
                ) AS rank
              FROM orchestration_v2_pending_secret_requests
                INDEXED BY orchestration_v2_pending_secret_requests_thread_idx
              WHERE 1 = 1
                ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}
                ${selectedThreadIds === undefined ? sql`` : sql`AND thread_id IN ${sql.in(selectedThreadIds)}`}
            )
            ${
              preselect && interruptibleRunsOnly
                ? sql`
            , candidate_threads(thread_id) AS (
              -- Match the partial index first, then isInterruptibleRunForShell.
              SELECT DISTINCT r.thread_id FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_recovery_idx
              WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND r.status IN ('preparing', 'starting', 'running')
            )
            `
                : preselect
                  ? sql`
            , candidate_threads(thread_id) AS (
              -- A cheap superset of the final selection. Exact background work and
              -- run presentation still come from shellThreadStateFromRow.
              SELECT t.thread_id
              FROM orchestration_v2_projection_threads t
              WHERE t.deleted_at IS NULL AND t.archived_at IS NULL${readable} AND (
                json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                OR json_extract(t.payload_json, '$.createdBy') = 'user'
                OR json_extract(t.payload_json, '$.lastVisitedAt') IS NOT NULL
                OR json_extract(t.payload_json, '$.pinnedMessages[#-1].pinnedAt') >=
                  json_extract(t.payload_json, '$.createdAt')
                OR ${mayHaveWork(namedInWaits)}
              )
              UNION
              SELECT parent.thread_id
              FROM candidate_threads candidates
              CROSS JOIN orchestration_v2_projection_threads child ON child.thread_id = candidates.thread_id
              CROSS JOIN orchestration_v2_projection_threads parent
                ON parent.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
              WHERE json_extract(child.payload_json, '$.lineage.parentEnvironmentId') IS NULL
                AND parent.deleted_at IS NULL AND parent.archived_at IS NULL
                ${leaveOutUnreadable ? sql`AND json_valid(parent.payload_json)` : sql``}
            )
            `
                  : sql``
            }
          `;
      const threads = preselect
        ? sql`candidate_threads selected CROSS JOIN orchestration_v2_projection_threads t
            ON t.thread_id = selected.thread_id`
        : selectedThreadIds === undefined
          ? sql`orchestration_v2_projection_threads t`
          : sql`orchestration_v2_projection_threads t INDEXED BY sqlite_autoindex_orchestration_v2_projection_threads_1`;
      const filter =
        selectedThreadIds !== undefined
          ? sql`WHERE t.thread_id IN ${sql.in(selectedThreadIds)}`
          : sql`
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
              threadIds === undefined ? sql`` : sql` AND t.thread_id IN ${sql.in(threadIds)}`
            }${projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`}${
              location === "active"
                ? sql` AND t.archived_at IS NULL`
                : location === "archive"
                  ? sql` AND t.archived_at IS NOT NULL`
                  : sql``
            }${preselect && !interruptibleRunsOnly ? sql`` : readable}${unsettledOnly ? unsettledThreadsOnly() : sql``}${
              excludeSubagents
                ? includePendingSubagents
                  ? sql` AND (
                      json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                      OR EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                          INDEXED BY orchestration_v2_projection_requests_recovery_idx
                        WHERE request.thread_id = t.thread_id AND request.status = 'pending'
                      )
                      OR EXISTS (
                        SELECT 1 FROM orchestration_v2_pending_secret_requests secret
                          INDEXED BY orchestration_v2_pending_secret_requests_thread_idx
                        WHERE secret.thread_id = t.thread_id
                      )
                    )`
                  : sql` AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'`
                : sql``
            }${
              allSubagentThreads
                ? sql` AND ${sql.literal(subagentThreadSql("t"))}`
                : subagentFamilyOf === undefined
                  ? sql``
                  : sql` AND ${sql.literal(subagentThreadSql("t"))} AND ${sql.literal(subagentRootThreadIdSql("t"))} = (
                    SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
                    FROM orchestration_v2_projection_threads member
                    WHERE member.thread_id = ${subagentFamilyOf}
                      ${leaveOutUnreadable ? sql`AND json_valid(member.payload_json)` : sql``}
                  )`
            }${
              worktreePath === undefined
                ? sql``
                : sql` AND json_extract(t.payload_json, '$.worktreePath') = ${worktreePath}`
            }${
              ranSince === undefined
                ? sql``
                : sql` AND t.thread_id IN (
                    SELECT ran.thread_id FROM orchestration_v2_projection_runs ran
                      INDEXED BY orchestration_v2_projection_runs_dispatch_idx
                    WHERE ran.completed_at IS NULL OR ran.completed_at >= ${ranSince}
                  )`
            }
            ORDER BY t.updated_at ASC, t.thread_id ASC
      `;
      return { withCandidates, threads, filter };
    };

    // Keep indexed fields like run status in display lists even when optional details
    // cannot be read. Other callers must see the original read error.
    const shellPayload =
      (leaveOutUnreadable = false) =>
      (alias: string) => {
        const column = sql.literal(`${alias}.payload_json`);
        return leaveOutUnreadable
          ? sql`CASE WHEN json_valid(${column}) THEN ${column} END`
          : column;
      };

    // Counting a long chat's items reads all of them (12 ms at 130,000), and a working chat's
    // row is rebuilt with every change. Past this size, a count up to a minute old will do.
    const REUSED_ITEM_COUNT_MIN = 1_000;
    const REUSED_ITEM_COUNT_MS = 60_000;
    const itemCounts = new Map<ThreadId, { readonly count: number; readonly at: number }>();
    const selectShellThreadRows = (
      threadId?: ThreadId,
      options?: ShellSnapshotOptions,
      selectedThreadIds?: ReadonlyArray<ThreadId>,
      skipPendingSecret = false,
      itemCount?: number,
    ) => {
      const { withCandidates, threads, filter } = shellThreadScope(
        threadId,
        options,
        selectedThreadIds,
        skipPendingSecret,
      );
      const payload = shellPayload(options?.leaveOutUnreadable);
      return sql<ShellThreadRow>`
            ${withCandidates}
            SELECT
              t.thread_id,
              t.payload_json,
              CASE
                WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
                  THEN json_extract(t.payload_json, '$.forkedFrom.threadId')
                ELSE NULL
              END AS forked_from_run_source_thread_id,
              json_extract(t.payload_json, '$.forkedFrom.runId') AS fork_run_id,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              json_extract(${payload("presented")}, '$.startedAt') AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              active_run.run_id AS active_run_id,
              active_run.provider_instance_id AS active_run_provider_instance_id,
              active_run.status AS active_run_status,
              COALESCE(activity_run.status,
                CASE native_work.status WHEN 'pending' THEN 'starting' ELSE native_work.status END,
                -- Recovery ends the old turn before the worker can start its replacement.
                -- Keep the old run's actual outcome and never offer it as a live Stop target.
                CASE WHEN presented.status IN ('cancelled', 'interrupted', 'completed', 'failed')
                  AND t.archived_at IS NULL AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_effect_outbox
                    WHERE effect_id = 'effect:restart-continuation:' || presented.run_id
                      AND thread_id = t.thread_id AND status IN ('pending', 'running')
                      AND effect_type = 'provider-runtime.continue'
                  ) THEN 'starting' END
              ) AS activity_run_status,
              -- Mirrors orchestrationV2RunWorkStartedAt.
              COALESCE(
                json_extract(${payload("activity_run")}, '$.workStartedAt'),
                json_extract(${payload("activity_run")}, '$.startedAt'),
                activity_run.requested_at, native_work.started_at
              ) AS activity_run_started_at,
              (
                SELECT json_extract(${payload("session")}, '$.lastError')
                -- Keep bindings outermost: one provider instance can hold every session.
                FROM orchestration_v2_projection_provider_session_bindings binding
                CROSS JOIN orchestration_v2_projection_provider_sessions session
                  ON session.provider_session_id = binding.provider_session_id
                WHERE binding.thread_id = t.thread_id
                  AND session.provider_instance_id = t.provider_instance_id
                ORDER BY session.updated_at DESC, session.provider_session_id DESC
                LIMIT 1
              ) AS last_error,
              CASE WHEN presented.status = 'failed' THEN (
                SELECT CASE
                  WHEN presented.provider_instance_id <> t.provider_instance_id
                    AND json_extract(${payload("item")}, '$.failure.class') = 'usage_limit'
                  THEN NULL ELSE item.payload_json END
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = presented.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(${payload("presented")}, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) END AS terminal_failure_payload_json,
              blocked.run_id AS blocking_run_id,
              blocked.requested_at AS blocking_run_requested_at,
              json_extract(${payload("blocked")}, '$.startedAt') AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              CASE WHEN blocked.run_id IS NOT NULL THEN (
                SELECT CASE
                  WHEN blocked.provider_instance_id <> t.provider_instance_id
                    AND json_extract(${payload("item")}, '$.failure.class') = 'usage_limit'
                  THEN NULL ELSE item.payload_json END
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = blocked.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(${payload("blocked")}, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) END AS blocking_failure_payload_json,
              (
                SELECT request.payload_json
                FROM orchestration_v2_projection_runtime_requests request
                  INDEXED BY orchestration_v2_projection_requests_recovery_idx
                WHERE request.thread_id = t.thread_id
                  AND request.status = 'pending'
                ORDER BY request.created_at DESC, request.runtime_request_id DESC
                LIMIT 1
              ) AS pending_request_payload_json,
              ${skipPendingSecret ? sql`NULL` : sql`secret.payload_json`} AS pending_secret_request_payload_json,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                  INDEXED BY orchestration_v2_projection_messages_latest_user_authored_idx
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND ${sql.literal(userAuthoredMessageSql("message"))}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan,
              -- Count per run on the covering (thread_id, run_id) index, verify
              -- non-null run_ids on the covering PK index (excluding orphaned
              -- items without reading run table pages), and subtract rolled-back
              -- runs only when the thread actually has one.
              ${
                itemCount !== undefined
                  ? sql`${itemCount}`
                  : options?.itemCountLimit === 1
                    ? sql`EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_turn_items i
                      WHERE i.thread_id = t.thread_id AND (
                        i.run_id IS NULL OR EXISTS (
                          SELECT 1 FROM orchestration_v2_projection_runs r
                          WHERE r.run_id = i.run_id
                            AND (r.thread_id <> t.thread_id OR r.status <> 'rolled_back')
                        )
                      )
                    )`
                    : sql`(
                COALESCE(
                  (
                    SELECT SUM(per_run.item_count)
                    FROM (
                      SELECT i.run_id, COUNT(*) AS item_count
                      FROM orchestration_v2_projection_turn_items i
                      WHERE i.thread_id = t.thread_id
                      GROUP BY i.run_id
                    ) per_run
                    WHERE per_run.run_id IS NULL
                      OR EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_runs r
                        WHERE r.run_id = per_run.run_id
                      )
                  ),
                  0
                ) - CASE WHEN EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs r
                  WHERE r.thread_id = t.thread_id AND r.status = 'rolled_back'
                ) THEN (
                  SELECT COUNT(*)
                  FROM orchestration_v2_projection_turn_items i
                  WHERE i.thread_id = t.thread_id
                    AND i.run_id IN (
                      SELECT r.run_id FROM orchestration_v2_projection_runs r
                      WHERE r.thread_id = t.thread_id AND r.status = 'rolled_back'
                    )
                ) ELSE 0 END
              )`
              } AS item_count,
              ${
                options?.skipItemCounts || options?.itemCountLimit === 1
                  ? sql`0`
                  : sql`CASE WHEN json_extract(t.payload_json, '$.historyOrigin') = 'v1_import' THEN (
                SELECT COUNT(*)
                FROM orchestration_v2_projection_turn_items i
                WHERE i.thread_id = t.thread_id
                  AND i.run_id IS NULL
              ) ELSE 0 END`
              } AS runless_item_count
            FROM ${threads}
            ${
              skipPendingSecret
                ? sql``
                : sql`
            LEFT JOIN pending_secret pending ON pending.thread_id = t.thread_id AND pending.rank = 1
            LEFT JOIN orchestration_v2_projection_turn_items secret
              ON secret.turn_item_id = pending.turn_item_id`
            }
            -- The newest run not waiting in a held queue, matching latestUnheldRun.
            LEFT JOIN orchestration_v2_projection_runs presented ON presented.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
              WHERE candidate.thread_id = t.thread_id
                AND NOT (
                  candidate.status = 'queued'
                  AND json_extract(${payload("candidate")}, '$.queueHeld') IS 1
                )
                AND NOT (
                  candidate.status = 'cancelled'
                  AND json_extract(${payload("candidate")}, '$.startedAt') IS NULL
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs ran
                      INDEXED BY orchestration_v2_projection_runs_dispatch_idx
                    WHERE ran.thread_id = t.thread_id
                      AND ran.status <> 'queued'
                      AND NOT (ran.status = 'cancelled' AND ${sql.literal(startedAtSql)} IS NULL)
                      AND ran.completed_at > candidate.completed_at
                  )
                )
              ORDER BY candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            )
            -- Seek active/activity runs by (thread_id, status) once per thread
            -- rather than walking every historical run four times.
            LEFT JOIN orchestration_v2_projection_runs active_run ON active_run.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running')
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs activity_run ON activity_run.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running', 'waiting')
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            -- Same activity as nativeSubagentActivity, bounded by the live-node index.
            LEFT JOIN orchestration_v2_projection_nodes native_work ON native_work.node_id =
              CASE WHEN activity_run.run_id IS NULL
                AND json_extract(t.payload_json, '$.creationSource') = 'provider'
                AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
              THEN (
                SELECT n.node_id FROM orchestration_v2_projection_nodes n
                  INDEXED BY orchestration_v2_projection_nodes_live_idx
                WHERE n.thread_id = t.thread_id
                  AND n.status IN ('pending', 'starting', 'running', 'waiting')
                  AND n.kind = 'root_turn' AND n.run_id IS NULL
                ORDER BY n.started_at DESC, n.node_id DESC LIMIT 1
              ) END
            -- Find the newest failed run via (thread_id, status), then prove in O(1)
            -- via the newest executed run by ordinal DESC when a later run superseded it.
            -- Only when that quick check does not supersede it do we scan other runs.
            LEFT JOIN orchestration_v2_projection_runs latest_failed ON latest_failed.run_id = (
              SELECT f.run_id
              FROM orchestration_v2_projection_runs f
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE f.thread_id = t.thread_id AND f.status = 'failed'
              ORDER BY f.completed_at IS NULL DESC, f.completed_at DESC,
                f.ordinal DESC, f.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs newest_exec ON newest_exec.run_id = CASE WHEN
              latest_failed.run_id IS NOT NULL
            THEN (
              SELECT n.run_id
              FROM orchestration_v2_projection_runs n
                INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
              WHERE n.thread_id = t.thread_id
                AND n.status <> 'queued'
                AND NOT (
                  n.status = 'cancelled'
                  AND json_extract(${payload("n")}, '$.startedAt') IS NULL
                )
              ORDER BY n.ordinal DESC, n.run_id DESC
              LIMIT 1
            ) END
            LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = CASE WHEN
              latest_failed.run_id IS NOT NULL
              AND (
                newest_exec.run_id IS NULL
                OR newest_exec.run_id = latest_failed.run_id
                OR NOT (
                  (newest_exec.completed_at IS NULL AND latest_failed.completed_at IS NOT NULL)
                  OR (
                    newest_exec.completed_at IS NULL AND latest_failed.completed_at IS NULL
                    AND (
                      newest_exec.ordinal > latest_failed.ordinal
                      OR (newest_exec.ordinal = latest_failed.ordinal AND newest_exec.run_id > latest_failed.run_id)
                    )
                  )
                  OR (
                    newest_exec.completed_at IS NOT NULL AND latest_failed.completed_at IS NOT NULL
                    AND (
                      newest_exec.completed_at > latest_failed.completed_at
                      OR (newest_exec.completed_at = latest_failed.completed_at AND newest_exec.ordinal > latest_failed.ordinal)
                      OR (
                        newest_exec.completed_at = latest_failed.completed_at
                        AND newest_exec.ordinal = latest_failed.ordinal
                        AND newest_exec.run_id > latest_failed.run_id
                      )
                    )
                  )
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_runs other
                  INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
                WHERE other.thread_id = t.thread_id
                  AND other.run_id <> latest_failed.run_id
                  AND other.status <> 'queued'
                  AND NOT (
                    other.status = 'cancelled'
                    AND json_extract(${payload("other")}, '$.startedAt') IS NULL
                  )
                  AND (
                    (other.completed_at IS NULL AND latest_failed.completed_at IS NOT NULL)
                    OR (
                      other.completed_at IS NULL AND latest_failed.completed_at IS NULL
                      AND (
                        other.ordinal > latest_failed.ordinal
                        OR (other.ordinal = latest_failed.ordinal AND other.run_id > latest_failed.run_id)
                      )
                    )
                    OR (
                      other.completed_at IS NOT NULL AND latest_failed.completed_at IS NOT NULL
                      AND (
                        other.completed_at > latest_failed.completed_at
                        OR (other.completed_at = latest_failed.completed_at AND other.ordinal > latest_failed.ordinal)
                        OR (
                          other.completed_at = latest_failed.completed_at
                          AND other.ordinal = latest_failed.ordinal
                          AND other.run_id > latest_failed.run_id
                        )
                      )
                    )
                  )
              )
            THEN latest_failed.run_id END
            ${filter}
          `;
    };

    // A source can have several forks. Walk its runs only to the newest requested
    // boundary and return one prefix count per fork point, including empty runs.
    const selectForkCounts = (rows: readonly ShellThreadRow[]) => {
      const ids = rows.flatMap((row) =>
        row.forked_from_run_source_thread_id !== null && row.fork_run_id !== null
          ? [row.fork_run_id]
          : [],
      );
      if (!ids.length) return Effect.succeed([] as readonly ShellRunItemCountRow[]);
      return sql<ShellRunItemCountRow>`
        WITH forks AS MATERIALIZED (
          SELECT thread_id, run_id, ordinal, status, requested_at, payload_json
          FROM orchestration_v2_projection_runs
            INDEXED BY sqlite_autoindex_orchestration_v2_projection_runs_1
          WHERE run_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))
        ), bounds AS (
          SELECT thread_id, MAX(ordinal) AS last FROM forks GROUP BY thread_id
        ), prefixes AS (
          SELECT r.thread_id, r.run_id, SUM((
            SELECT COUNT(*) FROM orchestration_v2_projection_turn_items i
              INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
            WHERE i.thread_id = r.thread_id AND i.run_id = r.run_id
          )) OVER (PARTITION BY r.thread_id ORDER BY r.ordinal) AS item_count
          FROM bounds
          CROSS JOIN orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          WHERE r.thread_id = bounds.thread_id AND r.ordinal <= bounds.last
        )
        SELECT p.thread_id, p.run_id, p.item_count - (
          SELECT COUNT(*) FROM orchestration_v2_projection_runs run
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          CROSS JOIN orchestration_v2_projection_turn_items i
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE run.thread_id = fork.thread_id AND run.status = 'rolled_back'
            AND ${undoneBeforeFork}
            AND i.thread_id = run.thread_id AND i.run_id = run.run_id
        ) AS item_count
        FROM prefixes p JOIN forks fork ON fork.run_id = p.run_id
      `;
    };

    const selectShellProviderThreadRows = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IS NOT NULL
          `
        : sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
              INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
            WHERE thread_id IN ${sql.in(threadIds)}
          `;

    const selectShellPendingTurnItemRows = (
      threadIds?: ReadonlyArray<ThreadId>,
      leaveOutUnreadable = false,
    ) =>
      sql<
        PayloadRow & {
          readonly thread_id: string;
          readonly held_run_payload_json: string | null;
        }
      >`
        SELECT i.thread_id, i.payload_json, held.payload_json AS held_run_payload_json
        FROM orchestration_v2_projection_turn_items i
        LEFT JOIN orchestration_v2_projection_runs r
          ON r.run_id = i.run_id
        LEFT JOIN orchestration_v2_projection_runs held
          ON held.thread_id = json_extract(${shellPayload(leaveOutUnreadable)("i")}, '$.childThreadId')
            AND i.type = 'subagent' AND held.status = 'queued'
            AND json_extract(${shellPayload(leaveOutUnreadable)("held")}, '$.queueHeld') = 1
        WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
          -- A rolled-back run's items are abandoned, not pending.
          AND (i.run_id IS NULL OR r.status <> 'rolled_back')
          ${threadIds === undefined ? sql`` : sql`AND i.thread_id IN ${sql.in(threadIds)}`}
      `;

    // Pending cards miss children whose spawning run was interrupted and finished
    // children whose results will wake the lead. Read both without loading reports.
    const selectShellLiveChildSubagentRows = (threadIds: ReadonlyArray<ThreadId>) =>
      sql<ShellLiveChildSubagentRow>`
        WITH live AS MATERIALIZED (
          SELECT s.subagent_id, s.thread_id, s.run_id, s.child_thread_id, s.started_at,
            s.status, json_extract(s.payload_json, '$.childActivity.status') AS child_status,
            CASE WHEN json_extract(s.payload_json, '$.completionDelivery.withNextTurn') IS NOT 1
              THEN json_extract(s.payload_json, '$.completionDelivery.state') END AS wake_state,
            json_extract(s.payload_json, '$.title') AS title,
            json_extract(s.payload_json, '$.usageLimitPause.resetAt') AS limit_reset_at,
            json_extract(s.payload_json, '$.usageLimitPause.planName') AS limit_plan_name,
            substr(json_extract(s.payload_json, '$.prompt'), 1, ${SHELL_SUBAGENT_PROMPT_CHARS}) AS prompt,
            json_extract(s.payload_json, '$.remote.environmentId') AS remote_environment_id
          FROM orchestration_v2_projection_subagents AS s
            INDEXED BY orchestration_v2_projection_subagents_shell_live_idx
          WHERE s.thread_id IN ${sql.in(threadIds)}
            AND ${sql.literal(shellLiveChildSubagentSql("s"))}
            AND (
              s.run_id IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                WHERE r.run_id = s.run_id AND r.status = 'rolled_back'
              )
            )
        ), live_launches AS MATERIALIZED (
          SELECT DISTINCT thread_id, run_id
          FROM live
          WHERE run_id IS NOT NULL
            AND limit_reset_at IS NULL
            AND COALESCE(child_status, status) IN ('pending', 'running', 'waiting')
        ), outcomes AS (
          -- Aggregate once per live launch, even when it has many agents.
          -- Use each child thread's latest app-owned row so retries and follow-ups
          -- neither double-count a running child nor leave a succeeded retry failed.
          SELECT launch.thread_id, launch.run_id,
            count(DISTINCT CASE WHEN latest.effective_status = 'completed' THEN child.child_thread_id END) AS completed,
            count(DISTINCT CASE WHEN latest.effective_status = 'failed' THEN child.child_thread_id END) AS failed,
            count(DISTINCT CASE WHEN latest.effective_status IN ('interrupted', 'cancelled') THEN child.child_thread_id END) AS stopped
          FROM live_launches AS launch
          CROSS JOIN orchestration_v2_projection_subagents AS child
            ON child.thread_id = launch.thread_id
            AND child.run_id = launch.run_id
            AND child.origin = 'app_owned'
            AND child.child_thread_id IS NOT NULL
          CROSS JOIN (
            SELECT rowid,
              COALESCE(json_extract(payload_json, '$.childActivity.status'), status) AS effective_status
            FROM orchestration_v2_projection_subagents
          ) AS latest
            ON latest.rowid = (
              SELECT s2.rowid
              FROM orchestration_v2_projection_subagents AS s2
                INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
              WHERE s2.child_thread_id = child.child_thread_id
                AND s2.thread_id = child.thread_id
                AND s2.origin = 'app_owned'
              ORDER BY COALESCE(s2.started_at, '') DESC, s2.rowid DESC
              LIMIT 1
            )
          WHERE NOT EXISTS (
            SELECT 1 FROM live AS working
            WHERE working.thread_id = child.thread_id
              AND working.child_thread_id = child.child_thread_id
              AND (working.limit_reset_at IS NOT NULL OR
                COALESCE(working.child_status, working.status) IN ('pending', 'running', 'waiting'))
          ) AND NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_subagents AS newer
              INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
            JOIN live_launches AS other_launch
              ON other_launch.thread_id = newer.thread_id AND other_launch.run_id = newer.run_id
            WHERE newer.child_thread_id = child.child_thread_id
              AND newer.thread_id = child.thread_id
              AND newer.origin = 'app_owned'
              AND (
                COALESCE(newer.started_at, '') > COALESCE(child.started_at, '')
                OR (COALESCE(newer.started_at, '') = COALESCE(child.started_at, '') AND newer.rowid > child.rowid)
              )
              AND newer.run_id IS NOT NULL
              AND newer.run_id <> child.run_id
          )
          GROUP BY launch.thread_id, launch.run_id
        )
        SELECT live.*,
          COALESCE(outcomes.completed, 0) AS finished_siblings,
          COALESCE(outcomes.failed, 0) AS failed_siblings,
          COALESCE(outcomes.stopped, 0) AS stopped_siblings
        FROM live LEFT JOIN outcomes USING (thread_id, run_id)
      `;

    // Keep the display result for completed runs so a Home refresh skips both the
    // indexed reply lookup and rerunning the attention classifier for each row.
    const COMPLETED_REPLY_CACHE_MAX = 4_000;
    const completedReplyCache = new Map<RunId, ShellBoxReply>();
    const rememberCompletedReply = (runId: RunId, reply: ShellBoxReply) => {
      completedReplyCache.set(runId, reply);
      if (completedReplyCache.size > COMPLETED_REPLY_CACHE_MAX) {
        const oldest = completedReplyCache.keys().next();
        if (oldest.done !== true) completedReplyCache.delete(oldest.value);
      }
    };

    // Session boxes: the latest step of each active run and the final reply of each
    // finished one. Box data is decoration; failing to read it never fails the shell.
    // Seek to the winning identity before reading its JSON. Equal ordinals keep
    // the legacy window query's insertion order via rowid.
    // SQL counterpart of turnItemIsWithdrawnReply for indexed shell reads.
    const visibleStep = sql`(latest.type NOT IN ('assistant_message', 'reasoning') OR latest.status <> 'cancelled'
      OR json_extract(latest.payload_json, '$.text') <> ''
      OR COALESCE(json_array_length(latest.payload_json, '$.attachments'), 0) > 0)`;
    const readShellBoxData = (
      states: ReadonlyArray<ShellThreadState>,
      options?: {
        readonly completedRepliesSince?: number | undefined;
        /** Read inside the caller's transaction, which took `readEpoch` before its first read. */
        readonly inTransaction?: { readonly readEpoch: number };
      },
    ) => {
      // Taken before the snapshot the box rows come from: in the caller's
      // transaction, before its first read; otherwise before the box transaction.
      const readEpoch = options?.inTransaction?.readEpoch ?? messageBoxWriteEpoch;
      const stepRunIds = states.flatMap((state) =>
        state.activityRunStatus !== null && state.activeRunId !== null ? [state.activeRunId] : [],
      );
      const workingRunIds = new Set<string>(stepRunIds);
      // A finished run's final reply never changes, so only the first shell reads it.
      const completedRunIds = states.flatMap((state) =>
        state.latestRunStatus === "completed" &&
        state.latestRunId !== null &&
        (options?.completedRepliesSince === undefined ||
          state.activityRunStatus !== null ||
          state.latestRunCompletedAt === null ||
          DateTime.toEpochMillis(state.latestRunCompletedAt) > options.completedRepliesSince) &&
        !workingRunIds.has(state.latestRunId)
          ? [state.latestRunId]
          : [],
      );
      const repliesByRunId = new Map<RunId, ShellBoxReply>();
      const replyRunIds = [...stepRunIds];
      for (const runId of completedRunIds) {
        const cached = completedReplyCache.get(runId);
        if (cached === undefined) replyRunIds.push(runId);
        else repliesByRunId.set(runId, cached);
      }
      const requestKeyByThreadId = new Map<ThreadId, string>();
      const cachedRequestByThreadId = new Map<ThreadId, ShellRequest>();
      const uncachedRequestThreadIds: ThreadId[] = [];
      for (const state of states) {
        if (state.latestUserAuthoredMessageAt === null) continue;
        const key = `${DateTime.toEpochMillis(state.latestUserAuthoredMessageAt)}:${state.itemCount}`;
        const cached = latestRequestCache.get(state.thread.id);
        if (cached !== undefined && cached.key === key) {
          if (cached.request !== null) cachedRequestByThreadId.set(state.thread.id, cached.request);
        } else {
          requestKeyByThreadId.set(state.thread.id, key);
          uncachedRequestThreadIds.push(state.thread.id);
        }
      }
      const createdChatKeyByThreadId = new Map<ThreadId, string>();
      const cachedCreatedChatPreviewByThreadId = new Map<ThreadId, string>();
      const uncachedCreatedChatIds: ThreadId[] = [];
      for (const state of states) {
        const { thread } = state;
        if (
          thread.createdBy !== "agent" ||
          thread.creationSource !== "mcp" ||
          thread.lineage.parentThreadId !== null
        ) {
          continue;
        }
        if (state.activityRunStatus !== null) {
          uncachedCreatedChatIds.push(thread.id);
          continue;
        }
        const key = `${state.latestRunId ?? ""}:${state.latestRunStatus ?? ""}:${state.itemCount}`;
        const cached = createdChatPreviewCache.get(thread.id);
        if (cached !== undefined && cached.key === key) {
          if (cached.preview !== null)
            cachedCreatedChatPreviewByThreadId.set(thread.id, cached.preview);
        } else {
          createdChatKeyByThreadId.set(thread.id, key);
          uncachedCreatedChatIds.push(thread.id);
        }
      }

      const buildBoxData = (input: {
        readonly stepRows: ReadonlyArray<{
          readonly run_id: string;
          readonly type: string;
          readonly status: string;
          readonly started_at: string | null;
          readonly updated_at: string;
          readonly detail: string | null;
        }>;
        readonly requestRows: ReadonlyArray<{
          readonly thread_id: string;
          readonly message_id: string;
          readonly request: string | null;
        }>;
        readonly previews: ReadonlyArray<{
          readonly thread_id: string;
          readonly preview: string | null;
        }>;
      }): ShellBoxData => {
        const createdChatPreviewByThreadId = new Map<ThreadId, string>(
          cachedCreatedChatPreviewByThreadId,
        );
        for (const row of input.previews)
          if (row.preview)
            createdChatPreviewByThreadId.set(ThreadId.make(row.thread_id), row.preview);
        const requestByThreadId = new Map<ThreadId, ShellRequest>(cachedRequestByThreadId);
        for (const row of input.requestRows) {
          if (row.request !== null) {
            requestByThreadId.set(ThreadId.make(row.thread_id), {
              id: row.message_id,
              text: row.request,
            });
          }
        }
        const stepByRunId = new Map<RunId, OrchestrationV2ThreadShellStep>();
        for (const row of input.stepRows) {
          const running =
            row.status === "pending" || row.status === "running" || row.status === "waiting";
          stepByRunId.set(RunId.make(row.run_id), {
            itemType: row.type,
            detail: row.detail,
            startedAt: row.started_at === null ? null : DateTime.makeUnsafe(row.started_at),
            running,
            ...(row.type === "command_execution" && running
              ? { lastCommandUpdateAt: row.updated_at }
              : {}),
          });
        }
        return {
          createdChatPreviewByThreadId,
          stepByRunId,
          repliesByRunId,
          requestByThreadId,
        } satisfies ShellBoxData;
      };

      // Avoid opening a second reader transaction when every box field is already cached.
      if (
        stepRunIds.length === 0 &&
        replyRunIds.length === 0 &&
        uncachedRequestThreadIds.length === 0 &&
        uncachedCreatedChatIds.length === 0
      ) {
        return Effect.succeed<ShellBoxData | undefined>(
          buildBoxData({
            stepRows: [],
            requestRows: [],
            previews: [],
          }),
        );
      }

      const readStepRows =
        stepRunIds.length === 0
          ? Effect.succeed(
              [] as ReadonlyArray<{
                readonly run_id: string;
                readonly type: string;
                readonly status: string;
                readonly started_at: string | null;
                readonly updated_at: string;
                readonly detail: string | null;
              }>,
            )
          : sql<{
              readonly run_id: string;
              readonly type: string;
              readonly status: string;
              readonly started_at: string | null;
              readonly updated_at: string;
              readonly detail: string | null;
            }>`
              WITH latest_step_ordinals AS MATERIALIZED (
                SELECT
                  r.run_id,
                  (
                    SELECT latest.ordinal
                    FROM orchestration_v2_projection_turn_items latest
                      INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                    WHERE latest.run_id = r.run_id
                      AND latest.type IN ${sql.in([...SHELL_STEP_ITEM_TYPES])}
                      AND ${visibleStep}
                    ORDER BY latest.ordinal DESC, latest.rowid DESC
                    LIMIT 1
                  ) AS max_ordinal
                FROM orchestration_v2_projection_runs r
                WHERE r.run_id IN ${sql.in(stepRunIds)}
              ),
              last_steps AS MATERIALIZED (
                SELECT (
                  SELECT latest.rowid
                  FROM orchestration_v2_projection_turn_items latest
                    INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                  WHERE latest.run_id = lo.run_id
                    AND latest.ordinal = lo.max_ordinal
                    AND latest.type IN ${sql.in([...SHELL_STEP_ITEM_TYPES])}
                    AND ${visibleStep}
                  ORDER BY latest.rowid ASC
                  LIMIT 1
                ) AS item_rowid
                FROM latest_step_ordinals lo
                WHERE lo.max_ordinal IS NOT NULL
              ),
              latest_steps AS MATERIALIZED (
                -- As in shellCurrentStep. Only look through pending items, never the run history.
                SELECT COALESCE((
                  SELECT tool.rowid
                  FROM orchestration_v2_projection_turn_items tool
                    INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
                  WHERE last.status NOT IN ('pending', 'running', 'waiting')
                    AND tool.thread_id = last.thread_id AND tool.run_id = last.run_id
                    AND tool.type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND tool.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
                    AND tool.type <> 'subagent' AND tool.status IN ('pending', 'running', 'waiting')
                  ORDER BY tool.ordinal DESC, tool.rowid ASC
                  LIMIT 1
                ), last.rowid) AS item_rowid
                FROM last_steps
                CROSS JOIN orchestration_v2_projection_turn_items last ON last.rowid = last_steps.item_rowid
              )
              SELECT
                  i.run_id,
                  i.type,
                  i.status,
                  i.updated_at,
                  json_extract(i.payload_json, '$.startedAt') AS started_at,
                  CASE i.type
                    WHEN 'command_execution'
                      THEN substr(json_extract(i.payload_json, '$.input'), 1, ${SHELL_STEP_DETAIL_CHARS})
                    WHEN 'file_change' THEN json_extract(i.payload_json, '$.fileName')
                    WHEN 'file_search' THEN json_extract(i.payload_json, '$.pattern')
                    WHEN 'web_search' THEN json_extract(i.payload_json, '$.patterns[0]')
                    WHEN 'dynamic_tool' THEN json_extract(i.payload_json, '$.toolName')
                    ELSE NULL
                  END AS detail
              FROM latest_steps
              CROSS JOIN orchestration_v2_projection_turn_items i ON i.rowid = latest_steps.item_rowid
            `;
      // Each reply uses an indexed run probe. Bound how many cold runs one
      // statement walks when a client first loads a large list.
      // Seek the max ordinal in reverse index order (no temp B-tree), then
      // resolve the earliest rowid for that ordinal to keep tie-break order.
      // Queue the bounded queries together on the same reader transaction.
      // A busy restart otherwise needs another turn of the event loop per batch.
      const readAllReplyRows = NodeSqliteClient.readTogether(
        EffectArray.chunksOf(replyRunIds, 256).map(
          (runIds) => sql<{
            readonly run_id: string;
            readonly reply_tail: string | null;
            readonly reply_head: string | null;
          }>`
              WITH latest_ordinals AS MATERIALIZED (
                SELECT
                  r.run_id,
                  (
                    SELECT latest.ordinal
                    FROM orchestration_v2_projection_turn_items latest
                      INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                    WHERE latest.run_id = r.run_id AND latest.type = 'assistant_message'
                    AND ${visibleStep}
                    ORDER BY latest.ordinal DESC, latest.rowid DESC
                    LIMIT 1
                  ) AS max_ordinal
                FROM orchestration_v2_projection_runs r
                WHERE r.run_id IN ${sql.in(runIds)}
              ),
              latest_replies AS MATERIALIZED (
                SELECT (
                  SELECT latest.rowid
                  FROM orchestration_v2_projection_turn_items latest
                    INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                  WHERE latest.run_id = lo.run_id
                    AND latest.ordinal = lo.max_ordinal
                    AND latest.type = 'assistant_message'
                    AND ${visibleStep}
                  ORDER BY latest.rowid ASC
                  LIMIT 1
                ) AS item_rowid
                FROM latest_ordinals lo
                WHERE lo.max_ordinal IS NOT NULL
                ORDER BY item_rowid
              )
              SELECT
                  i.run_id,
                  substr(json_extract(i.payload_json, '$.text'), -${SHELL_REPLY_TAIL_CHARS}) AS reply_tail,
                  substr(json_extract(i.payload_json, '$.text'), 1, ${MESSAGE_PREVIEW_SCAN_CHARS}) AS reply_head
              FROM latest_replies
              CROSS JOIN orchestration_v2_projection_turn_items i ON i.rowid = latest_replies.item_rowid
            `,
        ),
      ).pipe(Effect.map((batches) => batches.flat()));
      const readRequestRows =
        uncachedRequestThreadIds.length === 0
          ? Effect.succeed(
              [] as ReadonlyArray<{
                readonly thread_id: string;
                readonly message_id: string;
                readonly request: string | null;
              }>,
            )
          : sql<{
              readonly thread_id: string;
              readonly message_id: string;
              readonly request: string | null;
            }>`
              WITH latest_req AS MATERIALIZED (
                SELECT (
                  SELECT latest.rowid
                  FROM orchestration_v2_projection_messages latest
                    INDEXED BY orchestration_v2_projection_messages_latest_user_authored_idx
                  WHERE latest.thread_id = t.thread_id AND latest.role = 'user'
                    AND ${sql.literal(userAuthoredMessageSql("latest"))}
                    AND json_extract(latest.payload_json, '$.creationSource') IS NOT 'server'
                  ORDER BY latest.updated_at DESC, latest.message_id DESC
                  LIMIT 1
                ) AS msg_rowid
                FROM orchestration_v2_projection_threads t
                WHERE t.thread_id IN ${sql.in(uncachedRequestThreadIds)}
                ORDER BY msg_rowid
              )
              SELECT
                  m.thread_id,
                  m.message_id,
                  substr(json_extract(m.payload_json, '$.text'), 1, ${SHELL_REQUEST_CHARS}) AS request
              FROM latest_req
              CROSS JOIN orchestration_v2_projection_messages m ON m.rowid = latest_req.msg_rowid
              WHERE latest_req.msg_rowid IS NOT NULL
            `;
      // Walk the creation index back to the last two visible messages, skipping withdrawn
      // replies just as createdChatPreview does. Tool history never enters the read.
      const readPreviewRows =
        uncachedCreatedChatIds.length === 0
          ? Effect.succeed(
              [] as ReadonlyArray<{ readonly thread_id: string; readonly preview: string | null }>,
            )
          : sql<{ readonly thread_id: string; readonly preview: string | null }>`
        SELECT t.thread_id, (
          SELECT substr(json_extract(recent.payload_json, '$.text'), 1, 280)
          FROM (
            SELECT m.role, m.payload_json, m.created_at, m.message_id
            FROM orchestration_v2_projection_messages m
            WHERE m.thread_id = t.thread_id
              AND (m.role <> 'assistant' OR json_extract(m.payload_json, '$.text') <> '')
            ORDER BY m.created_at DESC, m.message_id DESC LIMIT 2
          ) recent
          WHERE recent.role = 'assistant'
          ORDER BY recent.created_at DESC, recent.message_id DESC LIMIT 1
        ) AS preview
        FROM orchestration_v2_projection_threads t WHERE t.thread_id IN ${sql.in(uncachedCreatedChatIds)}
      `;

      const finalizeBoxes = (input: {
        readonly topLevel: boolean;
        readonly stepRows: ReadonlyArray<{
          readonly run_id: string;
          readonly type: string;
          readonly status: string;
          readonly started_at: string | null;
          readonly updated_at: string;
          readonly detail: string | null;
        }>;
        readonly readReplyRows: ReadonlyArray<{
          readonly run_id: string;
          readonly reply_tail: string | null;
          readonly reply_head: string | null;
        }>;
        readonly requestRows: ReadonlyArray<{
          readonly thread_id: string;
          readonly message_id: string;
          readonly request: string | null;
        }>;
        readonly previews: ReadonlyArray<{
          readonly thread_id: string;
          readonly preview: string | null;
        }>;
      }) =>
        Effect.gen(function* () {
          // First, while no write can have come between the read and this.
          if (input.topLevel && messageBoxWriteEpoch === readEpoch) {
            const readRequestByThreadId = new Map(
              input.requestRows.map((row) => [row.thread_id, row] as const),
            );
            for (const threadId of uncachedRequestThreadIds) {
              const key = requestKeyByThreadId.get(threadId);
              if (key === undefined) continue;
              const row = readRequestByThreadId.get(threadId);
              rememberLatestRequest(
                threadId,
                key,
                row && row.request !== null ? { id: row.message_id, text: row.request } : null,
              );
            }
            const readPreviewByThreadId = new Map(
              input.previews.map((row) => [row.thread_id, row.preview] as const),
            );
            for (const threadId of uncachedCreatedChatIds) {
              const key = createdChatKeyByThreadId.get(threadId);
              if (key === undefined) continue;
              rememberCreatedChatPreview(
                threadId,
                key,
                readPreviewByThreadId.get(threadId) ?? null,
              );
            }
          }
          const readReplyByRunId = new Map(
            input.readReplyRows.map((row) => [row.run_id, row] as const),
          );
          let visited = 0;
          let sliceStart = performance.now();
          for (const runId of replyRunIds) {
            const working = workingRunIds.has(runId);
            const row = readReplyByRunId.get(runId);
            // Classify completed replies only. Active runs still show their latest preview.
            const cached = working ? undefined : completedReplyCache.get(runId);
            const reply = cached ?? {
              attention:
                working || row?.reply_tail == null ? null : sessionBoxAttention(row.reply_tail),
              preview: row?.reply_head == null ? null : messagePreviewLine(row.reply_head),
            };
            repliesByRunId.set(runId, reply);
            if (input.topLevel && !working && cached === undefined)
              rememberCompletedReply(runId, reply);
            // Runs with no reply have nothing to classify. Use the same time budget as the
            // rows themselves so cheap lookups don't each wait behind dozens of busy turns.
            if (shouldYieldSnapshot(++visited, sliceStart)) {
              yield* Effect.yieldNow;
              sliceStart = performance.now();
            }
          }
          return buildBoxData({
            stepRows: input.stepRows,
            requestRows: input.requestRows,
            previews: input.previews,
          });
        });

      const readAllBoxRows = NodeSqliteClient.readTogether({
        stepRows: readStepRows,
        readReplyRows: readAllReplyRows,
        requestRows: readRequestRows,
        previews: readPreviewRows,
      });
      const run =
        options?.inTransaction !== undefined
          ? Effect.gen(function* () {
              // Nested in an outer transaction, the snapshot is older than `readEpoch`,
              // or on the writer may hold uncommitted rows: read, but never cache.
              const transaction = yield* Effect.serviceOption(sql.transactionService);
              const topLevel = Option.isNone(transaction) || transaction.value[1] === 0;
              const rows = yield* readAllBoxRows;
              return yield* finalizeBoxes({
                topLevel,
                ...rows,
              });
            })
          : Effect.gen(function* () {
              const transaction = yield* Effect.serviceOption(sql.transactionService);
              // The box read opens its own transaction below. Any transaction here belongs
              // to the caller and may still roll back, even at depth zero.
              const topLevel = Option.isNone(transaction);
              // Overlap cold reply and request reads on two reader workers when both are large,
              // leaving the third worker free for interactive reads.
              const overlapReaders =
                topLevel && replyRunIds.length >= 64 && uncachedRequestThreadIds.length >= 64;
              if (overlapReaders) {
                const [readReplyRows, rest] = yield* Effect.all(
                  [
                    sql.withTransaction(readAllReplyRows).pipe(NodeSqliteClient.readOnly),
                    sql
                      .withTransaction(
                        NodeSqliteClient.readTogether({
                          stepRows: readStepRows,
                          requestRows: readRequestRows,
                          previews: readPreviewRows,
                        }),
                      )
                      .pipe(NodeSqliteClient.readOnly),
                  ],
                  { concurrency: 2 },
                );
                return yield* finalizeBoxes({
                  topLevel,
                  stepRows: rest.stepRows,
                  readReplyRows,
                  requestRows: rest.requestRows,
                  previews: rest.previews,
                });
              }
              return yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const rows = yield* readAllBoxRows;
                    return yield* finalizeBoxes({
                      topLevel,
                      ...rows,
                    });
                  }),
                )
                .pipe(NodeSqliteClient.readOnly);
            });

      return run.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read session box data for the shell.", {
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
    };

    const forkCountsByThreadId = (rows: readonly ShellRunItemCountRow[]) => {
      const itemCountsByThreadId = new Map<ThreadId, Map<RunId, number>>();
      for (const row of rows) {
        const threadId = ThreadId.make(row.thread_id);
        const runId = RunId.make(row.run_id);
        const existing = itemCountsByThreadId.get(threadId) ?? new Map<RunId, number>();
        existing.set(runId, row.item_count);
        itemCountsByThreadId.set(threadId, existing);
      }
      return itemCountsByThreadId;
    };

    const pendingBackgroundDataByThreadId = (input: {
      readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
      readonly pendingTurnItemRows: ReadonlyArray<
        PayloadRow & { readonly thread_id: string; readonly held_run_payload_json?: string | null }
      >;
      readonly liveChildSubagentRows: ReadonlyArray<ShellLiveChildSubagentRow>;
      readonly leaveOutUnreadable?: boolean | undefined;
    }) =>
      Effect.gen(function* () {
        const readable = (threadId: string) =>
          input.leaveOutUnreadable === true
            ? withoutUnreadable(threadId)
            : <A, E, R>(read: Effect.Effect<A, E, R>) => Effect.asSome(read);
        const providerThreadsByThreadId = new Map<
          ThreadId,
          Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
        >();
        for (const row of input.providerThreadRows) {
          const read = yield* readable(row.thread_id)(
            decodeProviderThreadPayload(row.payload_json),
          );
          if (Option.isNone(read)) continue;
          const providerThread = read.value;
          const threadId =
            row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
          if (threadId === null) {
            continue;
          }
          const existing = providerThreadsByThreadId.get(threadId) ?? [];
          existing.push(providerThread);
          providerThreadsByThreadId.set(threadId, existing);
        }

        const childRuns = new Map<string, PendingBackgroundChildRun>();
        const seenItems = new Set<string>();
        const pendingTurnItemsByThreadId = new Map<ThreadId, Array<OrchestrationV2TurnItem>>();
        for (const row of input.pendingTurnItemRows) {
          if (row.held_run_payload_json != null && !childRuns.has(row.held_run_payload_json)) {
            const run = yield* readable(row.thread_id)(decodeRunPayload(row.held_run_payload_json));
            if (Option.isSome(run)) childRuns.set(row.held_run_payload_json, run.value);
          }
          if (seenItems.has(row.payload_json)) continue;
          seenItems.add(row.payload_json);
          const item = yield* readable(row.thread_id)(decodeTurnItemPayload(row.payload_json));
          if (Option.isNone(item)) continue;
          const turnItem = projectTurnItemForWire(item.value);
          const threadId = ThreadId.make(row.thread_id);
          const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
          existing.push(turnItem);
          pendingTurnItemsByThreadId.set(threadId, existing);
        }

        const liveChildSubagentsByThreadId = new Map<ThreadId, Array<ShellSubagent>>();
        for (const row of input.liveChildSubagentRows) {
          const threadId = ThreadId.make(row.thread_id);
          const existing = liveChildSubagentsByThreadId.get(threadId) ?? [];
          const childThreadId =
            row.child_thread_id === null ? null : ThreadId.make(row.child_thread_id);
          existing.push({
            id: NodeId.make(row.subagent_id),
            ...(row.remote_environment_id
              ? { remote: { environmentId: EnvironmentId.make(row.remote_environment_id) } }
              : {}),
            outcomes: {
              completed: row.finished_siblings,
              failed: row.failed_siblings,
              stopped: row.stopped_siblings,
            },
            runId: row.run_id,
            origin: "app_owned",
            childThreadId,
            startedAt: row.started_at === null ? null : DateTime.makeUnsafe(row.started_at),
            status: row.status,
            ...(row.child_status === null ? {} : { childActivity: { status: row.child_status } }),
            ...(row.wake_state === null ? {} : { completionDelivery: { state: row.wake_state } }),
            title: row.title,
            prompt: row.prompt ?? "",
            ...(row.limit_reset_at === null || row.limit_plan_name === null
              ? {}
              : {
                  usageLimitPause: { resetAt: row.limit_reset_at, planName: row.limit_plan_name },
                }),
          });
          liveChildSubagentsByThreadId.set(threadId, existing);
        }

        return {
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
          liveChildSubagentsByThreadId,
          childRuns: [...childRuns.values()],
        };
      });

    const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Settlement needs activity timestamps, not item counts, run history,
            // provider sessions or inherited fork rows. Reject parked and busy
            // threads before loading the remaining candidates' background work.
            const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, t.payload_json,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                  INDEXED BY orchestration_v2_projection_messages_latest_user_authored_idx
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND ${sql.literal(userAuthoredMessageSql("message"))}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}
              AND t.archived_at IS NULL
              AND json_extract(t.payload_json, '$.settledOverride') IS NULL
              AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
              AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs active
                WHERE active.thread_id = t.thread_id
                  AND active.status IN ('preparing', 'starting', 'running', 'waiting')
              )
              -- Settling would cancel the retry a failed turn waits for.
              AND NOT (r.status IS 'failed' AND
                json_extract(r.payload_json, '$.automaticProviderRetry.status') IS 'scheduled')
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id AND request.status = 'pending'
              )
              -- An open secret card waits for the user like a question does.
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_pending_secret_requests secret
                  INDEXED BY orchestration_v2_pending_secret_requests_thread_idx
                WHERE secret.thread_id = t.thread_id
              )
              -- A failed turn that is tried again by itself is not over yet.
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_dispatch_idx
                WHERE thread_id = t.thread_id AND ${sql.literal(retryStatusSql)} = 'scheduled'
              )
              -- A queued run whose user message is a regular one blocks the
              -- settle command ("has a queued message"), so selecting such a
              -- thread only produces a dispatch failure on every sweep.
              -- Messages carrying a notification or a delegated completion are
              -- automatic and settle cancels them, so they do not block.
              -- Mirrors the settle command's queue check and
              -- projectionHasBlockingQueuedRun; keep the three in step.
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs queued
                WHERE queued.thread_id = t.thread_id
                  AND queued.status = 'queued'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages message
                    WHERE message.thread_id = t.thread_id
                      AND message.message_id = json_extract(queued.payload_json, '$.userMessageId')
                      AND (
                        json_extract(message.payload_json, '$.notification') IS NOT NULL
                        OR json_extract(message.payload_json, '$.delegatedCompletion') IS NOT NULL
                      )
                  )
              )
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
            if (rows.length === 0) return [];
            const threadIds = rows.map((row) => ThreadId.make(row.thread_id));
            const {
              providerThreadsByThreadId,
              pendingTurnItemsByThreadId,
              liveChildSubagentsByThreadId,
              childRuns,
            } = yield* pendingBackgroundDataByThreadId({
              providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
              pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
              liveChildSubagentRows: yield* selectShellLiveChildSubagentRows(threadIds),
            });
            return yield* Effect.forEach(rows, (row) =>
              Effect.gen(function* () {
                const thread = yield* decodeListedThread(row.thread_id, row.payload_json);
                const status = shellStatusFromStoredRunStatus(row.latest_run_status);
                const latestRunId =
                  row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
                return {
                  ...thread,
                  pinnedAt: thread.pinnedAt ?? null,

                  autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
                  snoozedUntil: thread.snoozedUntil ?? null,
                  snoozedAt: thread.snoozedAt ?? null,
                  status,
                  latestRunId,
                  latestRunRequestedAt:
                    row.latest_run_requested_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_requested_at),
                  latestRunStartedAt:
                    row.latest_run_started_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_started_at),
                  latestRunCompletedAt:
                    row.latest_run_completed_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_completed_at),
                  latestUserMessageAt:
                    row.latest_user_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_user_message_at),
                  latestUserAuthoredMessageAt:
                    row.latest_user_authored_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_user_authored_message_at),
                  activityRunStatus: null,
                  activityRunStartedAt: null,
                  pendingRuntimeRequest: null,
                  pendingBackgroundTasks: derivePendingBackgroundWork({
                    latestRun:
                      latestRunId === null || status === "idle"
                        ? null
                        : { id: latestRunId, ordinal: 0, status },
                    providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
                    turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
                    activeProviderThreadId: thread.activeProviderThreadId,
                    hasActiveRun: false,
                    pullRequests: thread.pullRequests,
                    childRuns,
                    subagents: liveChildSubagentsByThreadId.get(thread.id) ?? [],
                  }),
                } satisfies ProjectionSettlementCandidate;
              }),
            );
          }),
        )
        .pipe(
          NodeSqliteClient.backgroundRead,
          Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
        );

    const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] = (
      threadId,
    ) =>
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          ${threadId === undefined ? sql`INDEXED BY orchestration_v2_projection_threads_pull_requests_idx` : sql``}
          WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
            AND archived_at IS NULL
            AND ${sql.literal(linkedPullRequestSql)}
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeThreadPayload(row.payload_json).pipe(
            Effect.map((thread): ProjectionThreadPullRequests => ({
              id: thread.id,
              projectId: thread.projectId,
              lineage: thread.lineage,
              settledOverride: thread.settledOverride,
              settledAt: thread.settledAt,
              pullRequests: thread.pullRequests ?? [],
            })),
          ),
        );
      }).pipe(
        NodeSqliteClient.backgroundRead,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    const getExecutionResources: ProjectionStoreV2Shape["getExecutionResources"] = (
      threadId,
      pinsOnly,
    ) =>
      Effect.gen(function* () {
        // Ownership reads never materialize task prompts, results, or thread history.
        const rows = yield* sql<{
          task_id: string;
          owner_id: string;
          child_id: string;
          task_status: OrchestrationV2Subagent["status"];
          cwd: string | null;
        }>`
          SELECT task.subagent_id AS task_id, task.thread_id AS owner_id,
            task.child_thread_id AS child_id, COALESCE(json_extract(task.payload_json, '$.childActivity.status'), task.status) AS task_status,
            COALESCE(json_extract(child.payload_json, '$.worktreePath'), project.workspace_root) AS cwd
          FROM orchestration_v2_projection_subagents AS task
          LEFT JOIN orchestration_v2_projection_threads AS child ON child.thread_id = task.child_thread_id
          LEFT JOIN projection_projects AS project ON project.project_id = child.project_id
          WHERE ${threadId === undefined ? sql`1 = 1` : sql`task.thread_id = ${threadId}`}
            AND ${pinsOnly === true ? sql`COALESCE(json_extract(task.payload_json, '$.childActivity.status'), task.status) NOT IN ('completed', 'failed', 'cancelled', 'interrupted')` : sql`1 = 1`}
            AND task.child_thread_id IS NOT NULL
            AND json_extract(task.payload_json, '$.origin') = 'app_owned'
            AND json_extract(task.payload_json, '$.remote') IS NULL
        `;
        return rows.map((row) =>
          localExecutionResource(
            {
              id: NodeId.make(row.task_id),
              threadId: ThreadId.make(row.owner_id),
              childThreadId: ThreadId.make(row.child_id),
              status: row.task_status,
            },
            row.cwd,
          ),
        );
      }).pipe(
        // For every chat this reads the prompt and result of each subagent there ever was. Only
        // clean-ups ask that, and old rows come from disk. Stop asks for one chat, by index.
        (read) => (threadId === undefined ? NodeSqliteClient.backgroundRead(read) : read),
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
      );

    // One read for the whole set: a chat can own hundreds of finished subagents, and dispatching
    // a stop to each one held its effect lane (and the stopped run's checkpoint) for 41 s.
    const getSubagentThreadsWithLiveWork: ProjectionStoreV2Shape["getSubagentThreadsWithLiveWork"] =
      (threadIds, liveThreadIds) =>
        threadIds.length === 0
          ? Effect.succeed(new Set<ThreadId>())
          : sql<{ readonly root_id: string }>`
              WITH RECURSIVE tree(root_id, thread_id, depth) AS (
                SELECT value, value, 0 FROM json_each(${encodeIdList(threadIds)})
                UNION
                SELECT tree.root_id, task.child_thread_id, tree.depth + 1
                FROM tree
                JOIN orchestration_v2_projection_subagents AS task
                  ON task.thread_id = tree.thread_id
                WHERE task.child_thread_id IS NOT NULL AND tree.depth < 16
              )
              SELECT DISTINCT tree.root_id AS root_id
              FROM tree
              WHERE tree.thread_id IN (SELECT value FROM json_each(${encodeIdList(liveThreadIds)}))
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS run
                  WHERE run.thread_id = tree.thread_id
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = tree.thread_id
                    AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND item.status IN ('pending', 'running', 'waiting')
                )
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS live_task
                  WHERE live_task.thread_id = tree.thread_id
                    AND COALESCE(json_extract(live_task.payload_json, '$.childActivity.status'), live_task.status)
                      NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
                )
            `.pipe(
              Effect.map((rows) => new Set(rows.map((row) => ThreadId.make(row.root_id)))),
              Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
            );

    const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) => {
      const project = options?.protectProjectId;
      // An explicit null means the project folder. For cleanup, keep missing or damaged
      // paths as empty strings so they cannot disappear in the IS NOT NULL filter.
      const location =
        project === undefined
          ? sql`json_extract(payload_json, '$.worktreePath')`
          : sql`CASE WHEN json_valid(payload_json) THEN
            CASE json_type(payload_json, '$.worktreePath')
              WHEN 'null' THEN NULL
              WHEN 'text' THEN json_extract(payload_json, '$.worktreePath')
              ELSE ''
            END
          ELSE '' END`;
      return sql<{
        readonly thread_id: string;
        readonly worktree_path: string;
        readonly guard?: number;
      }>`
        SELECT thread_id, ${location} AS worktree_path
          ${
            project === undefined
              ? sql``
              : sql`,
            (t.project_id IS ${project} OR NOT EXISTS (
              SELECT 1 FROM projection_projects p WHERE p.project_id = t.project_id
            )) AS guard`
          }
        FROM orchestration_v2_projection_threads AS t
        WHERE worktree_path IS NOT NULL
          ${options?.includeDeleted ? sql`` : sql`AND deleted_at IS NULL`}
          ${options?.includeArchived ? sql`` : sql`AND archived_at IS NULL`}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
        Effect.flatMap((rows) => {
          const paths = [];
          for (const row of rows) {
            const threadId = ThreadId.make(row.thread_id);
            if (project !== undefined && !row.worktree_path.trim()) {
              if (row.guard)
                return Effect.fail(
                  new ProjectionStoreReadError({
                    threadId,
                    cause: "Cannot tell which worktree this chat uses.",
                  }),
                );
              continue;
            }
            paths.push({ threadId, worktreePath: row.worktree_path });
          }
          return Effect.succeed(paths);
        }),
      );
    };

    const shellThreadStateFromRow = (input: {
      readonly childRuns: ReadonlyArray<PendingBackgroundChildRun>;
      readonly row: ShellThreadRow;
      readonly itemCountsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2TurnItem>
      >;
      readonly liveChildSubagentsByThreadId: ReadonlyMap<ThreadId, ReadonlyArray<ShellSubagent>>;
      readonly parseUtc?: (iso: string) => DateTime.Utc;
    }) =>
      Effect.gen(function* () {
        const {
          childRuns,
          row,
          itemCountsByThreadId,
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
          liveChildSubagentsByThreadId,
          parseUtc = DateTime.makeUnsafe,
        } = input;
        const thread = yield* decodeListedThread(row.thread_id, row.payload_json);
        const pendingRuntimeRequest = shownPendingInput(
          row.pending_request_payload_json === null
            ? null
            : yield* decodeRuntimeRequestPayload(row.pending_request_payload_json),
          row.pending_secret_request_payload_json === null
            ? null
            : secretRequestAsPendingInput(
                yield* decodeTurnItemPayload(row.pending_secret_request_payload_json),
              ),
        );
        let terminalFailureItem =
          row.terminal_failure_payload_json === null
            ? null
            : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
        let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
        let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
        let latestRunRequestedAt =
          row.latest_run_requested_at === null ? null : parseUtc(row.latest_run_requested_at);
        let latestRunStartedAt =
          row.latest_run_started_at === null ? null : parseUtc(row.latest_run_started_at);
        let latestRunCompletedAt =
          row.latest_run_completed_at === null ? null : parseUtc(row.latest_run_completed_at);
        if (row.blocking_run_id !== null) {
          const blockingFailure =
            row.blocking_failure_payload_json === null
              ? null
              : yield* decodeTurnItemPayload(row.blocking_failure_payload_json).pipe(
                  Effect.orElseSucceed(() => null),
                );
          const blocksQueue =
            threadErrorSummary(
              blockingFailure?.type === "error" ? blockingFailure.failure : null,
              row.last_error,
            ).lastErrorClass === "usage_limit";
          if (
            (blocksQueue && blockingFailure !== null) ||
            (latestRunStatus === "cancelled" && latestRunStartedAt === null)
          ) {
            terminalFailureItem = blockingFailure;
            latestRunId = RunId.make(row.blocking_run_id);
            latestRunStatus = "failed";
            latestRunRequestedAt =
              row.blocking_run_requested_at === null
                ? null
                : parseUtc(row.blocking_run_requested_at);
            latestRunStartedAt =
              row.blocking_run_started_at === null ? null : parseUtc(row.blocking_run_started_at);
            latestRunCompletedAt =
              row.blocking_run_completed_at === null
                ? null
                : parseUtc(row.blocking_run_completed_at);
          }
        }
        const activeRunningRunId =
          row.active_run_id !== null && row.active_run_status === "running"
            ? RunId.make(row.active_run_id)
            : null;
        const pendingTurnItems = pendingTurnItemsByThreadId.get(thread.id) ?? [];
        const longRunningWork = longRunningWorkForShell({
          runs:
            row.activity_run_status !== null && row.active_run_id !== null
              ? [{ id: RunId.make(row.active_run_id), ordinal: 0, status: "running" }]
              : [],
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          turnItems: pendingTurnItems,
          activeProviderThreadId: thread.activeProviderThreadId,
          pullRequests: thread.pullRequests,
          childRuns,
          subagents: liveChildSubagentsByThreadId.get(thread.id) ?? [],
        });
        const pendingBackgroundTasks = [
          ...derivePendingBackgroundWork({
            latestRun:
              latestRunId === null || latestRunStatus === "idle"
                ? null
                : {
                    id: latestRunId,
                    ordinal: 0,
                    status: latestRunStatus,
                  },
            runs:
              row.active_run_id !== null
                ? [{ id: RunId.make(row.active_run_id), ordinal: 0, status: "running" }]
                : [],
            providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
            turnItems: pendingTurnItems,
            activeProviderThreadId: thread.activeProviderThreadId,
            hasActiveRun: row.active_run_id !== null,
            pullRequests: thread.pullRequests,
            childRuns,
            subagents: liveChildSubagentsByThreadId.get(thread.id) ?? [],
          }),
        ];
        return {
          thread,
          latestRunId,
          latestRunStatus,
          latestRunRequestedAt,
          latestRunStartedAt,
          latestRunCompletedAt,
          activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
          ...(row.active_run_provider_instance_id
            ? {
                activeRunProviderInstanceId: ProviderInstanceId.make(
                  row.active_run_provider_instance_id,
                ),
              }
            : {}),
          ...overviewThreadWaitFields({
            activeRun:
              activeRunningRunId === null ? null : { id: activeRunningRunId, status: "running" },
            turnItems: pendingTurnItems,
          }),
          ...turnWaitShellField({
            activeRun:
              activeRunningRunId === null ? null : { id: activeRunningRunId, status: "running" },
            turnItems: pendingTurnItems,
            runningSubagentCount: longRunningWork.runningSubagentCount,
          }),
          ...antigravityCommandWaitFields({
            runId: activeRunningRunId,
            providerThreadId: thread.activeProviderThreadId,
            turnItems: pendingTurnItems,
          }),
          activityRunStartedAt:
            row.activity_run_started_at === null ? null : parseUtc(row.activity_run_started_at),
          activityRunStatus:
            row.activity_run_status === "preparing" ||
            row.activity_run_status === "starting" ||
            row.activity_run_status === "running" ||
            row.activity_run_status === "waiting"
              ? row.activity_run_status
              : null,
          ...threadErrorSummary(
            terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
            row.last_error,
          ),
          ...providerRetryShellField(terminalFailureItem),
          pendingRuntimeRequest,
          latestUserMessageAt:
            row.latest_user_message_at === null ? null : parseUtc(row.latest_user_message_at),
          latestUserAuthoredMessageAt:
            row.latest_user_authored_message_at === null
              ? null
              : parseUtc(row.latest_user_authored_message_at),
          hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
          pendingBackgroundTasks: withFinishedSiblings(
            pendingBackgroundTasks,
            liveChildSubagentsByThreadId.get(thread.id) ?? [],
          ),
          longRunningWork,
          providerInstanceHistory: providerInstanceHistoryForShell({
            threadId: thread.id,
            providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          }),
          ...activeProviderFieldsForShell(
            providerThreadsByThreadId.get(thread.id) ?? [],
            thread.activeProviderThreadId,
          ),
          itemCount: row.item_count,
          runlessItemCount: row.runless_item_count,
          updatedAt: thread.updatedAt,
          prefixCountByRunId: itemCountsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
        } satisfies ShellThreadState;
      });

    const shellSnapshotReadError = (cause: unknown) =>
      new ProjectionStoreReadError({ threadId: ThreadId.make("thread:shell"), cause });

    /**
     * The subagents chats wait for with a tool call right now. The idle ones stay in the list
     * too, so the overview can tell that such a wait is over.
     */
    const readSubagentsNamedInWaits = Effect.gen(function* () {
      const calls = yield* sql<{
        readonly thread_id: string;
        readonly tool: string | null;
        readonly reference: unknown;
      }>`
        SELECT item.thread_id, json_extract(item.payload_json, '$.toolName') AS tool,
          json_extract(item.payload_json, '$.input.threadId') AS reference
        FROM orchestration_v2_projection_runs r
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        CROSS JOIN orchestration_v2_projection_turn_items item
          INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
          ON item.thread_id = r.thread_id AND item.run_id = r.run_id
        WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND r.status = 'running'
          AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
          AND item.type = 'dynamic_tool' AND json_valid(item.payload_json)
      `;
      const waits = calls.flatMap(({ thread_id, tool, reference }) =>
        typeof reference === "string" && resolveT3McpToolId(tool) === "t3_thread_wait"
          ? [{ thread_id, reference: parseThreadLinkHref(reference) ?? reference }]
          : [],
      );
      if (waits.length === 0) return [];
      const references = new Set(waits.map((wait) => wait.reference));
      // Ids alone: a lead can have thousands of finished subagents.
      const children = yield* sql<{
        readonly subagent_id: string;
        readonly child_thread_id: string;
      }>`
        SELECT subagent_id, child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id IN ${sql.in([...new Set(waits.map((wait) => wait.thread_id))])}
          AND child_thread_id IS NOT NULL
      `;
      return children
        .filter(
          (child) =>
            references.has(child.child_thread_id) ||
            references.has(child.subagent_id) ||
            references.has(delegatedTaskHandle(child.subagent_id)),
        )
        .map((child) => child.child_thread_id);
    });

    const selectShellThreadIds = (options: ShellSnapshotOptions | undefined) =>
      Effect.gen(function* () {
        // Pick the output order first. Hydrate nearby index keys together to
        // avoid revisiting the same history pages in time-ordered cohorts.
        const { withCandidates, threads, filter } = shellThreadScope(
          undefined,
          options,
          undefined,
          true,
          options?.omitIdleSubagents === "all" ? yield* readSubagentsNamedInWaits : [],
        );
        return (yield* sql<{ readonly thread_id: string }>`
          ${withCandidates} SELECT t.thread_id FROM ${threads} ${filter}
        `).map((row) => ThreadId.make(row.thread_id));
      });

    const readShellSnapshotRows = (
      options: ShellSnapshotOptions | undefined,
      selected?: ReadonlyArray<ThreadId>,
    ) =>
      Effect.gen(function* () {
        const targetIds = selected ?? (yield* selectShellThreadIds(options));
        const hoistPendingSecrets = targetIds.length > 256;
        const pendingSecretsByThreadId = hoistPendingSecrets
          ? new Map(
              (yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
                  WITH pending_secret AS MATERIALIZED (
                    SELECT thread_id, turn_item_id,
                      ROW_NUMBER() OVER (
                        PARTITION BY thread_id ORDER BY updated_at DESC, turn_item_id DESC
                      ) AS rank
                    FROM orchestration_v2_pending_secret_requests
                      INDEXED BY orchestration_v2_pending_secret_requests_thread_idx
                  )
                  SELECT pending.thread_id, secret.payload_json
                  FROM pending_secret pending
                  CROSS JOIN orchestration_v2_projection_turn_items secret
                    ON secret.turn_item_id = pending.turn_item_id
                  WHERE pending.rank = 1
                `).map((row) => [row.thread_id, row.payload_json] as const),
            )
          : undefined;
        const skipItemCounts = options?.skipItemCounts === true;
        const hydratedRows = (yield* NodeSqliteClient.readTogether(
          EffectArray.chunksOf(targetIds.toSorted(), hoistPendingSecrets ? 512 : 256).map((ids) =>
            selectShellThreadRows(
              undefined,
              options,
              ids,
              hoistPendingSecrets,
              skipItemCounts ? 0 : undefined,
            ),
          ),
        ))
          .flat()
          .map((row) => {
            const secretPayload = pendingSecretsByThreadId?.get(row.thread_id);
            return secretPayload === undefined
              ? row
              : { ...row, pending_secret_request_payload_json: secretPayload };
          });
        const targetThreadIds = new Set(targetIds);
        const rowsByThreadId = new Map(
          hydratedRows.map((row) => [ThreadId.make(row.thread_id), row] as const),
        );
        const threadRows = targetIds
          .map((id) => rowsByThreadId.get(id))
          .filter((row) => row !== undefined);
        // Navigation needs one visible item. A fork's own items suffice, otherwise
        // its direct source contributes the fork marker even with an empty prefix.
        const needsOnlyOneItem = options?.itemCountLimit === 1;
        const pendingSourceIds = skipItemCounts
          ? []
          : threadRows.flatMap((row) =>
              row.forked_from_run_source_thread_id === null ||
              (needsOnlyOneItem && row.item_count > 0)
                ? []
                : [ThreadId.make(row.forked_from_run_source_thread_id)],
            );
        while (pendingSourceIds.length > 0) {
          const sourceId = pendingSourceIds.pop();
          if (sourceId === undefined || rowsByThreadId.has(sourceId)) continue;
          const source = (yield* selectShellThreadRows(sourceId, {
            itemCountLimit: options?.itemCountLimit,
            ...(options?.leaveOutUnreadable ? { leaveOutUnreadable: true } : {}),
          }))[0];
          if (source === undefined) continue;
          rowsByThreadId.set(sourceId, source);
          threadRows.push(source);
          if (!needsOnlyOneItem && source.forked_from_run_source_thread_id !== null) {
            pendingSourceIds.push(ThreadId.make(source.forked_from_run_source_thread_id));
          }
        }
        const threadIds = [...rowsByThreadId.keys()];
        const readForThreadIds = <A>(
          read: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, unknown>,
        ) =>
          NodeSqliteClient.readTogether(EffectArray.chunksOf(threadIds, 512).map(read)).pipe(
            Effect.map((batches) => batches.flat()),
          );
        const [
          itemCountRows,
          sequenceRows,
          providerThreadRows,
          pendingTurnItemRows,
          liveChildSubagentRows,
        ] = yield* NodeSqliteClient.readTogether([
          // Only exact totals need the length of each inherited prefix.
          selectForkCounts(skipItemCounts || needsOnlyOneItem ? [] : threadRows),
          sql<{ readonly snapshot_sequence: number | null }>`
        SELECT MAX(sequence) AS snapshot_sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_application_sequence
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
      `,
          readForThreadIds(selectShellProviderThreadRows),
          readForThreadIds((ids) =>
            selectShellPendingTurnItemRows(ids, options?.leaveOutUnreadable),
          ),
          readForThreadIds(selectShellLiveChildSubagentRows),
        ]);
        return {
          targetThreadIds,
          skipItemCounts,
          itemCountLimit: options?.itemCountLimit,
          omitIdleSubagents: options?.omitIdleSubagents,
          leaveOutUnreadable: options?.leaveOutUnreadable,
          completedRepliesSince: options?.completedRepliesSince,
          // Family rows stand in for idle children the shell omitted, so they keep their
          // boxes. Worktree reads only want ids and branches.
          includeBoxes:
            !skipItemCounts &&
            options?.skipSessionBoxReads !== true &&
            options?.allSubagentThreads !== true &&
            options?.worktreePath === undefined,
          threadRows,
          itemCountRows,
          sequenceRows,
          providerThreadRows,
          pendingTurnItemRows,
          liveChildSubagentRows,
        };
      }).pipe(Effect.withSpan("ProjectionStore.readShellSnapshotRows"));

    const decodeShellSnapshot = ({
      targetThreadIds,
      skipItemCounts,
      itemCountLimit,
      omitIdleSubagents,
      leaveOutUnreadable,
      includeBoxes,
      completedRepliesSince,
      threadRows,
      itemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
      liveChildSubagentRows,
    }: Effect.Success<ReturnType<typeof readShellSnapshotRows>>) =>
      Effect.gen(function* () {
        const itemCountsByThreadId = forkCountsByThreadId(itemCountRows);
        const {
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
          liveChildSubagentsByThreadId,
          childRuns,
        } = yield* pendingBackgroundDataByThreadId({
          providerThreadRows,
          pendingTurnItemRows,
          liveChildSubagentRows,
          leaveOutUnreadable,
        });
        const utcCache = new Map<string, DateTime.Utc>();
        const parseUtc = (iso: string): DateTime.Utc => {
          const cached = utcCache.get(iso);
          if (cached !== undefined) return cached;
          const parsed = DateTime.makeUnsafe(iso);
          if (utcCache.size < 8_192) utcCache.set(iso, parsed);
          return parsed;
        };
        const states = (yield* Effect.forEach(threadRows, (row) => {
          const state = shellThreadStateFromRow({
            childRuns,
            row,
            itemCountsByThreadId,
            providerThreadsByThreadId,
            pendingTurnItemsByThreadId,
            liveChildSubagentsByThreadId,
            parseUtc,
          });
          return leaveOutUnreadable === true
            ? withoutUnreadable(row.thread_id)(state)
            : Effect.asSome(state);
        })).flatMap(Option.toArray);
        const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));
        let targetStates = states.filter((state) => targetThreadIds.has(state.thread.id));
        if (omitIdleSubagents !== undefined) {
          const kept = omitIdleSubagentShells(
            targetStates.map((state) => ({
              ...state.thread,
              pinnedMessages: ownPins(state.thread).pinnedMessages,
              status: state.latestRunStatus,
              overviewWaitTargets: state.overviewWaitTargets,
              activityRunStatus: state.activityRunStatus,
              pendingRuntimeRequest: state.pendingRuntimeRequest,
              pendingBackgroundTasks: state.pendingBackgroundTasks,
              hasActionableProposedPlan: state.hasActionableProposedPlan,
            })),
            omitIdleSubagents,
          );
          const keptIds = new Set(kept.map((thread) => thread.id));
          targetStates = targetStates.filter((state) => keptIds.has(state.thread.id));
        }
        // Decoding runs after the rows' read transaction, so without its own reader transaction
        // these reads ran on the writer: synchronous, on the event loop, freezing every client.
        const boxes = includeBoxes
          ? yield* readShellBoxData(targetStates, { completedRepliesSince }).pipe(
              Effect.withSpan("ProjectionStore.readShellBoxes"),
            )
          : undefined;

        const shells = yield* mapSnapshotRows(targetStates, (state) =>
          shellFromState({
            stores,
            state,
            visibleItemCount: skipItemCounts
              ? 0
              : visibleItemCountForShell({
                  threadId: state.thread.id,
                  statesByThreadId,
                  itemCountLimit,
                }),
            ...(boxes === undefined ? {} : { boxes }),
            parseUtc,
          }),
        );

        return {
          schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
          snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0,
          threads: shells.filter((thread) => thread.archivedAt === null),
          archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
        };
      }).pipe(
        Effect.mapError(shellSnapshotReadError),
        Effect.withSpan("ProjectionStore.decodeShellSnapshot"),
      );

    const readShellSnapshot: ProjectionStoreV2Shape["readShellSnapshot"] = (options) =>
      readShellSnapshotRows(options).pipe(
        Effect.mapError(shellSnapshotReadError),
        Effect.map(decodeShellSnapshot),
      );

    const getPullRequestSnapshot: ProjectionStoreV2Shape["getPullRequestSnapshot"] = Effect.fn(
      "ProjectionStore.getPullRequestSnapshot",
    )(function* ({ threadId, unsettledOnly = false, excludeUnlinkedSubagents = false }) {
      const { rows, sequenceRows } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL${
            threadId === undefined
              ? sql` AND json_extract(t.payload_json, '$.archivedAt') IS NULL`
              : sql` AND t.thread_id = ${threadId}`
          }${
            threadId === undefined && excludeUnlinkedSubagents
              ? sql` AND (
                json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                OR json_extract(t.payload_json, '$.createdBy') = 'user'
                OR json_extract(t.payload_json, '$.lastVisitedAt') IS NOT NULL
                OR json_extract(t.payload_json, '$.linkedPullRequest') IS NOT NULL
                OR json_extract(t.payload_json, '$.branchPullRequest') IS NOT NULL
                OR json_array_length(t.payload_json, '$.pullRequests') > 0
              )`
              : sql``
          }${
            unsettledOnly
              ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL
                AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
              : sql``
          }
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
          const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
          SELECT MAX(sequence) AS snapshot_sequence
          FROM orchestration_events INDEXED BY idx_orchestration_events_application_sequence
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        `;
          return { rows, sequenceRows };
        }),
      );
      // Decode after releasing the reader, keeping rows and sequence from the same transaction.
      const threads = yield* Effect.forEach(rows, (row) =>
        decodePullRequestThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
        ),
      );
      return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
    }, Effect.mapError(shellSnapshotReadError));

    const getChatFolders: ProjectionStoreV2Shape["getChatFolders"] = Effect.fn(
      "ProjectionStore.getChatFolders",
    )(function* () {
      const rows = yield* sql<{
        readonly project_id: ProjectId;
        readonly folder: string | null;
        readonly thread_ids: string;
      }>`
        SELECT project_id, folder, json_group_array(DISTINCT thread_id) AS thread_ids
        FROM (
          SELECT t.project_id, t.thread_id, json_extract(t.payload_json, '$.worktreePath') AS folder
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
          UNION ALL
          SELECT t.project_id, t.thread_id, json_extract(scope.payload_json, '$.cwd')
          FROM orchestration_v2_projection_checkpoint_scopes scope
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = scope.thread_id
          WHERE t.deleted_at IS NULL
          UNION ALL
          SELECT t.project_id, t.thread_id, json_extract(session.payload_json, '$.cwd')
          FROM orchestration_v2_projection_provider_sessions session
          CROSS JOIN orchestration_v2_projection_provider_session_bindings binding
            ON binding.provider_session_id = session.provider_session_id
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = binding.thread_id
          WHERE t.deleted_at IS NULL AND session.status <> 'stopped'
        )
        GROUP BY project_id, folder
      `.pipe(NodeSqliteClient.readOnly);
      return yield* Effect.forEach(rows, (row) =>
        decodeThreadIds(row.thread_ids).pipe(
          Effect.map((threadIds) => ({
            projectId: row.project_id,
            folder: row.folder,
            threadIds,
          })),
        ),
      );
    }, Effect.mapError(shellSnapshotReadError));

    const getThreadWorkspaces: ProjectionStoreV2Shape["getThreadWorkspaces"] = Effect.fn(
      "ProjectionStore.getThreadWorkspaces",
    )(function* () {
      // Startup needs only folders. Keep other metadata on the reader and skip a bad
      // path without losing every other chat's project instructions.
      const rows = yield* sql`
        SELECT thread_id AS id, project_id AS projectId,
          json_extract(payload_json, '$.worktreePath') AS worktreePath
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND CASE WHEN json_valid(payload_json)
          THEN json_type(payload_json, '$.worktreePath') IN ('text', 'null') ELSE 0 END
      `.pipe(NodeSqliteClient.readOnly);
      return rows.flatMap((row) => Option.toArray(decodeThreadWorkspace(row)));
    }, Effect.mapError(shellSnapshotReadError));

    const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
      sql.withTransaction(readShellSnapshotRows(options)).pipe(
        // Off the event loop; inside an open write transaction it stays on the writer.
        NodeSqliteClient.readOnly,
        Effect.mapError(shellSnapshotReadError),
        Effect.flatMap(decodeShellSnapshot),
      );

    const getChatVisitSnapshot: ProjectionStoreV2Shape["getChatVisitSnapshot"] = (options) =>
      sql
        .withTransaction(
          Effect.all([
            options?.readMarksOnly
              ? Effect.succeed(undefined)
              : readShellSnapshotRows({
                  location: "active",
                  unsettledOnly: true,
                  excludeSubagents: true,
                }),
            // The chats `getShellSnapshot({ location: "active", unsettledOnly: true })` lists.
            sql<{ readonly thread_id: string; readonly last_visited_at: string | null }>`
              SELECT t.thread_id, json_extract(t.payload_json, '$.lastVisitedAt') AS last_visited_at
              FROM orchestration_v2_projection_threads t
              WHERE t.deleted_at IS NULL AND t.archived_at IS NULL${unsettledThreadsOnly()}
            `,
          ]),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(shellSnapshotReadError),
          Effect.flatMap(([rows, markRows]) =>
            Effect.all([
              rows === undefined
                ? Effect.succeed([])
                : decodeShellSnapshot(rows).pipe(Effect.map((snapshot) => snapshot.threads)),
              Effect.forEach(markRows, (row) =>
                decodeReadMark(row.last_visited_at).pipe(
                  Effect.map((lastVisitedAt): ProjectionReadMark => ({
                    threadId: ThreadId.make(row.thread_id),
                    lastVisitedAt,
                  })),
                ),
              ).pipe(Effect.mapError(shellSnapshotReadError)),
            ]),
          ),
          Effect.map(([threads, readMarks]) => ({ threads, readMarks })),
        );

    const getLiveThreadModels: ProjectionStoreV2Shape["getLiveThreadModels"] = Effect.fn(
      "ProjectionStore.getLiveThreadModels",
    )(function* () {
      // The first status list repeats the partial index's own condition word for word:
      // SQLite uses that index only when the query states it.
      const rows = yield* sql<PayloadRow>`
        SELECT t.payload_json FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.archivedAt') IS NULL
          AND t.thread_id IN (
            SELECT r.thread_id FROM orchestration_v2_projection_runs r
            WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              AND r.status <> 'queued'
          )
        ORDER BY t.thread_id ASC
      `;
      return yield* Effect.forEach(rows, (row) =>
        decodeLiveThreadModel(row.payload_json).pipe(
          Effect.map((thread): LiveThreadModel => ({
            threadId: thread.id,
            modelSelection: thread.modelSelection,
          })),
        ),
      );
    }, Effect.mapError(shellSnapshotReadError));

    const getLiveThreadRuns: ProjectionStoreV2Shape["getLiveThreadRuns"] = Effect.fn(
      "ProjectionStore.getLiveThreadRuns",
    )(function* () {
      // Same partial-index condition as getLiveThreadModels, read from the runs side. The
      // model is the run's own: picking another for the chat's next turn doesn't move it.
      const rows = yield* sql<
        PayloadRow & {
          readonly run_id: string;
          readonly status: string;
          readonly thread_id: string;
        }
      >`
        SELECT r.payload_json, r.run_id, r.status, r.thread_id FROM orchestration_v2_projection_runs r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND r.status <> 'queued'
          AND t.deleted_at IS NULL
        ORDER BY t.thread_id ASC
      `;
      const live = rows.flatMap((row) =>
        isLiveRunStatus(row.status) ? [{ ...row, status: row.status }] : [],
      );
      return yield* Effect.forEach(live, (row) =>
        decodeLiveRunModel(row.payload_json).pipe(
          Effect.map((run): LiveThreadRun => ({
            threadId: ThreadId.make(row.thread_id),
            modelSelection: run.modelSelection,
            runId: RunId.make(row.run_id),
            status: row.status,
          })),
        ),
      );
    }, Effect.mapError(shellSnapshotReadError));

    const getRunActivity: ProjectionStoreV2Shape["getRunActivity"] = Effect.fn(
      "ProjectionStore.getRunActivity",
    )(function* (runIds) {
      if (runIds.length === 0) return [];
      // Both by run id: the runs' primary key, and the attempts' (run_id, ordinal) index.
      const runs = yield* sql<{
        readonly run_id: string;
        readonly thread_id: string;
        readonly status: OrchestrationV2Run["status"];
        readonly provider_instance_id: string | null;
      }>`
        SELECT run_id, thread_id, status,
          json_extract(payload_json, '$.providerInstanceId') AS provider_instance_id
        FROM orchestration_v2_projection_runs
        WHERE run_id IN ${sql.in(runIds)}
      `;
      const attempts = yield* sql<{
        readonly run_id: string;
        readonly provider_instance_id: string | null;
        readonly attempt_status: string;
        readonly turn_status: string | null;
      }>`
        SELECT a.run_id, json_extract(a.payload_json, '$.providerInstanceId') AS provider_instance_id,
          a.status AS attempt_status, p.status AS turn_status
        FROM orchestration_v2_projection_run_attempts a
        LEFT JOIN orchestration_v2_projection_provider_turns p
          ON p.provider_turn_id = a.provider_turn_id
        WHERE a.run_id IN ${sql.in(runIds)}
        ORDER BY a.run_id, a.attempt_ordinal
      `;
      return runs.map((run): RunActivity => ({
        runId: RunId.make(run.run_id),
        threadId: ThreadId.make(run.thread_id),
        status: run.status,
        providerInstanceId: run.provider_instance_id ?? "",
        attempts: attempts.flatMap((attempt) =>
          attempt.run_id === run.run_id &&
          (UNDERWAY_STATUSES.has(attempt.attempt_status) ||
            (attempt.turn_status !== null && UNDERWAY_STATUSES.has(attempt.turn_status)))
            ? [
                {
                  providerInstanceId: attempt.provider_instance_id ?? "",
                  serving: attempt.turn_status === "running",
                },
              ]
            : [],
        ),
      }));
    }, Effect.mapError(shellSnapshotReadError));

    // Per-thread shell for the live shell streams: reads only the target thread
    // plus its fork-source chain instead of materializing every thread. Returns
    // null when the thread is deleted or unknown.
    const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Before the first read, which fixes this transaction's snapshot.
            const readEpoch = messageBoxWriteEpoch;
            const rowsByThreadId = new Map<ThreadId, ShellThreadRow>();
            const pending: Array<ThreadId> = [threadId];
            while (pending.length > 0) {
              const nextId = pending.pop();
              if (nextId === undefined || rowsByThreadId.has(nextId)) {
                continue;
              }
              const now = yield* Clock.currentTimeMillis;
              const counted = itemCounts.get(nextId);
              const reused =
                counted !== undefined && Math.abs(now - counted.at) < REUSED_ITEM_COUNT_MS
                  ? counted.count
                  : undefined;
              const rows = yield* selectShellThreadRows(
                nextId,
                undefined,
                undefined,
                undefined,
                reused,
              );
              const row = rows[0];
              if (reused === undefined) {
                itemCounts.delete(nextId);
                if (row !== undefined && row.item_count >= REUSED_ITEM_COUNT_MIN)
                  itemCounts.set(nextId, { count: row.item_count, at: now });
              }
              if (row === undefined) {
                continue;
              }
              rowsByThreadId.set(nextId, row);
              if (row.forked_from_run_source_thread_id !== null) {
                pending.push(ThreadId.make(row.forked_from_run_source_thread_id));
              }
            }
            if (!rowsByThreadId.has(threadId)) {
              return null;
            }

            const threadIds = [...rowsByThreadId.keys()];
            const [itemCountRows, providerThreadRows, pendingTurnItemRows, liveChildSubagentRows] =
              yield* NodeSqliteClient.readTogether([
                selectForkCounts([...rowsByThreadId.values()]),
                selectShellProviderThreadRows(threadIds),
                selectShellPendingTurnItemRows(threadIds),
                selectShellLiveChildSubagentRows(threadIds),
              ]);
            const itemCountsByThreadId = forkCountsByThreadId(itemCountRows);
            const {
              providerThreadsByThreadId,
              pendingTurnItemsByThreadId,
              liveChildSubagentsByThreadId,
              childRuns,
            } = yield* pendingBackgroundDataByThreadId({
              providerThreadRows,
              pendingTurnItemRows,
              liveChildSubagentRows,
            });

            const states = yield* Effect.forEach([...rowsByThreadId.values()], (row) =>
              shellThreadStateFromRow({
                childRuns,
                row,
                itemCountsByThreadId,
                providerThreadsByThreadId,
                pendingTurnItemsByThreadId,
                liveChildSubagentsByThreadId,
              }),
            );
            const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));
            const state = statesByThreadId.get(threadId);
            if (state === undefined) {
              return null;
            }
            const boxes = yield* readShellBoxData([state], { inTransaction: { readEpoch } });
            return shellFromState({
              stores,
              state,
              visibleItemCount: visibleItemCountForShell({ threadId, statesByThreadId }),
              ...(boxes === undefined ? {} : { boxes }),
            });
          }),
        )
        .pipe(
          // Every live batch re-reads the touched chats for each connected
          // client; on the writer that blocked the event loop behind ingest.
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
        );

    const getUsageBindings: ProjectionStoreV2Shape["getUsageBindings"] = (
      threadId,
      instanceIds,
      options,
    ) =>
      Effect.gen(function* () {
        type UsageBindingRow = {
          readonly thread_id: string | null;
          readonly scope: "target" | "account";
          readonly title: string | null;
          readonly instance_id: string;
          readonly native_id: string | null;
          readonly parent_id: string | null;
        };
        // Branch 1: this chat's full lineage family across any provider instance.
        const familyRows: ReadonlyArray<UsageBindingRow> = options?.skipFamily
          ? []
          : yield* sql<UsageBindingRow>`
          WITH target_root(root_id) AS (
            SELECT COALESCE(${sql.literal(subagentRootThreadIdSql("t"))}, t.thread_id)
            FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = ${threadId}
          ),
          family_threads(thread_id) AS (
            SELECT ${threadId}
            UNION
            SELECT root_id FROM target_root
            UNION
            SELECT thread_id FROM (
              SELECT t.thread_id
              FROM orchestration_v2_projection_threads t
                INDEXED BY orchestration_v2_projection_threads_usage_lineage_idx
              WHERE ${sql.literal(subagentThreadSql("t"))}
                AND ${sql.literal(subagentRootThreadIdSql("t"))} IN (SELECT root_id FROM target_root)
              LIMIT ${USAGE_FAMILY_THREADS_MAX}
            )
          )
          SELECT 'target' AS scope, p.thread_id, t.title AS title,
            p.provider_instance_id AS instance_id,
            ${sql.literal(providerThreadNativeIdSql("p"))} AS native_id,
            CASE WHEN ${sql.literal(subagentThreadSql("t"))}
              THEN ${sql.literal(subagentParentThreadIdSql("t"))} END AS parent_id
          FROM family_threads f
          JOIN orchestration_v2_projection_provider_threads p
            INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
            ON p.thread_id = f.thread_id AND p.owner_node_id IS NULL
          LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
        `;
        // Branch 2: account-wide bindings for weekly share. When sessionIds are
        // provided, resolve only the sessions active in the weekly window.
        const boundedInstances = instanceIds.slice(0, 32);
        let accountRows: UsageBindingRow[] = [];
        let accountTruncated = instanceIds.length > 32;
        if (boundedInstances.length > 0) {
          if (options?.sessionIds !== undefined) {
            const uniqueSessions = [...new Set(options.sessionIds)].slice(0, 2049);
            if (options.sessionIds.length > 2049) accountTruncated = true;
            if (uniqueSessions.length > 0) {
              const matched = (yield* Effect.forEach(
                EffectArray.chunksOf(uniqueSessions, 256),
                (chunk) =>
                  sql<UsageBindingRow & { readonly root_id: string | null }>`
                    SELECT 'account' AS scope, p.thread_id, t.title AS title,
                      p.provider_instance_id AS instance_id,
                      ${sql.literal(providerThreadNativeIdSql("p"))} AS native_id,
                      CASE WHEN ${sql.literal(subagentThreadSql("t"))}
                        THEN ${sql.literal(subagentParentThreadIdSql("t"))} END AS parent_id,
                      CASE WHEN ${sql.literal(subagentThreadSql("t"))}
                        THEN ${sql.literal(subagentRootThreadIdSql("t"))} END AS root_id
                    FROM orchestration_v2_projection_provider_threads p
                      INDEXED BY orchestration_v2_projection_provider_threads_usage_session_idx
                    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
                    WHERE p.owner_node_id IS NULL AND p.thread_id IS NOT NULL
                      AND p.provider_instance_id IN ${sql.in(boundedInstances)}
                      AND ${sql.literal(providerThreadNativeIdSql("p"))} IN ${sql.in(chunk)}
                  `,
              )).flat();
              accountRows = matched;
              // Include ancestor chats of matched subagents so weekly share attributes to root title.
              const seenThreads = new Set(
                [...familyRows, ...matched].flatMap((row) =>
                  row.thread_id ? [row.thread_id] : [],
                ),
              );
              const missingParents = [
                ...new Set(
                  matched.flatMap((row) =>
                    row.parent_id && !seenThreads.has(row.parent_id) ? [row.parent_id] : [],
                  ),
                ),
              ];
              if (missingParents.length > 0) {
                const ancestorRows = (yield* Effect.forEach(
                  EffectArray.chunksOf(missingParents, 256),
                  (chunk) =>
                    sql<UsageBindingRow>`
                      WITH RECURSIVE ancestors(thread_id, depth) AS (
                        SELECT value, 0 FROM json_each(${encodeIdList(chunk)})
                        UNION
                        SELECT ${sql.literal(subagentParentThreadIdSql("t"))}, a.depth + 1
                        FROM ancestors a
                        JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
                        WHERE a.depth < 8 AND ${sql.literal(subagentThreadSql("t"))}
                          AND ${sql.literal(subagentParentThreadIdSql("t"))} IS NOT NULL
                      )
                      SELECT 'account' AS scope, t.thread_id, t.title AS title,
                        COALESCE(p.provider_instance_id, t.provider_instance_id, '') AS instance_id,
                        COALESCE(${sql.literal(providerThreadNativeIdSql("p"))}, '__root__:' || t.thread_id) AS native_id,
                        CASE WHEN ${sql.literal(subagentThreadSql("t"))}
                          THEN ${sql.literal(subagentParentThreadIdSql("t"))} END AS parent_id
                      FROM ancestors a
                      JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
                      LEFT JOIN orchestration_v2_projection_provider_threads p
                        INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
                        ON p.thread_id = t.thread_id AND p.owner_node_id IS NULL
                    `,
                )).flat();
                accountRows.push(...ancestorRows);
              }
            }
          } else {
            const perInstance = yield* Effect.forEach(
              boundedInstances,
              (instanceId) =>
                sql<UsageBindingRow>`
                SELECT 'account' AS scope, p.thread_id, t.title AS title,
                  p.provider_instance_id AS instance_id,
                  p.native_id,
                  CASE WHEN ${sql.literal(subagentThreadSql("t"))}
                    THEN ${sql.literal(subagentParentThreadIdSql("t"))} END AS parent_id
                FROM (
                  SELECT thread_id, provider_instance_id, ${sql.literal(providerThreadNativeIdSql())} AS native_id
                  FROM orchestration_v2_projection_provider_threads
                    INDEXED BY orchestration_v2_projection_provider_threads_usage_idx
                  WHERE owner_node_id IS NULL AND thread_id IS NOT NULL
                    AND provider_instance_id = ${instanceId}
                  ORDER BY updated_at DESC
                  LIMIT 2049
                ) AS p
                LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
              `,
            );
            accountRows = perInstance.flat();
            if (perInstance.some((rows) => rows.length >= 2049)) accountTruncated = true;
          }
        }
        const bindings = new Map<string, UsageProjectionBinding>();
        for (const row of [...familyRows, ...accountRows]) {
          if (!row.thread_id || !row.native_id) continue;
          const identity = `${row.instance_id}:${row.native_id}`;
          if (!bindings.has(identity))
            bindings.set(identity, {
              threadId: ThreadId.make(row.thread_id),
              title: row.title || "Chat",
              instanceId: ProviderInstanceId.make(row.instance_id),
              sessionId: row.native_id,
              parentThreadId: row.parent_id ? ThreadId.make(row.parent_id) : null,
            });
        }
        return {
          bindings: [...bindings.values()],
          truncated: accountTruncated || familyRows.length >= USAGE_FAMILY_THREADS_MAX,
        };
      }).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

    const getUsageSubagentRuns: ProjectionStoreV2Shape["getUsageSubagentRuns"] = (threadIds) =>
      Effect.gen(function* () {
        if (threadIds.length === 0) return { runs: [], truncated: false };
        const rows = yield* sql<{
          run_id: string;
          thread_id: string;
          model: string;
          started_at: string | null;
        }>`
          SELECT run_id, thread_id, json_extract(payload_json, '$.modelSelection.model') AS model,
            json_extract(payload_json, '$.startedAt') AS started_at
          FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          WHERE thread_id IN ${sql.in(threadIds.slice(0, 256))} LIMIT 2049
        `;
        return {
          runs: rows
            .filter((row) => row.started_at !== null)
            .map((row) => ({
              id: row.run_id,
              threadId: ThreadId.make(row.thread_id),
              model: row.model || "Unknown model",
            })),
          truncated: rows.length >= 2049 || threadIds.length > 256,
        };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectionStoreReadError({
              threadId: threadIds[0] ?? ThreadId.make("usage"),
              cause,
            }),
        ),
      );

    const countSubagentsElsewhere: ProjectionStoreV2Shape["countSubagentsElsewhere"] = (
      threadIds,
    ) =>
      // A chat on another computer has no row here, so only those records are parsed.
      sql<{ readonly n: number }>`
        SELECT count(DISTINCT s.child_thread_id) AS n
        FROM orchestration_v2_projection_subagents s
          INDEXED BY orchestration_v2_projection_subagents_thread_idx
        WHERE s.thread_id IN ${sql.in(threadIds.slice(0, 256))}
          AND s.child_thread_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = s.child_thread_id
          )
          AND json_extract(s.payload_json, '$.remote.environmentId') IS NOT NULL
      `.pipe(
        Effect.map((rows) => rows[0]?.n ?? 0),
        Effect.mapError(
          (cause) =>
            new ProjectionStoreReadError({
              threadId: threadIds[0] ?? ThreadId.make("usage"),
              cause,
            }),
        ),
      );

    const getUsageCompactions: ProjectionStoreV2Shape["getUsageCompactions"] = (threadId) =>
      Effect.gen(function* () {
        // Limit examined rows, not matching rows: a type filter before LIMIT could
        // otherwise walk the chat's entire turn-item history on the only reader.
        const rows = yield* sql<{ type: string; payload_json: string | null }>`
          SELECT type, CASE WHEN type = 'compaction' THEN json_remove(payload_json, '$.summary') END AS payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
          ORDER BY ordinal DESC, turn_item_id DESC LIMIT 2049
        `;
        const items = yield* decodeRows(
          decodeTurnItemPayload,
          threadId,
        )(rows.flatMap((row) => (row.payload_json ? [{ payload_json: row.payload_json }] : [])));
        return {
          items: items.filter(
            (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
              item.type === "compaction",
          ),
          truncated: rows.length >= 2049,
        };
      }).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

    const findNativeSessionThreads: ProjectionStoreV2Shape["findNativeSessionThreads"] = (
      sessions,
    ) =>
      Effect.gen(function* () {
        if (sessions.length === 0) return [];
        const selectors = yield* encodeNativeSessionSelectors(sessions);
        const rows = yield* sql<{
          readonly provider_instance_id: string;
          readonly native_id: string;
          readonly thread_id: string;
        }>`
        SELECT provider.provider_instance_id, json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') AS native_id, thread.thread_id
        FROM orchestration_v2_projection_provider_threads AS provider
        INNER JOIN orchestration_v2_projection_threads AS thread ON thread.active_provider_thread_id = provider.provider_thread_id
        WHERE thread.deleted_at IS NULL AND provider.owner_node_id IS NULL
          AND EXISTS (SELECT 1 FROM json_each(${selectors}) AS wanted
            WHERE json_extract(wanted.value, '$.providerInstanceId') = provider.provider_instance_id
              AND json_extract(wanted.value, '$.nativeId') = json_extract(provider.payload_json, '$.nativeThreadRef.nativeId'))
        ORDER BY thread.updated_at DESC, thread.thread_id
      `;
        return rows.map((row) => ({
          providerInstanceId: row.provider_instance_id,
          nativeId: row.native_id,
          threadId: ThreadId.make(row.thread_id),
        }));
      }).pipe(Effect.mapError((cause) => new ProjectionStoreNativeSessionReadError({ cause })));

    const getDelegatedCompletionActivity: ProjectionStoreV2Shape["getDelegatedCompletionActivity"] =
      (threadId) =>
        sql<{ lead_is_live: number; has_working_subagents: number }>`
          SELECT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND status IN ('preparing', 'starting', 'running')
          ) AS lead_is_live, EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId} AND origin = 'app_owned'
              AND status IN ('pending', 'running', 'waiting')
              AND json_extract(payload_json, '$.usageLimitPause.resetAt') IS NULL
          ) AS has_working_subagents
        `.pipe(
          Effect.map(([row]) => ({
            leadIsLive: row?.lead_is_live === 1,
            hasWorkingSubagents: row?.has_working_subagents === 1,
          })),
          Effect.mapError(controlReadError(threadId)),
        );

    const getSubagentActivityState: ProjectionStoreV2Shape["getSubagentActivityState"] = (
      childThreadId,
    ) =>
      Effect.gen(function* () {
        // Use the child's assignment and node indexes. Older cards only need decoding
        // if they already carry an overlay that this refresh must remove.
        const rows = yield* sql<PayloadRow & { original_id: string; item_json: string | null }>`
          WITH assignments AS MATERIALIZED (
            SELECT task.subagent_id, json_extract(child.payload_json, '$.forkedFrom.nodeId') AS original_id,
              row_number() OVER (ORDER BY task.rowid DESC) AS position
            FROM orchestration_v2_projection_threads child
            CROSS JOIN orchestration_v2_projection_subagents task
              INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
              ON task.child_thread_id = child.thread_id
            WHERE child.thread_id = ${childThreadId} AND child.deleted_at IS NULL
              AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
              AND json_type(child.payload_json, '$.lineage.parentEnvironmentId') IS NULL
              AND task.origin = 'app_owned' AND json_type(task.payload_json, '$.remote') IS NULL
              AND task.thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
          )
          SELECT task.payload_json, a.original_id, item.payload_json AS item_json FROM assignments a
          CROSS JOIN orchestration_v2_projection_subagents task ON task.subagent_id = a.subagent_id
          LEFT JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT turn_item_id FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
            WHERE node_id = task.subagent_id AND type = 'subagent' ORDER BY ordinal LIMIT 1
          )
          WHERE a.position = 1 OR json_type(task.payload_json, '$.childActivity') = 'object'
            OR json_type(item.payload_json, '$.childActivity') = 'object'
          ORDER BY a.position
        `;
        const cards = yield* Effect.forEach(rows, (row) =>
          Effect.gen(function* () {
            return {
              task: yield* decodeSubagentPayload(row.payload_json),
              item:
                row.item_json === null ? undefined : yield* decodeTurnItemPayload(row.item_json),
            };
          }),
        );
        const newest = cards[0]?.task;
        if (!newest || (newest.id === rows[0]!.original_id && newest.result === null))
          return activityOnNewestCard(cards);
        const [first] = yield* sql<{ readonly ordinal: number }>`
          SELECT ordinal FROM orchestration_v2_projection_runs
          WHERE thread_id = ${childThreadId} ORDER BY ordinal LIMIT 1
        `;
        if (first === undefined) return activityOnNewestCard(cards);
        const [active] = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE thread_id = ${childThreadId} AND ordinal > ${first.ordinal}
            AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
          ORDER BY ordinal DESC LIMIT 1
        `;
        const latest =
          active === undefined
            ? (yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${childThreadId} AND ordinal > ${first.ordinal}
            AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
          ORDER BY ordinal DESC LIMIT 1
        `)[0]
            : active;
        if (latest === undefined) return activityOnNewestCard(cards);
        const run = yield* decodeRunPayload(latest.payload_json);
        if (endedWithTask(run, newest)) return activityOnNewestCard(cards);
        if (newest.id !== rows[0]!.original_id) {
          // Where the assignment has a turn of its own, their order says it whatever the clock did.
          const [asked] = yield* sql<{ readonly ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_runs
            WHERE thread_id = ${childThreadId}
              AND json_extract(payload_json, '$.delegatedTaskId') = ${newest.id}
            ORDER BY ordinal DESC LIMIT 1
          `;
          if (
            asked === undefined
              ? newest.startedAt && DateTime.isLessThan(run.requestedAt, newest.startedAt)
              : run.ordinal < asked.ordinal
          )
            return activityOnNewestCard(cards);
          // Walk only this candidate's ancestry. An old steered assignment may
          // have lost its run binding; its original timestamp and message survive.
          const ownership = yield* sql<{ owned: number }>`
            WITH RECURSIVE ancestry(id) AS (
              SELECT ${run.id}
              UNION
              SELECT COALESCE(json_extract(r.payload_json, '$.restartContinuationOfRunId'),
                json_extract(r.payload_json, '$.providerRetryContinuationOfRunId'),
                json_extract(r.payload_json, '$.delegatedLimitContinuationOfRunId'),
                json_extract(m.payload_json, '$.delegatedCompletion.parentRunId'))
              FROM ancestry JOIN orchestration_v2_projection_runs r ON r.run_id = ancestry.id
              LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
            )
            SELECT 1 AS owned FROM ancestry JOIN orchestration_v2_projection_runs r ON r.run_id = ancestry.id
            WHERE r.thread_id = ${childThreadId} AND (r.ordinal = ${first.ordinal}
              OR json_extract(r.payload_json, '$.delegatedTaskId') IS NOT NULL
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_messages m
                JOIN orchestration_v2_projection_subagents t ON t.child_thread_id = r.thread_id AND t.started_at = m.created_at
                WHERE m.run_id = r.run_id AND m.role = 'user' AND t.origin = 'app_owned'
                  AND json_extract(m.payload_json,'$.text') = json_extract(t.payload_json,'$.prompt')
              ))
            LIMIT 1
          `;
          if (ownership.length > 0) return activityOnNewestCard(cards);
        }
        const [reply] =
          active !== undefined
            ? []
            : yield* sql<{ readonly text: string | null }>`
          SELECT COALESCE(
            (SELECT substr(COALESCE(NULLIF(json_extract(m.payload_json, '$.text'), ''),
               json_extract(i.payload_json, '$.text')), 1, 32768)
             FROM orchestration_v2_projection_turn_items i
               INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
             LEFT JOIN orchestration_v2_projection_messages m
               ON m.message_id = json_extract(i.payload_json, '$.messageId')
             WHERE i.run_id = ${run.id} AND i.type = 'assistant_message'
               AND json_extract(i.payload_json, '$.text') <> ''
             ORDER BY i.ordinal DESC LIMIT 1),
            (SELECT substr(json_extract(payload_json, '$.text'), 1, 32768)
             FROM orchestration_v2_projection_messages
               INDEXED BY orchestration_v2_projection_messages_run_idx
             WHERE run_id = ${run.id} AND role = 'assistant'
               AND json_extract(payload_json, '$.text') <> ''
             ORDER BY rowid DESC LIMIT 1)
          ) AS text
        `;
        return activityOnNewestCard(cards, run, reply?.text ?? null);
      }).pipe(NodeSqliteClient.readOnly, Effect.mapError(controlReadError(childThreadId)));

    const prepareSubagentRankings = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        if (Option.isNone(rankings)) return { records: [], followUps: [] };
        const latest = new Map(
          events.flatMap((event) =>
            event.type === "subagent.updated" && event.payload.childActivity === undefined
              ? [[event.payload.id, event.payload] as const]
              : [],
          ),
        );
        const tasks = [...latest.values()].filter((task) =>
          terminalRunRecord(task, { isolated: false, fixRounds: 0 }),
        );
        if (tasks.length === 0) return { records: [], followUps: [] };
        const providers = Option.isSome(rankingProviders)
          ? yield* rankingProviders.value.getProviders
          : [];
        const records = [];
        const followUps: Array<SubagentRankings.FinishedFollowUp> = [];
        for (const task of tasks) {
          const child =
            task.childThreadId === null
              ? undefined
              : yield* getThreadRecords(task.childThreadId, ["runs", "messages"], {
                  messageRoles: ["user"],
                });
          // t3_thread_send creates another task for the same child, not another model run:
          // it is ranked inside the run of the task that forked the child.
          const originalTaskId =
            child?.thread.forkedFrom?.type === "node" && child.thread.forkedFrom.nodeId !== task.id
              ? child.thread.forkedFrom.nodeId
              : undefined;
          const runs =
            child === undefined
              ? []
              : delegatedTaskRuns(child, task).filter(
                  (run) =>
                    DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) <=
                    DateTime.toEpochMillis(task.completedAt ?? task.updatedAt),
                );
          const resultRun = runs
            .filter((run) => isTerminalRunStatus(run.status))
            .toSorted((a, b) => b.ordinal - a.ordinal)[0];
          const rankedTask =
            resultRun === undefined
              ? task
              : {
                  ...task,
                  modelSelection: resultRun.modelSelection,
                  providerInstanceId: resultRun.providerInstanceId,
                };
          const metadata =
            task.childThreadId === null
              ? []
              : yield* sql<{
                  readonly title: string;
                  readonly isolated: number;
                  readonly fix_rounds: number;
                  readonly failure_json: string | null;
                  readonly has_assistant_output: number;
                }>`
            SELECT child.title,
              (EXISTS (SELECT 1 FROM orchestration_v2_projection_messages AS message
                WHERE ${task.status} = 'failed' AND message.thread_id = child.thread_id AND message.role = 'assistant'
                  AND length(trim(json_extract(message.payload_json, '$.text'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) > 0
                  AND message.run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map((run) => run.id))})))
              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                WHERE ${task.status} = 'failed' AND item.thread_id = child.thread_id AND item.type = 'assistant_message'
                  AND length(trim(json_extract(item.payload_json, '$.text'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) > 0
                  AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map((run) => run.id))})))) AS has_assistant_output,
              (SELECT json_extract(item.payload_json, '$.failure') FROM orchestration_v2_projection_turn_items AS item
                WHERE ${task.status} = 'failed' AND item.thread_id = child.thread_id AND item.type = 'error'
                  AND item.run_id = ${resultRun?.id ?? null}
                ORDER BY item.ordinal DESC LIMIT 1
              ) AS failure_json,
              json_extract(child.payload_json, '$.worktreePath') IS NOT NULL AND json_extract(child.payload_json, '$.worktreePath') IS NOT json_extract(parent.payload_json, '$.worktreePath') AS isolated,
              (SELECT MAX(0, COUNT(*) - 1) FROM orchestration_v2_projection_messages AS message
                WHERE message.thread_id = child.thread_id AND message.role = 'user'
                  AND json_extract(message.payload_json, '$.senderThreadId') = ${task.threadId}
                  AND message.created_at <= ${DateTime.formatIso(task.completedAt ?? task.updatedAt)}
                  AND message.created_at >= ${DateTime.formatIso(task.startedAt ?? task.completedAt ?? task.updatedAt)}
                  ${runs.length === 0 ? sql`AND 0` : sql`AND message.run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map((run) => run.id))}))`}
              ) AS fix_rounds
            FROM orchestration_v2_projection_threads AS child
            LEFT JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = ${task.threadId}
            WHERE child.thread_id = ${task.childThreadId}
          `;
          const row = metadata[0];
          const provider = providers.find(
            (p) =>
              p.instanceId ===
              (rankedTask.modelSelection?.instanceId ?? rankedTask.providerInstanceId),
          );
          const providerFailure =
            row?.failure_json == null ? Option.none() : decodeRankingFailure(row.failure_json);
          const record = terminalRunRecord(rankedTask, {
            ...(row === undefined ? {} : { title: row.title }),
            ...(Option.isSome(providerFailure) ? { providerFailure: providerFailure.value } : {}),
            isolated: row?.isolated === 1,
            fixRounds: row?.fix_rounds ?? 0,
            hasAssistantOutput: row?.has_assistant_output === 1,
            ...(provider === undefined ? {} : { provider }),
          });
          if (record === undefined) continue;
          if (originalTaskId === undefined) records.push(record);
          else
            followUps.push({
              taskId: record.taskId,
              runTaskId: originalTaskId,
              outcome: record.outcome,
              finishedAt: record.finishedAt,
            });
        }
        return { records, followUps };
      }).pipe(
        Effect.map(({ records, followUps }) =>
          Option.isNone(rankings)
            ? Effect.void
            : rankings.value
                .record(records, followUps)
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Could not record subagent rankings.", { cause }),
                  ),
                ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not prepare subagent rankings.", { cause }).pipe(
            Effect.as(Effect.void),
          ),
        ),
      );

    return {
      getDelegatedCompletionActivity,
      getSubagentActivityState,
      findNativeSessionThreads,
      getUsageBindings: (threadId, instanceIds, options) =>
        getUsageBindings(threadId, instanceIds, options).pipe(NodeSqliteClient.readOnly),
      getUsageCompactions: (threadId) =>
        getUsageCompactions(threadId).pipe(NodeSqliteClient.readOnly),
      getUsageSubagentRuns: (threadIds) =>
        getUsageSubagentRuns(threadIds).pipe(NodeSqliteClient.readOnly),
      countSubagentsElsewhere: (threadIds) =>
        countSubagentsElsewhere(threadIds).pipe(NodeSqliteClient.readOnly),
      prepareSubagentRankings,
      prepareMessageBoxInvalidation,
      apply: NodeSqliteClient.withDirect(apply, applyRows),
      getThreadWorkspaces,
      getChatFolders,
      getShellSnapshot,
      getChatVisitSnapshot,
      getLiveThreadModels,
      // Every turn start and slot queue read these; none of them writes.
      getLiveThreadRuns: () => getLiveThreadRuns().pipe(NodeSqliteClient.readOnly),
      getRunActivity: (runIds) => getRunActivity(runIds).pipe(NodeSqliteClient.readOnly),
      readShellSnapshot,
      getThreadShell,
      getThread,
      getSettlementCandidates,
      getThreadsWithPullRequests,
      getThreadWorktreePaths,
      getExecutionResources,
      getSubagentThreadsWithLiveWork,
      getPullRequestSnapshot: (options) =>
        getPullRequestSnapshot(options).pipe(NodeSqliteClient.readOnly),
      getThreadProjection,
      getTurnStartContext,
      getTurnStartHistory,
      sumTurnStartHistory,
      getRuntimeRecoveryProjection,
      getInheritedBackgroundTurnItems,
      getRunAttemptState,
      getRunModel: (threadId, runId) =>
        getRunModel(threadId, runId).pipe(NodeSqliteClient.readOnly),
      getRunningTurnContext,
      getThreadProviderContext,
      getRuntimeResponseContext,
      getCheckpointContext,
      getCheckpointCaptureContext,
      getRunMessage,
      canStartQueuedRun,
      getReportedContextWindow,
      getPendingNativeUserInputs,
      hasUnpairedRunInterruptRequest,
      isNodeStored,
      getMessageDispatchProjection,
      getMessageCount,
      hasMessages,
      hasStartedRunAfter,
      getLatestProviderTurnOrdinal,
      getNextTurnItemOrdinal,
      getTurnItem,
      getRunProviderRecords,
      getThreadRecords,
      withHandoffItems,
      getRuntimeRequest,
      getPendingChildQuestions,
      getOpenSecretRequests,
      getPlan,
      getOpenProposedPlans,
      getProviderControlContext,
      getLimitRecoveryCandidates,
      getSignedOutStops,
      getRunFinalReply,
      getProviderRetryCandidates,
      getIdleDelegatedTaskThreadIds,
      getSubagentTakeoverSources,
      getSubagentOwnerThreadId,
      getOwnSubagentIds,
      getRecoveryThreadIds,
      getOpenQuestionThreadIds,
      getUnreadableThreadIds,
      getThreadSnapshot,
      getThreadSnapshotWindow,
      getTimelinePage,
      getThreadHistoryPage,
      getThreadMediaPage,
      searchThread,
      searchThreadStream,
      getThreadAttachmentIds,
    } satisfies ProjectionStoreV2Shape;
  }),
);

export const layerMemory: Layer.Layer<ProjectionStoreV2> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const boxFaces = Option.getOrElse(
      yield* Effect.serviceOption(BoxFaces.BoxFaces),
      () => BoxFaces.make().store,
    );
    const chatTabs = Option.getOrElse(
      yield* Effect.serviceOption(ChatTabs.ChatTabs),
      () => ChatTabs.make().store,
    );
    const chatControls = Option.getOrElse(
      yield* Effect.serviceOption(ChatControls.ChatControls),
      () => ChatControls.make().store,
    );
    const shellSchedules = Option.getOrUndefined(
      yield* Effect.serviceOption(ScheduledTaskShells.ScheduledTaskShells),
    );
    const stores = {
      boxFaces,
      chatTabs,
      chatControls,
      ...(shellSchedules === undefined ? {} : { shellSchedules }),
    };
    const replayState = yield* Ref.make(makeProjectionReplayState());
    const sequence = yield* Ref.make(0);

    const service: ProjectionStoreV2Shape = {
      getUsageSubagentRuns: (threadIds) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => ({
            runs: threadIds.flatMap((id) =>
              (state.projections.get(id)?.runs ?? [])
                .filter((run) => run.startedAt !== null)
                .map((run) => ({ id: run.id, threadId: id, model: run.modelSelection.model })),
            ),
            truncated: false,
          })),
        ),
      countSubagentsElsewhere: (threadIds) =>
        Ref.get(replayState).pipe(
          Effect.map(
            (state) =>
              new Set(
                threadIds.flatMap((id) =>
                  (state.projections.get(id)?.subagents ?? []).flatMap((task) =>
                    task.remote && task.childThreadId ? [task.childThreadId] : [],
                  ),
                ),
              ).size,
          ),
        ),
      getOpenSecretRequests: Ref.get(replayState).pipe(
        Effect.map(({ projections }) =>
          [...projections.values()].flatMap(({ thread, turnItems }) =>
            thread.archivedAt !== null || thread.deletedAt !== null
              ? []
              : turnItems.flatMap((item) =>
                  item.type === "secret_request" && item.secretStatus === "pending" ? [item] : [],
                ),
          ),
        ),
      ),
      getDelegatedCompletionActivity: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map(({ projections }) => {
            const projection = projections.get(threadId);
            return {
              leadIsLive:
                projection?.runs.some(
                  ({ status }) =>
                    status === "preparing" || status === "starting" || status === "running",
                ) ?? false,
              hasWorkingSubagents:
                projection?.subagents.some(
                  ({ origin, status, usageLimitPause }) =>
                    origin === "app_owned" &&
                    usageLimitPause === undefined &&
                    (status === "pending" || status === "running" || status === "waiting"),
                ) ?? false,
            };
          }),
        ),
      getSubagentActivityState: (childThreadId) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          const child = projections.get(childThreadId);
          if (
            child?.thread.lineage.relationshipToParent !== "subagent" ||
            child.thread.lineage.parentEnvironmentId !== undefined ||
            child.thread.lineage.parentThreadId === null ||
            child.thread.forkedFrom?.type !== "node"
          )
            return [];
          const parent = projections.get(child.thread.lineage.parentThreadId);
          if (!parent || child.thread.deletedAt !== null) return [];
          const tasks = parent.subagents
            .filter(
              (task) =>
                task.origin === "app_owned" && !task.remote && task.childThreadId === childThreadId,
            )
            .toReversed()
            .sort(
              (a, b) =>
                (b.startedAt ? DateTime.toEpochMillis(b.startedAt) : 0) -
                (a.startedAt ? DateTime.toEpochMillis(a.startedAt) : 0),
            );
          const cards = tasks.map((task) => ({
            task,
            item: parent.turnItems.find(
              (item) => item.type === "subagent" && item.subagentId === task.id,
            ),
          }));
          const newest = tasks[0];
          if (!newest || (newest.id === child.thread.forkedFrom.nodeId && newest.result === null))
            return activityOnNewestCard(cards);
          const first = child.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0];
          const later = child.runs
            .filter(
              (run) =>
                first !== undefined &&
                run.ordinal > first.ordinal &&
                !(run.status === "queued" && run.queueHeld === true),
            )
            .toSorted((a, b) => b.ordinal - a.ordinal);
          const run = later.find((run) => !isTerminalRunStatus(run.status)) ?? later[0];
          if (!run || endedWithTask(run, newest)) return activityOnNewestCard(cards);
          if (newest.id !== child.thread.forkedFrom.nodeId) {
            if (newest.startedAt && DateTime.isLessThan(run.requestedAt, newest.startedAt))
              return activityOnNewestCard(cards);
            const visited = new Set<RunId>();
            let source: OrchestrationV2Run | undefined = run;
            while (source && !visited.has(source.id)) {
              if (
                source.id === first?.id ||
                source.delegatedTaskId !== undefined ||
                tasks.some((task) =>
                  followupRunsByMessage(child, task).some((bound) => bound.id === source?.id),
                )
              )
                return activityOnNewestCard(cards);
              visited.add(source.id);
              const message = child.messages.find((m) => m.id === source?.userMessageId);
              const previous: RunId | undefined =
                source.restartContinuationOfRunId ??
                source.providerRetryContinuationOfRunId ??
                source.delegatedLimitContinuationOfRunId ??
                message?.delegatedCompletion?.parentRunId;
              source = child.runs.find((r) => r.id === previous);
            }
          }
          const itemOrdinal = new Map(
            child.turnItems.flatMap((item) =>
              item.runId === run.id && item.type === "assistant_message"
                ? [[item.messageId, item.ordinal] as const]
                : [],
            ),
          );
          const replyItem = child.turnItems
            .filter(
              (item): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
                item.runId === run.id &&
                item.type === "assistant_message" &&
                !turnItemIsWithdrawnReply(item) &&
                item.text.length > 0,
            )
            .toSorted((left, right) => right.ordinal - left.ordinal)[0];
          const replyMessage = child.messages
            .filter(
              (message) =>
                message.runId === run.id && message.role === "assistant" && message.text.length > 0,
            )
            .toReversed()
            .toSorted(
              (left, right) => (itemOrdinal.get(right.id) ?? -1) - (itemOrdinal.get(left.id) ?? -1),
            )[0];
          return activityOnNewestCard(
            cards,
            run,
            replyMessage?.text.slice(0, 32768) ?? replyItem?.text.slice(0, 32768) ?? null,
          );
        }),
      getUsageBindings: (threadId, instanceIds, options) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const targetRootId =
              state.projections.get(threadId)?.thread.lineage.rootThreadId ?? threadId;
            const sessionFilter =
              options?.sessionIds !== undefined ? new Set(options.sessionIds) : undefined;
            return {
              bindings: [...state.projections.values()].flatMap((projection) => {
                const inFamily =
                  !options?.skipFamily &&
                  (projection.thread.id === threadId ||
                    projection.thread.id === targetRootId ||
                    (projection.thread.lineage.relationshipToParent === "subagent" &&
                      projection.thread.lineage.rootThreadId === targetRootId));
                return projection.providerThreads
                  .filter(
                    (p) =>
                      p.ownerNodeId === null &&
                      (inFamily ||
                        (instanceIds.includes(p.providerInstanceId) &&
                          (sessionFilter === undefined ||
                            (p.nativeThreadRef?.nativeId != null &&
                              sessionFilter.has(p.nativeThreadRef.nativeId))))),
                  )
                  .flatMap((p) =>
                    p.nativeThreadRef?.nativeId
                      ? [
                          {
                            threadId: projection.thread.id,
                            title: projection.thread.title,
                            instanceId: p.providerInstanceId,
                            sessionId: p.nativeThreadRef.nativeId,
                            parentThreadId:
                              projection.thread.lineage.relationshipToParent === "subagent"
                                ? projection.thread.lineage.parentThreadId
                                : null,
                          },
                        ]
                      : [],
                  );
              }),
              truncated: false,
            };
          }),
        ),
      getUsageCompactions: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => ({
            items: (state.projections.get(threadId)?.turnItems ?? []).filter(
              (item): item is Extract<OrchestrationV2TurnItem, { type: "compaction" }> =>
                item.type === "compaction",
            ),
            truncated: false,
          })),
        ),
      findNativeSessionThreads: (sessions) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          return [...projections.values()]
            .filter((projection) => projection.thread.deletedAt === null)
            .flatMap((projection) =>
              projection.providerThreads.flatMap((provider) => {
                const nativeId = provider.nativeThreadRef?.nativeId;
                return projection.thread.activeProviderThreadId === provider.id &&
                  provider.ownerNodeId === null &&
                  nativeId &&
                  sessions.some(
                    (session) =>
                      session.providerInstanceId === provider.providerInstanceId &&
                      session.nativeId === nativeId,
                  )
                  ? [
                      {
                        providerInstanceId: provider.providerInstanceId,
                        nativeId,
                        threadId: projection.thread.id,
                      },
                    ]
                  : [];
              }),
            );
        }),
      apply: (event) =>
        Effect.gen(function* () {
          const result = yield* Ref.modify(replayState, (existing) => {
            const next: ProjectionReplayState = {
              projections: new Map(existing.projections),
              providerSessionThreadIds: new Map(existing.providerSessionThreadIds),
            };
            if (!applyToProjectionReplayState(next, event)) {
              return [
                new ProjectionStoreThreadNotFoundError({ threadId: event.threadId }),
                existing,
              ] as const;
            }
            return [undefined, next] as const;
          });

          if (result) {
            return yield* result;
          }
          yield* Ref.update(sequence, (current) => current + 1);
        }),
      getPullRequestSnapshot: (options) =>
        service.getShellSnapshot({}).pipe(
          Effect.map((snapshot) => ({
            snapshotSequence: snapshot.snapshotSequence,
            threads: [...snapshot.threads, ...snapshot.archivedThreads]
              .filter((thread) =>
                options.threadId === undefined
                  ? thread.archivedAt === null
                  : thread.id === options.threadId,
              )
              .filter(
                (thread) =>
                  options.threadId !== undefined ||
                  !options.excludeUnlinkedSubagents ||
                  thread.lineage.relationshipToParent !== "subagent" ||
                  thread.createdBy === "user" ||
                  thread.lastVisitedAt != null ||
                  thread.linkedPullRequest != null ||
                  thread.branchPullRequest != null ||
                  !!thread.pullRequests?.length,
              )
              .filter(
                (thread) =>
                  !options.unsettledOnly ||
                  (thread.settledAt === null && thread.settledOverride !== "settled"),
              )
              .map(
                ({
                  id,
                  projectId,
                  lineage,
                  branch,
                  worktreePath,
                  archivedAt,
                  settledOverride,
                  settledAt,
                  linkedPullRequest,
                  branchPullRequest,
                  pullRequests,
                }) => ({
                  id,
                  projectId,
                  lineage,
                  branch,
                  worktreePath,
                  archivedAt,
                  settledOverride,
                  settledAt,
                  linkedPullRequest,
                  branchPullRequest,
                  pullRequests: threadPullRequestsOf({
                    pullRequests,
                    linkedPullRequest,
                  }),
                }),
              ),
          })),
        ),
      getChatFolders: () =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()].flatMap(
              ({ thread, checkpointScopes, providerSessions }) =>
                thread.deletedAt === null
                  ? [
                      thread.worktreePath,
                      ...checkpointScopes.map((scope) => scope.cwd),
                      ...providerSessions
                        .filter((session) => session.status !== "stopped")
                        .map((session) => session.cwd),
                    ].map((folder) => ({
                      projectId: thread.projectId,
                      folder,
                      threadIds: [thread.id],
                    }))
                  : [],
            ),
          ),
        ),
      getThreadWorkspaces: () =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()].flatMap(({ thread }) =>
              thread.deletedAt === null
                ? [
                    {
                      id: thread.id,
                      projectId: thread.projectId,
                      worktreePath: thread.worktreePath,
                    },
                  ]
                : [],
            ),
          ),
        ),
      getShellSnapshot: (options) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          const wanted = options?.threadIds === undefined ? undefined : new Set(options.threadIds);
          const selectedThreadIds = [...existing.entries()]
            .filter(([id, projection]) => {
              if (wanted && !wanted.has(id)) return false;
              if (
                options?.projectId !== undefined &&
                projection.thread.projectId !== options.projectId
              ) {
                return false;
              }
              if (
                options?.interruptibleRunsOnly &&
                !projection.runs.some(isInterruptibleRunForShell)
              ) {
                return false;
              }
              if (
                options?.unsettledOnly &&
                (projection.thread.settledAt !== null ||
                  projection.thread.settledOverride === "settled")
              ) {
                return false;
              }
              if (
                (options?.allSubagentThreads === true || options?.subagentFamilyOf !== undefined) &&
                projection.thread.lineage.relationshipToParent !== "subagent"
              )
                return false;
              if (
                options?.excludeSubagents === true &&
                projection.thread.lineage.relationshipToParent === "subagent" &&
                !(
                  options.includePendingSubagents === true &&
                  (projection.runtimeRequests.some((request) => request.status === "pending") ||
                    projection.turnItems.some(
                      (item) =>
                        item.type === "user_input_request" &&
                        item.status === "waiting" &&
                        item.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX),
                    ))
                )
              )
                return false;
              if (
                options?.subagentFamilyOf !== undefined &&
                projection.thread.lineage.rootThreadId !==
                  existing.get(options.subagentFamilyOf)?.thread.lineage.rootThreadId
              )
                return false;
              if (
                options?.worktreePath !== undefined &&
                projection.thread.worktreePath !== options.worktreePath
              )
                return false;
              const ranSince =
                options?.ranSince === undefined ? undefined : Date.parse(options.ranSince);
              if (
                ranSince !== undefined &&
                !projection.runs.some(
                  ({ completedAt }) =>
                    completedAt === null || DateTime.toEpochMillis(completedAt) >= ranSince,
                )
              )
                return false;
              if (options?.location === "active") return projection.thread.archivedAt === null;
              if (options?.location === "archive") return projection.thread.archivedAt !== null;
              return true;
            })
            .map(([threadId]) => threadId);
          const shells = yield* Effect.forEach(
            selectedThreadIds.toSorted((left, right) => String(left).localeCompare(String(right))),
            (threadId) =>
              service
                .getThreadProjection(threadId)
                .pipe(
                  Effect.map((projection) =>
                    threadShellFromProjection(projection, existing, stores),
                  ),
                ),
          );
          const visible = shells
            .filter((thread) => thread.deletedAt === null)
            .map((thread) =>
              options?.itemCountLimit === 1
                ? {
                    ...thread,
                    itemCount: Math.min(1, thread.itemCount),
                    visibleItemCount: Math.min(1, thread.visibleItemCount),
                  }
                : thread,
            );
          const active = visible.filter((thread) => thread.archivedAt === null);
          return {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence: yield* Ref.get(sequence),
            threads:
              options?.omitIdleSubagents === undefined
                ? active
                : omitIdleSubagentShells(active, options.omitIdleSubagents),
            archivedThreads: visible.filter((thread) => thread.archivedAt !== null),
          };
        }),
      getChatVisitSnapshot: (options) =>
        service.getShellSnapshot({ location: "active", unsettledOnly: true }).pipe(
          Effect.map((snapshot) => ({
            threads: options?.readMarksOnly
              ? []
              : snapshot.threads.filter(
                  (thread) => thread.lineage.relationshipToParent !== "subagent",
                ),
            readMarks: snapshot.threads.map((thread) => ({
              threadId: thread.id,
              lastVisitedAt: thread.lastVisitedAt ?? null,
            })),
          })),
        ),
      getLiveThreadModels: () =>
        service
          .getShellSnapshot()
          .pipe(Effect.map((snapshot) => liveThreadModelsOf(snapshot.threads))),
      getLiveThreadRuns: () =>
        Ref.get(replayState).pipe(
          Effect.map(({ projections }) =>
            [...projections.values()].flatMap(({ thread, runs }) =>
              thread.deletedAt !== null
                ? []
                : runs.flatMap((run): ReadonlyArray<LiveThreadRun> =>
                    isLiveRunStatus(run.status)
                      ? [
                          {
                            threadId: thread.id,
                            modelSelection: run.modelSelection,
                            runId: run.id,
                            status: run.status,
                          },
                        ]
                      : [],
                  ),
            ),
          ),
        ),
      getRunActivity: (runIds) =>
        Ref.get(replayState).pipe(
          Effect.map(({ projections }) => {
            const wanted = new Set<string>(runIds);
            return [...projections.values()].flatMap(({ thread, runs, attempts, providerTurns }) =>
              runs.flatMap((run): ReadonlyArray<RunActivity> => {
                if (!wanted.has(run.id)) return [];
                return [
                  {
                    runId: run.id,
                    threadId: thread.id,
                    status: run.status,
                    providerInstanceId: run.providerInstanceId,
                    attempts: attempts.flatMap((attempt) => {
                      if (attempt.runId !== run.id) return [];
                      const turn = providerTurns.find(
                        (candidate) => candidate.id === attempt.providerTurnId,
                      );
                      return UNDERWAY_STATUSES.has(attempt.status) ||
                        (turn !== undefined && UNDERWAY_STATUSES.has(turn.status))
                        ? [
                            {
                              providerInstanceId: attempt.providerInstanceId,
                              serving: turn?.status === "running",
                            },
                          ]
                        : [];
                    }),
                  },
                ];
              }),
            );
          }),
        ),
      readShellSnapshot: (options) =>
        service.getShellSnapshot(options).pipe(Effect.map(Effect.succeed)),
      getThreadShell: (threadId) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          if (!existing.has(threadId)) {
            return null;
          }
          const shell = yield* service
            .getThreadProjection(threadId)
            .pipe(
              Effect.map((projection) => threadShellFromProjection(projection, existing, stores)),
            );
          return shell.deletedAt === null ? shell : null;
        }),
      getThread: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          return projection.thread;
        }),
      getSettlementCandidates: (threadId) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          return [...projections.values()]
            .filter(
              ({ thread, runs, runtimeRequests, messages }) =>
                (threadId === undefined || thread.id === threadId) &&
                thread.deletedAt === null &&
                thread.archivedAt === null &&
                thread.settledOverride === null &&
                thread.pinnedAt == null &&
                thread.autoSettleDisabledAt == null &&
                !runs.some(isActivityRunForShell) &&
                !(
                  runs.at(-1)?.status === "failed" &&
                  runs.at(-1)?.automaticProviderRetry?.status === "scheduled"
                ) &&
                !runtimeRequests.some((request) => request.status === "pending") &&
                !runs.some((run) => run.automaticProviderRetry?.status === "scheduled") &&
                !projectionHasBlockingQueuedRun({ runs, messages }),
            )
            .map((projection) => {
              const shell = threadShellFromProjection(projection, projections, stores);
              return {
                ...shell,
                lastSnoozeWakeAt: projection.thread.lastSnoozeWakeAt ?? null,
                latestUserAuthoredMessageAt: shell.latestUserAuthoredMessageAt ?? null,
              };
            })
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt) ||
                left.id.localeCompare(right.id),
            );
        }),
      getSubagentThreadsWithLiveWork: (threadIds, liveThreadIds) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const liveOwners = new Set(liveThreadIds);
            const hasLiveWork = (threadId: ThreadId) => {
              if (liveOwners.has(threadId)) return true;
              const projection = state.projections.get(threadId);
              if (projection === undefined) return false;
              return (
                projection.runs.some((run) =>
                  ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
                ) ||
                projection.turnItems.some(
                  (item) =>
                    ["command_execution", "dynamic_tool", "subagent"].includes(item.type) &&
                    ["pending", "running", "waiting"].includes(item.status),
                ) ||
                projection.subagents.some(
                  (task) =>
                    !["completed", "failed", "cancelled", "interrupted"].includes(
                      task.childActivity?.status ?? task.status,
                    ),
                )
              );
            };
            const live = new Set<ThreadId>();
            for (const root of threadIds) {
              const seen = new Set<ThreadId>();
              const pending = [root];
              while (pending.length > 0) {
                const threadId = pending.pop()!;
                if (seen.has(threadId)) continue;
                seen.add(threadId);
                if (hasLiveWork(threadId)) {
                  live.add(root);
                  break;
                }
                for (const task of state.projections.get(threadId)?.subagents ?? []) {
                  if (task.childThreadId !== null) pending.push(task.childThreadId);
                }
              }
            }
            return live as ReadonlySet<ThreadId>;
          }),
        ),
      getExecutionResources: (threadId, pinsOnly) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()].flatMap((projection) =>
              projection.subagents.flatMap((task) => {
                if (
                  task.origin !== "app_owned" ||
                  task.remote !== undefined ||
                  task.childThreadId === null ||
                  (threadId !== undefined && task.threadId !== threadId) ||
                  (pinsOnly === true &&
                    ["completed", "failed", "cancelled", "interrupted"].includes(
                      task.childActivity?.status ?? task.status,
                    ))
                )
                  return [];
                const child = state.projections.get(task.childThreadId)?.thread;
                return [
                  localExecutionResource(
                    { ...task, status: task.childActivity?.status ?? task.status },
                    child?.worktreePath ?? null,
                  ),
                ];
              }),
            ),
          ),
        ),
      getThreadWorktreePaths: (options) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()].flatMap(({ thread }) =>
              (thread.deletedAt === null || options?.includeDeleted === true) &&
              (thread.archivedAt === null || options?.includeArchived === true) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        ),
      getThreadsWithPullRequests: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()]
              .map(({ thread }) => thread)
              .filter(
                (thread) =>
                  (threadId === undefined || thread.id === threadId) &&
                  thread.deletedAt === null &&
                  thread.archivedAt === null &&
                  (thread.pullRequests ?? []).length > 0,
              )
              .toSorted(
                (left, right) =>
                  DateTime.toEpochMillis(left.updatedAt) -
                    DateTime.toEpochMillis(right.updatedAt) || left.id.localeCompare(right.id),
              )
              .map((thread): ProjectionThreadPullRequests => ({
                id: thread.id,
                projectId: thread.projectId,
                lineage: thread.lineage,
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt,
                pullRequests: thread.pullRequests ?? [],
              })),
          ),
        ),
      getProviderRetryCandidates: (now) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()].flatMap(({ thread, runs, runtimeRequests }) =>
              thread.deletedAt !== null ||
              thread.archivedAt !== null ||
              thread.settledOverride === "settled" ||
              runtimeRequests.some(
                (request) =>
                  request.status === "pending" && request.responseCapability.type === "live",
              )
                ? []
                : runs.filter(
                    (run) =>
                      (run.status === "failed" || run.status === "cancelled") &&
                      run.automaticProviderRetry?.status === "scheduled" &&
                      run.automaticProviderRetry.scheduledAt !== null &&
                      isProviderRetryDue(run.automaticProviderRetry.scheduledAt, now),
                  ),
            ),
          ),
        ),
      getIdleDelegatedTaskThreadIds: (idleSince) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const cutoff = DateTime.toEpochMillis(idleSince);
            const childThreadIds = new Set<ThreadId>();
            for (const { subagents } of state.projections.values()) {
              for (const task of subagents) {
                const child =
                  task.childThreadId === null
                    ? undefined
                    : state.projections.get(task.childThreadId);
                if (
                  child === undefined ||
                  child.thread.deletedAt !== null ||
                  (child.thread.limitRecovery?.autoResume &&
                    child.thread.limitRecovery.delegated !== undefined) ||
                  task.origin !== "app_owned" ||
                  task.remote !== undefined ||
                  !["pending", "running", "waiting"].includes(task.status) ||
                  DateTime.toEpochMillis(task.updatedAt) > cutoff ||
                  child.runs.some(
                    (run) =>
                      ["queued", "preparing", "starting", "running", "waiting"].includes(
                        run.status,
                      ) ||
                      (run.completedAt !== null &&
                        DateTime.toEpochMillis(run.completedAt) > cutoff),
                  )
                )
                  continue;
                childThreadIds.add(child.thread.id);
              }
            }
            return [...childThreadIds];
          }),
        ),
      getSubagentTakeoverSources: (options) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const children = new Map<ThreadId, Set<ThreadId>>();
            for (const { thread, subagents } of state.projections.values()) {
              if (thread.deletedAt !== null) continue;
              for (const task of subagents) {
                if (task.childThreadId === null) continue;
                if (options?.excludeChildThreadIds?.includes(task.childThreadId)) continue;
                const isRemote = task.remote !== undefined;
                if (isRemote && options?.includeRemote !== true) continue;
                const child = isRemote ? undefined : state.projections.get(task.childThreadId);
                if (
                  (!isRemote && (child === undefined || child.thread.deletedAt !== null)) ||
                  task.origin !== "app_owned" ||
                  task.workflow !== undefined ||
                  !(
                    ["pending", "running", "waiting"].includes(task.status) ||
                    ["pending", "claimed"].includes(task.completionDelivery?.state ?? "pending")
                  )
                )
                  continue;
                children.set(
                  thread.id,
                  (children.get(thread.id) ?? new Set()).add(task.childThreadId),
                );
              }
            }
            return [...children].map(([threadId, ids]) => ({ threadId, count: ids.size }));
          }),
        ),
      getOwnSubagentIds: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            (state.projections.get(threadId)?.subagents ?? []).flatMap((task) =>
              task.origin === "app_owned"
                ? [{ id: task.id, childThreadId: task.childThreadId, runId: task.runId }]
                : [],
            ),
          ),
        ),
      getSubagentOwnerThreadId: (taskId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            for (const { thread, subagents } of state.projections.values()) {
              if (subagents.some((task) => task.id === taskId)) return thread.id;
            }
            return null;
          }),
        ),
      getLimitRecoveryCandidates: (options) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()]
              .filter(
                ({ thread }) =>
                  thread.deletedAt === null &&
                  thread.archivedAt === null &&
                  thread.settledOverride !== "settled",
              )
              .map((projection): ProjectionLimitRecoveryCandidate => {
                const shell = threadShellFromProjection(projection, state.projections, stores);
                const run = projection.runs.find((run) => run.id === shell.latestRunId);
                return {
                  ...shell,
                  pendingRuntimeRequest:
                    shell.limitRecovery?.delegated !== undefined &&
                    projection.runtimeRequests.every(
                      (request) =>
                        request.status !== "pending" ||
                        (request.kind === "user_input" &&
                          request.responseCapability.type === "message"),
                    )
                      ? null
                      : shell.pendingRuntimeRequest,
                  ...(run?.autoResumeAtLimit ? { autoResumeAtLimit: true as const } : {}),
                };
              })
              .filter(
                (thread) =>
                  thread.status === "failed" &&
                  thread.lastErrorClass === "usage_limit" &&
                  thread.usageLimitResetAt !== null &&
                  thread.pendingRuntimeRequest === null,
              )
              .filter((thread) => {
                const resetMs = Date.parse(thread.usageLimitResetAt!);
                const nowMs = DateTime.toEpochMillis(options.now);
                if (
                  !Number.isFinite(resetMs) ||
                  resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
                )
                  return false;
                if (
                  thread.limitRecovery?.runId !== thread.latestRunId ||
                  thread.limitRecovery.resetAt !== thread.usageLimitResetAt
                ) {
                  return (
                    thread.autoResumeAtLimit === true ||
                    (options.autoResume &&
                      options.missedSince !== undefined &&
                      thread.latestRunCompletedAt != null &&
                      DateTime.toEpochMillis(thread.latestRunCompletedAt) >=
                        DateTime.toEpochMillis(options.missedSince)) ||
                    (resetMs > nowMs && (options.autoResume || options.snooze))
                  );
                }
                const bySetting =
                  armedBySetting(thread.limitRecovery.requestId) &&
                  thread.limitRecovery.delegated === undefined;
                return thread.limitRecovery.autoResume
                  ? resetMs <= nowMs || (!options.autoResume && bySetting)
                  : options.autoResume && bySetting && resetMs > nowMs;
              })
              .toSorted((left, right) => left.id.localeCompare(right.id)),
          ),
        ),
      getSignedOutStops: (options) =>
        Effect.gen(function* () {
          const state = yield* Ref.get(replayState);
          return [...state.projections.values()]
            .filter(
              ({ thread }) =>
                thread.deletedAt === null &&
                thread.archivedAt === null &&
                thread.settledOverride !== "settled" &&
                !(
                  thread.lineage.relationshipToParent === "subagent" &&
                  thread.creationSource === "provider"
                ),
            )
            .map((projection) => ({
              projection,
              shell: threadShellFromProjection(projection, state.projections, stores),
            }))
            .flatMap(({ projection, shell: thread }): Array<ProjectionSignedOutStop> => {
              const run = projection.runs.find((run) => run.id === thread.latestRunId);
              return run !== undefined &&
                !stopWasRequested(projection.turnItems.filter((item) => item.runId === run.id)) &&
                thread.status === "failed" &&
                thread.pendingRuntimeRequest === null &&
                thread.latestRunId !== null &&
                thread.latestRunCompletedAt != null &&
                DateTime.toEpochMillis(thread.latestRunCompletedAt) >=
                  DateTime.toEpochMillis(options.since) &&
                ("failureClass" in options
                  ? thread.lastErrorClass === options.failureClass
                  : "messagePrefix" in options
                    ? thread.lastError?.startsWith(options.messagePrefix) === true
                    : thread.lastError?.includes(options.messageContains) === true)
                ? [
                    {
                      threadId: thread.id,
                      runId: thread.latestRunId,
                      providerInstanceId: run.providerInstanceId,
                      modelSelection: run.modelSelection,
                      completedAt: thread.latestRunCompletedAt,
                    },
                  ]
                : [];
            })
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.completedAt) -
                  DateTime.toEpochMillis(right.completedAt) ||
                left.threadId.localeCompare(right.threadId),
            );
        }),
      getRunFinalReply: (threadId, runId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const reply = state.projections
              .get(threadId)
              ?.turnItems.filter(
                (item) =>
                  item.runId === runId &&
                  item.type === "assistant_message" &&
                  !turnItemIsWithdrawnReply(item),
              )
              .reduce<OrchestrationV2TurnItem | undefined>(
                (latest, item) =>
                  latest === undefined || item.ordinal >= latest.ordinal ? item : latest,
                undefined,
              );
            return reply?.type === "assistant_message" ? reply.text : null;
          }),
        ),
      getRecoveryThreadIds: (kind) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          if (kind === "subagent-activity") {
            const shownRunning = new Set(
              [...projections.values()].flatMap(({ subagents }) =>
                subagents.flatMap((task) =>
                  task.childActivity?.status === "running" ? [task.childThreadId] : [],
                ),
              ),
            );
            return [
              ...new Set(
                [...projections.values()].flatMap((projection) => [
                  ...(projection.thread.lineage.relationshipToParent === "subagent" &&
                  projection.runs.some(
                    (run) =>
                      !isTerminalRunStatus(run.status) &&
                      (run.queueHeld !== true || shownRunning.has(projection.thread.id)),
                  )
                    ? [projection.thread.id]
                    : []),
                  ...projection.turnItems.flatMap((item) =>
                    item.type === "subagent" &&
                    item.childActivity?.status === "running" &&
                    item.childThreadId !== null
                      ? [item.childThreadId]
                      : [],
                  ),
                ]),
              ),
            ];
          }
          return [...projections.values()]
            .filter((projection) =>
              needsRecovery(
                projection,
                kind,
                projection.thread.lineage.parentThreadId === null ||
                  projection.thread.lineage.parentEnvironmentId !== undefined
                  ? undefined
                  : projections.get(projection.thread.lineage.parentThreadId),
              ),
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.thread.updatedAt) -
                  DateTime.toEpochMillis(right.thread.updatedAt) ||
                left.thread.id.localeCompare(right.thread.id),
            )
            .map((projection) => projection.thread.id);
        }),
      getOpenQuestionThreadIds: (since) =>
        Effect.map(Ref.get(replayState), ({ projections }) =>
          [...projections.values()]
            .filter(
              ({ thread, runtimeRequests, turnItems }) =>
                thread.deletedAt === null &&
                runtimeRequests.some(
                  (request) =>
                    request.status === "pending" &&
                    request.kind === "user_input" &&
                    (DateTime.isGreaterThanOrEqualTo(request.createdAt, since) ||
                      turnItems.some(
                        (item) =>
                          item.type === "user_input_request" &&
                          item.nodeId === request.nodeId &&
                          item.requestId === request.id &&
                          DateTime.isGreaterThanOrEqualTo(item.updatedAt, since),
                      )),
                ),
            )
            .map(({ thread }) => thread.id)
            .toSorted(),
        ),
      getUnreadableThreadIds: () => Effect.succeed([]),
      getPendingNativeUserInputs: (threadId, providerTurnId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined) return { runtimeRequests: [], nodes: [], turnItems: [] };
          const runtimeRequests = projection.runtimeRequests.filter(
            (request) =>
              request.providerTurnId === providerTurnId &&
              request.kind === "user_input" &&
              request.status === "pending" &&
              request.responseCapability.type !== "message",
          );
          const requestIds = new Set(runtimeRequests.map((request) => request.id));
          const nodeIds = new Set(runtimeRequests.map((request) => request.nodeId));
          return {
            runtimeRequests,
            nodes: projection.nodes.filter((node) => nodeIds.has(node.id)),
            turnItems: projection.turnItems.filter(
              (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
            ),
          };
        }),
      getPlan: (threadId, planId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return projection.plans.find((plan) => plan.id === planId);
        }),
      getOpenProposedPlans: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            (state.projections.get(threadId)?.plans ?? []).filter(
              (plan) => plan.kind === "proposed_plan" && plan.status === "active",
            ),
          ),
        ),
      hasUnpairedRunInterruptRequest: (threadId, requestId, resultId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          return (
            projection !== undefined &&
            projection.turnItems.some((item) => item.id === requestId) &&
            !projection.turnItems.some((item) => item.id === resultId)
          );
        }),
      isNodeStored: (node) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const stored = state.projections
              .get(node.threadId)
              ?.nodes.find((candidate) => candidate.id === node.id);
            return stored !== undefined && Equal.equals(stored, node);
          }),
        ),
      hasMessages: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => (state.projections.get(threadId)?.messages.length ?? 0) > 0),
        ),
      hasStartedRunAfter: (threadId, ordinal) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const p = state.projections.get(threadId);
            const newer = new Set(
              p?.runs
                .filter((run) => run.status !== "queued" && run.ordinal > ordinal)
                .map((run) => run.id),
            );
            return (
              p?.turnItems.some(
                (item) =>
                  item.runId !== null &&
                  newer.has(item.runId) &&
                  (item.type === "user_message" || item.type === "notification"),
              ) ?? false
            );
          }),
        ),
      getMessageCount: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => state.projections.get(threadId)?.messages.length ?? 0),
        ),
      getLatestProviderTurnOrdinal: (threadId, providerThreadId) =>
        Ref.get(replayState).pipe(
          Effect.map(
            (state) =>
              state.projections
                .get(threadId)
                ?.providerTurns.reduce(
                  (max, turn) =>
                    turn.providerThreadId === providerThreadId ? Math.max(max, turn.ordinal) : max,
                  0,
                ) ?? 0,
          ),
        ),
      getNextTurnItemOrdinal: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map(
            (state) =>
              (state.projections
                .get(threadId)
                ?.turnItems.reduce((max, item) => Math.max(max, item.ordinal), 0) ?? 0) + 1,
          ),
        ),
      getTurnItem: ({ threadId, itemId }) =>
        Ref.get(replayState).pipe(
          Effect.map(
            (state) =>
              state.projections.get(threadId)?.turnItems.find((item) => item.id === itemId) ?? null,
          ),
        ),
      getThreadAttachmentIds: (threadId) =>
        service.getThreadProjection(threadId).pipe(
          Effect.map((projection) => [
            ...new Set([
              ...projection.messages.flatMap((message) =>
                message.attachments.map((attachment) => attachment.id),
              ),
              ...threadHtmlRenderAttachmentIds(
                threadId,
                projection.turnItems.flatMap((item) =>
                  item.type === "dynamic_tool" ? [item] : [],
                ),
              ),
              ...threadQuestionImageAttachmentIds(
                threadId,
                projection.turnItems.flatMap((item) =>
                  item.type === "user_input_request" ? [item] : [],
                ),
              ),
            ]),
          ]),
        ),
      getMessageDispatchProjection: (threadId) =>
        service
          .getThreadRecords(
            threadId,
            [
              "runs",
              "attempts",
              "nodes",
              "subagents",
              "providerSessions",
              "providerThreads",
              "providerTurns",
              "runtimeRequests",
              "messages",
              "turnItems",
              "contextTransfers",
              "checkpointScopes",
            ],
            { messageRoles: ["user"] },
          )
          .pipe(
            Effect.map((records) => ({
              ...records,
              turnItems: records.turnItems.filter(
                (item) =>
                  item.type === "user_message" ||
                  (item.type === "error" && item.status === "failed"),
              ),
              checkpoints: [],
              plans: [],
              contextHandoffs: [],
              visibleTurnItems: [],
              updatedAt: records.thread.updatedAt,
            })),
          ),
      getRunProviderRecords: (threadId, runId, nodeId) =>
        service
          .getThreadRecords(threadId, ["runs", "nodes", "attempts", "providerTurns"], {
            runIds: [runId],
            nodeIds: [nodeId],
            attemptRunIds: [runId],
          })
          .pipe(
            Effect.map((records) => {
              const active = records.runs[0]?.activeAttemptId;
              const linked = records.attempts.find(
                (attempt) => attempt.id === active,
              )?.providerTurnId;
              return {
                ...records,
                providerTurns:
                  active == null
                    ? []
                    : records.providerTurns.filter(
                        (turn) => turn.runAttemptId === active || turn.id === linked,
                      ),
              };
            }),
          ),
      getThreadRecords: (threadId, fields, options) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const filter = options?.pendingRuntimeRequestControls
            ? (() => {
                const requestNodeIds = [
                  ...new Set(
                    projection.runtimeRequests
                      .filter((request) => request.status === "pending")
                      .map((request) => request.nodeId),
                  ),
                ];
                return {
                  ...options,
                  pendingRuntimeRequestsOnly: true,
                  nodeIds: requestNodeIds,
                  turnItemNodeIds: requestNodeIds,
                };
              })()
            : options?.queuedControls
              ? queueFilter(
                  projection.runs.filter(
                    (run) =>
                      run.status === "queued" &&
                      (!options.runIds || options.runIds.includes(run.id)),
                  ),
                  options,
                )
              : options;
          const recent =
            filter?.recentRunLimit === undefined
              ? undefined
              : new Set(
                  projection.runs
                    .toSorted((a, b) => b.ordinal - a.ordinal)
                    .slice(0, Math.max(1, filter.recentRunLimit)),
                );
          const runsFrom = filter?.runsFrom;
          const firstOrdinal =
            runsFrom === undefined
              ? undefined
              : runsFrom === "latest"
                ? projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0)
                : (projection.runs.find((run) => run.id === runsFrom.runId)?.ordinal ?? Infinity);
          const openMessages =
            filter?.recoveryRuns === "consumers"
              ? new Set(
                  projection.runs.flatMap((run) => {
                    const delivery = run.delegatedCompletion?.delivery;
                    return delivery == null ? [] : [delivery.messageId];
                  }),
                )
              : undefined;
          const cancelling =
            filter?.closing &&
            new Set(
              projection.runs
                .filter((run) =>
                  filter.closing === "delete"
                    ? activeRunStatuses.has(run.status)
                    : run.status === "queued",
                )
                .map((run) => run.id),
            );
          const taskParents =
            filter?.closing &&
            new Set(
              projection.subagents
                .filter((task) => task.origin === "app_owned")
                .map((task) => task.runId),
            );
          const selected = {
            ...projection,
            providerThreads: projection.providerThreads.filter(
              (row) =>
                filter?.providerThreadIds === undefined ||
                filter.providerThreadIds.includes(row.id),
            ),
            providerTurns: projection.providerTurns.filter(
              (row) =>
                (filter?.closing !== "delete" ||
                  row.status === "pending" ||
                  row.status === "running") &&
                (filter?.providerTurnIds === undefined ||
                  filter.providerTurnIds.includes(row.id)) &&
                (filter?.providerTurnAttemptIds === undefined ||
                  filter.providerTurnAttemptIds.includes(row.runAttemptId)) &&
                (filter?.providerTurnRunIds === undefined ||
                  projection.attempts.some(
                    (attempt) =>
                      attempt.id === row.runAttemptId &&
                      filter.providerTurnRunIds!.includes(attempt.runId),
                  )) &&
                (!filter?.runningProviderTurnsOnly || row.status === "running"),
            ),
            messages: (filter?.latestOwnMessageOnly
              ? projection.messages
                  .filter(
                    (row) =>
                      row.role === "user" &&
                      row.createdBy === "user" &&
                      !isRepeatingScheduleMessage(row.id),
                  )
                  .toSorted(
                    (left, right) =>
                      DateTime.toEpochMillis(right.updatedAt) -
                      DateTime.toEpochMillis(left.updatedAt),
                  )
                  .slice(0, 1)
              : projection.messages
            ).filter(
              (row) =>
                (filter?.messageRunIds === undefined ||
                  (row.runId !== null && filter.messageRunIds.includes(row.runId))) &&
                (filter?.messageIds === undefined || filter.messageIds.includes(row.id)) &&
                (filter?.messageRoles === undefined || filter.messageRoles.includes(row.role)),
            ),
            runs: projection.runs.filter(
              (row) =>
                (filter?.recoveryRuns !== "carriers" || !!row.carriedTaskIds?.length) &&
                (openMessages === undefined || openMessages.has(row.userMessageId)) &&
                (cancelling === undefined ||
                  cancelling.has(row.id) ||
                  row.delegatedCompletion !== undefined ||
                  taskParents?.has(row.id)) &&
                (!filter?.activeRunsOnly || activeRunStatuses.has(row.status)) &&
                (!recent ||
                  recent.has(row) ||
                  (row.status !== "queued" && activeRunStatuses.has(row.status))) &&
                (firstOrdinal === undefined || row.ordinal >= firstOrdinal) &&
                (!filter?.scheduledRetryRunsOnly ||
                  (row.automaticProviderRetry?.status === "scheduled" &&
                    row.status !== "rolled_back")) &&
                (filter?.runsCancelledAt === undefined ||
                  (row.status === "cancelled" &&
                    row.completedAt !== null &&
                    DateTime.Equivalence(row.completedAt, filter.runsCancelledAt))) &&
                (filter?.runIds === undefined || filter.runIds.includes(row.id)),
            ),
            attempts: projection.attempts.filter(
              (row) =>
                (cancelling === undefined || cancelling.has(row.runId)) &&
                (filter?.closing !== "archive" ||
                  row.status === "pending" ||
                  row.status === "running") &&
                (filter?.attemptRunIds === undefined || filter.attemptRunIds.includes(row.runId)),
            ),
            checkpointScopes: projection.checkpointScopes.filter(
              (scope) =>
                !filter?.checkpointScopeIds || filter.checkpointScopeIds.includes(scope.id),
            ),
            runtimeRequests: projection.runtimeRequests.filter(
              (row) =>
                (filter?.runtimeRequestId === undefined || row.id === filter.runtimeRequestId) &&
                (!filter?.pendingRuntimeRequestsOnly || row.status === "pending"),
            ),
            contextHandoffs: projection.contextHandoffs.filter(
              (row) =>
                filter?.mergedIntoRunIds === undefined ||
                (row.strategy === "fork_delta_summary" &&
                  row.status === "ready" &&
                  filter.mergedIntoRunIds.includes(row.targetRunId)),
            ),
            contextTransfers: projection.contextTransfers.filter(
              (row) =>
                (!filter?.pendingIncomingTransfersOnly ||
                  (row.targetThreadId === threadId && row.status === "pending")) &&
                (filter?.incomingContextTransferSourceThreadId === undefined ||
                  (row.sourceThreadId === filter.incomingContextTransferSourceThreadId &&
                    row.targetThreadId === threadId)),
            ),
            subagents: projection.subagents.filter(
              (row) =>
                (!filter?.recoverySubagentsOnly ||
                  row.completionDelivery?.state === "claimed" ||
                  row.completionDelivery?.withNextTurn ||
                  (row.origin === "app_owned" &&
                    !["acknowledged", "delivered", "disposed"].includes(
                      row.completionDelivery?.state ?? "pending",
                    ))) &&
                (!filter?.closing || row.origin === "app_owned") &&
                (filter?.unfinishedTaskRunId === undefined ||
                  (row.runId === filter.unfinishedTaskRunId &&
                    !["completed", "failed", "cancelled", "interrupted"].includes(row.status))) &&
                (filter?.subagentRunIds === undefined ||
                  (row.runId !== null && filter.subagentRunIds.includes(row.runId))) &&
                (!filter?.activeSubagentsOnly || isOrchestrationV2WorkActive(row.status)) &&
                (filter?.subagentsFailedSince === undefined ||
                  (row.status === "failed" &&
                    row.completedAt !== null &&
                    DateTime.isGreaterThanOrEqualTo(
                      row.completedAt,
                      filter.subagentsFailedSince,
                    ))) &&
                (filter?.subagentChildThreadId === undefined ||
                  row.childThreadId === filter.subagentChildThreadId) &&
                (filter?.subagentIds === undefined || filter.subagentIds.includes(row.id)),
            ),
            turnItems: projection.turnItems.filter(
              (row) =>
                (filter?.turnItemIds === undefined || filter.turnItemIds.includes(row.id)) &&
                (filter?.turnItemNodeIds === undefined ||
                  (row.nodeId !== null && filter.turnItemNodeIds.includes(row.nodeId))) &&
                (filter?.turnItemMessageIds === undefined ||
                  (row.type === "user_message" &&
                    filter.turnItemMessageIds.includes(row.messageId))) &&
                (filter?.turnItemRunIds === undefined ||
                  filter.turnItemRunIds.includes(row.runId)) &&
                (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(row.type)) &&
                (filter?.turnItemStatuses === undefined ||
                  filter.turnItemStatuses.includes(row.status)) &&
                (filter?.turnItemRunId === undefined || filter.turnItemRunId === row.runId),
            ),
            nodes: projection.nodes.filter(
              (row) =>
                (filter?.omitSettledLeafNodes !== true ||
                  !isSettledLeafNode(row, projection.runs)) &&
                (filter?.nodeIds === undefined || filter.nodeIds.includes(row.id)) &&
                (filter?.nodeRunIds === undefined ||
                  (row.runId !== null && filter.nodeRunIds.includes(row.runId))) &&
                (filter?.liveNodesOnly !== true ||
                  ["pending", "starting", "running", "waiting"].includes(row.status)),
            ),
          };
          return Object.fromEntries([
            ["thread", projection.thread],
            ...(recent ? [["totalRunCount", projection.runs.length]] : []),
            ...fields.map((field) => [field, selected[field]]),
          ]) as ProjectionRecords<(typeof fields)[number]>;
        }),
      getRuntimeRequest: (threadId, requestId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return projection.runtimeRequests.find((request) => request.id === requestId);
        }),
      getPendingChildQuestions: (limit, before) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          return [...projections.values()]
            .filter(
              (projection) =>
                projection.thread.deletedAt === null &&
                projection.thread.lineage.parentThreadId !== null &&
                projection.thread.lineage.relationshipToParent === "subagent" &&
                projection.thread.lineage.parentEnvironmentId === undefined,
            )
            .flatMap((projection) =>
              projection.runtimeRequests
                .filter((request) => request.status === "pending" && request.kind === "user_input")
                .map((request): ProjectionPendingChildQuestion => ({
                  threadId: projection.thread.id,
                  runId: projection.nodes.find((node) => node.id === request.nodeId)?.runId ?? null,
                  request,
                })),
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.request.createdAt) -
                  DateTime.toEpochMillis(left.request.createdAt) ||
                (left.request.id < right.request.id
                  ? 1
                  : left.request.id > right.request.id
                    ? -1
                    : 0),
            )
            .filter(
              ({ request }) =>
                before === undefined ||
                DateTime.toEpochMillis(request.createdAt) <
                  DateTime.toEpochMillis(before.createdAt) ||
                (DateTime.toEpochMillis(request.createdAt) ===
                  DateTime.toEpochMillis(before.createdAt) &&
                  request.id < before.requestId),
            )
            .slice(0, limit);
        }),
      getProviderControlContext: (threadId, target) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const providerTurn = projection.providerTurns.find(
            (turn) => turn.id === target.providerTurnId,
          );
          return {
            providerThread: projection.providerThreads.find(
              (thread) => thread.id === target.providerThreadId,
            ),
            providerTurn,
            attempt:
              target.attemptId === undefined
                ? undefined
                : projection.attempts.find((attempt) => attempt.id === target.attemptId),
            message:
              target.messageId === undefined
                ? undefined
                : projection.messages.find((message) => message.id === target.messageId),
            run:
              target.messageId === undefined || providerTurn === undefined
                ? undefined
                : projection.runs.find((run) => run.activeAttemptId === providerTurn.runAttemptId),
          };
        }),
      getRunningTurnContext: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((run) => run.status === "running");
          return {
            run,
            providerThread: projection.providerThreads.find(
              (thread) => thread.id === run?.providerThreadId,
            ),
            providerTurn: projection.providerTurns.find(
              (turn) =>
                turn.providerThreadId === run?.providerThreadId &&
                turn.runAttemptId === run?.activeAttemptId &&
                turn.nodeId === run?.rootNodeId &&
                turn.status === "running",
            ),
          };
        }),
      getThreadProviderContext: (threadId, targetInstanceId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const target = projection.providerThreads
            .filter(
              (thread) =>
                thread.appThreadId === threadId &&
                thread.ownerNodeId === null &&
                thread.providerInstanceId === targetInstanceId,
            )
            .toSorted(
              (a, b) =>
                DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt) ||
                a.id.localeCompare(b.id),
            )[0];
          return {
            thread: projection.thread,
            providerSessions: projection.providerSessions,
            providerThreads:
              targetInstanceId === undefined
                ? []
                : projection.providerThreads.filter(
                    (thread) =>
                      thread.id === projection.thread.activeProviderThreadId ||
                      thread.id === target?.id,
                  ),
          };
        }),
      getRuntimeResponseContext: (threadId, requestId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const request = projection.runtimeRequests.find((request) => request.id === requestId);
          return {
            request,
            node: projection.nodes.find((node) => node.id === request?.nodeId),
            item: projection.turnItems.find(
              (item) =>
                item.nodeId === request?.nodeId &&
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === requestId,
            ),
            session: projection.providerSessions.find(
              (session) =>
                request?.responseCapability.type === "live" &&
                session.id === request.responseCapability.providerSessionId,
            ),
          };
        }),
      getCheckpointContext: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          return {
            runs: projection.runs.map(({ id, ordinal, status }) => ({ id, ordinal, status })),
            checkpointScopes: projection.checkpointScopes.map(({ id, runId, kind, cwd }) => ({
              id,
              runId,
              kind,
              cwd,
            })),
            checkpoints: projection.checkpoints.map(
              ({ scopeId, runId, appRunOrdinal, status, ref }) => ({
                scopeId,
                runId,
                appRunOrdinal,
                status,
                ref,
              }),
            ),
          };
        }),
      getCheckpointCaptureContext: (threadId, target) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((candidate) => candidate.id === target.runId);
          return {
            run,
            rootNode: projection.nodes.find((candidate) => candidate.id === run?.rootNodeId),
            scope: projection.checkpointScopes.find((candidate) => candidate.id === target.scopeId),
            providerThread: projection.providerThreads.find(
              (candidate) => candidate.id === run?.providerThreadId,
            ),
            readyCheckpointOrdinals: projection.checkpoints
              .filter(
                (candidate) => candidate.scopeId === target.scopeId && candidate.status === "ready",
              )
              .map((candidate) => candidate.ordinalWithinScope),
            runCheckpointOrdinals: projection.checkpoints
              .filter(
                (candidate) => candidate.scopeId === target.scopeId && candidate.runId !== null,
              )
              .map((candidate) => candidate.ordinalWithinScope),
          };
        }),
      getRunMessage: (threadId, runId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((candidate) => candidate.id === runId);
          return projection.messages.find((message) => message.id === run?.userMessageId);
        }),
      canStartQueuedRun: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return (
            projection.thread.archivedAt === null &&
            projection.thread.deletedAt === null &&
            projection.runs.some((run) => run.status === "queued" && run.queueHeld !== true) &&
            !projection.runs.some(
              (run) =>
                run.status === "preparing" ||
                run.status === "starting" ||
                run.status === "running" ||
                run.status === "waiting",
            )
          );
        }),
      getThreadProjection: (threadId) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          const readProjection = (
            targetThreadId: ThreadId,
            seenThreadIds: ReadonlySet<ThreadId>,
          ): OrchestrationV2ThreadProjection | null => {
            const projection = existing.get(targetThreadId);
            if (!projection) {
              return null;
            }
            const forkedFrom = projection.thread.forkedFrom;
            if (
              forkedFrom?.type !== "run" ||
              forkedFrom.threadId === targetThreadId ||
              seenThreadIds.has(forkedFrom.threadId)
            ) {
              return withLocalVisibleTurnItems(projection);
            }
            const sourceProjection = readProjection(
              forkedFrom.threadId,
              new Set([...seenThreadIds, targetThreadId]),
            );
            return {
              ...projection,
              visibleTurnItems: buildVisibleTurnItems({
                projection,
                sourceProjection,
              }),
            };
          };
          const projection = readProjection(threadId, new Set());
          if (!projection) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          return projection;
        }),
      getTurnStartContext: (threadId, runId) =>
        service.getThreadProjection(threadId).pipe(
          Effect.map((projection) => {
            const excluded = new Set(
              projection.runs
                .filter(
                  (run) =>
                    run.id !== runId &&
                    (run.status === "queued" ||
                      run.status === "rolled_back" ||
                      (run.status === "cancelled" && run.startedAt === null)),
                )
                .map((run) => run.id),
            );
            const routable = projection.subagents.filter(
              (subagent) => subagent.remote === undefined && subagent.status === "completed",
            );
            return {
              ...projection,
              relatedThreadIds: routable.flatMap((subagent) => subagent.childThreadId ?? []),
              relatedProviderThreadIds: routable.flatMap(
                (subagent) => subagent.providerThreadId ?? [],
              ),
              hasConversation: projection.messages.some(
                (message) =>
                  message.role === "user" &&
                  (message.runId === null || !excluded.has(message.runId)) &&
                  (message.text.trim().toLowerCase() !== "/compact" ||
                    message.attachments.length > 0),
              ),
              turnItems: projection.turnItems.filter((item) => item.runId === runId),
              contextHandoffs: projection.contextHandoffs.filter(
                (handoff) =>
                  handoff.targetRunId === runId ||
                  handoff.toProviderThreadId ===
                    projection.runs.find((run) => run.id === runId)?.providerThreadId,
              ),
              contextTransfers: projection.contextTransfers.filter(
                (transfer) =>
                  transfer.targetThreadId === threadId &&
                  transfer.targetRunId === runId &&
                  transfer.type === "fork" &&
                  transfer.status === "pending",
              ),
            };
          }),
        ),
      getTurnStartHistory: (threadId, runIds) =>
        service
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  TURN_START_HISTORY_TYPES.includes(item.type) &&
                  (runIds === undefined || (item.runId !== null && runIds.includes(item.runId))),
              ),
            ),
          ),
      sumTurnStartHistory: (threadId, cost) =>
        service
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              cost(
                projection.turnItems.filter((item) => TURN_START_HISTORY_TYPES.includes(item.type)),
              ),
            ),
          ),
      getRuntimeRecoveryProjection: (threadId) =>
        Effect.gen(function* () {
          const projection = yield* service.getThreadProjection(threadId);
          const bindings = (yield* Ref.get(replayState)).providerSessionThreadIds;
          return {
            ...projection,
            detachedSessionIds: new Set(
              projection.providerSessions
                .filter((session) => !bindings.get(session.id)?.has(threadId))
                .map((session) => session.id),
            ),
            sharedSessionIds: new Set(
              projection.providerSessions
                .filter((session) => (bindings.get(session.id)?.size ?? 0) > 1)
                .map((session) => session.id),
            ),
          };
        }),
      getInheritedBackgroundTurnItems: (input) =>
        service
          .getThreadProjection(input.threadId)
          .pipe(
            Effect.map(({ runs, turnItems }) =>
              selectInheritedBackgroundTurnItems({ ...input, runs, turnItems }),
            ),
          ),
      getRunAttemptState: (threadId, runId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((candidate) => candidate.id === runId);
          return run && { status: run.status, activeAttemptId: run.activeAttemptId };
        }),
      getRunModel: (threadId, runId) =>
        Ref.get(replayState).pipe(
          Effect.map(({ projections }) => {
            const run = projections.get(threadId)?.runs.find((candidate) => candidate.id === runId);
            return (
              run && {
                status: run.status,
                providerInstanceId: run.providerInstanceId,
                model: run.modelSelection.model,
              }
            );
          }),
        ),
      getThreadSnapshot: (threadId) =>
        service.getThreadProjection(threadId).pipe(
          Effect.flatMap((projection) =>
            Ref.get(sequence).pipe(
              Effect.map((snapshotSequence) => ({
                schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
                snapshotSequence,
                projection,
              })),
            ),
          ),
        ),
      searchThreadStream: (input) => Stream.fromEffect(service.searchThread(input)),
      searchThread: (input) =>
        service.getThreadSnapshot(input.threadId).pipe(
          Effect.flatMap(({ projection, snapshotSequence }) =>
            projection.thread.deletedAt !== null
              ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: input.threadId }))
              : Effect.succeed(
                  // This store has no project records, so only worktree paths resolve labels.
                  findProjectedThreadItems(
                    projection.visibleTurnItems,
                    input,
                    snapshotSequence,
                    projection.thread.worktreePath ?? undefined,
                  ),
                ),
          ),
        ),
      getThreadHistoryPage: (threadId, cursor, throughEntryId, preview) =>
        service.getThreadSnapshot(threadId).pipe(
          Effect.flatMap(({ projection, snapshotSequence }) =>
            Effect.gen(function* () {
              if (projection.thread.deletedAt !== null)
                return yield* new ProjectionStoreThreadNotFoundError({ threadId });
              if (
                throughEntryId !== undefined &&
                !projection.visibleTurnItems.some((row) =>
                  matchesHistoryTarget(row, throughEntryId),
                )
              )
                return yield* new ProjectionStoreHistoryTargetNotFoundError({ threadId });
              return yield* Effect.try({
                try: () => {
                  const visible = projection.visibleTurnItems.map((row) => ({
                    ...row,
                    item: projectTurnItemForWire(row.item),
                  }));
                  const page = selectHistoryPageFromCursor({
                    items: visible,
                    cursor,
                    throughEntryId,
                    snapshotSequence,
                  });
                  const items = [
                    ...missingInterruptRequests(visible, page.items),
                    ...page.items,
                  ].map((row, position) => ({ ...row, position }));
                  const includesActivity =
                    preview === "around" ||
                    preview === "around-local" ||
                    (preview === "if-target" &&
                      throughEntryId !== undefined &&
                      !page.items.some((row) => matchesHistoryTarget(row, throughEntryId)));
                  const conversationOnly = preview && !includesActivity;
                  const checkpointIds = new Set(
                    conversationOnly
                      ? []
                      : items.flatMap(({ item }) =>
                          item.type === "checkpoint" ? [item.checkpointId] : [],
                        ),
                  );
                  const checkpoints = projection.checkpoints.filter(
                    (checkpoint) =>
                      checkpointIds.has(checkpoint.id) &&
                      checkpoint.files.length <= THREAD_HISTORY_MAX_CHECKPOINT_FILES,
                  );
                  return {
                    ...page,
                    snapshotSequence,
                    ...(includesActivity ? { includesActivity: true as const } : {}),
                    ...(checkpoints.length === 0 ? {} : { checkpoints }),
                    items: conversationOnly
                      ? items.filter((row) => isConversationHistoryItem(row.item))
                      : items,
                  };
                },
                catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
              });
            }),
          ),
        ),
      getThreadMediaPage: (threadId, mediaCursor) => {
        const { cursor, end } = decodeThreadMediaCursor(mediaCursor);
        return service.getThreadHistoryPage(threadId, cursor).pipe(
          Effect.map((page) =>
            selectThreadMediaPage({
              rows: page.items,
              cursor,
              ...(end === undefined ? {} : { end }),
              nextCursor: page.nextCursor,
              hasMoreHistory: page.hasMoreHistory,
            }),
          ),
        );
      },
      getTimelinePage: (threadId, options) =>
        service.getThreadProjection(threadId).pipe(
          Effect.map((projection) => {
            const matching = projection.visibleTurnItems.filter((row) =>
              options.itemId === undefined
                ? row.position > (options.afterPosition ?? -1) &&
                  row.position < (options.beforePosition ?? Infinity) &&
                  (options.view === "activity" ||
                    (row.item.type === "notification" && options.includeNotifications === true) ||
                    ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type))
                : row.sourceItemId === options.itemId,
            );
            return {
              items:
                options.fromEnd === true || options.beforePosition !== undefined
                  ? matching.slice(-options.limit)
                  : matching.slice(0, options.limit),
              totalItems: projection.visibleTurnItems.length,
              hasMore: matching.length > options.limit,
            };
          }),
        ),
      getThreadSnapshotWindow: (threadId, options) =>
        service.getThreadSnapshot(threadId).pipe(
          Effect.map((snapshot) => {
            const anchorIndex =
              options.anchorItemId === undefined
                ? snapshot.projection.visibleTurnItems.length
                : snapshot.projection.visibleTurnItems.findIndex(
                    (row) => row.sourceItemId === options.anchorItemId,
                  ) + 1;
            const candidates = snapshot.projection.visibleTurnItems.slice(0, anchorIndex);
            const turnStarts = threadHistoryTurnStarts(candidates.map((row) => row.item));
            const turnAnchors =
              options.userTurnLimit === undefined
                ? []
                : candidates.flatMap((_row, index) => (turnStarts[index] ? [index] : []));
            const rawStart = turnAnchors.at(-(THREAD_HISTORY_MAX_RAW_TURNS + 2)) ?? 0;
            const anchors = turnAnchors.filter(
              (index) => index >= rawStart && isThreadHistoryUserTurn(candidates[index]!.item),
            );
            const anchorLimit = (options.userTurnLimit ?? 0) + 2;
            const start =
              anchors.length > 0
                ? anchors.length < anchorLimit
                  ? rawStart
                  : anchors.at(-anchorLimit)!
                : Math.max(0, anchorIndex - options.rowLimit);
            const latestTurnRows = anchors.length > 0 ? anchorIndex - anchors.at(-1)! : 0;
            const rowLimit =
              options.rowLimit > 0 &&
              latestTurnRows > 0 &&
              latestTurnRows <= THREAD_HISTORY_PAGE_POLICY.maxTurnItems
                ? THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT
                : options.rowLimit;
            const visibleTurnItems = candidates.slice(
              Math.max(start, anchorIndex - Math.max(0, rowLimit)),
            );
            const hidden = snapshot.projection.runs.filter((run) => run.status === "rolled_back");
            const last = hidden.at(-1);
            return {
              ...snapshot,
              projection: {
                ...snapshot.projection,
                visibleTurnItems,
                ...(last && {
                  rolledBackRuns: {
                    count: hidden.length,
                    lastId: last.id,
                    ...(hidden.length <= SNAPSHOT_MAX_UNDONE_RUN_IDS && {
                      runIds: hidden.map((run) => run.id),
                    }),
                  },
                }),
              },
            };
          }),
        ),
    };

    return service;
  }),
);
