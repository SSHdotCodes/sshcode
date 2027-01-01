import { detailedPick, wantsDetailedLook } from "../sessionBoxes/boxFaces.ts";
import { AUTO_TITLE_COMMAND_PREFIX, boxTitles } from "../sessionBoxes/boxNamerCache.ts";
import { threadPictureAssetIds } from "../assets/threadPictureIds.ts";
import {
  attachedLinkTargets,
  deniesLinkedThreadMutation,
  inactiveLinkTarget,
  isThreadLinkDeliveryBlocked,
  isLinkedMember,
  isThreadLinkMutationDenied,
  isRemoteLink,
  linkById,
  remoteLinkPeer,
  linksOf,
  linkPeerTitle,
  LINK_PEER_TEXT_ONLY,
  LINK_PEER_WRITE_DENIED,
  quietLinkTarget,
  sharedLink,
  threadLinkShell,
} from "./ThreadLinks.ts";
import {
  assertProviderInstanceEnabled,
  ProjectAdmissionCommandId,
  ThreadManagementProviderInstanceDisabledError,
} from "./ProviderInstancePolicy.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import {
  DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX,
  delegatedTaskQuestionIds,
  delegatedTaskQuestionOf,
} from "./delegatedTaskQuestionNotice.ts";
import {
  ACCOUNT_MOVE_COMMAND_WAIT_MS,
  AccountMoveUnavailableError,
  accountMoveCalledOff,
  accountMoveHasDeadline,
  accountMoveItemBoundary,
  makeAccountMove,
  moveQueue,
  type AccountMoveBoundary,
} from "./AccountMove.ts";
import {
  advanceConditionalQuestionChain,
  combineRecoveredConditionalStepAnswers,
  ConditionalQuestionStore,
  earlierConditionalStepRequestIds,
  initialConditionalQuestionChain,
} from "./ConditionalUserQuestion.ts";
import { isFirstCreatedChatFailure } from "./createdChatFailure.ts";
import * as LocalSubagentResources from "../execution/LocalSubagentResources.ts";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import {
  CHAT_TITLE_CHANGED,
  isOrchestrationV2WorkActive,
  providerSteeringExecution,
} from "@t3tools/contracts";
import {
  delegatedTaskProgressForTask,
  leftSubagentsUnheard,
  WAITING_FOR_INTERNET,
  delegatedTaskRuns,
  readWithLimitedRunsHeld,
  usageLimitOn,
} from "./DelegatedTaskProgress.ts";
import {
  commitsSinceArgs,
  ownSubagentCheckout,
  SEEN_TURN_ITEM_TYPES,
  subagentSeen,
} from "./SubagentSeen.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import type {
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2UserInputQuestion,
  ThreadMediaPage,
} from "@t3tools/contracts";
import { pickedUserInputImages, TURN_STOPPED_CODE } from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  latestUnheldRun,
  runRanAfter,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "@t3tools/shared/threadPullRequests";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "@t3tools/shared/threadPullRequests";
import {
  addsChatToolOptIn,
  AGENT_MODEL_NOTICE_PREFIX,
  SUBAGENTS_MOVED_NOTICE_PREFIX,
  isHelperThreadId,
  isTerminalRunStatus,
  TerminalHandoffError,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type ChatAttachment,
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  NodeId,
  NonNegativeInt,
  THREAD_PINNED_MESSAGES_LIMIT,
  type ThreadPinnedMessage,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2MovedSubagents,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  latestProviderTurnForAttempt,
  isLiveTurnQuestion,
  RuntimeRequestId,
  isOverviewThreadId,
  orchestrationV2RunWorkStartedAt,
  ProviderInstanceId,
  ProviderInteractionMode,
  resolveProviderInstanceEnabled,
  type ProviderSessionId,
  type ProviderThreadId,
  RunId,
  RuntimeMode,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  ThreadLinkedPullRequest,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { threadToolOverridesEqual } from "@t3tools/shared/agentTools";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { modelSwitchSince, unshownRunIds } from "./modelSwitch.ts";
import { isPlaceholderThreadTitle } from "./placeholderThreadTitle.ts";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkTaskHoldsCompletion,
  derivePendingBackgroundWork,
  backgroundWorkInterruptTarget,
  hasPendingBackgroundSubagent,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProjectStore from "./ProjectStore.ts";
import * as ClaudeTimers from "./ClaudeTimers.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import {
  CommandPolicyV2,
  expandedCitationInputError,
  isNativeMaintenanceCommand,
  resolveMessageDispatchIntent,
} from "./CommandPolicy.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import {
  ContextHandoffServiceV2,
  conversationRuns,
  readHandoffHistory,
  readProviderSwitchHistory,
} from "./ContextHandoffService.ts";
import { continuesImportedSession } from "./importedSession.ts";
import { SECRET_REQUEST_ANSWER_MESSAGE_ID_PREFIX } from "./secretRequestAnswer.ts";
import { planRollback, rollbackScope } from "./rollbackPlan.ts";
import { UserClientCommand } from "./userClientCommand.ts";
import { notificationTurnItem } from "@t3tools/provider-core/server/notification";
import { t3AcpInstructionState } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  isRestartContinuationSource,
  neverReachedProvider,
  restartContinuationMessageId,
  rosterTaskWakesAgent,
  runOutcome,
} from "./RestartBackgroundNote.ts";
import {
  appOwnedMonitorGeneration,
  delegatedCompletionWakeDetail,
  delegatedFailureHandoff,
  delegatedLimitNotice,
  heardOnlyOfStop,
  isAgentSentMessage,
  isAutomaticWakeMessage,
  joinsLiveTurn,
  isBufferedProviderNotification,
  isUndeliveredMailboxSteer,
  reofferedWake,
  threadSendFields,
} from "./NotificationMailbox.ts";
import { isProviderRetryDue, startedProviderRetry } from "./ProviderRetry.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import {
  type CancelUnsettledEffects,
  EventSinkV2,
  refusedForNewTurn,
  delegatedCompletionWrite,
  runFieldsWrite,
  providerThreadStatusWrite,
} from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  AGENT_WORK_ITEM_TYPES,
  steerRecovery,
  withUnreadMessages,
} from "./MidTurnMessageReplay.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { makeThreadReactionLine } from "./ThreadReactionLine.ts";
import { AgentQueueOwner, ownsQueuedSend } from "./AgentQueueOwner.ts";
import { fromLinkedChat } from "@t3tools/provider-core/server/linkedPeerText";
import { DispatchModeLimit, exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import {
  applyToProjection,
  emptyProjection,
  isLeadManagedTask,
  SIGN_IN_WAIT_ITEMS,
  allWorkWasStopped,
  stopWasRequested,
  threadShellFromProjection,
  waitsForSignIn,
  ProjectionStoreV2,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type OwnSubagentId,
  type ProjectionCheckpointContext,
  type ProjectionStoreV2Error,
  type ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import {
  ProviderStorageRetry,
  repeatUntilStorageAvailable,
} from "../persistence/retrySqliteFull.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeProviderFailure,
  RUNTIME_MODE_CHANGED,
  SELECTION_CHANGED,
} from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import {
  BackgroundCompactions,
  layer as backgroundCompactionsLayer,
} from "./BackgroundCompactionService.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import {
  directSteerSlot,
  isAutomaticCompletionRun,
  movedQueueSlots,
  queueSlot,
  queuedRunsInDeliveryOrder,
} from "./QueuedRunOrder.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import {
  completionWakeOutstanding,
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
  makeSubagentChildThread,
  delegatedTaskEarlierRuns,
  delegatedTaskResult,
  delegatedTaskProgress,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  forkableSourceRunStatusError,
  isForkableSourceRunStatus,
  ThreadForkServiceV2,
} from "./ThreadForkService.ts";
import { planThreadDeletion, threadDeletionRecords } from "./ThreadDeletion.ts";
import { armedBySetting, limitResumeComing } from "./limitWait.ts";
import { wentOnSince } from "./runContinuation.ts";
import {
  endProviderStartItem,
  openProviderStartItem,
  providerStartItemId,
} from "./slowProviderStart.ts";
import { WORKSPACE_PREPARATION_INPUT, workspacePreparationItem } from "./workspacePreparation.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Set from the authenticated client grant before its command enters the serialized dispatcher. */
export const CanEnableChatTools = Context.Reference<boolean>(
  "t3/orchestration-v2/CanEnableChatTools",
  { defaultValue: () => true },
);

export class OrchestratorDispatchError extends Schema.TaggedError<OrchestratorDispatchError>()(
  "OrchestratorDispatchError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

export class OrchestratorThreadAlreadyExistsError extends Schema.TaggedError<OrchestratorThreadAlreadyExistsError>()(
  "OrchestratorThreadAlreadyExistsError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} already exists. Use a new thread id.`;
  }
}

export class OrchestratorCommandRejectedError extends Schema.TaggedError<OrchestratorCommandRejectedError>()(
  "OrchestratorCommandRejectedError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    reason: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return (
      this.reason ??
      `Orchestration command ${this.commandType} (${this.commandId}) was rejected before commit.`
    );
  }
}

function staleArchiveRow(
  command: Extract<OrchestrationV2Command, { type: "thread.delete" | "thread.unarchive" }>,
  thread: OrchestrationV2ThreadProjection["thread"],
) {
  if (command.expectedArchivedAt === undefined) return null;
  if (
    thread.deletedAt === null &&
    thread.archivedAt !== null &&
    DateTime.toEpochMillis(thread.archivedAt) === DateTime.toEpochMillis(command.expectedArchivedAt)
  )
    return null;
  return new OrchestratorCommandRejectedError({
    commandId: command.commandId,
    commandType: command.type,
    reason: "This chat changed. Check the archive and try again.",
  });
}

export class OrchestratorProjectionError extends Schema.TaggedError<OrchestratorProjectionError>()(
  "OrchestratorProjectionError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to load orchestration projection for thread ${this.threadId}.`;
  }
}

export class OrchestratorDomainEventStreamError extends Schema.TaggedError<OrchestratorDomainEventStreamError>()(
  "OrchestratorDomainEventStreamError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed while streaming orchestration domain events.";
  }
}

export class OrchestratorProviderAdapterError extends Schema.TaggedError<OrchestratorProviderAdapterError>()(
  "OrchestratorProviderAdapterError",
  {
    commandId: CommandId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter failed while dispatching orchestration command ${this.commandId}.`;
  }
}

export class OrchestratorSubagentThreadReadOnlyError extends Schema.TaggedError<OrchestratorSubagentThreadReadOnlyError>()(
  "OrchestratorSubagentThreadReadOnlyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return "This subagent is run by its provider and cannot take messages. Message the parent thread instead.";
  }
}

/** Asks the sender's own question again, when its `DispatchModeLimit` has one. */
export const recheckDispatchLimit = (command: OrchestrationV2ServerCommand) =>
  Effect.flatMap(DispatchModeLimit, (limit) =>
    limit?.recheck === undefined
      ? Effect.void
      : limit.recheck.pipe(
          Effect.mapError(
            ({ message }) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: message,
              }),
          ),
        ),
  );

/** The command's thread runs above the modes its sender may touch (see `DispatchModeLimit`). */
export class OrchestratorThreadAboveModeLimitError extends Schema.TaggedError<OrchestratorThreadAboveModeLimitError>()(
  "OrchestratorThreadAboveModeLimitError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    mode: Schema.Literals(["runtime", "interaction"]),
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} now runs in ${this.runtimeMode}/${this.interactionMode} mode, above what this caller may change.`;
  }
}

export class OrchestratorSteerBlockedByQuestionError extends Schema.TaggedError<OrchestratorSteerBlockedByQuestionError>()(
  "OrchestratorSteerBlockedByQuestionError",
  { commandId: CommandId, threadId: ThreadId, requestIds: Schema.Array(RuntimeRequestId) },
) {
  override get message(): string {
    return `Unsent. Question pending. Use t3_pending_request_read with threadId ${this.threadId}, requestId ${this.requestIds.join(" or ")}. Respond only if authorized. Never guess.`;
  }
}

export class OrchestratorCommandPreviouslyRejectedError extends Schema.TaggedError<OrchestratorCommandPreviouslyRejectedError>()(
  "OrchestratorCommandPreviouslyRejectedError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was previously rejected: ${this.detail}`;
  }
}

export class OrchestratorCommandIdConflictError extends Schema.TaggedError<OrchestratorCommandIdConflictError>()(
  "OrchestratorCommandIdConflictError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    receiptThreadId: ThreadId,
    commandThreadId: ThreadId,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was already handled for thread ${this.receiptThreadId} and cannot be replayed for ${this.commandThreadId}.`;
  }
}

/**
 * A command receipt only proves that this exact command already ran for the
 * thread it was recorded against. Replaying it for a command aimed at another
 * thread would report success for work that never happened there, so the
 * dispatcher rejects the reuse instead (mirrors v1's command-id conflict).
 */
export function canReplayCommandReceipt(
  receiptThreadId: ThreadId,
  commandThreadId: ThreadId,
): boolean {
  return receiptThreadId === commandThreadId;
}

/**
 * The text of one answer to a question that is answered by message. Clients
 * send a multi-choice answer as the list of picked options; each picked option
 * gets its own line, since option labels can contain commas.
 */
export function messageAnswerText(answer: unknown): string {
  if (typeof answer === "string") return answer.trim();
  if (!Array.isArray(answer)) return "";
  const picked = answer.flatMap((option) =>
    typeof option === "string" && option.trim().length > 0 ? [option.trim()] : [],
  );
  return picked.length > 1 ? picked.map((option) => `- ${option}`).join("\n") : (picked[0] ?? "");
}

/** An answer's history keeps the pictures of the options it picked. */
function withPickedImages(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: Readonly<Record<string, unknown>>,
) {
  const picked = pickedUserInputImages(questions, answers);
  return picked === undefined ? {} : { pickedImagesByQuestionId: picked };
}

export const OrchestratorV2Error = Schema.Union([
  // AccountMove also reads restart eligibility through ThreadManagementService.
  Schema.suspend(() => AccountMoveUnavailableError),
  ThreadManagementProviderInstanceDisabledError,
  TerminalHandoffError,
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorSteerBlockedByQuestionError,
]);
export type OrchestratorV2Error = typeof OrchestratorV2Error.Type;

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
}

export interface OrchestratorV2AdoptInput {
  readonly commandId: CommandId;
  /** The chat taking over. The moved tasks join its live run, else its latest. */
  readonly threadId: ThreadId;
  readonly fromThreadId: ThreadId;
  /** Only these tasks' child chats. Default: those still working or holding an unread result. */
  readonly taskIds?: ReadonlyArray<NodeId>;
  /** Supplied when the caller holds remote task locks before entering adoption. */
  readonly remote?: {
    /** Return `true` to move, `false` to skip as unavailable, or a skip reason string. */
    readonly canMove: (task: OrchestrationV2Subagent) => boolean | string;
    readonly isLocked: (task: OrchestrationV2Subagent) => boolean;
  };
}

export interface OrchestratorV2AdoptResult {
  /** Every moved task record, follow-ups included. */
  readonly moved: ReadonlyArray<OrchestrationV2Subagent>;
  readonly skipped: ReadonlyArray<{ readonly taskId: NodeId; readonly reason: string }>;
  /** Moved child chats with a question waiting for an answer. */
  readonly asking: ReadonlyArray<ThreadId>;
  /** Remote child chats found without a held task lock; caller should lock and retry. */
  readonly missingRemoteLocks?: ReadonlyArray<ThreadId>;
}

export interface OrchestratorV2Shape {
  readonly resumeQueuedRuns: Effect.Effect<number, OrchestratorV2Error>;
  /** Startup pass that settles delegated-task results and deliveries runs left behind. */
  readonly recoverDelegatedTasks: Effect.Effect<void>;
  /**
   * Moves another chat's app-owned subagents, with their child chats, to a live run. Task
   * IDs stay, so results, questions, follow-ups and grades then go to the adopter.
   */
  readonly adoptSubagents: (
    input: OrchestratorV2AdoptInput,
  ) => Effect.Effect<OrchestratorV2AdoptResult, OrchestratorV2Error>;
  /** Other chats here whose subagents `threadId` could take over, most recent first. */
  readonly subagentTakeoverSources: (
    threadId: ThreadId,
    options?: { readonly includeRemote?: boolean },
  ) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string; readonly count: number }>,
    OrchestratorV2Error
  >;
  /** Current owning chat for a subagent task id, or null when no record exists. */
  readonly getSubagentOwnerThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, OrchestratorProjectionError>;
  /** The ids of the subagents a chat started itself, oldest first, without reading their records. */
  readonly getOwnSubagentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OwnSubagentId>, OrchestratorProjectionError>;
  readonly recoverCheckpointDelegation: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /**
   * Settles a delegated child's task once nothing holds it any more: on demand, when a
   * read finds it unsettled, or after its restart continuation of `sourceRunId` declined
   * or failed, which then no longer holds it. The queue behind that run then waits for the
   * user, unless the run was only a `compaction` or told of an `ended_question`.
   */
  readonly recoverDelegatedTask: (
    threadId: ThreadId,
    sourceRunId?: RunId,
    settled?: "restart" | "compaction" | "ended_question" | "limit",
  ) => Effect.Effect<void>;
  /**
   * Whether a delegated child's apparent result is not final yet: a restart
   * continuation is pending, or the child is working again.
   * A taskId limits the check to that follow-up's runs.
   */
  readonly delegatedTaskResultPending: (
    childThreadId: ThreadId,
    taskId?: NodeId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /**
   * Whether a restart continuation of this cut run has not started yet, so the
   * run's status is not its outcome. A failed read counts as not pending.
   */
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /**
   * Resolves once that continuation has run or was declined. A declined one
   * records no thread event, so a waiter needs this to wake.
   */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean | "if-target" | "around" | "around-local",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getThreadMediaPage: (
    threadId: ThreadId,
    cursor: string,
  ) => Effect.Effect<ThreadMediaPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (
    threadId: ThreadId,
    view?: "transcript",
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  /** See `ProjectionStoreV2Shape.readShellSnapshot`. */
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  /**
   * Reads a thread's lineage and link header even after soft-delete, or `null` if unknown.
   * Used by sharing/link ancestor walks so deleting a fork source does not look broken.
   */
  readonly getThreadLineageNode?: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadShell,
      "id" | "deletedAt" | "lineage" | "threadLink" | "threadLinks"
    > | null,
    OrchestratorV2Error
  >;
  /** In memory: whether the thread may be linked; without an id, whether any thread may be. */
  readonly mayHaveThreadLink: (threadId?: ThreadId) => Effect.Effect<boolean>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    /** Keep only this type, before the bounded buffer retains anything. */
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  readonly streamDomainEventsFiltered?: (input: {
    readonly eventTypes: ReadonlyArray<OrchestrationV2DomainEvent["type"]>;
    readonly filter?: (event: OrchestrationV2DomainEvent) => boolean;
  }) => Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "t3/orchestration-v2/Orchestrator/OrchestratorV2",
) {}

/**
 * Domain events of these types that pass `filter`, checked when they are published. A service
 * without it (checked via `Object.hasOwn`, for Effect `Layer.mock` proxies) filters its
 * `streamDomainEvents` the same way.
 */
export const streamDomainEventsFiltered = (
  source: {
    readonly streamDomainEvents: OrchestratorV2Shape["streamDomainEvents"];
    readonly streamDomainEventsFiltered?:
      | OrchestratorV2Shape["streamDomainEventsFiltered"]
      | undefined;
  },
  input: {
    readonly eventTypes: ReadonlyArray<OrchestrationV2DomainEvent["type"]>;
    readonly filter?: (event: OrchestrationV2DomainEvent) => boolean;
  },
): Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error> => {
  if (
    Object.hasOwn(source, "streamDomainEventsFiltered") &&
    typeof source.streamDomainEventsFiltered === "function"
  ) {
    return source.streamDomainEventsFiltered(input);
  }
  const types = new Set(input.eventTypes);
  return source.streamDomainEvents.pipe(
    Stream.filter((event) => types.has(event.type) && (input.filter?.(event) ?? true)),
  );
};

/** A finished turn can still have background work. A queued turn keeps its ID when it starts. */
export function stopTargets(runs: ReadonlyArray<OrchestrationV2Run>) {
  const latest = latestExecutedRun(runs);
  return runs.filter((run) => run === latest || !isTerminalRunStatus(run.status));
}

/** Run ordinals can skip values: a queued run moves past newer runs when it starts. */
function nextRunOrdinal(projection: Pick<OrchestrationV2ThreadProjection, "runs">): number {
  return projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;
}

/**
 * Explicit continuations already know their source, even if a restart cut it
 * before provider startup. A background wake or delegated result inherits the
 * last started run only once it reaches the front of the queue. The answer to a
 * secret card travels as a notice, but the agent had stopped for the user: like
 * the answer to a question it starts the clock again.
 */
function inheritedWorkStart(
  now: DateTime.Utc,
  runs: ReadonlyArray<OrchestrationV2Run>,
  trigger: {
    readonly messageId: MessageId;
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
    readonly restartContinuationOfRunId?: RunId | undefined;
    readonly providerRetryContinuationOfRunId?: RunId | undefined;
    readonly manualContinuationOfRunId?: RunId | undefined;
    readonly usageLimitContinuationOfRunId?: RunId | undefined;
    readonly continueWorkOfRunId?: RunId | undefined;
  },
  queued = false,
): Pick<OrchestrationV2Run, "workStartedAt"> {
  const sourceId =
    trigger.restartContinuationOfRunId ??
    trigger.providerRetryContinuationOfRunId ??
    trigger.manualContinuationOfRunId ??
    trigger.usageLimitContinuationOfRunId;
  if (sourceId !== undefined) {
    const source = runs.find((run) => run.id === sourceId);
    if (source) {
      const start = orchestrationV2RunWorkStartedAt(source);
      // The agent did no work between losing its connection and the retry. Carry
      // forward the time worked, including earlier attempts, across every drop.
      if (
        source.id === trigger.providerRetryContinuationOfRunId &&
        source.automaticProviderRetry?.networkDeadline !== undefined &&
        source.completedAt !== null
      ) {
        const worked = Math.max(
          0,
          DateTime.toEpochMillis(source.completedAt) - DateTime.toEpochMillis(start),
        );
        return { workStartedAt: DateTime.subtract(now, { milliseconds: worked }) };
      }
      return { workStartedAt: start };
    }
  }
  // A plain Continue (e.g. after restart cancellation) can race a newer turn.
  // Only the stopped run still shown by the shell can supply its clock.
  if (trigger.continueWorkOfRunId !== undefined) {
    const latest = latestUnheldRun(runs);
    if (
      latest?.id === trigger.continueWorkOfRunId &&
      (latest.status === "cancelled" || latest.status === "failed" || latest.status === "completed")
    )
      return { workStartedAt: orchestrationV2RunWorkStartedAt(latest) };
  }
  if (queued || (trigger.notification === undefined && trigger.delegatedCompletion === undefined))
    return {};
  if (trigger.messageId.startsWith(SECRET_REQUEST_ANSWER_MESSAGE_ID_PREFIX)) return {};
  const previous = runs
    .flatMap((run) => (run.startedAt === null ? [] : [{ run, startedAt: run.startedAt }]))
    .toSorted(
      (left, right) =>
        DateTime.Order(right.startedAt, left.startedAt) || right.run.ordinal - left.run.ordinal,
    )[0]?.run;
  return previous === undefined ? {} : { workStartedAt: orchestrationV2RunWorkStartedAt(previous) };
}

/** Whether two runs go to the same account and model, so one can take the other's message. */
const sameRoute = (
  left: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection">,
  right: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection">,
) =>
  left.providerInstanceId === right.providerInstanceId &&
  left.modelSelection.model === right.modelSelection.model;

/** Whether a running turn takes server news without losing the tools it is running. */
const takesNewsMidTurn = (turns: OrchestrationV2ProviderCapabilities["turns"]) =>
  turns.supportsActiveSteering && turns.activeSteeringInterruptsTools !== true;

/** A native `/goal` command. It changes the provider's goal, so it never steers a running turn. */
function isGoalCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly linkedPeer?: import("@t3tools/contracts").ThreadLinkPeer | undefined;
  readonly senderLabel?: string | undefined;
}): boolean {
  return (
    !fromLinkedChat(message) &&
    message.attachments.length === 0 &&
    /^\/goal(?:\s|$)/u.test(message.text.trim())
  );
}

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

const needsWorktree = (thread: OrchestrationV2AppThread) =>
  thread.worktreePending === true && thread.worktreePath === null;

const missingWorktree = (command: OrchestrationV2ServerCommand) =>
  new OrchestratorCommandRejectedError({
    commandId: command.commandId,
    commandType: command.type,
    reason: "Choose a worktree or switch to the project root.",
  });

function commandThreadId(command: OrchestrationV2ServerCommand): ThreadId {
  switch (command.type) {
    case "delegated_task.adopt":
    case "delegated_task.remote.sync":
    case "thread.remote-parent.reparent":
    case "thread.create":
    case "thread.created.report":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tool-overrides.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.pull-request.watch":
    case "thread.pull-request-watch.sync":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "provider-retry.cancel":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "queued-message.promote-to-steer":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "thread.user-input.dismiss":
    case "thread.user-input.keep-open":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.background-work.settle":
    case "thread.stop":
    case "provider.switch":
      return command.threadId;
    case "delegated_task.request":
    case "delegated_task.wake-policy":
    case "delegated_task.cancel-requested":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "secret_request.record":
    case "user_question.ask":
      return command.threadId;
    case "thread.fork":
    case "thread.merge_back":
      return command.targetThreadId;
  }
}

function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// Clients seed a new thread with its first message, and empty threads start as "New thread" (or
// "New chat") or an agent's placeholder. Any other title on a thread without messages was chosen
// on purpose, and so was a fork's once it is no longer the "<source> fork" it starts as.
function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  const title = thread.title.trim();
  return (
    (thread.forkedFrom === null || !title.endsWith(" fork")) &&
    title.length > 0 &&
    title !== "New thread" &&
    title !== "New chat" &&
    !isPlaceholderThreadTitle(title) &&
    title !== titleSeed?.trim()
  );
}

function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

/**
 * The usage limit that keeps `next` queued: the latest started run ended at a limit on the
 * chat's account. After an agent picks another account, work queued before the pick stays on
 * its own account, so each account is judged by its own runs: a turn on one neither clears
 * nor imposes the other's limit. The picked account counts only what ran since the pick.
 */
function queueUsageLimit(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "providerSessions"
  >,
  next: OrchestrationV2Run | undefined,
): OrchestrationV2Run | null {
  const { thread } = projection;
  const limitOn = (account: ProviderInstanceId, runs: ReadonlyArray<OrchestrationV2Run>) =>
    usageLimitOn(account, runs, projection);
  const pickedAt =
    thread.agentSelectionAt === undefined
      ? undefined
      : DateTime.toEpochMillis(thread.agentSelectionAt);
  if (pickedAt === undefined) return limitOn(thread.providerInstanceId, projection.runs);
  if (
    next !== undefined &&
    next.providerInstanceId !== thread.providerInstanceId &&
    DateTime.toEpochMillis(next.requestedAt) <= pickedAt
  )
    return limitOn(
      next.providerInstanceId,
      projection.runs.filter((run) => run.providerInstanceId === next.providerInstanceId),
    );
  return (
    limitOn(thread.providerInstanceId, projection.runs) ??
    limitOn(
      thread.providerInstanceId,
      projection.runs.filter(
        (run) =>
          run.providerInstanceId === thread.providerInstanceId &&
          (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) > pickedAt),
      ),
    )
  );
}

/**
 * Whether `other` was asked for since `limited` ended at its limit and goes on in its place. A
 * message that waits in the queue does not: the queue starts only once the limited run goes on.
 * Nor does one that left the queue without a start.
 */
const overtakesLimitedRun = (other: OrchestrationV2Run, limited: OrchestrationV2Run) =>
  other.status !== "queued" &&
  !(other.status === "cancelled" && other.startedAt === null) &&
  other.ordinal > limited.ordinal &&
  DateTime.toEpochMillis(other.requestedAt) >=
    DateTime.toEpochMillis(limited.completedAt ?? limited.requestedAt);

/** A reopened preparation item drops the output and exit code of the attempt it replaces. */
function withoutPreparationResult(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) {
  const { output: _output, exitCode: _exitCode, outputIndicatesFailure: _failure, ...rest } = item;
  return rest;
}

function isBlockingRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "preparing" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting"
  );
}

/**
 * A parent thread is "live" for wake purposes while a run is still producing
 * agent output. A run parked at "waiting" is post-terminal drain, so its agent
 * turn is over and a wake is still needed.
 */
function hasLiveRun(projection: Pick<OrchestrationV2ThreadProjection, "runs">): boolean {
  return projection.runs.some(
    (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
  );
}

/** The link with its watch replaced, or removed when `watch` is undefined. */
function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: _previous, ...rest } = link;
  return watch === undefined ? rest : { ...rest, watch };
}

/** A legacy single-PR link as a link entry. Re-linking a pull request keeps its watch. */
function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  return withPullRequestWatch(
    {
      ...key,
      url: linked.url,
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
    },
    threadPullRequestsOf(thread).find((link) => threadPullRequestKeysEqual(link, key))?.watch,
  );
}

function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

const QUEUED_TURN_STEER_WINDOW_MS = 5 * 60_000;

/** Holds a child's settled run for the turn its ended background work starts by itself. */
const backgroundWakeContinuationEffectId = (runId: RunId) =>
  `effect:provider-continuation:${runId}:background-wake`;

function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): "completed" | "failed" | "cancelled" | "interrupted" | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

function latestStableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | null {
  return (
    projection.runs
      .filter((run) => run.status === "completed" && run.checkpointId !== null)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

const NO_FINISHED_ANSWER_TO_FORK =
  "There is no finished answer in this chat to fork from. Wait until one is done, then try again.";
const NO_FINISHED_ANSWER_TO_MERGE =
  "There is no finished answer in this fork to merge back. Wait until one is done, then try again.";

function runForSourcePoint(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "checkpoints">,
  sourcePoint: Extract<
    OrchestrationV2Command,
    { readonly type: "thread.fork" | "thread.merge_back" }
  >["sourcePoint"],
): OrchestrationV2Run | null {
  switch (sourcePoint.type) {
    case "latest_stable":
      return latestStableRun(projection);
    case "run":
      return projection.runs.find((run) => run.id === sourcePoint.runId) ?? null;
    case "checkpoint": {
      const checkpoint = projection.checkpoints.find(
        (candidate) => candidate.id === sourcePoint.checkpointId,
      );
      return checkpoint?.runId === null || checkpoint === undefined
        ? null
        : (projection.runs.find((run) => run.id === checkpoint.runId) ?? null);
    }
  }
}

function providerThreadForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderThread | undefined {
  return run.providerThreadId === null
    ? undefined
    : projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId);
}

function providerTurnForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderTurn | undefined {
  if (run.activeAttemptId === null) {
    return undefined;
  }

  return (
    latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId) ??
    projection.providerTurns.find((turn) => {
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      return attempt?.providerTurnId === turn.id;
    })
  );
}

function contextSourcePointForRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerTurns" | "attempts"
  >,
  run: OrchestrationV2Run,
): OrchestrationV2ContextSourcePoint {
  const providerThread = providerThreadForRun(projection, run);
  const providerTurn = providerTurnForRun(projection, run);
  return {
    threadId: projection.thread.id,
    runId: run.id,
    ...(run.checkpointId === null ? {} : { checkpointId: run.checkpointId }),
    ...(providerThread?.nativeThreadRef === null || providerThread?.nativeThreadRef === undefined
      ? {}
      : { providerThreadRef: providerThread.nativeThreadRef }),
    ...(providerTurn?.nativeTurnRef === null || providerTurn?.nativeTurnRef === undefined
      ? {}
      : { providerTurnRef: providerTurn.nativeTurnRef }),
  };
}

function pendingForkTransferForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): OrchestrationV2ContextTransfer | undefined {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

function pendingMergeBackTransfersForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): ReadonlyArray<OrchestrationV2ContextTransfer> {
  return projection.contextTransfers.filter(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

function latestContextTransfer(
  transfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
): OrchestrationV2ContextTransfer | undefined {
  return transfers.reduce<OrchestrationV2ContextTransfer | undefined>((latest, transfer) => {
    if (latest === undefined) {
      return transfer;
    }
    return DateTime.toEpochMillis(transfer.updatedAt) >= DateTime.toEpochMillis(latest.updatedAt)
      ? transfer
      : latest;
  }, undefined);
}

export function shouldPrepareLegacyImportHandoff(input: {
  readonly hasNativeHistory?: boolean;
  readonly hasCompletedRun: boolean;
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly legacyImportItemCount: number;
}): boolean {
  return (
    input.historyOrigin === "v1_import" &&
    !input.hasNativeHistory &&
    !input.hasCompletedRun &&
    input.legacyImportItemCount > 0
  );
}

export function appendContextHandoffId(
  handoffIds: OrchestrationV2ProviderThread["handoffIds"],
  handoffId: OrchestrationV2ContextHandoff["id"] | null,
): OrchestrationV2ProviderThread["handoffIds"] {
  return handoffId === null ? handoffIds : Array.from(new Set([...handoffIds, handoffId]));
}

function rootProviderThreadsForProvider(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "thread">,
  providerInstanceId: ModelSelection["instanceId"],
): ReadonlyArray<OrchestrationV2ProviderThread> {
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null,
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

function lastDeliveredRunForProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
): OrchestrationV2Run | undefined {
  return conversationRuns(projection.runs).findLast(
    (run) =>
      run.providerThreadId === providerThreadId &&
      (run.status === "completed" ||
        projection.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId)),
  );
}

/**
 * A chat's pinned messages after pinning or unpinning one: a new pin goes last, pinning a pinned
 * message keeps its place, and past the limit the oldest pins drop.
 */
export function withMessagePin(
  pins: ReadonlyArray<ThreadPinnedMessage>,
  change: {
    readonly messageId: MessageId;
    readonly pinned: boolean;
    readonly preview?: string | undefined;
  },
  now: DateTime.Utc,
): ReadonlyArray<ThreadPinnedMessage> {
  const others = pins.filter((pin) => pin.messageId !== change.messageId);
  if (!change.pinned) return others;
  if (others.length !== pins.length) return pins;
  const preview = change.preview?.trim();
  return [
    ...others,
    { messageId: change.messageId, pinnedAt: now, ...(preview ? { preview } : {}) },
  ].slice(-THREAD_PINNED_MESSAGES_LIMIT);
}

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const teamBoard = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
  const claudeTimers = Option.getOrUndefined(
    yield* Effect.serviceOption(ClaudeTimers.ClaudeTimers),
  );
  const checkpointService = yield* CheckpointServiceV2;
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const pendingSteerThreads = new Set(
    yield* projectionStore.getRecoveryThreadIds("steer-when-live").pipe(Effect.orDie),
  );
  const conditionalQuestions = new ConditionalQuestionStore();
  const refreshPendingSteerThread = (threadId: ThreadId) =>
    projectionStore.getThreadRecords(threadId, ["runs"], { activeRunsOnly: true }).pipe(
      Effect.tap((projection) =>
        Effect.sync(() => {
          const activeIds = new Set(
            projection.runs
              .filter(
                (run) =>
                  run.status === "preparing" ||
                  run.status === "starting" ||
                  run.status === "running" ||
                  run.status === "waiting",
              )
              .map((run) => run.id),
          );
          if (
            !projection.runs.some(
              (run) =>
                run.status === "queued" &&
                run.steerWhenLiveRunId !== undefined &&
                activeIds.has(run.steerWhenLiveRunId),
            )
          ) {
            pendingSteerThreads.delete(threadId);
          }
        }),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to refresh pending steers", { threadId, cause }),
      ),
    );
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const providerSessions = yield* ProviderSessionManagerV2;
  const agentScope = yield* AgentScope;
  const backgroundCompactions = yield* BackgroundCompactions;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const accountMoves = yield* makeAccountMove;
  const accountMoveScope = yield* Effect.scope;
  const pendingAccountMoveThreads = new Set<ThreadId>();
  const accountMoveDeadlines = new Map<ThreadId, Deferred.Deferred<void>>();
  const runtimePolicy = yield* RuntimePolicyV2;
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const ownership = yield* ExecutionResources.ExecutionResources;
  const monitors = yield* Effect.serviceOption(MonitorService.MonitorService);
  // Only for the commits a finished subagent made; absent in tests that need no Git.
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const monitorStopReceiptType = "monitor.stop.applied";

  const mapDispatchCause = (command: OrchestrationV2ServerCommand, cause: unknown) =>
    new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause,
    });

  const mapDispatchError =
    (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const mapDelegatedCompletionError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:system:delegated-completion-delivery"),
            commandType: "delegated_task.completion-delivery",
            cause,
          }),
      ),
    );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  const enforceCommandPolicy =
    (command: OrchestrationV2Command) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const makeEvent = <Event extends OrchestrationV2DomainEvent>(
    command: OrchestrationV2ServerCommand,
    event: Omit<Event, "id">,
  ) =>
    Effect.gen(function* () {
      const eventId = yield* mapDispatchError(command)(
        idAllocator.allocate.event({
          threadId: event.threadId,
          commandId: command.commandId,
        }),
      );
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const emit =
    (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>, command: OrchestrationV2ServerCommand) =>
    <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
      Effect.gen(function* () {
        const withId = yield* makeEvent(command, event);
        yield* Ref.update(events, (existing) => [...existing, withId]);
        return withId;
      });

  const readHandoffItems = (
    threadId: ThreadId,
    runIds: ReadonlyArray<RunId | null>,
    includeInherited = false,
  ) =>
    readHandoffHistory(projectionStore.getThreadRecords, threadId, runIds, includeInherited).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
    );

  const readLegacyImportItems = (threadId: ThreadId) =>
    projectionStore.getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: [null] }).pipe(
      Effect.map(({ turnItems }) => turnItems),
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
    );

  // A wake run shows as a notification row, which command projections leave out. Its row draws
  // the run's model switch, so later runs measure from it.
  const modelSwitchFor = (
    threadId: ThreadId,
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "turnItems">,
    to: ModelSelection,
    baseline?: ModelSelection,
  ) =>
    Effect.gen(function* () {
      // The agent's edit already drew a divider, even if this chat stayed idle for a while.
      if (
        projection.thread.agentSelectionAfterRunId !== undefined &&
        projection.thread.agentSelectionAfterRunId ===
          (latestExecutedRun(projection.runs)?.id ?? null) &&
        modelSelectionsEqual(projection.thread.modelSelection, to)
      )
        return {};
      const runIds = unshownRunIds(projection);
      // The usual case reads nothing: with every run in question on this selection already, no
      // row can change the answer. Only a thread whose wakes ran on another selection looks.
      const withoutWakes = modelSwitchSince(projection, to, baseline);
      const unshown = new Set<RunId>(runIds);
      if (
        runIds.length === 0 ||
        (withoutWakes.modelSwitch === undefined &&
          projection.runs.every(
            (run) => !unshown.has(run.id) || modelSelectionsEqual(run.modelSelection, to),
          ))
      ) {
        return withoutWakes;
      }
      const notifications = (yield* projectionStore
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["notification"],
          turnItemRunIds: runIds,
        })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
        .turnItems;
      return modelSwitchSince(
        { runs: projection.runs, turnItems: [...projection.turnItems, ...notifications] },
        to,
        baseline,
      );
    });

  /**
   * What disposing a run's delegated cohort needs, as the events so far leave it: the run, the
   * subagents it started or its delivery names, and the delivery's message with its queued run.
   * Archive disposes every cohort and brings its own runs and subagents.
   */
  const getDelegatedCohortProjectionWithPendingEvents = (
    threadId: ThreadId,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    cohort: RunId | ProjectionRecords<"runs" | "subagents">,
  ) =>
    Effect.gen(function* () {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const read = <K extends ProjectionRecordField>(
        fields: ReadonlyArray<K>,
        filter: ProjectionRecordFilter,
      ) =>
        projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      const withPending = (records: ProjectionRecords<"runs" | "subagents">) => {
        let projection: OrchestrationV2ThreadProjection = {
          ...emptyProjection({
            payload: records.thread,
            occurredAt: records.thread.updatedAt,
          }),
          ...records,
        };
        for (const event of pending) {
          if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
            projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
            continue;
          }
          projection = applyToProjection(projection, event);
        }
        return projection;
      };
      if (typeof cohort !== "string") return withPending(cohort);
      const parent = yield* read(["runs"], { runIds: [cohort] });
      const delivery = withPending({ ...parent, subagents: [] }).runs.find(
        (run) => run.id === cohort,
      )?.delegatedCompletion?.delivery;
      const records = yield* read(["runs", "messages", "subagents", "nodes", "attempts"], {
        messageDelivery: {
          parentRunId: cohort,
          messageId: delivery?.messageId,
          taskIds: delivery?.taskIds ?? [],
        },
      });
      return withPending(records);
    });

  const getProjectionWithPendingEvents = (
    threadId: ThreadId,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    send:
      | Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>
      | "thread"
      | "handoff",
  ) =>
    Effect.gen(function* () {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      // A child created by this command exists only in its pending events until commit.
      const created = pending.find((event) => event.type === "thread.created");
      if (created) return pending.reduce(applyToProjection, emptyProjection(created));
      const pendingHistoryEdits = pending.some(
        (event) =>
          event.type === "run.updated" ||
          event.type === "run.created" ||
          event.type === "message.updated" ||
          (event.type === "turn-item.updated" && event.payload.type === "user_message"),
      );
      const stored = yield* (
        send === "thread" || send === "handoff"
          ? projectionStore
              .getThreadRecords(
                threadId,
                send === "thread" ? [] : ["runs", "attempts", "providerTurns", "providerThreads"],
              )
              .pipe(
                Effect.map((records): OrchestrationV2ThreadProjection => ({
                  ...emptyProjection({
                    payload: records.thread,
                    occurredAt: records.thread.updatedAt,
                  }),
                  ...records,
                })),
              )
          : projectionStore.getMessageDispatchProjection(threadId, {
              messageId: send.messageId,
              targetRunId:
                "targetRunId" in send.dispatchMode
                  ? send.dispatchMode.targetRunId
                  : send.unreadSteer?.runId,
              instanceId: send.modelSelection?.instanceId,
              // Also loads an earlier user message for the empty-thread test
              // an auto deferred start makes in resolveMessageDispatchIntent.
              checkMaintenanceHistory:
                (send.createdBy === "user" && !isNativeMaintenanceCommand(send)) ||
                (send.deliveryIntent === "auto" && send.dispatchMode.type === "defer_start"),
              resultDeliveryOf: send.delegatedCompletion?.parentRunId,
              needsRunHistory:
                send.providerRetryContinuationOfRunId !== undefined ||
                send.restartContinuationOfRunId !== undefined ||
                send.manualContinuationOfRunId !== undefined ||
                send.usageLimitContinuationOfRunId !== undefined ||
                send.continueWorkOfRunId !== undefined ||
                pendingHistoryEdits,
              pendingHistoryEdits,
            })
      ).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      return pending.reduce(applyToProjection, stored);
    });

  const makeSystemEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
    Effect.gen(function* () {
      const eventId = yield* idAllocator.allocate.event({
        threadId: event.threadId,
      });
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const writeSystemEvents = (
    events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
    effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
  ) =>
    Effect.gen(function* () {
      const withIds = yield* Effect.forEach(events, (event) =>
        makeSystemEvent(event as Omit<OrchestrationV2DomainEvent, "id">),
      );
      yield* eventSink.writeWithEffects({ events: withIds, effects });
    });

  // An outstanding result can resume this lead once at a known reset. The banner
  // lets the owner cancel it. Never replace their choice or arm a managed child.
  const delegatedResultRecovery = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    now: DateTime.Utc,
  ) {
    const failure = latestRootProviderFailure(run, items);
    if (
      failure?.class !== "usage_limit" ||
      !failure.resetAt ||
      !(Date.parse(failure.resetAt) > DateTime.toEpochMillis(now)) ||
      thread.limitRecovery?.runId === run.id ||
      thread.providerInstanceId !== run.providerInstanceId ||
      thread.settledOverride === "settled" ||
      thread.deletedAt ||
      thread.archivedAt ||
      isLeadManagedTask(thread)
    )
      return;
    // Saving the result must still succeed if the preference cannot be read.
    const autoResume = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.autoResumeLimitedThreads),
      Effect.orElseSucceed(() => false),
    );
    if (!autoResume) return;
    return {
      type: "thread.metadata-updated" as const,
      threadId: thread.id,
      occurredAt: now,
      payload: {
        ...thread,
        limitRecovery: {
          runId: run.id,
          resetAt: failure.resetAt,
          autoResume,
          requestId: CommandId.make(`delegated-reset:${run.id}`),
        },
      },
    };
  });

  const delegatedResultNotice = (
    limited: OrchestrationV2Run,
    delivery: Pick<OrchestrationV2DelegatedCompletionDelivery, "messageId" | "taskIds">,
    now: DateTime.Utc,
    ordinal: number,
  ) => {
    const threadId = limited.threadId;
    return {
      type: "turn-item.updated",
      threadId,
      runId: limited.id,
      providerInstanceId: limited.providerInstanceId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.userTurnItem({ messageId: delivery.messageId }),
        type: "notification",
        threadId,
        runId: limited.id,
        nodeId: limited.rootNodeId,
        providerThreadId: limited.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        source: { kind: "delegated_task", taskIds: delivery.taskIds },
        outcome: "updated",
        summary:
          delivery.taskIds.length === 1
            ? "Subagent result saved for the next turn."
            : "Subagent results saved for the next turn.",
      },
    } as const;
  };

  const completionDeliveryRun = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) => {
    if (delivery == null) return undefined;
    const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
    return projection.runs.find((candidate) => candidate.id === message?.runId);
  };

  const completionDeliveryMessage = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) =>
    delivery === null || delivery === undefined
      ? undefined
      : projection.messages.find((candidate) => candidate.id === delivery.messageId);

  const delegatedCompletionScope = yield* Effect.scope;
  const completionQuietMs = 15_000;
  const completionMaxWaitMs = 45_000;
  // Unlike the time of day, this never jumps when the computer's clock is corrected.
  const elapsedMs = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));
  type CompletionWindow = {
    readonly deliveries: Map<RunId, MessageId>;
    readonly startedAt: number;
    dueAt: number;
  };
  const completionWindows = new Map<ThreadId, CompletionWindow>();

  type RetiredWakeSlot = {
    readonly requestedAt: DateTime.Utc;
    readonly ownerMessageId: MessageId;
  };
  /** Preserves a retired cross-run wake's queue slot while its absorbing wake is still live. */
  const retiredWakeSlots = new Map<string, RetiredWakeSlot>();
  const retiredWakeSlotKey = (threadId: ThreadId, parentRunId: RunId) =>
    `${threadId}\0${parentRunId}`;
  const recordRetiredWakeSlot = (threadId: ThreadId, parentRunId: RunId, slot: RetiredWakeSlot) => {
    const key = retiredWakeSlotKey(threadId, parentRunId);
    const existing = retiredWakeSlots.get(key);
    const requestedAt =
      existing !== undefined &&
      DateTime.toEpochMillis(existing.requestedAt) < DateTime.toEpochMillis(slot.requestedAt)
        ? existing.requestedAt
        : slot.requestedAt;
    retiredWakeSlots.set(key, { requestedAt, ownerMessageId: slot.ownerMessageId });
  };
  const clearRetiredWakeSlotsForMessage = (threadId: ThreadId, ownerMessageId: MessageId) => {
    const prefix = `${threadId}\0`;
    for (const [key, slot] of retiredWakeSlots) {
      if (key.startsWith(prefix) && slot.ownerMessageId === ownerMessageId) {
        retiredWakeSlots.delete(key);
      }
    }
  };

  /** True iff every task in a delivery batch can steer into a live turn (`completionWake === "always"`). */
  const isSteerableCompletionBatch = (
    taskIds: ReadonlyArray<OrchestrationV2Subagent["id"]>,
    subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "completionWake">>,
  ): boolean =>
    taskIds.length > 0 &&
    taskIds.every((id) => subagents.find((task) => task.id === id)?.completionWake === "always");

  const offerDelegatedCompletionDelivery = (threadId: ThreadId, parentRunId: RunId) =>
    Effect.gen(function* () {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        delivery.taskIds.length === 0 ||
        completionWindows.get(threadId)?.deliveries.get(parentRunId) === delivery.messageId ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  const mergeOpenDelegatedCompletionDeliveries = Effect.fnUntraced(function* (
    threadId: ThreadId,
    deliveries: ReadonlyMap<RunId, MessageId>,
    options?: { readonly mergeAcrossSteerClasses?: boolean },
  ) {
    const runIds = [...deliveries.keys()];
    if (runIds.length <= 1) return runIds;
    const { runs, messages } = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages"],
      { runIds, messageIds: [...deliveries.values()] },
    );
    const materialized = new Set(messages.map((message) => message.id));
    const reserved = runIds.flatMap((runId) => {
      const run = runs.find((candidate) => candidate.id === runId);
      const cohort = run?.delegatedCompletion;
      const delivery = cohort?.delivery;
      return run !== undefined &&
        cohort?.disposition === "open" &&
        delivery != null &&
        deliveries.get(runId) === delivery.messageId &&
        !materialized.has(delivery.messageId)
        ? [{ run, cohort, delivery }]
        : [];
    });
    if (reserved.length <= 1) return runIds;
    // Merge across provider threads into one owner (as main's window flush does),
    // but keep steerable (`always`) deliveries separate from non-steerable (`settled_only`)
    // ones unless flushing an idle-lead window (where no live turn exists to steer into).
    let groups: Array<typeof reserved>;
    if (options?.mergeAcrossSteerClasses === true) {
      groups = [reserved];
    } else {
      const allTaskIds = Array.from(new Set(reserved.flatMap(({ delivery }) => delivery.taskIds)));
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentIds: allTaskIds,
      });
      const steerableGroup: typeof reserved = [];
      const nonSteerableGroup: typeof reserved = [];
      for (const entry of reserved) {
        if (isSteerableCompletionBatch(entry.delivery.taskIds, subagents)) {
          steerableGroup.push(entry);
        } else {
          nonSteerableGroup.push(entry);
        }
      }
      groups = [steerableGroup, nonSteerableGroup];
    }
    const events: Array<{
      readonly type: "run.updated";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly occurredAt: DateTime.Utc;
      readonly payload: OrchestrationV2Run;
    }> = [];
    const retired = new Map<RunId, MessageId>();
    const now = yield* DateTime.now;
    for (const group of groups) {
      if (group.length <= 1) continue;
      const owner = group.find(({ run }) => run.providerThreadId !== null);
      if (owner === undefined) continue;
      const taskIds = [...new Set(group.flatMap(({ delivery }) => delivery.taskIds))];
      // The reports keep their spawning run. Only the unmaterialized mailbox
      // delivery moves, in the same commit that retires the other reservations.
      for (const { run, cohort } of group) {
        if (run.id !== owner.run.id) {
          retired.set(run.id, owner.delivery.messageId);
        }
        events.push({
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: delegatedCompletionWrite(run, {
            ...cohort,
            delivery: run.id === owner.run.id ? { ...owner.delivery, taskIds } : null,
          }),
        });
      }
    }
    if (events.length > 0) {
      yield* writeSystemEvents(events);
      for (const [runId, ownerMessageId] of retired) {
        recordRetiredWakeSlot(threadId, runId, { requestedAt: now, ownerMessageId });
      }
    }
    return runIds.filter((runId) => !retired.has(runId));
  });

  const offerDelegatedCompletionDeliveries = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        resultDeliveryRunsOnly: true,
      });
      const heldWindow = completionWindows.get(threadId)?.deliveries;
      const eligible = new Map<RunId, MessageId>();
      for (const run of projection.runs) {
        const cohort = run.delegatedCompletion;
        const delivery = cohort?.delivery;
        if (
          cohort?.disposition === "open" &&
          delivery != null &&
          delivery.taskIds.length > 0 &&
          heldWindow?.get(run.id) !== delivery.messageId
        ) {
          eligible.set(run.id, delivery.messageId);
        }
      }
      const runIds = yield* mergeOpenDelegatedCompletionDeliveries(threadId, eligible);
      for (const runId of runIds) {
        yield* offerDelegatedCompletionDelivery(threadId, runId);
      }
    });

  const flushCompletionWindows = Effect.fnUntraced(function* (threadId: ThreadId) {
    const window = completionWindows.get(threadId);
    if (window === undefined) return;
    const runIds = yield* mergeOpenDelegatedCompletionDeliveries(threadId, window.deliveries, {
      mergeAcrossSteerClasses: true,
    });
    // Offers skip held results. On failure leave the timer responsible for the saved deliveries.
    completionWindows.delete(threadId);
    yield* Effect.forEach(runIds, (runId) => offerDelegatedCompletionDelivery(threadId, runId), {
      discard: true,
    }).pipe(Effect.tapError(() => Effect.sync(() => completionWindows.set(threadId, window))));
  });

  // The thread lock serializes new completions, urgent input and the timer. The
  // timer only delays the offer: the cohorts and their reports are already durable.
  const offerAfterSubagentCompletion = Effect.fnUntraced(function* (
    threadId: ThreadId,
    status: OrchestrationV2Subagent["status"],
    parentRun?: OrchestrationV2Run,
  ) {
    const delivery = parentRun?.delegatedCompletion?.delivery;
    const current = completionWindows.get(threadId);
    if (delivery == null) yield* joinWakeTurn(threadId);
    if (delivery == null && current === undefined) return;
    const activity =
      status === "failed" || status === "interrupted"
        ? undefined
        : yield* projectionStore.getDelegatedCompletionActivity(threadId);
    if (activity === undefined || !activity.hasWorkingSubagents || activity.leadIsLive) {
      if (current !== undefined) {
        if (parentRun !== undefined && delivery != null)
          current.deliveries.set(parentRun.id, delivery.messageId);
        yield* flushCompletionWindows(threadId);
      } else if (parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
      }
      return;
    }
    if (parentRun === undefined || delivery == null) return;

    const now = yield* elapsedMs;
    if (current !== undefined) {
      current.deliveries.set(parentRun.id, delivery.messageId);
      current.dueAt = Math.min(now + completionQuietMs, current.startedAt + completionMaxWaitMs);
      return;
    }
    const window: CompletionWindow = {
      deliveries: new Map([[parentRun.id, delivery.messageId]]),
      startedAt: now,
      dueAt: now + completionQuietMs,
    };
    completionWindows.set(threadId, window);
    yield* Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Math.max(0, window.dueAt - (yield* elapsedMs)));
        const done = yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            if (completionWindows.get(threadId) !== window) return true;
            if ((yield* elapsedMs) < window.dueAt) return false;
            yield* flushCompletionWindows(threadId).pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.sync(() => completionWindows.delete(threadId)),
              }),
            );
            return true;
          }),
        );
        if (done) return;
      }
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Retrying batched subagent completions", { threadId, cause }),
      ),
      // Back off outside the lock. A message or another result can flush this window meanwhile.
      Effect.retry(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")])),
      Effect.forkIn(delegatedCompletionScope, { startImmediately: true }),
    );
  });

  /** For a notice that will not be told: a turn that ended without reading it left its row open. */
  const closeUnreadNotice = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    { threadId, messageId }: { readonly threadId: ThreadId; readonly messageId: MessageId },
  ) {
    const row = yield* projectionStore
      .getTurnItem({ threadId, itemId: idAllocator.derive.userTurnItem({ messageId }) })
      .pipe(mapDispatchError(command));
    if (row?.type !== "notification" || row.status !== "pending") return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId,
      ...(row.runId === null ? {} : { runId: row.runId }),
      ...(row.nodeId === null ? {} : { nodeId: row.nodeId }),
      occurredAt: now,
      payload: { ...row, status: "cancelled", completedAt: now, updatedAt: now },
    });
  });

  const emitQueuedRunCancellation = (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
    readonly run: OrchestrationV2Run;
    readonly now: DateTime.Utc;
  }) =>
    Effect.gen(function* () {
      const rootNode =
        input.run.rootNodeId === null
          ? undefined
          : input.projection.nodes.find((candidate) => candidate.id === input.run.rootNodeId);
      const attempt =
        input.run.activeAttemptId === null
          ? undefined
          : input.projection.attempts.find(
              (candidate) => candidate.id === input.run.activeAttemptId,
            );
      const emitEvent = emit(input.events, input.command);
      yield* emitEvent({
        type: "run.updated",
        threadId: input.run.threadId,
        runId: input.run.id,
        ...(input.run.rootNodeId === null ? {} : { nodeId: input.run.rootNodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...input.run,
          status: "cancelled",
          queuePosition: null,
          completedAt: input.now,
        },
      });
      if (attempt !== undefined && rootNode !== undefined) {
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: input.run.threadId,
          runId: input.run.id,
          nodeId: rootNode.id,
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...attempt,
            status: "cancelled",
            completedAt: input.now,
          },
        });
      }
      if (rootNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: input.run.threadId,
          runId: input.run.id,
          nodeId: rootNode.id,
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...rootNode,
            status: "cancelled",
            completedAt: input.now,
          },
        });
      }
      yield* closeUnreadNotice(input.command, input.events, {
        threadId: input.run.threadId,
        messageId: input.run.userMessageId,
      });
    });

  /**
   * `queueUsageLimit` with the records it needs once an agent's pick splits the queue across
   * accounts: every run, and the failures of each account's latest run. Dispatch projections
   * carry only the latest run's, which is enough for every other chat, so those read nothing more.
   */
  const queuedWorkUsageLimit = Effect.fnUntraced(function* (
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "turnItems" | "providerSessions"
    >,
    next: OrchestrationV2Run | undefined,
  ) {
    const { thread } = projection;
    const elsewhere = (run: OrchestrationV2Run | null | undefined) =>
      run != null && run.providerInstanceId !== thread.providerInstanceId;
    if (
      thread.agentSelectionAt === undefined ||
      (!elsewhere(next) && !elsewhere(latestExecutedRun(projection.runs)))
    )
      return queueUsageLimit(projection, next);
    const { runs } = yield* projectionStore.getThreadRecords(thread.id, ["runs"]);
    const accounts = new Set([
      thread.providerInstanceId,
      next?.providerInstanceId ?? thread.providerInstanceId,
    ]);
    const failed = [...accounts].flatMap((account) => {
      const run = latestExecutedRun(runs.filter((row) => row.providerInstanceId === account));
      return run?.status === "failed" ? [run.id] : [];
    });
    const { turnItems } =
      failed.length === 0
        ? { turnItems: [] }
        : yield* projectionStore.getThreadRecords(thread.id, ["turnItems"], {
            turnItemRunIds: failed,
            turnItemTypes: ["error"],
            turnItemStatuses: ["failed"],
          });
    return queueUsageLimit(
      { ...projection, runs, turnItems: [...projection.turnItems, ...turnItems] },
      next,
    );
  });

  const isCardAnswer = (
    message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource" | "id">,
  ) =>
    message.createdBy === "user" &&
    message.creationSource === "server" &&
    message.id.startsWith("async-answer:");

  const delegatedPause = (thread: OrchestrationV2AppThread, run: OrchestrationV2Run | null) => {
    const pause = thread.limitRecovery;
    return pause?.autoResume && pause.runId === run?.id && pause.delegated !== undefined
      ? pause
      : undefined;
  };

  /** Whether the chat's latest turn ended at a usage limit and is going to be resumed. */
  const awaitsLimitResume = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
  ) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.settledOverride === "settled"
    )
      return false;
    const pause = thread.limitRecovery;
    const armed = pause?.runId === run.id;
    if (armed && !pause.autoResume) return false;
    // Seconds after the failure, before the wait is armed, only the error itself has the reset.
    const { runtimeRequests, turnItems } = armed
      ? {
          ...(yield* projectionStore.getThreadRecords(thread.id, ["runtimeRequests"], {
            pendingRuntimeRequestsOnly: true,
          })),
          turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem>,
        }
      : yield* projectionStore.getThreadRecords(thread.id, ["turnItems", "runtimeRequests"], {
          turnItemRunIds: [run.id],
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
          pendingRuntimeRequestsOnly: true,
        });
    if (runtimeRequests.length > 0) return false;
    const failure = latestRootProviderFailure(run, turnItems);
    if (!armed && failure?.class !== "usage_limit") return false;
    return limitResumeComing({
      limited: run,
      pause,
      failureResetAt: failure?.resetAt,
      autoResume: yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.autoResumeLimitedThreads),
        Effect.orElseSucceed(() => false),
      ),
      leadManaged: isLeadManagedTask(thread),
      now: yield* DateTime.now,
    });
  });

  const nextDeliverableQueuedRun = Effect.fnUntraced(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  ) {
    const { thread, messages } = projection;
    const queued = queuedRunsInDeliveryOrder(projection);
    const now = linksOf(thread).length === 0 ? undefined : yield* DateTime.now;
    for (const candidate of queued) {
      const message = messages.find(({ id }) => id === candidate.userMessageId);
      if (message?.linkedPeer === undefined) return candidate;
      const { linkedPeer, senderThreadId } = message;
      const link = linkById(thread, linkedPeer.linkId);
      if (
        linkedPeer.quiet === true ||
        link === undefined ||
        now === undefined ||
        quietLinkTarget(thread, link.id)
      )
        continue;
      if (linkedPeer.remote === true && senderThreadId === undefined) {
        // A chat on another computer: its active link record stands in for the sender.
        if (!isRemoteLink(link) || link.remote.state !== "active") continue;
      } else {
        if (
          isRemoteLink(link) ||
          senderThreadId === undefined ||
          !link.memberIds.includes(senderThreadId)
        )
          continue;
        const sender = yield* projectionStore.getThreadShell(senderThreadId);
        if (
          sender === null ||
          linkById(sender, linkedPeer.linkId) === undefined ||
          sender.archivedAt !== null ||
          sender.deletedAt !== null ||
          exceededDispatchModeLimit(sender, thread) !== undefined
        )
          continue;
      }
      const { runtimeRequests } = yield* projectionStore.getThreadRecords(
        thread.id,
        ["runtimeRequests"],
        { pendingRuntimeRequestsOnly: true },
      );
      if (runtimeRequests.length === 0) return candidate;
    }
    return undefined;
  });

  /** Whether the person ended this turn by restarting its agent or tightening its permissions. */
  const endedWithItsAgent = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    if (run.status !== "interrupted") return false;
    const { turnItems } = yield* projectionStore.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
      turnItemTypes: ["error"],
    });
    return turnItems.some(
      (item) =>
        item.type === "error" &&
        item.nodeId === run.rootNodeId &&
        (item.status === "failed" || item.status === "interrupted") &&
        item.failure.code === TURN_STOPPED_CODE,
    );
  });

  // Work that would start on its own if the chat were idle still can when it
  // has to wait for a running turn. A hold on the work itself always wins.
  const passesPausedQueue = (
    message: Parameters<typeof isAutomaticWakeMessage>[0] &
      Pick<OrchestrationV2ConversationMessage, "scheduledTaskId">,
  ) => message.scheduledTaskId !== undefined || isAutomaticWakeMessage(message);

  const waitsForPerson = (run: OrchestrationV2Run) =>
    run.status === "queued" && run.queueHeld === true && run.queueHoldReason?.kind === "manual";

  const readyWhilePaused = (
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
    /** Held runs that nothing but the pause keeps waiting any more. */
    released: ReadonlyArray<OrchestrationV2Run> = [],
  ) => {
    const wakes = new Set(
      projection.messages.filter(passesPausedQueue).map((message) => message.id),
    );
    return projection.runs.filter(
      (run) =>
        run.status === "queued" &&
        (!run.queueHeld || released.includes(run)) &&
        wakes.has(run.userMessageId),
    );
  };

  // An adapter wake must consume its buffered output on the live account.
  // Ordinary messages stay queued until the account move completes.
  const nextQueuedRunToStart = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
    released?: ReadonlyArray<OrchestrationV2Run>,
  ) => {
    if (projection.runs.some(waitsForPerson)) {
      projection = { ...projection, runs: readyWhilePaused(projection, released) };
    }
    return projection.thread.pendingAccountMove === undefined
      ? nextDeliverableQueuedRun(projection)
      : Effect.succeed(
          queuedRunsInDeliveryOrder(projection).find(
            (run) =>
              run.providerInstanceId === projection.thread.providerInstanceId &&
              run.providerThreadId === projection.thread.activeProviderThreadId &&
              projection.messages.some(
                (message) =>
                  message.id === run.userMessageId && isBufferedProviderNotification(message),
              ),
          ),
        );
  };

  const failQueuedRunStart = (threadId: ThreadId, cause: unknown) =>
    Effect.gen(function* () {
      const projection = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
        { turnItemTypes: [], messageRoles: ["user"], queuedControls: true },
      );
      const queuedRun = yield* nextQueuedRunToStart(projection);
      if (queuedRun === undefined) return;
      const now = yield* DateTime.now;
      const rootNode = projection.nodes.find((node) => node.id === queuedRun.rootNodeId);
      const attempt = projection.attempts.find((entry) => entry.id === queuedRun.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (entry) => entry.id === queuedRun.providerThreadId,
      );
      const handoffUnsupported =
        typeof cause === "object" &&
        cause !== null &&
        "_tag" in cause &&
        cause._tag === "CommandPolicyCapabilityUnsupportedError";
      const failureCause =
        typeof cause === "object" &&
        cause !== null &&
        "_tag" in cause &&
        cause._tag === "OrchestratorDispatchError" &&
        "cause" in cause
          ? cause.cause
          : cause;
      const failure = makeProviderFailure({
        cause: failureCause,
        code: handoffUnsupported ? "context_handoff_unsupported" : "queued_start_failed",
        class: handoffUnsupported ? "validation_error" : "unknown",
      });
      yield* writeSystemEvents([
        ...(attempt !== undefined && rootNode !== undefined
          ? [
              {
                type: "run-attempt.updated" as const,
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: { ...attempt, status: "failed" as const, completedAt: now },
              },
            ]
          : []),
        ...(rootNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: { ...rootNode, status: "failed" as const, completedAt: now },
              },
            ]),
        ...(rootNode === undefined || providerThread === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: providerThread.driver,
                    nativeItemId: `queued-start-failure:${queuedRun.id}`,
                  }),
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNode.id,
                  providerThreadId: providerThread.id,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: yield* nextTurnItemOrdinal(projection),
                  status: "failed" as const,
                  title: "The queued message could not start",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "error" as const,
                  failure,
                },
              },
            ]),
        {
          type: "run.updated",
          threadId,
          runId: queuedRun.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload: { ...queuedRun, status: "failed", queuePosition: null, completedAt: now },
        },
      ]);
    });

  const isOverviewContinuationMessage = (
    message: Pick<
      OrchestrationV2ConversationMessage,
      "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
    >,
  ) => isBufferedProviderNotification(message) || isAutomaticWakeMessage(message);

  const isOverviewContinuationDispatch = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
  ) =>
    isOverviewThreadId(command.threadId) &&
    (isOverviewContinuationMessage(command) ||
      command.restartContinuationOfRunId !== undefined ||
      command.providerRetryContinuationOfRunId !== undefined);

  // An event filter only. The persisted session on the held runs owns release.
  const queuesAwaitingWork = new Set<ThreadId>();
  /** Per chat, the cut turn that was left as it is while its continuation effect still ends. */
  const declinedContinuations = new Map<ThreadId, RunId>();
  const manualHold = { kind: "manual" } as const;
  const setQueueHold = (
    runs: readonly OrchestrationV2Run[],
    reason: OrchestrationV2Run["queueHoldReason"],
  ) =>
    Effect.gen(function* () {
      if (!runs.length) return;
      const now = yield* DateTime.now;
      yield* writeSystemEvents(
        runs.map((run) => ({
          type: "run.updated" as const,
          threadId: run.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queueHeld: reason !== undefined, queueHoldReason: reason },
        })),
      );
    });

  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(
    function* (
      detaching: Pick<
        OrchestrationV2ThreadProjection["providerSessions"][number],
        "id" | "capabilities"
      >,
      providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
    ) {
      const session = yield* providerSessions.get(detaching.id);
      if (Option.isNone(session)) return false;
      const runtime = session.value;
      const probes =
        !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
        runtime.hasPendingBackgroundWork !== undefined
          ? [runtime.hasPendingBackgroundWork]
          : providerThreads.flatMap((providerThread) =>
              providerThread.providerSessionId === detaching.id &&
              runtime.hasPendingBackgroundWorkForThread !== undefined
                ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
                : [],
            );
      for (const probe of probes) {
        if (yield* probe) return true;
      }
      return false;
    },
    (effect) =>
      effect.pipe(
        // A failed probe cannot confirm that a process is safe to release.
        Effect.catchCause(() => Effect.succeed(true)),
      ),
  );

  /**
   * The turn that a restart cut and that has yet to go on. It goes first: a turn that started
   * ahead of it would be the newer one, and the continuation would leave the cut one unfinished.
   */
  const cutRunToContinue = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const runId = yield* effectOutbox.pendingRestartContinuation(threadId);
      if (runId === undefined) declinedContinuations.delete(threadId);
      // What waited for it now would never be started.
      if (runId === undefined || declinedContinuations.get(threadId) === runId) return undefined;
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [restartContinuationMessageId(runId)],
      });
      return messages.length === 0 ? runId : undefined;
    });

  /** A run about to start, as `takeFork` and `takeMergeBacks` need it. */
  type StartingRun = {
    readonly command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers">;
    readonly runId: RunId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">;
    readonly capabilities: OrchestrationV2ProviderCapabilities;
    readonly now: DateTime.Utc;
  };

  /** The chat a transfer copies from, up to the run it names. */
  const readTransferSource = Effect.fnUntraced(function* (
    start: StartingRun,
    transfer: OrchestrationV2ContextTransfer,
  ) {
    const threadId = transfer.sourceThreadId;
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts", "providerThreads", "providerTurns"])
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const run = source.runs.find((candidate) => candidate.id === transfer.sourcePoint.runId);
    if (run === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: start.command.commandId,
        commandType: start.command.type,
        cause: `Pending ${transfer.type} transfer ${transfer.id} has no resolvable source run.`,
      });
    }
    const providerThread = providerThreadForRun(source, run);
    const covered = conversationRuns(source.runs, run);
    return {
      ...source,
      run,
      providerThread,
      coveredRunIds: covered.map((candidate) => candidate.id),
      coveredRunOrdinals: { from: covered[0]!.ordinal, to: run.ordinal },
    };
  });

  /**
   * How the first run of a forked chat gets the conversation the chat came from: as a native
   * copy the turn start makes, or as messages. A native copy stays pending until a turn has it,
   * so when that run never reached its agent the next one takes it.
   */
  const takeFork = Effect.fnUntraced(function* (start: StartingRun) {
    const transfer = pendingForkTransferForThread(start.projection);
    if (transfer === undefined) return undefined;
    const { projection, runId, providerInstanceId, now } = start;
    const threadId = projection.thread.id;
    const source = yield* readTransferSource(start, transfer);
    const execution = yield* commandPolicy.decideForkExecution({
      commandId: start.command.commandId,
      threadId,
      providerInstanceId,
      capabilities: start.capabilities,
      sameProvider: transfer.sourceProviderInstanceId === providerInstanceId,
      // A copy would replace a conversation the chat already has.
      hasStrongNativeSource:
        source.providerThread?.nativeThreadRef?.strength === "strong" &&
        start.providerThread.nativeThreadRef === null,
      sourceRunStatus: source.run.status,
      fromSpecificTurn: true,
    });
    const event = { threadId, runId, providerInstanceId, occurredAt: now };
    const taken = {
      ...transfer,
      targetProviderInstanceId: providerInstanceId,
      targetRunId: runId,
      error: null,
      updatedAt: now,
    };
    if (execution === "native_fork" && source.providerThread !== undefined) {
      const providerTurnId = providerTurnForRun(source, source.run)?.id;
      const events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
        {
          ...event,
          type: "context-transfer.updated",
          payload: { ...taken, status: "pending", resolution: null },
        },
      ];
      return {
        sourceRun: source.run,
        handoff: null,
        forkedFrom: {
          providerThreadId: source.providerThread.id,
          ...(providerTurnId === undefined ? {} : { providerTurnId }),
        },
        events,
      };
    }
    const handoff = yield* contextHandoffService
      .prepareProviderHandoff({
        threadId,
        targetRunId: runId,
        transferId: transfer.id,
        fromProviderThreadIds:
          source.providerThread === undefined ? [] : [source.providerThread.id],
        toProviderThreadId: start.providerThread.id,
        fromProviderInstanceId: source.run.providerInstanceId,
        toProviderInstanceId: providerInstanceId,
        coveredRunOrdinals: source.coveredRunOrdinals,
        strategy: "full_thread_summary",
        items: yield* readHandoffItems(
          source.thread.id,
          [...source.coveredRunIds, ...(source.thread.historyOrigin === "v1_import" ? [null] : [])],
          true,
        ),
        runs: source.runs,
        createdAt: now,
      })
      .pipe(mapDispatchError(start.command));
    const events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
      { ...event, type: "context-handoff.updated", payload: handoff },
      {
        ...event,
        type: "context-transfer.updated",
        payload: {
          ...taken,
          status: "consumed",
          resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
          consumedAt: now,
        },
      },
    ];
    return { sourceRun: source.run, handoff, forkedFrom: null, events };
  });

  /**
   * Hands a starting run what forks of its chat merged back since its last turn: the newest
   * merge of each fork, which replaces that fork's older ones.
   */
  const takeMergeBacks = Effect.fnUntraced(function* (start: StartingRun) {
    const { projection, runId, providerInstanceId, now } = start;
    const threadId = projection.thread.id;
    const event = { threadId, runId, providerInstanceId, occurredAt: now };
    const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
    const handoffs: Array<OrchestrationV2ContextHandoff> = [];
    const sourceRuns: Array<OrchestrationV2Run> = [];
    const bySource = Map.groupBy(
      pendingMergeBackTransfersForThread(projection),
      (transfer) => transfer.sourceThreadId,
    );
    for (const [sourceThreadId, transfers] of bySource) {
      const transfer = latestContextTransfer(transfers)!;
      const source = yield* readTransferSource(start, transfer);
      yield* commandPolicy.ensureContextHandoff({
        commandId: start.command.commandId,
        threadId,
        providerInstanceId,
        capabilities: start.capabilities,
        strategy: "fork_delta_context",
      });
      const handoff = yield* contextHandoffService
        .prepareForkDelta({
          sourceThreadId,
          targetThreadId: threadId,
          targetRunId: runId,
          transferId: transfer.id,
          fromProviderThreadIds:
            source.providerThread === undefined ? [] : [source.providerThread.id],
          toProviderThreadId: start.providerThread.id,
          fromProviderInstanceId: source.run.providerInstanceId,
          toProviderInstanceId: providerInstanceId,
          coveredRunOrdinals: source.coveredRunOrdinals,
          deltaItems: yield* readHandoffItems(sourceThreadId, source.coveredRunIds),
          createdAt: now,
        })
        .pipe(mapDispatchError(start.command));
      handoffs.push(handoff);
      sourceRuns.push(source.run);
      events.push({ ...event, type: "context-handoff.updated", payload: handoff });
      for (const older of transfers) {
        if (older.id === transfer.id) continue;
        events.push({
          ...event,
          type: "context-transfer.updated",
          payload: {
            ...older,
            status: "superseded",
            error: `Superseded by merge-back transfer ${transfer.id}.`,
            updatedAt: now,
          },
        });
      }
      events.push({
        ...event,
        type: "context-transfer.updated",
        payload: {
          ...transfer,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: { strategy: "fork_delta_context", contextHandoffId: handoff.id },
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }
    return { handoffs, sourceRuns, events };
  });

  const startNextQueuedRun = (
    threadId: ThreadId,
    options?: {
      readonly failedRunId?: RunId;
      readonly endedRunId?: RunId;
      /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
      readonly latestRunEnded?: boolean;
      readonly startup?: boolean;
      readonly restartSource?: RunId;
      /** The cut run whose continuation was just declined, so nothing waits for it. */
      readonly settledContinuationOf?: RunId;
      /** A cut run that is not done over, as a compaction. The queue goes on without it. */
      readonly droppedRun?: RunId;
      /** A person asked for it, who need not wait for a retry. */
      readonly resumed?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      if (isOverviewThreadId(threadId)) {
        // Older servers could queue a synthetic wake in Overview. Remove it
        // even if held, because there is no wake to deliver or queue UI to resume it.
        const overview = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "messages", "nodes", "attempts"],
          { queuedControls: true, messageRoles: ["user"] },
        );
        const obsolete = overview.runs.filter(
          (run) =>
            run.status === "queued" &&
            overview.messages.some(
              (message) =>
                message.id === run.userMessageId && isOverviewContinuationMessage(message),
            ),
        );
        if (obsolete.length > 0) {
          const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
          const now = yield* DateTime.now;
          for (const run of obsolete) {
            yield* emitQueuedRunCancellation({
              command: {
                type: "queued-run.cancel",
                commandId: CommandId.make(`command:discard-overview-continuation:${run.id}`),
                threadId,
                runId: run.id,
              },
              events,
              projection: overview,
              run,
              now,
            });
          }
          yield* eventSink.write({ events: yield* Ref.get(events) });
        }
      }
      // Every terminal run checks the queue. Only a deliverable queued run
      // needs the transcript for provider handoff and legacy import context.
      const checkRestart = options?.startup || options?.restartSource !== undefined;
      if (
        !checkRestart &&
        !queuesAwaitingWork.has(threadId) &&
        !(yield* projectionStore.canStartQueuedRun(threadId))
      )
        return;
      const cutRunId = yield* cutRunToContinue(threadId);
      if (cutRunId !== undefined && cutRunId !== options?.settledContinuationOf) return;
      const projection = yield* projectionStore.getMessageDispatchProjection(threadId, {
        needsRunHistory: false,
        queuedStart: true,
      });
      if (
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runs.some(isBlockingRun)
      )
        return;
      queuesAwaitingWork.delete(threadId);
      const queued = projection.runs.filter((run) => run.status === "queued");
      if (!queued.length) return;
      const held = queued.filter((run) => run.queueHeld === true);
      const waiting = held.find(
        (run) => run.queueHoldReason?.kind === "background_work",
      )?.queueHoldReason;
      const backgroundSessionId =
        waiting?.kind === "background_work" ? waiting.providerSessionId : undefined;
      const previous = latestExecutedRun(projection.runs);
      const source = options?.restartSource ?? previous?.restartContinuationOfRunId;
      const cohort = held.filter(({ queueHoldReason: reason }) =>
        backgroundSessionId !== undefined
          ? reason?.kind === "background_work" && reason.providerSessionId === backgroundSessionId
          : reason?.kind === "restart" && reason.sourceRunId === source,
      );
      if (backgroundSessionId !== undefined) {
        const owner = projection.providerSessions.find(
          (session) => session.id === backgroundSessionId,
        );
        if (owner && owner.status !== "stopped" && owner.status !== "error") {
          queuesAwaitingWork.add(threadId);
          if (yield* sessionHasBackgroundWork(owner, projection.providerThreads)) return;
          queuesAwaitingWork.delete(threadId);
        }
      } else if (held.some((run) => run.queueHoldReason?.kind !== "manual")) {
        if (!checkRestart) return;
        if (!cohort.length) {
          // A crash may leave a prepared effect with no continuation run yet.
          if (options?.startup) {
            for (const run of held) {
              const reason = run.queueHoldReason;
              if (reason?.kind !== "restart") continue;
              const pending = yield* effectOutbox.get(
                `effect:restart-continuation:${reason.sourceRunId}`,
              );
              if (
                !Option.exists(
                  pending,
                  (row) => row.status === "pending" || row.status === "running",
                )
              )
                yield* setQueueHold([run], manualHold);
            }
          }
          return;
        }
        // Cut before it began, the dropped run is not `previous`, which then ended before it.
        const dropped = projection.runs.find((run) => run.id === options?.droppedRun);
        // A stale terminal event cannot release a newer queue. Rebinding to a
        // second interrupted run happens in the recovery transaction.
        if (
          !previous ||
          ((dropped === undefined || runRanAfter(previous, dropped)) &&
            (previous.restartContinuationOfRunId !== source ||
              (options?.endedRunId !== undefined && previous.id !== options.endedRunId) ||
              (previous.status !== "completed" && previous.status !== "failed"))) ||
          cohort.some(
            ({ queueHoldReason: reason }) =>
              reason?.kind === "restart" &&
              (reason.worktreePath !== null
                ? reason.worktreePath !== projection.thread.worktreePath
                : reason.requiresWorktree !== (projection.thread.worktreePath !== null)),
          )
        ) {
          yield* setQueueHold(cohort, manualHold);
          return;
        }
      }
      if (previous !== null && (yield* EffectOutbox.accountMoveHoldsQueue(effectOutbox, previous)))
        return;
      const endedRunId = options?.latestRunEnded === true ? previous?.id : options?.endedRunId;
      let ready = projection;
      // What this check may start or hold for another reason. Only the person ends their own pause.
      let startable = queued.filter((run) => !waitsForPerson(run));
      // Restarting the agent closes its stream without a Stop command to hold the queue.
      // Read the committed reason here so recovery makes the same decision after a crash.
      if (
        previous !== null &&
        previous.id === endedRunId &&
        !options?.resumed &&
        (yield* endedWithItsAgent(previous))
      ) {
        // A refused update can already be queued by the time its host
        // ends. Hold the person's input, just as for an update arriving later.
        const wakes = readyWhilePaused(projection);
        yield* setQueueHold(
          queued.filter((run) => !run.queueHeld && !wakes.includes(run)),
          manualHold,
        );
        if (!wakes.length) return;
        ready = { ...projection, runs: wakes };
        startable = wakes;
      }
      let queuedRun = yield* nextQueuedRunToStart(ready, cohort);
      // The limit already stopped this thread. Starting the queue would send
      // every waiting message and drop it from the queue as each one fails.
      const limited = yield* queuedWorkUsageLimit(projection, queuedRun);
      if (limited !== null) {
        // A delivery may already be queued when the lead hits its limit. Its
        // notification gets the same ID when the normal queue eventually runs.
        const waiting = projection.messages.find(
          (message) =>
            message.delegatedCompletion && queued.some((run) => run.userMessageId === message.id),
        );
        if (waiting?.delegatedCompletion) {
          const now = yield* DateTime.now;
          const recovery = yield* delegatedResultRecovery(
            projection.thread,
            limited,
            projection.turnItems,
            now,
          );
          const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
            turnItemIds: [idAllocator.derive.userTurnItem({ messageId: waiting.id })],
          });
          if (!turnItems.length || recovery)
            yield* writeSystemEvents([
              ...(recovery ? [recovery] : []),
              ...(!turnItems.length
                ? [
                    delegatedResultNotice(
                      limited,
                      { messageId: waiting.id, taskIds: waiting.delegatedCompletion.taskIds },
                      now,
                      yield* nextTurnItemOrdinal(projection),
                    ),
                  ]
                : []),
            ]);
        }
        // Limit reset sends a server continuation, which cannot release manual
        // holds. Keep ordinary automatic deliveries eligible after that turn.
        if (cohort.length) yield* setQueueHold(cohort, manualHold);
        else if (options?.startup && projection.thread.pendingAccountMove === undefined) {
          // The answer to a paused task's card is its input at the reset, even across a crash.
          const paused = delegatedPause(projection.thread, limited);
          const userInputs = new Set(
            projection.messages
              .filter(
                (message) =>
                  message.createdBy === "user" &&
                  message.scheduledTaskId === undefined &&
                  !(paused && isCardAnswer(message)),
              )
              .map((message) => message.id),
          );
          yield* setQueueHold(
            queued.filter((run) => userInputs.has(run.userMessageId)),
            manualHold,
          );
        }
        return;
      }
      if (queuedRun === undefined) {
        // What these waited for is over, and only the person's pause is left.
        if (cohort.length && held.some(waitsForPerson)) yield* setQueueHold(cohort, undefined);
        return;
      }
      // A provider that just failed will likely fail the next message too.
      // Hold the queue so the user decides when to resume it. Validation
      // failures (setup, unsupported handoff) belong to that message alone,
      // and a message queued for another provider is how users recover.
      // A message queued behind a worktree that was cancelled or never created
      // would run in the project checkout instead, so it waits for the user.
      const failedRun = previous;
      const failedRunId =
        options?.latestRunEnded === true && failedRun?.status === "failed"
          ? failedRun.id
          : options?.failedRunId;
      const failureClass =
        failedRun != null && failedRunId !== undefined && failedRun.id === failedRunId
          ? latestRootProviderFailure(failedRun, projection.turnItems)?.class
          : undefined;
      const worktreeMissing =
        needsWorktree(projection.thread) ||
        (endedRunId !== undefined &&
          failedRun?.id === endedRunId &&
          failedRun?.workspacePreparation?.type === "worktree" &&
          projection.thread.worktreePath === null);
      // A project can turn a provider off while a message waits in the queue,
      // including between a run ending and this check, or while the queue is
      // held and someone clicks resume. Neither path may start that run. Only
      // an explicit turn-off holds the queue: an instance with no settings
      // entry was already admitted when the message was queued.
      const settings = yield* serverSettings.getProviderPolicy.pipe(Effect.orDie);
      const projectOverride =
        settings.projectSettingsOverrides[projection.thread.projectId]?.providerInstances?.[
          queuedRun.providerInstanceId
        ]?.enabled;
      const machineInstance = Object.hasOwn(
        settings.providerInstances,
        queuedRun.providerInstanceId,
      )
        ? settings.providerInstances[queuedRun.providerInstanceId]
        : undefined;
      const instanceDisabledForProject =
        projectOverride !== undefined
          ? !projectOverride
          : machineInstance !== undefined && !resolveProviderInstanceEnabled(machineInstance);
      const scheduledProviderRetry =
        options?.resumed !== true &&
        failedRun?.status === "failed" &&
        failedRun.automaticProviderRetry?.status === "scheduled";
      const providerFailure =
        ((failureClass !== undefined && failureClass !== "validation_error") ||
          scheduledProviderRetry) &&
        failedRun?.providerInstanceId === queuedRun.providerInstanceId;
      if (
        worktreeMissing ||
        instanceDisabledForProject ||
        providerFailure ||
        (backgroundSessionId === undefined && cohort.length && previous?.status === "failed")
      ) {
        yield* setQueueHold(
          cohort.length ? cohort : startable,
          !worktreeMissing && !instanceDisabledForProject && providerFailure && failedRun
            ? { kind: "failure", sourceRunId: failedRun.id }
            : manualHold,
        );
        return;
      }
      if (cohort.length) {
        yield* setQueueHold(cohort, undefined);
        if (held.some((run) => !cohort.includes(run) && !waitsForPerson(run))) return;
        if (queuedRun.queueHeld)
          queuedRun = { ...queuedRun, queueHeld: false, queueHoldReason: undefined };
      }
      // Run ordinals order the transcript, checkpoints, and the latest run. A
      // run that started while this one waited (a resume of a held queue, a
      // reorder, a delivery that jumps the queue) has a newer ordinal, so this
      // run moves after it. A started run has its prompt in the transcript (a
      // wake's prompt is a notification); a message cancelled from the queue has none.
      const startedAhead =
        projection.runs.some((run) => run.ordinal > queuedRun.ordinal) &&
        (yield* projectionStore.hasStartedRunAfter(threadId, queuedRun.ordinal));
      const ordinal = startedAhead ? nextRunOrdinal(projection) : queuedRun.ordinal;
      const rootNodeId = queuedRun.rootNodeId;
      const attemptId = queuedRun.activeAttemptId;
      const providerThreadId = queuedRun.providerThreadId;
      if (rootNodeId === null || attemptId === null || providerThreadId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: CommandId.make(`command:system:start-queued:${queuedRun.id}`),
          commandType: "message.dispatch",
          cause: `Queued run ${queuedRun.id} is missing execution identity.`,
        });
      }

      const rootNode = projection.nodes.find((candidate) => candidate.id === rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === attemptId);
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === queuedRun.userMessageId,
      );
      const legacyQueuedTurnItem = projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          candidate.type === "user_message" &&
          candidate.runId === queuedRun.id &&
          candidate.messageId === queuedRun.userMessageId,
      );
      const queuedProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      const storedCheckpointScope = projection.checkpointScopes.find(
        (scope) => scope.id === rootNode?.checkpointScopeId,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        queuedMessage === undefined ||
        queuedProviderThread === undefined ||
        (rootNode.checkpointScopeId !== null && storedCheckpointScope === undefined)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: CommandId.make(`command:system:start-queued:${queuedRun.id}`),
          commandType: "message.dispatch",
          cause: `Queued run ${queuedRun.id} is missing projection state.`,
        });
      }

      const commandId = CommandId.make(`command:system:start-queued:${queuedRun.id}`);
      const now = yield* DateTime.now;
      const selectionChanged = !modelSelectionsEqual(
        projection.thread.modelSelection,
        queuedRun.modelSelection,
      );
      // A message queued before an agent's next-turn pick runs on its own selection. The pick
      // stays the chat's choice for the turns after it.
      const { agentSelectionAt } = projection.thread;
      const keepsAgentPick =
        agentSelectionAt !== undefined &&
        DateTime.toEpochMillis(queuedRun.requestedAt) <= DateTime.toEpochMillis(agentSelectionAt);
      const activeProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      const owner = activeProviderThread?.providerInstanceId;
      const switchPlan =
        selectionChanged || (owner !== undefined && owner !== queuedRun.providerInstanceId)
          ? yield* providerSwitchService
              .plan({
                projection,
                currentInstanceId: owner,
                targetModelSelection: queuedRun.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              )
          : null;
      const releasable = projection.providerSessions.filter(
        (session) =>
          switchPlan?.releaseProviderSessionIds.includes(session.id) &&
          session.status !== "stopped" &&
          session.status !== "error",
      );
      const sessionsToDetach = [];
      for (const session of releasable) {
        // Arm before probing so an exit during the hold write still prompts a
        // locked recheck. Independent handoffs can leave the busy session up.
        const needsRelease = switchPlan?.transition.type === "restart_and_resume";
        if (needsRelease) queuesAwaitingWork.add(threadId);
        if (!(yield* sessionHasBackgroundWork(session, projection.providerThreads))) {
          if (needsRelease) queuesAwaitingWork.delete(threadId);
          sessionsToDetach.push(session);
        } else if (needsRelease) {
          yield* setQueueHold(startable, {
            kind: "background_work",
            providerSessionId: session.id,
          });
          return;
        }
      }
      const canResumeAcrossInstances =
        switchPlan?.instanceChanged === true &&
        switchPlan.transition.type === "restart_and_resume" &&
        activeProviderThread !== undefined &&
        activeProviderThread.nativeThreadRef?.nativeId != null;
      const deliveryProviderThread =
        canResumeAcrossInstances && activeProviderThread !== undefined
          ? {
              ...queuedProviderThread,
              nativeThreadRef: activeProviderThread.nativeThreadRef,
              nativeConversationHeadRef: activeProviderThread.nativeConversationHeadRef,
              nativeMetadata: activeProviderThread.nativeMetadata,
            }
          : queuedProviderThread;
      const targetAdapter = yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      );
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      );
      const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
      const latestHandoffRun = conversationRuns(projection.runs).at(-1);
      const targetLastCompletedRun = lastDeliveredRunForProviderThread(
        projection,
        queuedProviderThread.id,
      );
      const coveredRuns =
        canResumeAcrossInstances ||
        latestHandoffRun === undefined ||
        (latestHandoffRun.providerInstanceId === queuedRun.providerInstanceId &&
          providerThreadForRun(projection, latestHandoffRun) !== undefined)
          ? []
          : conversationRuns(projection.runs).filter(
              (run) =>
                run.ordinal > (targetLastCompletedRun?.ordinal ?? 0) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
      const needsFullContext = deliveryProviderThread.nativeThreadRef === null;
      const legacyImportItems =
        projection.thread.historyOrigin === "v1_import" &&
        needsFullContext &&
        (latestCompletedRun === undefined || coveredRuns.length > 0)
          ? yield* readLegacyImportItems(threadId)
          : [];
      const handoffStrategy = needsFullContext
        ? ("full_thread_summary" as const)
        : ("delta_since_target_last_seen" as const);
      const transferId =
        coveredRuns.length === 0
          ? null
          : yield* idAllocator.allocate
              .contextTransfer({
                sourceThreadId: threadId,
                targetThreadId: threadId,
                type: "provider_handoff",
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
      if (transferId !== null) {
        yield* commandPolicy.ensureContextHandoff({
          commandId,
          threadId,
          providerInstanceId: queuedRun.providerInstanceId,
          capabilities: targetCapabilities,
          strategy: needsFullContext ? "full_thread_summary" : "delta_context",
        });
      }
      const handoff =
        transferId === null || latestHandoffRun === undefined
          ? null
          : yield* contextHandoffService
              .prepareProviderHandoff({
                threadId,
                targetRunId: queuedRun.id,
                transferId,
                fromProviderThreadIds: Array.from(
                  new Set(
                    coveredRuns.flatMap((run) =>
                      run.providerThreadId === null ? [] : [run.providerThreadId],
                    ),
                  ),
                ),
                toProviderThreadId: queuedProviderThread.id,
                fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                toProviderInstanceId: queuedRun.providerInstanceId,
                coveredRunOrdinals: {
                  from: coveredRuns[0]!.ordinal,
                  to: coveredRuns.at(-1)!.ordinal,
                },
                runs: projection.runs,
                strategy: handoffStrategy,
                items: yield* readProviderSwitchHistory(
                  projectionStore,
                  threadId,
                  coveredRuns.map((run) => run.id),
                  needsFullContext,
                  needsFullContext && latestCompletedRun !== undefined ? legacyImportItems : [],
                ).pipe(
                  Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
                ),
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
      const legacyImportRecoveryHandoff =
        latestCompletedRun === undefined && needsFullContext && legacyImportItems.length > 0
          ? yield* contextHandoffService
              .prepareLegacyImport({
                threadId,
                targetRunId: queuedRun.id,
                toProviderThreadId: queuedProviderThread.id,
                toProviderInstanceId: queuedRun.providerInstanceId,
                items: legacyImportItems,
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              )
          : null;
      const starting: StartingRun = {
        command: { commandId, type: "message.dispatch" },
        projection,
        runId: queuedRun.id,
        providerInstanceId: queuedRun.providerInstanceId,
        providerThread: deliveryProviderThread,
        capabilities: targetCapabilities,
        now,
      };
      const fork = yield* takeFork(starting);
      const mergeBacks = yield* takeMergeBacks(starting);
      const activeHandoff =
        fork?.handoff ?? mergeBacks.handoffs[0] ?? handoff ?? legacyImportRecoveryHandoff;
      const checkpointScope = yield* runtimePolicy
        .resolve({ thread: projection.thread, modelSelection: queuedRun.modelSelection })
        .pipe(
          Effect.flatMap(({ cwd }) =>
            storedCheckpointScope !== undefined
              ? // The chat can have moved to another folder while this message waited.
                Effect.succeed(
                  cwd === null || cwd === storedCheckpointScope.cwd
                    ? storedCheckpointScope
                    : { ...storedCheckpointScope, cwd },
                )
              : checkpointService.prepareRootRunScope({
                  threadId,
                  runId: queuedRun.id,
                  rootNodeId: rootNode.id,
                  providerThreadId: queuedProviderThread.id,
                  cwd: cwd ?? projection.thread.worktreePath ?? process.cwd(),
                  createdAt: now,
                }),
          ),
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        );
      const providerSessionId =
        (!canResumeAcrossInstances &&
        queuedProviderThread.providerSessionId !== null &&
        !switchPlan?.releaseProviderSessionIds.includes(queuedProviderThread.providerSessionId)
          ? queuedProviderThread.providerSessionId
          : null) ??
        (yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
          Effect.flatMap((adapter) =>
            providerSessionIdFor({
              adapter,
              providerInstanceId: queuedRun.providerInstanceId,
              threadId,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        ));
      const queuedProviderThreadUpdate: OrchestrationV2ProviderThread = {
        ...deliveryProviderThread,
        providerInstanceId: queuedRun.providerInstanceId,
        providerSessionId,
        status: "not_loaded",
        firstRunOrdinal: queuedProviderThread.firstRunOrdinal ?? ordinal,
        lastRunOrdinal: ordinal,
        handoffIds: [fork?.handoff, handoff, legacyImportRecoveryHandoff].reduce(
          (ids, added) => appendContextHandoffId(ids, added?.id ?? null),
          queuedProviderThread.handoffIds,
        ),
        ...(fork?.forkedFrom ? { forkedFrom: fork.forkedFrom } : {}),
        updatedAt: now,
      };
      // Resuming across instances carries the active thread's native state on purpose.
      const providerThread = canResumeAcrossInstances
        ? queuedProviderThreadUpdate
        : providerThreadStatusWrite(queuedProviderThreadUpdate);
      const { sendNext: _sendNext, ...queuedRunForStart } = queuedRun;
      const startingRun: OrchestrationV2Run = {
        ...queuedRunForStart,
        ordinal,
        status: "starting",
        queuePosition: null,
        startedAt: null,
        contextHandoffId: activeHandoff?.id ?? null,
        ...inheritedWorkStart(now, projection.runs, {
          messageId: queuedMessage.id,
          notification: queuedMessage.notification,
          delegatedCompletion: queuedMessage.delegatedCompletion,
          restartContinuationOfRunId: queuedRun.restartContinuationOfRunId,
          providerRetryContinuationOfRunId: queuedRun.providerRetryContinuationOfRunId,
        }),
      };
      const userTurnItem: OrchestrationV2TurnItem = {
        ...(legacyQueuedTurnItem ?? {
          id: idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
          threadId,
          runId: queuedRun.id,
          nodeId: rootNodeId,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 100,
          status: "completed",
          title: null,
          type: "user_message",
          messageId: queuedMessage.id,
          text: queuedMessage.text,
          attachments: queuedMessage.attachments,
          ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
          createdBy: queuedMessage.createdBy,
          creationSource: queuedMessage.creationSource,
          ...(queuedMessage.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: queuedMessage.scheduledTaskId }),
          ...threadSendFields(queuedMessage),
        }),
        inputIntent: "queued_turn",
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...(activeHandoff === null
          ? yield* modelSwitchFor(
              threadId,
              projection,
              queuedRun.modelSelection,
              fork?.sourceRun.modelSelection,
            )
          : {}),
      };
      const handoffSourceRuns = fork?.handoff
        ? [fork.sourceRun]
        : [...mergeBacks.sourceRuns, ...coveredRuns];
      const handoffTurnItem: OrchestrationV2TurnItem | null =
        activeHandoff === null
          ? null
          : {
              id: idAllocator.derive.runSignalTurnItem({
                runId: queuedRun.id,
                signal: `context-handoff:${activeHandoff.id}`,
              }),
              threadId,
              runId: queuedRun.id,
              nodeId: rootNodeId,
              providerThreadId: queuedProviderThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: ordinal * 100 - 1,
              status: "completed",
              title: fork?.handoff
                ? "Fork context"
                : mergeBacks.handoffs.length > 0
                  ? "Merge-back context"
                  : handoff === null
                    ? "Imported context"
                    : "Provider handoff",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "handoff",
              contextHandoffId: activeHandoff.id,
              fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
              toProviderThreadId: activeHandoff.toProviderThreadId,
              fromProviderInstanceIds: Array.from(
                new Set(handoffSourceRuns.map((run) => run.providerInstanceId)),
              ),
              toProviderInstanceId: queuedRun.providerInstanceId,
              fromModelSelections: Array.from(
                new Map(
                  handoffSourceRuns.map((run) => [
                    `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
                    run.modelSelection,
                  ]),
                ).values(),
              ),
              toModel: queuedRun.modelSelection.model,
              strategy: activeHandoff.strategy,
              summary: activeHandoff.summaryText,
            };
      const checkpointEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> =
        checkpointScope !== storedCheckpointScope
          ? [
              {
                type: "checkpoint-scope.created",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: checkpointScope,
              },
              {
                type: "node.updated",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: { ...rootNode, checkpointScopeId: checkpointScope.id },
              },
            ]
          : [];
      // News still queued joins this turn once it is live, not a turn each after it.
      const joining = isNativeMaintenanceCommand(queuedMessage)
        ? []
        : queued.filter((run) => {
            const message = projection.messages.find(({ id }) => id === run.userMessageId);
            return (
              run.id !== queuedRun.id &&
              run.queueHeld !== true &&
              sameRoute(run, queuedRun) &&
              message !== undefined &&
              joinsLiveTurn(message, projection.subagents)
            );
          });
      if (joining.length > 0) pendingSteerThreads.add(threadId);
      yield* writeSystemEvents(
        [
          ...joining.map((run) => ({
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, steerWhenLiveRunId: queuedRun.id },
          })),
          ...(selectionChanged && !keepsAgentPick
            ? [
                {
                  type:
                    queuedRun.providerInstanceId === projection.thread.providerInstanceId
                      ? ("thread.model-selection-updated" as const)
                      : ("thread.provider-switched" as const),
                  threadId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...projection.thread,
                    providerInstanceId: queuedRun.providerInstanceId,
                    modelSelection: queuedRun.modelSelection,
                    updatedAt: now,
                  },
                },
              ]
            : []),
          ...(handoff === null || transferId === null || latestHandoffRun === undefined
            ? []
            : [
                {
                  type: "context-transfer.created" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    id: transferId,
                    type: "provider_handoff" as const,
                    sourceThreadId: threadId,
                    targetThreadId: threadId,
                    sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
                    basePoint:
                      needsFullContext || targetLastCompletedRun === undefined
                        ? null
                        : contextSourcePointForRun(projection, targetLastCompletedRun),
                    sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
                    targetProviderInstanceId: queuedRun.providerInstanceId,
                    targetRunId: queuedRun.id,
                    status: "consumed" as const,
                    resolution: {
                      strategy: needsFullContext
                        ? ("portable_context" as const)
                        : ("delta_context" as const),
                      contextHandoffId: handoff.id,
                    },
                    createdBy: queuedMessage.createdBy,
                    error: null,
                    createdAt: now,
                    updatedAt: now,
                    consumedAt: now,
                  },
                },
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoff,
                },
              ]),
          ...(fork?.events ?? []),
          ...mergeBacks.events,
          ...(legacyImportRecoveryHandoff === null
            ? []
            : [
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: legacyImportRecoveryHandoff,
                },
              ]),
          ...(handoffTurnItem === null
            ? []
            : [
                {
                  type: "turn-item.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNodeId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoffTurnItem,
                },
              ]),
          ...sessionsToDetach.map((session) => ({
            type: "provider-session.detached" as const,
            threadId,
            driver: session.driver,
            providerInstanceId: session.providerInstanceId,
            occurredAt: now,
            payload: {
              providerSessionId: session.id,
              detachedAt: now,
              reason: SELECTION_CHANGED,
            },
          })),
          ...checkpointEvents,
          {
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: providerThread,
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: notificationTurnItem(userTurnItem, queuedMessage, projection.subagents),
          },
          {
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: startingRun,
          },
        ],
        [
          ...sessionsToDetach.map((session) => ({
            id: `effect:${commandId}:provider-session.detach:${session.id}`,
            commandId,
            threadId,
            request: {
              type: "provider-session.detach" as const,
              providerSessionId: session.id,
              detail: SELECTION_CHANGED,
              // Asked before the turn start below, which waits a little for it.
              ...(switchPlan?.transition.type === "create_with_handoff" &&
              session.id === activeProviderThread?.providerSessionId
                ? { handoffBrief: { targetInstanceId: queuedRun.providerInstanceId } }
                : {}),
            },
          })),
          {
            id: `effect:${commandId}:provider-turn.start:${queuedRun.id}`,
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queuedRun.id },
          },
        ],
      );
      return true;
    }).pipe(
      repeatUntilStorageAvailable,
      Effect.catch((cause) =>
        isThreadLinkDeliveryBlocked(cause) ? Effect.void : failQueuedRunStart(threadId, cause),
      ),
    );

  // The terminal is committed before the run-end listener takes the thread lock. A send
  // can win that race. Only a run that accepted a steer needs a check before starting the queue.
  const steerHosts = new Map<ThreadId, RunId>();

  const restoredSteerSelection = (sent: ModelSelection, current: ModelSelection) => {
    if (sent.instanceId === current.instanceId) return Effect.succeed(sent);
    if (Option.isNone(providerRegistry)) return Effect.succeed(current);
    return providerRegistry.value.getProviders.pipe(
      Effect.map((providers) => {
        const account = providers.find((provider) => provider.instanceId === current.instanceId);
        const model = account?.models.find(
          (model) => model.slug === sent.model || model.aliases?.includes(sent.model),
        );
        return model && !model.unavailableReason
          ? { ...sent, instanceId: current.instanceId, model: model.slug }
          : current;
      }),
    );
  };

  const abandonedRetry = (run: OrchestrationV2Run) =>
    run.automaticProviderRetry?.status === "cancelled" ||
    run.automaticProviderRetry?.status === "exhausted";

  const requeueUnreadSteers = (
    threadId: ThreadId,
    runId?: RunId,
    restartSettled = false,
    staged?: {
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    },
  ): Effect.Effect<void, OrchestratorDispatchError> =>
    Effect.gen(function* () {
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
        ...(runId ? { turnItemRunIds: [runId] } : {}),
      });
      const pending = turnItems.filter(
        (item) =>
          item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
      );
      if (pending.length === 0) return;
      const projection = yield* projectionStore.getThreadRecords(threadId, ["messages", "runs"], {
        messageIds: pending.flatMap((item) =>
          item.type === "user_message" ? [item.messageId] : [],
        ),
      });
      if (projection.thread.deletedAt !== null) return;
      // A superseding send has not committed its cancellation yet. Plan each restore
      // in isolation so a rejected send cannot cancel a retry or duplicate its steer.
      const record = (updates: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>) =>
        !staged
          ? writeSystemEvents(updates)
          : Effect.gen(function* () {
              const added = yield* Effect.forEach(updates, makeSystemEvent);
              yield* Ref.update(staged.events, (current) => [...current, ...added]);
            });
      const enqueue = (
        command: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
      ) =>
        !staged
          ? dispatchWithReceiptEffect(command).pipe(Effect.asVoid)
          : Effect.gen(function* () {
              const events = yield* Ref.make(yield* Ref.get(staged.events));
              const effects = yield* Ref.make(yield* Ref.get(staged.effects));
              yield* dispatchMessage(command, events, effects);
              yield* Ref.set(staged.events, yield* Ref.get(events));
              yield* Ref.set(staged.effects, yield* Ref.get(effects));
            });
      const placed = [];
      for (const item of pending) {
        if (item.type !== "user_message") continue;
        const run = projection.runs.find((r) => r.id === item.runId);
        const message = projection.messages.find(
          (m) => m.id === item.messageId && m.runId === item.runId,
        );
        if (
          !run ||
          !message ||
          run.userMessageId === message.id ||
          run.status === "rolled_back" ||
          delegatedTaskTerminalStatus(run.status) === null
        )
          continue;
        const offers = yield* effectOutbox.steersForMessage(threadId, message.id);
        const firstOffer = offers[0]?.request;
        const original = offers.at(-1);
        const steer =
          original?.request.type === "provider-turn.steer" ? original.request : undefined;
        const owner = steerRecovery(item, {
          // Archiving starts nothing either. The next message brings what it cut.
          stopped:
            projection.thread.archivedAt !== null ||
            steer?.steerExistingOnly === true ||
            (yield* runWasStopped(threadId, run.id)),
          continuation:
            (!staged && run.automaticProviderRetry?.status === "scheduled") ||
            (!restartSettled && (yield* awaitsRestartContinuation(run))),
        });
        if (owner === "cancel") {
          const now = yield* DateTime.now;
          yield* record([
            {
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              ...(item.nodeId ? { nodeId: item.nodeId } : {}),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
            },
          ]);
          continue;
        }
        // Older sends never opted into durable recovery. Do not resurrect a historical
        // pending item on upgrade, or one whose original outbox record has expired.
        if (
          owner !== "queue" ||
          original === undefined ||
          firstOffer?.type !== "provider-turn.steer" ||
          firstOffer.afterRunOrdinal === undefined
        )
          continue;
        // A promoted message that gets dropped a second time keeps its earlier queue slot.
        const afterRunOrdinal = Math.max(
          0,
          Math.min(
            firstOffer.afterRunOrdinal,
            ...projection.runs.flatMap((r) =>
              r.userMessageId === message.id ? [r.ordinal - 1] : [],
            ),
          ),
        );
        placed.push({ run, message, item, original, steer, afterRunOrdinal });
      }
      placed.sort(
        (a, b) => a.afterRunOrdinal - b.afterRunOrdinal || a.item.ordinal - b.item.ordinal,
      );
      const earlierMessages: MessageId[] = [];
      for (const { run, message, item, original, steer, afterRunOrdinal } of placed) {
        yield* enqueue({
          type: "message.dispatch",
          threadId,
          messageId: message.id,
          // A late worker can fall back after this recovery. Both reuse the same receipt.
          commandId: CommandId.make(`command:steer-follow-up:${original.id}`),
          steerQueuePosition: steer?.queuePosition,
          unreadSteer: {
            runId: run.id,
            afterRunOrdinal,
            earlierMessages,
            requestedAt: message.createdAt,
          },
          modelSelection: yield* restoredSteerSelection(
            steer?.modelSelection ?? run.modelSelection,
            projection.thread.modelSelection,
          ),
          ...(message.context ? { context: message.context } : {}),
          text: message.text,
          attachments: message.attachments,
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...threadSendFields(message),
          dispatchMode: { type: "queue_after_active" },
        }).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              // A failure after commit must not replace a successful delivery.
              const current = yield* projectionStore.getTurnItem({ threadId, itemId: item.id });
              if (
                current?.type !== "user_message" ||
                current.runId !== run.id ||
                steerRecovery(current) !== "queue"
              )
                return;
              const now = yield* DateTime.now;
              const base = {
                type: "turn-item.updated" as const,
                threadId,
                runId: run.id,
                occurredAt: now,
                providerInstanceId: run.providerInstanceId,
              };
              yield* record([
                {
                  ...base,
                  ...(item.nodeId ? { nodeId: item.nodeId } : {}),
                  payload: { ...current, status: "failed", completedAt: now, updatedAt: now },
                },
                {
                  ...base,
                  payload: {
                    id: idAllocator.derive.runSignalTurnItem({
                      runId: run.id,
                      signal: `unread-steer:${message.id}`,
                    }),
                    threadId,
                    runId: run.id,
                    // The original root failure still owns usage-limit and retry decisions.
                    nodeId: null,
                    providerThreadId: item.providerThreadId ?? null,
                    providerTurnId: item.providerTurnId ?? null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: yield* nextTurnItemOrdinal(projection),
                    status: "failed",
                    type: "error",
                    startedAt: now,
                    updatedAt: now,
                    completedAt: now,
                    title: "Your message could not be queued",
                    failure: makeProviderFailure({
                      class: "validation_error",
                      code: "unread_steer_restore_failed",
                      message:
                        "Could not queue this message on the current account. Send it again.",
                      cause,
                    }),
                  },
                },
              ]);
            }),
          ),
        );
        earlierMessages.push(message.id);
      }
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:unread-steer"),
            commandType: "message.dispatch",
            cause,
          }),
      ),
    );

  const resumeQueuedRuns = Effect.gen(function* () {
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    let resumed = 0;
    for (const threadId of threadIds) {
      const resumedThread = yield* Effect.gen(function* () {
        if (
          !isOverviewThreadId(threadId) &&
          !(yield* projectionStore.canStartQueuedRun(threadId))
        ) {
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            queuedControls: true,
          });
          if (
            !runs.some(
              (run) =>
                run.queueHoldReason?.kind === "restart" ||
                run.queueHoldReason?.kind === "background_work",
            )
          )
            return false;
        }
        return yield* threadDispatch.withLock(
          threadId,
          startNextQueuedRun(threadId, { startup: true, latestRunEnded: true }),
        );
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to resume queued V2 run after recovery", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (resumedThread) {
        resumed += 1;
      }
    }
    return resumed;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:system:resume-queued-runs"),
          commandType: "message.dispatch",
          cause,
        }),
    ),
  );

  const carriedResultCommandId = (runId: RunId, taskId: NodeId) =>
    CommandId.make(`server:carried-result:${runId}:${taskId}`);

  const isUnobservedAcknowledgement = (
    command: OrchestrationV2ServerCommand,
  ): command is Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.completion-delivery.acknowledge" }
  > & { readonly observedByRunId: null } =>
    command.type === "delegated_task.completion-delivery.acknowledge" &&
    command.observedByRunId === null;

  const dispatchDelegatedTaskCompletionDeliveryResolution = (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.completion-delivery.acknowledge"
          | "delegated_task.completion-delivery.dispose";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      // A merged wake may belong to a different turn than the one that started the task.
      // Only turns with an outstanding delivery can own it.
      const projection = yield* projectionStore
        .getThreadRecords(command.parentThreadId, ["subagents", "runs"], {
          subagentIds: [command.taskId],
          ...(isUnobservedAcknowledgement(command)
            ? { runIds: [] }
            : { resultDeliveryRunsOnly: true }),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.parentThreadId,
                cause,
              }),
          ),
        );
      const task = projection.subagents.find(
        (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
      );
      if (task === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
        });
      }
      const state =
        command.type === "delegated_task.completion-delivery.acknowledge"
          ? "acknowledged"
          : "disposed";
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      // A read outside any live turn of the caller's provider is not one the agent saw. It
      // consumes nothing; a result held for its spawning run wakes the parent once that run ended.
      if (isUnobservedAcknowledgement(command)) {
        if (
          !isTerminalDelegatedTaskStatus(task.status) ||
          task.completionDelivery?.state !== "pending"
        )
          return;
        const parentRun =
          task.runId === null
            ? undefined
            : (yield* projectionStore
                .getThreadRecords(command.parentThreadId, ["runs"], { runIds: [task.runId] })
                .pipe(mapDispatchError(command))).runs[0];
        if (parentRun !== undefined && hasLiveRun({ runs: [parentRun] })) return;
        const plan = yield* planDelegatedCompletionDelivery({
          parentThread: projection.thread,
          parentRun,
          task,
          updatedTask: task,
          now,
        });
        if (plan.task.completionDelivery?.state === "pending") return;
        yield* emitEvent({
          type: "subagent.updated",
          threadId: command.parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: plan.task,
        });
        if (plan.parentRun !== undefined) {
          yield* emitEvent({
            type: "run.updated",
            threadId: command.parentThreadId,
            runId: plan.parentRun.id,
            ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
            providerInstanceId: plan.parentRun.providerInstanceId,
            occurredAt: now,
            payload: plan.parentRun,
          });
        }
        if (plan.message !== undefined) {
          yield* emitEvent({
            type: "message.updated",
            threadId: command.parentThreadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId:
              plan.parentRun?.providerInstanceId ?? projection.thread.providerInstanceId,
            occurredAt: now,
            payload: plan.message,
          });
        }
        return;
      }
      // The turn said that it was stopped. How it ended is still to come.
      const stillStopping =
        command.type === "delegated_task.completion-delivery.acknowledge" &&
        !isTerminalDelegatedTaskStatus(task.status) &&
        task.completionDelivery?.withNextTurn === true;
      // The result can arrive between acknowledgeCarriedResults' read and this lock.
      // Only an explicit read in the same turn can acknowledge that later result.
      const onlyStop =
        command.type === "delegated_task.completion-delivery.acknowledge" &&
        command.observedByRunId !== null &&
        heardOnlyOfStop(task, command.observedByRunId) &&
        command.commandId === carriedResultCommandId(command.observedByRunId, task.id);
      // task_status and t3_thread_read use distinct command IDs, so two
      // valid observations can race after their read preflight. Re-emit the
      // existing task row so the second dispatch is a successful idempotent
      // no-op rather than "already acknowledged/disposed" or empty-events.
      if (
        !stillStopping &&
        (onlyStop ||
          task.completionDelivery?.state === state ||
          (command.type === "delegated_task.completion-delivery.acknowledge" &&
            task.completionDelivery?.state === "disposed"))
      ) {
        yield* emitEvent({
          type: "subagent.updated",
          threadId: command.parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: task,
        });
        return;
      }
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        completionDelivery: {
          state: stillStopping ? "disposed" : state,
          observedByRunId:
            command.type === "delegated_task.completion-delivery.acknowledge"
              ? command.observedByRunId
              : null,
        },
        updatedAt: now,
      };
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: updatedTask,
      });

      const parentRun = projection.runs.find((run) =>
        run.delegatedCompletion?.delivery?.taskIds.includes(task.id),
      );
      if (parentRun !== undefined)
        yield* withdrawFromCompletionDelivery({
          command,
          events,
          parentThreadId: command.parentThreadId,
          parentRun,
          taskIds: new Set([task.id]),
          now,
        });
    });

  /**
   * Takes tasks out of a parent run's reserved completion delivery. A wake left with no
   * tasks is cleared, or cancelled while still queued; a queued one keeps the rest.
   */
  const withdrawFromCompletionDelivery = (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly parentThreadId: ThreadId;
    readonly parentRun: OrchestrationV2Run;
    readonly taskIds: ReadonlySet<NodeId>;
    readonly now: DateTime.Utc;
  }) =>
    Effect.gen(function* () {
      const { command, events, parentRun, now } = input;
      const emitEvent = emit(events, command);
      const cohort = parentRun.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (cohort === undefined || delivery === null || delivery === undefined) return;
      const remainingTaskIds = delivery.taskIds.filter((taskId) => !input.taskIds.has(taskId));
      const projection = yield* projectionStore
        .getThreadRecords(input.parentThreadId, ["messages", "runs"], {
          messageDelivery: { messageId: delivery.messageId },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: input.parentThreadId,
                cause,
              }),
          ),
        );
      const message = completionDeliveryMessage(projection, delivery);
      const deliveryRun =
        message?.role === "user" ? completionDeliveryRun(projection, delivery) : undefined;
      // A refused steer has no wake run of its own to release the reservation.
      // Reading its last result can release a sibling immediately. Leave the
      // task the parent just read out of the receipt so its decision sticks.
      if (
        remainingTaskIds.length === 0 &&
        deliveryRun !== undefined &&
        deliveryRun.userMessageId !== delivery.messageId &&
        (command.type === "delegated_task.completion-delivery.acknowledge" ||
          command.type === "delegated_task.completion-delivery.dispose")
      ) {
        const cohortProjection = yield* projectionStore
          .getThreadRecords(input.parentThreadId, ["messages", "runs", "subagents"], {
            messageDelivery: { messageId: delivery.messageId },
          })
          .pipe(mapDispatchError(command));
        if (isSteerableCompletionBatch(delivery.taskIds, cohortProjection.subagents)) {
          const accepted = yield* acceptDelegatedCompletionDelivery({
            command,
            events,
            now,
            messageId: delivery.messageId,
            projection: {
              ...cohortProjection,
              subagents: cohortProjection.subagents.filter((row) => !input.taskIds.has(row.id)),
            },
          });
          if (accepted !== undefined) return;
        }
      }
      const clearDelivery =
        remainingTaskIds.length === 0 &&
        (deliveryRun === undefined ||
          deliveryRun.status === "queued" ||
          delegatedTaskTerminalStatus(deliveryRun.status) !== null);
      const updatedCohort: OrchestrationV2DelegatedCompletionCohort = {
        ...cohort,
        delivery: clearDelivery
          ? null
          : {
              ...delivery,
              taskIds: remainingTaskIds,
            },
      };
      yield* emitEvent({
        type: "run.updated",
        threadId: input.parentThreadId,
        runId: parentRun.id,
        ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: delegatedCompletionWrite(parentRun, updatedCohort),
      });

      if (deliveryRun?.status === "queued") {
        if (remainingTaskIds.length === 0) {
          yield* emitQueuedRunCancellation({
            command,
            events,
            projection: yield* projectionStore
              .getThreadRecords(input.parentThreadId, ["nodes", "attempts"], {
                nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
                attemptRunIds: [deliveryRun.id],
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorProjectionError({
                      threadId: input.parentThreadId,
                      cause,
                    }),
                ),
              ),
            run: deliveryRun,
            now,
          });
          return;
        }
        if (message !== undefined) {
          const { subagents } = yield* projectionStore
            .getThreadRecords(input.parentThreadId, ["subagents"], {
              subagentIds: remainingTaskIds,
            })
            .pipe(mapDispatchError(command));
          yield* emitEvent({
            type: "message.updated",
            threadId: input.parentThreadId,
            runId: deliveryRun.id,
            ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
            providerInstanceId: deliveryRun.providerInstanceId,
            occurredAt: now,
            payload: {
              ...message,
              text: delegatedCompletionWakeDetail(
                remainingTaskIds,
                subagents,
                teamBoard?.completion,
              ),
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: delivery.generation,
                taskIds: remainingTaskIds,
              },
              updatedAt: now,
            },
          });
        }
      }
    });

  /** Whether a run has a cohort to dispose, decided before reading the command projection. */
  const hasDelegatedCohort = (
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
    parentRunId: RunId,
  ) =>
    projection.runs.some(
      (run) => run.id === parentRunId && run.delegatedCompletion !== undefined,
    ) ||
    projection.subagents.some((task) => task.origin === "app_owned" && task.runId === parentRunId);

  const disposeDelegatedCompletionCohort = (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly parentRunId: RunId;
    readonly disposition: "stopped" | "disposed";
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
    /** Archiving: a finished subagent's result the agent never read goes along once the chat goes on. */
    readonly keepUnreadResults?: true;
    /**
     * An interrupt that lets the subagents work on. Another computer ends the subagent of a
     * disposed card, so theirs keeps its state until they finish.
     */
    readonly keepRemoteWork?: true;
  }) =>
    Effect.gen(function* () {
      const parentRun = input.projection.runs.find(
        (candidate) => candidate.id === input.parentRunId,
      );
      if (parentRun === undefined) {
        return;
      }
      const cohort = parentRun.delegatedCompletion;
      const tasks = input.projection.subagents.filter(
        (candidate) =>
          candidate.origin === "app_owned" &&
          (candidate.runId === input.parentRunId ||
            cohort?.delivery?.taskIds.includes(candidate.id)),
      );
      if (cohort === undefined && tasks.length === 0) {
        return;
      }
      const emitEvent = emit(input.events, input.command);
      const nextDisposition = cohort?.disposition === "disposed" ? "disposed" : input.disposition;
      const nextCohort = {
        disposition: nextDisposition,
        nextGeneration: cohort?.nextGeneration ?? 1,
        delivery: null,
      } as const;
      yield* emitEvent({
        type: "run.updated",
        threadId: parentRun.threadId,
        runId: parentRun.id,
        ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: input.now,
        payload: delegatedCompletionWrite(parentRun, nextCohort),
      });
      const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery ?? null);
      const wakeWasRead =
        deliveryRun !== undefined &&
        deliveryRun.status !== "queued" &&
        deliveryRun.userMessageId === cohort?.delivery?.messageId &&
        (yield* runProducedOutput(parentRun.threadId, deliveryRun.id).pipe(
          mapDispatchError(input.command),
        ));
      for (const task of tasks) {
        const state = task.completionDelivery?.state;
        // Stop starts nothing new, but a finished subagent's result the agent never read is kept
        // for the next message.
        const keepForNextTurn =
          (nextDisposition === "stopped" || input.keepUnreadResults === true) &&
          isTerminalDelegatedTaskStatus(task.status) &&
          (state === "pending" || (state === "claimed" && !wakeWasRead));
        if (
          (keepForNextTurn && task.completionDelivery?.withNextTurn === true) ||
          state === "acknowledged" ||
          state === "delivered" ||
          state === "disposed" ||
          (input.keepRemoteWork &&
            task.remote !== undefined &&
            !isTerminalDelegatedTaskStatus(task.status))
        ) {
          continue;
        }
        yield* emitEvent({
          type: "subagent.updated",
          threadId: parentRun.threadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...task,
            completionDelivery: keepForNextTurn
              ? { state: "pending", observedByRunId: null, withNextTurn: true }
              : {
                  state: "disposed",
                  observedByRunId: null,
                  // The other computer may be away for hours. The next turn hears of the Stop.
                  ...(nextDisposition === "stopped" &&
                  task.remote !== undefined &&
                  !isTerminalDelegatedTaskStatus(task.status)
                    ? { withNextTurn: true }
                    : {}),
                },
            updatedAt: input.now,
          },
        });
      }
      if (input.cancelQueuedDelivery === false) return;
      if (deliveryRun?.status === "queued") {
        yield* emitQueuedRunCancellation({
          command: input.command,
          events: input.events,
          projection: input.projection,
          run: deliveryRun,
          now: input.now,
        });
      }
    });

  const disposeAllDelegatedCompletionCohorts = (input: {
    readonly command: OrchestrationV2Command;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
    readonly keepUnreadResults?: true;
  }) => {
    const runs = new Map(input.projection.runs.map((run) => [run.id, run]));
    const tasks = Map.groupBy(input.projection.subagents, (task) => task.runId);
    return Effect.forEach(
      Array.from(
        new Set([
          ...input.projection.runs
            .filter((run) => run.delegatedCompletion !== undefined)
            .map((run) => run.id),
          ...input.projection.subagents
            .filter((task) => task.origin === "app_owned" && task.runId !== null)
            .map((task) => task.runId!),
        ]),
      ),
      (parentRunId) => {
        const run = runs.get(parentRunId);
        return disposeDelegatedCompletionCohort({
          ...input,
          // Its own run and tasks, so a chat with thousands of cohorts is not searched for each.
          ...(run === undefined || (run.delegatedCompletion?.delivery ?? null) !== null
            ? {}
            : {
                projection: {
                  ...input.projection,
                  runs: [run],
                  subagents: tasks.get(parentRunId) ?? [],
                },
              }),
          parentRunId,
          disposition: "disposed",
        });
      },
      { concurrency: 1, discard: true },
    );
  };

  const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": command.threadId,
      "orchestration_v2.driver": command.modelSelection.instanceId,
    });

    // Tombstones reserve their ids too; recreating one would overwrite its history.
    const existing = yield* projectionStore.getThread(command.threadId).pipe(
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
      ),
    );
    if (existing !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const thread: OrchestrationV2AppThread = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      id: command.threadId,
      projectId: command.projectId,
      title: command.title,
      providerInstanceId: command.modelSelection.instanceId,
      modelSelection: command.modelSelection,
      runtimeMode: command.runtimeMode,
      interactionMode: command.interactionMode,
      branch: command.branch,
      worktreePath: command.worktreePath,
      ...(command.worktreePending ? { worktreePending: true } : {}),
      ...(command.toolOverrides === undefined ? {} : { toolOverrides: command.toolOverrides }),
      ...(command.autoModel === undefined ? {} : { autoModel: command.autoModel }),
      activeProviderThreadId:
        command.importedNativeThread === undefined
          ? null
          : idAllocator.derive.providerThread({
              driver: command.importedNativeThread.ref.driver,
              providerInstanceId: command.modelSelection.instanceId,
              nativeThreadId: command.importedNativeThread.ref.nativeId,
            }),
      lineage: {
        parentThreadId: command.remoteParent?.threadId ?? null,
        ...(command.remoteParent === undefined
          ? {}
          : { parentEnvironmentId: command.remoteParent.environmentId }),
        relationshipToParent: command.remoteParent === undefined ? null : "subagent",
        rootThreadId: command.threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      // Seen up to its start: an answer in a chat that no window has open, such as one started in the
      // background, is unread. Schedules and subagents stay quiet until somebody opens their chat.
      lastVisitedAt:
        command.remoteParent === undefined &&
        command.scheduledTaskId === undefined &&
        command.creationSource !== "server"
          ? now
          : null,
      deletedAt: null,
    };

    yield* emitEvent({
      type: "thread.created",
      threadId: command.threadId,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
      payload: thread,
    });
    if (command.importedNativeThread !== undefined) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: command.importedNativeThread.ref.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.providerThread({
            driver: command.importedNativeThread.ref.driver,
            providerInstanceId: command.modelSelection.instanceId,
            nativeThreadId: command.importedNativeThread.ref.nativeId,
          }),
          driver: command.importedNativeThread.ref.driver,
          providerInstanceId: command.modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: command.threadId,
          ownerNodeId: null,
          nativeThreadRef: command.importedNativeThread.ref,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: null,
          nativeMetadata: command.importedNativeThread.metadata ?? null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
  });

  const dispatchThreadVisit = Effect.fn("orchestrationV2.dispatch.threadVisit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.visit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    const visitedAt = DateTime.make(command.visitedAt);
    if (Option.isNone(visitedAt)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} visit time ${command.visitedAt} is not a valid timestamp.`,
      });
    }
    const movesForward =
      thread.lastVisitedAt === null ||
      DateTime.toEpochMillis(visitedAt.value) > DateTime.toEpochMillis(thread.lastVisitedAt);
    // Viewing a thread changes read state only. Loading its transcript (or
    // bumping updatedAt) makes a routine read receipt scale with its history.
    yield* emit(
      events,
      command,
    )({
      type: "thread.visited",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: movesForward ? { ...thread, lastVisitedAt: visitedAt.value } : thread,
    });
  });

  // Checked under the thread lock: the watch or the thread can change while the host is read.
  // The watch is recorded first so the wake's own thread events carry it.
  const dispatchPullRequestWatchSync = Effect.fn("orchestrationV2.dispatch.pullRequestWatchSync")(
    function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.pull-request-watch.sync" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const key = normalizeThreadPullRequestKey(command);
      const link = threadPullRequestsOf(thread).find(
        (candidate) =>
          candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, key),
      );
      // Same rule as a direct message.dispatch: a provider-native subagent takes no messages.
      const inactive =
        thread.archivedAt !== null ||
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        isProviderNativeSubagentThread(thread);
      if (link?.watch?.startedAt !== command.startedAt || (command.wake && inactive)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The pull request watch ended or its thread settled while it was read.",
        });
      }
      yield* dispatchThreadMutation(command, events, effects);
      if (command.wake === undefined) return;
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: command.wake.messageId,
          text: command.wake.text,
          notification: command.wake.notification,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  /**
   * A delegated child's parent names it on its subagent records and cards. A new chat title
   * (a rename, or a regenerated title) lands there too, in the same commit; the box namer
   * never retitles subagent chats. Callers hold the parent's lock (see dispatchWithReceipt).
   */
  const followDelegatedChildTitle = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    child: OrchestrationV2AppThread,
    now: DateTime.Utc,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentThreadId = child.lineage.parentThreadId;
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      child.lineage.parentEnvironmentId !== undefined ||
      parentThreadId === null ||
      child.forkedFrom?.type !== "node"
    )
      return;
    const parent = yield* projectionStore
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(mapDispatchError(command));
    if (parent.thread.deletedAt !== null) return;
    // Follow-ups are separate tasks on the same child, so every one of them follows.
    const tasks = parent.subagents.filter(
      (task) =>
        task.origin === "app_owned" && task.remote === undefined && task.childThreadId === child.id,
    );
    if (tasks.length === 0) return;
    const { turnItems } = yield* projectionStore
      .getThreadRecords(parentThreadId, ["turnItems"], {
        turnItemNodeIds: tasks.map((task) => task.id),
        turnItemTypes: ["subagent"],
      })
      .pipe(mapDispatchError(command));
    const emitEvent = emit(events, command);
    // A display rename: updatedAt stays, like the child activity overlay.
    for (const task of tasks) {
      if (task.title === child.title) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        occurredAt: now,
        payload: { ...task, title: child.title },
      });
    }
    for (const item of turnItems) {
      if (item.type !== "subagent" || item.title === child.title) continue;
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        nodeId: item.subagentId,
        occurredAt: now,
        payload: { ...item, title: child.title },
      });
    }
  });

  const isAgentModelChange = (command: OrchestrationV2ServerCommand) =>
    command.type === "thread.model-selection.set" &&
    "creationSource" in command &&
    command.creationSource === "mcp";

  const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "thread.archive"
          | "thread.unarchive"
          | "thread.settle"
          | "thread.unsettle"
          | "thread.snooze"
          | "thread.unsnooze"
          | "thread.auto-settle.set"
          | "thread.pin"
          | "thread.unpin"
          | "thread.pin.reorder"
          | "thread.tool-overrides.set"
          | "thread.active.reorder"
          | "thread.mark-unread"
          | "thread.metadata.update"
          | "thread.pull-request.link"
          | "thread.pull-request.unlink"
          | "thread.pull-request-link.sync"
          | "thread.pull-request.watch"
          | "thread.pull-request-watch.sync"
          | "thread.pull-request.sync"
          | "thread.title.regeneration.complete"
          | "thread.runtime-mode.set"
          | "thread.interaction-mode.set"
          | "thread.model-selection.set"
          | "provider.switch";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    onCommit?: Array<() => void>,
    accountMoveBoundary?: AccountMoveBoundary,
    origin: "direct" | "auto-settle" = "direct",
  ) {
    const thread = yield* projectionStore.getThread(command.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProjectionError({
            threadId: command.threadId,
            cause,
          }),
      ),
    );
    const changingSelection =
      command.type === "thread.model-selection.set" || command.type === "provider.switch";
    const agentChange = isAgentModelChange(command) ? command : undefined;
    if (agentChange) {
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.movedTo ||
        thread.moveImport ||
        thread.pendingAccountMove ||
        isProviderNativeSubagentThread(thread) ||
        !modelSelectionsEqual(thread.modelSelection, agentChange.expectedSelection)
      )
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This chat or its model changed. Check the chat, then try again.",
        });
      yield* assertProviderInstanceEnabled(
        yield* serverSettings.getProviderPolicy.pipe(Effect.orDie),
        {
          projectId: thread.projectId,
          instanceId: agentChange.modelSelection.instanceId,
        },
      );
      if (modelSelectionsEqual(thread.modelSelection, agentChange.modelSelection)) return;
    }
    if (
      changingSelection &&
      command.switchNow !== undefined &&
      (command.switchNow !== thread.pendingAccountMove?.requestId ||
        !modelSelectionsEqual(command.modelSelection, thread.pendingAccountMove.modelSelection))
    )
      return;
    if (command.type === "thread.unarchive") {
      const stale = staleArchiveRow(command, thread);
      if (stale) return yield* stale;
    }
    if (
      command.type === "thread.unarchive" &&
      (thread.movedTo !== undefined || thread.moveImport !== undefined)
    ) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        reason: "A moved chat can't be restored here.",
      });
    }
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      isProviderNativeSubagentThread(thread)
    ) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      (thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is settled or archived and cannot watch pull requests.`,
      });
    }
    // A subagent or delegated task reports to its parent thread, which owns the pull request.
    // Its own watch would wake it on every change of a PR it was not asked to babysit.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is a subagent; its parent thread watches pull requests.`,
      });
    }
    // Only the agent's watch_pull_request links as "agent". A call that raced a Stop may land
    // after its run ended, so the latest run that executed decides. A user can still watch.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      command.link?.source === "agent"
    )
      yield* refuseStoppedAgent(command, command.threadId);
    const autoRetitle =
      command.type === "thread.metadata.update" &&
      command.commandId.startsWith(AUTO_TITLE_COMMAND_PREFIX);
    // A person can replace any generated title. A background job must still be naming
    // the chat it read, including when a manual rename raced its last check.
    if (
      command.type === "thread.metadata.update" &&
      command.expectedTitle !== undefined &&
      command.expectedTitle !== thread.title &&
      (autoRetitle ||
        command.regenerateTitle === true ||
        (command.title !== undefined && command.title !== thread.title && !thread.titleGenerated))
    ) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        reason: CHAT_TITLE_CHANGED,
      });
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedWorktreePath !== undefined &&
      command.expectedWorktreePath !== thread.worktreePath
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} worktree changed before the metadata update could be applied.`,
      });
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedBranch !== undefined &&
      command.expectedBranch !== thread.branch
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} branch changed before the metadata update could be applied.`,
      });
    }
    // An explicit handoff guards its old path and arranges a continuation.
    // Any other move would simply detach the active session and strand its run.
    if (
      command.type === "thread.metadata.update" &&
      command.worktreePath !== undefined &&
      command.worktreePath !== thread.worktreePath &&
      command.expectedWorktreePath === undefined &&
      (yield* loadProjectionForCommand(command, ["runs"], { activeRunsOnly: true })).runs.some(
        (run) => run.status === "starting" || run.status === "running",
      )
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop the current turn before switching worktrees.",
      });
    }
    if (command.type === "thread.metadata.update" && command.expectedEmpty === true) {
      // Only an explicit root choice or a new checkout may replace an unbound launch.
      if (needsWorktree(thread) && command.worktreePending === undefined)
        return yield* missingWorktree(command);
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(mapDispatchError(command));
      const messageCount = yield* projectionStore
        .getMessageCount(command.threadId)
        .pipe(mapDispatchError(command));
      if (messageCount > 0 || records.runs.length > 0)
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is no longer empty.`,
        });
    }
    if (command.type === "thread.archive" && thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is already archived.`,
      });
    }
    if (command.type === "thread.archive") {
      const reason = yield* openJobsReason(command.threadId, command.stopsMonitors);
      if (reason !== undefined)
        return yield* new OrchestratorCommandRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          reason,
        });
    }
    if (
      command.type === "thread.unsettle" &&
      command.expectedSettledAt !== undefined &&
      (thread.settledAt === null ||
        DateTime.toEpochMillis(thread.settledAt) !==
          DateTime.toEpochMillis(command.expectedSettledAt))
    ) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        reason: "This chat changed. Check it and try again.",
      });
    }
    if (command.type === "thread.unarchive" && thread.archivedAt === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not archived.`,
      });
    }
    if (
      (command.type === "thread.settle" ||
        command.type === "thread.unsettle" ||
        command.type === "thread.snooze" ||
        command.type === "thread.unsnooze" ||
        command.type === "thread.auto-settle.set" ||
        command.type === "thread.pin" ||
        command.type === "thread.unpin" ||
        command.type === "thread.pin.reorder" ||
        command.type === "thread.active.reorder" ||
        command.type === "thread.pull-request.sync") &&
      thread.archivedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is archived.`,
      });
    }
    // Only pinned threads have a slot in the arranged order. Rejecting
    // (rather than silently pinning) keeps a raced reorder-after-unpin from
    // resurrecting a pin the user just cleared.
    if (command.type === "thread.pin.reorder" && thread.pinnedAt == null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not pinned and cannot be reordered.`,
      });
    }
    if (
      command.type === "thread.active.reorder" &&
      (thread.pinnedAt != null || thread.settledOverride === "settled")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active and cannot be reordered.`,
      });
    }
    if (command.type === "thread.pull-request.sync") {
      const project = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      const currentSequence = yield* eventSink.latestSequence({ threadId: command.threadId }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.threadId,
              cause,
            }),
        ),
      );
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.workspaceRoot !== command.expected.workspaceRoot ||
        // Replacing the linked one also rewrites the list, which the expected fields do not show.
        // Everything else in the chat, such as an agent that goes on writing, is no reason to refuse.
        (command.linkedPullRequest !== undefined && currentSequence > command.snapshotSequence) ||
        thread.projectId !== command.projectId ||
        thread.branch !== command.expected.branch ||
        thread.worktreePath !== command.expected.worktreePath ||
        !threadPullRequestLinksEqual(
          thread.linkedPullRequest ?? null,
          command.expected.linkedPullRequest,
        ) ||
        !threadPullRequestLinksEqual(
          thread.branchPullRequest ?? null,
          command.expected.branchPullRequest,
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} changed before pull request discovery.`,
        });
      }
    }
    // Two windows can save the same mode. Only a change can require a new process.
    const changingRuntimeMode =
      command.type === "thread.runtime-mode.set" && command.runtimeMode !== thread.runtimeMode;
    // Agent archives need the provider's pending jobs even after the run completed.
    const agentArchive =
      command.type === "thread.archive" &&
      (command.afterRunId !== undefined || command.creationSource === "mcp");
    const needsProviderState =
      changingRuntimeMode ||
      command.type === "thread.model-selection.set" ||
      command.type === "provider.switch" ||
      command.type === "thread.archive" ||
      command.type === "thread.settle" ||
      (command.type === "thread.metadata.update" &&
        command.worktreePath !== undefined &&
        command.worktreePath !== thread.worktreePath);
    const providerContext = needsProviderState
      ? yield* projectionStore
          .getThreadProviderContext(
            command.threadId,
            command.type === "thread.model-selection.set" || command.type === "provider.switch"
              ? command.modelSelection.instanceId
              : agentArchive ||
                  command.type === "thread.settle" ||
                  command.type === "thread.metadata.update" ||
                  changingRuntimeMode
                ? thread.providerInstanceId
                : undefined,
          )
          .pipe(mapDispatchError(command))
      : null;
    // A turn can start after the agent saw an idle chat. Check both immediate and
    // deferred requests here, before archiving can detach it or cancel queued work.
    if (agentArchive) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "subagents", "turnItems"],
        {
          pendingRuntimeRequestsOnly: true,
          turnItemTypes: [
            "command_execution",
            "dynamic_tool",
            "subagent",
            "user_message",
            "notification",
            "secret_request",
          ],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      const busy =
        (command.afterRunId !== undefined &&
          latestExecutedRun(projection.runs)?.id !== command.afterRunId) ||
        projection.runs.some((run) =>
          ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
        ) ||
        // The ended turn never read this message; it is about to be sent again.
        projection.turnItems.some(
          (item) =>
            (item.type === "user_message" || item.type === "notification") &&
            item.status === "pending",
        ) ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        projection.turnItems.some((item) => item.type === "secret_request") ||
        projection.subagents.some(
          (task) =>
            task.status === "pending" ||
            task.status === "running" ||
            task.status === "waiting" ||
            (task.origin === "app_owned" &&
              (task.completionDelivery?.state === "pending" ||
                task.completionDelivery?.state === "claimed")),
        ) ||
        backgroundWorkHoldsCompletion(
          derivePendingBackgroundWork({
            latestRun: latestExecutedRun(projection.runs),
            runs: projection.runs,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            providerThreads: providerContext!.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
          }),
        );
      if (busy) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has more work, so it was not archived.`,
        });
      }
    }
    if (command.type === "thread.settle") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        {
          pendingRuntimeRequestsOnly: true,
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const queuedMessages =
        queuedRuns.length === 0
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
              unorderedMessages: true,
            })).messages;
      // Queued notification, delegated-completion, agent and scheduled runs are
      // not messages the user typed, so they must not block settling; they are
      // cancelled below instead.
      const automaticMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.createdBy !== "user" ||
              message.scheduledTaskId !== undefined ||
              message.notification !== undefined ||
              message.delegatedCompletion !== undefined,
          )
          .map((message) => message.id),
      );
      const automaticQueuedRuns = queuedRuns.filter((run) =>
        automaticMessageIds.has(run.userMessageId),
      );
      const runningRunExists = projection.runs.some((run) =>
        ["preparing", "starting", "running", "waiting"].includes(run.status),
      );
      // Includes a queue held after a Stop, which otherwise shows no activity.
      const queuedMessageExists = projection.runs.some(
        (run) => run.status === "queued" && !automaticQueuedRuns.includes(run),
      );
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const { turnItems: secretCards } = yield* loadProjectionForCommand(command, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        turnItemStatuses: ["waiting"],
      });
      const blockingRequestExists = pendingRequests.some(
        (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
      );
      // Settling detaches the provider. App-owned children run in separate
      // threads, so their work survives the detach.
      const awaitedSessionWork =
        !runningRunExists &&
        backgroundWorkHoldsCompletion(
          derivePendingBackgroundWork({
            latestRun: latestExecutedRun(projection.runs),
            runs: projection.runs,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            // Reuse the active binding. Reading all owners here would visit past execution nodes.
            providerThreads: providerContext!.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
          }),
        );
      // The reason is shown to the user, so it names what to clear first.
      const blocker = blockingRequestExists
        ? "is waiting on an approval or question. Answer it before settling."
        : runningRunExists
          ? "is still running. Stop it before settling."
          : queuedMessageExists
            ? "has a queued message. Send it or remove it from the queue before settling."
            : command.afterRunId !== undefined && automaticQueuedRuns.length > 0
              ? "has a queued follow-up to run first."
              : // The user pressed nothing, so their open question or secret card stays.
                command.afterRunId !== undefined &&
                  (pendingRequests.length > 0 || secretCards.length > 0)
                ? "is waiting for the user's answer."
                : awaitedSessionWork
                  ? "has background work. Wait or press Stop."
                  : null;
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${blocker}`,
        });
      }

      // Message-capable async questions do not keep provider callbacks alive.
      // Resolve them in the settle transaction so a settled thread never has
      // an actionable question attached to it.
      for (const request of pendingRequests) {
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: request.id,
            decision: "cancel",
          },
          events,
          effects,
          onCommit,
        );
      }
      // A secret card is a question too: left open, it keeps the settled chat in the list.
      const closedAt = yield* DateTime.now;
      for (const item of secretCards) {
        if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
        yield* emit(
          events,
          command,
        )({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: closedAt,
          payload: {
            ...item,
            status: "cancelled",
            secretStatus: "cancelled",
            completedAt: closedAt,
            updatedAt: closedAt,
          },
        });
      }
      for (const run of automaticQueuedRuns) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: run.id,
          },
          events,
        );
      }
    }

    if (
      command.type === "thread.tool-overrides.set" &&
      !(yield* CanEnableChatTools) &&
      addsChatToolOptIn(thread.toolOverrides, command.toolOverrides)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Enabling a chat tool requires settings:write.",
      });
    }
    const toolOverridesChanged =
      command.type === "thread.tool-overrides.set" &&
      !threadToolOverridesEqual(command.toolOverrides, thread.toolOverrides);
    // Plan from the same run history that determines which turn and queued messages can move.
    const selectionRuns = changingSelection
      ? (yield* loadProjectionForCommand(command, ["runs"])).runs
      : [];
    const providerSwitchPlan =
      command.type === "thread.model-selection.set" || command.type === "provider.switch"
        ? yield* Effect.gen(function* () {
            yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProviderAdapterError({
                    commandId: command.commandId,
                    providerInstanceId: command.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
            return yield* providerSwitchService
              .plan({
                projection: { ...providerContext!, runs: selectionRuns },
                targetModelSelection: command.modelSelection,
              })
              .pipe(mapDispatchError(command));
          })
        : null;

    let now = yield* DateTime.now;
    if (command.type === "thread.archive") {
      // Unarchive finds the queue by this timestamp. Skip milliseconds taken by a
      // cancellation, or a message the user removed could return with the queue.
      while (
        (yield* loadProjectionForCommand(command, ["runs"], { runsCancelledAt: now })).runs.length >
        0
      ) {
        now = DateTime.add(now, { milliseconds: 1 });
      }
    }
    // A reset missed while the computer slept is still due. Restoring an archived chat
    // more than a day after reset, however, should not start work the user put away.
    let restoredRecovery = thread.limitRecovery;
    if (command.type === "thread.unarchive") {
      const cutoff = DateTime.toEpochMillis(now) - 24 * 60 * 60 * 1000;
      if (DateTime.toEpochMillis(thread.createdAt) < cutoff) {
        // The archive can beat the first recovery sweep, or the saved choice can belong
        // to an earlier run. The queue's resume check reads just the latest execution
        // and its failure, even with cancelled messages after it.
        const { runs, turnItems } = yield* projectionStore
          .getMessageDispatchProjection(thread.id, { needsRunHistory: false, resumeQueue: true })
          .pipe(mapDispatchError(command));
        const run = latestExecutedRun(runs);
        const failure = latestRootProviderFailure(run, turnItems);
        if (
          run?.status === "failed" &&
          failure?.class === "usage_limit" &&
          failure.resetAt &&
          Date.parse(failure.resetAt) < cutoff
        ) {
          restoredRecovery =
            restoredRecovery?.runId === run.id && restoredRecovery.resetAt === failure.resetAt
              ? { ...restoredRecovery, autoResume: false }
              : { runId: run.id, resetAt: failure.resetAt, autoResume: false };
        }
      }
    }
    if (toolOverridesChanged) {
      const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
        activeRunsOnly: true,
        pendingRuntimeRequestsOnly: true,
      });
      // Save switches between turns. The session manager applies them on a later turn when background work has finished.
      if (
        projection.runs.some((run) => isBlockingRun(run) || run.status === "queued") ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Tools can change once the chat's current work finishes.",
        });
      }
    }
    if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        {
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
          pendingRuntimeRequestsOnly: true,
        },
      );
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const resetMs = Date.parse(command.limitRecovery.resetAt);
      if (command.limitRecovery.snooze === true && resetMs <= DateTime.toEpochMillis(now)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The reset time has passed. Send your message again.",
        });
      }
      if (thread.settledOverride === "settled") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread is settled. Un-settle it to resume at the reset.",
        });
      }
      if (
        !Number.isFinite(resetMs) ||
        thread.archivedAt !== null ||
        run?.id !== command.limitRecovery.runId ||
        run.providerInstanceId !== thread.providerInstanceId ||
        failure?.class !== "usage_limit" ||
        failure.resetAt !== command.limitRecovery.resetAt ||
        resetMs <= DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The provider limit changed before recovery could be configured.",
        });
      }
    }
    let snoozedUntil: DateTime.Utc | null = null;
    if (command.type === "thread.snooze") {
      // Snooze only moves a chat down and mutes it: a running turn, a queued
      // message or a question waiting on the user does not block it.
      const parsedSnoozedUntil = DateTime.make(command.snoozedUntil);
      if (
        Option.isNone(parsedSnoozedUntil) ||
        DateTime.toEpochMillis(parsedSnoozedUntil.value) <= DateTime.toEpochMillis(now)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future.`,
        });
      }
      snoozedUntil = parsedSnoozedUntil.value;
    }
    let markUnreadVisitedAt: DateTime.Utc | null = null;
    if (command.type === "thread.mark-unread") {
      const projection = yield* loadProjectionForCommand(command, ["runs"]);
      // The newest run can still wait in the queue or be at work.
      const latestRunCompletedAt = projection.runs.reduce<DateTime.Utc | null>(
        (latest, { completedAt }) =>
          completedAt && (latest === null || DateTime.isGreaterThan(completedAt, latest))
            ? completedAt
            : latest,
        null,
      );
      if (latestRunCompletedAt === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has no completed run to mark unread.`,
        });
      }
      markUnreadVisitedAt = DateTime.subtract(latestRunCompletedAt, { milliseconds: 1 });
    }
    const prepared =
      changingSelection &&
      !agentChange &&
      providerSwitchPlan !== null &&
      (thread.pendingAccountMove !== undefined ||
        providerSwitchPlan.instanceChanged ||
        !modelSelectionsEqual(thread.modelSelection, command.modelSelection))
        ? yield* accountMoves
            .prepare(
              { thread, runs: selectionRuns },
              command.commandId,
              command.modelSelection,
              providerSwitchPlan,
              now,
              {
                force: command.switchNow !== undefined && accountMoveBoundary === undefined,
                ...(accountMoveBoundary === undefined ? {} : { boundary: accountMoveBoundary }),
              },
            )
            .pipe(
              Effect.mapError((cause) =>
                cause._tag === "AccountMoveUnavailableError" ||
                cause._tag === "ThreadManagementProviderInstanceDisabledError"
                  ? cause
                  : new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            )
        : undefined;
    if (prepared?.deferred !== undefined) {
      if (
        prepared.deferred.requestId === thread.pendingAccountMove?.requestId &&
        prepared.deferred.sourceRunId === thread.pendingAccountMove.sourceRunId &&
        prepared.deferred.waitingForCommand === thread.pendingAccountMove.waitingForCommand &&
        prepared.deferred.waitingForAgentWake === thread.pendingAccountMove.waitingForAgentWake
      )
        return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, pendingAccountMove: prepared.deferred, updatedAt: now },
      });
      return;
    }
    const {
      pendingAccountMove: _pendingAccountMove,
      agentSelectionAfterRunId: _previousNotice,
      ...threadWithoutAccountMove
    } = thread;
    const selectionNotice = agentChange
      ? {
          agentSelectionAfterRunId: latestExecutedRun(selectionRuns)?.id ?? null,
          agentSelectionAt: now,
        }
      : {};
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.archive":
          // An archived thread takes no wakes, so its watches end like a settled thread's.
          return {
            ...threadWithoutAccountMove,
            archivedAt: now,
            titleRegeneration: null,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            updatedAt: now,
          };
        case "thread.unarchive":
          // Like the end of a snooze, it starts the settling clock again. Without that, the next
          // sweep settles an old chat a minute after the person brought it back.
          return {
            ...thread,
            archivedAt: null,
            limitRecovery: restoredRecovery,
            lastSnoozeWakeAt: now,
            updatedAt: now,
          };
        case "thread.settle": {
          // Settling is "I'm done with this": it clears a pin the same way it
          // parks the thread (mirrors the v1 decider's settle/pin exclusion).
          // It ends a snooze too, or the chat would sit under Snoozed instead of Settled.
          const wasPinned = thread.pinnedAt != null;
          const wasSnoozed = thread.snoozedUntil != null;
          const alreadySettled =
            thread.settledOverride === "settled" &&
            thread.settledAt !== null &&
            !wasPinned &&
            !wasSnoozed;
          return {
            ...threadWithoutAccountMove,
            settledOverride: "settled",
            settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
            // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
            // The id says that this was somebody's choice, which the setting no longer changes.
            limitRecovery: thread.limitRecovery
              ? {
                  ...thread.limitRecovery,
                  autoResume: false,
                  snooze: false,
                  requestId: command.commandId,
                }
              : thread.limitRecovery,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            updatedAt: alreadySettled ? thread.updatedAt : now,
          };
        }
        case "thread.unsettle": {
          const alreadyPinnedActive = thread.settledOverride === "active";
          return {
            ...thread,
            settledOverride: "active",
            settledAt: null,
            unsettledAt: alreadyPinnedActive
              ? (thread.unsettledAt ?? null)
              : command.unsettledAt === undefined
                ? now
                : command.unsettledAt,
            updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
          };
        }
        case "thread.snooze": {
          const sameWakeTime =
            thread.snoozedUntil != null &&
            snoozedUntil !== null &&
            DateTime.toEpochMillis(thread.snoozedUntil) === DateTime.toEpochMillis(snoozedUntil);
          const existingSnoozedAt = sameWakeTime ? (thread.snoozedAt ?? null) : null;
          return {
            ...thread,
            snoozedUntil,
            limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
            snoozedAt: existingSnoozedAt ?? now,
            updatedAt: existingSnoozedAt === null ? now : thread.updatedAt,
          };
        }
        case "thread.unsnooze": {
          const alreadyAwake = thread.snoozedUntil == null;
          return {
            ...thread,
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyAwake ? thread.updatedAt : now,
          };
        }
        case "thread.auto-settle.set": {
          const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
          return {
            ...thread,
            autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
            updatedAt: unchanged ? thread.updatedAt : now,
          };
        }
        case "thread.pin": {
          // Pinning is a promotion: it clears the parked states rather than
          // silently outranking them — an explicit settle is un-settled and a
          // snooze's return ticket is spent (the thread is on top NOW).
          const alreadyPinned = thread.pinnedAt != null;
          const promotes = thread.settledOverride === "settled" || thread.snoozedUntil != null;
          return {
            ...thread,
            pinnedAt: alreadyPinned ? thread.pinnedAt : now,
            // A fresh pin takes the client's slot in the arranged order; on a
            // re-pin the existing key wins so raced duplicates cannot move a
            // thread the user already placed.
            ...(alreadyPinned || command.orderKey === undefined
              ? {}
              : { pinOrderKey: command.orderKey }),
            settledOverride:
              thread.settledOverride === "settled" ? "active" : thread.settledOverride,
            settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: thread.snoozedUntil == null ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyPinned && !promotes ? thread.updatedAt : now,
          };
        }
        case "thread.unpin": {
          const alreadyUnpinned = thread.pinnedAt == null;
          return {
            ...thread,
            pinnedAt: null,
            // Unpin clears the slot: re-pinning is "pin again", not "restore
            // an ancient position".
            pinOrderKey: null,
            updatedAt: alreadyUnpinned ? thread.updatedAt : now,
          };
        }
        case "thread.pin.reorder": {
          // Idempotent by re-emission (see thread.settle): a duplicate drop on
          // the same slot keeps the existing updatedAt so it projects as a
          // no-op.
          const keyUnchanged = thread.pinOrderKey === command.orderKey;
          return {
            ...thread,
            pinOrderKey: command.orderKey,
            updatedAt: keyUnchanged ? thread.updatedAt : now,
          };
        }
        case "thread.active.reorder": {
          return {
            ...thread,
            activeOrderKey: command.orderKey,
            // Arranging the active list is not thread activity.
            updatedAt: thread.updatedAt,
          };
        }
        case "thread.tool-overrides.set":
          return { ...thread, toolOverrides: command.toolOverrides };
        case "thread.mark-unread":
          return { ...thread, lastVisitedAt: markUnreadVisitedAt };
        case "thread.metadata.update": {
          if (command.appearancePatch !== undefined) {
            const suggestion = command.appearancePatch.suggested;
            if (suggestion) {
              // Recheck inside the thread lock. Do not bump updatedAt, generate
              // activity, or replace a manual choice that arrived during the call.
              const code = detailedPick(suggestion.code);
              if (
                !code ||
                thread.deletedAt ||
                thread.titleRegeneration ||
                thread.title !== suggestion.forTitle ||
                !wantsDetailedLook(thread.appearance)
              )
                return thread;
              return { ...thread, appearance: { ...thread.appearance, titleLook: code } };
            }
            const { appearance, ...rest } = thread;
            const { picture = appearance?.picture, background = appearance?.background } =
              command.appearancePatch;
            return picture || background || appearance?.titleLook
              ? {
                  ...rest,
                  appearance: {
                    ...(appearance?.titleLook ? { titleLook: appearance.titleLook } : {}),
                    ...(picture ? { picture } : {}),
                    ...(background ? { background } : {}),
                  },
                }
              : rest;
          }
          if (command.detectedPicture !== undefined)
            return { ...thread, detectedPicture: command.detectedPicture };
          const { autoModel } = thread;
          if (command.autoModelOutgrown !== undefined)
            // Once per chat, and never over a model someone has chosen since.
            return autoModel?.light === true &&
              autoModel.outgrown === undefined &&
              autoModel.modelSelection.model === thread.modelSelection.model
              ? { ...thread, autoModel: { ...autoModel, outgrown: command.autoModelOutgrown } }
              : thread;
          const previousRecovery =
            thread.limitRecovery?.runId === command.limitRecovery?.runId &&
            thread.limitRecovery?.resetAt === command.limitRecovery?.resetAt
              ? thread.limitRecovery
              : null;
          // A sweep can wait for the thread lock behind a choice made on the banner.
          if (
            previousRecovery &&
            (armedBySetting(command.commandId) || command.commandId.startsWith("limit-moved:")) &&
            (previousRecovery.delegated || !armedBySetting(previousRecovery.requestId))
          )
            return thread;
          const limitRecovery =
            command.limitRecovery === undefined
              ? thread.limitRecovery
              : command.limitRecovery === null
                ? null
                : {
                    ...command.limitRecovery,
                    ...(command.limitRecovery.autoResume === false ||
                    previousRecovery?.delegated === undefined
                      ? {}
                      : { delegated: previousRecovery.delegated }),
                    autoResume:
                      command.limitRecovery.autoResume ?? previousRecovery?.autoResume ?? false,
                    snooze: command.limitRecovery.snooze ?? previousRecovery?.snooze ?? false,
                    // A snooze alone leaves the resume choice (or its default) with its owner.
                    requestId:
                      command.limitRecovery.autoResume !== undefined
                        ? command.commandId
                        : previousRecovery
                          ? previousRecovery.requestId
                          : CommandId.make(`limit-arm:snooze:${command.commandId}`),
                  };
          return {
            ...thread,
            ...(command.accountTipDismissed === true ? { accountTipDismissed: true } : {}),
            ...(command.notificationsMuted === undefined
              ? {}
              : { notificationsMuted: command.notificationsMuted }),
            ...(command.autoModelOutgrownSeen === true && autoModel?.outgrown !== undefined
              ? { autoModel: { ...autoModel, outgrown: { ...autoModel.outgrown, seen: true } } }
              : {}),
            ...(command.autoStart === undefined
              ? {}
              : {
                  ...command.autoStart,
                  providerInstanceId: command.autoStart.modelSelection.instanceId,
                }),
            ...(command.title === undefined
              ? {}
              : {
                  title: command.title,
                  titleGenerated: autoRetitle ? (true as const) : undefined,
                }),
            ...(command.limitRecovery === undefined ? {} : { limitRecovery }),
            ...(command.limitRecovery !== undefined &&
            limitRecovery?.snooze === true &&
            Date.parse(limitRecovery.resetAt) > DateTime.toEpochMillis(now)
              ? {
                  snoozedUntil: DateTime.makeUnsafe(limitRecovery.resetAt),
                  // Recovery changes acknowledge the same stopped run; keep its
                  // metadata timestamp from appearing as a fresh failure wake.
                  snoozedAt: now,
                }
              : command.limitRecovery !== undefined &&
                  thread.limitRecovery?.snooze &&
                  thread.snoozedUntil != null &&
                  DateTime.toEpochMillis(thread.snoozedUntil) ===
                    Date.parse(thread.limitRecovery.resetAt)
                ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
                : {}),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePending === undefined && command.worktreePath === undefined
              ? {}
              : { worktreePending: command.worktreePending ? true : undefined }),
            ...(command.worktreePath === undefined
              ? {}
              : {
                  worktreePath: command.worktreePath,
                  ...(thread.worktreePath !== command.worktreePath
                    ? { detectedPicture: undefined }
                    : {}),
                }),
            ...(command.messagePin === undefined
              ? {}
              : {
                  pinnedMessages: withMessagePin(
                    thread.pinnedMessages ?? [],
                    command.messagePin,
                    now,
                  ),
                }),
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            // regenerateTitle: true arms the in-flight marker; a landing title
            // or an explicit false (generation failed/abandoned) clears it.
            ...(command.regenerateTitle === true
              ? {
                  titleRegeneration: { requestId: command.commandId, startedAt: now },
                  titleRegenerationFailure: undefined,
                }
              : command.regenerateTitle === false || command.title !== undefined
                ? { titleRegeneration: null, titleRegenerationFailure: undefined }
                : {}),
            // Closing a composer suggestion or muting alone does not make a chat active or unread.
            updatedAt:
              (command.accountTipDismissed === true ||
                command.autoModelOutgrownSeen === true ||
                command.notificationsMuted !== undefined) &&
              command.title === undefined &&
              command.branch === undefined &&
              command.worktreePath === undefined &&
              command.messagePin === undefined &&
              command.linkedPullRequest === undefined &&
              command.limitRecovery === undefined &&
              command.regenerateTitle === undefined
                ? thread.updatedAt
                : now,
          };
        }
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request-link.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const links = threadPullRequestsOf(thread);
          const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
          let pullRequests = links;
          if (command.type === "thread.pull-request.link") {
            const undismisses =
              existing?.source === "stack-dismissed" &&
              command.source !== "stack" &&
              command.source !== "stack-dismissed";
            if (existing && !undismisses) return thread;
            const link = existing
              ? { ...existing, source: command.source, url: command.url }
              : {
                  ...key,
                  url: command.url,
                  source: command.source,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                };
            const branch = thread.branchPullRequest;
            const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
            pullRequests = [
              ...(command.source === "manual" &&
              branch &&
              branchKey &&
              visibleThreadPullRequests(links).length === 0 &&
              !threadPullRequestKeysEqual(branchKey, key) &&
              !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
                ? [
                    {
                      ...branchKey,
                      url: branch.url,
                      source: "manual" as const,
                      linkedAt: DateTime.formatIso(now),
                      snapshot: null,
                      stack: null,
                    },
                  ]
                : []),
              ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
              link,
            ];
          } else if (command.type === "thread.pull-request.unlink") {
            if (!existing) return thread;
            const belongsToStack =
              existing.source === "stack" ||
              existing.stack !== null ||
              links.some(
                (link) =>
                  link.host.toLowerCase() === key.host &&
                  link.repository.toLowerCase() === key.repository &&
                  link.stack?.layers.some((layer) => layer.number === key.number),
              );
            pullRequests = belongsToStack
              ? links.map((link) =>
                  link === existing
                    ? {
                        ...withPullRequestWatch(link, undefined),
                        source: "stack-dismissed" as const,
                      }
                    : link,
                )
              : links.filter((link) => link !== existing);
          } else {
            if (!existing) return thread;
            pullRequests = links.map((link) =>
              link === existing
                ? { ...link, snapshot: command.snapshot, stack: command.stack }
                : link,
            );
          }
          return {
            ...thread,
            pullRequests,
            linkedPullRequest:
              thread.linkedPullRequest &&
              pullRequests.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  threadPullRequestKeysEqual(
                    link,
                    legacyThreadPullRequestKey(thread.linkedPullRequest!),
                  ),
              )
                ? thread.linkedPullRequest
                : null,
            updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
          };
        }
        case "thread.pull-request.watch":
        case "thread.pull-request-watch.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const startedAt = DateTime.formatIso(now);
          const linked = threadPullRequestsOf(thread);
          const visible = (link: ThreadPullRequestLink) =>
            link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
          // A watch started on an unlinked (or dismissed) pull request links it in the same step.
          const links =
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.link !== undefined &&
            !linked.some(visible)
              ? [
                  ...linked.filter((link) => !threadPullRequestKeysEqual(link, key)),
                  {
                    ...key,
                    url: command.link.url,
                    source: command.link.source,
                    linkedAt: startedAt,
                    snapshot: null,
                    stack: null,
                  },
                ]
              : linked;
          const existing = links.find(visible);
          if (existing === undefined) return thread;
          const watch =
            command.type === "thread.pull-request-watch.sync"
              ? // Progress read before a stop or restart must not bring the old watch back.
                existing.watch?.startedAt === command.startedAt
                ? (command.watch ?? undefined)
                : existing.watch
              : !command.watching
                ? undefined
                : (existing.watch ??
                  command.resume ?? {
                    startedAt,
                    headSha: null,
                    failedChecks: [],
                    passed: false,
                    passedChecks: [],
                    remarksThrough: startedAt,
                    remarkIds: [],
                    conflicting: false,
                    wakes: 0,
                  });
          if (watch === existing.watch && links === linked) return thread;
          return {
            ...thread,
            pullRequests: links.map((link) =>
              link === existing ? withPullRequestWatch(link, watch) : link,
            ),
            // A user or agent starting or stopping a watch is activity; recorded progress is not.
            updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
          };
        }
        case "thread.pull-request.sync":
          return {
            ...thread,
            branchPullRequest: command.branchPullRequest,
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            updatedAt: thread.updatedAt,
          };
        case "thread.title.regeneration.complete":
          return thread.titleRegeneration?.requestId === command.requestId
            ? {
                ...thread,
                ...(command.title === undefined
                  ? {}
                  : { title: command.title, titleGenerated: true as const }),
                // The suggestion belongs to the accepted title. Merge under the thread lock so
                // picture, color or effect edits made during generation always survive.
                ...(command.titleLook &&
                command.title &&
                command.title.trim() !== thread.title.trim()
                  ? { appearance: { ...thread.appearance, titleLook: command.titleLook } }
                  : {}),
                titleRegeneration: null,
                titleRegenerationFailure: command.failure
                  ? { requestId: command.requestId, message: command.failure }
                  : undefined,
                updatedAt: now,
              }
            : thread;
        case "thread.runtime-mode.set":
          return { ...thread, runtimeMode: command.runtimeMode, updatedAt: now };
        case "thread.interaction-mode.set":
          return { ...thread, interactionMode: command.interactionMode, updatedAt: now };
        case "thread.model-selection.set":
        case "provider.switch": {
          const { agentSelectionAt: _previousPick, ...picked } = threadWithoutAccountMove;
          return {
            ...picked,
            ...selectionNotice,
            providerInstanceId: command.modelSelection.instanceId,
            modelSelection: command.modelSelection,
            ...(prepared?.clearsUsageLimit ||
            (thread.limitRecovery?.delegated !== undefined &&
              !modelSelectionsEqual(thread.modelSelection, command.modelSelection))
              ? {
                  limitRecovery: null,
                  ...(thread.limitRecovery?.snooze &&
                  thread.snoozedUntil != null &&
                  DateTime.toEpochMillis(thread.snoozedUntil) ===
                    Date.parse(thread.limitRecovery.resetAt)
                    ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
                    : {}),
                }
              : {}),
            updatedAt: agentChange ? thread.updatedAt : now,
          };
        }
      }
    })();
    if (
      updatedThread === thread &&
      (command.type === "thread.title.regeneration.complete" ||
        (command.type === "thread.metadata.update" && command.appearancePatch?.suggested))
    )
      return;
    if (
      command.type === "thread.pull-request-link.sync" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      if (updatedThread === thread) return;
      const link = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, normalizeThreadPullRequestKey(command)),
      );
      if (link === undefined) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-link-updated",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: link,
      });
      return;
    }
    const eventType = (() => {
      switch (command.type) {
        case "thread.archive":
          return "thread.archived" as const;
        case "thread.unarchive":
          return "thread.unarchived" as const;
        case "thread.settle":
          return "thread.settled" as const;
        case "thread.unsettle":
          return "thread.unsettled" as const;
        case "thread.snooze":
          return "thread.snoozed" as const;
        case "thread.unsnooze":
          return "thread.unsnoozed" as const;
        case "thread.auto-settle.set":
          return "thread.auto-settle-set" as const;
        case "thread.pin":
          return "thread.pinned" as const;
        case "thread.unpin":
          return "thread.unpinned" as const;
        case "thread.pin.reorder":
          return "thread.pin-reordered" as const;
        case "thread.active.reorder":
          return "thread.active-reordered" as const;
        case "thread.tool-overrides.set":
          return "thread.tool-overrides-updated" as const;
        case "thread.mark-unread":
          return "thread.marked-unread" as const;
        case "thread.metadata.update":
        case "thread.title.regeneration.complete":
          return "thread.metadata-updated" as const;
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request.watch":
        case "thread.pull-request.sync":
          return "thread.pull-request-synced" as const;
        case "thread.runtime-mode.set":
          return "thread.runtime-mode-updated" as const;
        case "thread.interaction-mode.set":
          return "thread.interaction-mode-updated" as const;
        case "thread.model-selection.set":
          return thread.providerInstanceId === command.modelSelection.instanceId
            ? ("thread.model-selection-updated" as const)
            : ("thread.provider-switched" as const);
        case "provider.switch":
          return "thread.provider-switched" as const;
      }
    })();
    const mutation = yield* emit(
      events,
      command,
    )({
      type: eventType,
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });

    if (agentChange) {
      // Record only the next pick and its attribution. No account move, handoff brief,
      // session release or continuation can be started by an agent's edit.
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(AGENT_MODEL_NOTICE_PREFIX + mutation.id),
          type: "system_notice",
          threadId: thread.id,
          message: agentChange.notice,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      // Messages queued on the replaced pick take this one, as they do after an owner's pick.
      // A message's own pick, a steer into the current turn and another account's queue stay
      // as they are; the queue keeps its order and holds, and nothing starts.
      if (agentChange.modelSelection.instanceId === agentChange.expectedSelection.instanceId)
        for (const run of selectionRuns)
          if (
            run.status === "queued" &&
            run.steerWhenLiveRunId === undefined &&
            run.providerInstanceId === agentChange.expectedSelection.instanceId &&
            modelSelectionsEqual(run.modelSelection, agentChange.expectedSelection)
          )
            yield* emit(
              events,
              command,
            )({
              type: "run.updated",
              threadId: thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              cleanup: true,
              occurredAt: now,
              payload: { ...run, modelSelection: agentChange.modelSelection },
            });
      return;
    }

    if (
      command.type === "thread.metadata.update" &&
      (command.appearancePatch ||
        command.detectedPicture !== undefined ||
        command.worktreePath !== undefined)
    ) {
      const keep = new Set(threadPictureAssetIds(updatedThread));
      const removed = threadPictureAssetIds(thread).filter((id) => !keep.has(id));
      if (removed.length)
        yield* Ref.update(effects, (current) => [
          ...current,
          {
            id: `effect:${command.commandId}:attachment.cleanup`,
            commandId: command.commandId,
            threadId: thread.id,
            request: { type: "attachment.cleanup" as const, attachmentIds: removed },
          },
        ]);
    }
    // Only a real title change: re-sending a clipped child title must not replace the
    // subagent's full one.
    if (
      (command.type === "thread.metadata.update" ||
        command.type === "thread.title.regeneration.complete") &&
      updatedThread.title !== thread.title
    ) {
      yield* followDelegatedChildTitle(command, updatedThread, now, events);
    }

    if (command.type === "thread.metadata.update" && command.regenerateTitle === true) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "regenerate",
        }),
      ]);
    }

    if (command.type === "thread.archive") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "subagents"],
        { liveNodesOnly: true, closing: "archive" },
      );
      const emitEvent = emit(events, command);
      const activeRunIds = new Set(
        projection.runs.filter((run) => run.status === "queued").map((run) => run.id),
      );
      for (const run of projection.runs.filter((candidate) => activeRunIds.has(candidate.id))) {
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          // The position stays, so unarchiving brings the user's messages back in order.
          payload: {
            ...run,
            status: "cancelled",
            queuePosition: run.queuePosition ?? run.ordinal,
            completedAt: now,
          },
        });
        yield* closeUnreadNotice(command, events, {
          threadId: command.threadId,
          messageId: run.userMessageId,
        });
      }
      for (const attempt of projection.attempts.filter(
        (candidate) =>
          activeRunIds.has(candidate.runId) &&
          (candidate.status === "pending" || candidate.status === "running"),
      )) {
        const run = projection.runs.find((candidate) => candidate.id === attempt.runId)!;
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: command.threadId,
          runId: attempt.runId,
          nodeId: attempt.rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...attempt, status: "cancelled", completedAt: now },
        });
      }
      for (const node of projection.nodes.filter(
        (candidate) =>
          candidate.runId !== null &&
          activeRunIds.has(candidate.runId) &&
          ["pending", "running", "waiting"].includes(candidate.status),
      )) {
        const run = projection.runs.find((candidate) => candidate.id === node.runId)!;
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: node.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...node, status: "cancelled", completedAt: now },
        });
      }
      yield* disposeAllDelegatedCompletionCohorts({
        command,
        events,
        projection: yield* getDelegatedCohortProjectionWithPendingEvents(
          command.threadId,
          events,
          projection,
        ),
        now,
        cancelQueuedDelivery: false,
        keepUnreadResults: true,
      });
    }

    if (command.type === "thread.unarchive" && thread.archivedAt !== null) {
      yield* restoreArchivedQueue(command, thread.archivedAt, now, events);
    }

    // Settle joins archive here: both mean "done with this
    // thread", so a live provider session must not keep running background
    // work (PR monitors, dev servers, subagent fleets) after any of them
    // lands. The settle guard above already rejects active or blocked runs,
    // so for settle this only ever stops an idle session; commands are
    // decided serially against the projection, so a turn start that
    // re-engages the thread cannot race this detach.
    // The continuation releases the source session after its interrupt settles.
    const move = prepared?.move;
    if (move !== undefined) {
      const cancelled =
        move.source.status === "failed"
          ? undefined
          : yield* dispatchRunInterrupt(
              {
                type: "run.interrupt",
                commandId: command.commandId,
                threadId: command.threadId,
                runId: move.source.id,
                keepHelpers: true,
              },
              events,
              effects,
              true,
              accountMoveBoundary !== undefined,
            );
      for (const event of prepared?.events ?? [])
        yield* emit(events, command)<OrchestrationV2DomainEvent>(event);
      yield* Ref.update(effects, (current) => [...current, move.continuation]);
      return cancelled;
    }
    for (const event of prepared?.events ?? [])
      yield* emit(events, command)<OrchestrationV2DomainEvent>(event);
    if (prepared?.inFlight) return;
    if (changingRuntimeMode) {
      const providerThread = providerContext?.providerThreads.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      );
      const session = providerContext?.providerSessions.find(
        (candidate) => candidate.id === providerThread?.providerSessionId,
      );
      if (
        providerThread &&
        session &&
        session.capabilities.sessions.appliesRuntimeModeChangesImmediately &&
        session.status !== "stopped" &&
        session.status !== "error"
      ) {
        yield* Ref.update(effects, (current) => [
          ...current,
          {
            id: `effect:${command.commandId}:provider-session.runtime-mode.apply`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-session.runtime-mode.apply",
              providerSessionId: session.id,
              providerThreadId: providerThread.id,
              runtimeMode: command.runtimeMode,
              stricter:
                exceededDispatchModeLimit(
                  { ...thread, runtimeMode: command.runtimeMode },
                  thread,
                ) === "runtime",
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
    }
    // Other in-flight selection changes take effect at the next turn boundary.
    const activeRun =
      (providerSwitchPlan?.releaseProviderSessionIds.length ?? 0) > 0 ||
      (changingRuntimeMode && (providerContext?.providerSessions.length ?? 0) > 0)
        ? (yield* loadProjectionForCommand(command, ["runs"], { activeRunsOnly: true })).runs.find(
            (run) =>
              run.status === "preparing" ||
              run.status === "starting" ||
              run.status === "running" ||
              run.status === "waiting",
          )
        : undefined;
    const turnRunning = activeRun !== undefined;
    // Detaching ends a turn that began. A turn that has yet to begin reads the mode again, and
    // one that began may go on in a stricter mode than the one picked, never in a looser one.
    const turnKeepsSession =
      changingRuntimeMode &&
      activeRun !== undefined &&
      (activeRun.status === "preparing" ||
        activeRun.status === "starting" ||
        exceededDispatchModeLimit(thread, { ...thread, runtimeMode: command.runtimeMode }) ===
          "runtime");
    const detachSessionIds = new Set(
      command.type === "thread.archive" || command.type === "thread.settle"
        ? (providerContext?.providerSessions ?? []).map((session) => session.id)
        : command.type === "thread.metadata.update" &&
            command.worktreePath !== undefined &&
            command.worktreePath !== thread.worktreePath
          ? (providerContext?.providerSessions ?? []).map((session) => session.id)
          : changingRuntimeMode
            ? (providerContext?.providerSessions ?? [])
                .filter(
                  (session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession,
                )
                .map((session) => session.id)
            : turnRunning
              ? []
              : (providerSwitchPlan?.releaseProviderSessionIds ?? []),
    );
    // The outgoing model writes a brief for the next send's handoff before its session goes.
    const briefTargetInstanceId =
      (command.type === "thread.model-selection.set" || command.type === "provider.switch") &&
      providerSwitchPlan?.transition.type === "create_with_handoff"
        ? command.modelSelection.instanceId
        : undefined;
    const briefSessionId = providerContext?.providerThreads.find(
      (candidate) => candidate.id === providerContext.thread.activeProviderThreadId,
    )?.providerSessionId;
    if (detachSessionIds.size > 0) {
      const liveSessions = (providerContext?.providerSessions ?? []).filter(
        (session) =>
          detachSessionIds.has(session.id) &&
          session.status !== "stopped" &&
          session.status !== "error",
      );
      if (
        command.type !== "thread.archive" &&
        command.type !== "thread.settle" &&
        !(changingSelection && command.switchNow !== undefined)
      ) {
        for (const session of liveSessions) {
          if (yield* sessionHasBackgroundWork(session, providerContext!.providerThreads)) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Wait for background work or press Stop, then try again.",
            });
          }
        }
      }
      yield* Effect.forEach(
        turnKeepsSession ? [] : liveSessions,
        (session) =>
          Effect.gen(function* () {
            // Delegates auto-settle as soon as the parent receives their result. Keep the
            // copy available until idle expiry, just as when releasing the finished task.
            if (
              origin === "auto-settle" &&
              thread.lineage?.relationshipToParent === "subagent" &&
              !isProviderNativeSubagentThread(thread) &&
              (yield* backgroundCompactions.forFollowUp(session.id, thread.activeProviderThreadId))
            )
              return;
            yield* emit(
              events,
              command,
            )({
              type: "provider-session.detached",
              threadId: command.threadId,
              driver: session.driver,
              providerInstanceId: session.providerInstanceId,
              occurredAt: now,
              payload: {
                providerSessionId: session.id,
                detachedAt: now,
                reason:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : command.type === "thread.metadata.update"
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? RUNTIME_MODE_CHANGED
                          : SELECTION_CHANGED,
              },
            });
            const pendingEffect = {
              id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.detach",
                providerSessionId: session.id,
                detail:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : command.type === "thread.metadata.update"
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? RUNTIME_MODE_CHANGED
                          : SELECTION_CHANGED,
                // Terminal detaches revoke the thread's MCP credentials; other
                // detach reasons keep them so a re-attaching provider process
                // stays authorized.
                ...(command.type === "thread.archive" ? { revokeMcpCredential: true } : {}),
                ...(briefTargetInstanceId !== undefined && session.id === briefSessionId
                  ? { handoffBrief: { targetInstanceId: briefTargetInstanceId } }
                  : {}),
              },
            } satisfies PendingOrchestrationEffectV2;
            yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
          }),
        { concurrency: 1, discard: true },
      );
    }

    if (command.type === "thread.archive") {
      // A session the thread left before, by settling for example, is off its record or recorded as
      // ended there, but can still run its commands, with its tools. So it is told about the archive
      // too, as a delete does.
      const { providerThreads } = yield* loadProjectionForCommand(command, ["providerThreads"]);
      const told = new Set(
        (yield* Ref.get(effects)).flatMap(({ request }) =>
          request.type === "provider-session.detach" ? [request.providerSessionId] : [],
        ),
      );
      const leftSessionIds = new Set(
        providerThreads.flatMap(({ appThreadId, providerSessionId }) =>
          appThreadId === command.threadId &&
          providerSessionId !== null &&
          !told.has(providerSessionId)
            ? [providerSessionId]
            : [],
        ),
      );
      yield* Ref.update(effects, (existing) => [
        ...existing,
        ...Array.from(
          leftSessionIds,
          (providerSessionId) =>
            ({
              id: `effect:${command.commandId}:provider-session.detach:${providerSessionId}`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.detach",
                providerSessionId,
                detail: "Thread archived.",
                revokeMcpCredential: true,
              },
            }) satisfies PendingOrchestrationEffectV2,
        ),
        delegatedTasksStopEffect({ ...command, reason: "Parent thread archived." }),
        {
          id: `effect:${command.commandId}:terminal.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "terminal.cleanup" },
        } satisfies PendingOrchestrationEffectV2,
        {
          id: `effect:${command.commandId}:preview.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "preview.cleanup" },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const dispatchProviderSessionDetach = Effect.fn("orchestrationV2.dispatch.providerSessionDetach")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "provider-session.detach" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        },
      });
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-session.detach:${command.providerSessionId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-session.detach",
          providerSessionId: command.providerSessionId,
          ...(command.reason === undefined ? {} : { detail: command.reason }),
        },
      } satisfies PendingOrchestrationEffectV2;
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    },
  );

  /** Fails when a limited sender's command would touch a thread running above its limit. */
  const refuseAboveDispatchModeLimit = Effect.fn("orchestrationV2.dispatch.refuseAboveModeLimit")(
    function* (
      command: OrchestrationV2ServerCommand,
      threadId: ThreadId,
      modes: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
    ) {
      const limit = yield* DispatchModeLimit;
      const exceeded = limit === undefined ? undefined : exceededDispatchModeLimit(limit, modes);
      if (limit === undefined || exceeded === undefined) return;
      const refusal = {
        threadId,
        mode: exceeded,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
      };
      if (limit.refused !== undefined) yield* Ref.set(limit.refused, refusal);
      return yield* new OrchestratorThreadAboveModeLimitError({
        commandId: command.commandId,
        ...refusal,
      });
    },
  );

  const dispatchThreadFork = Effect.fn("orchestrationV2.dispatch.threadFork")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(
        command.sourceThreadId,
        ["runs", "checkpoints", "providerThreads", "providerTurns", "attempts"],
        { forkSource: command.sourcePoint },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // The source is not under this command's lock, so check the modes this
    // command copies, not an earlier read the source's user could outrun.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);

    if (sourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: NO_FINISHED_ANSWER_TO_FORK,
      });
    }
    if (!isForkableSourceRunStatus(sourceRun.status)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: forkableSourceRunStatusError(sourceRun),
      });
    }
    const sourceProviderThread = providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: sourceProjection.thread.id,
        targetThreadId: command.targetThreadId,
        type: "fork",
      }),
    );
    const { targetThread, transfer } = yield* threadForkService
      .plan({
        sourceProjection,
        sourceRun,
        sourceProviderThread,
        canonicalSourcePoint: contextSourcePointForRun(sourceProjection, sourceRun),
        transferId,
        targetThreadId: command.targetThreadId,
        ...(command.title === undefined ? {} : { title: command.title }),
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        createdAt: now,
      })
      .pipe(mapDispatchError(command));

    yield* emitEvent({
      type: "thread.created",
      threadId: command.targetThreadId,
      providerInstanceId: targetThread.providerInstanceId,
      occurredAt: now,
      payload: targetThread,
    });
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: sourceRun.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const dispatchThreadMergeBack = Effect.fn("orchestrationV2.dispatch.threadMergeBack")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.merge_back" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(
        command.sourceThreadId,
        ["runs", "checkpoints", "providerThreads", "providerTurns", "attempts", "contextTransfers"],
        { forkSource: command.sourcePoint },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // The source is not under this command's lock, so check the modes this
    // command copies, not an earlier read the source's user could outrun.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    const targetProjection = yield* projectionStore
      .getThreadRecords(command.targetThreadId, ["contextTransfers"])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.targetThreadId,
              cause,
            }),
        ),
      );

    if (
      sourceProjection.thread.lineage.relationshipToParent !== "fork" ||
      sourceProjection.thread.lineage.parentThreadId !== command.targetThreadId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} is not a fork of ${command.targetThreadId}.`,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);
    if (sourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: NO_FINISHED_ANSWER_TO_MERGE,
      });
    }
    if (sourceRun.status !== "completed" && sourceRun.status !== "waiting") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Merge-back source run ${sourceRun.id} is ${sourceRun.status}; only provider-finished runs are supported.`,
      });
    }

    const forkTransfer = sourceProjection.contextTransfers.findLast(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.sourceThreadId === command.targetThreadId &&
        transfer.targetThreadId === command.sourceThreadId,
    );
    if (forkTransfer === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No fork transfer exists between ${command.targetThreadId} and ${command.sourceThreadId}.`,
      });
    }

    const merges = targetProjection.contextTransfers.filter(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.sourceThreadId === command.sourceThreadId &&
        transfer.targetThreadId === command.targetThreadId,
    );
    // Two windows give the same merge different command ids. The target may
    // have taken the first one already, even while the second was in flight.
    if (
      merges.some(
        (transfer) =>
          transfer.sourcePoint.runId === sourceRun.id &&
          (transfer.status === "pending" || transfer.status === "consumed"),
      )
    )
      return;

    const sourceProviderThread = providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: command.sourceThreadId,
        targetThreadId: command.targetThreadId,
        type: "merge_back",
      }),
    );
    const transfer: OrchestrationV2ContextTransfer = {
      id: transferId,
      type: "merge_back",
      sourceThreadId: command.sourceThreadId,
      targetThreadId: command.targetThreadId,
      sourcePoint: contextSourcePointForRun(sourceProjection, sourceRun),
      basePoint: forkTransfer.sourcePoint,
      sourceProviderInstanceId: sourceRun.providerInstanceId,
      targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
      targetRunId: null,
      status: "pending",
      resolution: null,
      createdBy: command.createdBy,
      error:
        sourceProviderThread === undefined ? "Source merge-back run has no provider thread." : null,
      createdAt: now,
      updatedAt: now,
      consumedAt: null,
    };

    for (const pendingTransfer of merges) {
      if (pendingTransfer.status !== "pending") continue;
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.targetThreadId,
        providerInstanceId: sourceRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...pendingTransfer,
          status: "superseded",
          error: `Superseded by merge-back transfer ${transferId}.`,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: sourceRun.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const validateSteerInput = (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >,
    text: string,
  ) => {
    const cause = expandedCitationInputError(text);
    return cause === undefined
      ? Effect.void
      : Effect.fail(
          new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
        );
  };

  const dispatchSteerIntoRun = (input: {
    readonly command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "messages"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "subagents"
      | "attempts"
      | "nodes"
      | "thread"
      | "turnItems"
      | "runtimeRequests"
    >;
    readonly modelSelection: ModelSelection;
    readonly targetRunId: OrchestrationV2Run["id"];
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext | undefined;
    readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
    readonly creationSource: OrchestrationV2ConversationMessage["creationSource"];
    readonly scheduledTaskId?: OrchestrationV2ConversationMessage["scheduledTaskId"];
    readonly senderThreadId?: OrchestrationV2ConversationMessage["senderThreadId"];
    readonly notifySenderOnCompletion?: boolean;
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
    readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
    readonly forceRestart: boolean;
  }) =>
    Effect.gen(function* () {
      yield* validateSteerInput(input.command, input.text);
      const targetRun = input.projection.runs.find(
        (candidate) => candidate.id === input.targetRunId,
      );
      if (targetRun === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Target run ${input.targetRunId} was not found.`,
        });
      }
      if (isNativeMaintenanceCommand(input)) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: /^\/compact(?:\s|$)/iu.test(input.text.trim())
            ? "Context compaction must run as a separate turn. Queue it or wait for the active turn to finish."
            : "Signing out must run as a separate turn. Queue it or wait for the active turn to finish.",
        });
      }
      if (isGoalCommand(input)) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause:
            "Goal commands must run as a separate turn. Queue it or wait for the active turn to finish.",
        });
      }
      const targetMessage = input.projection.messages.find(
        (message) => message.id === targetRun.userMessageId,
      );
      if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: /^\/compact(?:\s|$)/iu.test(targetMessage.text.trim())
            ? "Wait for context compaction to finish before steering the thread."
            : "Wait for sign-out to finish before steering the thread.",
        });
      }
      const rootNodeId = targetRun.rootNodeId;
      if (rootNodeId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Target run ${targetRun.id} has no root node.`,
        });
      }
      if (targetRun.status !== "running") {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Target run ${targetRun.id} is ${targetRun.status} and cannot be steered.`,
        });
      }
      if (yield* stopReachedRun(input.command, input.command.threadId, targetRun.id)) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Target run ${targetRun.id} is stopping and cannot be steered.`,
        });
      }
      const providerThread = input.projection.providerThreads.find(
        (candidate) => candidate.id === targetRun.providerThreadId,
      );
      if (providerThread === undefined || providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Provider thread ${targetRun.providerThreadId} has no active provider session for steering.`,
        });
      }
      const providerSessionId = providerThread.providerSessionId;
      const providerTurn = input.projection.providerTurns.find(
        (candidate) =>
          candidate.nodeId === rootNodeId &&
          candidate.runAttemptId === targetRun.activeAttemptId &&
          candidate.status === "running",
      );
      if (providerTurn === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `No running provider turn found for active run ${targetRun.id}.`,
        });
      }
      // An agent's steer cannot answer a native question. Leave user steers and
      // explicit UI promotions alone, and allow retry with the same command id.
      if (
        input.creationSource === "mcp" &&
        (input.command.type === "message.dispatch" || (yield* AgentQueueOwner) !== undefined)
      ) {
        const requestIds = input.projection.runtimeRequests.flatMap((request) =>
          isLiveTurnQuestion(request) && request.providerTurnId === providerTurn.id
            ? [request.id]
            : [],
        );
        if (requestIds.length > 0) {
          return yield* new OrchestratorSteerBlockedByQuestionError({
            commandId: input.command.commandId,
            threadId: input.command.threadId,
            requestIds,
          });
        }
      }
      if (!input.forceRestart && providerTurn.steeringUnavailable !== undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: "This turn can't be steered. Use Send now to interrupt it.",
        });
      }
      const sessionOption = yield* providerSessions.get(providerSessionId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
      if (Option.isNone(sessionOption)) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Provider session ${providerThread.providerSessionId} is not active.`,
        });
      }

      const session = sessionOption.value;
      if (
        input.command.type === "message.dispatch" &&
        input.command.steerExistingOnly === true &&
        (!session.providerSession.capabilities.turns.supportsActiveSteering ||
          session.providerSession.capabilities.turns.activeSteeringInterruptsTools === true ||
          !modelSelectionsEqual(targetRun.modelSelection, input.modelSelection))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: "This run does not support native notice delivery.",
        });
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(input.events, input.command);
      const selectionChanged = !modelSelectionsEqual(
        targetRun.modelSelection,
        input.modelSelection,
      );
      const providerInstanceChanged =
        targetRun.providerInstanceId !== input.modelSelection.instanceId;
      const selectionTransition =
        selectionChanged && !providerInstanceChanged
          ? yield* providerAdapters.get(targetRun.providerInstanceId).pipe(
              Effect.flatMap((adapter) =>
                adapter.planSelectionTransition({
                  current: targetRun.modelSelection,
                  target: input.modelSelection,
                  sessionCapabilities: session.providerSession.capabilities,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestratorProviderAdapterError({
                    commandId: input.command.commandId,
                    providerInstanceId: targetRun.providerInstanceId,
                    cause,
                  }),
              ),
            )
          : null;
      if (selectionTransition?.type === "reject") {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: selectionTransition.reason,
        });
      }
      // The agent's reply ended and only background work (a timer, a command, a subagent) holds
      // its prompt open, e.g. `agy acp` 1.5.15+. A steer then starts new work for the user.
      const agentWasWaiting = providerThread.waitingOnBackgroundWork === true;
      const command = input.command;
      const promoted =
        command.type === "queued-message.promote-to-steer"
          ? input.projection.runs.find((run) => run.id === command.queuedRunId)
          : undefined;
      const appendSteeringMessage = (messageInput: {
        readonly runId: OrchestrationV2Run["id"];
        readonly nodeId: OrchestrationV2ExecutionNode["id"];
        readonly providerTurnId: typeof providerTurn.id | null;
        readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        readonly providerInstanceId: ProviderInstanceId;
        readonly modelSwitch?: OrchestrationV2ModelSwitch | undefined;
      }) =>
        Effect.gen(function* () {
          const message: OrchestrationV2ConversationMessage = {
            createdBy: input.createdBy,
            creationSource: input.creationSource,
            ...(input.notification === undefined ? {} : { notification: input.notification }),
            ...(input.delegatedCompletion === undefined
              ? {}
              : { delegatedCompletion: input.delegatedCompletion }),
            ...(input.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: input.scheduledTaskId }),
            ...threadSendFields(input),
            id: input.messageId,
            threadId: input.command.threadId,
            runId: messageInput.runId,
            nodeId: messageInput.nodeId,
            role: "user",
            text: input.text,
            attachments: input.attachments,
            ...(input.context ? { context: input.context } : {}),
            streaming: false,
            createdAt: promoted?.requestedAt ?? now,
            updatedAt: now,
          };
          const turnItem: OrchestrationV2TurnItem = {
            createdBy: input.createdBy,
            creationSource: input.creationSource,
            ...(input.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: input.scheduledTaskId }),
            ...threadSendFields(input),
            id: idAllocator.derive.userTurnItem({ messageId: input.messageId }),
            threadId: input.command.threadId,
            runId: messageInput.runId,
            nodeId: messageInput.nodeId,
            providerThreadId: messageInput.providerThreadId,
            providerTurnId: messageInput.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: yield* nextTurnItemOrdinal(input.projection),
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: input.messageId,
            inputIntent:
              input.command.type === "queued-message.promote-to-steer"
                ? "promoted_queued_to_steer"
                : "steer",
            ...(agentWasWaiting ? { agentWasWaiting: true as const } : {}),
            text: input.text,
            attachments: input.attachments,
            ...(input.context ? { context: input.context } : {}),
            ...(messageInput.modelSwitch === undefined
              ? {}
              : { modelSwitch: messageInput.modelSwitch }),
          };
          yield* emitEvent({
            type: "message.updated",
            threadId: input.command.threadId,
            runId: messageInput.runId,
            nodeId: messageInput.nodeId,
            providerInstanceId: messageInput.providerInstanceId,
            occurredAt: now,
            payload: message,
          });
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: input.command.threadId,
            runId: messageInput.runId,
            nodeId: messageInput.nodeId,
            providerInstanceId: messageInput.providerInstanceId,
            occurredAt: now,
            payload: notificationTurnItem(turnItem, message, input.projection.subagents),
          });
          return turnItem.ordinal;
        });

      // Native steering saves selection changes for the next turn. A restart
      // applies them to its replacement attempt.
      const steeringPolicy = yield* enforceCommandPolicy(input.command)(
        commandPolicy.decideSteeringExecution({
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          providerInstanceId: targetRun.providerInstanceId,
          capabilities: session.providerSession.capabilities,
          driver: session.providerSession.driver,
          forceRestart: input.forceRestart,
        }),
      );
      const { pendingAccountMove: _pendingMove, ...threadWithoutPendingMove } =
        input.projection.thread;

      if (steeringPolicy === "active_steering") {
        // The steer's selection becomes the saved next-turn choice, even when it
        // matches the running run again. A delegated completion carries the
        // run's selection, not a user choice, so it never replaces the saved one.
        // The saved choice may name another instance, so it moves with the steer.
        const instanceChanged =
          input.projection.thread.providerInstanceId !== input.modelSelection.instanceId;
        if (
          input.delegatedCompletion === undefined &&
          input.notification === undefined &&
          (instanceChanged ||
            !modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection))
        ) {
          yield* emitEvent({
            type: instanceChanged ? "thread.provider-switched" : "thread.model-selection-updated",
            threadId: input.command.threadId,
            providerInstanceId: input.modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...threadWithoutPendingMove,
              providerInstanceId: input.modelSelection.instanceId,
              modelSelection: input.modelSelection,
              updatedAt: now,
            },
          });
        }
        const itemOrdinal = yield* appendSteeringMessage({
          runId: targetRun.id,
          nodeId: rootNodeId,
          providerTurnId: providerTurn.id,
          providerThreadId: providerThread.id,
          providerInstanceId: targetRun.providerInstanceId,
        });
        // A message to a waiting agent starts new work: the working timer counts from it, not from
        // the prompt the wait belonged to. Wakes don't start new work.
        if (
          agentWasWaiting &&
          input.notification === undefined &&
          input.delegatedCompletion === undefined
        ) {
          yield* emitEvent({
            type: "run.updated",
            threadId: input.command.threadId,
            runId: targetRun.id,
            nodeId: rootNodeId,
            providerInstanceId: targetRun.providerInstanceId,
            occurredAt: now,
            payload: runFieldsWrite(targetRun, { workStartedAt: now }),
          });
        }
        const afterRunOrdinal = nextRunOrdinal(input.projection) - 1;
        yield* Ref.update(input.effects, (existing) => [
          ...existing,
          {
            id: `effect:${input.command.commandId}:provider-turn.steer:${providerTurn.id}`,
            commandId: input.command.commandId,
            threadId: input.command.threadId,
            request: {
              type: "provider-turn.steer",
              providerSessionId,
              providerThreadId: providerThread.id,
              providerTurnId: providerTurn.id,
              // Queue timestamps can tie. Remember exactly which messages preceded the steer.
              afterRunOrdinal,
              queuePosition: promoted
                ? (promoted.queuePosition ?? promoted.ordinal)
                : directSteerSlot(afterRunOrdinal, itemOrdinal),
              modelSelection: input.modelSelection,
              messageId: input.messageId,
              ...(input.command.type === "message.dispatch" &&
              input.command.steerExistingOnly === true
                ? { steerExistingOnly: true }
                : {}),
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
        return;
      }

      const currentAttempt = input.projection.attempts.find(
        (candidate) => candidate.id === targetRun.activeAttemptId,
      );
      const currentRootNode = input.projection.nodes.find(
        (candidate) => candidate.id === rootNodeId,
      );
      const attemptOrdinal =
        Math.max(
          0,
          ...input.projection.attempts
            .filter((candidate) => candidate.runId === targetRun.id)
            .map((candidate) => candidate.attemptOrdinal),
        ) + 1;
      const nextAttemptId = idAllocator.derive.runAttempt({
        runId: targetRun.id,
        attemptOrdinal,
      });
      const nextRootNodeId = idAllocator.derive.rootNodeAttempt({
        runId: targetRun.id,
        attemptOrdinal,
      });
      let restartProviderThread = providerThread;
      let restartSessionTransition:
        | {
            readonly type: "replace";
            readonly replacementProviderSessionId: ProviderSessionId;
          }
        | { readonly type: "detach" }
        | null = null;
      let restartHandoff: OrchestrationV2ContextHandoff | null = null;
      let restartTransfer: OrchestrationV2ContextTransfer | null = null;
      const canResumeAcrossInstances =
        providerInstanceChanged &&
        providerThread.nativeThreadRef !== null &&
        (yield* providerSwitchService
          .plan({
            projection: {
              ...input.projection,
              thread: { ...input.projection.thread, modelSelection: targetRun.modelSelection },
            },
            currentInstanceId: targetRun.providerInstanceId,
            targetModelSelection: input.modelSelection,
          })
          .pipe(mapDispatchError(input.command))).transition.type === "restart_and_resume";
      const requiresProviderThreadHandoff =
        (providerInstanceChanged && !canResumeAcrossInstances) ||
        selectionTransition?.type === "create_with_handoff";
      const requiresProviderSessionRestart =
        canResumeAcrossInstances || selectionTransition?.type === "restart_session";
      if (requiresProviderThreadHandoff) {
        const targetAdapter = yield* providerAdapters.get(input.modelSelection.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProviderAdapterError({
                commandId: input.command.commandId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
        );
        const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProviderAdapterError({
                commandId: input.command.commandId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
        );
        yield* enforceCommandPolicy(input.command)(
          commandPolicy.ensureContextHandoff({
            commandId: input.command.commandId,
            threadId: input.command.threadId,
            providerInstanceId: input.modelSelection.instanceId,
            capabilities: targetCapabilities,
            strategy: "full_thread_summary",
          }),
        );
        const existingTargetProviderThread = rootProviderThreadsForProvider(
          input.projection,
          input.modelSelection.instanceId,
        ).find((candidate) => candidate.id !== providerThread.id);
        const targetProviderSessionId =
          existingTargetProviderThread?.providerSessionId ??
          (yield* mapDispatchError(input.command)(
            providerSessionIdFor({
              adapter: targetAdapter,
              providerInstanceId: input.modelSelection.instanceId,
              threadId: input.command.threadId,
            }),
          ));
        const targetProviderThreadBase: OrchestrationV2ProviderThread =
          existingTargetProviderThread === undefined
            ? {
                id: idAllocator.derive.providerThread({
                  driver: targetAdapter.driver,
                  nativeThreadId: `pending:${targetRun.id}:attempt:${attemptOrdinal}`,
                }),
                driver: targetAdapter.driver,
                providerInstanceId: input.modelSelection.instanceId,
                providerSessionId: targetProviderSessionId,
                appThreadId: input.command.threadId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "not_loaded",
                firstRunOrdinal: targetRun.ordinal,
                lastRunOrdinal: targetRun.ordinal,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }
            : {
                ...existingTargetProviderThread,
                providerSessionId: targetProviderSessionId,
                lastRunOrdinal: targetRun.ordinal,
                updatedAt: now,
              };
        const transferId = yield* mapDispatchError(input.command)(
          idAllocator.allocate.contextTransfer({
            sourceThreadId: input.command.threadId,
            targetThreadId: input.command.threadId,
            type: "provider_handoff",
          }),
        );
        const handoffSource = yield* getProjectionWithPendingEvents(
          input.command.threadId,
          input.events,
          "handoff",
        );
        restartHandoff = yield* contextHandoffService
          .prepareProviderHandoff({
            threadId: input.command.threadId,
            targetRunId: targetRun.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: targetProviderThreadBase.id,
            fromProviderInstanceId: targetRun.providerInstanceId,
            toProviderInstanceId: input.modelSelection.instanceId,
            coveredRunOrdinals: { from: 1, to: targetRun.ordinal },
            strategy: "full_thread_summary",
            items: yield* readHandoffItems(
              input.command.threadId,
              [
                null,
                ...new Set(
                  [...conversationRuns(handoffSource.runs), targetRun].map((run) => run.id),
                ),
              ],
              targetProviderThreadBase.nativeThreadRef === null,
            ),
            runs: handoffSource.runs,
            createdAt: now,
          })
          .pipe(mapDispatchError(input.command));
        restartProviderThread = {
          ...targetProviderThreadBase,
          handoffIds: Array.from(
            new Set([...targetProviderThreadBase.handoffIds, restartHandoff.id]),
          ),
        };
        restartTransfer = {
          id: transferId,
          type: "provider_handoff",
          sourceThreadId: input.command.threadId,
          targetThreadId: input.command.threadId,
          sourcePoint: contextSourcePointForRun(handoffSource, targetRun),
          basePoint: null,
          sourceProviderInstanceId: targetRun.providerInstanceId,
          targetProviderInstanceId: input.modelSelection.instanceId,
          targetRunId: targetRun.id,
          status: "consumed",
          resolution: {
            strategy: "portable_context",
            contextHandoffId: restartHandoff.id,
          },
          createdBy: input.createdBy,
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: now,
        };
        restartSessionTransition = { type: "detach" };
      } else if (requiresProviderSessionRestart) {
        const nextProviderSessionId = yield* mapDispatchError(input.command)(
          idAllocator.allocate.providerSession({
            providerInstanceId: input.modelSelection.instanceId,
            threadId: input.command.threadId,
          }),
        );
        restartProviderThread = providerThreadStatusWrite({
          ...providerThread,
          providerInstanceId: input.modelSelection.instanceId,
          providerSessionId: nextProviderSessionId,
          status: "not_loaded",
          updatedAt: now,
        });
        restartSessionTransition = {
          type: "replace",
          replacementProviderSessionId: nextProviderSessionId,
        };
      }
      const resolvedRuntimePolicy = yield* runtimePolicy
        .resolve({ thread: input.projection.thread, modelSelection: input.modelSelection })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: input.command.commandId,
                commandType: input.command.type,
                cause,
              }),
          ),
        );
      const checkpointScope = yield* checkpointService
        .prepareRootRunScope({
          threadId: input.command.threadId,
          runId: targetRun.id,
          rootNodeId: nextRootNodeId,
          providerThreadId: restartProviderThread.id,
          cwd:
            resolvedRuntimePolicy.cwd ??
            input.projection.thread.worktreePath ??
            session.providerSession.cwd,
          createdAt: now,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: input.command.commandId,
                commandType: input.command.type,
                cause,
              }),
          ),
        );
      const ensuredCheckpointScope = yield* checkpointService.ensureScope(checkpointScope).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
      const restartedRun: OrchestrationV2Run = {
        ...targetRun,
        providerInstanceId: input.modelSelection.instanceId,
        modelSelection: input.modelSelection,
        providerThreadId: restartProviderThread.id,
        rootNodeId: nextRootNodeId,
        activeAttemptId: nextAttemptId,
        userMessageId: input.messageId,
        status: "starting",
        contextHandoffId: restartHandoff?.id ?? targetRun.contextHandoffId,
      };
      const nextAttempt: OrchestrationV2RunAttempt = {
        id: nextAttemptId,
        runId: targetRun.id,
        attemptOrdinal,
        rootNodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        providerThreadId: restartProviderThread.id,
        providerTurnId: null,
        reason: "steering_restart",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const nextRootNode: OrchestrationV2ExecutionNode = {
        id: nextRootNodeId,
        threadId: input.command.threadId,
        runId: targetRun.id,
        parentNodeId: null,
        rootNodeId: nextRootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId: restartProviderThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: ensuredCheckpointScope.id,
        startedAt: null,
        completedAt: null,
      };
      if (currentAttempt !== undefined) {
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: input.command.threadId,
          runId: targetRun.id,
          nodeId: rootNodeId,
          providerInstanceId: targetRun.providerInstanceId,
          occurredAt: now,
          payload: { ...currentAttempt, status: "superseded", completedAt: now },
        });
      }
      if (currentRootNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: input.command.threadId,
          runId: targetRun.id,
          nodeId: rootNodeId,
          providerInstanceId: targetRun.providerInstanceId,
          occurredAt: now,
          payload: { ...currentRootNode, status: "interrupted", completedAt: now },
        });
      }
      if (selectionChanged) {
        yield* emitEvent({
          type: providerInstanceChanged
            ? "thread.provider-switched"
            : "thread.model-selection-updated",
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...(modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection)
              ? input.projection.thread
              : threadWithoutPendingMove),
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            updatedAt: now,
          },
        });
      }
      if (requiresProviderThreadHandoff || requiresProviderSessionRestart) {
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: input.command.threadId,
          driver: restartProviderThread.driver,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: restartProviderThread,
        });
      }
      if (restartHandoff !== null) {
        yield* emitEvent({
          type: "context-handoff.updated",
          threadId: input.command.threadId,
          runId: targetRun.id,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: restartHandoff,
        });
      }
      if (restartTransfer !== null) {
        yield* emitEvent({
          type: "context-transfer.created",
          threadId: input.command.threadId,
          runId: targetRun.id,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: restartTransfer,
        });
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartedRun,
      });
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: nextAttempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: nextRootNode,
      });
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: ensuredCheckpointScope,
      });
      // The restart replaces the run's input, so the wake it was running can no longer be
      // settled at its terminal. Its provider turn was running, so the wake already landed.
      yield* acceptDelegatedCompletionDelivery({
        command: input.command,
        events: input.events,
        projection: yield* projectionStore
          .getThreadRecords(input.command.threadId, ["runs", "messages", "subagents"], {
            messageDelivery: { messageId: targetRun.userMessageId },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: input.command.threadId, cause }),
            ),
          ),
        messageId: targetRun.userMessageId,
        now,
      });
      // A secret card stays open while messages reach the working agent, as a question card does:
      // the answer to another card is such a message. Only a restarted attempt closes it, which
      // cannot receive an answer addressed to its old root.
      const { turnItems } = yield* projectionStore
        .getThreadRecords(input.command.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemRunId: targetRun.id,
          turnItemStatuses: ["waiting"],
        })
        .pipe(mapDispatchError(input.command));
      for (const item of turnItems) {
        if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: targetRun.id,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: targetRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...item,
            status: "cancelled",
            secretStatus: "cancelled",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      yield* appendSteeringMessage({
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerTurnId: null,
        providerThreadId: restartProviderThread.id,
        providerInstanceId: input.modelSelection.instanceId,
        // Measured on the pre-restart projection, so the rewritten run is not its own baseline.
        ...(restartHandoff === null
          ? yield* modelSwitchFor(input.command.threadId, input.projection, input.modelSelection)
          : {}),
      });
      const interruptedAttemptId = targetRun.activeAttemptId;
      if (interruptedAttemptId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: input.command.commandId,
          commandType: input.command.type,
          cause: `Active run ${targetRun.id} has no attempt to interrupt.`,
        });
      }
      yield* Ref.update(input.effects, (existing) => [
        ...existing,
        {
          id: `effect:${input.command.commandId}:provider-turn.restart:${providerTurn.id}`,
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          request: {
            type: "provider-turn.restart",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            interruptedAttemptId,
            runId: targetRun.id,
            ...(restartSessionTransition === null
              ? {}
              : { sessionTransition: restartSessionTransition }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    });

  const updateAutomaticProviderRetry = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    run: OrchestrationV2Run,
    status: "started" | "cancelled" | "exhausted",
  ) {
    if (run.automaticProviderRetry?.status !== "scheduled") return;
    const now = yield* DateTime.now;
    const automaticProviderRetry = { ...run.automaticProviderRetry, status, scheduledAt: null };
    const records = yield* projectionStore
      .getThreadRecords(run.threadId, ["turnItems"], {
        turnItemRunIds: [run.id],
        turnItemTypes: ["error"],
      })
      .pipe(mapDispatchError(command));
    yield* emit(
      events,
      command,
    )({
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        ...run,
        // The run that ended last speaks for the chat. After the computer's clock went back,
        // the failure would keep a later time than the retry and stay the task's result.
        ...(run.completedAt && DateTime.isGreaterThan(run.completedAt, now)
          ? { completedAt: now }
          : {}),
        automaticProviderRetry,
      },
    });
    for (const item of records.turnItems) {
      if (item.type !== "error" || item.automaticProviderRetry?.status !== "scheduled") continue;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: run.threadId,
        runId: run.id,
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        occurredAt: now,
        payload: { ...item, automaticProviderRetry, updatedAt: now },
      });
    }
  });

  /**
   * While a turn may write to a chat its owner attached, another person's words wait for the next
   * turn. Once only background work holds the run open they join it as always (which ends what the
   * attachment allows), but never past a linked chat's message that already waits.
   */
  const keepsLinkedPeersOut = Effect.fnUntraced(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "providerThreads">,
    runId: RunId,
  ) {
    const { messages } = yield* projectionStore.getThreadRecords(
      projection.thread.id,
      ["messages"],
      { messageRoles: ["user"], messageRunIds: [runId] },
    );
    if (!attachedLinkTargets(messages, runId).some((chat) => !chat.peerWroteSince)) return false;
    const target = projection.runs.find((run) => run.id === runId);
    if (
      projection.providerThreads.find((thread) => thread.id === target?.providerThreadId)
        ?.waitingOnBackgroundWork !== true
    )
      return true;
    const waiting = projection.runs.filter(
      (run) => run.status === "queued" && run.queueHeld !== true && run.explicitQueue !== true,
    );
    if (waiting.length === 0) return false;
    const { messages: queued } = yield* projectionStore.getThreadRecords(
      projection.thread.id,
      ["messages"],
      { messageRoles: ["user"], messageRunIds: waiting.map((run) => run.id) },
    );
    return queued.some((message) => message.linkedPeer !== undefined);
  });

  // A later send can finish while an earlier follow-up still owns the work
  // that is waking the child. Bind only an unambiguous, still-open owner.
  const backgroundWakeOwner = Effect.fnUntraced(function* (
    child: OrchestrationV2AppThread,
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
  ) {
    const source = command.notification?.source;
    const parentThreadId = child.lineage.parentThreadId;
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      child.lineage.parentEnvironmentId !== undefined ||
      child.forkedFrom?.type !== "node" ||
      parentThreadId === null ||
      command.createdBy !== "agent" ||
      command.scheduledTaskId !== undefined ||
      // Thread sends also use background_task, but their reply belongs to the sender.
      command.threadSendCompletion ||
      (source?.kind !== "command" &&
        source?.kind !== "subagent" &&
        source?.kind !== "background_task")
    )
      return;
    // The dispatch projection can omit the earlier thread that owns the work.
    const { providerThreads } = yield* projectionStore.getThreadRecords(child.id, [
      "providerThreads",
    ]);
    const runIds = providerThreads.flatMap((thread) =>
      (thread.pendingBackgroundTasks ?? []).flatMap((task) => {
        if (!task.runId || task.kind === "monitor" || !backgroundWorkTaskHoldsCompletion(task))
          return [];
        if (source.kind !== "background_task" && source.kind !== task.kind) return [];
        if (
          source.kind === "subagent" &&
          source.childThreadId !== undefined &&
          task.kind === "subagent" &&
          source.childThreadId !== task.childThreadId
        )
          return [];
        return [task.runId];
      }),
    );
    if (!runIds.length) return;
    const { runs } = yield* projectionStore.getThreadRecords(child.id, ["runs"], { runIds });
    const subagentIds = runs.flatMap((run) => (run.delegatedTaskId ? [run.delegatedTaskId] : []));
    if (!subagentIds.length) return;
    const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentIds,
    });
    const owners = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.remote === undefined &&
        task.childThreadId === child.id &&
        !isTerminalDelegatedTaskStatus(task.status),
    );
    return owners.length === 1 ? owners[0]?.id : undefined;
  });

  /** Whether `message` tells of a subagent's question nobody can answer any more. */
  const tellsOfEndedQuestion = Effect.fnUntraced(function* (
    message: Parameters<typeof delegatedTaskQuestionOf>[0],
  ) {
    const question = delegatedTaskQuestionOf(message);
    if (question === undefined) return false;
    const request = yield* projectionStore.getRuntimeRequest(
      question.childThreadId,
      question.requestId,
    );
    return request !== undefined && request.status !== "pending";
  });

  type UnreadWake = { readonly host: OrchestrationV2Run; readonly requestedAt: DateTime.Utc };

  const dispatchMessage = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: {
      /** The server writes it for an answer the user just gave to a question card. */
      readonly answeredByUser?: boolean;
      readonly answerToRunId?: RunId | undefined;
      /** A fresh delivery of a report that its last host left unread. */
      readonly unreadWake?: UnreadWake;
    },
  ) =>
    Effect.gen(function* () {
      let projection = yield* getProjectionWithPendingEvents(command.threadId, events, command);
      if (isOverviewContinuationDispatch(command)) {
        const retrySource = projection.runs.find(
          (run) => run.id === command.providerRetryContinuationOfRunId,
        );
        if (retrySource !== undefined)
          yield* updateAutomaticProviderRetry(command, events, retrySource, "cancelled");
        return;
      }
      const unread = command.unreadSteer;
      const host =
        unread === undefined ? undefined : projection.runs.find((run) => run.id === unread.runId);
      if (
        unread &&
        (!host ||
          isBlockingRun(host) ||
          !projection.messages.some(
            (message) => message.id === command.messageId && message.runId === host.id,
          ) ||
          projection.thread.deletedAt !== null ||
          projection.thread.archivedAt !== null ||
          // News comes back from a stopped turn only when Send now keeps the queue going.
          (command.notification === undefined &&
            (yield* stopReachedRun(command, command.threadId, unread.runId))))
      ) {
        const item = yield* projectionStore
          .getTurnItem({
            threadId: command.threadId,
            itemId: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
          })
          .pipe(mapDispatchError(command));
        if (
          item?.type === "user_message" &&
          item.runId === unread.runId &&
          (item.status === "completed" || item.status === "pending") &&
          steerRecovery(item, { stopped: true }) === "cancel" &&
          (yield* stopReachedRun(command, command.threadId, unread.runId))
        ) {
          const now = yield* DateTime.now;
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: unread.runId,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
          });
          return;
        }
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
      const linkedPeer = command.linkedPeer;
      const linkedWait =
        linkedPeer !== undefined &&
        (linkedPeer.held === true ||
          linkedPeer.quiet === true ||
          quietLinkTarget(projection.thread, linkedPeer.linkId) ||
          (yield* projectionStore
            .getThreadRecords(command.threadId, ["runtimeRequests"], {
              pendingRuntimeRequestsOnly: true,
            })
            .pipe(mapDispatchError(command))).runtimeRequests.length > 0);
      if (command.declinedSteerTurnId !== undefined) {
        const turn = projection.providerTurns.find(
          (turn) =>
            turn.id === command.declinedSteerTurnId &&
            turn.status === "running" &&
            turn.steeringUnavailable === undefined,
        );
        if (turn !== undefined) {
          yield* emit(
            events,
            command,
          )({
            type: "provider-turn.updated",
            threadId: command.threadId,
            nodeId: turn.nodeId,
            occurredAt: yield* DateTime.now,
            payload: { ...turn, steeringUnavailable: true },
          });
        }
      }
      const scheduledProviderRetries = projection.runs.filter(
        (run) => run.automaticProviderRetry?.status === "scheduled",
      );
      const retrySource =
        command.providerRetryContinuationOfRunId === undefined
          ? undefined
          : projection.runs.find((run) => run.id === command.providerRetryContinuationOfRunId);
      const continuedProviderRetry =
        retrySource?.automaticProviderRetry === undefined
          ? {}
          : {
              providerRetryContinuationOfRunId: retrySource.id,
              automaticProviderRetry: startedProviderRetry(
                retrySource.automaticProviderRetry,
                yield* DateTime.now,
              ),
            };
      // Only with proof that nothing was sent may the same prompt go out again. A start that
      // failed on the way is no proof: some agents answer before their adapter reports a turn.
      // Such a retry carries the request with a warning instead (`uncertainRequest`).
      const unsentPrompt = (run: OrchestrationV2Run) =>
        (run.startedAt === null ||
          projection.attempts.some(
            (attempt) =>
              attempt.id === run.activeAttemptId && attempt.providerStartRequested === false,
          )) &&
        neverReachedProvider(run, projection.attempts, projection.providerTurns);
      const cannotGoOn = (run: OrchestrationV2Run) => {
        const providerThread = projection.providerThreads.find(
          (thread) => thread.id === run.providerThreadId,
        );
        return (
          run.status === "rolled_back" ||
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          projection.thread.settledOverride === "settled" ||
          !modelSelectionsEqual(projection.thread.modelSelection, run.modelSelection) ||
          // A question answered with a message stays open meanwhile, however long that takes.
          projection.runtimeRequests.some(
            (request) =>
              request.status === "pending" && request.responseCapability.type !== "message",
          ) ||
          !providerThread ||
          (providerThread.nativeThreadRef?.strength !== "strong" &&
            !(providerThread.nativeThreadRef === null && unsentPrompt(run))) ||
          providerThread.status === "error" ||
          providerThread.status === "closed" ||
          providerThread.status === "archived"
        );
      };
      const cardAnswer = isCardAnswer({
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        id: command.messageId,
      });
      // An answer belongs to the interrupted request. Like a notice, it waits
      // behind the network retry. A new prompt from the owner still takes over.
      const retryAhead =
        command.providerRetryContinuationOfRunId === undefined &&
        command.restartContinuationOfRunId === undefined &&
        (command.scheduledTaskId !== undefined ||
          (command.dispatchMode.type === "queue_after_active" &&
            (cardAnswer ||
              command.notification !== undefined ||
              command.delegatedCompletion !== undefined)))
          ? scheduledProviderRetries.findLast(
              (run) =>
                (!cardAnswer || run.automaticProviderRetry?.networkDeadline !== undefined) &&
                !cannotGoOn(run),
            )
          : undefined;
      let restoredRetryHold: OrchestrationV2Run | undefined;
      if (command.providerRetryContinuationOfRunId !== undefined) {
        const now = yield* DateTime.now;
        const retry = retrySource?.automaticProviderRetry;
        const providerStartRequested = projection.attempts.find(
          (attempt) => attempt.id === retrySource?.activeAttemptId,
        )?.providerStartRequested;
        const recoveredBeforeProviderStart =
          providerStartRequested !== true &&
          retrySource?.status === "cancelled" &&
          (retrySource.startedAt === null || providerStartRequested === false) &&
          !projection.providerTurns.some(
            (turn) => turn.runAttemptId === retrySource.activeAttemptId,
          ) &&
          retrySource.providerRetryContinuationOfRunId !== undefined;
        const ownsRetry = recoveredBeforeProviderStart
          ? !projection.runs.some(
              (run) =>
                run.id !== retrySource.id &&
                run.status !== "queued" &&
                runRanAfter(run, retrySource),
            )
          : latestExecutedRun(projection.runs)?.id === retrySource?.id;
        if (
          (retrySource?.status !== "failed" && !recoveredBeforeProviderStart) ||
          retry?.status !== "scheduled" ||
          retry.scheduledAt === null ||
          !isProviderRetryDue(retry.scheduledAt, now) ||
          !ownsRetry ||
          cannotGoOn(retrySource) ||
          !modelSelectionsEqual(
            command.modelSelection ?? projection.thread.modelSelection,
            retrySource.modelSelection,
          ) ||
          command.dispatchMode.type !== "start_immediately" ||
          (yield* stopReachedRun(command, command.threadId, retrySource.id))
        ) {
          if (retrySource !== undefined)
            yield* updateAutomaticProviderRetry(command, events, retrySource, "cancelled");
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
          return;
        }
        yield* updateAutomaticProviderRetry(command, events, retrySource, "started");
      } else if (retryAhead === undefined) {
        // A superseding prompt belongs behind any steer the retry would have carried.
        for (const run of scheduledProviderRetries) {
          yield* updateAutomaticProviderRetry(command, events, run, "cancelled");
        }
        if (!unread && scheduledProviderRetries.length > 0) {
          const before = (yield* Ref.get(events)).length;
          for (const run of scheduledProviderRetries) {
            yield* requeueUnreadSteers(command.threadId, run.id, false, { events, effects });
          }
          for (const event of (yield* Ref.get(events)).slice(before)) {
            if (event.type === "run.created" && event.payload.queueHeld)
              restoredRetryHold = event.payload;
          }
        }
      }
      if (scheduledProviderRetries.length > 0) {
        projection = yield* getProjectionWithPendingEvents(command.threadId, events, command);
      }
      let promptRecoveryOfRunId: RunId | undefined =
        retrySource && unsentPrompt(retrySource)
          ? (retrySource.promptRecoveryOfRunId ?? retrySource.id)
          : undefined;
      if (command.continueWorkOfRunId !== undefined) {
        const source = projection.runs.find((run) => run.id === command.continueWorkOfRunId);
        if (projection.runs.some(isBlockingRun) || source?.status === "rolled_back") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              source?.status === "rolled_back"
                ? "That turn was undone."
                : "This chat is already continuing.",
          });
        }
      }
      if (command.manualContinuationOfRunId !== undefined) {
        const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
        const limited = latestRootProviderFailure(source ?? null, projection.turnItems);
        if (
          command.dispatchMode.type !== "start_immediately" ||
          source === undefined ||
          (source.status !== "interrupted" &&
            !(source.status === "failed" && limited?.class === "usage_limit")) ||
          latestExecutedRun(projection.runs)?.id !== source.id ||
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          projection.runtimeRequests.some((request) => request.status === "pending")
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "This thread can no longer be resumed from that run.",
          });
        }
        if (
          latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId)
            ?.promptDropped
        ) {
          const steered = projection.attempts.some(
            (attempt) =>
              attempt.id === source.activeAttemptId && attempt.reason === "steering_restart",
          );
          promptRecoveryOfRunId = steered ? source.id : (source.promptRecoveryOfRunId ?? source.id);
        }
      }
      // Sending a retry's prompt again carries what that retry carried, unless a steer replaced it.
      const recovered = projection.runs.find((run) => run.id === promptRecoveryOfRunId);
      const carriesRequestOfRunId =
        command.carriesRequestOfRunId ??
        (projection.attempts.some(
          (attempt) =>
            attempt.id === recovered?.activeAttemptId && attempt.reason === "steering_restart",
        )
          ? undefined
          : recovered?.carriesRequestOfRunId);
      const repeatedPrompt = {
        ...(promptRecoveryOfRunId === undefined ? {} : { promptRecoveryOfRunId }),
        ...(carriesRequestOfRunId === undefined ? {} : { carriesRequestOfRunId }),
      };
      if (command.usageLimitContinuationOfRunId !== undefined) {
        const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
        const failure = latestRootProviderFailure(run, projection.turnItems);
        const recovery = projection.thread.limitRecovery;
        const now = yield* DateTime.now;
        if (
          run?.id !== command.usageLimitContinuationOfRunId ||
          failure?.class !== "usage_limit" ||
          threadShellFromProjection(projection).lastErrorClass !== "usage_limit" ||
          !recovery?.autoResume ||
          recovery.requestId !== command.usageLimitRecoveryRequestId ||
          recovery.runId !== run.id ||
          recovery.resetAt !== failure.resetAt ||
          Date.parse(recovery.resetAt) > DateTime.toEpochMillis(now) ||
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          projection.thread.settledOverride === "settled" ||
          projection.thread.providerInstanceId !== run.providerInstanceId ||
          (recovery.delegated !== undefined &&
            (!modelSelectionsEqual(projection.thread.modelSelection, run.modelSelection) ||
              projection.thread.pendingAccountMove !== undefined ||
              projection.runs.some((other) => overtakesLimitedRun(other, run)) ||
              (yield* stopReachedRun(command, command.threadId, run.id)))) ||
          // As when arming this wait, a subagent's async card can stay open while it works.
          projection.runtimeRequests.some(
            (request) =>
              request.status === "pending" &&
              (recovery.delegated === undefined ||
                request.kind !== "user_input" ||
                request.responseCapability.type !== "message"),
          )
        ) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
          return;
        }
        if (recovery.delegated !== undefined) {
          const parentId = yield* appOwnedSubagentParentThreadId(command.threadId).pipe(
            mapDispatchError(command),
          );
          if (parentId !== undefined) {
            const { subagents } = yield* projectionStore
              .getThreadRecords(parentId, ["subagents"], {
                subagentChildThreadId: command.threadId,
              })
              .pipe(mapDispatchError(command));
            if (
              !subagents.some(
                (task) =>
                  task.usageLimitPause !== undefined &&
                  !task.cancellationRequested &&
                  task.completionDelivery?.state !== "disposed",
              )
            ) {
              yield* emit(
                events,
                command,
              )({
                type: "thread.metadata-updated",
                threadId: command.threadId,
                occurredAt: now,
                payload: { ...projection.thread, limitRecovery: null },
              });
              return;
            }
          }
          command = { ...command, modelSelection: run.modelSelection };
          // Resume with the answer itself if it is next. The model needs it before doing
          // any more work. Retire the queue entry in the same commit as its new turn.
          const next = queuedRunsInDeliveryOrder(projection)[0];
          if (
            next?.userMessageId.startsWith("async-answer:") &&
            !next.queueHeld &&
            next.delegatedTaskId === run.delegatedTaskId &&
            next.providerInstanceId === run.providerInstanceId
          ) {
            const answer = projection.messages.find((message) => message.id === next.userMessageId);
            if (answer && isCardAnswer(answer)) {
              yield* emitQueuedRunCancellation({ command, events, projection, run: next, now });
              command = {
                ...command,
                messageId: answer.id,
                text: answer.text,
                attachments: answer.attachments,
              };
            }
          }
        }
      }

      const accountMove =
        command.restartContinuationOfRunId === undefined
          ? undefined
          : yield* EffectOutbox.pendingAccountMove(
              effectOutbox,
              command.restartContinuationOfRunId,
            ).pipe(mapDispatchError(command));
      if (command.restartContinuationOfRunId !== undefined) {
        const source = projection.runs.find((run) => run.id === command.restartContinuationOfRunId);
        const latest = latestExecutedRun(projection.runs);
        const now = yield* DateTime.now;
        if (
          !source ||
          (accountMove === undefined
            ? !isRestartContinuationSource(source, projection.providerTurns)
            : !EffectOutbox.isAccountMoveContinuationSource(source, accountMove)) ||
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          (accountMove === undefined &&
            (projection.thread.providerInstanceId !== source.providerInstanceId ||
              projection.thread.settledOverride === "settled")) ||
          (latest !== null && latest.id !== source.id && runRanAfter(latest, source)) ||
          (yield* stopReachedRun(command, command.threadId, source.id))
        ) {
          // Preserve the current row so stale automatic deliveries receive an
          // accepted receipt without changing work or repeatedly retrying.
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
          return;
        }
      }

      // The thread lock orders selection commands and continuation admission.
      if (accountMove && command.notification) {
        const target = projection.thread.modelSelection;
        const name =
          target.instanceId === accountMove.modelSelection.instanceId
            ? accountMove.accountName
            : yield* accountMoves.displayName(target.instanceId);
        command = {
          ...command,
          modelSelection: target,
          notification: { ...command.notification, summary: `Continued on ${name}` },
        };
      }
      const delegatedLimitContinuation =
        command.usageLimitContinuationOfRunId !== undefined &&
        projection.thread.limitRecovery?.delegated !== undefined
          ? { delegatedLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }
          : {};
      const continuationSource =
        command.restartContinuationOfRunId ??
        command.providerRetryContinuationOfRunId ??
        delegatedLimitContinuation.delegatedLimitContinuationOfRunId;
      // A card answer can start a turn of its own. The task that asked the question
      // owns that turn too, even after a different follow-up started in the same chat.
      const taskSource =
        continuationSource ??
        (projection.thread.lineage.relationshipToParent === "subagent"
          ? options?.answerToRunId
          : undefined);
      const continuedTaskId =
        taskSource !== undefined
          ? (
              projection.runs.find((run) => run.id === taskSource) ??
              (yield* projectionStore
                .getThreadRecords(command.threadId, ["runs"], { runIds: [taskSource] })
                .pipe(mapDispatchError(command))).runs[0]
            )?.delegatedTaskId
          : command.notification === undefined
            ? undefined
            : yield* backgroundWakeOwner(projection.thread, command).pipe(
                mapDispatchError(command),
              );

      const wasSettled = projection.thread.settledOverride === "settled";
      if (linkedPeer === undefined && projection.thread.settledOverride !== null) {
        const now = yield* DateTime.now;
        const thread: OrchestrationV2AppThread = {
          ...projection.thread,
          settledOverride: null,
          settledAt: null,
          unsettledAt:
            projection.thread.settledOverride === "active"
              ? (projection.thread.unsettledAt ?? null)
              : now,
          updatedAt: now,
        };
        const event = yield* emit(
          events,
          command,
        )({
          type: "thread.unsettled",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
        projection = applyToProjection(projection, event);
      }
      // Only the user's own message or answer brings an archived or snoozed chat back. Automatic
      // wakes (monitors, subagents, links, restarts, limit resumes written by the
      // server for the user) run while it stays snoozed and muted.
      const sentByUser =
        command.createdBy === "user" &&
        (command.creationSource !== "server" || options?.answeredByUser === true) &&
        linkedPeer === undefined &&
        command.scheduledTaskId === undefined;
      const archivedAt = projection.thread.archivedAt;
      if (sentByUser && archivedAt !== null && projection.thread.deletedAt === null) {
        // An archived chat starts nothing from its queue and takes no subagent results.
        const now = yield* DateTime.now;
        const event = yield* emit(
          events,
          command,
        )({
          type: "thread.unarchived",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: { ...projection.thread, archivedAt: null, updatedAt: now },
        });
        projection = applyToProjection(projection, event);
        yield* restoreArchivedQueue(command, archivedAt, now, events);
      }
      if (sentByUser && projection.thread.snoozedUntil != null) {
        const now = yield* DateTime.now;
        const thread: OrchestrationV2AppThread = {
          ...projection.thread,
          snoozedUntil: null,
          snoozedAt: null,
          updatedAt: now,
        };
        const event = yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
        projection = applyToProjection(projection, event);
      }
      const userMessages = projection.messages.filter((message) => message.role === "user");
      const onlyMaintenanceHistory =
        userMessages.length > 0 && userMessages.every(isNativeMaintenanceCommand);
      // "Edit from here" on the first message left nothing the title could still be about.
      const startsOver =
        command.titleSeed !== undefined &&
        command.createdBy === "user" &&
        !projection.runs.some((run) => run.status !== "rolled_back") &&
        (yield* hasOnlyRolledBackRuns(command, projection.thread));
      if (
        !isNativeMaintenanceCommand(command) &&
        // A thread named before its first message (for example by an agent's launch) keeps that
        // name instead of a title generated from a terse prompt such as "work on this".
        (startsOver ||
          (command.titleSeed !== undefined &&
            !(yield* projectionStore
              .hasMessages(command.threadId)
              .pipe(mapDispatchError(command))) &&
            !hasTitleSetBeforeFirstMessage(projection.thread, command.titleSeed)) ||
          (command.createdBy === "user" && onlyMaintenanceHistory))
      ) {
        const now = yield* DateTime.now;
        const seed = startsOver ? undefined : command.titleSeed;
        const thread: OrchestrationV2AppThread = {
          ...projection.thread,
          ...(seed !== undefined && seed !== projection.thread.title
            ? { title: seed, titleGenerated: true as const }
            : {}),
          titleRegeneration: { requestId: command.commandId, startedAt: now },
          updatedAt: now,
        };
        const event = yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
            type: "initial",
            messageId: command.messageId,
          }),
        ]);
        projection = applyToProjection(projection, event);
      }
      const pendingSelection = projection.thread.pendingAccountMove?.modelSelection;
      const modelSelection =
        command.modelSelection === undefined ||
        (pendingSelection !== undefined &&
          modelSelectionsEqual(command.modelSelection, pendingSelection))
          ? projection.thread.modelSelection
          : command.modelSelection;
      const supersedesPendingAccountMove =
        !unread &&
        pendingSelection !== undefined &&
        command.createdBy === "user" &&
        command.scheduledTaskId === undefined &&
        !modelSelectionsEqual(projection.thread.modelSelection, modelSelection);
      if ((yield* ProjectAdmissionCommandId) === command.commandId) {
        yield* assertProviderInstanceEnabled(
          yield* serverSettings.getProviderPolicy.pipe(Effect.orDie),
          {
            projectId: projection.thread.projectId,
            instanceId: modelSelection.instanceId,
          },
        );
      }
      const scheduledAuto =
        command.scheduledTaskId !== undefined && command.deliveryIntent === "auto";
      const mcpNonRestartSteer =
        command.createdBy === "agent" &&
        command.creationSource === "mcp" &&
        command.explicitQueue !== true &&
        command.notification === undefined &&
        command.delegatedCompletion === undefined &&
        command.linkedPeer === undefined;
      const mcpAuto = mcpNonRestartSteer && command.deliveryIntent === "auto";
      // These sends should steer when the active turn becomes available.
      const activeBeforeLive =
        scheduledAuto ||
        mcpAuto ||
        (cardAnswer && command.dispatchMode.type === "queue_after_active") ||
        (command.createdBy === "user" &&
          command.creationSource === "mobile" &&
          command.deliveryIntent === "auto")
          ? projection.runs.findLast(
              (run) =>
                run.status === "preparing" ||
                run.status === "starting" ||
                (run.status === "running" &&
                  !projection.providerTurns.some(
                    (turn) =>
                      turn.runAttemptId === run.activeAttemptId && turn.status === "running",
                  )),
            )
          : undefined;
      let dispatchMode = linkedWait
        ? { type: "queue_after_active" as const }
        : resolveMessageDispatchIntent(
            projection,
            command.dispatchMode,
            activeBeforeLive ? "steer" : command.deliveryIntent,
          );
      if (dispatchMode.type === "steer_active") {
        const targetRunId = dispatchMode.targetRunId;
        const target = projection.runs.find((run) => run.id === targetRunId);
        const turn = latestProviderTurnForAttempt(
          projection.providerTurns.filter((candidate) => candidate.nodeId === target?.rootNodeId),
          target?.activeAttemptId,
        );
        // The client may still show a running turn while its completion is being
        // projected. Preserve the submission as a new turn when steering is too late.
        if (
          target !== undefined &&
          (target.status === "completed" ||
            ((target.status === "running" || target.status === "waiting") &&
              turn !== undefined &&
              turn.status === "completed"))
        ) {
          dispatchMode = { type: "start_immediately" };
        }
      }
      // A client can still show Steer while its Stop is landing. What the user sends then
      // waits for the turn to end instead of being refused.
      if (
        (command.deliveryIntent === "auto" ||
          cardAnswer ||
          (command.createdBy === "user" && command.deliveryIntent !== undefined)) &&
        (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
        (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
      ) {
        dispatchMode = { type: "queue_after_active" };
      }
      if (
        linkedPeer !== undefined &&
        dispatchMode.type === "steer_active" &&
        (yield* keepsLinkedPeersOut(projection, dispatchMode.targetRunId).pipe(
          mapDispatchError(command),
        ))
      ) {
        dispatchMode = { type: "queue_after_active" };
      }
      // Agents' and server wakes' steady steers can keep one turn running for good. Once a
      // queued turn has waited this long, automatic sends line up behind it instead. The agent's
      // own background notes ask for nothing, so nothing waits for them.
      const hasStarvedQueuedTurn = Effect.gen(function* () {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const waitedLong = projection.runs.filter(
          (run) =>
            run.status === "queued" &&
            run.queueHeld !== true &&
            run.steerWhenLiveRunId === undefined &&
            now - DateTime.toEpochMillis(run.requestedAt) >= QUEUED_TURN_STEER_WINDOW_MS,
        );
        if (waitedLong.length === 0) return false;
        const { messages } = yield* projectionStore
          .getThreadRecords(command.threadId, ["messages"], {
            messageIds: waitedLong.map((run) => run.userMessageId),
          })
          .pipe(mapDispatchError(command));
        // A linked chat's message on a settled or paused link waits for the user, not for a turn.
        return messages.some(
          ({ creationSource, linkedPeer: peer }) =>
            creationSource !== "provider" &&
            peer?.quiet !== true &&
            (peer === undefined || !quietLinkTarget(projection.thread, peer.linkId)),
        );
      });
      // Keep each sender's automatic messages in order behind e.g. /compact.
      // Explicitly queued turns leave the sender free to steer.
      // Pending steer-when-live messages for this same active run keep arrival order
      // so multiple incoming messages promote into the live turn in exact sequence.
      let deferBehindPendingSteer = false;
      if (
        command.createdBy === "agent" &&
        (command.deliveryIntent === "auto" || mcpNonRestartSteer) &&
        (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
      ) {
        const targetRunId = dispatchMode.targetRunId;
        const targetRun = projection.runs.find((run) => run.id === targetRunId);
        const queuedRuns = projection.runs.filter(
          (run) => run.status === "queued" && run.queueHeld !== true && run.explicitQueue !== true,
        );
        const queuedTurnStarved =
          command.deliveryIntent === "auto" && (yield* hasStarvedQueuedTurn);
        if (queuedTurnStarved) {
          dispatchMode = { type: "queue_after_active" };
        } else if (queuedRuns.length > 0) {
          const isPendingSteerForTarget = (run: OrchestrationV2Run) =>
            targetRun !== undefined &&
            run.steerWhenLiveRunId === targetRun.id &&
            run.providerInstanceId === targetRun.providerInstanceId &&
            run.modelSelection.model === targetRun.modelSelection.model;
          const matchesTargetSelection =
            targetRun !== undefined &&
            modelSelection.instanceId === targetRun.providerInstanceId &&
            modelSelection.model === targetRun.modelSelection.model;
          if (command.deliveryIntent === "auto") {
            const { messages } = yield* projectionStore
              .getThreadRecords(command.threadId, ["messages"], {
                messageIds: queuedRuns.map((run) => run.userMessageId),
              })
              .pipe(mapDispatchError(command));
            const sameSenderMessageIds = new Set(
              messages
                .filter(
                  (message) =>
                    message.createdBy === "agent" &&
                    message.creationSource === command.creationSource &&
                    message.delegatedCompletion === undefined &&
                    message.notification === undefined &&
                    message.senderThreadId === command.senderThreadId &&
                    message.senderLabel === command.senderLabel &&
                    message.linkedPeer?.linkId === command.linkedPeer?.linkId,
                )
                .map((message) => message.id),
            );
            const sameSenderQueuedRuns = queuedRuns.filter((run) =>
              sameSenderMessageIds.has(run.userMessageId),
            );
            if (sameSenderQueuedRuns.length > 0) {
              if (
                mcpAuto &&
                matchesTargetSelection &&
                sameSenderQueuedRuns.every(isPendingSteerForTarget)
              ) {
                deferBehindPendingSteer = true;
              } else {
                dispatchMode = { type: "queue_after_active" };
              }
            } else if (
              mcpAuto &&
              matchesTargetSelection &&
              queuedRuns.some(isPendingSteerForTarget)
            ) {
              deferBehindPendingSteer = true;
            }
          } else if (
            dispatchMode.type === "steer_active" &&
            mcpNonRestartSteer &&
            matchesTargetSelection &&
            queuedRuns.some(isPendingSteerForTarget)
          ) {
            deferBehindPendingSteer = true;
          }
        }
      }
      let steerWhenLiveRunId: OrchestrationV2Run["id"] | undefined;
      if (dispatchMode.type === "steer_active") {
        const targetRunId = dispatchMode.targetRunId;
        const target = projection.runs.find((run) => run.id === targetRunId);
        const runningTurn = projection.providerTurns.find(
          (turn) =>
            turn.nodeId === target?.rootNodeId &&
            turn.runAttemptId === target?.activeAttemptId &&
            turn.status === "running",
        );
        const providerThread = projection.providerThreads.find(
          (thread) => thread.id === target?.providerThreadId,
        );
        const session = projection.providerSessions.find(
          (session) => session.id === providerThread?.providerSessionId,
        );
        const targetMessage = projection.messages.find(
          (message) => message.id === target?.userMessageId,
        );
        const hasPendingTurnQuestion =
          runningTurn !== undefined &&
          projection.runtimeRequests.some(
            (request) => isLiveTurnQuestion(request) && request.providerTurnId === runningTurn.id,
          );
        const steeringAllowedForSession = mcpNonRestartSteer
          ? providerSteeringExecution(session) === "active_steering"
          : providerSteeringExecution(session) !== null;
        const canPromoteMcpToTarget =
          !mcpNonRestartSteer ||
          (target !== undefined &&
            modelSelection.instanceId === target.providerInstanceId &&
            modelSelection.model === target.modelSelection.model);
        // This also covers stale clients and explicit steer requests. Providers
        // without a steering strategy receive a durable, visibly queued follow-up.
        // Maintenance and goal commands keep the steer path's explicit rejection.
        if (
          target !== undefined &&
          !isNativeMaintenanceCommand(command) &&
          !isGoalCommand(command) &&
          (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
          (target.status === "preparing" ||
            target.status === "starting" ||
            target.status === "waiting" ||
            (target.status === "running" && runningTurn === undefined) ||
            (deferBehindPendingSteer &&
              target.status === "running" &&
              runningTurn !== undefined &&
              !hasPendingTurnQuestion) ||
            runningTurn?.steeringUnavailable !== undefined ||
            !steeringAllowedForSession)
        ) {
          if (
            (scheduledAuto ||
              mcpNonRestartSteer ||
              cardAnswer ||
              (command.createdBy === "user" &&
                (command.creationSource === "web" || command.creationSource === "mobile"))) &&
            canPromoteMcpToTarget &&
            (targetMessage === undefined || !isGoalCommand(targetMessage)) &&
            !projection.turnItems.some(
              (item) =>
                item.runId === target.id &&
                item.type === "compaction" &&
                (item.status === "pending" ||
                  item.status === "running" ||
                  item.status === "waiting"),
            ) &&
            (target.status === "preparing" ||
              target.status === "starting" ||
              (target.status === "running" && runningTurn === undefined) ||
              (deferBehindPendingSteer &&
                target.status === "running" &&
                runningTurn !== undefined &&
                !hasPendingTurnQuestion)) &&
            runningTurn?.steeringUnavailable === undefined &&
            (session === undefined || steeringAllowedForSession)
          ) {
            steerWhenLiveRunId = target.id;
          }
          yield* validateSteerInput(command, command.text);
          dispatchMode = { type: "queue_after_active" };
        }
      }
      if (command.steerExistingOnly === true && dispatchMode.type !== "steer_active") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The notice's target run is no longer steerable.",
        });
      }
      // A restart continuation resumes the interrupted turn, so it starts
      // immediately rather than queueing like other wakes.
      if (
        command.notification !== undefined &&
        (command.createdBy !== "agent" ||
          (command.creationSource !== "server" && command.creationSource !== "provider") ||
          (dispatchMode.type !== "queue_after_active" &&
            !(
              (command.restartContinuationOfRunId !== undefined ||
                command.providerRetryContinuationOfRunId !== undefined) &&
              dispatchMode.type === "start_immediately"
            ) &&
            // A restart that cut workspace preparation prepares it again.
            !(
              command.restartContinuationOfRunId !== undefined &&
              dispatchMode.type === "defer_start"
            )))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Notifications must be server- or provider-created queued messages.",
        });
      }
      // Told late or again after a restart, a question that ended meanwhile is worth no turn.
      if (
        yield* tellsOfEndedQuestion({
          id: command.messageId,
          threadId: command.threadId,
          notification: command.notification,
        }).pipe(mapDispatchError(command))
      ) {
        yield* closeUnreadNotice(command, events, command);
        return;
      }
      const declinedMailboxTurnId = command.refusedSteerTurnId ?? command.declinedSteerTurnId;
      let delegatedCompletion:
        | OrchestrationV2ConversationMessage["delegatedCompletion"]
        | undefined;
      if (command.delegatedCompletion !== undefined) {
        const requestedCompletion = command.delegatedCompletion;
        if (
          command.createdBy !== "agent" ||
          command.creationSource !== "server" ||
          dispatchMode.type !== "queue_after_active"
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Delegated completion delivery must be a server-created queued message.",
          });
        }
        const parentRun = projection.runs.find(
          (candidate) => candidate.id === requestedCompletion.parentRunId,
        );
        const delivery = parentRun?.delegatedCompletion?.delivery;
        if (
          parentRun?.delegatedCompletion?.disposition !== "open" ||
          delivery === null ||
          delivery === undefined ||
          delivery.generation !== requestedCompletion.generation ||
          delivery.messageId !== command.messageId ||
          (projection.messages.some((candidate) => candidate.id === command.messageId) &&
            !isUndeliveredMailboxSteer(projection, command.messageId, declinedMailboxTurnId))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Delegated completion delivery is no longer dispatchable.",
          });
        }
        // Retire the offer in the same transaction that reserves its results for
        // the next turn, whether the owner resumes early or waits for the reset.
        const limited = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
        const now = yield* DateTime.now;
        const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
        const resetMs = resetAt ? Date.parse(resetAt) : NaN;
        const alreadyReset =
          limited?.completedAt &&
          resetMs > DateTime.toEpochMillis(limited.completedAt) &&
          resetMs <= DateTime.toEpochMillis(now) &&
          projection.thread.limitRecovery?.runId !== limited.id;
        if (
          limited?.providerInstanceId === projection.thread.providerInstanceId &&
          !alreadyReset &&
          !projection.runs.some(isBlockingRun)
        ) {
          const emitEvent = emit(events, command);
          const threadId = command.threadId;
          const recovery = yield* delegatedResultRecovery(
            projection.thread,
            limited,
            projection.turnItems,
            now,
          );
          if (recovery) yield* emitEvent(recovery);
          const taskIds = new Set(delivery.taskIds);
          for (const task of projection.subagents) {
            if (!taskIds.has(task.id) || task.completionDelivery?.state !== "claimed") continue;
            yield* emitEvent({
              type: "subagent.updated",
              threadId,
              ...(task.runId === null ? {} : { runId: task.runId }),
              nodeId: task.id,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              occurredAt: now,
              payload: {
                ...task,
                updatedAt: now,
                completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
              },
            });
          }
          yield* emitEvent({
            type: "run.updated",
            threadId,
            runId: parentRun.id,
            providerInstanceId: parentRun.providerInstanceId,
            occurredAt: now,
            payload: delegatedCompletionWrite(parentRun, {
              ...parentRun.delegatedCompletion,
              delivery: null,
            }),
          });
          yield* emitEvent(
            delegatedResultNotice(limited, delivery, now, yield* nextTurnItemOrdinal(projection)),
          );
          return;
        }
        delegatedCompletion = {
          parentRunId: requestedCompletion.parentRunId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        };
      }
      // Route durable mailbox deliveries under the thread lock, using the live
      // session's capabilities. Never interrupt/restart a turn for a notification,
      // and line up behind a queued turn that has already waited past the steer window.
      if (
        joinsLiveTurn(
          { ...command, id: command.messageId, delegatedCompletion },
          projection.subagents,
        ) &&
        !(yield* hasStarvedQueuedTurn)
      ) {
        const active = projection.runs.find((run) => run.status === "running");
        const providerThread = projection.providerThreads.find(
          (row) => row.id === active?.providerThreadId,
        );
        const activeTurn = projection.providerTurns.find(
          (turn) => turn.runAttemptId === active?.activeAttemptId && turn.status === "running",
        );
        const activeMessage = projection.messages.find(
          (message) => message.id === active?.userMessageId,
        );
        if (
          active !== undefined &&
          activeTurn !== undefined &&
          // A rejected steer, including one that disabled steering for this turn,
          // must wait in the queue. Re-offering the same delivery loses the wake.
          declinedMailboxTurnId === undefined &&
          providerThread?.providerSessionId != null &&
          (activeMessage === undefined || !isNativeMaintenanceCommand(activeMessage))
        ) {
          const session = yield* providerSessions
            .get(providerThread.providerSessionId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (
            Option.isSome(session) &&
            takesNewsMidTurn(session.value.providerSession.capabilities.turns) &&
            // A run Stop already reached is ending; the notice queues behind it instead.
            !(yield* stopReachedRun(command, command.threadId, active.id))
          ) {
            dispatchMode = { type: "steer_active", targetRunId: active.id };
          }
        }
        // A turn still starting takes the news once it is live. Queued plainly, it
        // would start a second turn right after this one.
        const starting = projection.runs.find(
          (run) =>
            run.status === "preparing" ||
            run.status === "starting" ||
            (run.status === "running" && activeTurn === undefined),
        );
        const startingMessage = projection.messages.find(
          (message) => message.id === starting?.userMessageId,
        );
        const startingThread = projection.providerThreads.find(
          (row) => row.id === starting?.providerThreadId,
        );
        // Unknown until the chat's first session opens.
        const startingTurns = projection.providerSessions.find(
          (row) => row.id === startingThread?.providerSessionId,
        )?.capabilities.turns;
        if (
          starting !== undefined &&
          declinedMailboxTurnId === undefined &&
          // News that can never join is plain queued work: it follows a later model pick.
          (startingTurns === undefined || takesNewsMidTurn(startingTurns)) &&
          sameRoute(starting, { providerInstanceId: modelSelection.instanceId, modelSelection }) &&
          (startingMessage === undefined || !isNativeMaintenanceCommand(startingMessage))
        ) {
          steerWhenLiveRunId = starting.id;
        }
      }
      const dispatchText =
        delegatedCompletion === undefined
          ? command.text
          : delegatedCompletionWakeDetail(
              delegatedCompletion.taskIds,
              projection.subagents,
              teamBoard?.completion,
            );
      const sourcePlanThread =
        command.sourcePlanRef === undefined
          ? null
          : command.sourcePlanRef.threadId === command.threadId
            ? projection.thread
            : (yield* getProjectionWithPendingEvents(
                command.sourcePlanRef.threadId,
                events,
                "thread",
              )).thread;
      // Command projections leave plans out, so read the source plan directly.
      const sourcePlanArtifact =
        command.sourcePlanRef === undefined
          ? undefined
          : yield* projectionStore
              .getPlan(command.sourcePlanRef.threadId, command.sourcePlanRef.planId)
              .pipe(mapDispatchError(command));
      const sourcePlan = sourcePlanArtifact?.kind === "proposed_plan" ? sourcePlanArtifact : null;
      if (command.sourcePlanRef !== undefined && sourcePlan === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Proposed plan ${command.sourcePlanRef.planId} does not exist on thread ${command.sourcePlanRef.threadId}.`,
        });
      }
      if (sourcePlanThread !== null && sourcePlanThread.projectId !== projection.thread.projectId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Proposed plan ${command.sourcePlanRef?.planId} belongs to a different project.`,
        });
      }
      if (sourcePlan !== null && sourcePlan.status !== "active") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Proposed plan ${sourcePlan.id} is not active.`,
        });
      }
      // The user going on outside Plan mode is their answer to any plan that still waited here.
      const answeredPlans =
        command.createdBy === "user" &&
        command.creationSource !== "server" &&
        command.scheduledTaskId === undefined &&
        projection.thread.interactionMode === "default"
          ? (yield* projectionStore
              .getOpenProposedPlans(command.threadId)
              .pipe(mapDispatchError(command))).filter((plan) => plan.id !== sourcePlan?.id)
          : [];
      const settlePlans = (occurredAt: DateTime.Utc) =>
        Effect.forEach(
          [
            ...answeredPlans.map((plan) => ({ ...plan, status: "superseded" as const })),
            ...(sourcePlan === null ? [] : [{ ...sourcePlan, status: "completed" as const }]),
          ],
          (plan) =>
            emit(
              events,
              command,
            )({
              type: "plan.updated",
              threadId: plan.threadId,
              ...(plan.runId === null ? {} : { runId: plan.runId }),
              nodeId: plan.nodeId,
              occurredAt,
              payload: plan,
            }),
          { discard: true },
        );

      if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
        const { targetRunId } = dispatchMode;
        yield* dispatchSteerIntoRun({
          command,
          events,
          effects,
          projection,
          modelSelection:
            delegatedCompletion === undefined && command.notification === undefined
              ? modelSelection
              : (projection.runs.find((run) => run.id === targetRunId)?.modelSelection ??
                modelSelection),
          delegatedCompletion,
          ...(command.notification === undefined ? {} : { notification: command.notification }),
          targetRunId,
          messageId: command.messageId,
          text: dispatchText,
          ...(command.context ? { context: command.context } : {}),
          attachments: command.attachments,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          ...(command.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: command.scheduledTaskId }),
          ...threadSendFields(command),
          forceRestart: dispatchMode.type === "restart_active",
        });
        yield* settlePlans(yield* DateTime.now);
        return;
      }

      const activeProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      const activeRun = projection.runs.find(isBlockingRun);
      // A message queued during worktree setup can arrive after that setup failed
      // without a worktree. It waits, held, like the messages queued before the
      // failure, instead of starting in the project checkout.
      const latestRun = latestExecutedRun(projection.runs);
      const worktreeMissingRun =
        activeRun === undefined &&
        dispatchMode.type === "queue_after_active" &&
        (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
        latestRun.workspacePreparation?.type === "worktree" &&
        projection.thread.worktreePath === null
          ? latestRun
          : undefined;
      // A launch may have acquired its hold while the send waited for this lock.
      if (
        activeRun === undefined &&
        worktreeMissingRun === undefined &&
        (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
        projection.thread.worktreePath === null
      ) {
        if (yield* worktreeSetupTracker.workspaceIsHeld(command.threadId))
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "This chat is still preparing its worktree. Send the message when setup finishes.",
          });
      }
      if (
        needsWorktree(projection.thread) &&
        activeRun === undefined &&
        worktreeMissingRun === undefined &&
        !(
          dispatchMode.type === "defer_start" &&
          (dispatchMode.workspaceStrategy?.type === "worktree" ||
            dispatchMode.workspaceStrategy?.type === "existing_worktree")
        )
      )
        return yield* missingWorktree(command);
      const movingRun =
        activeRun === undefined &&
        command.restartContinuationOfRunId === undefined &&
        latestRun !== null &&
        (latestRun.status === "interrupted" ||
          latestRun.providerInstanceId !== projection.thread.providerInstanceId) &&
        (yield* EffectOutbox.accountMoveHoldsQueue(effectOutbox, latestRun).pipe(
          mapDispatchError(command),
        ))
          ? latestRun
          : undefined;
      const heldRuns = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld === true,
      );
      const backgroundHold = heldRuns.find(
        (run) => run.queueHoldReason?.kind === "background_work",
      );
      // If the agent died before the worker offered this message, its reserved slot still
      // belongs to the held queue. Only a new send releases that hold. A hold from before a
      // turn that ended well is older than the message, and one whose retry this message just
      // took the place of has nothing else left to release it. A schedule waits for nobody.
      const heldForSteer =
        command.steerQueuePosition !== undefined &&
        command.createdBy === "user" &&
        command.scheduledTaskId === undefined
          ? (backgroundHold ??
            (scheduledProviderRetries.length === 0 &&
            (latestRun?.status === "failed" || latestRun?.status === "interrupted")
              ? heldRuns[0]
              : undefined))
          : undefined;
      // The same for the first message the restarted agent never took: it waits for the person.
      const heldWithAgent =
        heldForSteer === undefined &&
        activeRun === undefined &&
        command.steerQueuePosition !== undefined &&
        command.createdBy === "user" &&
        command.scheduledTaskId === undefined &&
        latestRun !== null &&
        (yield* endedWithItsAgent(latestRun).pipe(mapDispatchError(command)))
          ? latestRun
          : undefined;
      const sentByUserFromClient =
        heldForSteer === undefined &&
        heldWithAgent === undefined &&
        command.createdBy === "user" &&
        (command.creationSource === "web" || command.creationSource === "mobile") &&
        !unread &&
        command.declinedSteerTurnId === undefined &&
        command.refusedSteerTurnId === undefined &&
        command.scheduledTaskId === undefined;
      if (backgroundHold && sentByUserFromClient && dispatchMode.type === "start_immediately") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Wait for background work or press Stop, then resend.",
        });
      }
      const continuingRunId =
        activeRun === undefined && continuationSource === undefined
          ? yield* cutRunToContinue(command.threadId).pipe(mapDispatchError(command))
          : undefined;
      // The new offer of a wake that a restart cut unread is that wake starting over. It goes
      // ahead of the input held for the cut turn, and releases it when it ends.
      if (
        delegatedCompletion !== undefined &&
        dispatchMode.type === "queue_after_active" &&
        activeRun === undefined
      ) {
        const hold = projection.runs.find(
          (run) =>
            run.status === "queued" && run.queueHeld && run.queueHoldReason?.kind === "restart",
        )?.queueHoldReason;
        const cutRunId =
          continuingRunId ??
          // Its continuation already stepped aside for this offer. With continuing turned off
          // there was none, and the queue stays held.
          (hold?.kind === "restart" &&
          Option.isSome(
            yield* effectOutbox
              .get(`effect:restart-continuation:${hold.sourceRunId}`)
              .pipe(mapDispatchError(command)),
          )
            ? hold.sourceRunId
            : undefined);
        const cut =
          cutRunId === undefined
            ? undefined
            : yield* projectionStore
                .getRunMessage(command.threadId, cutRunId)
                .pipe(mapDispatchError(command));
        if (reofferedWake(cut, projection.runs)?.messageId === command.messageId) {
          command = { ...command, restartContinuationOfRunId: cutRunId };
          dispatchMode = { type: "start_immediately" };
        }
      }
      // Until a turn that a restart cut goes on, a message that came by itself waits for it.
      // A person's new message goes first, unless the cut turn still holds their previous one.
      const continuingRun =
        continuingRunId === undefined ||
        command.restartContinuationOfRunId !== undefined ||
        (dispatchMode.type !== "queue_after_active" && dispatchMode.type !== "start_immediately")
          ? undefined
          : yield* Effect.gen(function* () {
              const cut = yield* projectionStore.getThreadRecords(
                command.threadId,
                ["runs", "attempts"],
                { runIds: [continuingRunId], attemptRunIds: [continuingRunId] },
              );
              const run = cut.runs[0];
              if (run === undefined || dispatchMode.type === "queue_after_active") return run;
              const { providerTurns } = yield* projectionStore.getThreadRecords(
                command.threadId,
                ["providerTurns"],
                { providerTurnAttemptIds: cut.attempts.map((attempt) => attempt.id) },
              );
              return neverReachedProvider(run, cut.attempts, providerTurns) ? run : undefined;
            }).pipe(mapDispatchError(command));
      // A scheduled occurrence or completion can arrive between recovery
      // and admission of the continuation. Keep it behind the held input.
      const heldInput =
        dispatchMode.type === "queue_after_active" &&
        (command.scheduledTaskId !== undefined || delegatedCompletion !== undefined)
          ? projection.runs.find(
              (run) =>
                run.status === "queued" && run.queueHeld && run.queueHoldReason?.kind === "restart",
            )
          : undefined;
      // Notices and scheduled work can wake before recovery, even after the reset.
      // Keep them behind the interrupted turn until it resumes.
      const pause = cardAnswer ? delegatedPause(projection.thread, latestRun) : undefined;
      const limitAhead =
        !wasSettled &&
        latestRun?.status === "failed" &&
        latestRun.providerInstanceId === projection.thread.providerInstanceId &&
        latestRun.providerInstanceId === modelSelection.instanceId &&
        (pause !== undefined
          ? Date.parse(pause.resetAt) > DateTime.toEpochMillis(yield* DateTime.now)
          : (command.scheduledTaskId !== undefined ||
              (isAutomaticWakeMessage(command) &&
                command.dispatchMode.type === "queue_after_active")) &&
            (yield* awaitsLimitResume(projection.thread, latestRun).pipe(
              mapDispatchError(command),
            )))
          ? latestRun
          : undefined;
      // The message sent now goes first, although the turn it ended is already over.
      const sendingNext =
        command.notification !== undefined || delegatedCompletion !== undefined
          ? projection.runs.find((run) => run.status === "queued" && run.sendNext && !run.queueHeld)
          : undefined;
      const queueBehindRun =
        activeRun ??
        movingRun ??
        continuingRun ??
        host ??
        options?.unreadWake?.host ??
        restoredRetryHold ??
        retryAhead ??
        limitAhead ??
        sendingNext ??
        worktreeMissingRun ??
        backgroundHold ??
        heldForSteer ??
        heldWithAgent ??
        heldInput ??
        (pendingSelection !== undefined &&
        !supersedesPendingAccountMove &&
        command.restartContinuationOfRunId === undefined &&
        !isBufferedProviderNotification(command)
          ? (latestRun ?? undefined)
          : undefined);
      const waitsForRetry = retryAhead !== undefined && queueBehindRun === retryAhead;
      const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
      const startsOrQueuesRun =
        dispatchMode.type === "defer_start" ||
        dispatchMode.type === "start_immediately" ||
        dispatchMode.type === "queue_after_active";
      const shouldQueue = linkedWait || (queueBehindRun !== undefined && startsOrQueuesRun);
      const resolveActiveRetiredSlot = (parentRunId: RunId, consume: boolean) => {
        const key = retiredWakeSlotKey(command.threadId, parentRunId);
        const slot = retiredWakeSlots.get(key);
        if (slot === undefined) return undefined;
        if (consume) retiredWakeSlots.delete(key);
        const ownerRunLive = projection.runs.some(
          (candidate) =>
            candidate.userMessageId === slot.ownerMessageId &&
            (candidate.status === "queued" || isBlockingRun(candidate)),
        );
        if (ownerRunLive) return slot;
        const ownerOpenDelivery = projection.runs.some(
          (candidate) =>
            candidate.delegatedCompletion?.disposition === "open" &&
            candidate.delegatedCompletion.delivery?.messageId === slot.ownerMessageId,
        );
        if (ownerOpenDelivery) return slot;
        retiredWakeSlots.delete(key);
        return undefined;
      };
      // Zero-delay merge: when a completion wake would queue behind a live lead
      // turn and another delegated completion wake of the same steer class is
      // already queued, fold its tasks into that queued wake instead of queueing
      // a second full turn, and preserve the retired wake's queue slot.
      if (
        shouldQueue &&
        delegatedCompletion !== undefined &&
        !projection.messages.some((candidate) => candidate.id === command.messageId)
      ) {
        const sourceRun = projection.runs.find(
          (candidate) => candidate.id === delegatedCompletion.parentRunId,
        );
        const sourceCohort = sourceRun?.delegatedCompletion;
        if (
          sourceRun !== undefined &&
          sourceCohort !== undefined &&
          sourceCohort.disposition === "open" &&
          sourceCohort.delivery?.messageId === command.messageId
        ) {
          const incomingSteerable = isSteerableCompletionBatch(
            delegatedCompletion.taskIds,
            projection.subagents,
          );
          const queuedCandidates = queuedRunsInDeliveryOrder(projection).flatMap((queued) => {
            if (
              queued.queueHeld === true ||
              queued.providerInstanceId !== modelSelection.instanceId
            )
              return [];
            const existingMessage = projection.messages.find(
              (candidate) => candidate.id === queued.userMessageId,
            );
            const existingOwnership = existingMessage?.delegatedCompletion;
            if (
              existingMessage === undefined ||
              existingOwnership === undefined ||
              existingOwnership.parentRunId === sourceRun.id
            )
              return [];
            return [{ queuedRun: queued, existingMessage, existingOwnership }];
          });
          if (queuedCandidates.length > 0) {
            const ownerRunIds = Array.from(
              new Set(
                queuedCandidates.map(({ existingOwnership }) => existingOwnership.parentRunId),
              ),
            );
            const missingOwnerRunIds = ownerRunIds.filter(
              (id) => !projection.runs.some((candidate) => candidate.id === id),
            );
            const loadedOwnerRuns =
              missingOwnerRunIds.length === 0
                ? []
                : (yield* projectionStore
                    .getThreadRecords(command.threadId, ["runs"], {
                      runIds: missingOwnerRunIds,
                    })
                    .pipe(mapDispatchError(command))).runs;
            const lookupRun = (runId: RunId) =>
              projection.runs.find((candidate) => candidate.id === runId) ??
              loadedOwnerRuns.find((candidate) => candidate.id === runId);
            const candidateTargets = queuedCandidates.flatMap(
              ({ queuedRun, existingMessage, existingOwnership }) => {
                const ownerRun = lookupRun(existingOwnership.parentRunId);
                const ownerCohort = ownerRun?.delegatedCompletion;
                const ownerDelivery = ownerCohort?.delivery;
                return ownerRun !== undefined &&
                  ownerCohort?.disposition === "open" &&
                  ownerDelivery != null &&
                  ownerDelivery.messageId === existingMessage.id &&
                  ownerDelivery.generation === existingOwnership.generation
                  ? [
                      {
                        queuedRun,
                        existingMessage,
                        existingOwnership,
                        ownerRun,
                        ownerCohort,
                        ownerDelivery,
                      },
                    ]
                  : [];
              },
            );
            const candidateTaskIds = Array.from(
              new Set(candidateTargets.flatMap(({ ownerDelivery }) => ownerDelivery.taskIds)),
            );
            const missingCandidateSubagentIds = candidateTaskIds.filter(
              (id) => !projection.subagents.some((candidate) => candidate.id === id),
            );
            const loadedCandidateSubagents =
              missingCandidateSubagentIds.length === 0
                ? []
                : (yield* projectionStore
                    .getThreadRecords(command.threadId, ["subagents"], {
                      subagentIds: missingCandidateSubagentIds,
                    })
                    .pipe(mapDispatchError(command))).subagents;
            const knownSubagents = [...projection.subagents, ...loadedCandidateSubagents];
            const target = candidateTargets.find(
              ({ ownerDelivery }) =>
                isSteerableCompletionBatch(ownerDelivery.taskIds, knownSubagents) ===
                incomingSteerable,
            );
            if (target !== undefined) {
              const mergedTaskIds = Array.from(
                new Set([...target.ownerDelivery.taskIds, ...delegatedCompletion.taskIds]),
              );
              const now = yield* DateTime.now;
              const sourceSlot = resolveActiveRetiredSlot(sourceRun.id, true);
              const effectiveSourceRequestedAt =
                sourceSlot !== undefined &&
                DateTime.toEpochMillis(sourceSlot.requestedAt) < DateTime.toEpochMillis(now)
                  ? sourceSlot.requestedAt
                  : now;
              recordRetiredWakeSlot(command.threadId, sourceRun.id, {
                requestedAt: effectiveSourceRequestedAt,
                ownerMessageId: target.existingMessage.id,
              });
              const emitEvent = emit(events, command);
              yield* emitEvent({
                type: "run.updated",
                threadId: command.threadId,
                runId: target.ownerRun.id,
                ...(target.ownerRun.rootNodeId === null
                  ? {}
                  : { nodeId: target.ownerRun.rootNodeId }),
                providerInstanceId: target.ownerRun.providerInstanceId,
                occurredAt: now,
                payload: delegatedCompletionWrite(target.ownerRun, {
                  ...target.ownerCohort,
                  delivery: {
                    ...target.ownerDelivery,
                    taskIds: mergedTaskIds,
                  },
                }),
              });
              if (
                DateTime.toEpochMillis(effectiveSourceRequestedAt) <
                DateTime.toEpochMillis(target.queuedRun.requestedAt)
              ) {
                yield* emitEvent({
                  type: "run.updated",
                  threadId: command.threadId,
                  runId: target.queuedRun.id,
                  ...(target.queuedRun.rootNodeId === null
                    ? {}
                    : { nodeId: target.queuedRun.rootNodeId }),
                  providerInstanceId: target.queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...target.queuedRun,
                    requestedAt: effectiveSourceRequestedAt,
                  },
                });
              }
              yield* emitEvent({
                type: "run.updated",
                threadId: command.threadId,
                runId: sourceRun.id,
                ...(sourceRun.rootNodeId === null ? {} : { nodeId: sourceRun.rootNodeId }),
                providerInstanceId: sourceRun.providerInstanceId,
                occurredAt: now,
                payload: delegatedCompletionWrite(sourceRun, {
                  ...sourceCohort,
                  delivery: null,
                }),
              });
              yield* emitEvent({
                type: "message.updated",
                threadId: command.threadId,
                ...(target.existingMessage.runId === null
                  ? {}
                  : { runId: target.existingMessage.runId }),
                ...(target.existingMessage.nodeId === null
                  ? {}
                  : { nodeId: target.existingMessage.nodeId }),
                providerInstanceId: target.ownerRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...target.existingMessage,
                  text: delegatedCompletionWakeDetail(
                    mergedTaskIds,
                    knownSubagents,
                    teamBoard?.completion,
                  ),
                  delegatedCompletion: {
                    ...target.existingOwnership,
                    taskIds: mergedTaskIds,
                  },
                  updatedAt: now,
                },
              });
              return;
            }
          }
        }
      }
      // A message the user sends from a client means they are back, so the
      // queue a stop or a restart held runs again, in its order, rather than
      // waiting for a Resume.
      // Continuations and scheduled tasks the server sends for them are not
      // them coming back. Starting the queue still re-holds it for a failed
      // provider or a usage limit; a queue held after worktree setup failed
      // keeps its hold until a worktree exists, even once later messages have
      // run, since its messages would start in the project checkout.
      const worktreeSetupUnresolved =
        projection.thread.worktreePath === null &&
        projection.runs.some(
          (run) =>
            (run.status === "failed" || run.status === "interrupted") &&
            run.workspacePreparation?.type === "worktree",
        );
      // Nobody but its lead looks at a subagent's queue, and the lead is told to write there when
      // it failed. That lets go what the failure held; a Stop is still the person's to take back.
      const { parentThreadId, relationshipToParent } = projection.thread.lineage;
      const sentByLead =
        relationshipToParent === "subagent" &&
        parentThreadId !== null &&
        command.notification === undefined &&
        (command.senderThreadId === parentThreadId ||
          command.remoteSenderThreadId === parentThreadId);
      // What waited for a retry goes on behind it, or behind the message that took its place. News
      // and scheduled work take it too when the retry can't go on, but nobody came back with them.
      const sentOnItsOwn =
        command.scheduledTaskId !== undefined ||
        command.notification !== undefined ||
        command.delegatedCompletion !== undefined;
      const retryChain = new Set<RunId>();
      const byId = new Map(projection.runs.map((run) => [run.id, run]));
      const moved = accountMove && continuationSource ? byId.get(continuationSource) : undefined;
      const resumedRetry = retrySource ?? (moved?.status === "failed" ? moved : undefined);
      for (const retry of resumedRetry
        ? [resumedRetry]
        : retryAhead === undefined && !sentOnItsOwn
          ? scheduledProviderRetries
          : []) {
        for (
          let source: OrchestrationV2Run | undefined = retry;
          source && !retryChain.has(source.id);
        ) {
          retryChain.add(source.id);
          const id: RunId | undefined =
            source.providerRetryContinuationOfRunId ?? source.restartContinuationOfRunId;
          source = id === undefined ? undefined : byId.get(id);
        }
      }
      const heldRunsToRelease = new Set(
        !startsOrQueuesRun || worktreeSetupUnresolved || restoredRetryHold !== undefined
          ? []
          : heldRuns.filter(
              ({ queueHoldReason: reason }) =>
                reason?.kind !== "background_work" &&
                (sentByUserFromClient ||
                  (sentByLead && reason?.kind === "failure") ||
                  (reason
                    ? reason.kind !== "manual" && retryChain.has(reason.sourceRunId)
                    : retrySource !== undefined)),
            ),
      );
      const inherited = heldRuns.find(
        (run) =>
          !heldRunsToRelease.has(run) &&
          !(run.queueHoldReason?.kind === "manual" && passesPausedQueue(command)),
      );
      const selectionChanged =
        !modelSelectionsEqual(projection.thread.modelSelection, modelSelection) ||
        projection.thread.providerInstanceId !== modelSelection.instanceId;
      // "Continue on" changes the selection and sends in one command. Take the failed
      // account's queue along, or its first message switches the chat back.
      const continueOn =
        selectionChanged &&
        sentByUserFromClient &&
        !shouldQueue &&
        latestRun?.status === "failed" &&
        latestRun.id === command.continueWorkOfRunId &&
        sameRoute(latestRun, projection.thread);
      const following = continueOn
        ? projection.runs.filter((run) => run.status === "queued" && sameRoute(run, latestRun))
        : [];
      const release = (run: OrchestrationV2Run) => ({
        ...run,
        queueHeld: false,
        queueHoldReason: undefined,
      });
      const releasedAt = yield* DateTime.now;
      for (const held of heldRunsToRelease) {
        if (continueOn && sameRoute(held, latestRun)) continue;
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: held.id,
          providerInstanceId: held.providerInstanceId,
          occurredAt: releasedAt,
          payload: release(held),
        });
      }
      if (
        accountMove === undefined &&
        selectionChanged &&
        (!shouldQueue || supersedesPendingAccountMove)
      ) {
        const { pendingAccountMove: _pendingMove, ...thread } = projection.thread;
        const now = yield* DateTime.now;
        yield* emit(
          events,
          command,
        )({
          type:
            thread.providerInstanceId === modelSelection.instanceId
              ? "thread.model-selection-updated"
              : "thread.provider-switched",
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...thread,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            updatedAt: now,
          },
        });
      }
      if (shouldQueue) {
        const queueProviderThread =
          activeProviderThread ??
          projection.providerThreads.find(
            (candidate) => candidate.id === queueBehindRun?.providerThreadId,
          );
        if (queueProviderThread === undefined && !linkedWait) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Active run ${queueBehindRun?.id} has no provider thread for queued dispatch.`,
          });
        }
        const now = yield* DateTime.now;
        const ordinal = nextRunOrdinal(projection);
        const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
        const targetProviderThread =
          modelSelection.instanceId === queueProviderThread?.providerInstanceId
            ? queueProviderThread
            : rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0];
        const queuedAdapter = yield* providerAdapters
          .get(modelSelection.instanceId)
          .pipe(mapDispatchError(command));
        const selectedProviderSession =
          targetProviderThread?.providerSessionId === null ||
          targetProviderThread?.providerSessionId === undefined
            ? undefined
            : projection.providerSessions.find(
                (candidate) => candidate.id === targetProviderThread.providerSessionId,
              );
        const queuedCapabilities =
          selectedProviderSession?.capabilities ??
          (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
        yield* enforceCommandPolicy(command)(
          commandPolicy.ensureQueuedMessages({
            commandId: command.commandId,
            threadId: command.threadId,
            providerInstanceId: modelSelection.instanceId,
            capabilities: queuedCapabilities,
          }),
        );
        const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
          id: idAllocator.derive.providerThread({
            driver: queuedAdapter.driver,
            nativeThreadId: `pending:${runId}`,
          }),
          driver: queuedAdapter.driver,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: command.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        const checkpointScope =
          linkedWait || queueBehindRun?.status === "preparing" || worktreeMissingRun !== undefined
            ? null
            : yield* runtimePolicy.resolve({ thread: projection.thread, modelSelection }).pipe(
                Effect.flatMap((resolvedRuntimePolicy) =>
                  checkpointService.prepareRootRunScope({
                    threadId: command.threadId,
                    runId,
                    rootNodeId,
                    providerThreadId: queuedProviderThread.id,
                    cwd:
                      resolvedRuntimePolicy.cwd ??
                      selectedProviderSession?.cwd ??
                      projection.thread.worktreePath ??
                      process.cwd(),
                    createdAt: now,
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause,
                    }),
                ),
              );
        const inheritedSlot =
          delegatedCompletion === undefined
            ? undefined
            : resolveActiveRetiredSlot(delegatedCompletion.parentRunId, true);
        const emitEvent = emit(events, command);
        // Older outbox entries recorded only which runs preceded an unread steer.
        const position =
          unread === undefined || command.steerQueuePosition !== undefined
            ? undefined
            : Math.max(
                0,
                ...projection.runs
                  .filter(
                    (candidate) =>
                      candidate.status === "queued" &&
                      (candidate.ordinal <= unread.afterRunOrdinal ||
                        unread.earlierMessages.includes(candidate.userMessageId)),
                  )
                  .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
              ) + 1;
        if (position !== undefined) {
          for (const candidate of projection.runs) {
            const previous = candidate.queuePosition ?? candidate.ordinal;
            if (candidate.status !== "queued" || previous < position) continue;
            yield* emitEvent({
              type: "run.updated",
              threadId: command.threadId,
              runId: candidate.id,
              providerInstanceId: candidate.providerInstanceId,
              occurredAt: now,
              payload: { ...candidate, queuePosition: previous + 1 },
            });
          }
        }
        // A refusal can arrive after other work. Queue positions order messages within
        // one lane, but the original send time orders them against results and notices.
        const steerRequestedAt =
          command.steerQueuePosition === undefined
            ? undefined
            : projection.messages.find((message) => message.id === command.messageId)?.createdAt;
        const queuedRequestedAt =
          inheritedSlot !== undefined &&
          DateTime.toEpochMillis(inheritedSlot.requestedAt) < DateTime.toEpochMillis(now)
            ? inheritedSlot.requestedAt
            : now;
        // A human steer left without a continuation needs an explicit resume. An
        // existing queue keeps its recorded reason, including another chain's hold.
        const holdUncontinuedSteer =
          (host?.status === "cancelled" ||
            (host?.status === "failed" && abandonedRetry(host)) ||
            heldWithAgent !== undefined) &&
          command.scheduledTaskId === undefined &&
          command.notification === undefined &&
          !isAgentSentMessage({ ...command, id: command.messageId });
        const run: OrchestrationV2Run = {
          id: runId,
          threadId: command.threadId,
          ordinal,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: queuedProviderThread.id,
          userMessageId: command.messageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "queued",
          ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
          ...(steerWhenLiveRunId === undefined ? {} : { steerWhenLiveRunId }),
          ...(worktreeMissingRun !== undefined || inherited || holdUncontinuedSteer || waitsForRetry
            ? {
                queueHeld: true,
                queueHoldReason: worktreeMissingRun
                  ? manualHold
                  : (inherited?.queueHoldReason ??
                    (waitsForRetry
                      ? { kind: "failure" as const, sourceRunId: retryAhead.id }
                      : manualHold)),
              }
            : {}),
          queuePosition: command.steerQueuePosition ?? position ?? queueSlot(ordinal),
          requestedAt:
            unread?.requestedAt ??
            options?.unreadWake?.requestedAt ??
            steerRequestedAt ??
            queuedRequestedAt,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
          ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
          ...inheritedWorkStart(now, projection.runs, command, shouldQueue),
          ...continuedProviderRetry,
          ...delegatedLimitContinuation,
          ...repeatedPrompt,
          ...(accountMove ? { accountMoveContinuation: true as const } : {}),
          ...(command.restartContinuationOfRunId === undefined
            ? {}
            : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
          ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        };
        const attempt: OrchestrationV2RunAttempt = {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          reason: "initial",
          status: "pending",
          startedAt: null,
          completedAt: null,
        };
        const rootNode: OrchestrationV2ExecutionNode = {
          id: rootNodeId,
          threadId: command.threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: checkpointScope?.id ?? null,
          startedAt: null,
          completedAt: null,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          ...(command.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: command.scheduledTaskId }),
          ...threadSendFields(command),
          id: command.messageId,
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: dispatchText,
          ...(command.context ? { context: command.context } : {}),
          attachments: command.attachments,
          streaming: false,
          createdAt: now,
          updatedAt: now,
          ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
          ...(command.notification === undefined ? {} : { notification: command.notification }),
        };
        if (targetProviderThread === undefined) {
          yield* emitEvent({
            type: "provider-thread.updated",
            threadId: command.threadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: queuedProviderThread,
          });
        }
        yield* emitEvent({
          type: "run.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: run,
        });
        yield* settlePlans(now);
        yield* emitEvent({
          type: "run-attempt.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: attempt,
        });
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: rootNode,
        });
        if (checkpointScope !== null) {
          yield* emitEvent({
            type: "checkpoint-scope.created",
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: yield* checkpointService.ensureScope(checkpointScope).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            ),
          });
        }
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: message,
        });
        const existingItem = projection.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === command.messageId,
        );
        if (existingItem?.type === "user_message" || linkedPeer !== undefined) {
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...(existingItem?.type === "user_message"
                ? existingItem
                : {
                    id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
                    type: "user_message",
                    threadId: command.threadId,
                    nativeItemRef: null,
                    parentItemId: null,
                    title: null,
                    ordinal: ordinal * 100,
                    createdBy: command.createdBy,
                    creationSource: command.creationSource,
                    messageId: command.messageId,
                    text: dispatchText,
                    attachments: command.attachments,
                    ...threadSendFields(command),
                  }),
              runId,
              nodeId: rootNodeId,
              providerThreadId: queuedProviderThread.id,
              providerTurnId: null,
              inputIntent: "queued_turn",
              status: "pending",
              startedAt: null,
              completedAt: null,
              updatedAt: now,
            },
          });
        }
        return;
      }
      const pendingForkTransfer = pendingForkTransferForThread(projection);
      const now = yield* DateTime.now;
      const ordinal = nextRunOrdinal(projection);
      const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
      const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
      const latestHandoffRun = conversationRuns(projection.runs).at(-1);
      // A missing provider thread leaves even the same agent without its native history.
      const needsHandoff =
        activeProviderThread === undefined
          ? latestHandoffRun !== undefined
          : activeProviderThread.providerInstanceId !== modelSelection.instanceId;
      const legacyImportItems =
        projection.thread.historyOrigin === "v1_import" &&
        (latestCompletedRun === undefined || needsHandoff)
          ? yield* readLegacyImportItems(command.threadId)
          : [];
      // Account overlays share native history. Selection commands may already
      // have updated the app thread, so classify against the native thread's owner.
      const canResumeAcrossInstances =
        needsHandoff &&
        activeProviderThread?.nativeThreadRef?.nativeId != null &&
        (yield* providerSwitchService
          .plan({
            projection,
            currentInstanceId: activeProviderThread.providerInstanceId,
            targetModelSelection: modelSelection,
          })
          .pipe(mapDispatchError(command))).transition.type === "restart_and_resume";

      const carryQueue = Effect.fnUntraced(function* (providerThreadId: ProviderThreadId) {
        const { checkpointScopes } = yield* loadProjectionForCommand(
          command,
          ["checkpointScopes"],
          {
            checkpointScopeIds: projection.nodes.flatMap((node) =>
              node.checkpointScopeId === null ? [] : [node.checkpointScopeId],
            ),
          },
        );
        const changes = moveQueue(
          { ...projection, checkpointScopes },
          following.map((run) => (heldRunsToRelease.has(run) ? release(run) : run)),
          projection.thread.modelSelection,
          modelSelection,
          providerThreadId,
          true,
          false,
          now,
        );
        for (const event of changes)
          yield* emit(events, command)<OrchestrationV2DomainEvent>(event);
      });

      const emitPreparation = (
        driver: OrchestrationV2ProviderThread["driver"],
        userItem: OrchestrationV2TurnItem,
      ) =>
        emit(
          events,
          command,
        )({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          ...(userItem.nodeId === null ? {} : { nodeId: userItem.nodeId }),
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: workspacePreparationItem(
            userItem,
            idAllocator.derive.turnItemFromProviderItem({
              driver,
              nativeItemId: `workspace-preparation:${runId}`,
            }),
            now,
          ),
        });

      if (
        pendingForkTransfer === undefined &&
        pendingMergeBackTransfers.length === 0 &&
        !needsHandoff
      ) {
        const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProviderAdapterError({
                commandId: command.commandId,
                providerInstanceId: modelSelection.instanceId,
                cause,
              }),
          ),
        );
        const providerSessionId =
          activeProviderThread?.providerSessionId ??
          (yield* mapDispatchError(command)(
            providerSessionIdFor({
              adapter,
              providerInstanceId: modelSelection.instanceId,
              threadId: command.threadId,
            }),
          ));
        const providerThreadId =
          activeProviderThread?.id ??
          idAllocator.derive.providerThread({
            driver: adapter.driver,
            nativeThreadId: `pending:${runId}`,
          });
        const legacyImportHandoff = shouldPrepareLegacyImportHandoff({
          hasNativeHistory:
            activeProviderThread?.nativeThreadRef != null &&
            (activeProviderThread.driver === "acpRegistry" ||
              // An imported chat resumes its session.
              continuesImportedSession(command.threadId, activeProviderThread)),
          historyOrigin: projection.thread.historyOrigin,
          hasCompletedRun: latestCompletedRun !== undefined,
          legacyImportItemCount: legacyImportItems.length,
        })
          ? yield* contextHandoffService
              .prepareLegacyImport({
                threadId: command.threadId,
                targetRunId: runId,
                toProviderThreadId: providerThreadId,
                toProviderInstanceId: modelSelection.instanceId,
                items: legacyImportItems,
                createdAt: now,
              })
              .pipe(mapDispatchError(command))
          : null;
        const providerThread: OrchestrationV2ProviderThread =
          activeProviderThread === undefined
            ? {
                id: providerThreadId,
                driver: adapter.driver,
                providerInstanceId: modelSelection.instanceId,
                providerSessionId,
                appThreadId: command.threadId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "not_loaded",
                firstRunOrdinal: ordinal,
                lastRunOrdinal: ordinal,
                handoffIds: legacyImportHandoff === null ? [] : [legacyImportHandoff.id],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }
            : providerThreadStatusWrite({
                ...activeProviderThread,
                providerSessionId,
                lastRunOrdinal: ordinal,
                handoffIds: appendContextHandoffId(
                  activeProviderThread.handoffIds,
                  legacyImportHandoff?.id ?? null,
                ),
                updatedAt: now,
              });
        const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        const checkpointScope =
          dispatchMode.type === "defer_start"
            ? null
            : yield* runtimePolicy
                .resolve({
                  thread: projection.thread,
                  modelSelection,
                })
                .pipe(
                  mapDispatchError(command),
                  Effect.flatMap((resolvedRuntimePolicy) =>
                    checkpointService.prepareRootRunScope({
                      threadId: command.threadId,
                      runId,
                      rootNodeId,
                      providerThreadId,
                      cwd:
                        resolvedRuntimePolicy.cwd ??
                        projection.thread.worktreePath ??
                        process.cwd(),
                      createdAt: now,
                    }),
                  ),
                  mapDispatchError(command),
                );
        const run: OrchestrationV2Run = {
          id: runId,
          threadId: command.threadId,
          ordinal,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: command.messageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
          queuePosition: null,
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: legacyImportHandoff?.id ?? null,
          ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
          ...continuedProviderRetry,
          ...delegatedLimitContinuation,
          ...repeatedPrompt,
          ...(accountMove ? { accountMoveContinuation: true as const } : {}),
          ...(command.restartContinuationOfRunId === undefined
            ? {}
            : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
          ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
            ? { workspacePreparation: dispatchMode.workspaceStrategy }
            : {}),
          ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
          ...inheritedWorkStart(now, projection.runs, command, shouldQueue),
        };
        const attempt: OrchestrationV2RunAttempt = {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: "pending",
          startedAt: null,
          completedAt: null,
        };
        const rootNode: OrchestrationV2ExecutionNode = {
          id: rootNodeId,
          threadId: command.threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: checkpointScope?.id ?? null,
          startedAt: null,
          completedAt: null,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          ...(command.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: command.scheduledTaskId }),
          ...threadSendFields(command),
          id: command.messageId,
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: dispatchText,
          ...(command.context ? { context: command.context } : {}),
          attachments: command.attachments,
          streaming: false,
          createdAt: now,
          updatedAt: now,
          ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
          ...(command.notification === undefined ? {} : { notification: command.notification }),
        };
        const turnItem: OrchestrationV2TurnItem = {
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          ...(command.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: command.scheduledTaskId }),
          ...threadSendFields(command),
          id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* nextTurnItemOrdinal(projection),
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: command.messageId,
          inputIntent: "turn_start",
          text: dispatchText,
          ...(command.context ? { context: command.context } : {}),
          attachments: command.attachments,
          ...(run.contextHandoffId === null
            ? yield* modelSwitchFor(command.threadId, projection, modelSelection)
            : {}),
        };
        const emitEvent = emit(events, command);
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: command.threadId,
          driver: adapter.driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: providerThread,
        });
        if (following.length) yield* carryQueue(providerThread.id);
        if (legacyImportHandoff !== null) {
          yield* emitEvent({
            type: "context-handoff.updated",
            threadId: command.threadId,
            runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: legacyImportHandoff,
          });
        }
        yield* emitEvent({
          type: "run.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: run,
        });
        yield* settlePlans(now);
        yield* emitEvent({
          type: "run-attempt.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: attempt,
        });
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: rootNode,
        });
        if (checkpointScope !== null) {
          yield* emitEvent({
            type: "checkpoint-scope.created",
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: checkpointScope,
          });
        }
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: message,
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: notificationTurnItem(turnItem, message, projection.subagents),
        });
        if (dispatchMode.type === "defer_start") yield* emitPreparation(adapter.driver, turnItem);
        const pendingEffect = {
          id: `effect:${command.commandId}:provider-turn.start:${runId}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-turn.start", runId },
        } satisfies PendingOrchestrationEffectV2;
        if (dispatchMode.type !== "defer_start") {
          yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
        }
        return;
      }
      const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const targetProviderThread =
        needsHandoff && !canResumeAcrossInstances
          ? rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0]
          : activeProviderThread;
      const providerSessionId =
        (canResumeAcrossInstances ? undefined : targetProviderThread?.providerSessionId) ??
        (yield* mapDispatchError(command)(
          providerSessionIdFor({
            adapter,
            providerInstanceId: modelSelection.instanceId,
            threadId: command.threadId,
          }),
        ));
      const existingProviderSession = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      const resolvedRuntimePolicy = yield* runtimePolicy
        .resolve({ thread: projection.thread, modelSelection })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );

      const capabilities = yield* adapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const starting: StartingRun = {
        command,
        projection,
        runId,
        providerInstanceId: modelSelection.instanceId,
        providerThread: targetProviderThread ?? {
          id: idAllocator.derive.providerThread({
            driver: adapter.driver,
            nativeThreadId: `pending:${runId}`,
          }),
          nativeThreadRef: null,
        },
        capabilities,
        now,
      };
      const fork = yield* takeFork(starting).pipe(mapDispatchError(command));
      const mergeBacks = yield* takeMergeBacks(starting).pipe(mapDispatchError(command));

      const ensuredProviderThread: OrchestrationV2ProviderThread =
        targetProviderThread === undefined
          ? {
              id: starting.providerThread.id,
              driver: adapter.driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId,
              appThreadId: command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: ordinal,
              lastRunOrdinal: ordinal,
              handoffIds: [],
              forkedFrom: fork?.forkedFrom ?? null,
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...targetProviderThread,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId,
              updatedAt: now,
            };
      const requiresFullProviderSwitchContext =
        needsHandoff &&
        (pendingMergeBackTransfers.length > 0 || targetProviderThread?.nativeThreadRef === null);
      const targetLastCompletedRun =
        targetProviderThread === undefined
          ? undefined
          : lastDeliveredRunForProviderThread(projection, targetProviderThread.id);
      // Resume sends a dropped prompt and its attachments as the live request.
      // Keep the history if an earlier attempt on that run reached a provider.
      const recoveryHasProviderWork =
        needsHandoff &&
        promptRecoveryOfRunId !== undefined &&
        projection.attempts.some(
          (attempt) =>
            attempt.runId === promptRecoveryOfRunId &&
            projection.providerTurns.some(
              (turn) => turn.runAttemptId === attempt.id && !turn.promptDropped,
            ),
        );
      const providerSwitchCoveredRuns =
        !needsHandoff ||
        isOverviewThreadId(command.threadId) ||
        canResumeAcrossInstances ||
        latestHandoffRun === undefined
          ? []
          : conversationRuns(projection.runs).filter(
              (run) =>
                (run.id !== promptRecoveryOfRunId || recoveryHasProviderWork) &&
                run.ordinal >
                  (requiresFullProviderSwitchContext
                    ? 0
                    : (targetLastCompletedRun?.ordinal ?? 0)) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
      const providerSwitchItems =
        providerSwitchCoveredRuns.length === 0
          ? []
          : yield* readProviderSwitchHistory(
              projectionStore,
              command.threadId,
              providerSwitchCoveredRuns.map((run) => run.id),
              ensuredProviderThread.nativeThreadRef === null,
              latestCompletedRun !== undefined &&
                (targetProviderThread === undefined || requiresFullProviderSwitchContext)
                ? legacyImportItems
                : [],
            ).pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
      const providerSwitchTransferId =
        providerSwitchCoveredRuns.length === 0 || latestHandoffRun === undefined
          ? null
          : yield* mapDispatchError(command)(
              idAllocator.allocate.contextTransfer({
                sourceThreadId: command.threadId,
                targetThreadId: command.threadId,
                type: "provider_handoff",
              }),
            );
      if (providerSwitchTransferId !== null) {
        yield* enforceCommandPolicy(command)(
          commandPolicy.ensureContextHandoff({
            commandId: command.commandId,
            threadId: command.threadId,
            providerInstanceId: modelSelection.instanceId,
            capabilities,
            strategy:
              targetProviderThread === undefined || requiresFullProviderSwitchContext
                ? "full_thread_summary"
                : "delta_context",
          }),
        );
      }
      const providerSwitchHandoff =
        providerSwitchTransferId === null || latestHandoffRun === undefined
          ? null
          : yield* contextHandoffService
              .prepareProviderHandoff({
                threadId: command.threadId,
                targetRunId: runId,
                transferId: providerSwitchTransferId,
                fromProviderThreadIds: Array.from(
                  new Set(
                    providerSwitchCoveredRuns.flatMap((run) =>
                      run.providerThreadId === null ? [] : [run.providerThreadId],
                    ),
                  ),
                ),
                toProviderThreadId: ensuredProviderThread.id,
                fromProviderInstanceId: latestHandoffRun.providerInstanceId,
                toProviderInstanceId: modelSelection.instanceId,
                coveredRunOrdinals: {
                  from: providerSwitchCoveredRuns[0]!.ordinal,
                  to: providerSwitchCoveredRuns.at(-1)!.ordinal,
                },
                strategy:
                  targetProviderThread === undefined || requiresFullProviderSwitchContext
                    ? "full_thread_summary"
                    : "delta_since_target_last_seen",
                items: providerSwitchItems,
                runs: projection.runs,
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause,
                    }),
                ),
              );
      const legacyImportRecoveryHandoff =
        needsHandoff &&
        !canResumeAcrossInstances &&
        latestCompletedRun === undefined &&
        legacyImportItems.length > 0
          ? yield* contextHandoffService
              .prepareLegacyImport({
                threadId: command.threadId,
                targetRunId: runId,
                toProviderThreadId: ensuredProviderThread.id,
                toProviderInstanceId: modelSelection.instanceId,
                items: legacyImportItems,
                createdAt: now,
              })
              .pipe(mapDispatchError(command))
          : null;
      const dispatchedProviderThread: OrchestrationV2ProviderThread = {
        ...ensuredProviderThread,
        status: "active",
        firstRunOrdinal: ensuredProviderThread.firstRunOrdinal ?? ordinal,
        lastRunOrdinal: ordinal,
        handoffIds: [
          ...ensuredProviderThread.handoffIds,
          ...[fork?.handoff, providerSwitchHandoff, legacyImportRecoveryHandoff].flatMap(
            (handoff) => (handoff ? [handoff.id] : []),
          ),
        ],
        updatedAt: now,
      };
      const providerThread =
        targetProviderThread === undefined
          ? dispatchedProviderThread
          : providerThreadStatusWrite(dispatchedProviderThread);

      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      const emitEvent = emit(events, command);
      const checkpointScope =
        dispatchMode.type === "defer_start"
          ? null
          : yield* checkpointService
              .prepareRootRunScope({
                threadId: command.threadId,
                runId,
                rootNodeId,
                providerThreadId: providerThread.id,
                cwd:
                  resolvedRuntimePolicy.cwd ??
                  existingProviderSession?.cwd ??
                  projection.thread.worktreePath ??
                  process.cwd(),
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause,
                    }),
                ),
              );
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: providerThread.id,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        queuePosition: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId:
          fork?.handoff?.id ??
          providerSwitchHandoff?.id ??
          mergeBacks.handoffs[0]?.id ??
          legacyImportRecoveryHandoff?.id ??
          null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...continuedProviderRetry,
        ...delegatedLimitContinuation,
        ...repeatedPrompt,
        ...(accountMove ? { accountMoveContinuation: true as const } : {}),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...inheritedWorkStart(now, projection.runs, command, shouldQueue),
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...threadSendFields(command),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(command.notification === undefined ? {} : { notification: command.notification }),
      };
      const turnItem: OrchestrationV2TurnItem = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...threadSendFields(command),
        id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: ordinal * 100,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId: command.messageId,
        inputIntent: "turn_start",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        ...(run.contextHandoffId === null
          ? yield* modelSwitchFor(
              command.threadId,
              projection,
              modelSelection,
              fork?.sourceRun.modelSelection,
            )
          : {}),
      };
      const activeHandoff = fork?.handoff ?? mergeBacks.handoffs[0] ?? providerSwitchHandoff;
      const handoffSourceRuns = fork?.handoff
        ? [fork.sourceRun]
        : providerSwitchHandoff === null
          ? mergeBacks.sourceRuns
          : providerSwitchCoveredRuns;
      const handoffFromModelSelections = Array.from(
        new Map(
          handoffSourceRuns.map((run) => [
            `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
            run.modelSelection,
          ]),
        ).values(),
      );
      const handoffTurnItem: OrchestrationV2TurnItem | null =
        activeHandoff === null
          ? null
          : {
              id: idAllocator.derive.runSignalTurnItem({
                runId,
                signal: `context-handoff:${activeHandoff.id}`,
              }),
              threadId: command.threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: ordinal * 100 - 1,
              status: "completed",
              title: fork?.handoff
                ? "Fork context"
                : providerSwitchHandoff !== null
                  ? "Provider handoff"
                  : "Merge-back context",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "handoff",
              contextHandoffId: activeHandoff.id,
              fromProviderThreadIds: activeHandoff.fromProviderThreadIds,
              toProviderThreadId: activeHandoff.toProviderThreadId,
              fromProviderInstanceIds: Array.from(
                new Set(handoffSourceRuns.map((run) => run.providerInstanceId)),
              ),
              toProviderInstanceId: modelSelection.instanceId,
              fromModelSelections: handoffFromModelSelections,
              toModel: modelSelection.model,
              strategy: activeHandoff.strategy,
              summary: activeHandoff.summaryText,
            };
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerThread,
      });
      if (following.length) yield* carryQueue(providerThread.id);
      for (const event of [...(fork?.events ?? []), ...mergeBacks.events])
        yield* emitEvent<OrchestrationV2DomainEvent>(event);
      if (legacyImportRecoveryHandoff !== null) {
        yield* emitEvent({
          type: "context-handoff.updated",
          threadId: command.threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: legacyImportRecoveryHandoff,
        });
      }
      if (
        providerSwitchTransferId !== null &&
        providerSwitchHandoff !== null &&
        latestHandoffRun !== undefined
      ) {
        const transfer: OrchestrationV2ContextTransfer = {
          id: providerSwitchTransferId,
          type: "provider_handoff",
          sourceThreadId: command.threadId,
          targetThreadId: command.threadId,
          sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
          basePoint:
            requiresFullProviderSwitchContext || targetLastCompletedRun === undefined
              ? null
              : contextSourcePointForRun(projection, targetLastCompletedRun),
          sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: {
            strategy:
              providerSwitchHandoff.strategy === "full_thread_summary"
                ? "portable_context"
                : "delta_context",
            contextHandoffId: providerSwitchHandoff.id,
          },
          createdBy: command.createdBy,
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: now,
        };
        yield* emitEvent({
          type: "context-transfer.created",
          threadId: command.threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: transfer,
        });
        yield* emitEvent({
          type: "context-handoff.updated",
          threadId: command.threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: providerSwitchHandoff,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      yield* settlePlans(now);
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null)
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: yield* checkpointService.ensureScope(checkpointScope).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause,
                }),
            ),
          ),
        });
      if (handoffTurnItem !== null) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: handoffTurnItem,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: notificationTurnItem(turnItem, message, projection.subagents),
      });
      if (canResumeAcrossInstances && activeProviderThread.providerSessionId !== null) {
        const previousProviderSessionId = activeProviderThread.providerSessionId;
        // Explicit account moves already decide whether to wait or interrupt.
        const previous = projection.providerSessions.find(
          (session) => session.id === previousProviderSessionId,
        );
        if (
          accountMove === undefined &&
          previous &&
          (yield* sessionHasBackgroundWork(previous, projection.providerThreads))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "Background work still runs on the chat's previous account. Press Stop, or pick that account again, then resend.",
          });
        }
        yield* emitEvent({
          type: "provider-session.detached",
          threadId: command.threadId,
          driver: activeProviderThread.driver,
          providerInstanceId: activeProviderThread.providerInstanceId,
          occurredAt: now,
          payload: {
            providerSessionId: previousProviderSessionId,
            detachedAt: now,
            reason: "Provider account changed; continuing the native thread.",
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:provider-session.detach:${previousProviderSessionId}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-session.detach",
              providerSessionId: previousProviderSessionId,
              detail: SELECTION_CHANGED,
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
      if (dispatchMode.type === "defer_start") {
        yield* emitPreparation(adapter.driver, turnItem);
        return;
      }
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-turn.start:${runId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: { type: "provider-turn.start", runId },
      } satisfies PendingOrchestrationEffectV2;
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    });

  // A native background subagent keeps working, and delegating, after the latest run settles.
  const backgroundSubagentOutlivesRun = (run: OrchestrationV2Run) =>
    projectionStore.getThreadShell(run.threadId).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.archivedAt === null &&
          shell.activeRunId === null &&
          shell.latestRunId === run.id &&
          shell.providerInstanceId === run.providerInstanceId &&
          hasPendingBackgroundSubagent(shell.pendingBackgroundTasks),
      ),
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: run.threadId, cause }),
      ),
    );

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "delegated_task.request" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const parentProjection = yield* projectionStore
        .getThreadRecords(
          command.parentThreadId,
          ["runs", "nodes", "providerThreads", "providerTurns", "attempts"],
          {
            // Only a start by the user asks which turn ran last.
            ...(command.createdBy === "user" ? {} : { runIds: [command.parentRunId] }),
            nodeIds: [command.parentNodeId],
            attemptRunIds: [command.parentRunId],
            providerTurnRunIds: [command.parentRunId],
            providerThreadRunIds: [command.parentRunId],
          },
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.parentThreadId,
                cause,
              }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      // A user retry is still a delegated task of the original parent, even when
      // that parent's turn has ended. Only the server's workflow launcher uses this path.
      const workflowRetry =
        command.workflowAdmission === true &&
        command.createdBy === "system" &&
        command.creationSource === "server" &&
        command.context?.records.some(
          (r) => r.kind === "workflow" && !("payload" in r) && r.nodeId !== undefined,
        );
      // The user may start a subagent in an idle chat: its card sits in the last turn that
      // ran, and the result wakes the lead. A Stop on the lead's turn does not cancel it.
      const userStart =
        command.createdBy === "user" &&
        parentRun !== undefined &&
        (isBlockingRun(parentRun) || latestExecutedRun(parentProjection.runs)?.id === parentRun.id);
      if (
        parentRun === undefined ||
        (!isBlockingRun(parentRun) &&
          !workflowRetry &&
          !userStart &&
          !(yield* backgroundSubagentOutlivesRun(parentRun)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is not active.`,
        });
      }
      if (
        !workflowRetry &&
        !userStart &&
        (yield* stopReachedRun(command, command.parentThreadId, parentRun.id))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is stopping.`,
        });
      }
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentNode === undefined ||
        parentNode.runId !== parentRun.id ||
        parentRun.rootNodeId === null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not part of active run ${parentRun.id}.`,
        });
      }

      const targetAdapter = yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );

      const now = command.createdAt ?? (yield* DateTime.now);
      const taskNodeId = idAllocator.derive.delegatedTaskNode({
        commandId: command.commandId,
      });
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
      });
      // A shared child can inherit its parent's worktree. Decide before preparation,
      // when a new, independent worktree still has a null path.
      const workspace = command.workspaceStrategy;
      const sharesCheckout =
        workspace === undefined ||
        (workspace.type === "root" && parentProjection.thread.worktreePath === null) ||
        (workspace.type === "existing_worktree" &&
          workspace.worktreePath === parentProjection.thread.worktreePath);
      // Research and review often share a scratch folder solely to read the
      // same inputs. Persist the decision so a resumed child keeps its choice.
      const defaultTeamBoard =
        sharesCheckout && command.role !== "research" && command.role !== "review";
      const childThread: OrchestrationV2AppThread = {
        ...makeSubagentChildThread({
          parentThread: parentProjection.thread,
          teamBoard: command.teamBoard ?? defaultTeamBoard,
          childThreadId,
          parentNodeId: taskNodeId,
          activeProviderThreadId: null,
          providerInstanceId: command.modelSelection.instanceId,
          modelSelection: command.modelSelection,
          title: taskTitle,
          now,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
        }),
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
        ...(command.workspaceStrategy?.type === "worktree" ? { worktreePending: true } : {}),
      };
      const task: OrchestrationV2Subagent = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: command.createdBy,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: command.task,
        ...(command.role === undefined ? {} : { role: command.role }),
        title: command.title ?? null,
        model: command.modelSelection.model,
        // With its options: "New subagent" offers the models a chat's subagents ran on, as run.
        modelSelection: command.modelSelection,
        ...(command.autoModel === undefined ? {} : { autoModel: command.autoModel }),
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const taskNode: OrchestrationV2ExecutionNode = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const taskTurnItem: OrchestrationV2TurnItem = {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId,
        prompt: command.task,
        result: null,
      };
      const emitEvent = emit(events, command);

      // Stop or archiving closed the run to results. This is new work with a result to deliver.
      if (
        parentRun.delegatedCompletion !== undefined &&
        parentRun.delegatedCompletion.disposition !== "open"
      )
        yield* emitEvent({
          type: "run.updated",
          threadId: command.parentThreadId,
          runId: parentRun.id,
          nodeId: parentRun.rootNodeId,
          providerInstanceId: parentRun.providerInstanceId,
          occurredAt: now,
          payload: delegatedCompletionWrite(parentRun, {
            ...parentRun.delegatedCompletion,
            disposition: "open",
          }),
        });
      yield* emitEvent({
        type: "thread.created",
        threadId: childThreadId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: childThread,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskNode,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: task,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskTurnItem,
      });

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        messageId: childMessageId,
        // The run stays in Plan; a harness that ignores the mode learns it from its brief.
        text:
          command.interactionMode === "plan" && targetAdapter.ignoresInteractionMode === true
            ? `${t3AcpInstructionState({ interactionMode: "plan", hasT3Mcp: false }).blocks!.mode}\n\n${command.task}`
            : command.task,
        attachments: command.attachments ?? [],
        ...(command.context ? { context: command.context } : {}),
        modelSelection: command.modelSelection,
        dispatchMode:
          command.workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : { type: "defer_start", workspaceStrategy: command.workspaceStrategy },
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(childMessageCommand, events, effects);

      const childProjection = yield* getProjectionWithPendingEvents(
        childThreadId,
        events,
        "handoff",
      );
      const childRun = childProjection.runs[0];
      if (childRun === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated child thread ${childThreadId} did not create a run.`,
        });
      }
      const spawnTransferId = yield* mapDispatchError(command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: command.parentThreadId,
          targetThreadId: childThreadId,
          type: "subagent_spawn",
        }),
      );
      const spawnTransfer: OrchestrationV2ContextTransfer = {
        id: spawnTransferId,
        type: "subagent_spawn",
        sourceThreadId: command.parentThreadId,
        targetThreadId: childThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(parentProjection, parentRun),
          turnItemId: taskTurnItemId,
        },
        basePoint: null,
        sourceProviderInstanceId: parentRun.providerInstanceId,
        targetProviderInstanceId: command.modelSelection.instanceId,
        targetRunId: childRun.id,
        status: "consumed",
        resolution: null,
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: childThreadId,
        runId: childRun.id,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: spawnTransfer,
      });
    },
  );

  // A follow-up is new requested work in the same child conversation. Give it
  // its own task so results, acknowledgments, Stop, and recovery use the same
  // lifecycle as a fresh delegation without replacing the original result.
  const recordSubagentFollowup = Effect.fnUntraced(function* (
    child: OrchestrationV2AppThread,
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    if (
      command.createdBy === "system" ||
      command.scheduledTaskId !== undefined ||
      command.notification !== undefined ||
      command.restartContinuationOfRunId !== undefined ||
      (command.createdBy !== "user" && command.creationSource !== "mcp")
    )
      return;
    const pending = yield* Ref.get(events);
    const message = pending
      .flatMap((event) =>
        event.type === "message.updated" && event.payload.id === command.messageId
          ? [event.payload]
          : [],
      )
      .at(-1);
    if (message?.runId == null) return;
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      // An unscoped CLI or MCP send is an owner follow-up. Remote agents and
      // batched sibling sends also lack a local sender id but have provenance.
      (isAgentSentMessage(message) && message.senderThreadId !== child.lineage.parentThreadId)
    )
      return;
    const run =
      pending
        .flatMap((event) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === message.runId
            ? [event.payload]
            : [],
        )
        .at(-1) ??
      (yield* projectionStore.getThreadRecords(command.threadId, ["runs"], {
        runIds: [message.runId],
      })).runs.find((row) => row.id === message.runId);
    if (run === undefined || run.delegatedTaskId !== undefined) return;
    yield* recordFollowupTask(child, run, command, events, message.createdAt, {
      createdBy: command.createdBy,
      prompt: command.text,
    });
  });

  /**
   * Gives `run` a task of its own once the lead has the result of the one it belongs to.
   * `asked` is what a follow-up asks; without it the same task is done again.
   */
  const recordFollowupTask = Effect.fnUntraced(function* (
    child: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    command: OrchestrationV2Command,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    now: DateTime.Utc,
    asked?: Pick<OrchestrationV2Subagent, "createdBy" | "prompt">,
  ) {
    const parentThreadId = child.lineage.parentThreadId;
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      child.lineage.parentEnvironmentId !== undefined ||
      parentThreadId === null ||
      child.forkedFrom?.type !== "node"
    )
      return;
    const currentTaskId = run.delegatedTaskId ?? child.forkedFrom.nodeId;
    const parent = yield* projectionStore
      .getMessageDispatchProjection(parentThreadId, {
        needsRunHistory: false,
        followupTaskId: currentTaskId,
      })
      .pipe(mapDispatchError(command));
    const original = parent.subagents.find(
      (task) =>
        task.origin === "app_owned" &&
        task.remote === undefined &&
        task.childThreadId === child.id &&
        task.id === currentTaskId,
    );
    // Before first publication, follow-ups remain part of the original task.
    if (original === undefined || original.result === null) return;
    const owner =
      parent.runs.filter(isBlockingRun).toSorted((a, b) => b.ordinal - a.ordinal)[0] ??
      latestExecutedRun(parent.runs);
    if (owner === null || owner.rootNodeId === null) return;
    const adapter = yield* providerAdapters.get(run.providerInstanceId);
    const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const task: OrchestrationV2Subagent = {
      ...original,
      ...asked,
      driver: adapter.driver,
      id: taskId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      providerThreadId: run.providerThreadId,
      model: run.modelSelection.model,
      modelSelection: run.modelSelection,
      title: child.title,
      completionWake: "always",
      completionDelivery: { state: "pending", observedByRunId: null },
      status: run.status === "queued" ? "pending" : "running",
      progress: undefined,
      childActivity: undefined,
      seen: undefined,
      cancellationRequested: undefined,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: taskId,
      threadId: parentThreadId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      rootNodeId: owner.rootNodeId,
      kind: "subagent",
      status: task.status,
      countsForRun: false,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      providerThreadId: owner.providerThreadId,
      providerTurnId: providerTurnForRun(parent, owner)?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(parent),
      status: task.status,
      title: child.title,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "subagent",
      subagentId: taskId,
      origin: "app_owned",
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      childThreadId: child.id,
      prompt: task.prompt,
      result: null,
    };
    const emitEvent = emit(events, command);
    // Stop or archiving disposed the earlier tasks. A follow-up has a new result to deliver.
    if (
      owner.delegatedCompletion !== undefined &&
      owner.delegatedCompletion.disposition !== "open"
    ) {
      const { runs } = yield* projectionStore
        .getThreadRecords(parentThreadId, ["runs"], { runIds: [owner.id] })
        .pipe(mapDispatchError(command));
      const currentOwner = runs[0];
      if (
        currentOwner?.delegatedCompletion !== undefined &&
        currentOwner.delegatedCompletion.disposition !== "open"
      ) {
        yield* emitEvent({
          type: "run.updated",
          threadId: parentThreadId,
          runId: currentOwner.id,
          nodeId: owner.rootNodeId,
          providerInstanceId: currentOwner.providerInstanceId,
          occurredAt: now,
          payload: delegatedCompletionWrite(currentOwner, {
            ...currentOwner.delegatedCompletion,
            disposition: "open",
          }),
        });
      }
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: child.id,
      runId: run.id,
      occurredAt: now,
      payload: runFieldsWrite(run, { delegatedTaskId: taskId }),
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: node,
    });
    yield* emitEvent({
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: task,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: turnItem,
    });
  });

  // Rewrites a delegated task's completionWake after creation. The wait path
  // uses this when its blocking window ends without a terminal (timeout), so
  // a child that later terminalizes mid-parent-turn still wakes the parent.
  // Runs under the parent thread's dispatch lock, which is also what finalize
  // takes for its parent-side writes, so the two never interleave on this row.
  const dispatchDelegatedTaskWakePolicy = Effect.fn(
    "orchestrationV2.dispatch.delegatedTaskWakePolicy",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.wake-policy" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents"], {
        subagentIds: [command.taskId],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.parentThreadId,
              cause,
            }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    // No-op commands reject with a descriptive cause, matching the thread
    // mutation handlers ("already archived", "not archived").
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    if (task.completionWake === command.completionWake) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} already wakes the parent with completionWake ${command.completionWake}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionWake: command.completionWake,
      updatedAt: now,
    };
    // The durable mailbox deduplicates a prior offer; an unread terminal result
    // still needs one when a wait was lost at restart or its parent just settled.
    const completionPlan =
      command.completionWake === "always" && isTerminalDelegatedTaskStatus(task.status)
        ? yield* planDelegatedCompletionDelivery({
            parentThread: parentProjection.thread,
            parentRun:
              task.runId === null
                ? undefined
                : (yield* projectionStore
                    .getThreadRecords(command.parentThreadId, ["runs"], {
                      runIds: [task.runId],
                    })
                    .pipe(mapDispatchError(command))).runs[0],
            task: updatedTask,
            updatedTask,
            now,
          })
        : undefined;
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: completionPlan?.task ?? updatedTask,
    });
    if (completionPlan === undefined) {
      return;
    }
    if (completionPlan.parentRun !== undefined) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.parentThreadId,
        runId: completionPlan.parentRun.id,
        ...(completionPlan.parentRun.rootNodeId === null
          ? {}
          : { nodeId: completionPlan.parentRun.rootNodeId }),
        providerInstanceId: completionPlan.parentRun.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.parentRun,
      });
    }
    if (completionPlan.message !== undefined) {
      yield* emitEvent({
        type: "message.updated",
        threadId: command.parentThreadId,
        ...(completionPlan.message.runId === null ? {} : { runId: completionPlan.message.runId }),
        ...(completionPlan.message.nodeId === null
          ? {}
          : { nodeId: completionPlan.message.nodeId }),
        providerInstanceId:
          completionPlan.parentRun?.providerInstanceId ??
          parentProjection.thread.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.message,
      });
    }
  });

  const recordCreatedChatFailure = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    thread: OrchestrationV2AppThread,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const receipt = thread.createdChat;
    if (
      receipt === undefined ||
      receipt.failure === undefined ||
      receipt.failureNoticeQueued ||
      receipt.startup === "pending" ||
      receipt.startup === "failed"
    )
      return thread;
    const failure = receipt.failure;
    yield* Ref.update(effects, (pending) => [
      ...pending,
      {
        id: `effect:created-chat-failure:${thread.id}`,
        commandId: command.commandId,
        threadId: thread.id,
        request: {
          type: "created-chat.failure",
          creatorThreadId: receipt.creatorThreadId,
          title: thread.title,
          error: failure,
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
    return { ...thread, createdChat: { ...receipt, failureNoticeQueued: true as const } };
  });

  const dispatchCreatedThreadRecord = Effect.fn("orchestrationV2.dispatch.createdThreadRecord")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.created.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.parentThreadId,
                cause,
              }),
          ),
        );
      const targetProjection = yield* projectionStore
        .getThreadRecords(command.targetThreadId, ["runs"], {
          runIds: command.targetRunId === null ? [] : [command.targetRunId],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.targetThreadId,
                cause,
              }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentRun === undefined ||
        parentNode === undefined ||
        parentNode.runId !== command.parentRunId ||
        parentRun.rootNodeId !== command.parentNodeId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not the root of run ${command.parentRunId}.`,
        });
      }
      if (parentProjection.thread.projectId !== targetProjection.thread.projectId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target thread ${command.targetThreadId} belongs to another project.`,
        });
      }
      if (
        command.targetRunId !== null &&
        !targetProjection.runs.some((candidate) => candidate.id === command.targetRunId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target run ${command.targetRunId} does not belong to thread ${command.targetThreadId}.`,
        });
      }

      const now = yield* DateTime.now;
      if (
        targetProjection.thread.createdBy === "agent" &&
        targetProjection.thread.createdChat === undefined
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.targetThreadId,
          occurredAt: now,
          payload: {
            ...targetProjection.thread,
            createdChat: {
              creatorThreadId: command.parentThreadId,
              firstRunId: command.targetRunId,
              startup: "pending",
            },
            updatedAt: now,
          },
        });
      }
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.createdThreadTurnItem({ commandId: command.commandId }),
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "completed",
        title: targetProjection.thread.title,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "thread_created",
        targetThreadId: command.targetThreadId,
        targetRunId: command.targetRunId,
        targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
        targetModel: targetProjection.thread.modelSelection.model,
      };

      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  /**
   * Records or updates the card for a secret an agent asked the user for. The
   * item carries the request and its status only; the value goes straight to
   * the server's secret store and never through orchestration.
   */
  const dispatchSecretRequestRecord = Effect.fn("orchestrationV2.dispatch.secretRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "secret_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      if (!command.turnItemId.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Secret request turn item id ${command.turnItemId} must start with ${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}.`,
        });
      }
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "turnItems", "attempts", "providerTurns"], {
          runIds: [command.runId],
          attemptRunIds: [command.runId],
          turnItemIds: [command.turnItemId],
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (
        command.secretStatus !== "cancelled" &&
        (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This chat is archived or removed. Reopen it before answering.",
        });
      }
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined || run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existing !== undefined && existing.type !== "secret_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a secret request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Secret request ${command.turnItemId} belongs to another run.`,
        });
      }
      const now = yield* DateTime.now;
      // A request is answered once, and a retry finds its card as it was
      // asked: either one records the card unchanged.
      const unchanged =
        existing !== undefined &&
        (existing.secretStatus !== "pending" || command.secretStatus === "pending");
      const pending = command.secretStatus === "pending";
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId: command.nodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.secretStatus === "saved"
                ? "completed"
                : "cancelled",
            title: command.label,
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "secret_request",
            label: command.label,
            reason: command.reason,
            ...(command.placeholder === undefined ? {} : { placeholder: command.placeholder }),
            ...(command.apiKey === undefined ? {} : { apiKey: command.apiKey }),
            ...(command.delivery === undefined ? {} : { delivery: command.delivery }),
            ...(command.fields === undefined ? {} : { fields: command.fields }),
            secretStatus: command.secretStatus,
          };
      const answerNotice = command.answerNotice;
      if (
        !unchanged &&
        existing?.secretStatus === "pending" &&
        answerNotice !== undefined &&
        !pending
      ) {
        yield* Ref.update(effects, (pending) => [
          ...pending,
          {
            id: `effect:secret-request-answer:${command.turnItemId}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "secret-request.answered" as const,
              turnItemId: command.turnItemId,
              text: answerNotice,
              ...(command.answerNoticeSummary === undefined
                ? {}
                : { summary: command.answerNoticeSummary }),
            },
          },
        ]);
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId: command.nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  /**
   * Puts questions from the `ask_user` tool in the run as a pending question
   * the user answers with a message (`runtime-request.respond` on a message
   * request), the same shape as Codex's own async questions. A retry with the
   * same request id changes nothing.
   */
  const dispatchUserQuestionAsk = Effect.fn("orchestrationV2.dispatch.userQuestionAsk")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "user_question.ask" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    onCommit?: Array<() => void>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(
        command.threadId,
        ["runs", "attempts", "providerTurns", "runtimeRequests"],
        {
          runIds: [command.runId],
          attemptRunIds: [command.runId],
          runtimeRequestId: command.requestId,
        },
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run === undefined || run.rootNodeId !== command.nodeId) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
      });
    }
    if (projection.runtimeRequests.some((request) => request.id === command.requestId)) return;
    const now = yield* DateTime.now;
    const providerTurnId = providerTurnForRun(projection, run)?.id ?? null;
    const questionNodeId = NodeId.make(`node:user-question:${command.requestId}`);
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: questionNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: questionNodeId,
        threadId: command.threadId,
        runId: command.runId,
        parentNodeId: command.nodeId,
        rootNodeId: command.nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: run.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: command.requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* emitEvent({
      type: "runtime-request.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: questionNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: command.requestId,
        nodeId: questionNodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: questionNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: command.turnItemId,
        threadId: command.threadId,
        runId: command.runId,
        nodeId: questionNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: command.requestId,
        questions: command.questions,
        responseMode: "message",
      },
    });
    if (command.conditionalQuestions !== undefined) {
      const chain = initialConditionalQuestionChain({
        rootRequestId: command.requestId,
        threadId: command.threadId,
        runId: command.runId,
        rootNodeId: command.nodeId,
        questions: command.conditionalQuestions,
        initialQuestions: command.questions,
      });
      onCommit?.push(() => conditionalQuestions.set(chain));
    }
  });

  const dispatchRuntimeRequestRespond = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "runtime-request.respond" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    onCommit?: Array<() => void>,
  ) =>
    Effect.gen(function* () {
      const context = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      const runtimeRequest = context.request;
      if (runtimeRequest === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} was not found.`,
        });
      }
      if (runtimeRequest.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            runtimeRequest.status === "resolved"
              ? "This was already answered."
              : "This no longer needs an answer.",
        });
      }
      if (runtimeRequest.responseCapability.type === "not_resumable") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: runtimeRequest.responseCapability.reason,
        });
      }
      const providerSessionId =
        runtimeRequest.responseCapability.type === "live"
          ? runtimeRequest.responseCapability.providerSessionId
          : null;
      const providerSession = context.session;
      if (providerSessionId !== null && providerSession === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${providerSessionId} was not found.`,
        });
      }

      if (
        runtimeRequest.responseCapability.type === "message" &&
        command.decision !== "decline" &&
        command.decision !== "cancel"
      ) {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if (command.requireUnarchived && thread.archivedAt !== null) {
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            reason: "This chat was archived. Unarchive it to send your answer.",
          });
        }
        // The thread lock keeps this selection fixed through answer dispatch.
        // Refuse before resolving the question so it remains answerable.
        yield* assertProviderInstanceEnabled(
          yield* serverSettings.getProviderPolicy.pipe(Effect.orDie),
          {
            projectId: thread.projectId,
            instanceId: thread.modelSelection.instanceId,
          },
        );
        if (context.item?.type !== "user_input_request") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The question for this request was not found.",
          });
        }
        // The parent closes a finished task's cards under this same child lock.
        // An answer that gets here first must not start the child again. A turn
        // awaiting a retry, monitor or subagent still belongs to an open task.
        const runId = context.item.runId;
        if (
          runId !== null &&
          thread.lineage.relationshipToParent === "subagent" &&
          thread.lineage.parentEnvironmentId === undefined
        ) {
          const { runs } = yield* projectionStore
            .getThreadRecords(thread.id, ["runs"], { runIds: [runId] })
            .pipe(mapDispatchError(command));
          const run = runs.find((candidate) => candidate.id === runId);
          if (
            run &&
            isTerminalRunStatus(run.status) &&
            !(yield* delegatedTaskResultPending(thread.id, run.delegatedTaskId, runId))
          )
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "This task ended, so send a new message to follow up.",
            });
        }
      }
      const now = yield* DateTime.now;
      const resolvedRequest = {
        ...runtimeRequest,
        status: "resolved" as const,
        resolvedAt: now,
        ...(command.decision === undefined ? {} : { decision: command.decision }),
        ...(command.answers === undefined ? {} : { answers: command.answers }),
      };
      const emitEvent = emit(events, command);
      const requestNode = context.node;
      const resolvedNodeStatus =
        command.decision === "decline" || command.decision === "cancel"
          ? ("cancelled" as const)
          : ("completed" as const);
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
        nodeId: runtimeRequest.nodeId,
        ...(providerSession === undefined
          ? {}
          : {
              driver: providerSession.driver,
              providerInstanceId: providerSession.providerInstanceId,
            }),
        occurredAt: now,
        payload: resolvedRequest,
      });
      if (requestNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
          nodeId: requestNode.id,
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...requestNode,
            status: resolvedNodeStatus,
            completedAt: now,
          },
        });
      }

      const approvalTurnItem = context.item;
      if (approvalTurnItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(approvalTurnItem.runId === null ? {} : { runId: approvalTurnItem.runId }),
          ...(approvalTurnItem.nodeId === null ? {} : { nodeId: approvalTurnItem.nodeId }),
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...approvalTurnItem,
            ...(approvalTurnItem.type === "user_input_request" && command.answers !== undefined
              ? {
                  questionAnswer: {
                    requestId: command.requestId,
                    answers: command.answers ?? {},
                    attachmentsByQuestionId: command.attachmentsByQuestionId ?? {},
                    questionTextById: Object.fromEntries(
                      approvalTurnItem.questions.map((question) => [
                        question.id,
                        question.question,
                      ]),
                    ),
                    ...withPickedImages(approvalTurnItem.questions, command.answers),
                  },
                }
              : {}),
            status: resolvedNodeStatus,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      if (runtimeRequest.responseCapability.type === "message") {
        const chain = conditionalQuestions.get(command.requestId);
        if (resolvedNodeStatus === "cancelled") {
          if (chain !== undefined) {
            onCommit?.push(() => conditionalQuestions.delete(chain.currentRequestId));
          }
          return;
        }
        if (approvalTurnItem?.type !== "user_input_request") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The question for this request was not found.",
          });
        }
        const replies: string[] = [];
        const attachments: ChatAttachment[] = [];
        for (const question of approvalTurnItem.questions) {
          const rawAnswer = command.answers?.[question.id];
          const files = command.attachmentsByQuestionId?.[question.id] ?? [];
          // Option values are exact, so a blank value is still an answer when it names an option.
          const matchedBlankOption =
            typeof rawAnswer === "string" &&
            rawAnswer.trim().length === 0 &&
            !(rawAnswer === "" && files.length > 0)
              ? question.options.find((option) => option.value === rawAnswer)
              : undefined;
          const answer = matchedBlankOption?.label ?? messageAnswerText(rawAnswer);
          if (answer.length === 0 && files.length === 0) {
            if (question.required === false) continue;
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Answer each question before sending.",
            });
          }
          replies.push(answer ? `${question.question}\n${answer}` : question.question);
          attachments.push(...files);
        }
        if (replies.length === 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Enter an answer before sending.",
          });
        }
        let messageReplies: ReadonlyArray<string> = replies;
        let messageAttachments: ReadonlyArray<ChatAttachment> = attachments;
        if (chain !== undefined) {
          const step = advanceConditionalQuestionChain({
            chain,
            stepQuestions: approvalTurnItem.questions,
            answers: command.answers,
            attachmentsByQuestionId: command.attachmentsByQuestionId,
            selectedOptionLabelsByQuestionId: command.selectedOptionLabelsByQuestionId,
            formatAnswer: messageAnswerText,
          });
          if (step.kind === "next_step") {
            yield* dispatchUserQuestionAsk(
              {
                type: "user_question.ask",
                commandId: command.commandId,
                threadId: command.threadId,
                runId: chain.runId,
                nodeId: chain.rootNodeId,
                requestId: step.requestId,
                turnItemId: step.turnItemId,
                questions: step.questions,
              },
              events,
            );
            onCommit?.push(() => conditionalQuestions.advance(chain.currentRequestId, step.chain));
            return;
          }
          onCommit?.push(() => conditionalQuestions.delete(chain.currentRequestId));
          messageReplies = step.replies;
          messageAttachments = step.attachments;
        } else {
          const earlierStepIds = earlierConditionalStepRequestIds(command.requestId);
          if (earlierStepIds.length > 0) {
            const earlierItems: Array<
              Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>
            > = [];
            for (const earlierId of earlierStepIds) {
              const earlier = yield* projectionStore
                .getRuntimeResponseContext(command.threadId, earlierId)
                .pipe(
                  Effect.mapError(
                    () => new OrchestratorProjectionError({ threadId: command.threadId }),
                  ),
                );
              if (
                earlier.request?.status === "resolved" &&
                earlier.request.decision !== "cancel" &&
                earlier.request.decision !== "decline" &&
                earlier.item?.type === "user_input_request" &&
                earlier.item.questionAnswer !== undefined
              ) {
                earlierItems.push(earlier.item);
              }
            }
            if (earlierItems.length > 0) {
              const combined = combineRecoveredConditionalStepAnswers({
                earlierItems,
                currentQuestions: approvalTurnItem.questions,
                currentAnswers: command.answers,
                currentAttachmentsByQuestionId: command.attachmentsByQuestionId,
                formatAnswer: messageAnswerText,
              });
              messageReplies = combined.replies;
              messageAttachments = combined.attachments;
            }
          }
        }
        let dispatchMode: Extract<
          OrchestrationV2Command,
          { type: "message.dispatch" }
        >["dispatchMode"] = {
          type: "queue_after_active",
        };
        const {
          run: activeRun,
          providerThread: activeProviderThread,
          providerTurn: activeProviderTurn,
        } = yield* projectionStore
          .getRunningTurnContext(command.threadId)
          .pipe(mapDispatchError(command));
        if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
          const activeSession = yield* providerSessions
            .get(activeProviderThread.providerSessionId)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
          if (
            Option.isSome(activeSession) &&
            activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
          ) {
            dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
          }
        }
        // The resolution and normal message dispatch share one event transaction.
        return yield* dispatchMessage(
          {
            type: "message.dispatch",
            commandId: command.commandId,
            threadId: command.threadId,
            messageId: MessageId.make(`async-answer:${command.requestId}`),
            text: messageReplies.join("\n\n"),
            attachments: messageAttachments,
            createdBy: "user",
            creationSource: "server",
            dispatchMode,
          },
          events,
          effects,
          {
            answeredByUser: command.mcpCallerThreadId === undefined && (yield* UserClientCommand),
            answerToRunId: approvalTurnItem.runId ?? undefined,
          },
        );
      }
      if (providerSessionId === null) return;
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:runtime-request.respond:${command.requestId}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "runtime-request.respond",
            providerSessionId,
            requestId: command.requestId,
            ...(command.decision === undefined ? {} : { decision: command.decision }),
            ...(command.answers === undefined ? {} : { answers: command.answers }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    });

  const dispatchThreadUserInputDismiss = (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.dismiss" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    onCommit?: Array<() => void>,
  ) =>
    Effect.gen(function* () {
      const request = yield* projectionStore
        .getRuntimeRequest(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      if (request === undefined || request.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question has already been answered.",
        });
      }
      if (request.kind !== "user_input" || request.responseCapability.type !== "message") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question needs an answer. Answer it or stop the turn.",
        });
      }
      yield* dispatchRuntimeRequestRespond(
        {
          type: "runtime-request.respond",
          commandId: command.commandId,
          threadId: command.threadId,
          requestId: command.requestId,
          decision: "cancel",
        },
        events,
        effects,
        onCommit,
      );
    });

  /**
   * The user is filling in the card: `UnansweredQuestionReactor` waits from the item's
   * `updatedAt`. A card that closed meanwhile needs nothing, so that is no error.
   */
  const dispatchThreadUserInputKeepOpen = Effect.fn("orchestrationV2.dispatch.userInputKeepOpen")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.keep-open" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { request, item } = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      if (request?.status !== "pending" || item?.type !== "user_input_request") return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        occurredAt: now,
        payload: { ...item, updatedAt: now },
      });
    },
  );

  const dispatchQueuedMessagePromoteToSteer = (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* projectionStore
        .getMessageDispatchProjection(command.threadId, {
          targetRunId: command.targetRunId,
          needsRunHistory: false,
        })
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is not active.`,
        });
      }
      const queuedRun = projection.runs.find((candidate) => candidate.id === command.queuedRunId);
      if (queuedRun === undefined || queuedRun.status !== "queued") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Queued run ${command.queuedRunId} is not queued.`,
        });
      }
      const queuedRootNode =
        queuedRun.rootNodeId === null
          ? undefined
          : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
      const queuedAttempt =
        queuedRun.activeAttemptId === null
          ? undefined
          : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === queuedRun.userMessageId,
      );
      if (
        queuedRootNode === undefined ||
        queuedAttempt === undefined ||
        queuedMessage === undefined
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Queued run ${queuedRun.id} is missing message or execution state.`,
        });
      }
      const automatic =
        queuedMessage.delegatedCompletion !== undefined || queuedMessage.notification !== undefined;
      // Only the server moves its own news, into the turn it was queued for.
      if (
        automatic &&
        (!isAutomaticWakeMessage(queuedMessage) ||
          queuedRun.steerWhenLiveRunId !== command.targetRunId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Automatic completion deliveries cannot be promoted to Steer.",
        });
      }

      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...queuedRun,
          status: "cancelled",
          queuePosition: null,
          completedAt: now,
        },
      });
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...queuedAttempt,
          status: "cancelled",
          completedAt: now,
        },
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...queuedRootNode,
          status: "cancelled",
          completedAt: now,
        },
      });

      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        // News never carries a model choice of its own.
        modelSelection: automatic
          ? (projection.runs.find((run) => run.id === command.targetRunId)?.modelSelection ??
            queuedRun.modelSelection)
          : queuedRun.modelSelection,
        targetRunId: command.targetRunId,
        messageId: queuedMessage.id,
        text: queuedMessage.text,
        ...(queuedMessage.notification === undefined
          ? {}
          : { notification: queuedMessage.notification }),
        ...(queuedMessage.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: queuedMessage.delegatedCompletion }),
        attachments: queuedMessage.attachments,
        ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
        createdBy: queuedMessage.createdBy,
        creationSource: queuedMessage.creationSource,
        ...(queuedMessage.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: queuedMessage.scheduledTaskId }),
        ...threadSendFields(queuedMessage),
        forceRestart: false,
      });
    });

  const dispatchQueuedRunReorder = (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "messages"], {
          messageRoles: ["user"],
          queuedControls: true,
        })
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      const queuedRuns = queuedRunsInDeliveryOrder(projection);
      const moving = queuedRuns.find((run) => run.id === command.runId);
      if (moving === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not queued.`,
        });
      }
      const movingMessage = projection.messages.find(
        (candidate) => candidate.id === moving.userMessageId,
      );
      if (
        movingMessage?.delegatedCompletion !== undefined ||
        movingMessage?.notification !== undefined
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Automatic completion deliveries cannot be reordered.",
        });
      }
      const automaticRuns = queuedRuns.filter((run) => isAutomaticCompletionRun(projection, run));
      if (
        command.beforeRunId !== null &&
        automaticRuns.some((run) => run.id === command.beforeRunId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Queued messages cannot be reordered ahead of automatic completion delivery.",
        });
      }
      // Agent reorders permute only their own slots. Owner and other senders'
      // positions stay unchanged, even with interleaved messages.
      const sender = yield* AgentQueueOwner;
      const byId = new Map(projection.messages.map((m) => [m.id, m]));
      const reorderableRuns = queuedRuns.filter((run) => {
        if (!sender) return !isAutomaticCompletionRun(projection, run);
        const msg = byId.get(run.userMessageId);
        return msg !== undefined && ownsQueuedSend(sender, msg);
      });
      if (
        sender &&
        (!reorderableRuns.includes(moving) ||
          (command.beforeRunId !== null &&
            !reorderableRuns.some((r) => r.id === command.beforeRunId)))
      )
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "That message is not queued by this caller.",
        });
      const withoutMoving = reorderableRuns.filter((run) => run.id !== command.runId);
      // The first message another window saw may already have moved or started.
      const beforeIndex = command.toFront
        ? 0
        : command.beforeRunId === null
          ? withoutMoving.length
          : withoutMoving.findIndex((run) => run.id === command.beforeRunId);
      if (beforeIndex === -1) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Queue target ${command.beforeRunId} is not queued.`,
        });
      }
      if (reorderableRuns.indexOf(moving) === beforeIndex) return;
      const reordered = [
        ...withoutMoving.slice(0, beforeIndex),
        moving,
        ...withoutMoving.slice(beforeIndex),
      ];
      const slots = sender
        ? reorderableRuns.map((run) => run.queuePosition ?? run.ordinal)
        : movedQueueSlots(reordered, moving);
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      yield* Effect.forEach(
        reordered,
        (run, index) =>
          Effect.gen(function* () {
            const queuePosition = slots[index]!;
            if (run.queuePosition === queuePosition) {
              return;
            }
            yield* emitEvent({
              type: "run.updated",
              threadId: command.threadId,
              runId: run.id,
              ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                ...run,
                queuePosition,
              },
            });
          }),
        { concurrency: 1 },
      );
    });

  const dispatchQueuedRunCancel = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* projectionStore
        .getThreadRecords(
          command.threadId,
          ["runs", "messages", "nodes", "attempts", "turnItems"],
          {
            turnItemTypes: ["user_message"],
            messageRoles: ["user"],
            queuedControls: true,
            runIds: [command.runId],
          },
        )
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
      if (queuedRun === undefined || queuedRun.status !== "queued") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not queued.`,
        });
      }
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === queuedRun.userMessageId,
      );
      if (queuedMessage?.delegatedCompletion !== undefined) {
        const now = yield* DateTime.now;
        yield* disposeDelegatedCompletionCohort({
          command,
          events,
          projection: yield* getDelegatedCohortProjectionWithPendingEvents(
            command.threadId,
            yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]),
            queuedMessage.delegatedCompletion.parentRunId,
          ),
          parentRunId: queuedMessage.delegatedCompletion.parentRunId,
          disposition: "disposed",
          now,
        });
        return;
      }
      const queuedRootNode =
        queuedRun.rootNodeId === null
          ? undefined
          : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
      const queuedAttempt =
        queuedRun.activeAttemptId === null
          ? undefined
          : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);

      if (queuedMessage?.notification !== undefined) {
        yield* closeUnreadNotice(command, events, {
          threadId: command.threadId,
          messageId: queuedMessage.id,
        });
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      const previous =
        queuedMessage === undefined
          ? undefined
          : projection.turnItems.find(
              (item) => item.type === "user_message" && item.messageId === queuedMessage.id,
            );
      const previousIsOpen =
        previous !== undefined &&
        (previous.status === "idle" ||
          previous.status === "pending" ||
          previous.status === "running" ||
          previous.status === "waiting");
      // An edit can commit between the scheduler finding the queued run and withdrawing
      // it. Check under the chat lock before dropping the only copy of the changed text.
      const keepEdit =
        command.retainEditedMessage &&
        queuedMessage !== undefined &&
        DateTime.toEpochMillis(queuedMessage.updatedAt) !==
          DateTime.toEpochMillis(queuedMessage.createdAt);
      const retainMessage = command.retainMessage || keepEdit;
      if (retainMessage && queuedMessage !== undefined) {
        // A never-started queue has a message record but no transcript item yet.
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload:
            previous === undefined
              ? {
                  id: idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
                  threadId: command.threadId,
                  runId: queuedRun.id,
                  nodeId: queuedRun.rootNodeId,
                  providerThreadId: queuedRun.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: yield* nextTurnItemOrdinal(projection),
                  status: keepEdit ? "cancelled" : "completed",
                  title: "Cancelled queued message",
                  type: "user_message",
                  messageId: queuedMessage.id,
                  text: queuedMessage.text,
                  attachments: queuedMessage.attachments,
                  ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
                  createdBy: queuedMessage.createdBy,
                  creationSource: queuedMessage.creationSource,
                  ...(queuedMessage.scheduledTaskId === undefined
                    ? {}
                    : { scheduledTaskId: queuedMessage.scheduledTaskId }),
                  ...threadSendFields(queuedMessage),
                  inputIntent: "queued_turn",
                  startedAt: queuedMessage.createdAt,
                  completedAt: now,
                  updatedAt: now,
                }
              : previousIsOpen
                ? {
                    ...previous,
                    status: keepEdit ? "cancelled" : "completed",
                    title: previous.title ?? "Cancelled queued message",
                    startedAt: previous.startedAt ?? queuedMessage.createdAt,
                    completedAt: now,
                    updatedAt: now,
                  }
                : previous,
        });
      } else if (previousIsOpen) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...previous,
            status: "cancelled",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...queuedRun,
          ...(retainMessage ? { retainQueuedMessage: true as const } : {}),
          status: "cancelled",
          queuePosition: null,
          completedAt: now,
        },
      });
      if (queuedAttempt !== undefined && queuedRootNode !== undefined) {
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          nodeId: queuedRootNode.id,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...queuedAttempt,
            status: "cancelled",
            completedAt: now,
          },
        });
      }
      if (queuedRootNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          nodeId: queuedRootNode.id,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...queuedRootNode,
            status: "cancelled",
            completedAt: now,
          },
        });
      }
    });

  const dispatchQueuedRunEdit = (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      if (command.text.trim().length === 0) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Queued run ${command.runId} cannot be edited to an empty message.`,
        });
      }
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "messages", "turnItems"], {
          turnItemTypes: ["user_message"],
          messageRoles: ["user"],
          queuedControls: true,
          runIds: [command.runId],
        })
        .pipe(
          Effect.mapError(() => new OrchestratorProjectionError({ threadId: command.threadId })),
        );
      const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
      if (queuedRun === undefined || queuedRun.status !== "queued") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not queued.`,
        });
      }
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === queuedRun.userMessageId,
      );
      if (queuedMessage === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Queued run ${queuedRun.id} has no user message.`,
        });
      }
      if (
        queuedMessage.delegatedCompletion !== undefined ||
        queuedMessage.notification !== undefined
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Automatic completion deliveries cannot be edited.",
        });
      }
      const queuedTurnItem = projection.turnItems.find(
        (candidate) =>
          candidate.type === "user_message" && candidate.messageId === queuedMessage.id,
      );

      let now = yield* DateTime.now;
      // Schedule withdrawal recognizes edits by their timestamp, even when an
      // agent edits a queued message in the millisecond it arrived.
      if (
        queuedMessage.scheduledTaskId !== undefined &&
        DateTime.toEpochMillis(now) === DateTime.toEpochMillis(queuedMessage.createdAt)
      ) {
        now = DateTime.add(now, { milliseconds: 1 });
      }
      const emitEvent = emit(events, command);
      const editedAttachments =
        command.attachments === undefined ? {} : { attachments: command.attachments };
      let text = command.text;
      const referenced = new Set(
        collectComposerContextReferences(text).map((reference) => reference.contextId),
      );
      // An agent can reword its send without seeing attached comments or
      // selections. Preserve those links, but never add arguments to a command
      // or restore mentions, skills or access to another chat.
      if (
        queuedMessage.context &&
        command.context === undefined &&
        (yield* AgentQueueOwner) !== undefined &&
        !isSlashCommand(text)
      ) {
        const attachments = new Map(
          queuedMessage.context.records
            .filter((record) =>
              [
                "file",
                "image",
                "terminal",
                "review-comment",
                "element",
                "preview-annotation",
              ].includes(record.kind),
            )
            .map((record) => [record.contextId, record.kind]),
        );
        const missing: string[] = [];
        for (const link of collectComposerContextReferences(queuedMessage.text)) {
          if (referenced.has(link.contextId) || attachments.get(link.contextId) !== link.kind)
            continue;
          referenced.add(link.contextId);
          missing.push(link.source);
        }
        if (missing.length) text += "\n\n" + missing.join(" ");
      }
      const keptRecords = (queuedMessage.context?.records ?? []).filter(
        (record) =>
          typeof record === "object" &&
          record !== null &&
          "contextId" in record &&
          referenced.has(record.contextId as never),
      );
      const editedContext =
        command.context !== undefined
          ? command.context
          : keptRecords.length > 0
            ? { version: 1 as const, records: keptRecords }
            : undefined;
      const { context: _oldMessageContext, ...queuedMessageWithoutContext } = queuedMessage;
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...queuedMessageWithoutContext,
          text,
          ...editedAttachments,
          ...(editedContext ? { context: editedContext } : {}),
          updatedAt: now,
        },
      });
      if (queuedTurnItem !== undefined && queuedTurnItem.type === "user_message") {
        const { context: _oldItemContext, ...queuedTurnItemWithoutContext } = queuedTurnItem;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...queuedTurnItemWithoutContext,
            text,
            ...editedAttachments,
            ...(editedContext ? { context: editedContext } : {}),
            updatedAt: now,
          },
        });
      }
    });

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2ServerCommand,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          () => new OrchestratorProjectionError({ threadId: commandThreadId(command) }),
        ),
      );

  /** Archiving stops durable jobs. Ask again if one started after the user saw the list. */
  const openJobsReason = (threadId: ThreadId, known: ReadonlyArray<string> = []) =>
    Effect.gen(function* () {
      if (Option.isNone(monitors)) return undefined;
      const jobs = (yield* monitors.value.list(threadId)).filter(
        (monitor) => monitor.durable === true && monitor.state !== "stopping",
      );
      if (jobs.every((job) => known.includes(job.monitorId))) return undefined;
      return jobs.length === 1
        ? "This chat still runs 1 background job. Stop it first, or archive from the desktop app."
        : `This chat still runs ${jobs.length} background jobs. Stop them first, or archive from the desktop app.`;
    });

  /** Whether the user took back everything said in a chat they started and did not name. */
  const hasOnlyRolledBackRuns = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    thread: OrchestrationV2AppThread,
  ) =>
    thread.createdBy !== "user" ||
    thread.forkedFrom !== null ||
    thread.historyOrigin !== undefined ||
    thread.movedFrom !== undefined ||
    boxTitles.isByHand(thread.id)
      ? Effect.succeed(false)
      : loadProjectionForCommand(command, ["runs"]).pipe(
          Effect.map(
            ({ runs }) => runs.length > 0 && runs.every((run) => run.status === "rolled_back"),
          ),
        );

  /**
   * Brings back the queued messages the user typed that archiving the chat took out of its queue.
   * They are held, so nothing is sent until the user sends it.
   */
  const restoreArchivedQueue = (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.unarchive" | "message.dispatch" }
    >,
    archivedAt: DateTime.Utc,
    now: DateTime.Utc,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const cancelled = (yield* loadProjectionForCommand(command, ["runs"], {
        runsCancelledAt: archivedAt,
      })).runs.filter((run) => run.startedAt === null);
      if (cancelled.length === 0) return;
      const { messages, attempts, nodes } = yield* loadProjectionForCommand(
        command,
        ["messages", "attempts", "nodes"],
        {
          messageIds: cancelled.map((run) => run.userMessageId),
          unorderedMessages: true,
          attemptRunIds: cancelled.map((run) => run.id),
          nodeIds: cancelled.flatMap((run) => (run.rootNodeId === null ? [] : [run.rootNodeId])),
        },
      );
      const typed = new Set(
        messages
          .filter(
            (message) =>
              message.createdBy === "user" &&
              message.linkedPeer === undefined &&
              message.scheduledTaskId === undefined &&
              message.notification === undefined &&
              message.delegatedCompletion === undefined,
          )
          .map((message) => message.id),
      );
      const emitEvent = emit(events, command);
      for (const run of cancelled) {
        if (!typed.has(run.userMessageId)) continue;
        // The turn it was to steer into or cut short is over.
        const { steerWhenLiveRunId: _steer, sendNext: _next, ...waiting } = run;
        const base = {
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        };
        yield* emitEvent({
          ...base,
          type: "run.updated",
          payload: {
            ...waiting,
            status: "queued",
            queueHeld: true,
            queueHoldReason: manualHold,
            completedAt: null,
          },
        });
        const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
        if (attempt?.status === "cancelled")
          yield* emitEvent({
            ...base,
            type: "run-attempt.updated",
            nodeId: attempt.rootNodeId,
            payload: { ...attempt, status: "pending", completedAt: null },
          });
        const node = nodes.find((candidate) => candidate.id === run.rootNodeId);
        if (node?.status === "cancelled")
          yield* emitEvent({
            ...base,
            type: "node.updated",
            nodeId: node.id,
            payload: { ...node, status: "pending", completedAt: null },
          });
      }
    });

  const preparedRunState = (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "prepared-run.release"
          | "prepared-run.progress"
          | "prepared-run.fail"
          | "prepared-run.retry";
      }
    >,
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "attempts" | "nodes" | "providerThreads" | "turnItems"
    >,
  ) => {
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const attempt = projection.attempts.find((candidate) => candidate.id === run?.activeAttemptId);
    const rootNode = projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const preparationItem = projection.turnItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
        candidate.runId === command.runId &&
        candidate.type === "command_execution" &&
        candidate.input === WORKSPACE_PREPARATION_INPUT,
    );
    if (
      run?.status !== (command.type === "prepared-run.retry" ? "failed" : "preparing") ||
      attempt === undefined ||
      rootNode === undefined ||
      providerThread === undefined ||
      preparationItem === undefined
    ) {
      return null;
    }
    return { run, attempt, rootNode, providerThread, preparationItem } as const;
  };

  const dispatchPreparedRunProgress = (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.progress" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        {
          runIds: [command.runId],
          attemptRunIds: [command.runId],
          nodeRunIds: [command.runId],
          turnItemTypes: ["command_execution"],
          turnItemRunId: command.runId,
        },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          ...(command.workspaceLaunch === undefined ||
          state.preparationItem.workspaceLaunch !== undefined
            ? {}
            : { workspaceLaunch: command.workspaceLaunch }),
          title: command.phase === "worktree" ? "Preparing worktree" : "Starting setup script",
          updatedAt: now,
        },
      });
    });

  const dispatchPreparedRunRelease = (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.release" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        {
          runIds: [command.runId],
          attemptRunIds: [command.runId],
          nodeRunIds: [command.runId],
          turnItemTypes: ["command_execution"],
          turnItemRunId: command.runId,
        },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      if (needsWorktree(projection.thread)) return yield* missingWorktree(command);
      const now = yield* DateTime.now;
      const resolvedRuntimePolicy = yield* runtimePolicy
        .resolve({ thread: projection.thread, modelSelection: state.run.modelSelection })
        .pipe(mapDispatchError(command));
      const checkpointScope = yield* checkpointService
        .prepareRootRunScope({
          threadId: command.threadId,
          runId: state.run.id,
          rootNodeId: state.rootNode.id,
          providerThreadId: state.providerThread.id,
          cwd: resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
          createdAt: now,
        })
        .pipe(mapDispatchError(command));
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: checkpointScope,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.rootNode, checkpointScopeId: checkpointScope.id },
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          status: "completed",
          title: "Workspace ready",
          output: command.setupNotice ?? "Workspace preparation completed.",
          ...(command.setupNotice === undefined ? {} : { outputIndicatesFailure: true }),
          exitCode: 0,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.run, status: "starting" },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-turn.start:${state.run.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-turn.start", runId: state.run.id },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    });

  const dispatchPreparedRunFail = (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.fail" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        {
          runIds: [command.runId],
          attemptRunIds: [command.runId],
          nodeRunIds: [command.runId],
          turnItemTypes: ["command_execution"],
          turnItemRunId: command.runId,
        },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.attempt, status: "failed", completedAt: now },
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.rootNode, status: "failed", completedAt: now },
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          status: "failed",
          title: "Workspace preparation failed",
          output: command.failure.message,
          exitCode: 1,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: state.providerThread.driver,
            nativeItemId: `workspace-preparation-failure:${state.run.id}`,
          }),
          threadId: command.threadId,
          runId: state.run.id,
          nodeId: state.rootNode.id,
          providerThreadId: state.providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* nextTurnItemOrdinal(projection),
          status: "failed",
          title: "Workspace preparation failed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: {
            ...command.failure,
            code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
          },
        },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.run, status: "failed", completedAt: now },
      });
    });

  /**
   * Returns a run whose workspace preparation failed to preparing. The failure
   * item turns cancelled so clients stop offering the retry; ThreadLaunchService
   * runs the recorded preparation again once this commits.
   */
  const dispatchPreparedRunRetry = (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        {
          attemptRunIds: [command.runId],
          nodeRunIds: [command.runId],
          turnItemTypes: ["command_execution", "error"],
          turnItemRunId: command.runId,
        },
      );
      const state = preparedRunState(command, projection);
      const failureItem = projection.turnItems.find(
        (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
          candidate.type === "error" &&
          candidate.status === "failed" &&
          candidate.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
      );
      if (
        state === null ||
        state.run.workspacePreparation === undefined ||
        failureItem === undefined ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} has no failed workspace preparation to retry.`,
        });
      }
      if (projection.runs.some((run) => run.id !== state.run.id && isBlockingRun(run))) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Another run is active on this thread.",
        });
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      const scope = {
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
      };
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: { ...failureItem, status: "cancelled", updatedAt: now },
      });
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: {
          ...withoutPreparationResult(state.preparationItem),
          status: "running",
          title: WORKSPACE_PREPARATION_INPUT,
          completedAt: null,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        ...scope,
        type: "run-attempt.updated",
        payload: { ...state.attempt, status: "pending", completedAt: null },
      });
      yield* emitEvent({
        ...scope,
        type: "node.updated",
        payload: { ...state.rootNode, status: "pending", completedAt: null },
      });
      const retried = { ...state.run, status: "preparing" as const, completedAt: null };
      yield* emitEvent({ ...scope, type: "run.updated", payload: retried });
      // Messages held when this preparation failed follow the run again. A hold
      // from a later run (a stop, say) is not this failure's to release.
      const failureOwnsQueue = latestExecutedRun(projection.runs)?.id === state.run.id;
      for (const run of projection.runs) {
        if (!failureOwnsQueue || run.status !== "queued" || run.queueHeld !== true) continue;
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queueHeld: false, queueHoldReason: undefined },
        });
      }
      // The lead was told that the subagent failed, so this try has its own result to deliver.
      yield* recordFollowupTask(projection.thread, retried, command, events, now).pipe(
        mapDispatchError(command),
      );
    });

  /**
   * Ends the background work a settled thread still shows that no provider
   * process will report on: work on the provider thread whose interrupt just
   * returned (`stoppedProviderThreadId`), and work on provider threads with no
   * live session at all. Only the stopped run's work and older runs' is ended
   * (`throughRunOrdinal`); a later run's work is its own. A dead process's
   * roster goes too, as on restart.
   */
  const settleBackgroundWork = (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "nodes" | "subagents" | "turnItems" | "providerThreads"
    >;
    readonly movingAccount?: boolean;
    readonly stoppedProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
    readonly throughRunOrdinal: number;
    readonly now: DateTime.Utc;
  }) =>
    Effect.gen(function* () {
      const emitEvent = emit(input.events, input.command);
      const runOrdinals = new Map(input.projection.runs.map((run) => [run.id, run.ordinal]));
      const allocateEventId = () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        });
      const childThreadIds = new Set<ThreadId>();
      const liveness = new Map<string, boolean>();
      const hasLiveSession = (providerThreadId: OrchestrationV2ProviderThread["id"]) =>
        Effect.gen(function* () {
          const known = liveness.get(providerThreadId);
          if (known !== undefined) return known;
          const sessionId = input.projection.providerThreads.find(
            (candidate) => candidate.id === providerThreadId,
          )?.providerSessionId;
          const live =
            sessionId !== null &&
            sessionId !== undefined &&
            Option.isSome(
              yield* providerSessions
                .get(sessionId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
          liveness.set(providerThreadId, live);
          return live;
        });
      for (const item of pendingBackgroundTurnItems({
        turnItems: input.projection.turnItems,
        runs: input.projection.runs,
      })) {
        // Managed children own their lifecycle, independently of the provider process.
        if (item.type === "subagent" && item.origin === "app_owned") continue;
        // An item without a run counts as the stopped run's.
        const itemRunOrdinal = item.runId === null ? undefined : runOrdinals.get(item.runId);
        if (itemRunOrdinal !== undefined && itemRunOrdinal > input.throughRunOrdinal) continue;
        const providerThreadId = item.providerThreadId ?? null;
        if (
          providerThreadId !== null &&
          providerThreadId !== input.stoppedProviderThreadId &&
          (yield* hasLiveSession(providerThreadId))
        ) {
          continue;
        }
        const run = input.projection.runs.find((candidate) => candidate.id === item.runId);
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          ...(run === undefined ? {} : { providerInstanceId: run.providerInstanceId }),
          occurredAt: input.now,
          payload: {
            ...item,
            status: "interrupted",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
        if (item.type !== "subagent") continue;
        // A native subagent died with the process too: end its record, its own
        // thread's runless root turn, and the subagents it started there, which
        // a provider can record on that thread rather than this one.
        const dying: Array<{
          readonly projection: Pick<
            OrchestrationV2ThreadProjection,
            "nodes" | "subagents" | "turnItems"
          >;
          readonly subagent: Pick<
            Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
            "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
          >;
        }> = [{ projection: input.projection, subagent: item }];
        for (const { projection, subagent } of dying) {
          const ended = yield* endOrphanedNativeSubagent({
            projection,
            subagentId: subagent.subagentId,
            status: "interrupted",
            now: input.now,
            emitted: yield* Ref.get(input.events),
            allocateEventId,
          }).pipe(mapDispatchError(input.command));
          yield* Ref.update(input.events, (events) => [...events, ...ended]);
          const childThreadId = subagent.childThreadId;
          if (
            subagent.origin !== "provider_native" ||
            childThreadId === null ||
            childThreadIds.has(childThreadId)
          ) {
            continue;
          }
          childThreadIds.add(childThreadId);
          const child = yield* projectionStore
            .getThreadRecords(childThreadId, ["nodes", "providerTurns", "subagents", "turnItems"], {
              // Runless items are the subagent's; any run there is the user's own.
              liveNodesOnly: true,
              turnItemRunIds: [null],
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
              mapDispatchError(input.command),
            );
          if (child === null) continue;
          const childEnded = yield* endRunlessRootTurns({
            threadId: childThreadId,
            providerInstanceId: subagent.providerInstanceId,
            projection: child,
            status: "interrupted",
            now: input.now,
            emitted: yield* Ref.get(input.events),
            allocateEventId,
          }).pipe(mapDispatchError(input.command));
          yield* Ref.update(input.events, (events) => [...events, ...childEnded]);
          for (const nested of child.turnItems) {
            if (nested.type === "subagent") dying.push({ projection: child, subagent: nested });
          }
          // Workflow members have records and child roots without subagent turn items.
          for (const nested of child.subagents) {
            if (nested.origin === "provider_native" && nested.runId === null) {
              dying.push({
                projection: child,
                subagent: {
                  subagentId: nested.id,
                  origin: nested.origin,
                  childThreadId: nested.childThreadId,
                  providerInstanceId: nested.providerInstanceId,
                },
              });
            }
          }
        }
      }
      for (const providerThread of input.projection.providerThreads) {
        // A live process owns its roster and reports clearing it.
        if (
          (providerThread.pendingBackgroundTasks?.length ?? 0) === 0 ||
          (!(input.movingAccount && providerThread.id === input.stoppedProviderThreadId) &&
            (yield* hasLiveSession(providerThread.id)))
        ) {
          continue;
        }
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: input.command.threadId,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: input.now,
          payload: providerThreadStatusWrite({
            ...providerThread,
            status:
              providerThread.status === "active" &&
              providerThread.lastRunOrdinal !== null &&
              providerThread.lastRunOrdinal <= input.throughRunOrdinal
                ? "idle"
                : providerThread.status,
            pendingBackgroundTasks: [],
            updatedAt: input.now,
          }),
        });
      }
    });

  // A successful Stop may have no terminal event to ingest: the session or
  // native turn already died, or its final write failed when storage filled.
  const settleInterruptedRun = (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly forAccountMove?: boolean;
    readonly quietAccountMove?: boolean;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "runtimeRequests"
      | "messages"
      | "turnItems"
      | "providerThreads"
    >;
    readonly providerTurn: OrchestrationV2ProviderTurn;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly now: DateTime.Utc;
  }) =>
    Effect.gen(function* () {
      const attempt = input.projection.attempts.find(
        (candidate) => candidate.id === input.providerTurn.runAttemptId,
      );
      const run = input.projection.runs.find((candidate) => candidate.id === attempt?.runId);
      const rootNode = input.projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
      if (
        attempt === undefined ||
        run === undefined ||
        rootNode === undefined ||
        run.activeAttemptId !== attempt.id ||
        !(
          (run.status === "running" && attempt.status === "running") ||
          (input.forAccountMove && ["waiting", "completed", "cancelled"].includes(run.status))
        )
      )
        return;
      const emitEvent = emit(input.events, input.command);
      const base = {
        threadId: input.command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: input.now,
      };
      if (
        input.providerTurn.status === "running" ||
        (input.forAccountMove &&
          (input.providerTurn.status === "failed" || input.providerTurn.status === "cancelled"))
      ) {
        yield* emitEvent({
          ...base,
          type: "provider-turn.updated",
          payload: {
            ...input.providerTurn,
            status: "interrupted",
            completedAt: input.now,
          },
        });
      }
      yield* emitEvent({
        ...base,
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "interrupted",
          completedAt: input.now,
        },
      });
      const providerThread = input.projection.providerThreads.find(
        (candidate) => candidate.id === input.providerTurn.providerThreadId,
      );
      if (providerThread?.status === "active" && providerThread.lastRunOrdinal === run.ordinal) {
        yield* emitEvent({
          ...base,
          type: "provider-thread.updated",
          payload: providerThreadStatusWrite({
            ...providerThread,
            status: "idle",
            updatedAt: input.now,
          }),
        });
      }
      for (const message of input.projection.messages) {
        if (message.runId !== run.id || !message.streaming) continue;
        yield* emitEvent({
          ...base,
          ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
          type: "message.updated",
          payload: { ...message, streaming: false, updatedAt: input.now },
        });
      }
      const delegatedNodeIds = new Set(
        input.projection.subagents
          .filter((subagent) => subagent.origin === "app_owned")
          .map((subagent) => subagent.id),
      );
      // Callers load only tool and message items; the request cards close with the requests below.
      const requestCards = yield* projectionStore
        .getThreadRecords(run.threadId, ["turnItems"], {
          turnItemTypes: ["approval_request", "user_input_request"],
          turnItemRunIds: [run.id],
          turnItemStatuses: ["waiting"],
        })
        .pipe(mapDispatchError(input.command));
      const cascaded = yield* RunExecutionService.cascadeTerminalizeRunOwnedSubagents({
        run,
        status: "interrupted",
        completedAt: input.now,
        allocateEventId: () =>
          idAllocator.allocate.event({
            threadId: input.command.threadId,
            commandId: input.command.commandId,
          }),
        open: {
          subagents: new Map(
            input.projection.subagents
              .filter((task) => task.runId === run.id && task.origin !== "app_owned")
              .map((task) => [task.id, task]),
          ),
          nodes: new Map(
            input.projection.nodes
              .filter((node) => node.runId === run.id && !delegatedNodeIds.has(node.id))
              .map((node) => [node.id, node]),
          ),
          turnItems: new Map(),
          childTurnItems: new Map(
            [
              ...input.projection.turnItems.filter(
                (item) =>
                  item.runId === run.id &&
                  (item.type === "assistant_message" || item.type === "reasoning"),
              ),
              ...requestCards.turnItems,
            ].map((item) => [item.id, item]),
          ),
          linkedChildThreadIds: new Set([run.threadId]),
        },
      }).pipe(mapDispatchError(input.command));
      yield* Ref.update(input.events, (events) => [...events, ...cascaded]);
      for (const request of input.projection.runtimeRequests) {
        if (
          request.status !== "pending" ||
          !input.projection.nodes.some(
            (node) => node.id === request.nodeId && node.runId === run.id,
          )
        )
          continue;
        yield* emitEvent({
          ...base,
          nodeId: request.nodeId,
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: "cancelled",
            resolvedAt: input.now,
            responseCapability: { type: "not_resumable", reason: "The run was interrupted." },
          },
        });
      }
      if (providerThread !== undefined && !input.quietAccountMove) {
        yield* emitEvent({
          ...base,
          type: "turn-item.updated",
          payload: RunExecutionService.makeInterruptResultTurnItem({
            idAllocator,
            run,
            rootNode,
            providerThread,
            completedAt: input.now,
          }),
        });
      }
      const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } = run;
      yield* emitEvent({
        ...base,
        type: "run.updated",
        payload: {
          ...runWithoutDelegatedCompletion,
          status: "interrupted",
          completedAt: input.now,
        },
      });
      const scopeId = rootNode.checkpointScopeId;
      if (scopeId !== null) {
        yield* Ref.update(input.effects, (effects) => [
          ...effects,
          {
            id: `effect:checkpoint.capture:${run.id}`,
            commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
            threadId: input.command.threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId,
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
      // A provider that never ended its turn may never answer its steers either. Retire them
      // with the interrupted run, or its checkpoint and the next send wait on them forever.
      // An account move carries its own steers across.
      return input.forAccountMove
        ? undefined
        : ({
            effectTypes: ["provider-turn.steer"],
            reason: `Run ${run.id} was interrupted during steer delivery.`,
          } as const);
    });

  /**
   * Whether Stop reached a run, as its interrupt request records. Its agent can call tools
   * until the provider stops it, and a slow call can land after that, but nothing it starts
   * may outlive the Stop. A restart continuation of that run must not start either.
   */
  const runWasStopped = (threadId: ThreadId, runId: RunId, was = stopWasRequested) =>
    projectionStore
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [runId],
      })
      .pipe(Effect.map(({ turnItems }) => was(turnItems)));

  const interruptRequestOf = (threadId: ThreadId, runId: RunId) =>
    projectionStore
      .getTurnItem({
        threadId,
        itemId: idAllocator.derive.runSignalTurnItem({ runId, signal: "interrupt-request" }),
      })
      .pipe(Effect.map((item) => (item?.type === "run_interrupt_request" ? item : undefined)));

  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => runWasStopped(threadId, runId).pipe(mapDispatchError(command));

  /** For what only a chat's agent asks for. Its call can land after the turn that made it ended. */
  const refuseStoppedAgent = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    wasStopped = stopWasRequested,
  ) {
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [] }),
      }),
      mapDispatchError(command),
    );
    const latest = latestExecutedRun(runs);
    if (
      latest !== null &&
      (yield* runWasStopped(threadId, latest.id, wasStopped).pipe(mapDispatchError(command)))
    )
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${threadId} was stopped.`,
      });
  });

  /** An idle Stop can still end the work an earlier Stop reply left running. */
  const markStoppedRun = Effect.fnUntraced(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" | "checkpoint.rollback" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly now: DateTime.Utc;
    readonly cleanup?: true;
  }) {
    const { command, events, thread, run, now } = input;
    if (run.rootNodeId === null || run.providerThreadId === null) return;
    const pendingItems = (yield* Ref.get(events)).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    const onlyReply = "keepHelpers" in command && command.keepHelpers === true;
    const alreadyStopped = onlyReply ? stopWasRequested : allWorkWasStopped;
    if (
      alreadyStopped(pendingItems.filter((item) => item.runId === run.id)) ||
      (yield* runWasStopped(thread.id, run.id, alreadyStopped).pipe(mapDispatchError(command)))
    ) {
      return;
    }
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: thread.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      ...(input.cleanup ? { cleanup: true as const } : {}),
      occurredAt: now,
      payload: {
        id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-request" }),
        threadId: thread.id,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread, turnItems: pendingItems }),
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        ...(onlyReply ? { keepHelpers: true as const } : {}),
        message: ("reason" in command ? command.reason : undefined) ?? "Interrupt requested",
      },
    });
  });

  /**
   * What Stop holds besides the run it interrupts: durable queued messages wait for the
   * user, buffered provider wakes are cancelled, and the thread's pull request watches end.
   * Every wake its delegated tasks still owe is dropped, since Stop stops those tasks too.
   * `cohortRunIds` are dropped even when they owe nothing, like a plain interrupt's.
   * Answers whether a dropped wake has output that the provider still holds.
   */
  const holdStoppedThread = (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
    readonly stoppingBackgroundSession?: ProviderSessionId | null;
    readonly cohortRunIds: ReadonlyArray<RunId>;
    readonly now: DateTime.Utc;
  }) =>
    Effect.gen(function* () {
      const emitEvent = emit(input.events, input.command);
      const { thread, runs, subagents } = input.projection;
      const queuedRuns = runs.filter((run) => run.status === "queued");
      const queuedMessages =
        queuedRuns.length === 0
          ? []
          : (yield* projectionStore
              .getThreadRecords(thread.id, ["messages"], {
                messageIds: queuedRuns.map((run) => run.userMessageId),
                unorderedMessages: true,
              })
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: thread.id, cause }),
                ),
              )).messages;
      const bufferedMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              isBufferedProviderNotification(message) ||
              (isAutomaticWakeMessage(message) &&
                message.notification?.source.kind === "command") ||
              appOwnedMonitorGeneration(message) !== undefined,
          )
          .map((message) => message.id),
      );
      for (const run of runs) {
        yield* updateAutomaticProviderRetry(input.command, input.events, run, "cancelled");
        // A resumed queue can have a lower ordinal than a pending continuation source.
        // Stop must reach those sources even when interrupting the resumed run succeeds.
        if (
          run.status === "cancelled" &&
          (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(input.command)))
        ) {
          yield* markStoppedRun({ ...input, thread, run });
        }
        if (run.status !== "queued") continue;
        // Explicit Stop discards queued command exits too, even when the text survives restart.
        if (bufferedMessageIds.has(run.userMessageId)) {
          yield* dispatchQueuedRunCancel(
            {
              type: "queued-run.cancel",
              commandId: input.command.commandId,
              threadId: thread.id,
              runId: run.id,
            },
            input.events,
          );
          continue;
        }
        if (
          run.queueHoldReason?.kind === "background_work" &&
          run.queueHoldReason.providerSessionId === input.stoppingBackgroundSession
        )
          continue;
        if (run.queueHeld && run.queueHoldReason?.kind === "manual") continue;
        yield* emitEvent({
          type: "run.updated",
          threadId: thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: input.now,
          payload: { ...run, queueHeld: true, queueHoldReason: manualHold },
        });
      }
      const pullRequests = thread.pullRequests ?? [];
      if (pullRequests.some((link) => link.watch !== undefined)) {
        yield* emitEvent({
          type: "thread.pull-request-synced",
          threadId: thread.id,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...thread,
            pullRequests: pullRequests.map((link) => withPullRequestWatch(link, undefined)),
          },
        });
      }
      const cohortRunIds = new Set(input.cohortRunIds);
      for (const run of runs) {
        if (run.delegatedCompletion?.delivery != null) cohortRunIds.add(run.id);
      }
      for (const task of subagents) {
        const delivery = task.completionDelivery?.state;
        if (
          task.origin === "app_owned" &&
          task.runId !== null &&
          delivery !== "acknowledged" &&
          delivery !== "delivered" &&
          delivery !== "disposed"
        ) {
          cohortRunIds.add(task.runId);
        }
      }
      // Each disposal reads the events the ones before it wrote.
      for (const parentRunId of cohortRunIds) {
        if (!hasDelegatedCohort(input.projection, parentRunId)) continue;
        yield* disposeDelegatedCompletionCohort({
          command: input.command,
          events: input.events,
          projection: yield* getDelegatedCohortProjectionWithPendingEvents(
            thread.id,
            input.events,
            parentRunId,
          ),
          parentRunId,
          disposition: "stopped",
          now: input.now,
        });
      }
      return queuedMessages.some(isBufferedProviderNotification);
    });

  /**
   * Stop for a thread with no turn it can interrupt: what waits there is held. It records that
   * Stop reached `target` and the thread's last executed run, so a late tool call from their
   * agent starts nothing.
   */
  const holdUninterruptedThread = (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">,
    target?: OrchestrationV2Run,
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const executed = latestExecutedRun(projection.runs);
      const reached = new Map<RunId, OrchestrationV2Run>();
      if (target !== undefined) reached.set(target.id, target);
      if (executed !== null && !hasLiveRun({ runs: [executed] }))
        reached.set(executed.id, executed);
      for (const run of reached.values()) {
        // An idle Stop still bars late tool calls without reviving the thread.
        const idle =
          run.id !== target?.id &&
          !(yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command)));
        yield* markStoppedRun({
          command,
          events,
          thread: projection.thread,
          run,
          now,
          ...(idle ? { cleanup: true as const } : {}),
        });
      }
      yield* holdStoppedThread({ command, events, projection, cohortRunIds: [], now });
    });

  const dispatchBackgroundWorkSettle = (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "thread.background-work.settle" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    Effect.gen(function* () {
      const readError = Effect.mapError(
        (cause: ProjectionStoreV2Error) =>
          new OrchestratorProjectionError({ threadId: command.threadId, cause }),
      );
      const stopped = yield* projectionStore
        .getProviderControlContext(command.threadId, {
          providerThreadId: command.providerThreadId,
          providerTurnId: command.providerTurnId,
        })
        .pipe(readError);
      const stoppedAttemptId = stopped.providerTurn?.runAttemptId;
      const projection = yield* projectionStore
        .getThreadRecords(
          command.threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "subagents",
            "runtimeRequests",
            "turnItems",
            "providerThreads",
          ],
          {
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
            turnItemStatuses: ["pending", "running", "waiting"],
            liveNodesOnly: true,
            pendingRuntimeRequestsOnly: true,
            stopWork: {
              attemptIds: stoppedAttemptId == null ? [] : [stoppedAttemptId],
              subagentIds: command.subagent === undefined ? [] : [command.subagent.id],
            },
          },
        )
        .pipe(readError);
      if (command.subagent !== undefined) {
        const outcome = command.subagent.outcome;
        const subagent = projection.subagents.find((task) => task.id === command.subagent?.id);
        if (
          subagent?.origin !== "provider_native" ||
          !["pending", "running", "waiting"].includes(subagent.status) ||
          (subagent.startedAt !== null &&
            DateTime.toEpochMillis(subagent.startedAt) >
              DateTime.toEpochMillis(command.subagent.stoppedAt))
        )
          return;
        const now = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({
            threadId: command.threadId,
            commandId: command.commandId,
          });
        const ended = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.id,
          result: outcome.result,
          status: outcome.status,
          completedAt: outcome.completedAt,
          now,
          emitted: yield* Ref.get(events),
          allocateEventId,
        }).pipe(mapDispatchError(command));
        yield* Ref.update(events, (current) => [...current, ...ended]);
        if (subagent.childThreadId !== null) {
          const child = yield* projectionStore
            .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
              liveNodesOnly: true,
              turnItemRunIds: [null],
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
              mapDispatchError(command),
            );
          if (child !== null) {
            const childEnded = yield* endRunlessRootTurns({
              threadId: subagent.childThreadId,
              providerInstanceId: subagent.providerInstanceId,
              projection: child,
              status: outcome.status,
              completedAt: outcome.completedAt,
              now,
              emitted: yield* Ref.get(events),
              allocateEventId,
            }).pipe(mapDispatchError(command));
            yield* Ref.update(events, (current) => [...current, ...childEnded]);
          }
        }
        return;
      }
      const stoppedRunId = projection.attempts.find(
        (attempt) => attempt.id === stopped.providerTurn?.runAttemptId,
      )?.runId;
      const stoppedRun = projection.runs.find((run) => run.id === stoppedRunId);
      if (
        stoppedRun === undefined ||
        (["preparing", "starting", "running"].includes(stoppedRun.status) &&
          stoppedRun.activeAttemptId !== stopped.providerTurn?.runAttemptId)
      )
        return;
      const now = yield* DateTime.now;
      let cancellation;
      const move = yield* EffectOutbox.pendingAccountMove(effectOutbox, stoppedRun.id).pipe(
        mapDispatchError(command),
      );
      const moving = move !== undefined;
      if (
        stopped.providerTurn !== undefined &&
        (stoppedRun.status === "running" ||
          (moving && stoppedRun.status === "cancelled") ||
          // A turn that finished before the move's interrupt reached it keeps its outcome.
          (move?.settled === true && ["waiting", "completed"].includes(stoppedRun.status)))
      ) {
        const output = yield* projectionStore
          .getThreadRecords(command.threadId, ["messages", "nodes", "turnItems"], {
            messageRunIds: [stoppedRun.id],
            messageRoles: ["assistant"],
            unorderedMessages: true,
            nodeRunIds: [stoppedRun.id],
            turnItemRunIds: [stoppedRun.id],
            turnItemTypes: ["assistant_message", "reasoning"],
            turnItemStatuses: ["pending", "running", "waiting"],
          })
          .pipe(mapDispatchError(command));
        cancellation = yield* settleInterruptedRun({
          command,
          projection: {
            ...projection,
            messages: output.messages,
            nodes: output.nodes,
            turnItems: [...projection.turnItems, ...output.turnItems].toSorted(
              (left, right) =>
                left.ordinal - right.ordinal ||
                (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
            ),
          },
          providerTurn: stopped.providerTurn,
          forAccountMove: moving,
          quietAccountMove: move?.quiet === true,
          events,
          effects,
          now,
        });
      }
      // A new turn may have started since Stop; its work is not this Stop's.
      if (
        projection.runs.some(
          (run) =>
            run.id !== stoppedRun.id &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        )
      ) {
        return cancellation;
      }
      yield* settleBackgroundWork({
        command,
        events,
        projection,
        movingAccount: moving,
        stoppedProviderThreadId: command.providerThreadId,
        throughRunOrdinal: stoppedRun.ordinal,
        now,
      });
      return cancellation;
    });

  const dispatchSubagentStop = (
    command: Extract<OrchestrationV2Command, { readonly type: "subagent.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "subagents", "providerThreads", "providerTurns"],
        { runIds: [command.runId], subagentIds: [command.subagentId] },
      );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      const subagent = projection.subagents.find(
        (candidate) => candidate.id === command.subagentId,
      );
      if (
        subagent === undefined ||
        subagent.runId !== command.runId ||
        subagent.origin !== "provider_native" ||
        subagent.driver !== "claudeAgent" ||
        subagent.nativeTaskRef?.strength !== "strong" ||
        subagent.nativeTaskRef.nativeId === null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This subagent cannot be stopped on its own.",
        });
      }
      if (!["pending", "running", "waiting"].includes(subagent.status)) return;
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run?.providerThreadId,
      );
      const providerTurn = projection.providerTurns.findLast(
        (candidate) => candidate.providerThreadId === providerThread?.id,
      );
      if (
        providerThread?.providerSessionId == null ||
        providerTurn === undefined ||
        providerThread.driver !== subagent.driver ||
        providerThread.providerInstanceId !== subagent.providerInstanceId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This subagent cannot be stopped on its own.",
        });
      }
      const providerSessionId = providerThread.providerSessionId;
      const nativeTaskId = subagent.nativeTaskRef.nativeId;
      const now = yield* DateTime.now;
      // The effect can repair stale projections only after the provider confirms an outcome.
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId: subagent.id,
        providerInstanceId: subagent.providerInstanceId,
        occurredAt: now,
        payload: { ...subagent, updatedAt: now },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:subagent.stop:${subagent.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-turn.interrupt",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            subagent: { id: subagent.id, nativeTaskId },
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
      return;
    });

  const dispatchRunInterrupt = (
    command: Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    forAccountMove = false,
    quietAccountMove = false,
  ) =>
    Effect.gen(function* () {
      const threadRecords = yield* loadProjectionForCommand(
        command,
        [
          "runs",
          "providerThreads",
          "providerTurns",
          "attempts",
          "turnItems",
          "subagents",
          "runtimeRequests",
        ],
        // Thread-wide, like the Waiting strip: a settled thread's background
        // work can belong to an earlier run than the one Stop targets.
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
          pendingRuntimeRequestsOnly: true,
          stopWork: { runIds: [command.runId] },
        },
      );
      let run = threadRecords.runs.find((candidate) => candidate.id === command.runId);
      if (command.sendQueuedRunId !== undefined) {
        if (
          command.keepHelpers !== true ||
          command.holdQueue === true ||
          (run?.status !== "running" && run?.status !== "waiting") ||
          (yield* stopReachedRun(command, command.threadId, run.id))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The active turn has changed. Check the queue and try again.",
          });
        }
        const queuedRun = threadRecords.runs.find(
          (candidate) => candidate.id === command.sendQueuedRunId && candidate.status === "queued",
        );
        const message =
          queuedRun === undefined
            ? undefined
            : (yield* loadProjectionForCommand(command, ["messages"], {
                messageIds: [queuedRun.userMessageId],
              })).messages[0];
        if (
          queuedRun === undefined ||
          message?.createdBy !== "user" ||
          message.notification !== undefined ||
          message.delegatedCompletion !== undefined ||
          threadRecords.runs.some(
            (run) => run.status === "queued" && (run.queueHeld === true || run.sendNext === true),
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "This message is no longer ready to send from the queue.",
          });
        }
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: queuedRun.id,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: yield* DateTime.now,
          payload: { ...queuedRun, sendNext: true },
        });
        // The provider can finish between the click and dispatch. Its checkpoint
        // still gates the queue, so keep the selection and leave the turn alone.
        if (run.status === "waiting") return undefined;
      }
      // An agent's interrupt: it ends this turn and holds nothing else.
      const plainInterrupt =
        !forAccountMove && command.holdQueue !== true && command.keepHelpers !== true;
      if (
        !forAccountMove &&
        run !== undefined &&
        ((command.holdQueue === true &&
          command.keepHelpers !== true &&
          run.automaticProviderRetry?.status === "started") ||
          threadRecords.runs.some(
            (candidate) => candidate.delegatedLimitContinuationOfRunId === run?.id,
          ) ||
          threadRecords.runs.some((candidate) => candidate.restartContinuationOfRunId === run?.id))
      ) {
        // A client can press Stop on the pending source just as the scheduler
        // admits its continuation. Follow only that work's automatic lineage.
        const retryRunIds = new Set([run.id]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const candidate of threadRecords.runs) {
            const parent =
              candidate.providerRetryContinuationOfRunId ??
              candidate.restartContinuationOfRunId ??
              candidate.delegatedLimitContinuationOfRunId;
            if (parent === undefined || !retryRunIds.has(parent) || retryRunIds.has(candidate.id))
              continue;
            retryRunIds.add(candidate.id);
            changed = true;
          }
        }
        const successor = threadRecords.runs.findLast(
          (candidate) =>
            retryRunIds.has(candidate.id) &&
            (candidate.status === "preparing" ||
              candidate.status === "starting" ||
              candidate.status === "running" ||
              candidate.status === "waiting" ||
              candidate.automaticProviderRetry?.status === "scheduled"),
        );
        const latest = latestExecutedRun(threadRecords.runs);
        if (
          successor !== undefined &&
          (latest === null || retryRunIds.has(latest.id) || !runRanAfter(latest, successor))
        ) {
          run = successor;
        }
      }
      const recovery = threadRecords.thread.limitRecovery;
      if (
        !forAccountMove &&
        command.keepHelpers !== true &&
        run?.status === "failed" &&
        recovery?.runId === run.id &&
        recovery.delegated !== undefined
      ) {
        const now = yield* DateTime.now;
        yield* markStoppedRun({ command, events, thread: threadRecords.thread, run, now });
        yield* holdStoppedThread({
          command,
          events,
          projection: threadRecords,
          cohortRunIds: [run.id],
          now,
        });
        return;
      }
      if (
        run?.automaticProviderRetry?.status === "scheduled" ||
        // A restart or a new sign-in is about to go on with this turn. Both drop at the mark.
        (plainInterrupt &&
          run !== undefined &&
          run.status !== "interrupted" &&
          isTerminalRunStatus(run.status) &&
          ((yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command))) ||
            (run.status === "failed" &&
              waitsForSignIn(
                run,
                (yield* loadProjectionForCommand(command, ["turnItems"], {
                  turnItemRunIds: [run.id],
                  turnItemTypes: SIGN_IN_WAIT_ITEMS,
                })).turnItems,
              ))))
      ) {
        const now = yield* DateTime.now;
        yield* markStoppedRun({ command, events, thread: threadRecords.thread, run, now });
        if (command.holdQueue === true && command.keepHelpers !== true) {
          yield* holdStoppedThread({
            command,
            events,
            projection: threadRecords,
            cohortRunIds: [run.id],
            now,
          });
        } else if (command.keepHelpers !== true) {
          yield* updateAutomaticProviderRetry(command, events, run, "cancelled");
          if (hasDelegatedCohort(threadRecords, run.id))
            yield* disposeDelegatedCompletionCohort({
              command,
              events,
              projection: yield* getDelegatedCohortProjectionWithPendingEvents(
                command.threadId,
                events,
                run.id,
              ),
              parentRunId: run.id,
              disposition: "stopped",
              keepRemoteWork: true,
              now,
            });
        }
        return undefined;
      }
      if (
        !forAccountMove &&
        run?.status === "interrupted" &&
        (yield* EffectOutbox.pendingAccountMove(effectOutbox, run.id).pipe(
          mapDispatchError(command),
        ))
      ) {
        const now = yield* DateTime.now;
        yield* markStoppedRun({ command, events, thread: threadRecords.thread, run, now });
        if (command.holdQueue)
          yield* holdStoppedThread({
            command,
            events,
            projection: threadRecords,
            cohortRunIds: [run.id],
            now,
          });
        return;
      }
      // Everything else Stop ends belongs to the run it stops.
      const runRecords =
        run === undefined
          ? { nodes: [], messages: [], turnItems: [] }
          : yield* loadProjectionForCommand(command, ["nodes", "messages", "turnItems"], {
              nodeRunIds: [run.id],
              messageRunIds: [run.id],
              unorderedMessages: true,
              turnItemRunIds: [run.id],
              turnItemTypes: ["assistant_message", "reasoning"],
              turnItemStatuses: ["pending", "running", "waiting"],
            });
      const projection = {
        ...threadRecords,
        nodes: runRecords.nodes,
        messages: runRecords.messages,
        // In the order one read of both slices returns them.
        turnItems: [...threadRecords.turnItems, ...runRecords.turnItems].toSorted(
          (left, right) =>
            left.ordinal - right.ordinal || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
        ),
      };
      const rootNode =
        run?.rootNodeId === null
          ? undefined
          : projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
      const providerThread =
        run?.providerThreadId === null
          ? undefined
          : projection.providerThreads.find((candidate) => candidate.id === run?.providerThreadId);
      const hasBackgroundWork =
        run !== undefined && backgroundWorkInterruptTarget(projection)?.id === run.id;
      // A failed start has no provider turn. Background work still belongs
      // to the provider thread, so Stop reaches its latest accepted turn.
      const providerTurn =
        projection.providerTurns.findLast(
          (candidate) =>
            candidate.runAttemptId === run?.activeAttemptId &&
            (forAccountMove ||
              run?.status === "running" ||
              candidate.status === "running" ||
              hasBackgroundWork),
        ) ??
        (hasBackgroundWork
          ? projection.providerTurns.findLast(
              (candidate) => candidate.providerThreadId === run?.providerThreadId,
            )
          : undefined);
      if (run === undefined || rootNode === undefined || providerThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not interruptible.`,
        });
      }
      const now = yield* DateTime.now;
      const completionMessage =
        projection.messages.find((candidate) => candidate.id === run.userMessageId) ??
        (yield* loadProjectionForCommand(command, ["messages"], {
          messageIds: [run.userMessageId],
        })).messages[0];
      const completionCohortRunId = completionMessage?.delegatedCompletion?.parentRunId ?? run.id;
      // Stop holds the rest of the thread too. A plain interrupt only drops the wakes owed by
      // this run's delegated tasks, or on a wake run, by the cohort that woke it.
      const stopRemainingWork = () =>
        command.keepHelpers === true
          ? Effect.succeed(false)
          : command.holdQueue === true
            ? holdStoppedThread({
                command,
                events,
                projection,
                ...(hasBackgroundWork && !isBlockingRun(run)
                  ? { stoppingBackgroundSession: providerThread.providerSessionId }
                  : {}),
                cohortRunIds: [completionCohortRunId],
                now,
              })
            : Effect.gen(function* () {
                if (!hasDelegatedCohort(threadRecords, completionCohortRunId)) return false;
                yield* disposeDelegatedCompletionCohort({
                  command,
                  events,
                  projection: yield* getDelegatedCohortProjectionWithPendingEvents(
                    command.threadId,
                    events,
                    completionCohortRunId,
                  ),
                  parentRunId: completionCohortRunId,
                  disposition: "stopped",
                  keepRemoteWork: true,
                  now,
                });
                return false;
              });

      const emitEvent = emit(events, command);
      const earlierRequest =
        command.keepHelpers === true && !forAccountMove
          ? yield* interruptRequestOf(command.threadId, run.id).pipe(mapDispatchError(command))
          : undefined;
      // A Stop that already ended everything stays one.
      const endsOnlyReply =
        command.keepHelpers === true &&
        !forAccountMove &&
        (earlierRequest === undefined || !allWorkWasStopped([earlierRequest]));
      const interruptRequestItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.runSignalTurnItem({
          runId: run.id,
          signal: "interrupt-request",
        }),
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerThreadId: providerThread.id,
        providerTurnId: providerTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        ...(forAccountMove ? { forAccountMove: true } : {}),
        ...(endsOnlyReply ? { keepHelpers: true } : {}),
        ...(endsOnlyReply && (command.sendQueuedRunId !== undefined || earlierRequest?.sendsNext)
          ? { sendsNext: true }
          : {}),
        message: command.reason ?? "Interrupt requested",
      };

      // Background work can outlive a provider switch, such as a Codex dev
      // server left running when the thread moved to Claude. Stop also reaches
      // each other live provider thread that owns pending work; that
      // interrupt's settle follow-up ends what its provider leaves behind.
      // Work on a dead session is settled with this run's below.
      const otherProviderInterrupts: Array<PendingOrchestrationEffectV2> = [];
      if (command.keepHelpers !== true && (hasBackgroundWork || command.holdQueue === true)) {
        const runOrdinals = new Map(
          projection.runs.map((candidate) => [candidate.id, candidate.ordinal]),
        );
        const runOrdinalOf = (item: (typeof projection.turnItems)[number]) =>
          item.runId === null ? -1 : (runOrdinals.get(item.runId) ?? -1);
        // Each provider thread is interrupted at its latest pending work: that
        // turn's run bounds the settle follow-up, which must cover all of the
        // thread's work. The target comes from the item's provider turn, since
        // a native subagent item names its own provider thread but its
        // parent's turn; interrupting the parent's turn reaches the subagent.
        const latestTurnByProviderThread = new Map<
          OrchestrationV2ProviderThread["id"],
          { readonly turn: (typeof projection.providerTurns)[number]; readonly runOrdinal: number }
        >();
        for (const item of pendingBackgroundTurnItems({
          turnItems: projection.turnItems,
          runs: projection.runs,
        })) {
          const turn = projection.providerTurns.find(
            (candidate) => candidate.id === item.providerTurnId,
          );
          if (turn === undefined) continue;
          // This run's own interrupt reaches its provider thread, unless it has no turn yet.
          if (turn.providerThreadId === providerThread.id && providerTurn !== undefined) continue;
          const runOrdinal = runOrdinalOf(item);
          const latest = latestTurnByProviderThread.get(turn.providerThreadId);
          if (latest === undefined || runOrdinal > latest.runOrdinal) {
            latestTurnByProviderThread.set(turn.providerThreadId, { turn, runOrdinal });
          }
        }
        for (const { turn } of latestTurnByProviderThread.values()) {
          const owner = projection.providerThreads.find(
            (candidate) => candidate.id === turn.providerThreadId,
          );
          if (owner === undefined || owner.providerSessionId === null) continue;
          const ownerSession = yield* providerSessions
            .get(owner.providerSessionId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isNone(ownerSession)) continue;
          otherProviderInterrupts.push({
            id: `effect:${command.commandId}:provider-turn.interrupt:${turn.id}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: owner.providerSessionId,
              providerThreadId: owner.id,
              providerTurnId: turn.id,
            },
          });
        }
      }

      if (
        providerTurn === undefined &&
        (run.status === "preparing" || run.status === "starting" || run.status === "running")
      ) {
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === run.activeAttemptId,
        );
        if (attempt === undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Run ${command.runId} has no active attempt to interrupt.`,
          });
        }
        const interruptResultItem: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({
            runId: run.id,
            signal: "interrupt-result",
          }),
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: interruptRequestItem.id,
          ordinal: interruptRequestItem.ordinal + 1,
          status: "interrupted",
          title: "Interrupted",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_result",
          message: "Run interrupted before provider start",
        };
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: interruptRequestItem,
        });
        if (!quietAccountMove)
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: interruptResultItem,
          });
        const preparationItem = projection.turnItems.find(
          (
            candidate,
          ): candidate is Extract<
            OrchestrationV2TurnItem,
            { readonly type: "command_execution" }
          > =>
            candidate.runId === run.id &&
            candidate.type === "command_execution" &&
            candidate.input === WORKSPACE_PREPARATION_INPUT &&
            candidate.status === "running",
        );
        if (preparationItem !== undefined) {
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...preparationItem,
              status: "interrupted",
              title: "Workspace preparation interrupted",
              output: command.reason ?? "Interrupted before provider start",
              completedAt: now,
              updatedAt: now,
            },
          });
        }
        const slowStart =
          run.status === "starting"
            ? openProviderStartItem(
                (yield* loadProjectionForCommand(command, ["turnItems"], {
                  turnItemIds: [providerStartItemId(run.id)],
                })).turnItems,
                run.id,
              )
            : undefined;
        if (slowStart !== undefined)
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: endProviderStartItem(slowStart, "interrupted", now),
          });
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...attempt, status: "interrupted", completedAt: now },
        });
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...rootNode, status: "interrupted", completedAt: now },
        });
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "interrupted", completedAt: now },
        });
        // Stop cancels a pending restart, so it must end the turn that restart could not stop.
        const supersededTurn = projection.providerTurns.findLast(
          (candidate) =>
            candidate.status === "running" &&
            projection.attempts.some(
              (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
            ),
        );
        const supersededOwner =
          supersededTurn === undefined
            ? undefined
            : projection.providerThreads.find(
                (candidate) => candidate.id === supersededTurn.providerThreadId,
              );
        if (
          supersededTurn !== undefined &&
          supersededOwner !== undefined &&
          supersededOwner.providerSessionId !== null &&
          Option.isSome(
            yield* providerSessions
              .get(supersededOwner.providerSessionId)
              .pipe(Effect.orElseSucceed(() => Option.none())),
          )
        ) {
          const id = `effect:${command.commandId}:provider-turn.interrupt:${supersededTurn.id}`;
          if (!otherProviderInterrupts.some((effect) => effect.id === id)) {
            otherProviderInterrupts.push({
              id,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-turn.interrupt",
                providerSessionId: supersededOwner.providerSessionId,
                providerThreadId: supersededOwner.id,
                providerTurnId: supersededTurn.id,
              },
            });
          }
        }
        // The run never got a turn of its own, so the cancelled wake's output is dropped through the
        // thread's last turn. A provider that still holds it would never ask for the next wake.
        if (yield* stopRemainingWork()) {
          const lastTurn = projection.providerTurns.findLast(
            (candidate) => candidate.providerThreadId === providerThread.id,
          );
          if (lastTurn !== undefined && providerThread.providerSessionId !== null) {
            const id = `effect:${command.commandId}:provider-turn.interrupt:${lastTurn.id}`;
            const planned = otherProviderInterrupts.findIndex((effect) => effect.id === id);
            // Takes the place of the same turn's interrupt when one is planned already.
            otherProviderInterrupts.splice(
              planned < 0 ? otherProviderInterrupts.length : planned,
              1,
              {
                id,
                commandId: command.commandId,
                threadId: command.threadId,
                request: {
                  type: "provider-turn.interrupt",
                  providerSessionId: providerThread.providerSessionId,
                  providerThreadId: providerThread.id,
                  providerTurnId: lastTurn.id,
                  cancelsWakes: true,
                },
              },
            );
          }
        }
        const scopeId = rootNode.checkpointScopeId;
        yield* Ref.update(effects, (existing) => [
          ...existing,
          ...otherProviderInterrupts,
          ...(scopeId === null
            ? []
            : [
                {
                  id: `effect:checkpoint.capture:${run.id}`,
                  commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                  threadId: command.threadId,
                  request: { type: "checkpoint.capture", runId: run.id, scopeId },
                } satisfies PendingOrchestrationEffectV2,
              ]),
        ]);
        return {
          effectTypes: ["provider-turn.start", "provider-turn.restart"],
          reason: `Run ${run.id} was interrupted before its provider turn started.`,
          stoppedAttemptId: attempt.id,
        } satisfies CancelUnsettledEffects;
      }

      if (providerTurn === undefined) {
        // The turn ended as Stop was pressed, so there is nothing to interrupt, but the queue and
        // the subagents that wait behind it are still Stop's. A turn that already runs has its own.
        if (
          !forAccountMove &&
          command.holdQueue === true &&
          command.keepHelpers !== true &&
          !hasLiveRun(projection)
        ) {
          yield* holdUninterruptedThread(command, events, projection);
          return {
            effectTypes: ["provider-continuation.await"],
            reason: command.reason ?? "Thread was stopped.",
          } satisfies CancelUnsettledEffects;
        }
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not interruptible.`,
        });
      }
      // A dead session cannot report a terminal event for either a running
      // turn or a settled turn's background work. Stop ends both locally.
      const sessionOption =
        providerThread.providerSessionId === null
          ? Option.none()
          : yield* providerSessions.get(providerThread.providerSessionId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProviderAdapterError({
                    commandId: command.commandId,
                    providerInstanceId: run.providerInstanceId,
                    cause,
                  }),
              ),
            );
      if (Option.isNone(sessionOption)) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: interruptRequestItem,
        });
        yield* stopRemainingWork();
        const cancellation = yield* settleInterruptedRun({
          command,
          projection,
          providerTurn,
          events,
          effects,
          now,
          forAccountMove,
          quietAccountMove,
        });
        yield* settleBackgroundWork({
          command,
          events,
          projection,
          stoppedProviderThreadId: providerThread.id,
          throughRunOrdinal: run.ordinal,
          now,
        });
        yield* Ref.update(effects, (existing) => [...existing, ...otherProviderInterrupts]);
        return cancellation;
      }
      if (providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider thread ${providerThread.id} has no active provider session.`,
        });
      }
      const providerSessionId = providerThread.providerSessionId;
      yield* enforceCommandPolicy(command)(
        commandPolicy.ensureInterrupt({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: run.providerInstanceId,
          capabilities: sessionOption.value.providerSession.capabilities,
        }),
      );

      // Open interrupt edge cases are tracked in https://github.com/pingdotgg/t3code/issues/15013.
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* stopRemainingWork();
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-turn.interrupt:${providerTurn.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-turn.interrupt",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            // `holdStoppedThread` cancels the wake runs that wait in this queue.
            ...(command.holdQueue === true && command.keepHelpers !== true
              ? { cancelsWakes: true }
              : {}),
          },
        } satisfies PendingOrchestrationEffectV2,
        ...otherProviderInterrupts,
      ]);
      return undefined;
    });

  /**
   * Stop for a thread whatever it is doing, the way the Stop button stops the run it
   * shows: the running turn (or one whose background work is still pending) is interrupted,
   * and the rest of the thread is held. A turn that cannot be interrupted still leaves the
   * thread held. Stop also stops its delegated tasks once it commits.
   */
  const dispatchThreadStop = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "providerThreads", "turnItems", "subagents"], {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
          stopWork: {},
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (projection.thread.deletedAt !== null) return undefined;
      // Queued after the interrupt, since a thread's effects run in order.
      const stopDelegatedTasks =
        command.stopDelegatedTasks === false ||
        !projection.subagents.some(
          (task) => task.origin === "app_owned" && task.childThreadId !== null,
        )
          ? Effect.void
          : Ref.update(effects, (existing) => [...existing, delegatedTasksStopEffect(command)]);
      const cancelContinuation = (existing?: CancelUnsettledEffects): CancelUnsettledEffects => ({
        ...existing,
        effectTypes: [...(existing?.effectTypes ?? []), "provider-continuation.await" as const],
        reason: existing?.reason ?? command.reason ?? "Thread was stopped.",
      });
      const target =
        projection.runs.findLast(
          (run) =>
            run.status === "preparing" || run.status === "starting" || run.status === "running",
        ) ?? backgroundWorkInterruptTarget(projection);
      if (target !== undefined) {
        const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
        const interrupted = yield* Effect.exit(
          dispatchRunInterrupt(
            {
              type: "run.interrupt",
              commandId: command.commandId,
              threadId: command.threadId,
              runId: target.id,
              holdQueue: true,
              ...(command.reason === undefined ? {} : { reason: command.reason }),
            },
            interruptEvents,
            interruptEffects,
          ),
        );
        // A failed interrupt may have written part of its events, so they are kept apart.
        if (Exit.isSuccess(interrupted)) {
          const written = yield* Ref.get(interruptEvents);
          const enqueued = yield* Ref.get(interruptEffects);
          yield* Ref.update(events, (existing) => [...existing, ...written]);
          yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
          yield* stopDelegatedTasks;
          return cancelContinuation(interrupted.value);
        }
        yield* Effect.logWarning("thread.stop could not interrupt the running turn", {
          threadId: command.threadId,
          runId: target.id,
          cause: interrupted.cause,
        });
      }
      yield* holdUninterruptedThread(command, events, projection, target);
      yield* stopDelegatedTasks;
      return cancelContinuation();
    });

  const dispatchCheckpointRollback = (
    command: Extract<OrchestrationV2Command, { readonly type: "checkpoint.rollback" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) =>
    Effect.gen(function* () {
      const projection = yield* loadProjectionForCommand(
        command,
        ["providerThreads", "checkpoints", "checkpointScopes", "runs", "providerTurns", "attempts"],
        { rollback: { checkpointId: command.checkpointId, phase: "request" } },
      );
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      if (providerThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "No active provider thread exists for rollback.",
        });
      }
      if (providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider thread ${providerThread.id} has no provider session.`,
        });
      }

      const modelSelection = projection.thread.modelSelection;
      const targetCheckpoint = projection.checkpoints.find(
        (candidate) => candidate.id === command.checkpointId,
      );
      if (targetCheckpoint === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} was not found.`,
        });
      }
      // A missing checkpoint (workspace without git) still allows a
      // conversation-only rewind; files are never restored from it.
      if (targetCheckpoint.status !== "ready" && targetCheckpoint.status !== "missing") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} is ${targetCheckpoint.status} and cannot be restored.`,
        });
      }
      const restoreFiles = targetCheckpoint.status === "ready" && command.restoreFiles !== false;
      const targetScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === targetCheckpoint.scopeId,
      );
      if (targetScope === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint scope ${targetCheckpoint.scopeId} was not found.`,
        });
      }
      if (targetScope.id !== command.scopeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to scope ${targetScope.id}, not ${command.scopeId}.`,
        });
      }
      if (restoreFiles) {
        const isolated = yield* isCheckpointRestoreIsolated(projection.thread, targetScope, {
          projects,
          path,
          fileSystem,
          projections: projectionStore,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (!isolated)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: SHARED_WORKSPACE_RESTORE_MESSAGE,
          });
      }

      const seen = command.throughRunOrdinal;
      // Its words would be gone for good: only what the person saw comes back to them.
      if (
        seen !== undefined &&
        projection.runs.some(
          (run) =>
            run.ordinal > seen &&
            run.status !== "queued" &&
            run.status !== "rolled_back" &&
            !(run.status === "cancelled" && run.startedAt === null),
        )
      )
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "A later turn came in before the rollback.",
        });

      const plan = planRollback(projection, targetCheckpoint.appRunOrdinal ?? 0);
      if (plan === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Cannot roll back to checkpoint ${targetCheckpoint.id}: its provider turn is unavailable.`,
        });
      }
      // A native command kept on restart is no longer in its provider session.
      // Undoing the turn that names it would leave it running without its history.
      const kept = plan.discardedRuns.flatMap((run) =>
        (run.restartCancelledBackgroundWork ?? []).filter((entry) => entry.monitorId !== undefined),
      );
      if (kept.length && Option.isSome(monitors)) {
        const jobs = yield* monitors.value.list(command.threadId);
        if (
          jobs.some(
            (job) =>
              job.durable &&
              job.state !== "stopping" &&
              kept.some(
                ({ monitorId, id }) =>
                  monitorId === job.monitorId ||
                  (id !== undefined && job.adoptedFrom?.includes(id)),
              ),
          )
        )
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            reason: "Wait for the background job or stop it before undoing this turn.",
          });
      }
      for (const { providerThread: rewound, required } of plan.rewinds) {
        if (!required) continue;
        const { providerInstanceId, providerSessionId } = rewound;
        const capabilities = yield* providerAdapters.get(providerInstanceId).pipe(
          Effect.flatMap((adapter) => adapter.getCapabilities()),
          Effect.mapError(
            (cause) =>
              new OrchestratorProviderAdapterError({
                commandId: command.commandId,
                providerInstanceId,
                cause,
              }),
          ),
        );
        yield* enforceCommandPolicy(command)(
          commandPolicy.ensureRollback({
            commandId: command.commandId,
            threadId: command.threadId,
            providerInstanceId,
            capabilities,
          }),
        );
        // A dedicated session can replace its whole process on rewind. Refuse before
        // requesting a file restore. Shared servers handle the affected turns themselves.
        if (
          providerSessionId !== null &&
          !capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
          (yield* sessionHasBackgroundWork({ id: providerSessionId, capabilities }, [rewound]))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Wait for background work or press Stop, then try again.",
          });
        }
      }

      const now = yield* DateTime.now;
      // A restart may be about to go on with the turn this takes back.
      const cutRunId = yield* effectOutbox
        .pendingRestartContinuation(command.threadId)
        .pipe(mapDispatchError(command));
      const cutRun =
        cutRunId === undefined
          ? undefined
          : (projection.runs.find((run) => run.id === cutRunId) ??
            (yield* loadProjectionForCommand(command, ["runs"], { runIds: [cutRunId] })).runs[0]);
      if (cutRun !== undefined)
        yield* markStoppedRun({ command, events, thread: projection.thread, run: cutRun, now });
      // This rollback becomes the only one whose failure the thread records.
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          rollbackRequestId: command.commandId,
          rollbackFailure: null,
          updatedAt: now,
        },
      });
      yield* emit(
        events,
        command,
      )({
        type: "checkpoint.rollback-requested",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          scopeId: targetScope.id,
          checkpointId: targetCheckpoint.id,
          requestedAt: now,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-thread.rollback:${providerThread.id}:${targetCheckpoint.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-thread.rollback",
            ...(restoreFiles ? {} : { restoreFiles: false }),
            ...(modelSelection.instanceId === providerThread.providerInstanceId
              ? {}
              : { selectedInstanceId: modelSelection.instanceId }),
            asked: rollbackScope(projection.runs),
            providerThreadId: providerThread.id,
            checkpointId: targetCheckpoint.id,
            scopeId: targetScope.id,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    });

  /**
   * Records a provider rollback that failed after every retry, so clients
   * waiting on it stop and show the reason. A newer rollback clears it, and a
   * late failure from a rollback it superseded is rejected.
   */
  const dispatchCheckpointRollbackFail = (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "checkpoint.rollback.fail" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) =>
    Effect.gen(function* () {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return;
      const now = yield* DateTime.now;
      if (command.filesUncertain === true) {
        const { runs } = yield* loadProjectionForCommand(command, ["runs"]);
        const run = runs
          .filter((candidate) => candidate.status !== "rolled_back" && candidate.completedAt)
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .at(-1);
        // On the last turn, so rewinding again takes it away.
        if (run !== undefined) {
          const at = run.completedAt ?? now;
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId: run.id,
                signal: "rewind-interrupted",
              }),
              type: "system_notice",
              threadId: thread.id,
              message: command.message,
              runId: run.id,
              nodeId: null,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: yield* projectionStore
                .getNextTurnItemOrdinal(thread.id)
                .pipe(mapDispatchError(command)),
              status: "completed",
              title: "Rewind interrupted",
              // The turn ended long before; its work time must not grow.
              startedAt: at,
              completedAt: at,
              updatedAt: now,
            },
          });
        }
      }
      if (thread.rollbackRequestId !== command.requestId) {
        if (command.filesUncertain !== undefined) return;
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Rollback ${command.requestId} is no longer the thread's current rollback.`,
        });
      }
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          rollbackFailure: { requestId: command.requestId, message: command.message },
          updatedAt: now,
        },
      });
    });

  /**
   * Parent thread of an app-owned delegated child, or undefined when the thread is not
   * one. Only an adoption changes it, holding the old and new parents' locks, so a caller
   * that writes the parent takes its lock through `withAppOwnedParentLock`.
   */
  const appOwnedSubagentParentThreadId = (childThreadId: ThreadId) =>
    Effect.gen(function* () {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentEnvironmentId === undefined &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    });

  /**
   * Runs `use` under the lock of a delegated child's app-owned parent; none when the
   * child has none. An adoption can move the child while this waits for the lock, so the
   * parent is read again under it and the right lock taken.
   */
  const withAppOwnedParentLock = <A, E, R>(
    childThreadId: ThreadId,
    use: (parentThreadId: ThreadId) => Effect.Effect<A, E, R>,
  ): Effect.Effect<Option.Option<A>, E | OrchestratorProjectionError, R> =>
    Effect.gen(function* () {
      const readParent = appOwnedSubagentParentThreadId(childThreadId).pipe(
        // A missing thread has no parent to lock. Let dispatch record or replay its rejection.
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(undefined) }),
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const parentThreadId = yield* readParent;
        if (parentThreadId === undefined) return Option.none();
        const result = yield* threadDispatch.withLock(
          parentThreadId,
          Effect.gen(function* () {
            if ((yield* readParent) !== parentThreadId) return undefined;
            return Option.some(yield* use(parentThreadId));
          }),
        );
        if (result !== undefined) return result;
      }
      return yield* new OrchestratorProjectionError({
        threadId: childThreadId,
        cause: "The subagent kept moving between chats.",
      });
    });

  /**
   * A run with a pending restart continuation has no outcome yet: restart
   * reconciliation cancelled it mid-turn, or cancelled the background work a
   * settled turn was waiting on. The continuation's own run settles it, or
   * RestartContinuation recovers the thread when it declines to continue.
   */
  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox
      .get(`effect:restart-continuation:${run.id}`)
      .pipe(
        Effect.map(
          Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
        ),
      );

  /** Whether an automatic retry of this failed run is due or has begun. */
  const awaitsRetry = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const retry = run.automaticProviderRetry?.status;
    if (run.status !== "failed" || retry !== "started") return retry === "scheduled";
    // A retry that failed keeps the "started" of the run it repeats, so look for a next one.
    const { runs } = yield* projectionStore.getThreadRecords(run.threadId, ["runs"]);
    return runs.some((next) => next.providerRetryContinuationOfRunId === run.id);
  });

  /**
   * A quiet end or the end of background work gives the provider time to continue.
   * A remote subagent at its limit also holds its result until the check for a retry.
   */
  const awaitsProviderContinuation = (run: OrchestrationV2Run) =>
    Effect.forEach(
      [`effect:provider-continuation:${run.id}`, backgroundWakeContinuationEffectId(run.id)],
      (effectId) =>
        effectOutbox
          .get(effectId)
          .pipe(
            Effect.map(
              Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
            ),
          ),
    ).pipe(Effect.map((pending) => pending.includes(true)));

  /**
   * A delegated child's result is held while its result run, or a run after it
   * that a second restart cut before it started, still has a continuation pending:
   * a restart's, or one the agent starts by itself after a quiet end.
   */
  const childAwaitsContinuation = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) =>
    Effect.forEach(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      (run) =>
        awaitsRestartContinuation(run).pipe(
          Effect.flatMap((pending) =>
            pending ? Effect.succeed(true) : awaitsProviderContinuation(run),
          ),
        ),
    ).pipe(Effect.map((pending) => pending.includes(true)));

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentThread: OrchestrationV2AppThread;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly pendingSubagents?: ReadonlyArray<OrchestrationV2Subagent>;
    readonly now: DateTime.Utc;
  }) {
    const taskDelivery = input.updatedTask.completionDelivery;
    const cohort = input.parentRun?.delegatedCompletion;
    // Stop, an interrupt and archiving drop the wake of a subagent that still works. How it ended
    // is told with the next message, like a result that nobody had read: else a lead that was
    // told to go on would wait for reports that no longer come.
    if (
      !isTerminalDelegatedTaskStatus(input.task.status) &&
      input.task.cancellationRequested !== true &&
      (taskDelivery === undefined ||
        taskDelivery.state === "pending" ||
        taskDelivery.state === "disposed") &&
      input.parentRun !== undefined &&
      input.parentRun.status !== "rolled_back" &&
      input.parentThread.deletedAt === null &&
      (cohort?.disposition === "stopped" || input.parentThread.archivedAt !== null)
    ) {
      // A turn may have said already that it was stopped. Then only a result is still news.
      const heardBy = taskDelivery?.observedByRunId ?? null;
      const finished = input.updatedTask.status === "completed";
      const { runs: carriers } =
        heardBy !== null || !finished
          ? { runs: [] }
          : yield* mapDelegatedCompletionError(
              projectionStore.getThreadRecords(input.parentThread.id, ["runs"], {
                recoveryRuns: "carriers",
              }),
            );
      const saidBy = carriers.findLast((run) => run.carriedTaskIds?.includes(input.task.id));
      return {
        task: {
          ...input.updatedTask,
          completionDelivery:
            heardBy !== null && !finished
              ? { state: "acknowledged" as const, observedByRunId: heardBy }
              : {
                  state: "pending" as const,
                  observedByRunId: heardBy ?? saidBy?.id ?? null,
                  withNextTurn: true,
                },
        },
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    // delivered ownership has already settled through a completed wake run.
    // A later wake-policy upgrade must not re-claim the task or offer again.
    if (
      taskDelivery?.state === "acknowledged" ||
      taskDelivery?.state === "delivered" ||
      taskDelivery?.state === "disposed" ||
      taskDelivery?.withNextTurn === true
    ) {
      return {
        task: input.updatedTask,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    if (
      input.parentRun === undefined ||
      input.parentThread.archivedAt !== null ||
      input.parentThread.deletedAt !== null ||
      (cohort !== undefined && cohort.disposition !== "open")
    ) {
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: {
            state: "disposed" as const,
            observedByRunId: null,
          },
        },
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    // settled_only defers to a blocking delegate_task wait, which lives only as
    // long as the turn that spawned the task. Once that turn is over (a restart
    // continues it as a new run), nothing else delivers the result.
    if (
      (input.task.completionWake ?? "settled_only") === "settled_only" &&
      hasLiveRun({ runs: [input.parentRun] })
    ) {
      return {
        task: input.updatedTask,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }

    const delivery = cohort?.delivery ?? null;
    if (delivery !== null) {
      const threadId = input.parentThread.id;
      const message = (yield* mapDelegatedCompletionError(
        projectionStore.getThreadRecords(threadId, ["messages"], {
          messageIds: [delivery.messageId],
        }),
      )).messages[0];
      const deliveryRun =
        message?.runId == null
          ? undefined
          : (yield* mapDelegatedCompletionError(
              projectionStore.getThreadRecords(threadId, ["runs"], { runIds: [message.runId] }),
            )).runs[0];
      if (deliveryRun?.status === "queued" && deliveryRun.userMessageId === delivery.messageId) {
        const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
        const pendingSubagents = input.pendingSubagents ?? [];
        const pendingIds = new Set(pendingSubagents.map((candidate) => candidate.id));
        const lookupIds = delivery.taskIds.filter(
          (id) => id !== input.task.id && !pendingIds.has(id),
        );
        const { subagents } =
          lookupIds.length === 0
            ? { subagents: [] }
            : yield* mapDelegatedCompletionError(
                projectionStore.getThreadRecords(threadId, ["subagents"], {
                  subagentIds: lookupIds,
                }),
              );
        const nextCohort = {
          ...cohort!,
          delivery: {
            ...delivery,
            taskIds,
          },
        };
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "claimed" as const,
              observedByRunId: null,
            },
          },
          parentRun: delegatedCompletionWrite(input.parentRun, nextCohort),
          message:
            message === undefined
              ? undefined
              : {
                  ...message,
                  text: delegatedCompletionWakeDetail(
                    taskIds,
                    [input.updatedTask, ...pendingSubagents, ...subagents],
                    teamBoard?.completion,
                  ),
                  delegatedCompletion: {
                    parentRunId: input.parentRun.id,
                    generation: delivery.generation,
                    taskIds,
                  },
                  updatedAt: input.now,
                },
          offer: false,
        };
      }
      if (deliveryRun !== undefined && isBlockingRun(deliveryRun)) {
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "pending" as const,
              observedByRunId: null,
            },
          },
          parentRun: undefined,
          message: undefined,
          offer: false,
        };
      }
      if (deliveryRun !== undefined) {
        // The terminal-run listener owns reconciliation of a completed wake.
        // A sibling that wins the parent lock first remains pending for the
        // successor that listener reserves, rather than creating a competing
        // delivery.
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "pending" as const,
              observedByRunId: null,
            },
          },
          parentRun: undefined,
          message: undefined,
          offer: false,
        };
      }
      const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
      const nextCohort = {
        ...cohort!,
        delivery: {
          ...delivery,
          taskIds,
        },
      };
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: {
            state: "claimed" as const,
            observedByRunId: null,
          },
        },
        parentRun: delegatedCompletionWrite(input.parentRun, nextCohort),
        message: undefined,
        offer: true,
      };
    }

    const generation = cohort?.nextGeneration ?? 1;
    const messageId = yield* mapDelegatedCompletionError(
      idAllocator.allocate.message({
        threadId: input.parentRun.threadId,
        ordinal:
          (yield* mapDelegatedCompletionError(
            projectionStore.getMessageCount(input.parentRun.threadId),
          )) + 1,
      }),
    );
    const nextCohort = {
      disposition: "open" as const,
      nextGeneration: generation + 1,
      delivery: {
        generation,
        messageId,
        taskIds: [input.task.id],
      },
    };
    return {
      task: {
        ...input.updatedTask,
        completionDelivery: {
          state: "claimed" as const,
          observedByRunId: null,
        },
      },
      parentRun: delegatedCompletionWrite(input.parentRun, nextCohort),
      message: undefined,
      offer: true,
    };
  });

  const dispatchRemoteSubagentSync = Effect.fn("orchestrationV2.dispatch.remoteSubagentSync")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { type: "delegated_task.remote.sync" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const runIds = command.task.runId === null ? [] : [command.task.runId];
      // Only the task's own node and card. A task's run never changes, so its card is
      // among that run's items, and its delivery message is found by ID.
      const parentProjection = yield* projectionStore.getThreadRecords(
        command.threadId,
        ["runs", "subagents", "providerTurns", "nodes", "turnItems", "attempts"],
        {
          runIds,
          attemptRunIds: runIds,
          providerTurnRunIds: runIds,
          subagentIds: [command.task.id],
          nodeIds: [command.task.id],
          turnItemNodeIds: [command.task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const previous = parentProjection.subagents.find((task) => task.id === command.task.id);
      if (
        command.task.threadId !== command.threadId ||
        command.task.origin !== "app_owned" ||
        command.task.remote === undefined ||
        command.task.childThreadId === null ||
        (previous !== undefined &&
          (previous.remote === undefined ||
            previous.childThreadId !== command.task.childThreadId ||
            // Until it starts there, another of the owner's computers can still take it.
            (previous.status !== "pending" &&
              previous.remote.environmentId !== command.task.remote.environmentId)))
      )
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Invalid remote subagent record.",
        });
      if (previous !== undefined && isTerminalDelegatedTaskStatus(previous.status)) return;
      if (previous === undefined) {
        const owner = yield* projectionStore.getSubagentOwnerThreadId(command.task.id);
        if (owner !== null && owner !== command.threadId)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Remote subagent now belongs to another chat.",
          });
      }
      // What an agent still asked for as Stop came counts as stopped too, as it is refused here:
      // its disposed card calls it off there, and its end wakes nobody.
      const startedAfterStop =
        previous === undefined &&
        command.workflowStep !== true &&
        command.task.runId !== null &&
        (yield* runWasStopped(command.threadId, command.task.runId, allWorkWasStopped).pipe(
          mapDispatchError(command),
        ));
      const now = yield* DateTime.now;
      const task: OrchestrationV2Subagent = {
        ...command.task,
        ...(startedAfterStop
          ? { completionDelivery: { state: "disposed" as const, observedByRunId: null } }
          : {}),
        ...(previous === undefined
          ? {}
          : {
              runId: previous.runId,
              parentNodeId: previous.parentNodeId,
              completionWake: previous.completionWake,
              completionDelivery: previous.completionDelivery,
              startedAt: previous.startedAt,
            }),
        updatedAt: now,
      };
      const parentRun =
        task.runId === command.task.runId
          ? parentProjection.runs[0]
          : task.runId === null
            ? undefined
            : (yield* projectionStore.getThreadRecords(command.threadId, ["runs"], {
                runIds: [task.runId],
              })).runs[0];
      const completion = isTerminalDelegatedTaskStatus(task.status)
        ? yield* planDelegatedCompletionDelivery({
            parentThread: parentProjection.thread,
            parentRun,
            task: previous ?? task,
            updatedTask: task,
            now,
          })
        : { task, parentRun: undefined, message: undefined };
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.threadId,
        nodeId: task.id,
        ...(task.runId === null ? {} : { runId: task.runId }),
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: completion.task,
      });
      const existingNode = parentProjection.nodes.find((node) => node.id === task.id);
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        nodeId: task.id,
        ...(task.runId === null ? {} : { runId: task.runId }),
        driver: task.driver,
        occurredAt: now,
        payload: {
          id: task.id,
          threadId: command.threadId,
          runId: task.runId,
          parentNodeId: task.parentNodeId,
          rootNodeId: existingNode?.rootNodeId ?? parentRun?.rootNodeId ?? task.parentNodeId,
          kind: "subagent",
          status: task.status === "idle" ? "pending" : task.status,
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        },
      });
      const existingItem = parentProjection.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === task.id,
      );
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        nodeId: task.id,
        ...(task.runId === null ? {} : { runId: task.runId }),
        driver: task.driver,
        occurredAt: now,
        payload: {
          id: existingItem?.id ?? TurnItemId.make(`turn-item:${task.id}`),
          threadId: command.threadId,
          runId: task.runId,
          nodeId: task.id,
          providerThreadId: parentRun?.providerThreadId ?? null,
          providerTurnId:
            parentRun === undefined
              ? null
              : (providerTurnForRun(parentProjection, parentRun)?.id ?? null),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: existingItem?.ordinal ?? (yield* nextTurnItemOrdinal(parentProjection)),
          status: task.status === "idle" ? "pending" : task.status,
          title: task.title,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          updatedAt: now,
          type: "subagent",
          subagentId: task.id,
          origin: "app_owned",
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          childThreadId: task.childThreadId,
          prompt: task.prompt,
          result: task.result,
          usageLimitPause: task.usageLimitPause,
        },
      });
      if (completion.parentRun !== undefined)
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: completion.parentRun.id,
          providerInstanceId: completion.parentRun.providerInstanceId,
          occurredAt: now,
          payload: completion.parentRun,
        });
      if (completion.message !== undefined)
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: completion.message,
        });
    },
  );

  /**
   * Moves the listed children's task records, nodes, cards and result transfers from
   * `fromThreadId` to the adopter's live run, and points each child chat at its new parent.
   * The old chat's reserved wakes and queued question notices drop the moved tasks. Moved
   * tasks wake the adopter as its own `always` tasks do: no blocking wait of its own holds
   * them, and an unread result is reserved for it now. Callers hold every listed thread's lock.
   */
  const dispatchDelegatedTaskAdopt = Effect.fn("orchestrationV2.dispatch.delegatedTaskAdopt")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { type: "delegated_task.adopt" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      const remoteChildren = new Set<string>(command.remoteChildThreadIds ?? []);
      const children = new Set<string>([...command.childThreadIds, ...remoteChildren]);
      const source = yield* projectionStore.getThreadRecords(command.fromThreadId, [
        "runs",
        "subagents",
      ]);
      // The adopter's limits cover every chat it takes over, checked where modes can't change.
      yield* refuseAboveDispatchModeLimit(command, source.thread.id, source.thread);
      const moved = source.subagents
        .filter(
          (task) =>
            task.origin === "app_owned" &&
            task.childThreadId !== null &&
            children.has(task.childThreadId),
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(left.startedAt ?? left.updatedAt) -
            DateTime.toEpochMillis(right.startedAt ?? right.updatedAt),
        );
      if (moved.length === 0) return yield* reject("No subagents to move.");
      if (moved.some((task) => task.workflow !== undefined))
        return yield* reject("Workflow tasks cannot move.");
      if (
        moved.some(
          (task) =>
            task.remote !== undefined &&
            (task.childThreadId === null || !remoteChildren.has(task.childThreadId)),
        )
      )
        return yield* reject("Remote tasks cannot move without their lock.");
      const movedIds = new Set(moved.map((task) => task.id));
      const target = yield* projectionStore.getThreadRecords(
        command.threadId,
        ["runs", "providerTurns", "attempts"],
        { runIds: [command.runId], attemptRunIds: [command.runId] },
      );
      const targetRun = target.runs.find((candidate) => candidate.id === command.runId);
      if (targetRun === undefined || targetRun.rootNodeId === null)
        return yield* reject(`Run ${command.runId} has no turn to join.`);
      const rootNodeId = targetRun.rootNodeId;
      let run: OrchestrationV2Run = targetRun;
      const records = yield* projectionStore.getThreadRecords(
        command.fromThreadId,
        ["nodes", "turnItems"],
        { nodeIds: [...movedIds], turnItemNodeIds: [...movedIds], turnItemTypes: ["subagent"] },
      );
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);

      const childThreads: Array<OrchestrationV2AppThread> = [];
      for (const childThreadId of command.childThreadIds) {
        const child = yield* projectionStore.getThread(childThreadId);
        if (
          child.lineage.parentThreadId !== command.fromThreadId ||
          child.lineage.parentEnvironmentId !== undefined ||
          child.lineage.relationshipToParent !== "subagent"
        )
          return yield* reject(`Thread ${childThreadId} is not a subagent of the source chat.`);
        yield* refuseAboveDispatchModeLimit(command, child.id, child);
        childThreads.push(child);
      }
      const descendants: Array<OrchestrationV2AppThread> = [];
      for (const threadId of command.descendantThreadIds) {
        const thread = yield* projectionStore
          .getThread(threadId)
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          );
        if (thread === null || thread.deletedAt !== null) continue;
        yield* refuseAboveDispatchModeLimit(command, thread.id, thread);
        descendants.push(thread);
      }

      for (const parentRun of source.runs) {
        if (parentRun.delegatedCompletion?.delivery?.taskIds.some((id) => movedIds.has(id)))
          yield* withdrawFromCompletionDelivery({
            command,
            events,
            parentThreadId: command.fromThreadId,
            parentRun,
            taskIds: movedIds,
            now,
          });
      }
      // A question notice queued for the old chat would wake it about a task it no longer has.
      const questionNotices = new Set<string>();
      for (const child of childThreads) {
        const { runtimeRequests } = yield* projectionStore.getThreadRecords(
          child.id,
          ["runtimeRequests"],
          { pendingRuntimeRequestsOnly: true },
        );
        for (const request of runtimeRequests)
          if (request.kind === "user_input" && request.status === "pending")
            questionNotices.add(
              delegatedTaskQuestionIds(command.fromThreadId, request.id).messageId,
            );
      }
      if (remoteChildren.size > 0) {
        const prefix = `message:delegated-task-question:${command.fromThreadId}:`;
        const queuedQuestionMessageIds = source.runs
          .filter((queued) => queued.status === "queued" && queued.userMessageId.startsWith(prefix))
          .map((queued) => queued.userMessageId);
        if (queuedQuestionMessageIds.length > 0) {
          const { messages } = yield* projectionStore.getThreadRecords(
            command.fromThreadId,
            ["messages"],
            { messageIds: queuedQuestionMessageIds },
          );
          for (const message of messages) {
            if (
              message.notification?.source.kind === "delegated_task" &&
              message.notification.source.taskIds.some((id) => movedIds.has(id))
            )
              questionNotices.add(message.id);
          }
        }
      }
      for (const queued of source.runs) {
        if (queued.status !== "queued" || !questionNotices.has(queued.userMessageId)) continue;
        yield* emitQueuedRunCancellation({
          command,
          events,
          projection: yield* projectionStore.getThreadRecords(
            command.fromThreadId,
            ["nodes", "attempts"],
            {
              nodeIds: queued.rootNodeId === null ? [] : [queued.rootNodeId],
              attemptRunIds: [queued.id],
            },
          ),
          run: queued,
          now,
        });
      }

      const providerTurnId = providerTurnForRun(target, run)?.id ?? null;
      let ordinal = yield* nextTurnItemOrdinal({ thread: target.thread });
      let runChanged = false;
      // Stop or a cancelled wake closed the run to results. Taking subagents over opens it
      // again, as a follow-up does: else every moved result would be dropped.
      if (run.delegatedCompletion !== undefined && run.delegatedCompletion.disposition !== "open") {
        run = delegatedCompletionWrite(run, {
          ...run.delegatedCompletion,
          disposition: "open",
          delivery: null,
        });
        runChanged = true;
      }
      const plannedTasks: Array<OrchestrationV2Subagent> = [];
      let updatedMessage: OrchestrationV2ConversationMessage | undefined;
      for (const task of moved) {
        const delivery = task.completionDelivery?.state ?? "pending";
        const terminal = isTerminalDelegatedTaskStatus(task.status);
        const unread = terminal && (delivery === "pending" || delivery === "claimed");
        // An interrupt of the old lead dropped the wake of a subagent it left working.
        const dropped = !terminal && delivery === "disposed" && !task.cancellationRequested;
        const updatedTask: OrchestrationV2Subagent = {
          ...task,
          threadId: command.threadId,
          runId: run.id,
          parentNodeId: rootNodeId,
          completionWake: "always",
          ...(unread || dropped
            ? { completionDelivery: { state: "pending" as const, observedByRunId: null } }
            : {}),
          updatedAt: now,
        };
        const plan = unread
          ? yield* planDelegatedCompletionDelivery({
              parentThread: target.thread,
              parentRun: run,
              task: updatedTask,
              updatedTask,
              pendingSubagents: plannedTasks,
              now,
            })
          : { task: updatedTask, parentRun: undefined, message: undefined };
        if (plan.parentRun !== undefined) {
          run = plan.parentRun;
          runChanged = true;
        }
        if (plan.message !== undefined) updatedMessage = plan.message;
        plannedTasks.push(plan.task);
        yield* emitEvent({
          type: "subagent.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: plan.task,
        });
        const node = records.nodes.find((candidate) => candidate.id === task.id);
        if (node !== undefined)
          yield* emitEvent({
            type: "node.updated",
            threadId: command.threadId,
            runId: run.id,
            nodeId: task.id,
            driver: task.driver,
            occurredAt: now,
            payload: {
              ...node,
              threadId: command.threadId,
              runId: run.id,
              parentNodeId: rootNodeId,
              rootNodeId,
            },
          });
        const item = records.turnItems.find(
          (candidate): candidate is Extract<OrchestrationV2TurnItem, { type: "subagent" }> =>
            candidate.type === "subagent" && candidate.subagentId === task.id,
        );
        if (item !== undefined)
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            nodeId: task.id,
            driver: task.driver,
            occurredAt: now,
            payload: {
              ...item,
              threadId: command.threadId,
              runId: run.id,
              providerThreadId: run.providerThreadId,
              providerTurnId,
              parentItemId: null,
              ordinal: ordinal++,
              updatedAt: now,
            },
          });
      }
      if (updatedMessage !== undefined)
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          ...(updatedMessage.runId === null ? {} : { runId: updatedMessage.runId }),
          ...(updatedMessage.nodeId === null ? {} : { nodeId: updatedMessage.nodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: updatedMessage,
        });
      if (runChanged)
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: run,
        });

      const rootThreadId = target.thread.lineage.rootThreadId;
      for (const child of childThreads) {
        // A recorded result marks its task finished; it now belongs to the adopter.
        const { contextTransfers } = yield* projectionStore.getThreadRecords(
          command.fromThreadId,
          ["contextTransfers"],
          { incomingContextTransferSourceThreadId: child.id },
        );
        for (const transfer of contextTransfers) {
          if (
            transfer.type !== "subagent_result" ||
            transfer.sourceThreadId !== child.id ||
            transfer.targetThreadId !== command.fromThreadId
          )
            continue;
          yield* emitEvent({
            type: "context-transfer.updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: { ...transfer, targetThreadId: command.threadId, updatedAt: now },
          });
        }
        const { teamBoard, ...lineage } = child.lineage;
        yield* emitEvent({
          type: "thread.metadata-updated",
          threadId: child.id,
          occurredAt: now,
          payload: {
            ...child,
            lineage: {
              ...lineage,
              parentThreadId: command.threadId,
              rootThreadId,
              // The board is for children sharing their lead's checkout.
              teamBoard:
                (teamBoard ?? child.worktreePath === null) &&
                child.worktreePath === target.thread.worktreePath,
            },
            updatedAt: now,
          },
        });
      }
      for (const thread of descendants) {
        if (thread.lineage.rootThreadId === rootThreadId) continue;
        yield* emitEvent({
          type: "thread.metadata-updated",
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, lineage: { ...thread.lineage, rootThreadId } },
        });
      }

      const count = command.childThreadIds.length + (command.remoteChildThreadIds?.length ?? 0);
      const subagents = `${count} subagent${count === 1 ? "" : "s"}`;
      const notice = (
        threadId: ThreadId,
        id: string,
        message: string,
        movedSubagents?: OrchestrationV2MovedSubagents,
      ) =>
        emitEvent({
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${SUBAGENTS_MOVED_NOTICE_PREFIX}${command.commandId}:${id}`),
            type: "system_notice",
            threadId,
            message,
            ...(movedSubagents === undefined ? {} : { movedSubagents }),
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // Placed after the chat's latest turn when stored.
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
      yield* notice(
        command.fromThreadId,
        "from",
        `Moved ${subagents} to “${target.thread.title}”.`,
        { threadId: command.threadId, taskIds: [...movedIds] },
      );
      yield* notice(
        command.threadId,
        "to",
        `Took over ${subagents} from “${source.thread.title}”.`,
      );
    },
  );

  /**
   * What the app saw a finishing task do, read once from its runs' records and its checkout's
   * Git log. Never fails the finalization: a fact that cannot be read is left out.
   */
  const seenForTask = (
    child: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    parentWorktreePath: string | null,
    task: Pick<OrchestrationV2Subagent, "startedAt">,
    taskRuns: ReadonlyArray<OrchestrationV2Run>,
    now: DateTime.Utc,
  ) =>
    Effect.gen(function* () {
      const { turnItems } = yield* projectionStore.getThreadRecords(
        child.thread.id,
        ["turnItems"],
        {
          turnItemRunIds: taskRuns.map((run) => run.id),
          turnItemTypes: [...SEEN_TURN_ITEM_TYPES],
          messageRoles: [],
        },
      );
      const startedAt =
        task.startedAt ??
        taskRuns.reduce<DateTime.Utc | null>(
          (earliest, run) =>
            run.startedAt !== null &&
            (earliest === null || DateTime.isLessThan(run.startedAt, earliest))
              ? run.startedAt
              : earliest,
          null,
        );
      // Only its own checkout: in a shared one the lead's and other tasks' commits look the same.
      const cwd = ownSubagentCheckout(child.thread.worktreePath, parentWorktreePath, child.runs);
      const commits =
        Option.isNone(git) || startedAt === null || cwd === null
          ? []
          : yield* git.value
              .execute({
                operation: "subagent-seen-commits",
                cwd,
                args: commitsSinceArgs(DateTime.toEpochMillis(startedAt)),
                allowNonZeroExit: true,
                timeoutMs: 2_000,
                maxOutputBytes: 1_024,
              })
              .pipe(
                Effect.map((result) =>
                  Number(result.exitCode) === 0
                    ? result.stdout.split("\n").filter((line) => /^[0-9a-f]{4,}$/u.test(line))
                    : [],
                ),
                Effect.orElseSucceed(() => []),
              );
      return subagentSeen({
        turnItems,
        commits,
        seconds:
          startedAt === null
            ? null
            : (DateTime.toEpochMillis(now) - DateTime.toEpochMillis(startedAt)) / 1000,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to read what a subagent did", {
          threadId: child.thread.id,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );

  const delegatedPauseEvents = Effect.fnUntraced(function* (
    tasks: ReadonlyArray<OrchestrationV2Subagent>,
    change: Pick<OrchestrationV2Subagent, "usageLimitPause" | "progress"> & {
      readonly status?: "waiting" | "running";
    },
    now: DateTime.Utc,
  ) {
    const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
    for (const task of tasks) {
      const { turnItems } = yield* projectionStore.getThreadRecords(task.threadId, ["turnItems"], {
        turnItemNodeIds: [task.id],
        turnItemTypes: ["subagent"],
      });
      events.push({
        type: "subagent.updated",
        threadId: task.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        occurredAt: now,
        payload: { ...task, ...change },
      });
      for (const item of turnItems) {
        if (item.type !== "subagent" || item.subagentId !== task.id) continue;
        events.push({
          type: "turn-item.updated",
          threadId: task.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          nodeId: task.id,
          occurredAt: now,
          payload: { ...item, ...change },
        });
      }
    }
    return events;
  });

  /** The child lock orders arming against incoming messages, Stop and archive. */
  const armDelegatedUsageLimit = (
    childThreadId: ThreadId,
    tasks: ReadonlyArray<OrchestrationV2Subagent>,
    /** The task ends otherwise, and its open question cards with it: no answer carries it on. */
    endsOtherwise = false,
  ) =>
    threadDispatch.withLock(
      childThreadId,
      Effect.gen(function* () {
        const thread = yield* projectionStore.getThread(childThreadId);
        if (
          !isLeadManagedTask(thread) ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.settledOverride === "settled" ||
          thread.pendingAccountMove !== undefined
        )
          return false;
        const child = yield* projectionStore.getThreadRecords(childThreadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const { runs } = child;
        const run = latestExecutedRun(runs);
        if (
          run?.status !== "failed" ||
          !modelSelectionsEqual(thread.modelSelection, run.modelSelection) ||
          runs.some((other) => overtakesLimitedRun(other, run)) ||
          (yield* runWasStopped(childThreadId, run.id))
        )
          return false;
        const matchingTasks = tasks.filter(
          (task) =>
            !isTerminalDelegatedTaskStatus(task.status) &&
            !task.cancellationRequested &&
            task.completionDelivery?.state !== "disposed" &&
            delegatedTaskRuns(child, task).some((owned) => owned.id === run.id),
        );
        if (tasks.length !== 0 && matchingTasks.length === 0) return false;
        const existing = thread.limitRecovery;
        if (existing?.runId === run.id) {
          if (existing.autoResume && existing.delegated !== undefined) return true;
          // The ordinary snooze preference can reach the child's banner first.
          if (existing.autoResume || !existing.requestId?.startsWith("limit-arm:")) return false;
        }

        const { turnItems, runtimeRequests } = yield* projectionStore.getThreadRecords(
          childThreadId,
          ["turnItems", "runtimeRequests"],
          {
            turnItemRunId: run.id,
            turnItemTypes: ["error"],
            pendingRuntimeRequestsOnly: true,
          },
        );
        const waitsForAnswer = runtimeRequests.some(
          (request) =>
            !endsOtherwise ||
            request.kind !== "user_input" ||
            request.responseCapability.type !== "message",
        );
        if (waitsForAnswer) return false;
        const failure = latestRootProviderFailure(run, turnItems);
        const resetAt = failure?.class === "usage_limit" ? failure.resetAt : undefined;
        if (!resetAt) return false;
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const resetMs = Date.parse(resetAt);
        const dayMs = 24 * 60 * 60 * 1000;
        // A crash can separate the failure from recording the wait. A local task or the
        // remote run's unfinished check proves it is live. A read alone cannot revive it.
        const failedMs = DateTime.toEpochMillis(run.completedAt ?? now);
        if (
          !(resetMs > failedMs && resetMs - failedMs < dayMs) ||
          resetMs - nowMs >= dayMs ||
          (resetMs <= nowMs &&
            matchingTasks.length === 0 &&
            !(yield* awaitsProviderContinuation(run)))
        )
          return false;
        const waits = (thread.delegatedLimitWaits ?? []).filter(
          (wait) => wait.armedAtMs > nowMs - dayMs,
        );
        if (waits.length >= 2 || waits.some((wait) => wait.runId === run.id)) return false;

        const provider = Option.isNone(providerRegistry)
          ? undefined
          : (yield* providerRegistry.value.getProviders).find(
              (provider) => provider.instanceId === run.providerInstanceId,
            );
        const pause = {
          resetAt,
          planName:
            provider?.auth.label?.trim() || provider?.displayName?.trim() || run.providerInstanceId,
        };
        yield* writeSystemEvents([
          {
            type: "thread.metadata-updated",
            threadId: childThreadId,
            occurredAt: now,
            payload: {
              ...thread,
              limitRecovery: {
                runId: run.id,
                resetAt,
                requestId: CommandId.make(`delegated-limit:${run.id}`),
                autoResume: true,
                ...(existing?.runId === run.id && existing.snooze ? { snooze: true } : {}),
                delegated: pause,
              },
              delegatedLimitWaits: [...waits, { runId: run.id, armedAtMs: nowMs }],
            },
          },
          ...(yield* delegatedPauseEvents(matchingTasks, { usageLimitPause: pause }, now)),
        ]);
        return true;
      }),
    );

  /**
   * Transfers a terminal child's result into its parent and offers the parent
   * wake. Every mutation here targets the PARENT thread, so callers must hold
   * the parent thread's dispatch lock rather than the child's: the
   * delegated_task.wake-policy handler rewrites the same subagent row under
   * that lock with a full-row payload, and unserialized writers clobber each
   * other (stale policy on the terminal row, or a terminal row regressed to
   * running). `settledContinuationOf` names the restart continuation that just
   * declined or failed, so its own still-running effect does not hold the child.
   */
  const finalizeAppOwnedSubagentTask = (
    childControls: ProjectionRecords<
      "runs" | "messages" | "subagents" | "providerThreads" | "providerTurns" | "attempts"
    >,
    options: {
      readonly settledContinuationOf?: RunId;
      readonly task: OrchestrationV2Subagent;
      readonly progress: ReturnType<typeof delegatedTaskProgressForTask>;
    },
  ) =>
    Effect.gen(function* () {
      const childThreadId = childControls.thread.id;
      const forkedFrom = childControls.thread.forkedFrom;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentEnvironmentId !== undefined ||
        childControls.thread.lineage.parentThreadId === null ||
        forkedFrom?.type !== "node"
      ) {
        return;
      }
      const taskRuns = options.progress.runs;
      const childRun = options.progress.resultRun;
      if (childRun === undefined) return;
      const outcome = runOutcome(childRun);
      const runTerminalStatus = delegatedTaskTerminalStatus(outcome);
      if (runTerminalStatus === null) {
        return;
      }
      if (yield* childAwaitsContinuation(taskRuns, childRun, options?.settledContinuationOf)) {
        return;
      }
      // Its turn was over, but Stop ended the subagents it still waited for: its last reply
      // says what it waits for and is no result.
      const stoppedWaiting =
        runTerminalStatus === "completed" &&
        leftSubagentsUnheard(childRun, childControls.subagents) &&
        (yield* runWasStopped(childThreadId, childRun.id));
      const childTerminalStatus = stoppedWaiting ? "interrupted" : runTerminalStatus;

      const childResult = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems"],
        {
          messageRoles: ["assistant"],
          messageRunIds: [childRun.id],
          turnItemRunId: childRun.id,
          turnItemTypes: ["assistant_message", "proposed_plan", "error"],
        },
      );
      const childProjection = {
        ...childControls,
        messages: childResult.messages,
        turnItems: childResult.turnItems,
      };
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      const parentProjection = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["runs", "nodes", "turnItems", "contextTransfers"],
        {
          runIds: options.task.runId === null ? [] : [options.task.runId],
          nodeIds: [options.task.id],
          turnItemNodeIds: [options.task.id],
          turnItemTypes: ["subagent"],
          incomingContextTransferSourceThreadId: childThreadId,
        },
      );
      const task = options.task;
      const existingResultTransfer = parentProjection.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId &&
          (transfer.sourcePoint.runId === childRun.id ||
            (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
      );
      const terminalStatus = task.cancellationRequested ? "cancelled" : childTerminalStatus;
      if (existingResultTransfer !== undefined && task.result !== null) {
        return;
      }

      const now = yield* DateTime.now;
      const resultRun: OrchestrationV2Run = {
        ...childRun,
        status: task.cancellationRequested ? "cancelled" : outcome,
      };
      const resultContext = { runs: taskRuns, messages: childControls.messages };
      // A wake's short reply after an earlier report: the report's replies, too.
      const earlierRunIds = delegatedTaskEarlierRuns(resultRun, resultContext).map((run) => run.id);
      const earlier =
        earlierRunIds.length === 0
          ? { messages: [], turnItems: [] }
          : yield* projectionStore.getThreadRecords(childThreadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: earlierRunIds,
              turnItemRunIds: earlierRunIds,
              turnItemTypes: ["assistant_message", "proposed_plan"],
            });
      const report = delegatedTaskResult(
        {
          messages: [...childProjection.messages, ...earlier.messages],
          turnItems: [...childProjection.turnItems, ...earlier.turnItems],
        },
        resultRun,
        resultContext,
      );
      let result = report;
      if (
        terminalStatus === "failed" &&
        report.priorReport === undefined &&
        report.messageId === null
      ) {
        const drafts =
          childResult.messages.length > 0
            ? childResult.messages
            : (yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
                messageRoles: ["assistant"],
                messageRunIds: taskRuns.map((run) => run.id),
              })).messages;
        const last = drafts.findLast((message) => {
          const text = message.text.trim();
          return text.length > 0 && !report.text.includes(text);
        });
        result = {
          ...report,
          text: delegatedFailureHandoff(report.text, last?.text, report.failureClass),
        };
      }
      const seen =
        task.seen ??
        (yield* seenForTask(
          childControls,
          parentProjection.thread.worktreePath,
          task,
          taskRuns,
          now,
        ));
      const parentRun =
        task.runId === null
          ? undefined
          : parentProjection.runs.find((candidate) => candidate.id === task.runId);
      const parentNode = parentProjection.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentProjection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      const settledNodeEvents = [
        ...(parentNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId: parentThreadId,
                ...(parentNode.runId === null ? {} : { runId: parentNode.runId }),
                nodeId: parentNode.id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentNode,
                  status: terminalStatus,
                  providerThreadId: childRun.providerThreadId,
                  completedAt: now,
                },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId: parentThreadId,
                ...(parentTurnItem.runId === null ? {} : { runId: parentTurnItem.runId }),
                ...(parentTurnItem.nodeId === null ? {} : { nodeId: parentTurnItem.nodeId }),
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  ...(parentTurnItem.type === "subagent" &&
                  parentTurnItem.progress === WAITING_FOR_INTERNET
                    ? { progress: undefined }
                    : {}),
                  usageLimitPause: undefined,
                  result: result.text,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
      ];
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        providerThreadId: childRun.providerThreadId,
        status: terminalStatus,
        ...(task.progress === WAITING_FOR_INTERNET ? { progress: undefined } : {}),
        usageLimitPause: undefined,
        result: result.text,
        ...(seen === undefined ? {} : { seen }),
        completedAt: now,
        updatedAt: now,
      };
      const completionPlan = yield* planDelegatedCompletionDelivery({
        parentThread: parentProjection.thread,
        parentRun,
        task,
        updatedTask,
        now,
      });
      const settledEvents = [
        {
          type: "subagent.updated" as const,
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: completionPlan.task,
        },
        ...(completionPlan.parentRun === undefined
          ? []
          : [
              {
                type: "run.updated" as const,
                threadId: parentThreadId,
                runId: completionPlan.parentRun.id,
                ...(completionPlan.parentRun.rootNodeId === null
                  ? {}
                  : { nodeId: completionPlan.parentRun.rootNodeId }),
                providerInstanceId: completionPlan.parentRun.providerInstanceId,
                occurredAt: now,
                payload: completionPlan.parentRun,
              },
            ]),
        ...(completionPlan.message === undefined
          ? []
          : [
              {
                type: "message.updated" as const,
                threadId: parentThreadId,
                ...(completionPlan.message.runId === null
                  ? {}
                  : { runId: completionPlan.message.runId }),
                ...(completionPlan.message.nodeId === null
                  ? {}
                  : { nodeId: completionPlan.message.nodeId }),
                providerInstanceId:
                  completionPlan.parentRun?.providerInstanceId ??
                  parentProjection.thread.providerInstanceId,
                occurredAt: now,
                payload: completionPlan.message,
              },
            ]),
        ...settledNodeEvents,
      ];
      const offerCompletion = offerAfterSubagentCompletion(
        parentThreadId,
        terminalStatus,
        completionPlan.offer ? completionPlan.parentRun : undefined,
      );
      if (existingResultTransfer !== undefined) {
        // The parent already has this run's result, handed over for another
        // task that shares the run (a follow-up whose turn finished both), or
        // before the task itself was recorded. Settle the task without a
        // second handover, so it stops showing as working and recovery stops
        // revisiting it on every start. It joins the wake the other task reserved.
        yield* writeSystemEvents(settledEvents);
        yield* offerCompletion;
        return true;
      }
      const resultTransferId = yield* idAllocator.allocate.contextTransfer({
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        type: "subagent_result",
      });
      const childProviderThread =
        childRun.providerThreadId === null
          ? undefined
          : childProjection.providerThreads.find(
              (candidate) => candidate.id === childRun.providerThreadId,
            );
      const parentProviderThread =
        parentRun?.providerThreadId === null || parentRun?.providerThreadId === undefined
          ? undefined
          : (yield* projectionStore.getThreadRecords(parentThreadId, ["providerThreads"], {
              providerThreadIds: [parentRun.providerThreadId],
            })).providerThreads[0];
      const resultHandoff: OrchestrationV2ContextHandoff | null =
        parentRun === undefined ||
        childProviderThread === undefined ||
        parentProviderThread === undefined
          ? null
          : {
              id: yield* idAllocator.allocate.contextHandoff({
                threadId: parentThreadId,
                fromProviderInstanceId: childRun.providerInstanceId,
                toProviderInstanceId: parentRun.providerInstanceId,
              }),
              transferId: resultTransferId,
              subagentTaskId: task.id,
              threadId: parentThreadId,
              targetRunId: parentRun.id,
              fromProviderThreadIds: [childProviderThread.id],
              toProviderThreadId: parentProviderThread.id,
              coveredRunOrdinals: {
                from: childRun.ordinal,
                to: childRun.ordinal,
              },
              strategy: "manual_context",
              status: "ready",
              summaryMessageId: result.messageId,
              summaryText: result.text,
              createdByProviderInstanceId: childRun.providerInstanceId,
              createdAt: now,
              updatedAt: now,
            };
      const resultTransfer: OrchestrationV2ContextTransfer = {
        id: resultTransferId,
        type: "subagent_result",
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(childProjection, childRun),
          ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
        },
        basePoint: null,
        sourceProviderInstanceId: childRun.providerInstanceId,
        targetProviderInstanceId:
          parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
        targetRunId: parentRun?.id ?? null,
        status: "consumed",
        resolution:
          resultHandoff === null
            ? null
            : {
                strategy: "portable_context",
                contextHandoffId: resultHandoff.id,
              },
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };

      yield* writeSystemEvents([
        ...settledEvents,
        ...(resultHandoff === null
          ? []
          : [
              {
                type: "context-handoff.updated" as const,
                threadId: parentThreadId,
                ...(parentRun === undefined ? {} : { runId: parentRun.id }),
                providerInstanceId: childRun.providerInstanceId,
                occurredAt: now,
                payload: resultHandoff,
              },
            ]),
        {
          type: "context-transfer.created",
          threadId: parentThreadId,
          ...(parentRun === undefined ? {} : { runId: parentRun.id }),
          providerInstanceId: childRun.providerInstanceId,
          occurredAt: now,
          payload: resultTransfer,
        },
      ]);

      yield* offerCompletion;
      return true;
    });

  /**
   * Tells the lead that a subagent just began to wait for a usage limit's reset, so it can plan
   * around the hours. One message per account and reset, however many subagents wait on it.
   */
  const tellLeadOfLimit = (
    childThreadId: ThreadId,
    began: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    Effect.gen(function* () {
      const task = began.find(
        (task) =>
          task.completionWake === "always" &&
          !isTerminalDelegatedTaskStatus(task.status) &&
          !task.cancellationRequested &&
          task.completionDelivery?.state !== "disposed",
      );
      if (task === undefined) return;
      const { limitRecovery, modelSelection } = yield* projectionStore.getThread(childThreadId);
      const pause = limitRecovery?.delegated;
      const lead = yield* projectionStore.getThread(task.threadId);
      // A lead on the same account waits for the same reset itself.
      if (
        pause === undefined ||
        Date.parse(pause.resetAt) <= (yield* Clock.currentTimeMillis) ||
        lead.archivedAt !== null ||
        lead.deletedAt !== null ||
        lead.modelSelection.instanceId === modelSelection.instanceId
      )
        return;
      // Accounts report the same reset a few seconds apart.
      const reset = Math.round(Date.parse(pause.resetAt) / 600_000);
      const key = `delegated-limit:${lead.id}:${modelSelection.instanceId}:${reset}`;
      yield* dispatchWithReceipt({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${key}`),
        messageId: MessageId.make(`message:${key}`),
        threadId: lead.id,
        ...delegatedLimitNotice(task, childThreadId, pause),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to tell a lead that its subagent is out of usage", {
          threadId: childThreadId,
          cause,
        }),
      ),
    );

  /** Settles the child's tasks whose work is over; true when it settled one. */
  const finalizeAppOwnedSubagent = (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId },
  ) =>
    Effect.gen(function* () {
      const childControls = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "providerTurns", "attempts"],
        { messageRoles: ["user"] },
      );
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentEnvironmentId !== undefined ||
        parentThreadId === null ||
        childControls.thread.forkedFrom?.type !== "node"
      )
        return false;
      const childWork = yield* readWithLimitedRunsHeld(
        childThreadId,
        childControls,
        projectionStore.getThreadRecords,
      );
      const progress = delegatedTaskProgress({
        ...childWork,
        hasOpenMonitors: Option.isSome(monitors) && monitors.value.hasOpenWork(childThreadId),
      });
      const parent = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["subagents", "contextTransfers"],
        {
          subagentChildThreadId: childThreadId,
          incomingContextTransferSourceThreadId: childThreadId,
        },
      );
      const resultTransfers = parent.contextTransfers.filter(
        (transfer) => transfer.type === "subagent_result",
      );
      const ownTasks = parent.subagents.filter(
        (task) => task.origin === "app_owned" && task.remote === undefined,
      );
      const waitingForLimit =
        ownTasks.length > 0 &&
        (yield* armDelegatedUsageLimit(
          childThreadId,
          ownTasks,
          progress.state === "result_available",
        ));
      if (waitingForLimit) {
        // Its own fiber: the message needs the lead's lock, which the caller holds.
        yield* tellLeadOfLimit(
          childThreadId,
          ownTasks.filter((task) => task.usageLimitPause === undefined),
        ).pipe(Effect.forkIn(delegatedCompletionScope));
        return false;
      }
      const stalePauses = ownTasks.filter((task) => task.usageLimitPause !== undefined);
      if (stalePauses.length > 0) {
        yield* writeSystemEvents(
          yield* delegatedPauseEvents(
            stalePauses,
            { usageLimitPause: undefined },
            yield* DateTime.now,
          ),
        );
      }
      const ended = new Set(
        ownTasks
          .filter((task) => isTerminalDelegatedTaskStatus(task.status))
          .map((task) => task.id),
      );
      let settled = false;
      for (const task of ownTasks) {
        if (task.result !== null && resultTransfers.length !== 0) continue;
        const taskProgress = delegatedTaskProgressForTask(
          childWork,
          task,
          Option.isSome(monitors) && monitors.value.hasOpenWork(childThreadId),
        );
        if (taskProgress.state !== "result_available") {
          if (taskProgress.waitingForInternet !== (task.progress === WAITING_FOR_INTERNET)) {
            yield* writeSystemEvents(
              yield* delegatedPauseEvents(
                [task],
                taskProgress.waitingForInternet
                  ? { status: "waiting", progress: WAITING_FOR_INTERNET }
                  : { status: "running", progress: undefined },
                yield* DateTime.now,
              ),
            );
          }
          continue;
        }
        if (
          yield* finalizeAppOwnedSubagentTask(childControls, {
            ...options,
            task,
            progress: taskProgress,
          })
        ) {
          settled = true;
          ended.add(task.id);
        }
      }

      const { resultRun } = progress;
      if (progress.state !== "result_available" || resultRun === undefined) return settled;
      if (
        yield* childAwaitsContinuation(
          childControls.runs,
          resultRun,
          options?.settledContinuationOf,
        )
      )
        return settled;
      // An ended task's async questions and secret cards close with it, however it ended: its
      // lead has the result and waits on no answer, and one would resume the child. Only cards
      // from runs an ended task owns close; a top-level chat's cards outlive their turn.
      // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
      const endedRunIds = new Set(
        ownTasks.flatMap((task) =>
          ended.has(task.id) ? delegatedTaskRuns(childControls, task).map((run) => run.id) : [],
        ),
      );
      if (endedRunIds.size === 0) return settled;
      const { runtimeRequests, turnItems: secretCards } = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runtimeRequests", "turnItems"],
        {
          pendingRuntimeRequestsOnly: true,
          turnItemTypes: ["secret_request"],
          turnItemRunIds: [...endedRunIds],
        },
      );
      const pendingQuestions = runtimeRequests.filter(
        (request) =>
          request.status === "pending" &&
          request.kind === "user_input" &&
          request.responseCapability.type === "message",
      );
      if (
        pendingQuestions.length === 0 &&
        !secretCards.some(
          (item) => item.type === "secret_request" && item.secretStatus === "pending",
        )
      )
        return settled;
      const { nodes } =
        pendingQuestions.length === 0
          ? { nodes: [] }
          : yield* projectionStore.getThreadRecords(childThreadId, ["nodes"], {
              nodeIds: pendingQuestions.map((request) => request.nodeId),
            });
      for (const item of secretCards) {
        if (
          item.type !== "secret_request" ||
          item.secretStatus !== "pending" ||
          item.runId === null ||
          item.nodeId === null ||
          !endedRunIds.has(item.runId)
        )
          continue;
        yield* dispatchWithReceipt({
          type: "secret_request.record",
          commandId: CommandId.make(`command:system:delegated-task-secret:${item.id}`),
          threadId: childThreadId,
          runId: item.runId,
          nodeId: item.nodeId,
          turnItemId: item.id,
          label: item.label,
          reason: item.reason,
          ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
          ...(item.apiKey === undefined ? {} : { apiKey: item.apiKey }),
          ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
          ...(item.fields === undefined ? {} : { fields: item.fields }),
          secretStatus: "cancelled",
        });
      }
      for (const request of pendingQuestions) {
        if (
          nodes.some(
            (node) =>
              node.id === request.nodeId && node.runId !== null && endedRunIds.has(node.runId),
          )
        ) {
          yield* dispatchWithReceipt({
            type: "thread.user-input.dismiss",
            commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
            threadId: childThreadId,
            requestId: request.id,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to dismiss task question", {
                requestId: request.id,
                cause,
              }),
            ),
          );
        }
      }
      return settled;
    });

  /**
   * A subagent that was stopped along with its lead can take seconds to end. The lead's next turn
   * may begin before that and still hears of it, or the lead would wait for its report. Stop
   * itself marks a remote card, which stays disposed: the other computer learns of the Stop by it.
   */
  const tellStopWithNextTurn = Effect.fn("orchestrationV2.tellStopWithNextTurn")(function* (
    parentThreadId: ThreadId,
    childThreadId: ThreadId,
  ) {
    const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadId: childThreadId,
    });
    const stopping = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.remote === undefined &&
        task.runId !== null &&
        !isTerminalDelegatedTaskStatus(task.status) &&
        !task.cancellationRequested &&
        task.completionDelivery?.state === "disposed" &&
        task.completionDelivery.observedByRunId === null,
    );
    if (stopping.length === 0) return;
    const { runs } = yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
      runIds: stopping.flatMap(({ runId }) => (runId === null ? [] : [runId])),
    });
    const untold = stopping.filter(
      (task) =>
        runs.find((run) => run.id === task.runId)?.delegatedCompletion?.disposition === "stopped",
    );
    if (untold.length === 0) return;
    const now = yield* DateTime.now;
    yield* writeSystemEvents(
      untold.map((task) => ({
        type: "subagent.updated" as const,
        threadId: parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
          updatedAt: now,
        },
      })),
    );
  });

  /**
   * Settles a delegated child's task under its parent's lock, then the task above it: a
   * child waiting only on the task that just settled has nothing left to wait for, and no
   * run of its own ends to say so. Takes each parent's lock in turn, so callers hold none.
   */
  const settleAppOwnedSubagent = (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId },
  ) =>
    Effect.gen(function* () {
      let threadId = childThreadId;
      let continuation = options;
      // As deep as the stop query walks.
      for (let depth = 0; depth < 16; depth += 1) {
        const settled = yield* withAppOwnedParentLock(threadId, (parentThreadId) =>
          Effect.map(finalizeAppOwnedSubagent(threadId, continuation), (done) =>
            done ? parentThreadId : undefined,
          ),
        );
        if (Option.isNone(settled)) {
          yield* armDelegatedUsageLimit(threadId, []);
          return;
        }
        if (settled.value === undefined) return;
        threadId = settled.value;
        continuation = undefined;
      }
    });

  /**
   * Whether the agent did anything in this run, which proves it read the prompt that started
   * it; a running turn does not, since some providers announce one before they read it. An
   * agent often works through tools for a long time before it writes a word.
   */
  const runProducedOutput = (threadId: ThreadId, runId: RunId) =>
    Effect.gen(function* () {
      const written = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: ["assistant_message"],
      });
      if (
        written.turnItems.some(
          (item) => item.type === "assistant_message" && item.text.trim().length > 0,
        )
      )
        return true;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: AGENT_WORK_ITEM_TYPES,
      });
      return turnItems.some(
        (item) => item.type !== "command_execution" || item.input !== WORKSPACE_PREPARATION_INPUT,
      );
    });

  /** Writes settled task states and, when no wake is outstanding, reserves one for tasks still pending. */
  const settleDelegatedCompletionTasks = Effect.fn("Orchestrator.settleDelegatedCompletionTasks")(
    function* (input: {
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
      readonly parentRun: OrchestrationV2Run;
      readonly cohort: NonNullable<OrchestrationV2Run["delegatedCompletion"]>;
      readonly nextTaskStates: ReadonlyMap<
        OrchestrationV2Subagent["id"],
        OrchestrationV2Subagent["completionDelivery"]
      >;
      readonly now: DateTime.Utc;
      readonly leadingEvents?: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>;
      /** The next wake is to join a running turn, so it takes only results that can. */
      readonly joinsTurn?: boolean;
      readonly unreadWake?: UnreadWake;
    }) {
      const { projection, parentRun, cohort, now } = input;
      const threadId = projection.thread.id;
      const nextTaskStates = new Map(input.nextTaskStates);
      const pendingTaskIds = projection.subagents
        .filter(
          (task) =>
            task.origin === "app_owned" &&
            (task.runId === parentRun.id || nextTaskStates.has(task.id)) &&
            isTerminalDelegatedTaskStatus(task.status) &&
            (nextTaskStates.get(task.id) ?? task.completionDelivery)?.state === "pending" &&
            !(nextTaskStates.get(task.id) ?? task.completionDelivery)?.withNextTurn &&
            (input.joinsTurn !== true || task.completionWake === "always"),
        )
        .map((task) => task.id);
      const canReserveFollowUp =
        cohort.delivery == null &&
        cohort.disposition === "open" &&
        projection.thread.archivedAt === null &&
        projection.thread.deletedAt === null &&
        pendingTaskIds.length > 0;
      const nextDelivery = canReserveFollowUp
        ? {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(
                    projectionStore.getMessageCount(projection.thread.id),
                  )) + 1,
              }),
            ),
            taskIds: pendingTaskIds,
          }
        : null;
      if (nextDelivery !== null) {
        for (const taskId of pendingTaskIds) {
          nextTaskStates.set(taskId, {
            state: "claimed",
            observedByRunId: null,
          });
        }
      }
      const updatedParentRun = delegatedCompletionWrite(parentRun, {
        ...cohort,
        nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
        delivery: nextDelivery ?? cohort.delivery,
      });
      const taskEvents = projection.subagents.flatMap((task) => {
        const completionDelivery = nextTaskStates.get(task.id);
        if (completionDelivery === undefined) {
          return [];
        }
        return [
          {
            type: "subagent.updated" as const,
            threadId,
            ...(task.runId === null ? {} : { runId: task.runId }),
            nodeId: task.id,
            driver: task.driver,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
            payload: {
              ...task,
              completionDelivery,
              updatedAt: now,
            },
          },
        ];
      });
      const updates: Array<Omit<OrchestrationV2DomainEvent, "id">> = [
        ...(input.leadingEvents ?? []),
        ...taskEvents,
        {
          type: "run.updated",
          threadId,
          runId: updatedParentRun.id,
          ...(updatedParentRun.rootNodeId === null ? {} : { nodeId: updatedParentRun.rootNodeId }),
          providerInstanceId: updatedParentRun.providerInstanceId,
          occurredAt: now,
          payload: updatedParentRun,
        },
      ];
      // A new offer goes through the provider listener after we release the queue.
      // Reserve its turn here instead, atomically with retiring the unread generation.
      if (
        nextDelivery &&
        input.unreadWake &&
        (yield* projectionStore.canStartQueuedRun(threadId))
      ) {
        const events = yield* Ref.make(yield* Effect.forEach(updates, makeSystemEvent));
        const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
        const commandId = CommandId.make(`command:unread-wake:${nextDelivery.messageId}`);
        const planned = yield* dispatchMessage(
          {
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: nextDelivery.messageId,
            createdBy: "agent",
            creationSource: "server",
            text: delegatedCompletionWakeDetail(
              nextDelivery.taskIds,
              projection.subagents,
              teamBoard?.completion,
            ),
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: nextDelivery.generation,
              taskIds: nextDelivery.taskIds,
            },
          },
          events,
          effects,
          { unreadWake: input.unreadWake },
        ).pipe(Effect.provideService(ProjectAdmissionCommandId, commandId), Effect.result);
        if (planned._tag === "Success") {
          yield* eventSink.writeWithEffects({
            events: yield* Ref.get(events),
            effects: yield* Ref.get(effects),
          });
          return;
        }
        // The ordinary offer also handles disabled providers.
      }
      yield* writeSystemEvents(updates);
      if (nextDelivery !== null) {
        yield* offerDelegatedCompletionDeliveries(threadId);
      }
    },
  );

  const finalizeDelegatedCompletionDelivery = (threadId: ThreadId, runId: RunId) =>
    Effect.gen(function* () {
      // Ordinary turns do not own a delegated delivery. Read just their input
      // before loading the cohort state needed to settle an actual delivery.
      const message = yield* projectionStore.getRunMessage(threadId, runId);
      // A queued wake that joined another turn left this run cancelled and unread; that turn owns it.
      if (message?.delegatedCompletion === undefined || message.runId !== runId) return;
      const projection = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "messages", "subagents"],
        {
          runIds: [runId, message.delegatedCompletion.parentRunId],
          messageIds: [message.id],
        },
      );
      const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
      const deliveryMessage =
        deliveryRun === undefined
          ? undefined
          : projection.messages.find((candidate) => candidate.id === deliveryRun.userMessageId);
      const messageOwnership = deliveryMessage?.delegatedCompletion;
      if (deliveryRun === undefined || messageOwnership === undefined) {
        return;
      }
      const parentRun = projection.runs.find(
        (candidate) => candidate.id === messageOwnership.parentRunId,
      );
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort === undefined ||
        delivery === null ||
        delivery === undefined ||
        delivery.messageId !== deliveryRun.userMessageId ||
        delivery.generation !== messageOwnership.generation
      ) {
        return;
      }

      const now = yield* DateTime.now;
      const cutStatus =
        deliveryRun.status === "failed" ||
        deliveryRun.status === "interrupted" ||
        deliveryRun.status === "cancelled";
      // A cut wake whose turn already answered was read: a restart's continuation resumes
      // that turn, so offering the same results again would make the lead redo its work.
      const unread = cutStatus && !(yield* runProducedOutput(threadId, runId));
      // An unread failed or interrupted wake rides the next turn; an unread cancelled one
      // wakes the parent again.
      const deferred = unread && deliveryRun.status !== "cancelled";
      const nextTaskStates = new Map<
        OrchestrationV2Subagent["id"],
        OrchestrationV2Subagent["completionDelivery"]
      >();
      for (const task of projection.subagents) {
        if (
          task.origin !== "app_owned" ||
          !delivery.taskIds.includes(task.id) ||
          task.completionDelivery?.state !== "claimed"
        ) {
          continue;
        }
        nextTaskStates.set(task.id, {
          state: unread ? "pending" : "acknowledged",
          observedByRunId: unread ? null : deliveryRun.id,
          ...(deferred ? { withNextTurn: true } : {}),
        });
      }
      // The first sign of a limit may be the failure of the wake itself.
      const recovery =
        deferred && deliveryRun.status === "failed"
          ? yield* delegatedResultRecovery(
              projection.thread,
              deliveryRun,
              (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                turnItemRunIds: [runId],
                turnItemTypes: ["error"],
                turnItemStatuses: ["failed"],
              })).turnItems,
              now,
            )
          : undefined;
      yield* settleDelegatedCompletionTasks({
        projection,
        parentRun,
        ...(recovery ? { leadingEvents: [recovery] } : {}),
        cohort: { ...cohort, delivery: null },
        nextTaskStates,
        now,
        joinsTurn: hasLiveRun({ runs: [deliveryRun] }),
      });
    });

  /** Whether the running turn is known to take no news, so whatever is offered now queues behind it. */
  const turnRefusesNews = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const {
      providerThreads,
      providerTurns,
      providerSessions: storedSessions,
    } = yield* projectionStore.getThreadRecords(
      threadId,
      ["providerThreads", "providerTurns", "providerSessions"],
      {
        providerThreadIds: run.providerThreadId === null ? [] : [run.providerThreadId],
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      },
    );
    if (providerTurns.some((turn) => turn.steeringUnavailable !== undefined)) return true;
    const sessionId = providerThreads[0]?.providerSessionId;
    if (sessionId == null) return false;
    const session = yield* providerSessions
      .get(sessionId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const turns = Option.isSome(session)
      ? session.value.providerSession.capabilities.turns
      : storedSessions.find((candidate) => candidate.id === sessionId)?.capabilities.turns;
    return turns !== undefined && !takesNewsMidTurn(turns);
  });

  /** False while the running turn has yet to show that it read the wake that started it. */
  const settleReadWake = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      activeRunsOnly: true,
    });
    const live = runs.find((run) => hasLiveRun({ runs: [run] }));
    if (live === undefined) return true;
    const wake = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      { messageDelivery: { messageId: live.userMessageId } },
    );
    const parentRunId = wake.messages[0]?.delegatedCompletion?.parentRunId;
    const cohort = wake.runs.find((run) => run.id === parentRunId)?.delegatedCompletion;
    if (
      cohort?.disposition !== "open" ||
      cohort.delivery?.messageId !== live.userMessageId ||
      !wake.subagents.some(
        (task) =>
          task.origin === "app_owned" &&
          task.runId === parentRunId &&
          task.completionWake === "always" &&
          task.completionDelivery?.state === "pending" &&
          !task.completionDelivery.withNextTurn &&
          isTerminalDelegatedTaskStatus(task.status),
      )
    )
      return true;
    // What cannot join waits for the turn's end, where all of it shares one next turn.
    if (yield* turnRefusesNews(threadId, live)) return true;
    if (!(yield* runProducedOutput(threadId, live.id))) return false;
    yield* finalizeDelegatedCompletionDelivery(threadId, live.id);
    return true;
  });

  const unreadWakes = new Set<ThreadId>();
  /**
   * Results that come in while the lead works on an earlier wake join that turn. Its end can be
   * an hour of merging away. The wake counts as read by the same proof its end uses, so this
   * looks again until the turn wrote or did something. Callers hold the thread's lock.
   */
  const joinWakeTurn = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (unreadWakes.has(threadId) || (yield* settleReadWake(threadId))) return;
    unreadWakes.add(threadId);
    const look = settleReadWake(threadId).pipe(
      Effect.tap((settled) => Effect.sync(() => settled && unreadWakes.delete(threadId))),
    );
    yield* Effect.sleep("3 seconds").pipe(
      Effect.andThen(threadDispatch.withLock(threadId, look)),
      Effect.repeat({ until: (settled) => settled }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to bring new subagent results into the running turn", {
          threadId,
          cause,
        }),
      ),
      Effect.ensuring(Effect.sync(() => unreadWakes.delete(threadId))),
      Effect.forkIn(delegatedCompletionScope, { startImmediately: true }),
    );
  });

  const withdrawEndedQuestions = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      activeRunsOnly: true,
    });
    const notices = runs.filter(
      (run) =>
        run.status === "queued" &&
        run.userMessageId.startsWith(DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX),
    );
    if (notices.length === 0) return;
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: notices.map((run) => run.userMessageId),
    });
    for (const run of notices) {
      const message = messages.find(({ id }) => id === run.userMessageId);
      if (message === undefined || !(yield* tellsOfEndedQuestion(message))) continue;
      yield* dispatchWithReceipt({
        type: "queued-run.cancel",
        commandId: CommandId.make(`command:withdraw-ended-question:${run.id}`),
        threadId,
        runId: run.id,
      });
    }
  });

  /** Queues other news a turn dropped unread again, under its own message. */
  const requeueUnreadNews = (
    run: OrchestrationV2Run,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    /** The caller starts the queue next. */
    queueContinues: boolean,
  ) =>
    Effect.forEach(
      messages,
      (message) =>
        Effect.gen(function* () {
          const steer = (yield* effectOutbox.steersForMessage(run.threadId, message.id)).at(-1);
          if (steer?.request.type !== "provider-turn.steer") return;
          yield* dispatchWithReceiptEffect({
            type: "message.dispatch",
            // A late worker can fall back to a follow-up too. Both use the same receipt.
            commandId: CommandId.make(`command:steer-follow-up:${steer.id}`),
            threadId: run.threadId,
            messageId: message.id,
            // Keep the original place even when joining a restart continuation.
            // A later update can already have been queued by a recovering worker.
            steerQueuePosition: steer.request.queuePosition,
            // Rebuild the queue before releasing it. Otherwise this dispatch starts a
            // later send first, before the scheduler can see the unread notice.
            ...(queueContinues
              ? {
                  unreadSteer: {
                    runId: run.id,
                    afterRunOrdinal: steer.request.afterRunOrdinal ?? run.ordinal,
                    earlierMessages: [],
                    requestedAt: message.createdAt,
                  },
                }
              : {}),
            text: message.text,
            ...(message.context ? { context: message.context } : {}),
            attachments: message.attachments,
            createdBy: message.createdBy,
            creationSource: message.creationSource,
            ...(message.notification === undefined ? {} : { notification: message.notification }),
            ...threadSendFields(message),
            dispatchMode: { type: "queue_after_active" },
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to queue unread news again", {
              threadId: run.threadId,
              messageId: message.id,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  /**
   * A provider can queue a steered wake and drop it unread after its steer was accepted
   * (Claude when its process exits). A subagent's results go back to pending so another wake
   * delivers them, and other news is queued again. News waits for a restart or retry that is
   * still to continue the turn, and then joins that.
   * After Stop or archiving, results wait for the next turn, as unread user steers do, and
   * other news is dropped. Send now ends only the turn, so news takes its place in the queue.
   */
  const reopenUnreadSteeredWakes = Effect.fn("Orchestrator.reopenUnreadSteeredWakes")(function* (
    threadId: ThreadId,
    runId: RunId,
    restartSettled = false,
  ) {
    // Check indexed items first so normal completions never read a transcript.
    const { thread, turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["notification"],
      turnItemStatuses: ["pending", "cancelled"],
      turnItemRunIds: [runId],
    });
    if (turnItems.length === 0) return;
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [runId],
    });
    const delegated = messages.filter(
      (message) => message.delegatedCompletion !== undefined && message.role === "user",
    );
    const unread = delegated.flatMap((message) => {
      const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
      const item = turnItems.find((candidate) => candidate.id === itemId);
      const ownership = message.delegatedCompletion;
      return item === undefined || ownership === undefined ? [] : [{ message, item, ownership }];
    });
    const unreadItemIds = new Set(turnItems.map((item) => item.id));
    const news = messages
      .filter(
        (message) =>
          message.notification !== undefined &&
          message.delegatedCompletion === undefined &&
          unreadItemIds.has(idAllocator.derive.userTurnItem({ messageId: message.id })),
      )
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      );
    if (unread.length + news.length === 0) return;
    const { runs: queue } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      activeRunsOnly: true,
    });
    const host =
      news.length === 0 || thread.archivedAt !== null || thread.deletedAt !== null
        ? undefined
        : (yield* projectionStore.getThreadRecords(threadId, ["runs"], { runIds: [runId] }))
            .runs[0];
    const { turnItems: stops } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
      turnItemRunIds: [runId],
    });
    const queueGoesOn = !queue.some(
      (other) => other.queueHeld && other.queueHoldReason?.kind !== "manual",
    );
    if (thread.archivedAt !== null || stopWasRequested(stops)) {
      // Stop and archiving start nothing new, so what the turn never read waits for the next one:
      // results it had accepted, and, when Stop kept the subagents, a wake it had not accepted
      // yet. That wake also gives back the cohort's delivery slot, so later siblings can wake.
      const now = yield* DateTime.now;
      for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
        const projection = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "subagents"],
          {
            runIds: [parentRunId],
          },
        );
        const parentRun = projection.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) continue;
        const cohort = parentRun.delegatedCompletion;
        const delivery = cohort?.disposition === "open" ? cohort.delivery : null;
        const ofParent = unread.filter(({ ownership }) => ownership.parentRunId === parentRunId);
        const unaccepted = ofParent.some(({ message }) => message.id === delivery?.messageId);
        const claimed = new Set(unaccepted ? delivery?.taskIds : []);
        const accepted = new Set(
          ofParent.flatMap(({ message, ownership }) =>
            message.id === delivery?.messageId ? [] : ownership.taskIds,
          ),
        );
        const taskEvents = projection.subagents.flatMap((task) =>
          task.origin === "app_owned" &&
          ((claimed.has(task.id) && task.completionDelivery?.state === "claimed") ||
            (accepted.has(task.id) &&
              task.completionDelivery?.state === "delivered" &&
              task.completionDelivery.observedByRunId === runId))
            ? [
                {
                  type: "subagent.updated" as const,
                  threadId,
                  ...(task.runId === null ? {} : { runId: task.runId }),
                  nodeId: task.id,
                  driver: task.driver,
                  providerInstanceId: task.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...task,
                    completionDelivery: {
                      state: "pending" as const,
                      observedByRunId: null,
                      withNextTurn: true as const,
                    },
                    updatedAt: now,
                  },
                },
              ]
            : [],
        );
        yield* writeSystemEvents([
          ...ofParent.map(({ item }) => ({
            type: "turn-item.updated" as const,
            threadId,
            runId,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: parentRun.providerInstanceId,
            occurredAt: now,
            payload: {
              ...item,
              status: "interrupted" as const,
              completedAt: now,
              updatedAt: now,
            },
          })),
          ...taskEvents,
          ...(cohort === undefined || !unaccepted
            ? []
            : [
                {
                  type: "run.updated" as const,
                  threadId,
                  runId: parentRun.id,
                  ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
                  providerInstanceId: parentRun.providerInstanceId,
                  occurredAt: now,
                  payload: delegatedCompletionWrite(parentRun, { ...cohort, delivery: null }),
                },
              ]),
        ]);
      }
      // Send now and Stop reply end only the turn. Whoever sent this news works on.
      if (host !== undefined && !allWorkWasStopped(stops))
        yield* requeueUnreadNews(host, news, queueGoesOn);
      // What Stop ended has nothing more to tell.
      else if (news.length > 0)
        yield* writeSystemEvents(
          turnItems.flatMap((item) =>
            item.status === "pending" &&
            news.some(({ id }) => idAllocator.derive.userTurnItem({ messageId: id }) === item.id)
              ? [
                  {
                    type: "turn-item.updated" as const,
                    threadId,
                    runId,
                    ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
                    occurredAt: now,
                    payload: {
                      ...item,
                      status: "interrupted" as const,
                      completedAt: now,
                      updatedAt: now,
                    },
                  },
                ]
              : [],
          ),
        );
      return;
    }
    if (
      host !== undefined &&
      host.automaticProviderRetry?.status !== "scheduled" &&
      (restartSettled || !(yield* awaitsRestartContinuation(host)))
    )
      // Group unread news in send order, even when the person's messages stay paused.
      yield* requeueUnreadNews(host, news, host.status === "completed" && queueGoesOn);
    for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "subagents"], {
        runIds: [parentRunId, runId],
      });
      const parentRun = projection.runs.find((run) => run.id === parentRunId);
      const cohort = parentRun?.delegatedCompletion;
      if (parentRun === undefined || cohort === undefined || cohort.disposition !== "open") {
        continue;
      }
      const ofParent = unread.filter(({ ownership }) => ownership.parentRunId === parentRunId);
      // An unaccepted wake is still the cohort's delivery and is offered again as it is.
      if (ofParent.some(({ message }) => cohort.delivery?.messageId === message.id)) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
      }
      const accepted = ofParent.filter(({ message }) => cohort.delivery?.messageId !== message.id);
      if (accepted.length === 0) continue;
      const taskIds = new Set(accepted.flatMap(({ ownership }) => ownership.taskIds));
      const nextTaskStates = new Map(
        projection.subagents
          .filter(
            (task) =>
              task.origin === "app_owned" &&
              taskIds.has(task.id) &&
              task.completionDelivery?.state === "delivered" &&
              task.completionDelivery.observedByRunId === runId,
          )
          .map((task) => [task.id, { state: "pending" as const, observedByRunId: null }]),
      );
      const now = yield* DateTime.now;
      // Interrupted marks a dropped wake as handed to a new one, so it is reopened only once.
      // It commits with the tasks' reset, so neither can land without the other.
      const markers = accepted.map(({ item }) => ({
        type: "turn-item.updated" as const,
        threadId,
        runId,
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: { ...item, status: "interrupted" as const, completedAt: now, updatedAt: now },
      }));
      if (nextTaskStates.size === 0) {
        yield* writeSystemEvents(markers);
        continue;
      }
      const host = projection.runs.find((run) => run.id === runId);
      const first = accepted
        .filter(({ ownership }) => ownership.taskIds.some((id) => nextTaskStates.has(id)))
        .toSorted(
          (a, b) =>
            DateTime.toEpochMillis(a.message.createdAt) -
            DateTime.toEpochMillis(b.message.createdAt),
        )[0];
      yield* settleDelegatedCompletionTasks({
        projection,
        parentRun,
        cohort,
        nextTaskStates,
        now,
        ...(host?.status === "completed" && first
          ? { unreadWake: { host, requestedAt: first.message.createdAt } }
          : {}),
        leadingEvents: markers,
      });
    }
  });

  /** Accepts a wake the provider received and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly steered?: boolean;
    readonly now: DateTime.Utc;
  }) {
    const { projection, now } = input;
    const threadId = projection.thread.id;
    const message = projection.messages.find((row) => row.id === input.messageId);
    const ownership = message?.delegatedCompletion;
    const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    const emitEvent = emit(input.events, input.command);
    if (
      parentRun === undefined ||
      cohort === undefined ||
      cohort.disposition !== "open" ||
      delivery == null ||
      delivery.messageId !== input.messageId ||
      delivery.generation !== ownership?.generation
    ) {
      return undefined;
    }
    // settled_only tasks defer only to a blocking wait in their spawning run.
    const parentIsLive = hasLiveRun({ runs: [parentRun] });
    const pendingTaskIds =
      projection.thread.archivedAt === null && projection.thread.deletedAt === null
        ? projection.subagents
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === parentRun.id &&
                task.completionDelivery?.state === "pending" &&
                !task.completionDelivery.withNextTurn &&
                isTerminalDelegatedTaskStatus(task.status) &&
                (!parentIsLive || task.completionWake === "always"),
            )
            .map((task) => task.id)
        : [];
    const nextDelivery =
      pendingTaskIds.length === 0
        ? null
        : {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(
                    projectionStore.getMessageCount(projection.thread.id),
                  )) + 1,
              }),
            ),
            taskIds: pendingTaskIds,
          };
    const acceptedIds = new Set(delivery.taskIds);
    const pendingIds = new Set(pendingTaskIds);
    for (const task of projection.subagents) {
      // A steer receipt only confirms delivery to the provider. task_status can
      // still acknowledge the result independently before that steer is read.
      const state = pendingIds.has(task.id)
        ? "claimed"
        : acceptedIds.has(task.id) && task.completionDelivery?.state === "claimed"
          ? input.steered
            ? "delivered"
            : "acknowledged"
          : undefined;
      if (state === undefined) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: {
            state,
            observedByRunId: state === "claimed" ? null : (message?.runId ?? null),
          },
          updatedAt: now,
        },
      });
    }
    // Accepted wakes carry the results, so they acknowledge only this batch.
    yield* emitEvent({
      type: "run.updated",
      threadId,
      runId: parentRun.id,
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: delegatedCompletionWrite(parentRun, {
        ...cohort,
        nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
        delivery: nextDelivery,
      }),
    });
    return parentRun.id;
  });

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "messages", "subagents"], {
        messageDelivery: { messageId: command.messageId },
      })
      .pipe(mapDispatchError(command));
    const now = yield* DateTime.now;
    // A receipt arriving after its host turn dropped the notification cannot acknowledge it.
    const message = projection.messages[0];
    const host = projection.runs.find((run) => run.id === message?.runId);
    const item =
      host && host.userMessageId !== command.messageId
        ? yield* projectionStore
            .getTurnItem({
              threadId: command.threadId,
              itemId: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
            })
            .pipe(mapDispatchError(command))
        : null;
    const steered =
      item?.type === "notification" && item.runId === host?.id && item.providerTurnId != null;
    const unread =
      steered &&
      host &&
      delegatedTaskTerminalStatus(host.status) !== null &&
      (item.status === "pending" || item.status === "cancelled");
    const accepted = unread
      ? undefined
      : yield* acceptDelegatedCompletionDelivery({
          command,
          events,
          projection,
          steered,
          messageId: command.messageId,
          now,
        });
    if (accepted === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  // A restart/retry prepares its prompt outside the thread lock. A native receipt or a
  // queue promotion can win in between. Admit the prompt and acknowledge its steers together.
  const dispatchReplay = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
    replay: NonNullable<typeof command.midTurnReplay>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { turnItems } = yield* projectionStore
      .getThreadRecords(command.threadId, ["turnItems"], {
        turnItemRunIds: replay.messages.flatMap((message) =>
          message.runId === null ? [] : [message.runId],
        ),
        turnItemTypes: ["user_message"],
        turnItemMessageIds: replay.messages.map((message) => message.id),
      })
      .pipe(mapDispatchError(command));
    const accepted = replay.messages.flatMap((message) => {
      const item = turnItems.find(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.messageId === message.id &&
          candidate.runId === message.runId,
      );
      return item?.type === "user_message" &&
        steerRecovery(item, { continuation: true }) === "replay"
        ? [{ item, message }]
        : [];
    });
    const { context: _context, ...base } = command;
    const messages = accepted.map(({ message }) => message);
    const own = replay.request === undefined ? [] : [{ ...replay.request, text: "" }];
    const prompt = {
      ...withUnreadMessages(replay.prompt, [...own, ...messages]),
      text: withUnreadMessages(replay.prompt, messages).text,
    };
    yield* dispatchMessage(
      {
        ...base,
        ...prompt,
        ...(command.notification?.detail === undefined
          ? {}
          : { notification: { ...command.notification, detail: prompt.text } }),
      },
      events,
      effects,
    );
    const created = (yield* Ref.get(events)).find(
      (event) => event.type === "run.created" && event.payload.userMessageId === command.messageId,
    );
    if (created?.type !== "run.created") return;
    for (const { item } of accepted) {
      if (item.runId === null) continue;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: item.runId,
        ...(item.nodeId ? { nodeId: item.nodeId } : {}),
        occurredAt: created.occurredAt,
        payload: {
          ...item,
          status: "completed",
          steerDeliveryRunId: created.payload.id,
          completedAt: created.occurredAt,
          updatedAt: created.occurredAt,
        },
      });
    }
  });

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: OrchestrationV2ServerCommand,
    accountMoveBoundary?: AccountMoveBoundary,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: CancelUnsettledEffects;
      readonly onCommit?: ReadonlyArray<() => void>;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    const onCommit: Array<() => void> = [];
    let cancelUnsettledEffects: CancelUnsettledEffects | undefined;
    if (
      !isAgentModelChange(command) &&
      !(
        (command.type === "thread.model-selection.set" || command.type === "provider.switch") &&
        command.switchNow !== undefined &&
        accountMoveBoundary === undefined
      ) &&
      [
        "thread.archive",
        "thread.delete",
        "thread.settle",
        "thread.snooze",
        "thread.model-selection.set",
        "provider.switch",
        "provider-session.detach",
        "checkpoint.rollback",
      ].includes(command.type)
    ) {
      // A missing thread has no retries to cancel; the command itself reports it.
      const records = yield* projectionStore
        .getThreadRecords(commandThreadId(command), ["runs"], { scheduledRetryRunsOnly: true })
        .pipe(
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          mapDispatchError(command),
        );
      for (const run of records?.runs ?? [])
        yield* updateAutomaticProviderRetry(command, events, run, "cancelled");
    }
    switch (command.type) {
      case "delegated_task.remote.sync":
        yield* dispatchRemoteSubagentSync(command, events).pipe(mapDispatchError(command));
        break;
      case "delegated_task.adopt":
        yield* dispatchDelegatedTaskAdopt(command, events).pipe(
          Effect.catchIf(
            (error) =>
              error._tag !== "OrchestratorThreadAboveModeLimitError" &&
              error._tag !== "OrchestratorDispatchError",
            (cause) => Effect.fail(mapDispatchCause(command, cause)),
          ),
        );
        break;
      case "thread.remote-parent.reparent": {
        const child = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if (
          child.deletedAt !== null ||
          child.lineage.relationshipToParent !== "subagent" ||
          child.lineage.parentEnvironmentId !== command.parentEnvironmentId ||
          child.lineage.parentThreadId === null
        )
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Not a remote subagent of that environment.",
          });
        const storedGeneration = child.lineage.reparentGeneration ?? 0;
        if (command.generation <= storedGeneration) break;
        const now = yield* DateTime.now;
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: child.id,
          occurredAt: now,
          payload: {
            ...child,
            lineage: {
              ...child.lineage,
              parentThreadId: command.toParentThreadId,
              reparentGeneration: NonNegativeInt.make(command.generation),
            },
            updatedAt: now,
          },
        });
        break;
      }
      case "thread.create":
        yield* dispatchThreadCreate(command, events);
        break;
      case "provider-retry.cancel": {
        const { thread, runs } = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
          .pipe(mapDispatchError(command));
        const run = runs.find((run) => run.id === command.runId);
        if (run !== undefined)
          yield* updateAutomaticProviderRetry(
            command,
            events,
            run,
            command.exhausted ? "exhausted" : "cancelled",
          );
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: thread,
        });
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // Automatic settlement (#8600): the sweep evaluated a shell snapshot,
        // so re-check against the live thread before settling. Any change
        // after the snapshot — or any explicit override, including the
        // un-settle button's "active" — wins over the sweep.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        // Recheck under the command lock. A resume or live question can arrive
        // at the same timestamp as the sweep. A manual settle still cancels it.
        const limited = thread.limitRecovery?.autoResume === true;
        const current = yield* loadProjectionForCommand(
          command,
          ["runtimeRequests", "runs", "turnItems"],
          {
            pendingRuntimeRequestsOnly: true,
            ...(limited ? {} : { scheduledRetryRunsOnly: true }),
            turnItemTypes: ["secret_request"],
            turnItemStatuses: ["waiting"],
          },
        );
        const latest = limited ? latestExecutedRun(current.runs) : null;
        if (
          current.runtimeRequests.length > 0 ||
          current.turnItems.length > 0 ||
          // Between two tries, or cut by a restart: settling would drop what comes next.
          current.runs.some((run) => run.automaticProviderRetry?.status === "scheduled") ||
          (yield* effectOutbox
            .pendingRestartContinuation(command.threadId)
            .pipe(mapDispatchError(command))) !== undefined ||
          (latest?.status === "failed" &&
            latest.id === thread.limitRecovery?.runId &&
            latest.providerInstanceId === thread.providerInstanceId)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread is waiting for input, a retry, a restart or usage-limit recovery.",
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
          undefined,
          undefined,
          "auto-settle",
        );
        break;
      }
      case "thread.delete": {
        const projection = yield* projectionStore
          .getThreadRecords(command.threadId, ...threadDeletionRecords)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        const stale = staleArchiveRow(command, projection.thread);
        if (stale) return yield* stale;
        if (projection.thread.moveImport !== undefined && projection.thread.deletedAt === null) {
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            reason: "This chat is still moving.",
          });
        }
        return yield* mapDispatchError(command)(
          planThreadDeletion({
            command,
            projection,
            attachmentIds: yield* projectionStore
              .getThreadAttachmentIds(command.threadId)
              .pipe(mapDispatchError(command)),
            now: yield* DateTime.now,
            idAllocator,
          }),
        );
      }
      case "thread.archive":
      case "thread.unarchive":
      case "thread.settle":
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tool-overrides.set":
      case "thread.mark-unread":
      case "thread.metadata.update":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        cancelUnsettledEffects = yield* dispatchThreadMutation(
          command,
          events,
          effects,
          onCommit,
          accountMoveBoundary,
        );
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "message.dispatch": {
        // The provider owns a native subagent's conversation, so a sent
        // message has nowhere to go. Answers to a subagent's questions never
        // target it either: adapters ask them on the top-level parent thread.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          command.threadSendCompletion &&
          (thread.archivedAt !== null || thread.deletedAt !== null)
        )
          break;
        // A phone or a second window may not know yet that the chat is gone.
        if (thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is deleted.`,
          });
        }
        if (thread.movedTo !== undefined || thread.moveImport !== undefined) {
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            reason:
              thread.movedTo === undefined
                ? "This chat is still moving."
                : "This chat has moved to another computer.",
          });
        }
        if (isProviderNativeSubagentThread(thread)) {
          return yield* new OrchestratorSubagentThreadReadOnlyError({
            commandId: command.commandId,
            threadId: command.threadId,
          });
        }
        const sender =
          command.createdBy === "agent" &&
          command.creationSource === "mcp" &&
          command.senderThreadId !== undefined &&
          isLinkedMember(thread, command.senderThreadId)
            ? yield* projectionStore
                .getThread(command.senderThreadId)
                .pipe(mapDispatchError(command))
            : undefined;
        // Provenance comes from the one link that joins these two chats, never from the text.
        const link = sender === undefined ? undefined : sharedLink(thread, sender);
        if (
          sender !== undefined &&
          link !== undefined &&
          (command.linkedPeer === undefined || command.linkedPeer.linkId === link.id)
        ) {
          if (command.mcpAttachmentSend === true || command.attachments.length > 0)
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: LINK_PEER_TEXT_ONLY,
            });
          const quiet = inactiveLinkTarget(thread);
          const provenance = command.linkedPeer ?? {
            linkId: link.id,
            title: linkPeerTitle(sender.title),
            providerInstanceId: sender.providerInstanceId,
          };
          yield* dispatchMessage(
            {
              ...command,
              notifySenderOnCompletion: false,
              linkedPeer: quiet ? { ...provenance, quiet: true } : provenance,
            },
            events,
            effects,
          );
          break;
        }
        // A message from a chat on another computer, built by RemoteLinkService from a frame:
        // provenance and text only, from the active link record.
        if (
          command.linkedPeer?.remote === true &&
          command.senderThreadId === undefined &&
          command.createdBy === "agent" &&
          command.creationSource === "mcp"
        ) {
          const remoteLink = linkById(thread, command.linkedPeer.linkId);
          if (!isRemoteLink(remoteLink) || remoteLink.remote.state !== "active")
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "This link has changed.",
            });
          if (command.mcpAttachmentSend === true || command.attachments.length > 0)
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: LINK_PEER_TEXT_ONLY,
            });
          const provenance = remoteLinkPeer(remoteLink);
          // Only these fields: never a model, mode, context, notification or continuation.
          yield* dispatchMessage(
            {
              type: "message.dispatch",
              commandId: command.commandId,
              threadId: command.threadId,
              messageId: command.messageId,
              text: command.text,
              attachments: [],
              createdBy: "agent",
              creationSource: "mcp",
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
              notifySenderOnCompletion: false,
              linkedPeer: inactiveLinkTarget(thread) ? { ...provenance, quiet: true } : provenance,
            },
            events,
            effects,
          );
          break;
        }
        if (command.linkedPeer !== undefined)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "This link has changed.",
          });
        // More work from its lead ends with the lead's Stop, just as a new subagent does. After
        // Send now and Stop reply, what the lead still has at work can go on asking.
        if (
          command.createdBy === "agent" &&
          command.creationSource === "mcp" &&
          command.unreadSteer === undefined &&
          command.midTurnReplay === undefined &&
          command.senderThreadId !== undefined &&
          thread.lineage.relationshipToParent === "subagent" &&
          command.senderThreadId === thread.lineage.parentThreadId
        )
          yield* refuseStoppedAgent(command, command.senderThreadId, allWorkWasStopped);
        if (command.midTurnReplay)
          yield* dispatchReplay(command, command.midTurnReplay, events, effects);
        else yield* dispatchMessage(command, events, effects);
        yield* recordSubagentFollowup(thread, command, events).pipe(mapDispatchError(command));
        break;
      }
      case "thread.created.report": {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if (thread.createdChat?.startup !== "pending") break;
        const now = yield* DateTime.now;
        const shell = yield* projectionStore
          .getThreadShell(thread.id)
          .pipe(mapDispatchError(command));
        const failedFirst =
          shell?.status === "failed" &&
          shell.latestRunId === thread.createdChat.firstRunId &&
          shell.providerRetryAt === undefined;
        const updated = yield* recordCreatedChatFailure(
          command,
          {
            ...thread,
            createdChat: {
              ...thread.createdChat,
              startup: command.startup,
              ...(failedFirst && thread.createdChat.failure === undefined
                ? { failure: (shell.lastError ?? "Unknown error").slice(0, 200) }
                : {}),
            },
            updatedAt: now,
          },
          effects,
        );
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: thread.id,
          occurredAt: now,
          payload: updated,
        });
        break;
      }
      case "notification.delivery.accept":
        yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events);
        break;
      case "runtime-request.respond": {
        yield* dispatchRuntimeRequestRespond(command, events, effects, onCommit);
        break;
      }
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects, onCommit);
        break;
      case "thread.user-input.keep-open":
        yield* dispatchThreadUserInputKeepOpen(command, events);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        // Stop also stops every delegated task under the thread once it commits.
        if (command.holdQueue === true && command.keepHelpers !== true) {
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        onCommit.push(() => claudeTimers?.session.forget(command.threadId));
        break;
      case "queued-message.promote-to-steer":
        yield* dispatchQueuedMessagePromoteToSteer(command, events, effects);
        break;
      case "queue.resume": {
        const projection = yield* projectionStore
          .getMessageDispatchProjection(command.threadId, {
            needsRunHistory: false,
            resumeQueue: true,
          })
          .pipe(mapDispatchError(command));
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        if (needsWorktree(projection.thread)) return yield* missingWorktree(command);
        const limited = yield* nextDeliverableQueuedRun(projection).pipe(
          Effect.flatMap((next) => queuedWorkUsageLimit(projection, next)),
          mapDispatchError(command),
        );
        if (limited !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Continue the limited thread before resuming its queue.",
          });
        }
        const now = yield* DateTime.now;
        const queued = projection.runs.filter((run) => run.status === "queued");
        if (queued.length > 0) {
          // What was queued goes first now, as a new message would, so nothing waits any more.
          const { runs: waiting } = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs"], { scheduledRetryRunsOnly: true })
            .pipe(mapDispatchError(command));
          for (const run of waiting)
            yield* updateAutomaticProviderRetry(command, events, run, "cancelled");
        }
        for (const run of queued) {
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, queueHeld: false, queueHoldReason: undefined },
          });
        }
        if (queued.length === 0) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
        }
        break;
      }
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "thread.background-work.settle":
        cancelUnsettledEffects = yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.wake-policy":
        yield* dispatchDelegatedTaskWakePolicy(command, events);
        break;
      case "delegated_task.cancel-requested": {
        const parent = yield* projectionStore
          .getThreadRecords(command.parentThreadId, ["subagents"], {
            subagentIds: [command.taskId],
          })
          .pipe(mapDispatchError(command));
        const task = parent.subagents.find(
          (task) => task.id === command.taskId && task.origin === "app_owned",
        );
        if (task && !isTerminalDelegatedTaskStatus(task.status) && !task.cancellationRequested) {
          const now = yield* DateTime.now;
          yield* emit(
            events,
            command,
          )({
            type: "subagent.updated",
            threadId: command.parentThreadId,
            occurredAt: now,
            payload: { ...task, cancellationRequested: true, updatedAt: now },
          });
        }
        break;
      }
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events, effects);
        break;
      case "user_question.ask":
        yield* dispatchUserQuestionAsk(command, events, onCommit);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    if (
      command.type === "message.dispatch" ||
      command.type === "thread.stop" ||
      (command.type === "run.interrupt" && command.keepHelpers !== true) ||
      command.type === "thread.archive" ||
      command.type === "thread.settle"
    ) {
      const planned = yield* Ref.get(events);
      const supersedes =
        command.type !== "message.dispatch" ||
        (planned.some(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === command.threadId &&
            event.payload.role === "user",
        ) &&
          !planned.some(
            (event) =>
              event.type === "run.created" &&
              event.payload.userMessageId === command.messageId &&
              event.payload.status === "queued",
          ));
      if (supersedes) {
        const current = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if (current.limitRecovery?.delegated !== undefined) {
          const { thread } = yield* getProjectionWithPendingEvents(
            command.threadId,
            events,
            "thread",
          );
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, limitRecovery: null },
          });
        }
      }
    }
    if (!String(command.commandId).startsWith("command:runtime-reconcile:")) {
      const planned = yield* Ref.get(events);
      for (const event of planned) {
        if (
          event.type !== "run.updated" ||
          event.payload.ordinal !== 1 ||
          event.payload.status !== "failed" ||
          // Its automatic retry speaks for the chat.
          event.payload.automaticProviderRetry?.status === "scheduled" ||
          event.payload.automaticProviderRetry?.status === "started"
        )
          continue;
        const thread = yield* projectionStore
          .getThread(event.threadId)
          .pipe(mapDispatchError(command));
        const receipt = thread.createdChat;
        if (
          receipt === undefined ||
          receipt.failure !== undefined ||
          (receipt.firstRunId !== null && receipt.firstRunId !== event.payload.id)
        )
          continue;
        const error = planned.find(
          (candidate) =>
            candidate.type === "turn-item.updated" &&
            candidate.threadId === thread.id &&
            candidate.payload.type === "error" &&
            candidate.payload.runId === event.payload.id,
        );
        const failure =
          error?.type === "turn-item.updated" && error.payload.type === "error"
            ? error.payload.failure.message
            : "Unknown error";
        const now = yield* DateTime.now;
        const updated = yield* recordCreatedChatFailure(
          command,
          {
            ...thread,
            createdChat: {
              ...receipt,
              firstRunId: event.payload.id,
              failure: failure.slice(0, 200),
            },
            updatedAt: now,
          },
          effects,
        );
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: thread.id,
          occurredAt: now,
          payload: updated,
        });
      }
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(onCommit.length === 0 ? {} : { onCommit }),
    };
  });

  const dispatchWithReceiptEffect = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    steerGuard?: {
      readonly runId: RunId;
      readonly attemptId: NonNullable<OrchestrationV2Run["activeAttemptId"]>;
      readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
      readonly queuedRunId: RunId;
    },
    accountMoveBoundary?: AccountMoveBoundary,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

    if (Option.isSome(existingReceipt)) {
      const receipt = existingReceipt.value;
      if (receipt.commandType === monitorStopReceiptType) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The command ID belongs to a monitor cleanup receipt.",
        });
      }
      if (receipt.status === "rejected") {
        return yield* new OrchestratorCommandPreviouslyRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          detail: receipt.error ?? "Previously rejected.",
        });
      }
      // A receipt only proves this exact command was handled for its own
      // thread. Replaying it for a command aimed at another thread would
      // report success for work that never happened.
      const dispatchThreadId = commandThreadId(command);
      if (!canReplayCommandReceipt(receipt.threadId, dispatchThreadId)) {
        return yield* new OrchestratorCommandIdConflictError({
          commandId: command.commandId,
          commandType: command.type,
          receiptThreadId: receipt.threadId,
          commandThreadId: dispatchThreadId,
        });
      }
      const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
        Stream.runCollect,
        Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
      if (command.type === "queue.resume") {
        yield* mapDispatchError(command)(startNextQueuedRun(command.threadId, { resumed: true }));
      }
      return {
        sequence: receipt.resultSequence,
        storedEvents,
      } satisfies OrchestratorV2DispatchResult;
    }

    // A limited sender checked these modes before dispatching; the thread's
    // user may have raised them since, and only here can they not change.
    const limit = yield* DispatchModeLimit;
    const linkActor =
      command.type === "message.dispatch" && limit?.linkedPeerSend === true
        ? undefined
        : command.type === "runtime-request.respond"
          ? (command.mcpCallerThreadId ?? limit?.callerThreadId)
          : limit?.callerThreadId;
    const threadId = commandThreadId(command);
    if (
      limit !== undefined ||
      (linkActor !== undefined && (yield* eventSink.mayHaveThreadLink(threadId)))
    ) {
      // A fork or merge-back source is not under this lock: its dispatch
      // checks the copy it reads instead.
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) {
        if (linkActor !== undefined && deniesLinkedThreadMutation(shell, linkActor, command.type))
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: LINK_PEER_WRITE_DENIED,
          });
        if (limit !== undefined) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
      }
      yield* recheckDispatchLimit(command);
    }

    // Revalidate the authenticated sender under the receiving thread lock. A
    // user command or a scheduler operation never sets this MCP-only context.
    if (
      command.type === "queued-message.promote-to-steer" ||
      command.type === "queued-run.cancel" ||
      command.type === "queued-run.edit" ||
      command.type === "queued-run.reorder"
    ) {
      const sender = yield* AgentQueueOwner;
      if (sender !== undefined) {
        const runId =
          command.type === "queued-message.promote-to-steer" ? command.queuedRunId : command.runId;
        const { runs, messages } = yield* projectionStore
          .getThreadRecords(threadId, ["runs", "messages"], {
            runIds: [runId],
            queuedControls: true,
            messageRoles: ["user"],
          })
          .pipe(mapDispatchError(command));
        const run = runs.find((r) => r.id === runId);
        const message = messages.find((m) => m.id === run?.userMessageId);
        if (run?.status !== "queued" || !message || !ownsQueuedSend(sender, message))
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "That message is not queued by this caller.",
          });
      }
    }

    // The run-end release can lag behind a new send; start the queue first so the send waits
    // behind it. An automatic steer can become a new turn by the time it gets this lock.
    // A continuation resumes the ended run, so it must not be overtaken by the queue.
    if (
      command.type === "message.dispatch" &&
      command.unreadSteer === undefined &&
      command.restartContinuationOfRunId === undefined &&
      command.providerRetryContinuationOfRunId === undefined &&
      (command.deliveryIntent === "auto" ||
        command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start")
    ) {
      const host = steerHosts.get(command.threadId);
      if (host !== undefined) {
        const state = yield* projectionStore
          .getRunAttemptState(command.threadId, host)
          .pipe(mapDispatchError(command));
        if (state && delegatedTaskTerminalStatus(state.status) !== null)
          yield* requeueUnreadSteers(command.threadId, host);
      }
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    // A stricter mode stops the turn that runs, and a turn that has yet to begin reads the mode
    // again. One that begins between this look and the commit did neither: plan again with it.
    const turnRunId =
      command.type === "thread.runtime-mode.set"
        ? ((yield* loadProjectionForCommand(command, ["runs"], {
            activeRunsOnly: true,
          })).runs.find((run) => run.status === "running" || run.status === "waiting")?.id ?? null)
        : undefined;
    const plan = yield* dispatchOnce(command, accountMoveBoundary).pipe(
      Effect.flatMap((planned) =>
        // A settle that finds the provider already ended everything, or a
        // stop that finds nothing running, has nothing to record. That is
        // its expected outcome, not a failure.
        planned.events.length > 0 ||
        isAgentModelChange(command) ||
        ((command.type === "thread.model-selection.set" || command.type === "provider.switch") &&
          command.switchNow !== undefined) ||
        isUnobservedAcknowledgement(command) ||
        // The user changed the title or look while this suggestion was being generated.
        command.type === "thread.title.regeneration.complete" ||
        (command.type === "thread.metadata.update" &&
          command.appearancePatch?.suggested !== undefined) ||
        (command.type === "message.dispatch" && isOverviewContinuationDispatch(command)) ||
        (command.type === "message.dispatch" && command.threadSendCompletion === true) ||
        // The question closed just before its card asked to stay open.
        command.type === "thread.user-input.keep-open" ||
        // A finished task keeps its result, whatever its chat does later or a late cancel asks.
        command.type === "delegated_task.remote.sync" ||
        command.type === "delegated_task.cancel-requested" ||
        // The message is already where it is moved to.
        command.type === "queued-run.reorder" ||
        // The fork's answer is already pending or was taken by a previous turn.
        command.type === "thread.merge_back" ||
        command.type === "thread.background-work.settle" ||
        command.type === "thread.remote-parent.reparent" ||
        command.type === "thread.stop" ||
        command.type === "subagent.stop"
          ? Effect.succeed(planned)
          : Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "Command produced no domain events.",
              }),
            ),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // The same command can go through after a mode change or an answer.
          if (
            cause._tag === "OrchestratorSteerBlockedByQuestionError" ||
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "ThreadManagementProviderInstanceDisabledError"
          )
            return yield* cause;
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error:
                userFacingDispatchErrorMessage(cause) ??
                (cause instanceof Error ? cause.message : String(cause)),
            })
            .pipe(
              Effect.mapError(
                (receiptCause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: receiptCause,
                  }),
              ),
            );
          if (
            command.type === "queued-run.edit" &&
            receipt.status === "rejected" &&
            cause._tag === "OrchestratorDispatchError"
          ) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
          return yield* cause;
        }),
      ),
    );

    if (
      plan.events.length === 0 &&
      plan.effects.length === 0 &&
      plan.cancelUnsettledEffects === undefined
    ) {
      // A settle that ended nothing still records its receipt: a replayed Stop
      // effect then finds it instead of settling work that appeared since.
      const resultSequence = yield* Effect.gen(function* () {
        const sequence = yield* eventSink.latestSequence({ threadId: commandThreadId(command) });
        yield* commandReceipts.insertIfAbsent({
          commandId: command.commandId,
          threadId: commandThreadId(command),
          commandType: command.type,
          acceptedAt: yield* DateTime.now,
          resultSequence: sequence,
          status: "accepted",
          error: null,
        });
        return sequence;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
      for (const apply of plan.onCommit ?? []) apply();
      return { sequence: resultSequence, storedEvents: [] } satisfies OrchestratorV2DispatchResult;
    }
    const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
    const wasPendingSteer = pendingSteerThreads.has(threadId);
    const committedSteerWhenLive = plan.events.some(
      (event) =>
        event.type === "run.created" &&
        event.payload.status === "queued" &&
        event.payload.steerWhenLiveRunId !== undefined,
    );
    // Publishing can wake the provider listener before commitCommand returns.
    if (committedSteerWhenLive) {
      pendingSteerThreads.add(threadId);
    }
    const committed = yield* eventSink
      .commitCommand({
        commandId: command.commandId,
        threadId: commandThreadId(command),
        commandType: command.type,
        acceptedAt,
        ...(linkActor === undefined ? {} : { linkActor }),
        ...(steerGuard === undefined ? {} : { steerGuard }),
        ...(turnRunId === undefined ? {} : { expectedTurnRunId: turnRunId }),
        events: plan.events,
        effects: plan.effects,
        ...(plan.cancelUnsettledEffects === undefined
          ? {}
          : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
      })
      .pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (!wasPendingSteer) pendingSteerThreads.delete(threadId);
          }),
        ),
        Effect.catchIf(refusedForNewTurn, () => Effect.succeed({ turnBegan: true as const })),
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: isThreadLinkMutationDenied(cause) ? LINK_PEER_WRITE_DENIED : cause,
            }),
        ),
        Effect.catch((error) => {
          if (
            command.type !== "message.dispatch" ||
            command.linkedPeer?.held === true ||
            !isThreadLinkDeliveryBlocked(error)
          )
            return Effect.fail(error);
          const item = plan.events.find(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "user_message" &&
              event.payload.linkedPeer !== undefined,
          );
          return item?.type === "turn-item.updated" &&
            item.payload.type === "user_message" &&
            item.payload.linkedPeer !== undefined
            ? Effect.succeed({ retryPeer: item.payload.linkedPeer })
            : Effect.fail(error);
        }),
      );
    if ("turnBegan" in committed) return yield* dispatchWithReceiptEffect(command);
    if ("retryPeer" in committed && command.type === "message.dispatch") {
      return yield* dispatchWithReceiptEffect({
        ...command,
        linkedPeer: { ...committed.retryPeer, held: true },
      });
    }
    if ("retryPeer" in committed) return yield* Effect.die("Invalid peer retry.");

    if (committed.receipt.status === "rejected") {
      if (!wasPendingSteer) pendingSteerThreads.delete(threadId);
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: committed.receipt.error ?? "Previously rejected.",
      });
    }
    for (const apply of plan.onCommit ?? []) apply();
    for (const { event } of committed.storedEvents) {
      // After a restart there may be no provider process left to cancel its saved wake-ups.
      if (
        event.type === "thread.archived" ||
        event.type === "thread.deleted" ||
        event.type === "thread.settled"
      )
        claudeTimers?.session.forget(event.threadId);
      // Retry refusal, exhaustion and Stop may end the wait without a new message.
      // Read the committed status and any Stop marker under this same thread lock.
      if (
        event.type === "run.updated" &&
        abandonedRetry(event.payload) &&
        command.type !== "thread.delete" &&
        command.type !== "thread.archive"
      ) {
        yield* requeueUnreadSteers(event.threadId, event.payload.id);
        yield* mapDispatchError(command)(
          reopenUnreadSteeredWakes(event.threadId, event.payload.id),
        );
      }
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_message" &&
        event.payload.runId !== null &&
        event.payload.steerDeliveryRunId === undefined &&
        (event.payload.inputIntent === "steer" ||
          event.payload.inputIntent === "promoted_queued_to_steer")
      ) {
        steerHosts.set(event.threadId, event.payload.runId);
      }
    }
    if (command.type === "thread.delete" || command.type === "thread.archive")
      queuesAwaitingWork.delete(command.threadId);
    if (command.type === "thread.delete") {
      steerHosts.delete(command.threadId);
      declinedContinuations.delete(command.threadId);
      conditionalQuestions.deleteForThread(command.threadId);
    }
    if (
      pendingSteerThreads.has(threadId) &&
      plan.events.some((event) => event.type === "run.updated" && event.payload.status !== "queued")
    ) {
      yield* refreshPendingSteerThread(threadId);
    }
    if (committedSteerWhenLive) {
      yield* promotePendingSteers(threadId);
    }
    if (command.type === "queue.resume") {
      yield* mapDispatchError(command)(startNextQueuedRun(command.threadId, { resumed: true }));
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (command.type === "delegated_task.remote.sync") {
      const changed = committed.storedEvents.map(({ event }) => event);
      const task = changed.find((event) => event.type === "subagent.updated")?.payload;
      if (task !== undefined && isTerminalDelegatedTaskStatus(task.status)) {
        const reserved = changed.find(
          (event) =>
            event.type === "run.updated" &&
            event.payload.delegatedCompletion?.delivery?.taskIds.includes(task.id),
        );
        const parentRun =
          reserved?.type === "run.updated" &&
          !changed.some((event) => event.type === "message.updated")
            ? reserved.payload
            : undefined;
        yield* mapDispatchError(command)(
          offerAfterSubagentCompletion(command.threadId, task.status, parentRun),
        );
      } else {
        yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
      }
    }
    if (
      command.type === "message.dispatch" &&
      command.providerRetryContinuationOfRunId !== undefined
    ) {
      yield* mapDispatchError(command)(
        reopenUnreadSteeredWakes(command.threadId, command.providerRetryContinuationOfRunId),
      );
    }
    // Whatever wakes the lead brings the results held for it along: they join its turn.
    if (command.type === "message.dispatch" && command.delegatedCompletion === undefined) {
      yield* mapDispatchError(command)(flushCompletionWindows(command.threadId));
    }
    if (
      command.type === "delegated_task.adopt" &&
      committed.storedEvents.some(
        ({ event }) =>
          event.type === "subagent.updated" &&
          event.payload.completionDelivery?.state === "claimed",
      )
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (
      command.type === "delegated_task.wake-policy" ||
      isUnobservedAcknowledgement(command) ||
      ((command.type === "delegated_task.completion-delivery.acknowledge" ||
        command.type === "delegated_task.completion-delivery.dispose") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }

    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
    } satisfies OrchestratorV2DispatchResult;
  });

  const syncPendingAccountMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    before: OrchestrationV2AppThread["pendingAccountMove"],
    endedRunId?: RunId,
  ) {
    const thread = yield* projectionStore
      .getThread(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const pending =
      thread?.archivedAt === null && thread.deletedAt === null
        ? thread.pendingAccountMove
        : undefined;
    const hasDeadline = accountMoveHasDeadline(pending);
    if (pending?.requestId !== before?.requestId || !hasDeadline) {
      const deadline = accountMoveDeadlines.get(threadId);
      if (deadline) {
        accountMoveDeadlines.delete(threadId);
        yield* Deferred.succeed(deadline, undefined);
      }
    }
    if (!pending) {
      pendingAccountMoveThreads.delete(threadId);
      if (before)
        yield* startNextQueuedRun(
          threadId,
          endedRunId === undefined ? undefined : { endedRunId, failedRunId: endedRunId },
        ).pipe(Effect.ignore);
      return;
    }
    if (
      hasDeadline &&
      (before?.requestId !== pending.requestId || !accountMoveHasDeadline(before))
    ) {
      const now = yield* Clock.currentTimeMillis;
      const cancelled = yield* Deferred.make<void>();
      accountMoveDeadlines.set(threadId, cancelled);
      yield* Effect.raceFirst(
        Effect.sleep(Math.max(0, pending.requestedAtMs + ACCOUNT_MOVE_COMMAND_WAIT_MS - now)).pipe(
          Effect.as(true),
        ),
        Deferred.await(cancelled).pipe(Effect.as(false)),
      ).pipe(
        Effect.flatMap((expired) =>
          expired
            ? checkPendingAccountMove(threadId, { type: "deadline" }, "deadline", pending.requestId)
            : Effect.void,
        ),
        Effect.catchCause(() =>
          Effect.logWarning("Failed to apply account move at its deadline", { threadId }),
        ),
        Effect.forkIn(accountMoveScope),
      );
    }
  });

  const checkPendingAccountMove = (
    threadId: ThreadId,
    boundary: AccountMoveBoundary,
    triggerId: string,
    requestId?: CommandId,
  ): Effect.Effect<void, OrchestratorV2Error> =>
    threadDispatch.withLock(
      threadId,
      Effect.gen(function* () {
        const thread = yield* projectionStore
          .getThread(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
        const pending = thread.pendingAccountMove;
        if (
          !pending ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          (requestId !== undefined && pending.requestId !== requestId)
        )
          return;
        const lost = yield* accountMoves.lostAccount(thread, pending);
        if (lost === undefined)
          yield* dispatchWithReceiptEffect(
            {
              type: "thread.model-selection.set",
              threadId,
              commandId: CommandId.make(`command:account-move:${pending.requestId}:${triggerId}`),
              modelSelection: pending.modelSelection,
              switchNow: pending.requestId,
            },
            undefined,
            boundary,
          );
        else {
          // Waiting on would hold the queue for good, or cut work that goes well here.
          const { pendingAccountMove: _lost, ...kept } = thread;
          const now = yield* DateTime.now;
          yield* writeSystemEvents([
            {
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: { ...kept, updatedAt: now },
            },
            accountMoveCalledOff(pending, threadId, lost, now),
          ]).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
        }
        yield* syncPendingAccountMove(
          threadId,
          pending,
          boundary.type === "turn" ? boundary.runId : undefined,
        );
      }),
    );

  // Typed: a Stop settles through finalizeAppOwnedSubagent, which dispatches in turn.
  const dispatchWithReceipt: OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      // Binding the worktree needs this same thread lock.
      if (
        command.type === "message.dispatch" &&
        (command.dispatchMode.type === "start_immediately" ||
          command.dispatchMode.type === "queue_after_active")
      )
        yield* worktreeSetupTracker.awaitWorkspaceRelease(command.threadId);
      const dispatch = threadDispatch.withLock(
        commandThreadId(command),
        Effect.gen(function* () {
          // A send may have won the lock since the workflow checked, including on replay.
          // Check before planning any events or stopping the new turn's monitors.
          if (command.type === "thread.stop" && command.stopRunIds) {
            const { runs } = yield* projectionStore
              .getThreadRecords(command.threadId, ["runs"], {
                stopWork: { runIds: command.stopRunIds },
              })
              .pipe(mapDispatchError(command));
            if (wentOnSince(stopTargets(runs), runs, command.stopRunIds))
              return { sequence: 0, storedEvents: [] } satisfies OrchestratorV2DispatchResult;
          }
          // A pending text offer or monitor event may already be waiting for this lock at Stop.
          if (command.type === "message.dispatch" && command.creationSource === "server") {
            if (!(yield* ProviderContinuationRequests.TextWakeIsCurrent)())
              return { sequence: 0, storedEvents: [] } satisfies OrchestratorV2DispatchResult;
            // An import can win the lock after the worker checks. A rejection would
            // permanently consume this occurrence.
            if (command.commandId.startsWith("claude-timer:")) {
              const thread = yield* projectionStore
                .getThread(command.threadId)
                .pipe(mapDispatchError(command));
              if (thread.moveImport !== undefined)
                return { sequence: 0, storedEvents: [] } satisfies OrchestratorV2DispatchResult;
            }
          }
          const generation =
            command.type === "message.dispatch"
              ? appOwnedMonitorGeneration({ ...command, id: command.messageId })
              : undefined;
          if (
            generation !== undefined &&
            Option.isSome(monitors) &&
            !monitors.value.canDeliver({ threadId: commandThreadId(command), generation })
          ) {
            return { sequence: 0, storedEvents: [] } satisfies OrchestratorV2DispatchResult;
          }
          const choosingAccount =
            (command.type === "thread.model-selection.set" || command.type === "provider.switch") &&
            !isAgentModelChange(command);
          const threadId = commandThreadId(command);
          const result =
            choosingAccount ||
            ((command.type === "message.dispatch" ||
              command.type === "queued-message.promote-to-steer" ||
              command.type === "thread.archive" ||
              command.type === "thread.delete" ||
              command.type === "thread.settle") &&
              pendingAccountMoveThreads.has(threadId))
              ? yield* Effect.gen(function* () {
                  if (choosingAccount) pendingAccountMoveThreads.add(threadId);
                  const before = (yield* projectionStore
                    .getThread(threadId)
                    .pipe(Effect.orElseSucceed(() => null)))?.pendingAccountMove;
                  return yield* dispatchWithReceiptEffect(command).pipe(
                    Effect.ensuring(syncPendingAccountMove(threadId, before)),
                  );
                })
              : yield* dispatchWithReceiptEffect(command);
          for (const { event } of result.storedEvents)
            if (event.type === "thread.settled" || event.type === "thread.archived")
              yield* agentScope.endLeft?.({ threadId: event.threadId }) ?? Effect.void;
          if (
            command.type === "thread.stop" ||
            command.type === "thread.archive" ||
            command.type === "thread.delete" ||
            (command.type === "run.interrupt" &&
              command.holdQueue === true &&
              command.keepHelpers !== true)
          ) {
            // The command commits before cleanup. Record successful cleanup separately so a
            // replay can finish a failed stop without killing new monitors after a restart.
            const completionId = CommandId.make(
              `command:monitor-stop-applied:${command.commandId}`,
            );
            const recorded = yield* commandReceipts
              .getByCommandId(completionId)
              .pipe(mapDispatchError(command));
            if (Option.isSome(recorded)) {
              if (
                recorded.value.status !== "accepted" ||
                recorded.value.threadId !== command.threadId ||
                recorded.value.commandType !== monitorStopReceiptType
              ) {
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "The monitor cleanup receipt belongs to a different command.",
                });
              }
              return result;
            }
            continuationRequests.stopText?.(command.threadId);
            yield* agentScope.endLeft?.({ threadId }) ?? Effect.void;
            yield* ownership
              .stopOwned({
                threadId: command.threadId,
                commandId: command.commandId,
                kind: "monitor",
              })
              .pipe(mapDispatchError(command));
            const stored = yield* commandReceipts
              .insertIfAbsent({
                commandId: completionId,
                threadId: command.threadId,
                commandType: monitorStopReceiptType,
                resultSequence: result.sequence,
                acceptedAt: yield* DateTime.now,
                status: "accepted",
                error: null,
              })
              .pipe(mapDispatchError(command));
            if (!stored) {
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "The monitor cleanup receipt could not be recorded.",
              });
            }
          }
          return result;
        }),
      );
      const followUp =
        command.type === "message.dispatch" &&
        (command.createdBy === "user" || command.creationSource === "mcp");
      // A delegated child's new title also rewrites its parent's subagent records.
      const retitle =
        (command.type === "thread.metadata.update" ||
          command.type === "thread.title.regeneration.complete") &&
        command.title !== undefined;
      const mayEndPause =
        followUp ||
        // Trying a failed subagent start again records a new task in its lead's chat.
        command.type === "prepared-run.retry" ||
        command.type === "thread.stop" ||
        command.type === "run.interrupt" ||
        command.type === "thread.archive" ||
        command.type === "thread.delete" ||
        command.type === "thread.settle" ||
        command.type === "thread.model-selection.set" ||
        command.type === "provider.switch" ||
        (command.type === "thread.metadata.update" && command.limitRecovery !== undefined);
      if (!retitle && !mayEndPause) return yield* dispatch;
      // Follow-up intake, retitles and Stop serialize on the parent before taking the child lock.
      // A Stop can find nothing left to stop, such as a task an earlier build left showing
      // as running, so no run ends to settle its task. Settle it once the Stop commits.
      // Stopping a paused child or cancelling its automatic resume ends no run either.
      const locked = yield* withAppOwnedParentLock(command.threadId, (parentThreadId) =>
        Effect.flatMap(dispatch, (result) =>
          Effect.gen(function* () {
            let endedPause = false;
            const child = yield* projectionStore
              .getThread(command.threadId)
              .pipe(mapDispatchError(command));
            if (!child.limitRecovery?.autoResume || child.limitRecovery.delegated === undefined) {
              const { subagents } = yield* projectionStore
                .getThreadRecords(parentThreadId, ["subagents"], {
                  subagentChildThreadId: child.id,
                })
                .pipe(mapDispatchError(command));
              const paused = subagents.filter((task) => task.usageLimitPause !== undefined);
              endedPause = paused.length > 0;
              if (endedPause)
                yield* writeSystemEvents(
                  yield* delegatedPauseEvents(
                    paused,
                    { usageLimitPause: undefined },
                    yield* DateTime.now,
                  ).pipe(mapDispatchError(command)),
                ).pipe(mapDispatchError(command));
            }
            if (
              command.type !== "thread.stop" &&
              command.type !== "thread.delete" &&
              !(
                endedPause &&
                (command.type === "thread.archive" ||
                  command.type === "thread.settle" ||
                  (command.type === "thread.metadata.update" &&
                    command.limitRecovery !== undefined) ||
                  command.type === "run.interrupt")
              )
            )
              return { result, parentThreadId, settled: false };
            return yield* finalizeAppOwnedSubagent(command.threadId).pipe(
              Effect.tap((settled) =>
                settled || command.type !== "thread.stop"
                  ? Effect.void
                  : tellStopWithNextTurn(parentThreadId, command.threadId),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to settle a stopped delegated task", {
                  threadId: command.threadId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
              Effect.map((settled) => ({ result, parentThreadId, settled })),
            );
          }),
        ),
      );
      if (Option.isNone(locked)) return yield* dispatch;
      const { result, parentThreadId, settled } = locked.value;
      if (settled) {
        yield* settleAppOwnedSubagent(parentThreadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to settle the task above a stopped one", {
              threadId: parentThreadId,
              cause,
            }),
          ),
        );
      }
      return result;
    });

  const acknowledgeCarriedResults = (run: OrchestrationV2Run) =>
    Effect.gen(function* () {
      // A restart cancels the turn it cuts, and the continuation resumes what that turn read.
      if (
        !run.carriedTaskIds?.length ||
        (run.status !== "completed" &&
          !(
            (run.status === "failed" ||
              run.status === "interrupted" ||
              run.status === "cancelled") &&
            (yield* runProducedOutput(run.threadId, run.id))
          ))
      )
        return;
      // A carried task another chat took over is acknowledged there, not here.
      const { subagents } = yield* projectionStore.getThreadRecords(run.threadId, ["subagents"], {
        subagentIds: run.carriedTaskIds,
      });
      for (const taskId of run.carriedTaskIds) {
        const task = subagents.find((candidate) => candidate.id === taskId);
        if (task?.origin !== "app_owned" || heardOnlyOfStop(task, run.id, run.carriedStopTaskIds))
          continue;
        yield* dispatchWithReceipt({
          type: "delegated_task.completion-delivery.acknowledge",
          parentThreadId: run.threadId,
          taskId,
          observedByRunId: run.id,
          commandId: carriedResultCommandId(run.id, taskId),
        });
      }
    });

  const handleTerminalRun = (stored: OrchestrationV2StoredEvent) =>
    Effect.gen(function* () {
      const threadId = stored.event.threadId;
      // Promotion retires the queue entry while its host is live. By the time
      // this event arrives that turn may have ended too. Let its own reaction
      // put unread updates back in order before advancing the queue. An entry
      // that was withdrawn, or cancelled as it started, has no such host.
      if (
        stored.event.type === "run.updated" &&
        stored.event.payload.status === "cancelled" &&
        stored.event.payload.startedAt === null
      ) {
        const { id } = stored.event.payload;
        const message = yield* projectionStore.getRunMessage(threadId, id);
        if (message !== undefined && message.runId !== id) return;
      }
      // finalize writes the parent thread and startNextQueuedRun writes this
      // thread, so each takes its own thread's lock, sequentially and never
      // nested: dispatchDelegatedTaskRequest already writes child events
      // while holding the parent lock, so nesting the parent lock inside the
      // child lock here would invert that order, and the keyed executor's
      // semaphores are neither reentrant nor deadlock-aware.
      if (
        stored.event.type === "run.updated" &&
        (stored.event.payload.ordinal === 1 ||
          stored.event.payload.restartContinuationOfRunId !== undefined ||
          stored.event.payload.providerRetryContinuationOfRunId !== undefined) &&
        stored.event.payload.status === "failed"
      ) {
        const failedRun = stored.event.payload;
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            const thread = yield* projectionStore.getThread(threadId);
            const receipt = thread.createdChat;
            if (receipt === undefined || receipt.failureNoticeQueued) return;
            const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
            if (!isFirstCreatedChatFailure(failedRun, receipt, runs)) return;
            const shell = yield* projectionStore.getThreadShell(threadId);
            const now = yield* DateTime.now;
            const pending = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
            const command = {
              type: "thread.created.report" as const,
              threadId,
              startup: "started" as const,
              commandId: CommandId.make(`command:created-chat-failure:${threadId}`),
            };
            const updated = yield* recordCreatedChatFailure(
              command,
              {
                ...thread,
                createdChat: {
                  ...receipt,
                  firstRunId: receipt.firstRunId ?? failedRun.id,
                  failure: receipt.failure ?? (shell?.lastError ?? "Unknown error").slice(0, 200),
                },
                updatedAt: now,
              },
              pending,
            );
            yield* writeSystemEvents(
              [{ type: "thread.metadata-updated", threadId, occurredAt: now, payload: updated }],
              yield* Ref.get(pending),
            );
          }),
        );
      }
      if (stored.event.type === "run.updated") {
        const run = stored.event.payload;
        teamBoard?.endRunNotices(threadId, run.id);
        if (teamBoard?.observeTeam(threadId) !== undefined) {
          // Process recovery commits its continuation with the interrupted run, and a retry
          // follows the failed one. The run that goes on adopts those claims. An ordinary
          // terminal run releases them.
          const goesOn =
            run.status === "interrupted"
              ? yield* awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false))
              : yield* awaitsRetry(run).pipe(Effect.orElseSucceed(() => false));
          if (!goesOn) {
            const target = { threadId, runId: run.id };
            yield* teamBoard.finalScan(target).pipe(
              Effect.andThen(teamBoard.endRun(target)),
              Effect.catchCause(() => Effect.logWarning("Could not release team board claims")),
            );
          }
        }
        yield* acknowledgeCarriedResults(stored.event.payload);
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            yield* finalizeDelegatedCompletionDelivery(threadId, run.id);
            yield* requeueUnreadSteers(threadId, run.id);
            if (steerHosts.get(threadId) === run.id) steerHosts.delete(threadId);
            yield* reopenUnreadSteeredWakes(threadId, run.id);
            clearRetiredWakeSlotsForMessage(threadId, run.userMessageId);
          }),
        );
      }
      yield* threadDispatch
        .withLock(
          threadId,
          startNextQueuedRun(
            threadId,
            stored.event.type === "run.updated"
              ? {
                  endedRunId: stored.event.payload.id,
                  ...(stored.event.payload.restartContinuationOfRunId === undefined
                    ? {}
                    : { restartSource: stored.event.payload.restartContinuationOfRunId }),
                  ...(stored.event.payload.status === "failed"
                    ? { failedRunId: stored.event.payload.id }
                    : {}),
                }
              : undefined,
          ),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
          ),
        );
      // After the queue decision: a provider failure holds the child's queued
      // wakes, and only then is the failed run the task's result.
      yield* settleAppOwnedSubagent(threadId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to react to terminal V2 run", {
          threadId: stored.event.threadId,
          sequence: stored.sequence,
          cause,
        }),
      ),
    );

  if (Option.isSome(monitors)) {
    yield* monitors.value.settled.pipe(
      Stream.runForEach((threadId) =>
        settleAppOwnedSubagent(threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to settle monitored task", { threadId, cause }),
          ),
        ),
      ),
      Effect.forkDetach,
    );
  }

  const sameChildActivity = (
    left: OrchestrationV2Subagent["childActivity"],
    right: OrchestrationV2Subagent["childActivity"],
  ) =>
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.runId === right.runId &&
      left.status === right.status &&
      left.startedAt === right.startedAt &&
      left.completedAt === right.completedAt &&
      left.result === right.result);

  // Keep display activity separate from the original task result. In particular,
  // this never offers a completion delivery or creates another delegated task.
  const refreshSubagentActivity = (childThreadId: ThreadId) =>
    Effect.gen(function* () {
      yield* withAppOwnedParentLock(childThreadId, (parentThreadId) =>
        Effect.gen(function* () {
          const states = yield* projectionStore.getSubagentActivityState(childThreadId);
          if (states.length === 0) return;
          const now = yield* DateTime.now;
          const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
          for (const { task, item, run, result } of states) {
            const terminal = run === undefined ? null : delegatedTaskTerminalStatus(run.status);
            const childActivity =
              run === undefined
                ? undefined
                : {
                    runId: run.id,
                    status: terminal ?? ("running" as const),
                    startedAt: DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(run)),
                    completedAt:
                      terminal === null
                        ? null
                        : DateTime.toEpochMillis(run.completedAt ?? run.requestedAt),
                    result: terminal === null ? null : result,
                  };
            if (
              sameChildActivity(task.childActivity, childActivity) &&
              (item?.type !== "subagent" || sameChildActivity(item.childActivity, childActivity))
            )
              continue;
            events.push(
              {
                type: "subagent.updated",
                threadId: parentThreadId,
                ...(task.runId === null ? {} : { runId: task.runId }),
                nodeId: task.id,
                occurredAt: now,
                payload: { ...task, childActivity },
              },
              ...(item?.type !== "subagent"
                ? []
                : [
                    {
                      type: "turn-item.updated" as const,
                      threadId: parentThreadId,
                      ...(item.runId === null ? {} : { runId: item.runId }),
                      nodeId: task.id,
                      occurredAt: now,
                      payload: { ...item, childActivity },
                    },
                  ]),
            );
          }
          if (events.length) yield* writeSystemEvents(events);
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to refresh subagent activity", { childThreadId, cause }),
      ),
    );

  // Queue state is child-owned, but the parent's pending-work shell names it.
  // Refresh only on queued-run updates, never on streaming provider activity.
  const refreshQueuedChildParent = (threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* withAppOwnedParentLock(threadId, (parentThreadId) =>
        Effect.gen(function* () {
          const parent = yield* projectionStore.getThread(parentThreadId);
          const now = yield* DateTime.now;
          yield* writeSystemEvents([
            {
              type: "thread.metadata-updated",
              threadId: parentThreadId,
              occurredAt: now,
              payload: { ...parent, updatedAt: now },
            },
          ]);
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to refresh queued child's parent", { threadId, cause }),
      ),
    );

  // An event is reacted to once, so a reaction waits for storage that is locked or unwritable
  // instead of dropping a queue or a subagent's result.
  const reactionLine = makeThreadReactionLine();
  const reactInThreadOrder = <R>(threadId: ThreadId, reaction: Effect.Effect<void, never, R>) =>
    reactionLine(
      threadId,
      Effect.provideService(reaction, ProviderStorageRetry, "until_available"),
    );

  const recheckBackgroundQueue = (threadId: ThreadId) => {
    if (!queuesAwaitingWork.has(threadId)) return Effect.void;
    const recheck = Effect.gen(function* () {
      if (queuesAwaitingWork.has(threadId)) yield* startNextQueuedRun(threadId);
    });
    return reactInThreadOrder(
      threadId,
      threadDispatch
        .withLock(threadId, recheck)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not resume queue after background work", { threadId, cause }),
          ),
        ),
    );
  };

  // Historical terminal events are already represented by the projections
  // below. Replaying the full event table on every server start delays live
  // queue promotion in proportion to the lifetime size of the database.
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  const checkAccountMoveStep = (
    stored: OrchestrationV2StoredEvent,
    boundary: AccountMoveBoundary,
  ) =>
    checkPendingAccountMove(stored.event.threadId, boundary, String(stored.sequence)).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("Failed to advance pending account move", {
          threadId: stored.event.threadId,
        }),
      ),
    );

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "turn-item.updated" })
    .pipe(
      Stream.runForEach((stored) => {
        const event = stored.event;
        if (event.type !== "turn-item.updated") return Effect.void;
        // A model notice cannot release work that a queue or account move is waiting for.
        if (
          event.payload.type === "system_notice" &&
          event.payload.id.startsWith(AGENT_MODEL_NOTICE_PREFIX)
        )
          return Effect.void;
        const recheck =
          queuesAwaitingWork.has(event.threadId) &&
          !isOrchestrationV2WorkActive(event.payload.status)
            ? recheckBackgroundQueue(event.threadId)
            : Effect.void;
        if (!pendingAccountMoveThreads.has(event.threadId)) return recheck;
        const boundary = accountMoveItemBoundary(event.payload, event.occurredAt);
        return boundary === undefined
          ? recheck
          : Effect.andThen(
              reactInThreadOrder(event.threadId, checkAccountMoveStep(stored, boundary)),
              recheck,
            );
      }),
      Effect.forkIn(accountMoveScope),
    );

  for (const eventType of ["provider-session.updated", "provider-session.detached"] as const) {
    yield* eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType }).pipe(
      Stream.runForEach((stored) => {
        const event = stored.event;
        if (
          !queuesAwaitingWork.has(event.threadId) &&
          !pendingAccountMoveThreads.has(event.threadId)
        )
          return Effect.void;
        const sessionId =
          event.type === "provider-session.detached"
            ? event.payload.providerSessionId
            : event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error")
              ? event.payload.id
              : undefined;
        if (sessionId === undefined) return Effect.void;
        return Effect.andThen(
          pendingAccountMoveThreads.has(event.threadId)
            ? reactInThreadOrder(
                event.threadId,
                checkAccountMoveStep(stored, {
                  type: "session-ended",
                  providerSessionId: sessionId,
                }),
              )
            : Effect.void,
          recheckBackgroundQueue(event.threadId),
        );
      }),
      Effect.forkIn(accountMoveScope),
    );
  }

  // Queue promotion can wait on a provider or a thread lock. Subscribe to run
  // updates before buffering so that wait never retains unrelated tool bodies.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          // The failed turn already notified its parent and decided its queue.
          !(
            stored.event.payload.status === "failed" &&
            String(stored.commandId).startsWith("command:effect:checkpoint.capture:")
          ) &&
          !String(stored.commandId).startsWith("command:runtime-reconcile:") &&
          (stored.event.payload.status === "queued" ||
            (stored.event.payload.status === "waiting" &&
              pendingAccountMoveThreads.has(stored.event.threadId)) ||
            (stored.event.payload.status === "starting" &&
              pendingSteerThreads.has(stored.event.threadId)) ||
            stored.event.payload.status === "completed" ||
            stored.event.payload.status === "interrupted" ||
            stored.event.payload.status === "failed" ||
            stored.event.payload.status === "cancelled" ||
            stored.event.payload.status === "rolled_back"),
      ),
      Stream.runForEach((stored) =>
        reactInThreadOrder(
          stored.event.threadId,
          Effect.gen(function* () {
            if (stored.event.type !== "run.updated") return;
            const threadId = stored.event.threadId;
            if (stored.event.payload.status !== "queued" && pendingSteerThreads.has(threadId)) {
              yield* threadDispatch.withLock(threadId, refreshPendingSteerThread(threadId));
            }
            if (stored.event.payload.status === "queued") yield* refreshQueuedChildParent(threadId);
            else if (stored.event.payload.status !== "starting") {
              if (pendingAccountMoveThreads.has(threadId))
                yield* checkAccountMoveStep(stored, {
                  type: "turn",
                  runId: stored.event.payload.id,
                });
              if (stored.event.payload.status !== "waiting") yield* handleTerminalRun(stored);
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to react to V2 run update", {
                threadId: stored.event.threadId,
                sequence: stored.sequence,
                cause,
              }),
            ),
          ),
        ),
      ),
      Effect.forkDetach,
    );

  yield* Stream.merge(
    eventSink
      .stream({ afterSequence: terminalEventsAfterSequence, eventType: "thread.metadata-updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "thread.metadata-updated" && event.threadLinkResumed === true,
        ),
      ),
    eventSink
      .stream({ afterSequence: terminalEventsAfterSequence, eventType: "runtime-request.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "runtime-request.updated" && event.payload.status !== "pending",
        ),
        Stream.filterEffect(({ event }) =>
          Effect.gen(function* () {
            if (!(yield* eventSink.mayHaveThreadLink(event.threadId))) return false;
            return yield* projectionStore.getThread(event.threadId).pipe(
              Effect.map((thread) => linksOf(thread).length > 0),
              Effect.orElseSucceed(() => false),
            );
          }),
        ),
      ),
  ).pipe(
    Stream.runForEach(({ event }) =>
      reactInThreadOrder(
        event.threadId,
        threadDispatch.withLock(event.threadId, startNextQueuedRun(event.threadId)).pipe(
          Effect.asVoid,
          Effect.catchCause(() =>
            Effect.logWarning("Failed to release a queued Link message", {
              threadId: event.threadId,
            }),
          ),
        ),
      ),
    ),
    Effect.forkDetach,
  );

  // Run creation covers queued follow-ups, direct messages and background wakes.
  // Reconciliation updates cover restart continuations as well as normal terminals.
  yield* Stream.merge(
    eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.created" }),
    eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" }),
  ).pipe(
    Stream.runForEach((stored) => refreshSubagentActivity(stored.event.threadId)),
    Effect.forkDetach,
  );

  // Local descendants settle up their parent chain when their runs end. A native child
  // or one on another computer can instead be the last thing a finished delegated run
  // waited for, with no wake and so no further run or roster update (a cancelled one).
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "subagent.updated" })
    .pipe(
      Stream.runForEach(({ event }) => {
        if (
          event.type !== "subagent.updated" ||
          (event.payload.origin !== "provider_native" && event.payload.remote === undefined) ||
          isOrchestrationV2WorkActive(event.payload.status) ||
          completionWakeOutstanding(event.payload.completionDelivery)
        )
          return Effect.void;
        return reactInThreadOrder(
          event.threadId,
          settleAppOwnedSubagent(event.threadId).pipe(
            Effect.ensuring(recheckBackgroundQueue(event.threadId)),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to settle a task after its child's work", {
                threadId: event.threadId,
                cause,
              }),
            ),
          ),
        );
      }),
      Effect.forkDetach,
    );

  // Work the agent hears back from (Claude reports every background command and monitor
  // exit) starts its next turn a moment after the roster empties. Settling first handed
  // parents the interim reply three times from 2026-11-23 to 11-25, so the task waits out
  // the continuation grace unless a Stop ended the work.
  const holdForAgentWake = (
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    owners: ReadonlySet<RunId | undefined>,
    remaining: ReadonlySet<RunId | undefined>,
  ) =>
    Effect.gen(function* () {
      // A lead on the other computer asks `delegatedTaskResultPending` before it takes a result.
      const { lineage } = yield* projectionStore.getThread(threadId);
      if (
        lineage.parentEnvironmentId === undefined &&
        (yield* appOwnedSubagentParentThreadId(threadId)) === undefined
      )
        return;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      const latest =
        owners.has(undefined) || remaining.has(undefined)
          ? (latestExecutedRun(runs.filter((row) => row.providerThreadId === providerThreadId)) ??
            latestExecutedRun(runs))
          : null;
      // One grace per run, after its own last job, even on a shared roster.
      const finished = new Set([...owners].map((id) => id ?? latest?.id));
      for (const id of remaining) finished.delete(id ?? latest?.id);
      const ended = runs.filter((run) => run.status === "completed" && finished.has(run.id));
      if (ended.length === 0) return;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: ended.map((run) => run.id),
        turnItemTypes: ["run_interrupt_request"],
      });
      const stopped = new Set(turnItems.map((item) => item.runId));
      const awaiting = ended.filter((run) => !stopped.has(run.id));
      if (awaiting.length === 0) return;
      const availableAt = DateTime.add(
        yield* DateTime.now,
        RunExecutionService.PROVIDER_CONTINUATION_GRACE,
      );
      yield* effectOutbox.enqueue(
        awaiting.map((run) => ({
          id: backgroundWakeContinuationEffectId(run.id),
          commandId: CommandId.make(`command:${backgroundWakeContinuationEffectId(run.id)}`),
          threadId,
          request: { type: "provider-continuation.await", sourceRunId: run.id },
          availableAt,
        })),
      );
      yield* effectOutbox.notifyAvailable();
    });

  // A finished child turn can leave background work running, such as a backgrounded
  // command, and its task waits on it. A Stop, or the provider process exiting, ends that
  // work without another run. Recheck when any task leaves, as another follow-up can
  // share the provider thread. Startup recovery handles rosters left by a previous server.
  const rosteredProviderThreads = new Map<
    ProviderThreadId,
    NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>
  >();
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-thread.updated" })
    .pipe(
      Stream.runForEach((stored) => {
        if (stored.event.type !== "provider-thread.updated") return Effect.void;
        const providerThread = stored.event.payload;
        const roster = providerThread.pendingBackgroundTasks ?? [];
        const previousRoster = rosteredProviderThreads.get(providerThread.id);
        if (roster.length > 0) rosteredProviderThreads.set(providerThread.id, roster);
        else rosteredProviderThreads.delete(providerThread.id);
        if (previousRoster === undefined)
          return roster.length === 0 ? recheckBackgroundQueue(stored.event.threadId) : Effect.void;
        const pending = new Set(roster.map((task) => task.taskId));
        const ended = previousRoster.filter((task) => !pending.has(task.taskId));
        if (ended.length === 0) return Effect.void;
        const endedCommands = pendingAccountMoveThreads.has(stored.event.threadId)
          ? ended.filter((task) => task.kind === "command")
          : undefined;
        const moveCheck = endedCommands?.length
          ? reactInThreadOrder(
              stored.event.threadId,
              checkAccountMoveStep(stored, {
                type: "command",
                runId: null,
                providerThreadId: providerThread.id,
                at: stored.event.occurredAt,
                wakesAgent: endedCommands.some((task) =>
                  rosterTaskWakesAgent(task, providerThread.driver),
                ),
              }),
            )
          : Effect.void;
        const threadId = stored.event.threadId;
        const wakes = ended.filter((task) => rosterTaskWakesAgent(task, providerThread.driver));
        const hold =
          wakes.length > 0
            ? holdForAgentWake(
                threadId,
                providerThread.id,
                new Set(wakes.map((task) => task.runId)),
                new Set(roster.map((task) => task.runId)),
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to hold a task for its agent's next turn", {
                    threadId,
                    cause,
                  }),
                ),
              )
            : Effect.void;
        return Effect.andThen(
          moveCheck,
          reactInThreadOrder(
            threadId,
            Effect.andThen(hold, settleAppOwnedSubagent(threadId)).pipe(
              Effect.ensuring(recheckBackgroundQueue(threadId)),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to settle a task whose background work ended", {
                  threadId,
                  cause,
                }),
              ),
            ),
          ),
        );
      }),
      Effect.forkDetach,
    );

  /**
   * A chat's first turn starts before its provider's abilities are known, so what is sent then is
   * marked to join it. Runs that turn out unable to join wait as plain queued turns.
   */
  const leaveQueued = (threadId: ThreadId, runs: ReadonlyArray<OrchestrationV2Run>) =>
    runs.length === 0
      ? Effect.void
      : DateTime.now.pipe(
          Effect.flatMap((now) =>
            writeSystemEvents(
              runs.map(({ steerWhenLiveRunId: _mark, ...run }) => ({
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: run,
              })),
            ),
          ),
        );

  /**
   * Promotes queued `steerWhenLiveRunId` runs into `target` in queue order once
   * `target` has a live running provider turn. Must be called under `threadDispatch.withLock`.
   */
  const promotePendingSteers = (
    threadId: ThreadId,
    expectedTurn?: {
      readonly id: OrchestrationV2ProviderTurn["id"];
      readonly runAttemptId: OrchestrationV2ProviderTurn["runAttemptId"];
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const projection = yield* projectionStore.getMessageDispatchProjection(threadId, {
        needsRunHistory: false,
      });
      const target = projection.runs.findLast(
        (run) =>
          run.status === "preparing" ||
          run.status === "starting" ||
          run.status === "running" ||
          run.status === "waiting",
      );
      const liveTurn =
        target?.status === "running" && target.activeAttemptId !== null
          ? projection.providerTurns.find(
              (turn) =>
                turn.runAttemptId === target.activeAttemptId &&
                turn.status === "running" &&
                (expectedTurn === undefined ||
                  (turn.id === expectedTurn.id && turn.runAttemptId === expectedTurn.runAttemptId)),
            )
          : undefined;
      if (target === undefined || target.activeAttemptId === null || liveTurn === undefined) {
        yield* refreshPendingSteerThread(threadId);
        return;
      }
      const queued = projection.runs
        .filter(
          (run) =>
            run.status === "queued" &&
            run.steerWhenLiveRunId === target.id &&
            sameRoute(run, target),
        )
        .sort(
          (a, b) =>
            (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) ||
            a.ordinal - b.ordinal,
        );
      if (queued.length === 0) {
        yield* refreshPendingSteerThread(threadId);
        return;
      }
      const providerThread = projection.providerThreads.find(
        (thread) => thread.id === target.providerThreadId,
      );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === providerThread?.providerSessionId,
      );
      const execution = providerSteeringExecution(session);
      if (execution === null || liveTurn.steeringUnavailable !== undefined) {
        if (session !== undefined) pendingSteerThreads.delete(threadId);
        if (session !== undefined && execution === null) yield* leaveQueued(threadId, queued);
        return;
      }
      let promotable = queued;
      const interruptsTools = session?.capabilities.turns.activeSteeringInterruptsTools === true;
      if (execution !== "active_steering" || interruptsTools) {
        const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
          messageIds: queued.map((run) => run.userMessageId),
        });
        // Neither another agent's message nor a wake may cut the turn it joins.
        const queueOnly = new Set(
          messages
            .filter(
              (message) =>
                isAutomaticWakeMessage(message) ||
                (execution !== "active_steering" &&
                  message.createdBy === "agent" &&
                  message.creationSource === "mcp"),
            )
            .map((message) => message.id),
        );
        promotable = queued.filter((run) => !queueOnly.has(run.userMessageId));
        yield* leaveQueued(
          threadId,
          queued.filter((run) => queueOnly.has(run.userMessageId)),
        );
      }
      if (promotable.length === 0) {
        pendingSteerThreads.delete(threadId);
        return;
      }
      for (const run of promotable) {
        yield* dispatchWithReceiptEffect(
          {
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make(`command:steer-when-live:${run.id}`),
            threadId,
            queuedRunId: run.id,
            targetRunId: target.id,
          },
          {
            runId: target.id,
            attemptId: target.activeAttemptId,
            providerTurnId: liveTurn.id,
            queuedRunId: run.id,
          },
        );
      }
      yield* refreshPendingSteerThread(threadId);
    }).pipe(
      repeatUntilStorageAvailable,
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to promote queued steer", { threadId, cause }),
      ),
    );

  // Provider events can arrive independently of commands. Recheck under the same
  // thread lock as edits, removals and manual promotion before consuming intent.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running",
      ),
      Stream.runForEach((stored) => {
        const event = stored.event;
        if (event.type !== "provider-turn.updated" || !pendingSteerThreads.has(event.threadId))
          return Effect.void;
        const threadId = event.threadId;
        return reactInThreadOrder(
          threadId,
          threadDispatch.withLock(
            threadId,
            promotePendingSteers(threadId, {
              id: event.payload.id,
              runAttemptId: event.payload.runAttemptId,
            }),
          ),
        );
      }),
      Effect.forkDetach,
    );

  // The task row and launch outbox commit atomically. Reading that admission
  // directly avoids an after-commit registration gap and rebuilds ownership on boot.
  yield* LocalSubagentResources.register({
    query: projectionStore.getExecutionResources,
    liveWork: projectionStore.getSubagentThreadsWithLiveWork,
    stopThread: dispatchWithReceipt,
  });

  // Settles child results and completion deliveries whose runs ended without
  // the listener above: before this boot, or in runtime reconciliation, which
  // it skips. Startup runs this after reconciliation and before the effect
  // worker. Queue recovery instead holds unstarted runs until an explicit
  // queue.resume command arrives.
  const recoverDelegatedTasks = Effect.gen(function* () {
    yield* projectionStore.getRecoveryThreadIds("subagent-activity").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(threadIds, refreshSubagentActivity, { concurrency: 1, discard: true }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to recover subagent activity", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
      // Candidate counts let a startup trace show whether recovery scales
      // with pending work or with history.
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            settleAppOwnedSubagent(threadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover terminal app-owned subagent", {
                  childThreadId: threadId,
                  cause,
                }),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
          cause,
        }),
      ),
    );
    // Children with an open question: settling one dismisses what an ended task left open,
    // including cards from builds that kept a completed or failed task's questions.
    yield* Effect.gen(function* () {
      const childThreadIds = new Set<ThreadId>();
      let before: Parameters<typeof projectionStore.getPendingChildQuestions>[1];
      while (true) {
        const page = yield* projectionStore.getPendingChildQuestions(100, before);
        for (const { threadId } of page) childThreadIds.add(threadId);
        const last = page.at(-1)?.request;
        if (page.length < 100 || last === undefined) break;
        before = { createdAt: last.createdAt, requestId: last.id };
      }
      yield* Effect.forEach(
        childThreadIds,
        (threadId) =>
          settleAppOwnedSubagent(threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to close an ended task's questions", {
                childThreadId: threadId,
                cause,
              }),
            ),
          ),
        { concurrency: 8, discard: true },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect ended tasks' questions during recovery", { cause }),
      ),
    );
    // A restart ends the question of a subagent whose program was waiting for the answer, and
    // the subagent asks again. The lost one's notice would cost its lead a turn for nothing.
    yield* projectionStore.getRecoveryThreadIds("question-notices").pipe(
      Effect.flatMap((ids) =>
        Effect.forEach(
          ids,
          (threadId) =>
            withdrawEndedQuestions(threadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to withdraw ended questions", { threadId, cause }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect question notices during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((ids) =>
        Effect.forEach(
          ids,
          (threadId) =>
            threadDispatch
              .withLock(threadId, requeueUnreadSteers(threadId))
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to recover unread steers", { threadId, cause }),
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("unread-wakes").pipe(
      Effect.flatMap((ids) =>
        Effect.forEach(
          ids,
          (threadId) =>
            threadDispatch
              .withLock(
                threadId,
                Effect.gen(function* () {
                  const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  const latest = latestExecutedRun(runs);
                  if (
                    latest?.status === "completed" ||
                    ((latest?.status === "cancelled" || latest?.status === "interrupted") &&
                      !(yield* awaitsRestartContinuation(latest)))
                  )
                    yield* reopenUnreadSteeredWakes(threadId, latest.id);
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover unread wakes", { threadId, cause }),
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread wakes during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            Effect.gen(function* () {
              const { subagents } = yield* projectionStore.getThreadRecords(
                threadId,
                ["subagents"],
                {
                  recoverySubagentsOnly: true,
                },
              );
              const deferred = new Set(
                subagents
                  .filter(
                    (task) =>
                      task.completionDelivery?.withNextTurn ||
                      task.completionDelivery?.state === "claimed",
                  )
                  .map((task) => task.id),
              );
              if (deferred.size > 0) {
                const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                  recoveryRuns: "carriers",
                });
                for (const run of runs)
                  if (run.carriedTaskIds?.some((id) => deferred.has(id)))
                    yield* acknowledgeCarriedResults(run);
              }
              for (const task of subagents) {
                if (
                  task.origin !== "app_owned" ||
                  task.completionDelivery?.withNextTurn ||
                  (task.completionWake ?? "settled_only") !== "settled_only" ||
                  !isTerminalDelegatedTaskStatus(task.status) ||
                  ["acknowledged", "delivered", "disposed"].includes(
                    task.completionDelivery?.state ?? "pending",
                  )
                )
                  continue;
                yield* dispatchWithReceipt({
                  type: "delegated_task.wake-policy",
                  commandId: CommandId.make(`server:recover-waited-task:${task.id}`),
                  parentThreadId: threadId,
                  taskId: task.id,
                  completionWake: "always",
                });
              }
              yield* threadDispatch.withLock(
                threadId,
                Effect.gen(function* () {
                  // Acknowledgements and wake changes above can replace the delivery.
                  // Read only the runs consuming the messages that are still open.
                  const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                    recoveryRuns: "consumers",
                  });
                  for (const run of runs) {
                    if (delegatedTaskTerminalStatus(run.status) !== null)
                      yield* finalizeDelegatedCompletionDelivery(threadId, run.id);
                  }
                  yield* offerDelegatedCompletionDeliveries(threadId);
                }),
              );
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover delegated completion delivery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
          cause,
        }),
      ),
    );
  });

  const delegatedTaskResultPending = (
    childThreadId: ThreadId,
    taskId?: NodeId,
    questionRunId?: RunId,
  ) =>
    Effect.gen(function* () {
      const child = yield* projectionStore
        .getThreadRecords(
          childThreadId,
          ["runs", "messages", "subagents", "providerThreads", "providerTurns", "attempts"],
          { messageRoles: ["user"] },
        )
        .pipe(
          Effect.flatMap((records) =>
            readWithLimitedRunsHeld(childThreadId, records, projectionStore.getThreadRecords),
          ),
        );
      const parentThreadId = child.thread.lineage.parentThreadId;
      const resolvedTaskId =
        taskId ??
        (child.thread.forkedFrom?.type === "node" ? child.thread.forkedFrom.nodeId : undefined);
      const parent =
        resolvedTaskId === undefined ||
        parentThreadId === null ||
        child.thread.lineage.parentEnvironmentId !== undefined
          ? undefined
          : yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"]);
      const task = parent?.subagents.find(
        (task) => task.id === resolvedTaskId && task.remote === undefined,
      );
      const hasOpenMonitors = Option.isSome(monitors) && monitors.value.hasOpenWork(childThreadId);
      if (
        child.thread.limitRecovery?.autoResume &&
        child.thread.limitRecovery.delegated !== undefined
      )
        return true;
      const progress =
        resolvedTaskId === undefined
          ? { ...delegatedTaskProgress({ ...child, hasOpenMonitors }), runs: child.runs }
          : task === undefined
            ? undefined
            : delegatedTaskProgressForTask(child, task, hasOpenMonitors);
      if (progress === undefined) return true;
      if (questionRunId !== undefined && !progress.runs.some((run) => run.id === questionRunId))
        return true;
      // A caller's older read saw a result; newer work since then means it is not final.
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsContinuation(progress.runs, progress.resultRun);
    }).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
      ),
    );

  const recoverCheckpointDelegation: OrchestratorV2Shape["recoverCheckpointDelegation"] = (
    threadId,
    runId,
  ) =>
    Effect.gen(function* () {
      // The previous attempt may have reserved the sibling wake but failed to offer it.
      // Only the delivery's own turn can consume it. Never nest parent and child locks.
      const message = yield* projectionStore.getRunMessage(threadId, runId);
      const delivery = message?.delegatedCompletion;
      if (delivery !== undefined) {
        yield* threadDispatch.withLock(
          threadId,
          offerDelegatedCompletionDelivery(threadId, delivery.parentRunId).pipe(
            Effect.andThen(finalizeDelegatedCompletionDelivery(threadId, runId)),
          ),
        );
      }

      const offered = yield* withAppOwnedParentLock(threadId, (parentThreadId) =>
        Effect.gen(function* () {
          const { subagents } = yield* projectionStore.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentChildThreadId: threadId },
          );
          const owners = new Set(
            subagents.flatMap((task) =>
              task.origin === "app_owned" &&
              task.completionDelivery?.state === "claimed" &&
              task.runId !== null
                ? [task.runId]
                : [],
            ),
          );
          for (const owner of owners)
            yield* offerDelegatedCompletionDelivery(parentThreadId, owner);
          return subagents;
        }),
      );
      if (Option.isNone(offered)) return;
      const subagents = offered.value;
      if (subagents.some((task) => task.origin === "app_owned" && task.result === null)) {
        yield* settleAppOwnedSubagent(threadId);
      }
    }).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  // The continuation may be replayed after a crash. Give its stop a stable identity so
  // Overview can find it by index even after the in-memory tracker is gone.
  const recordRestartLimit = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const stop = (yield* NeedsYouTracker)
      .stoppedRuns()
      .find(
        (entry) => entry.threadId === threadId && entry.runId === runId && entry.reason === "limit",
      );
    if (!stop) return;
    const id = TurnItemId.make(`turn-item:restart-limit:${runId}`);
    if (yield* projectionStore.getTurnItem({ threadId, itemId: id })) return;
    const { at } = stop;
    yield* writeSystemEvents([
      {
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          id,
          type: "system_notice",
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* projectionStore.getNextTurnItemOrdinal(threadId),
          status: "completed",
          title: null,
          message: "Stopped after too many restarts in a row.",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      },
    ]);
  });

  const recoverDelegatedTask: OrchestratorV2Shape["recoverDelegatedTask"] = (
    threadId,
    sourceRunId,
    settled,
  ) =>
    Effect.gen(function* () {
      // The continuation effect also settles when it declines to dispatch or
      // exhausts its retries. Do not leave those holds waiting on a run that never existed.
      if (sourceRunId !== undefined)
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            // A continuation that declined can still have a running outbox row. Restore
            // its unread steers before converting its unclaimed restart holds to manual.
            if (settled !== undefined) {
              yield* recordRestartLimit(threadId, sourceRunId).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not save the restart limit notice", { threadId, cause }),
                ),
              );
              yield* requeueUnreadSteers(threadId, sourceRunId, true);
              yield* reopenUnreadSteeredWakes(threadId, sourceRunId, true);
            }
            const { runs, thread } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
              queuedControls: true,
            });
            const cohort = runs.filter(
              (run) =>
                run.queueHoldReason?.kind === "restart" &&
                run.queueHoldReason.sourceRunId === sourceRunId,
            );
            const { messages, thread: current } = yield* projectionStore.getThreadRecords(
              threadId,
              ["messages"],
              {
                messageIds: [restartContinuationMessageId(sourceRunId)],
              },
            );
            if (messages.length > 0 || current.deletedAt !== null) return;
            const cut = yield* projectionStore.getRunMessage(threadId, sourceRunId);
            const offered =
              cut?.delegatedCompletion === undefined
                ? []
                : (yield* projectionStore.getThreadRecords(threadId, ["runs"])).runs;
            const wakeStarted = offered.some(
              (run) => run.restartContinuationOfRunId === sourceRunId,
            );
            const reoffered = reofferedWake(cut, offered);
            // A reoffered wake that has not dispatched yet will continue the cut wake and
            // release the queue when it ends; one already queued must be started now.
            if (
              !wakeStarted &&
              reoffered !== undefined &&
              !offered.some((run) => run.userMessageId === reoffered.messageId)
            )
              return;
            const dropped = settled === "compaction" || settled === "ended_question";
            if (!wakeStarted && cohort.length > 0 && !dropped) {
              // A restart loop failed the task. Its lead can retry it like a provider failure,
              // but cannot undo a person's Stop or send held work into a different checkout.
              const retryable =
                settled === "limit" &&
                isLeadManagedTask(thread) &&
                cohort.every(
                  ({ queueHoldReason: reason }) =>
                    reason?.kind === "restart" &&
                    reason.worktreePath === thread.worktreePath &&
                    (!reason.requiresWorktree || thread.worktreePath !== null),
                );
              yield* setQueueHold(
                cohort,
                retryable ? { kind: "failure", sourceRunId } : manualHold,
              );
            }
            if (settled !== undefined) {
              declinedContinuations.set(threadId, sourceRunId);
              yield* startNextQueuedRun(threadId, {
                latestRunEnded: true,
                restartSource: sourceRunId,
                settledContinuationOf: sourceRunId,
                ...(dropped ? { droppedRun: sourceRunId } : {}),
              });
            }
          }),
        );
      yield* settleAppOwnedSubagent(
        threadId,
        sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to recover delegated task", {
          childThreadId: threadId,
          ...(sourceRunId === undefined ? {} : { sourceRunId }),
          cause,
        }),
      ),
    );

  // One adoption at a time: two could otherwise take the same chats' locks in opposite orders.
  const adoptionLane = yield* Semaphore.make(1);

  /** Local parents above a thread, nearest first; undefined past any real tree's depth. */
  const localAncestors = (thread: OrchestrationV2AppThread) =>
    Effect.gen(function* () {
      const ancestors: Array<ThreadId> = [];
      let lineage = thread.lineage;
      while (lineage.parentThreadId !== null && lineage.parentEnvironmentId === undefined) {
        if (ancestors.length >= 256 || ancestors.includes(lineage.parentThreadId)) return undefined;
        ancestors.push(lineage.parentThreadId);
        const parent = yield* projectionStore
          .getThread(lineage.parentThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (parent === null) break;
        lineage = parent.lineage;
      }
      return ancestors;
    });

  /** What an adoption would move and the locks it takes, read from current records. */
  const planAdoption = (input: OrchestratorV2AdoptInput) =>
    Effect.gen(function* () {
      const refuse = (reason: string) =>
        new OrchestratorCommandRejectedError({
          commandId: input.commandId,
          commandType: "delegated_task.adopt",
          reason,
        });
      const thread = yield* projectionStore.getThread(input.threadId);
      const fromThread = yield* projectionStore.getThread(input.fromThreadId);
      if (thread.id === fromThread.id) return yield* refuse("That is this chat.");
      if (thread.archivedAt !== null || thread.deletedAt !== null)
        return yield* refuse("This chat is archived.");
      if (fromThread.deletedAt !== null) return yield* refuse("That chat was deleted.");
      const { runs } = yield* projectionStore.getThreadRecords(thread.id, ["runs"]);
      // The moved tasks join the turn running now, else the latest one that ran and wasn't
      // rewound away, whose results wake the chat when they come in.
      const turns = runs
        .filter((candidate) => candidate.rootNodeId !== null)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const run =
        turns.findLast(isBlockingRun) ??
        latestExecutedRun(turns.filter((candidate) => candidate.status !== "rolled_back")) ??
        undefined;
      if (run === undefined) return yield* refuse("This chat hasn't started yet.");
      const ancestors = yield* localAncestors(thread);
      const fromAncestors = yield* localAncestors(fromThread);
      if (ancestors === undefined || fromAncestors === undefined)
        return yield* refuse("The chats' subagent trees are too deep.");
      const source = yield* projectionStore.getThreadRecords(fromThread.id, ["runs", "subagents"]);
      const isUnreadDelivery = (task: OrchestrationV2Subagent) => {
        const state = task.completionDelivery?.state ?? "pending";
        return state === "pending" || state === "claimed";
      };
      // Results the old chat's turns already have in their prompt: carried into a turn that is
      // running or finished reading them before acknowledgement, or in a wake/steer whose turn is
      // running or finished reading them before finalization.
      const unreadTasks = new Map(
        source.subagents.flatMap((task) =>
          isTerminalDelegatedTaskStatus(task.status) && isUnreadDelivery(task)
            ? [[task.id, task] as const]
            : [],
        ),
      );
      const deliveries = source.runs.flatMap((candidate) =>
        candidate.delegatedCompletion?.delivery == null
          ? []
          : [candidate.delegatedCompletion.delivery],
      );
      const { messages } =
        deliveries.length === 0
          ? { messages: [] }
          : yield* projectionStore.getThreadRecords(fromThread.id, ["messages"], {
              messageIds: deliveries.map((delivery) => delivery.messageId),
            });
      const reading = new Set<NodeId>();
      for (const candidate of source.runs) {
        const carried = (candidate.carriedTaskIds ?? []).filter((taskId) => {
          const task = unreadTasks.get(taskId);
          return task && !heardOnlyOfStop(task, candidate.id, candidate.carriedStopTaskIds);
        });
        if (carried.length === 0) continue;
        if (
          isBlockingRun(candidate) ||
          candidate.status === "completed" ||
          ((candidate.status === "failed" ||
            candidate.status === "interrupted" ||
            candidate.status === "cancelled") &&
            (yield* runProducedOutput(fromThread.id, candidate.id)))
        ) {
          for (const taskId of carried) reading.add(taskId);
        }
      }
      for (const delivery of deliveries) {
        const deliveryRun = completionDeliveryRun({ runs: source.runs, messages }, delivery);
        if (deliveryRun === undefined || deliveryRun.status === "queued") continue;
        if (isBlockingRun(deliveryRun)) {
          for (const taskId of delivery.taskIds) reading.add(taskId);
          continue;
        }
        if (deliveryRun.userMessageId === delivery.messageId) {
          if (
            deliveryRun.status === "completed" ||
            ((deliveryRun.status === "failed" ||
              deliveryRun.status === "interrupted" ||
              deliveryRun.status === "cancelled") &&
              (yield* runProducedOutput(fromThread.id, deliveryRun.id)))
          ) {
            for (const taskId of delivery.taskIds) reading.add(taskId);
          }
          continue;
        }
        const item = yield* projectionStore.getTurnItem({
          threadId: fromThread.id,
          itemId: idAllocator.derive.userTurnItem({ messageId: delivery.messageId }),
        });
        const droppedSteer =
          item?.type === "notification" &&
          item.runId === deliveryRun.id &&
          item.providerTurnId != null &&
          (item.status === "pending" || item.status === "cancelled");
        if (
          !droppedSteer &&
          (deliveryRun.status === "completed" ||
            (yield* runProducedOutput(fromThread.id, deliveryRun.id)))
        ) {
          for (const taskId of delivery.taskIds) reading.add(taskId);
        }
      }
      // A result steered into a turn still running can be dropped unread, and only the old chat
      // reopens it then.
      for (const task of source.subagents) {
        const observer =
          task.completionDelivery?.state === "delivered"
            ? task.completionDelivery.observedByRunId
            : null;
        const observing = source.runs.find((candidate) => candidate.id === observer);
        if (observing !== undefined && isBlockingRun(observing)) reading.add(task.id);
      }
      const named = input.taskIds === undefined ? undefined : new Set<string>(input.taskIds);
      const byChild = new Map<ThreadId, Array<OrchestrationV2Subagent>>();
      for (const task of source.subagents) {
        if (task.origin !== "app_owned" || task.childThreadId === null) continue;
        byChild.set(task.childThreadId, [...(byChild.get(task.childThreadId) ?? []), task]);
      }
      const skipped: Array<{ taskId: NodeId; reason: string }> = [];
      const moved: Array<OrchestrationV2Subagent> = [];
      const childThreadIds: Array<ThreadId> = [];
      const remoteChildThreadIds: Array<ThreadId> = [];
      const unlockedRemoteChildThreadIds: Array<ThreadId> = [];
      for (const [childThreadId, tasks] of byChild) {
        const owed = tasks.some(
          (task) =>
            !isTerminalDelegatedTaskStatus(task.status) ||
            (isUnreadDelivery(task) && !reading.has(task.id)),
        );
        if (named === undefined ? !owed : !tasks.some((task) => named.has(task.id))) continue;
        const latest = tasks.at(-1)!;
        const skip = (reason: string) => skipped.push({ taskId: latest.id, reason });
        const hasRemote = tasks.some((task) => task.remote !== undefined);
        const isRemote = hasRemote && tasks.every((task) => task.remote !== undefined);
        if (hasRemote) {
          if (!isRemote || input.remote === undefined) {
            skip("Runs on another computer.");
            continue;
          }
          const decision = tasks
            .map((task) => input.remote!.canMove(task))
            .find((value) => value !== true);
          if (decision !== undefined) {
            skip(typeof decision === "string" ? decision : "Runs on another computer.");
            continue;
          }
        }
        if (tasks.some((task) => task.workflow !== undefined)) {
          skip("Part of a workflow.");
          continue;
        }
        if (tasks.some((task) => reading.has(task.id))) {
          skip("That chat is reading its result now.");
          continue;
        }
        if (childThreadId === thread.id || ancestors.includes(childThreadId)) {
          skip("It is this chat or above it.");
          continue;
        }
        if (isRemote) {
          if (tasks.some((task) => !input.remote!.isLocked(task)))
            unlockedRemoteChildThreadIds.push(childThreadId);
          moved.push(...tasks);
          remoteChildThreadIds.push(childThreadId);
          continue;
        }
        const child = yield* projectionStore
          .getThread(childThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          child === null ||
          child.deletedAt !== null ||
          child.lineage.parentThreadId !== fromThread.id ||
          child.lineage.parentEnvironmentId !== undefined ||
          child.lineage.relationshipToParent !== "subagent" ||
          child.forkedFrom?.type !== "node"
        ) {
          skip("Its chat is gone or no longer that chat's subagent.");
          continue;
        }
        moved.push(...tasks);
        childThreadIds.push(childThreadId);
      }
      for (const taskId of input.taskIds ?? []) {
        const task = source.subagents.find((candidate) => candidate.id === taskId);
        if (task === undefined) skipped.push({ taskId, reason: "Not a subagent of that chat." });
        else if (task.origin !== "app_owned" || task.childThreadId === null)
          skipped.push({ taskId, reason: "Runs inside that chat's own session." });
      }
      // Their own live subagents join the adopter's tree too.
      const descendantThreadIds: Array<ThreadId> = [];
      const visitedDescendants = new Set<ThreadId>(childThreadIds);
      const queue = [...childThreadIds];
      while (queue.length > 0) {
        if (descendantThreadIds.length > 256)
          return yield* refuse("Those subagents have too many subagents of their own.");
        const parentThreadId = queue.shift()!;
        const { subagents } = yield* projectionStore
          .getThreadRecords(parentThreadId, ["subagents"])
          .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
        for (const task of subagents) {
          if (
            task.origin !== "app_owned" ||
            task.remote !== undefined ||
            task.childThreadId === null ||
            visitedDescendants.has(task.childThreadId)
          )
            continue;
          visitedDescendants.add(task.childThreadId);
          const descendant = yield* projectionStore
            .getThread(task.childThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (descendant === null || descendant.deletedAt !== null) continue;
          descendantThreadIds.push(task.childThreadId);
          queue.push(task.childThreadId);
        }
      }
      // Parents before children, as follow-up intake locks them; else a fixed order.
      const pair = ancestors.includes(fromThread.id)
        ? [fromThread.id, thread.id]
        : fromAncestors.includes(thread.id)
          ? [thread.id, fromThread.id]
          : [thread.id, fromThread.id].toSorted();
      return {
        runId: run.id,
        moved,
        skipped,
        childThreadIds: childThreadIds.toSorted(),
        remoteChildThreadIds: remoteChildThreadIds.toSorted(),
        unlockedRemoteChildThreadIds: unlockedRemoteChildThreadIds.toSorted(),
        descendantThreadIds,
        // Locks aren't reentrant: each thread once.
        lockOrder: [...new Set([...pair, ...childThreadIds.toSorted(), ...descendantThreadIds])],
      };
    }).pipe(
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () =>
          Effect.fail(
            new OrchestratorCommandRejectedError({
              commandId: input.commandId,
              commandType: "delegated_task.adopt",
              reason: "Chat not found.",
            }),
          ),
      }),
      Effect.mapError((cause) =>
        cause._tag === "OrchestratorCommandRejectedError"
          ? cause
          : new OrchestratorProjectionError({ threadId: input.fromThreadId, cause }),
      ),
    );

  const adoptSubagents: OrchestratorV2Shape["adoptSubagents"] = (input) =>
    Effect.gen(function* () {
      const result = yield* adoptionLane.withPermits(1)(
        Effect.gen(function* () {
          const failed = (cause: unknown) =>
            new OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "delegated_task.adopt",
              cause,
            });
          const pendingAsking = (childThreadIds: ReadonlyArray<ThreadId>) =>
            Effect.gen(function* () {
              const asking: Array<ThreadId> = [];
              for (const childThreadId of childThreadIds) {
                const { runtimeRequests } = yield* projectionStore
                  .getThreadRecords(childThreadId, ["runtimeRequests"], {
                    pendingRuntimeRequestsOnly: true,
                  })
                  .pipe(
                    Effect.catchTags({
                      ProjectionStoreThreadNotFoundError: () =>
                        Effect.succeed({ runtimeRequests: [] }),
                    }),
                    Effect.mapError(failed),
                  );
                if (runtimeRequests.some((request) => request.kind === "user_input"))
                  asking.push(childThreadId);
              }
              return asking;
            });
          const replayed = yield* commandReceipts
            .getByCommandId(input.commandId)
            .pipe(Effect.mapError(failed));
          if (Option.isSome(replayed)) {
            if (replayed.value.status === "rejected")
              return yield* new OrchestratorCommandPreviouslyRejectedError({
                commandId: input.commandId,
                commandType: "delegated_task.adopt",
                detail: replayed.value.error ?? "Previously rejected.",
              });
            const stored = yield* eventSink
              .readByCommandId({ commandId: input.commandId })
              .pipe(Stream.runCollect, Effect.mapError(failed));
            const moved = Array.from(stored).flatMap(({ event }) =>
              event.type === "subagent.updated" && event.threadId === input.threadId
                ? [event.payload]
                : [],
            );
            const childThreadIds = Array.from(
              new Set(
                moved.flatMap((task) => (task.childThreadId === null ? [] : [task.childThreadId])),
              ),
            );
            return {
              moved,
              skipped: [],
              asking: yield* pendingAsking(childThreadIds),
            };
          }
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const plan = yield* planAdoption(input);
            if (plan.moved.length === 0) return { moved: [], skipped: plan.skipped, asking: [] };
            if (plan.unlockedRemoteChildThreadIds.length > 0)
              return {
                moved: [],
                skipped: [],
                asking: [],
                missingRemoteLocks: plan.unlockedRemoteChildThreadIds,
              };
            const underLocks = Effect.gen(function* () {
              const current = yield* planAdoption(input);
              const locked = new Set(plan.lockOrder);
              // A child or descendant that appeared since the first read holds no lock yet.
              if (!current.lockOrder.every((threadId) => locked.has(threadId))) return undefined;
              if (current.unlockedRemoteChildThreadIds.length > 0)
                return {
                  moved: [],
                  skipped: [],
                  asking: [],
                  missingRemoteLocks: current.unlockedRemoteChildThreadIds,
                };
              if (current.moved.length === 0)
                return { moved: [], skipped: current.skipped, asking: [] };
              yield* dispatchWithReceiptEffect({
                type: "delegated_task.adopt",
                commandId: input.commandId,
                threadId: input.threadId,
                runId: current.runId,
                fromThreadId: input.fromThreadId,
                childThreadIds: current.childThreadIds,
                ...(current.remoteChildThreadIds.length === 0
                  ? {}
                  : { remoteChildThreadIds: current.remoteChildThreadIds }),
                descendantThreadIds: current.descendantThreadIds,
              });
              const { subagents } = yield* projectionStore
                .getThreadRecords(input.threadId, ["subagents"], {
                  subagentIds: current.moved.map((task) => task.id),
                })
                .pipe(Effect.mapError(failed));
              return {
                moved: subagents.length > 0 ? subagents : current.moved,
                skipped: current.skipped,
                asking: yield* pendingAsking(current.childThreadIds),
              };
            });
            const adopted = yield* plan.lockOrder.reduceRight<
              Effect.Effect<OrchestratorV2AdoptResult | undefined, OrchestratorV2Error>
            >((inner, threadId) => threadDispatch.withLock(threadId, inner), underLocks);
            if (adopted !== undefined) return adopted;
          }
          return yield* new OrchestratorCommandRejectedError({
            commandId: input.commandId,
            commandType: "delegated_task.adopt",
            reason: "That chat kept starting subagents. Try again.",
          });
        }),
      );
      if (result.moved.length > 0) {
        // A nested subagent waiting only on the subagents just moved away has nothing
        // left to wait for, and no run of its own will end to say so.
        yield* settleAppOwnedSubagent(input.fromThreadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to settle source subagent after takeover", {
              fromThreadId: input.fromThreadId,
              cause,
            }),
          ),
        );
      }
      return result;
    });

  const subagentTakeoverSources: OrchestratorV2Shape["subagentTakeoverSources"] = (
    threadId,
    options,
  ) =>
    Effect.gen(function* () {
      const thread = yield* projectionStore.getThread(threadId);
      // Exclude these children before counting. A fork or an already read result
      // doesn't contribute to its parent's count in the first place.
      const excludeChildThreadIds = [threadId, ...((yield* localAncestors(thread)) ?? [])];
      const rows: Array<{
        readonly threadId: ThreadId;
        readonly title: string;
        readonly count: number;
        readonly updatedAt: number;
      }> = [];
      for (const source of yield* projectionStore.getSubagentTakeoverSources({
        ...options,
        excludeChildThreadIds,
      })) {
        if (source.threadId === threadId || isHelperThreadId(source.threadId)) continue;
        const sourceThread = yield* projectionStore
          .getThread(source.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (sourceThread === null || sourceThread.deletedAt !== null) continue;
        rows.push({
          threadId: source.threadId,
          title: sourceThread.title,
          count: source.count,
          updatedAt: DateTime.toEpochMillis(sourceThread.updatedAt),
        });
      }
      return rows
        .toSorted((left, right) => right.updatedAt - left.updatedAt)
        .map((row) => ({ threadId: row.threadId, title: row.title, count: row.count }));
    }).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverCheckpointDelegation,
    recoverDelegatedTasks,
    recoverDelegatedTask,
    adoptSubagents,
    subagentTakeoverSources,
    getOwnSubagentIds: (threadId) =>
      projectionStore
        .getOwnSubagentIds(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getSubagentOwnerThreadId: (taskId) =>
      projectionStore
        .getSubagentOwnerThreadId(taskId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({ threadId: ThreadId.make("thread:lookup"), cause }),
          ),
        ),
    delegatedTaskResultPending,
    restartContinuationPending: (run) =>
      awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false)),
    awaitRestartContinuation: (run) =>
      effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore),
    dispatch: dispatchWithReceipt,
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: (input) =>
      projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    getThreadHistoryPage: (threadId, cursor, throughEntryId, conversationOnly) =>
      projectionStore
        .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getThreadMediaPage: (threadId, cursor) =>
      projectionStore
        .getThreadMediaPage(threadId, cursor)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getTimelinePage: (threadId, options) =>
      projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getMessageCount: (threadId) =>
      projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getTurnItem: (input) =>
      projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    getThreadRecords: (threadId, fields, filter) =>
      projectionStore
        .getThreadRecords(threadId, fields, filter)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getThreadProjection: (threadId) =>
      Effect.gen(function* () {
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const { thread, runs, turnItems } = projection;
        if (
          isLeadManagedTask(thread) &&
          (thread.lineage.parentEnvironmentId !== undefined ||
            thread.lineage.parentThreadId === null) &&
          thread.limitRecovery == null &&
          latestRootProviderFailure(latestExecutedRun(runs), turnItems)?.class === "usage_limit" &&
          (yield* armDelegatedUsageLimit(threadId, []))
        )
          return yield* projectionStore.getThreadProjection(threadId);
        return projection;
      }).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getCheckpointContext: (threadId) =>
      projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getThreadSnapshot: (threadId, view) =>
      projectionStore
        .getThreadSnapshot(threadId, view)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getThreadSnapshotWindow: (threadId, options) =>
      projectionStore
        .getThreadSnapshotWindow(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getPullRequestSnapshot: (options) =>
      projectionStore.getPullRequestSnapshot(options).pipe(Effect.mapError(shellProjectionError)),
    getShellSnapshot: (options) =>
      projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError)),
    readShellSnapshot: (options) =>
      projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        ),
    getThreadShell: (threadId) =>
      projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    getThreadLineageNode: (threadId) =>
      projectionStore.getThread(threadId).pipe(
        Effect.map((thread) => ({
          id: thread.id,
          deletedAt: thread.deletedAt,
          lineage: thread.lineage,
          ...threadLinkShell(thread),
        })),
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
        }),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      ),
    mayHaveThreadLink: (threadId) => eventSink.mayHaveThreadLink(threadId),
    getThreadEventSequence: (threadId) =>
      eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    // Live tail only. eventSink.stream() with no cursor replays the whole
    // store from genesis first; domain-event subscribers (the awareness relay)
    // react to new activity, and startup replay made them grind through the
    // entire event history doing per-event work after every boot.
    streamDomainEvents: Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(Effect.map((latest) => eventSink.stream({ afterSequence: latest }))),
    ).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamDomainEventsFiltered: (input) =>
      Stream.unwrap(
        eventSink.latestSequence().pipe(
          Effect.map((latest) =>
            eventSink.stream({
              afterSequence: latest,
              eventTypes: input.eventTypes,
              ...(input.filter === undefined ? {} : { filter: input.filter }),
            }),
          ),
        ),
      ).pipe(
        Stream.map((stored) => stored.event),
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | CheckpointServiceV2
  | FileSystem.FileSystem
  | Path.Path
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | ThreadForkServiceV2
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  // The launch service and dispatch share the same tracker through layer memoization.
  Layer.provide(
    Layer.mergeAll(
      ThreadCommandExecutor.layer,
      WorktreeSetupTracker.layer,
      backgroundCompactionsLayer,
    ),
  ),
  Layer.provideMerge(ExecutionResources.layer),
);
