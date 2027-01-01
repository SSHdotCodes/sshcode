import {
  ThreadAppearance,
  ThreadTitleLook,
  DetectedThreadPicture,
  type ThreadBackground,
  type ThreadPicture,
} from "./threadAppearance.ts";
import { OverviewActionOffer } from "./overview.ts";
import { WorktreeRepositories } from "./vcs.ts";
import { ThreadToolOverrides } from "./mcpServers.ts";
import { MovedChatImportState, ThreadMovedFrom, ThreadMovedTo } from "./threadMoveRecord.ts";
import { ProviderCredentialRecovery } from "./providerCredential.ts";
import { ApiKeyRequest } from "./apiKey.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { withRecordIdTable } from "./orchestrationV2IdTable.ts";
import { OrchestrationV2LiveProgress } from "./liveProgress.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  StoredWord,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NodeId,
  ForwardCompatibleUnion,
  ForwardCompatibleUnionArray,
  hasUnknownUnionTag,
  isUnknownUnionMember,
  NonNegativeInt,
  PlanId,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ChatAttachment, ImageAttachmentDimensions, UserInputImage } from "./chatAttachment.ts";
import { ChatTabRef, ModelComparison } from "./chatTabs.ts";
import {
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetFullThreadDiffResult,
  OrchestrationGetTurnDiffInput,
  OrchestrationGetTurnDiffResult,
} from "./checkpointDiff.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
  ThreadPullRequestWatch,
} from "./threadPullRequest.ts";
import {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  UserInputAttachments,
  UserInputAttachmentAnswerPayload,
  RuntimeMode,
} from "./providerPolicy.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  TurnTokenUsage,
  ToolActivitySurface,
  ToolActivityIcon,
  ToolActivitySource,
} from "./providerRuntime.ts";
import { ThreadTokenUsageSnapshot } from "./providerRuntime.ts";
import {
  ThreadLink,
  ThreadLinkGuard,
  ThreadLinkPeer,
  ThreadLinks,
  ThreadLinkShell,
  ThreadLinkShells,
} from "./threadLinks.ts";

export const OrchestrationV2Actor = Schema.Literals(["user", "agent", "system"]);
export type OrchestrationV2Actor = typeof OrchestrationV2Actor.Type;

export const OrchestrationV2CreationSource = Schema.Literals([
  "web",
  "mobile",
  "mcp",
  "provider",
  "server",
  "workflows",
]);
export type OrchestrationV2CreationSource = typeof OrchestrationV2CreationSource.Type;

export const OrchestrationV2ThreadHistoryOrigin = Schema.Literals(["native", "v1_import"]);
export type OrchestrationV2ThreadHistoryOrigin = typeof OrchestrationV2ThreadHistoryOrigin.Type;

const OrchestrationV2CreationFields = {
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
} as const;

export const OrchestrationV2NativeRefStrength = Schema.Literals(["strong", "weak", "none"]);
export type OrchestrationV2NativeRefStrength = typeof OrchestrationV2NativeRefStrength.Type;

export const OrchestrationV2ProviderRef = Schema.Struct({
  driver: ProviderDriverKind,
  nativeId: Schema.NullOr(TrimmedNonEmptyString),
  strength: OrchestrationV2NativeRefStrength,
  fingerprint: Schema.optional(TrimmedNonEmptyString),
  ordinal: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2ProviderRef = typeof OrchestrationV2ProviderRef.Type;

export const OrchestrationV2AppThreadLineage = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  parentEnvironmentId: Schema.optional(EnvironmentId),
  /** Last applied reparent generation for a remote subagent child (absent = 0). */
  reparentGeneration: Schema.optional(NonNegativeInt),
  /** The child's participation in its parent's board, including after a restart. */
  teamBoard: Schema.optional(Schema.Boolean),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  rootThreadId: ThreadId,
});
export type OrchestrationV2AppThreadLineage = typeof OrchestrationV2AppThreadLineage.Type;

export const OrchestrationV2ContextTransferType = Schema.Literals([
  "fork",
  "provider_handoff",
  "merge_back",
  "subagent_spawn",
  "subagent_result",
]);
export type OrchestrationV2ContextTransferType = typeof OrchestrationV2ContextTransferType.Type;

export const OrchestrationV2ContextSourcePoint = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  checkpointId: Schema.optional(CheckpointId),
  turnItemId: Schema.optional(TurnItemId),
  providerThreadRef: Schema.optional(OrchestrationV2ProviderRef),
  providerTurnRef: Schema.optional(OrchestrationV2ProviderRef),
});
export type OrchestrationV2ContextSourcePoint = typeof OrchestrationV2ContextSourcePoint.Type;

export const OrchestrationV2ThreadForkSourcePoint = Schema.Union([
  Schema.Struct({ type: Schema.Literal("latest_stable") }),
  Schema.Struct({ type: Schema.Literal("run"), runId: RunId }),
  Schema.Struct({ type: Schema.Literal("checkpoint"), checkpointId: CheckpointId }),
]);
export type OrchestrationV2ThreadForkSourcePoint = typeof OrchestrationV2ThreadForkSourcePoint.Type;

export const OrchestrationV2ContextTransferResolution = Schema.Union([
  Schema.Struct({
    strategy: Schema.Literal("native_fork"),
    providerThreadRef: OrchestrationV2ProviderRef,
  }),
  Schema.Struct({
    strategy: Schema.Literal("portable_context"),
    contextHandoffId: ContextHandoffId,
  }),
  Schema.Struct({
    strategy: Schema.Literal("delta_context"),
    contextHandoffId: ContextHandoffId,
  }),
  Schema.Struct({
    strategy: Schema.Literal("fork_delta_context"),
    contextHandoffId: ContextHandoffId,
  }),
  Schema.Struct({
    strategy: Schema.Literal("checkpoint_context"),
    contextHandoffId: ContextHandoffId,
  }),
]);
export type OrchestrationV2ContextTransferResolution =
  typeof OrchestrationV2ContextTransferResolution.Type;

export const OrchestrationV2ContextTransfer = Schema.Struct({
  id: ContextTransferId,
  type: OrchestrationV2ContextTransferType,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  sourcePoint: OrchestrationV2ContextSourcePoint,
  basePoint: Schema.NullOr(OrchestrationV2ContextSourcePoint),
  sourceProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  targetProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  targetRunId: Schema.NullOr(RunId),
  status: Schema.Literals([
    "pending",
    "resolved_native",
    "resolved_portable",
    "failed",
    "consumed",
    "superseded",
  ]),
  resolution: Schema.NullOr(OrchestrationV2ContextTransferResolution),
  createdBy: OrchestrationV2Actor,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  consumedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ContextTransfer = typeof OrchestrationV2ContextTransfer.Type;

export const OrchestrationV2SessionCapabilities = Schema.Struct({
  supportsMultipleProviderThreadsPerSession: Schema.Boolean,
  supportsModelSwitchInSession: Schema.Boolean,
  supportsProviderSwitchingViaHandoff: Schema.Boolean,
  supportsRuntimeModeSwitchInSession: Schema.Boolean,
  appliesRuntimeModeChangesImmediately: Schema.optional(Schema.Boolean),
  pendingRequestsSurviveRestart: Schema.Boolean,
});
export type OrchestrationV2SessionCapabilities = typeof OrchestrationV2SessionCapabilities.Type;

export const OrchestrationV2ThreadCapabilities = Schema.Struct({
  canCreateEmptyThread: Schema.Boolean,
  canReadThreadSnapshot: Schema.Boolean,
  canRollbackThread: Schema.Boolean,
  /**
   * Rollback cannot truncate the native conversation: it starts a new session
   * that keeps none of the earlier conversation. Absent means false.
   */
  rollbackStartsNewSession: Schema.optional(Schema.Boolean),
  canForkThread: Schema.Boolean,
  canForkFromTurn: Schema.Boolean,
  canForkFromSubagentThread: Schema.Boolean,
  exposesNativeThreadId: Schema.Boolean,
});
export type OrchestrationV2ThreadCapabilities = typeof OrchestrationV2ThreadCapabilities.Type;

export const OrchestrationV2TurnCapabilities = Schema.Struct({
  exposesNativeTurnId: Schema.Boolean,
  emitsTurnStarted: Schema.Boolean,
  emitsTurnCompleted: Schema.Boolean,
  supportsInterrupt: Schema.Boolean,
  supportsActiveSteering: Schema.Boolean,
  // Some native steering mechanisms cancel pending tools before consuming the message.
  activeSteeringInterruptsTools: Schema.optional(Schema.Boolean),
  supportsSteeringByInterruptRestart: Schema.Boolean,
  supportsQueuedMessages: Schema.Boolean,
  terminalStatusQuality: Schema.Literals(["strong", "weak", "none"]),
});
export type OrchestrationV2TurnCapabilities = typeof OrchestrationV2TurnCapabilities.Type;

export const OrchestrationV2StreamingCapabilities = Schema.Struct({
  streamsAssistantText: Schema.Boolean,
  streamsReasoning: Schema.Boolean,
  streamsToolOutput: Schema.Boolean,
  streamsPlanText: Schema.Boolean,
  emitsMessageCompleted: Schema.Boolean,
});
export type OrchestrationV2StreamingCapabilities = typeof OrchestrationV2StreamingCapabilities.Type;

export const OrchestrationV2ToolCapabilities = Schema.Struct({
  exposesToolItemIds: Schema.Boolean,
  emitsToolStarted: Schema.Boolean,
  emitsToolCompleted: Schema.Boolean,
  emitsToolOutput: Schema.Boolean,
  supportsMcpTools: Schema.Boolean,
  supportsDynamicToolCallbacks: Schema.Boolean,
});
export type OrchestrationV2ToolCapabilities = typeof OrchestrationV2ToolCapabilities.Type;

export const OrchestrationV2ApprovalCapabilities = Schema.Struct({
  supportsCommandApproval: Schema.Boolean,
  supportsFileReadApproval: Schema.Boolean,
  supportsFileChangeApproval: Schema.Boolean,
  supportsApplyPatchApproval: Schema.Boolean,
  approvalsHaveNativeRequestIds: Schema.Boolean,
  approvalCallbacksAreLiveOnly: Schema.Boolean,
  approvalsCanOriginateFromSubagents: Schema.Boolean,
});
export type OrchestrationV2ApprovalCapabilities = typeof OrchestrationV2ApprovalCapabilities.Type;

export const OrchestrationV2PlanningCapabilities = Schema.Struct({
  emitsPlanUpdated: Schema.Boolean,
  emitsTodoList: Schema.Boolean,
  emitsProposedPlan: Schema.Boolean,
  supportsStructuredQuestions: Schema.Boolean,
  planDeltasHaveItemIds: Schema.Boolean,
});
export type OrchestrationV2PlanningCapabilities = typeof OrchestrationV2PlanningCapabilities.Type;

export const OrchestrationV2SubagentCapabilities = Schema.Struct({
  supportsSubagents: Schema.Boolean,
  exposesSubagentThreadIds: Schema.Boolean,
  emitsSubagentLifecycle: Schema.Boolean,
  canWaitForSubagents: Schema.Boolean,
  canCloseSubagents: Schema.Boolean,
  canForkSubagentThread: Schema.Boolean,
});
export type OrchestrationV2SubagentCapabilities = typeof OrchestrationV2SubagentCapabilities.Type;

export const OrchestrationV2ContextCapabilities = Schema.Struct({
  acceptsSystemContext: Schema.Boolean,
  acceptsDeveloperContext: Schema.Boolean,
  acceptsSyntheticUserContext: Schema.Boolean,
  canGenerateSummaries: Schema.Boolean,
  canConsumeHandoffSummaries: Schema.Boolean,
  supportsDeltaHandoff: Schema.Boolean,
  supportsFullThreadHandoff: Schema.Boolean,
  maxRecommendedHandoffChars: Schema.NullOr(PositiveInt),
});
export type OrchestrationV2ContextCapabilities = typeof OrchestrationV2ContextCapabilities.Type;

export const OrchestrationV2CheckpointCapabilities = Schema.Struct({
  appCanCheckpointFilesystem: Schema.Boolean,
  supportsNestedCheckpointScopes: Schema.Boolean,
  providerCanRollbackConversation: Schema.Boolean,
  providerRollbackReturnsSnapshot: Schema.Boolean,
  providerCanReadConversationSnapshot: Schema.Boolean,
});
export type OrchestrationV2CheckpointCapabilities =
  typeof OrchestrationV2CheckpointCapabilities.Type;

export const OrchestrationV2RuntimePolicyCapabilities = Schema.Struct({
  /**
   * Where SSHCode runtime modes are actually enforced. "native" providers receive
   * the approval and sandbox policy each turn and confine their own execution.
   * "client-boundary" providers only have policy applied where T3 mediates the
   * work (permission requests and client fs/terminal handlers); provider-owned
   * execution is not confined, so sandbox guarantees are reduced.
   */
  enforcement: Schema.Literals(["native", "client-boundary"]),
});
export type OrchestrationV2RuntimePolicyCapabilities =
  typeof OrchestrationV2RuntimePolicyCapabilities.Type;

export const OrchestrationV2IdentityCapabilities = Schema.Struct({
  nativeThreadIds: OrchestrationV2NativeRefStrength,
  nativeTurnIds: OrchestrationV2NativeRefStrength,
  nativeItemIds: OrchestrationV2NativeRefStrength,
  nativeRequestIds: OrchestrationV2NativeRefStrength,
});
export type OrchestrationV2IdentityCapabilities = typeof OrchestrationV2IdentityCapabilities.Type;

export const OrchestrationV2ProviderCapabilities = Schema.Struct({
  sessions: OrchestrationV2SessionCapabilities,
  threads: OrchestrationV2ThreadCapabilities,
  turns: OrchestrationV2TurnCapabilities,
  streaming: OrchestrationV2StreamingCapabilities,
  tools: OrchestrationV2ToolCapabilities,
  approvals: OrchestrationV2ApprovalCapabilities,
  planning: OrchestrationV2PlanningCapabilities,
  subagents: OrchestrationV2SubagentCapabilities,
  context: OrchestrationV2ContextCapabilities,
  checkpointing: OrchestrationV2CheckpointCapabilities,
  identity: OrchestrationV2IdentityCapabilities,
  // Events persisted before this field existed decode to the weaker
  // client-boundary guarantee so replay never overclaims enforcement.
  runtimePolicy: OrchestrationV2RuntimePolicyCapabilities.pipe(
    Schema.withDecodingDefault(Effect.succeed({ enforcement: "client-boundary" as const })),
  ),
});
export type OrchestrationV2ProviderCapabilities = typeof OrchestrationV2ProviderCapabilities.Type;

/** Antigravity can resend in its surviving ACP session when native steering is absent. */
export function providerSteeringExecution(
  session:
    | {
        readonly driver?: ProviderDriverKind | undefined;
        readonly capabilities: OrchestrationV2ProviderCapabilities;
      }
    | null
    | undefined,
): "active_steering" | "interrupt_restart" | null {
  const turns = session?.capabilities.turns;
  if (turns?.supportsActiveSteering === true) return "active_steering";
  return session?.driver === "antigravity" &&
    turns?.supportsInterrupt === true &&
    turns.supportsSteeringByInterruptRestart === true
    ? "interrupt_restart"
    : null;
}

export const OrchestrationV2UsageLimitPause = Schema.Struct({
  resetAt: IsoDateTime,
  planName: TrimmedNonEmptyString,
});
export type OrchestrationV2UsageLimitPause = typeof OrchestrationV2UsageLimitPause.Type;

export const OrchestrationV2LimitRecovery = Schema.Struct({
  requestId: Schema.optional(CommandId),
  runId: RunId,
  resetAt: IsoDateTime,
  autoResume: Schema.Boolean,
  delegated: Schema.optional(OrchestrationV2UsageLimitPause),
  snooze: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2LimitRecovery = typeof OrchestrationV2LimitRecovery.Type;

/** A choice update preserves omitted options for this same run and reset. */
export const OrchestrationV2LimitRecoveryUpdate = Schema.Struct({
  runId: RunId,
  resetAt: IsoDateTime,
  autoResume: Schema.optional(Schema.Boolean),
  snooze: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (update) =>
      update.autoResume !== undefined ||
      update.snooze !== undefined ||
      "A recovery update must include autoResume or snooze.",
  ),
);
export type OrchestrationV2LimitRecoveryUpdate = typeof OrchestrationV2LimitRecoveryUpdate.Type;

/** How much of a pinned message's text its pin keeps for the list. */
export const THREAD_PINNED_MESSAGE_PREVIEW_LENGTH = 240;
/** A message the user pinned in a chat, listed under the chat's pinned messages. */
export const ThreadPinnedMessage = Schema.Struct({
  messageId: MessageId,
  pinnedAt: Schema.DateTimeUtc,
  /** The start of the message, so the list can name it before its history loads. */
  preview: Schema.optional(
    Schema.String.check(Schema.isMaxLength(THREAD_PINNED_MESSAGE_PREVIEW_LENGTH)),
  ),
});
export type ThreadPinnedMessage = typeof ThreadPinnedMessage.Type;
/** How many messages one chat keeps pinned; pinning past it drops the oldest pin. */
export const THREAD_PINNED_MESSAGES_LIMIT = 200;

/** A model Auto could have picked instead, on an account that could start it then. */
export const AutoModelRoute = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export type AutoModelRoute = typeof AutoModelRoute.Type;

/** Why Auto picked a model. Every field is absent where the router did not say. */
export const AutoModelWhy = Schema.Struct({
  /** The kind of work in plain words that follow "for", such as "design work". */
  work: Schema.optional(TrimmedNonEmptyString),
  /** The router's own name for that work, kept with the result so it learns about the right kind. */
  domain: Schema.optional(TrimmedNonEmptyString),
  /** `preference`, `results`, `room` or `trial`. A client shows nothing for one it does not know. */
  because: Schema.optional(TrimmedNonEmptyString),
  /** The next best models, best first, at most three. */
  runnerUps: Schema.optional(Schema.Array(AutoModelRoute)),
  /** A quick, small model: enough for this request, but one a chat can outgrow. */
  light: Schema.optional(Schema.Boolean),
});
export type AutoModelWhy = typeof AutoModelWhy.Type;

/** How a chat or subagent started with "Auto" got its model. It always holds a real model. */
export const ThreadAutoModel = Schema.Struct({
  /** False when Auto had no answer in time and the chat started on the last model used. */
  picked: Schema.Boolean,
  /** What the first turn ran on, its effort included. The chat may have moved on since. */
  modelSelection: ModelSelection,
  ...AutoModelWhy.fields,
  /** Set once, when a chat on a light pick was asked for work a stronger model suits better. */
  outgrown: Schema.optional(
    Schema.Struct({
      ...AutoModelRoute.fields,
      /** The user has opened the model menu since, so nothing points at it any more. */
      seen: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type ThreadAutoModel = typeof ThreadAutoModel.Type;

const SettledOverride = Schema.NullOr(Schema.Literals(["settled", "active"]));

const TitleRegenerationFailure = Schema.Struct({
  requestId: CommandId,
  message: TrimmedNonEmptyString,
});

const LinkedEditNote = Schema.Struct({
  editId: Schema.String,
  peer: Schema.String,
  paths: Schema.Array(Schema.String),
  more: Schema.optional(Schema.Boolean),
});

export const OrchestrationV2AppThread = Schema.Struct({
  appearance: Schema.optional(ThreadAppearance),
  detectedPicture: Schema.optional(Schema.NullOr(DetectedThreadPicture)),
  /** Mirrors `threadLinks[0]` for builds that read one link. */
  threadLink: Schema.optional(ThreadLink),
  threadLinks: Schema.optional(ThreadLinks),
  threadLinkGuard: Schema.optional(ThreadLinkGuard),
  linkedEditNote: Schema.optional(LinkedEditNote),
  /** Link notes awaiting confirmation that the agent read the steer carrying them. */
  linkedSteerNotes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        runId: RunId,
        steerId: MessageId,
        receipts: Schema.Array(Schema.Struct({ linkId: CommandId, key: Schema.String })),
        linkedEditNote: Schema.optional(LinkedEditNote),
      }),
    ),
  ),
  ...OrchestrationV2CreationFields,
  /** Creation receipt only; independent chats have no parent lineage. */
  createdChat: Schema.optional(
    Schema.Struct({
      creatorThreadId: ThreadId,
      firstRunId: Schema.NullOr(RunId),
      startup: Schema.Literals(["pending", "started", "still starting", "failed"]),
      failure: Schema.optional(Schema.String),
      failureNoticeQueued: Schema.optional(Schema.Literal(true)),
    }),
  ),
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  /** Set once, when the chat was started with Auto. */
  autoModel: Schema.optional(ThreadAutoModel),
  /** An agent's inline notice already shows this choice before the next run. */
  agentSelectionAfterRunId: Schema.optional(Schema.NullOr(RunId)),
  /** When an agent made this choice. A message queued earlier runs on its own pick without replacing it. */
  agentSelectionAt: Schema.optional(Schema.DateTimeUtc),
  pendingAccountMove: Schema.optional(
    Schema.Struct({
      requestId: CommandId,
      sourceRunId: RunId,
      modelSelection: ModelSelection,
      accountName: Schema.String,
      requestedAtMs: NonNegativeInt,
      waitingForCommand: Schema.Boolean,
      /** The shell exited and its provider still owns the buffered wake turn. */
      waitingForAgentWake: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /** An isolated launch has no checkout yet. A missing path must not fall back to the project. */
  worktreePending: Schema.optional(Schema.Literal(true)),
  /** Pull request the user linked to this thread (#8160); optional so
      pre-linking servers still decode. */
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  /** Pull request discovered from the thread's current branch. */
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Messages the user pinned, oldest pin first. */
  pinnedMessages: Schema.optional(Schema.Array(ThreadPinnedMessage)),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
  movedFrom: Schema.optional(ThreadMovedFrom),
  movedTo: Schema.optional(ThreadMovedTo),
  accountTipDismissed: Schema.optionalKey(Schema.Literal(true)),
  moveImport: Schema.optional(MovedChatImportState),
  lineage: OrchestrationV2AppThreadLineage,
  forkedFrom: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
      Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
      Schema.Struct({
        type: Schema.Literal("provider_thread"),
        providerThreadId: ProviderThreadId,
        providerTurnId: Schema.optional(ProviderTurnId),
      }),
    ]),
  ),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  archivedAt: Schema.NullOr(Schema.DateTimeUtc),
  settledOverride: SettledOverride.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  settledAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** A manual wake, or leaving the archive, restarts inactivity without changing the sidebar's sort position. */
  lastSnoozeWakeAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  /** The most recent automatic waits, even after their recovery is cleared. */
  delegatedLimitWaits: Schema.optional(
    Schema.Array(Schema.Struct({ runId: RunId, armedAtMs: Schema.Number })),
  ),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** The user muted this chat: neither it nor its subagents alert on any device. */
  notificationsMuted: Schema.optionalKey(Schema.Boolean),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  // Fractional-index slot in the user-arranged pinned order. Optional so
  // payloads from pre-reorder servers still decode.
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Fractional-index slot in the user-arranged active order. */
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
  toolOverrides: Schema.optional(ThreadToolOverrides),
  lastVisitedAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  titleRegenerationFailure: Schema.optional(TitleRegenerationFailure),
  /** A generated title may change while a person edits the name. A hand-written one may not. */
  titleGenerated: Schema.optional(Schema.Literal(true)),
  /** In-flight title regeneration marker; cleared when a new title lands. */
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtc,
      }),
    ),
  ),
  /** Latest accepted rollback. Only its failure is recorded in `rollbackFailure`. */
  rollbackRequestId: Schema.optional(CommandId),
  /** Latest rollback that failed after every retry; cleared when the next rollback starts. */
  rollbackFailure: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        message: TrimmedNonEmptyString,
      }),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2AppThread = typeof OrchestrationV2AppThread.Type;

/**
 * A subagent the provider spawned on its own (Claude's Agent tool, Codex or
 * Cursor native subagents). The provider owns its conversation, so it cannot
 * take messages; T3 delegate_task children (`creationSource: "mcp"`) can.
 */
export function isProviderNativeSubagentThread(
  thread: Pick<OrchestrationV2AppThread, "lineage" | "creationSource">,
): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

export const OrchestrationV2RunStatus = Schema.Literals([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
export type OrchestrationV2RunStatus = typeof OrchestrationV2RunStatus.Type;

/** The parent of each thread that is a subagent of a chat on the same computer. */
export function subagentParents(
  threads: ReadonlyArray<Pick<OrchestrationV2AppThread, "id" | "lineage">>,
): Record<string, ThreadId> {
  return Object.fromEntries(
    threads.flatMap(({ id, lineage }) =>
      lineage.relationshipToParent === "subagent" &&
      lineage.parentThreadId !== null &&
      lineage.parentEnvironmentId === undefined
        ? [[id, lineage.parentThreadId]]
        : [],
    ),
  );
}

export function isTerminalRunStatus(status: OrchestrationV2RunStatus) {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

export const OrchestrationV2DelegatedCompletionTaskDeliveryState = Schema.Literals([
  "pending",
  "claimed",
  "acknowledged",
  "delivered",
  "disposed",
]);
export type OrchestrationV2DelegatedCompletionTaskDeliveryState =
  typeof OrchestrationV2DelegatedCompletionTaskDeliveryState.Type;

export const OrchestrationV2DelegatedCompletionTaskDelivery = Schema.Struct({
  state: OrchestrationV2DelegatedCompletionTaskDeliveryState,
  observedByRunId: Schema.NullOr(RunId),
  /** Carry an undelivered result on the next turn without starting a wake. */
  withNextTurn: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2DelegatedCompletionTaskDelivery =
  typeof OrchestrationV2DelegatedCompletionTaskDelivery.Type;

export const OrchestrationV2DelegatedCompletionDelivery = Schema.Struct({
  generation: PositiveInt,
  messageId: MessageId,
  taskIds: Schema.Array(NodeId),
});
export type OrchestrationV2DelegatedCompletionDelivery =
  typeof OrchestrationV2DelegatedCompletionDelivery.Type;

export const OrchestrationV2DelegatedCompletionCohort = Schema.Struct({
  disposition: Schema.Literals(["open", "stopped", "disposed"]),
  nextGeneration: PositiveInt,
  delivery: Schema.NullOr(OrchestrationV2DelegatedCompletionDelivery),
});
export type OrchestrationV2DelegatedCompletionCohort =
  typeof OrchestrationV2DelegatedCompletionCohort.Type;

/** Background work that restart recovery cancelled; the next provider turn is told once. */
export const OrchestrationV2RestartCancelledBackgroundWork = Schema.Struct({
  kind: Schema.Literals(["subagent", "shell", "monitor", "task"]),
  label: TrimmedNonEmptyString,
  /** Preserve the reason if the work is reported on a later user turn. */
  providerExited: Schema.optional(Schema.Literal(true)),
  /** Stable identity (turn item or provider task id) so same-named work is not merged. */
  id: Schema.optional(TrimmedNonEmptyString),
  /**
   * A shell whose exit would have woken the agent (Claude Code reports every
   * background command's end), so losing it in a restart wakes the turn too.
   */
  wakesAgent: Schema.optional(Schema.Boolean),
  /** How long it had run, when the restart was a clean one. */
  ranSeconds: Schema.optional(NonNegativeInt),
  /** Not cancelled: it goes on as this durable job, whose end wakes the agent. */
  monitorId: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2RestartCancelledBackgroundWork =
  typeof OrchestrationV2RestartCancelledBackgroundWork.Type;

/** Replaces a run's recorded restart-cancelled work without touching its lifecycle. */
export const OrchestrationV2RunBackgroundWorkCancelled = Schema.Struct({
  runId: RunId,
  restartCancelledBackgroundWork: Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
});
export type OrchestrationV2RunBackgroundWorkCancelled =
  typeof OrchestrationV2RunBackgroundWorkCancelled.Type;

export const OrchestrationV2ThreadLaunchWorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: TrimmedNonEmptyString,
    branch: Schema.optional(TrimmedNonEmptyString),
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
]);
export type OrchestrationV2ThreadLaunchWorkspaceStrategy =
  typeof OrchestrationV2ThreadLaunchWorkspaceStrategy.Type;

/** Server-prepared workspaces may select a repository after delegation validates it. */
export const OrchestrationV2WorkspacePreparation = Schema.Union([
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[0],
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[1],
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: TrimmedNonEmptyString,
    baseBranch: Schema.optional(TrimmedNonEmptyString),
    sourcePath: Schema.optional(TrimmedNonEmptyString),
    parentSnapshot: Schema.optional(TrimmedNonEmptyString),
    branch: Schema.optional(TrimmedNonEmptyString),
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
]);
export type OrchestrationV2WorkspacePreparation = typeof OrchestrationV2WorkspacePreparation.Type;

/** Failure code on the error item a failed workspace preparation leaves. */
export const ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE = "workspace_preparation_failed";

/** Bounded server-owned recovery of a terminal transient provider failure. */
export const MAX_AUTOMATIC_PROVIDER_RETRIES = 5;
export const OrchestrationV2AutomaticProviderRetry = Schema.Struct({
  networkDeadline: Schema.optional(IsoDateTime),
  attempt: PositiveInt,
  status: Schema.Literals(["scheduled", "started", "cancelled", "exhausted"]),
  scheduledAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationV2AutomaticProviderRetry =
  typeof OrchestrationV2AutomaticProviderRetry.Type;

export const OrchestrationV2Run = Schema.Struct({
  /** The run was cancelled by storage maintenance or a restart; its queued input stays in history. */
  retainQueuedMessage: Schema.optionalKey(Schema.Literal(true)),
  id: RunId,
  threadId: ThreadId,
  ordinal: PositiveInt,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  userMessageId: MessageId,
  rootNodeId: Schema.NullOr(NodeId),
  activeAttemptId: Schema.NullOr(RunAttemptId),
  status: OrchestrationV2RunStatus,
  queuePosition: Schema.optional(Schema.NullOr(PositiveInt)),
  queueHeld: Schema.optional(Schema.Boolean),
  /** Older held rows have no reason. Only explicit resume and the legacy retry path release those. */
  queueHoldReason: Schema.optional(
    Schema.Union([
      // A client from before automatic release sees a safe manual hold.
      Schema.Struct({
        // EventStore validates both the encoded row and its decoded event.
        kind: Schema.Union([
          Schema.Literal("manual").transform("background_work"),
          Schema.Literal("background_work"),
        ]),
        providerSessionId: ProviderSessionId,
      }),
      Schema.Struct({ kind: Schema.Literal("manual") }),
      Schema.Struct({ kind: Schema.Literal("failure"), sourceRunId: RunId }),
      Schema.Struct({
        kind: Schema.Literal("restart"),
        sourceRunId: RunId,
        worktreePath: Schema.NullOr(Schema.String),
        requiresWorktree: Schema.Boolean,
      }),
    ]),
  ),
  /** The sender asked for a separate turn that later auto sends can steer past. */
  explicitQueue: Schema.optionalKey(Schema.Literal(true)),
  /** The user asked to interrupt the active turn and deliver this queued run first. */
  sendNext: Schema.optionalKey(Schema.Literal(true)),
  /** A user follow-up waiting to steer this run when its provider turn starts. */
  steerWhenLiveRunId: Schema.optional(RunId),
  requestedAt: Schema.DateTimeUtc,
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  checkpointId: Schema.NullOr(CheckpointId),
  contextHandoffId: Schema.NullOr(ContextHandoffId),
  /** Auto-resume was on when this run hit its limit, even if the server missed the reset. */
  autoResumeAtLimit: Schema.optionalKey(Schema.Literal(true)),
  automaticProviderRetry: Schema.optional(OrchestrationV2AutomaticProviderRetry),
  providerRetryContinuationOfRunId: Schema.optional(RunId),
  delegatedLimitContinuationOfRunId: Schema.optional(RunId),
  /** Links server-generated restart continuations to the interrupted run. */
  restartContinuationOfRunId: Schema.optional(RunId),
  /** A manual Resume that re-sends a previously dropped user prompt. */
  promptRecoveryOfRunId: Schema.optional(RunId),
  /** An automatic retry whose own prompt repeats what that earlier run asked. */
  carriesRequestOfRunId: Schema.optional(RunId),
  /** A user-requested account continuation, including a move back to the original instance. */
  accountMoveContinuation: Schema.optional(Schema.Literal(true)),
  /** The delegated task this run answers, including a follow-up in an existing child thread. */
  delegatedTaskId: Schema.optional(NodeId),
  /** Outstanding child results included in this run's provider input. */
  carriedTaskIds: Schema.optional(Schema.Array(NodeId)),
  /** Of these, the tasks still stopping when the prompt was prepared. Their results can arrive later. */
  carriedStopTaskIds: Schema.optional(Schema.Array(NodeId)),
  /**
   * Wakes and continuations keep the start of the work they carry on.
   * Read it through orchestrationV2RunWorkStartedAt.
   */
  workStartedAt: Schema.optional(Schema.DateTimeUtc),
  /**
   * Set by restart recovery on the thread's latest started run. Delivered to
   * the provider with the first later run that reaches a provider turn.
   */
  restartCancelledBackgroundWork: Schema.optional(
    Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
  ),
  sourcePlanRef: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      planId: PlanId,
    }),
  ),
  delegatedCompletion: Schema.optional(OrchestrationV2DelegatedCompletionCohort),
  /** How a launch prepares this run's workspace; prepared-run.retry repeats it. */
  workspacePreparation: Schema.optional(OrchestrationV2WorkspacePreparation),
  credentialRecovery: Schema.optionalKey(ProviderCredentialRecovery),
});
export type OrchestrationV2Run = typeof OrchestrationV2Run.Type;

/**
 * When the work a run belongs to started. A wake does not start new work, so
 * working timers count from the prompt that did, not from the latest wake.
 */
export function orchestrationV2RunWorkStartedAt(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationV2Run["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

export const OrchestrationV2RunAttempt = Schema.Struct({
  id: RunAttemptId,
  /** Explicit false fences retry preparation from a provider request. Missing/true is uncertain after process loss. */
  providerStartRequested: Schema.optional(Schema.Boolean),
  // Provider-thread rows can be reused after recovery; retain the native input destination.
  nativeThreadId: Schema.optional(Schema.String),
  runId: RunId,
  attemptOrdinal: PositiveInt,
  rootNodeId: NodeId,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: ProviderThreadId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  reason: Schema.Literals(["initial", "steering_restart", "retry", "provider_recovery"]),
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "superseded",
  ]),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2RunAttempt = typeof OrchestrationV2RunAttempt.Type;

export const OrchestrationV2ExecutionNode = Schema.Struct({
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: Schema.NullOr(NodeId),
  rootNodeId: NodeId,
  kind: Schema.Literals([
    "root_turn",
    "assistant_message",
    "reasoning",
    "plan",
    "todo_list",
    "tool_call",
    "approval_request",
    "user_input_request",
    "subagent",
    "hook",
    "system",
  ]),
  status: Schema.Literals([
    "idle",
    "pending",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ]),
  countsForRun: Schema.Boolean,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
  runtimeRequestId: Schema.NullOr(RuntimeRequestId),
  checkpointScopeId: Schema.NullOr(CheckpointScopeId),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ExecutionNode = typeof OrchestrationV2ExecutionNode.Type;

/**
 * One entry of a dynamic workflow's phase plan. The plan grows while the run
 * executes: a phase a script only reaches at runtime joins the list when it
 * starts, so a client must treat the list as append-only rather than as a
 * fixed arc declared up front.
 */
export const OrchestrationV2WorkflowPhase = Schema.Struct({
  index: NonNegativeInt,
  title: TrimmedNonEmptyString,
});
export type OrchestrationV2WorkflowPhase = typeof OrchestrationV2WorkflowPhase.Type;

/**
 * One agent inside a workflow run. Timestamps are epoch milliseconds rather
 * than `DateTimeUtc` because only the top-level entity fields are remapped for
 * the JSON wire shape (see `OrchestrationV2SubagentJson`), so a nested
 * `DateTimeUtc` would never be encoded.
 */
export const OrchestrationV2WorkflowAgent = Schema.Struct({
  /** Spawn ordinal within the run. Stable identity: an agent keeps it across updates. */
  index: NonNegativeInt,
  label: TrimmedNonEmptyString,
  /**
   * Provider-assigned id, absent until the agent actually starts. Names the
   * member's transcript file inside the run's transcript directory.
   */
  agentId: Schema.optional(TrimmedNonEmptyString),
  /** The member's own thread, so the UI can open it like any subagent's. */
  childThreadId: Schema.optional(ThreadId),
  state: Schema.Literals(["queued", "running", "completed", "failed"]),
  phaseIndex: Schema.optional(NonNegativeInt),
  phaseTitle: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  /** Retry counter; > 1 means the agent was restarted after a provider error. */
  attempt: Schema.optional(NonNegativeInt),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
  queuedAt: Schema.optional(NonNegativeInt),
  startedAt: Schema.optional(NonNegativeInt),
  /**
   * Prompt and result excerpts. A workflow member's whole conversation is one
   * prompt and one answer, so together these are its transcript as far as the
   * provider exposes it — both are capped by the CLI at a few hundred
   * characters.
   */
  prompt: Schema.optional(Schema.NonEmptyString),
  result: Schema.optional(Schema.NonEmptyString),
});
export type OrchestrationV2WorkflowAgent = typeof OrchestrationV2WorkflowAgent.Type;

/**
 * Filesystem handles the provider reports when a run launches. The transcript
 * directory is what makes a member's full answer readable: the progress
 * snapshot only carries a capped excerpt, so the server reads the member's
 * transcript from here to fill its thread.
 */
export const OrchestrationV2WorkflowRunHandles = Schema.Struct({
  runId: Schema.optional(TrimmedNonEmptyString),
  transcriptDir: Schema.optional(TrimmedNonEmptyString),
  scriptPath: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2WorkflowRunHandles = typeof OrchestrationV2WorkflowRunHandles.Type;

/**
 * Workflow-run shape carried by the coordinator subagent. The snapshot is the
 * provider's own replace-in-full view of the run; members are additionally
 * projected as subagents in their own right.
 */
export const OrchestrationV2SubagentWorkflow = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString),
  runHandles: Schema.optional(OrchestrationV2WorkflowRunHandles),
  phases: Schema.Array(OrchestrationV2WorkflowPhase),
  agents: Schema.Array(OrchestrationV2WorkflowAgent),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2SubagentWorkflow = typeof OrchestrationV2SubagentWorkflow.Type;

/**
 * Wire-only. Set for clients that opted in with `acceptDedupedBodies` or `dedupeBodies=1` when the
 * marked field was blanked because the client already holds the same value: in the record it
 * received earlier on the same response or stream. Restore with
 * `@t3tools/shared/orchestrationV2DedupedBodies` before use; never store or forward a marked
 * value. Clients that opted in restore only these fields, so blanking another field needs a new
 * opt-in.
 */
const DedupedBodyMarker = Schema.optionalKey(Schema.Literal(true));

// Display activity after a delegated task has published its result. The task's
// own status/result remain the delivery and grading record. Epoch times keep
// this optional JSON snapshot identical in storage and on the wire.
/**
 * On a `system_notice`: these tasks moved to another chat (Take over subagents). Clients
 * drop their cards from this chat; no event removes a row from a projection.
 */
export const OrchestrationV2MovedSubagents = Schema.Struct({
  threadId: ThreadId,
  taskIds: Schema.Array(NodeId),
});
export type OrchestrationV2MovedSubagents = typeof OrchestrationV2MovedSubagents.Type;

const SubagentChildActivity = Schema.Struct({
  runId: RunId,
  status: Schema.Literals(["running", "completed", "failed", "cancelled", "interrupted"]),
  startedAt: Schema.Number,
  completedAt: Schema.NullOr(Schema.Number),
  result: Schema.NullOr(Schema.String),
});

/**
 * What the app recorded a finished subagent doing, from its turn items and Git, never its own
 * words. Empty and zero fields are left out.
 */
export const OrchestrationV2SubagentSeen = Schema.Struct({
  commands: Schema.optional(Schema.Int),
  failed: Schema.optional(Schema.Int),
  /** Up to 3 failing command lines, each cut to about 80 characters. */
  failing: Schema.optional(Schema.Array(Schema.String)),
  /** The last test or typecheck command; `passed` only when the exit code was its own (no pipe). */
  check: Schema.optional(
    Schema.Struct({ command: Schema.String, passed: Schema.optional(Schema.Boolean) }),
  ),
  files: Schema.optional(Schema.Int),
  /** Short ids of up to 5 commits made in its checkout while it ran. */
  commits: Schema.optional(Schema.Array(Schema.String)),
  seconds: Schema.optional(Schema.Int),
});
export type OrchestrationV2SubagentSeen = typeof OrchestrationV2SubagentSeen.Type;

/** The kind of work a lead asked a subagent for. Data for model rankings, never text in the brief. */
export const OrchestrationV2SubagentRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
]);
export type OrchestrationV2SubagentRole = typeof OrchestrationV2SubagentRole.Type;

export const OrchestrationV2Subagent = Schema.Struct({
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: NodeId,
  origin: Schema.Literals(["provider_native", "app_owned"]),
  createdBy: OrchestrationV2Actor,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  childThreadId: Schema.NullOr(ThreadId),
  remote: Schema.optional(Schema.Struct({ environmentId: EnvironmentId })),
  nativeTaskRef: Schema.NullOr(OrchestrationV2ProviderRef),
  prompt: Schema.String,
  /** Absent on plain tasks and on records from before the role left the brief. */
  role: Schema.optional(OrchestrationV2SubagentRole),
  title: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  modelSelection: Schema.optional(ModelSelection),
  /** Set when Auto picked its model. */
  autoModel: Schema.optional(ThreadAutoModel),
  /** A provider's own subagent kind, when it has one (agy's "image-generator"). */
  nativeType: Schema.optional(TrimmedNonEmptyString),
  /** Absolute paths of the pictures the subagent made, in the order it made them. */
  imagePaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  // Parent-wake policy for app-owned tasks: "always" offers a continuation on
  // every terminal (async delegations; queue_after_active sequences it behind
  // a live parent run), "settled_only" offers only when the parent has no
  // live run (wait-mode delegations, whose result returns through the
  // blocking tool call). Absent on legacy records; treated as settled_only.
  completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
  /** A cockpit stop publishes a cancelled result through normal task completion. */
  cancellationRequested: Schema.optional(Schema.Boolean),
  completionDelivery: Schema.optional(OrchestrationV2DelegatedCompletionTaskDelivery),
  childActivity: Schema.optional(SubagentChildActivity),
  usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
  status: Schema.Literals([
    "idle",
    "pending",
    "running",
    "waiting",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  progress: Schema.optional(Schema.String),
  /** Present only on a workflow coordinator task; absent on ordinary subagents. */
  workflow: Schema.optional(OrchestrationV2SubagentWorkflow),
  result: Schema.NullOr(Schema.String),
  /** Set once when an app-owned task finishes. */
  seen: Schema.optional(OrchestrationV2SubagentSeen),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  updatedAt: Schema.DateTimeUtc,
  /** Same as this subagent's previous record on this stream: its snapshot or `subagent.updated`. */
  promptOmitted: DedupedBodyMarker,
  resultOmitted: DedupedBodyMarker,
});
export type OrchestrationV2Subagent = typeof OrchestrationV2Subagent.Type;

/** Idle work is resumable, but does not keep a turn or its subscription alive. */
export function isOrchestrationV2WorkActive(
  status: OrchestrationV2ExecutionNode["status"],
): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export const OrchestrationV2CheckpointScope = Schema.Struct({
  id: CheckpointScopeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  parentScopeId: Schema.NullOr(CheckpointScopeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  kind: Schema.Literals(["root_run", "subagent", "tool", "provider_thread", "manual"]),
  ordinalWithinParent: NonNegativeInt,
  advancesAppRunCount: Schema.Boolean,
  cwd: TrimmedNonEmptyString,
  createdAt: Schema.DateTimeUtc,
});
export type OrchestrationV2CheckpointScope = typeof OrchestrationV2CheckpointScope.Type;

export const OrchestrationV2ProviderSession = Schema.Struct({
  id: ProviderSessionId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  status: Schema.Literals(["starting", "ready", "running", "waiting", "stopped", "error"]),
  cwd: TrimmedNonEmptyString,
  model: Schema.NullOr(TrimmedNonEmptyString),
  capabilities: OrchestrationV2ProviderCapabilities,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  lastError: Schema.NullOr(Schema.String),
});
export type OrchestrationV2ProviderSession = typeof OrchestrationV2ProviderSession.Type;

export const OrchestrationV2ProviderSessionDetached = Schema.Struct({
  providerSessionId: ProviderSessionId,
  detachedAt: Schema.DateTimeUtc,
  reason: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderSessionDetached =
  typeof OrchestrationV2ProviderSessionDetached.Type;

/** The literal `kind` a union member is stored and sent with. */
function encodedKind(member: Schema.Top): string {
  const encoded = SchemaAST.toEncoded(member.ast);
  const kind = SchemaAST.isObjects(encoded)
    ? encoded.propertySignatures.find((property) => property.name === "kind")?.type
    : undefined;
  if (kind !== undefined && SchemaAST.isLiteral(kind) && typeof kind.literal === "string") {
    return kind.literal;
  }
  throw new Error("Each member of a kind union needs a literal string `kind`.");
}

/**
 * A union tagged by `kind` that tolerates kinds this build does not know.
 * After the known members comes a decode-only arm: an object with an unknown
 * `kind`, or none, decodes through `fallback` to a known member instead of
 * failing, so a newer server can add kinds without breaking older clients and
 * rows written before a kind existed still load. `unknown` builds that arm's
 * input around the given `kind` field. A known kind whose fields do not decode
 * still fails. Kinds are the encoded ones, which a member may rename on decode.
 * The arm never encodes; values always match a known member first.
 */
function kindUnionWithFallback<
  const Members extends ReadonlyArray<Schema.Top & { readonly Encoded: { readonly kind: string } }>,
  Unknown extends Schema.Top,
>(
  members: Members,
  unknown: (kind: Schema.optional<Schema.String>) => Unknown,
  fallback: (value: Unknown["Type"]) => Schema.Union<Members>["Encoded"],
) {
  const knownKinds: ReadonlySet<string> = new Set(members.map(encodedKind));
  const unknownKind = unknown(
    Schema.optional(
      Schema.String.check(
        Schema.makeFilter(
          (kind: string) => !knownKinds.has(kind) || "A known kind must decode in full.",
        ),
      ),
    ),
  ).pipe(
    Schema.decodeTo(Schema.Union(members), {
      decode: SchemaGetter.transform(fallback),
      encode: SchemaGetter.forbidden(() => "Unknown kinds are decode-only."),
    }),
  );
  // Members are tried in order, so the fallback must come last.
  return Schema.Union([...members, unknownKind]);
}

const PendingBackgroundTaskFields = {
  taskId: TrimmedNonEmptyString,
  /** Native subagent waiting for this task. */
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  /** The run that introduced this task, when reported during a turn. */
  runId: Schema.optional(RunId),
  /** The work's name: a subagent's title, a command's description, a monitor's. */
  description: Schema.optional(TrimmedNonEmptyString),
};

/**
 * Provider-owned background work that can outlive the root turn (for example a
 * Claude background Bash task). Associated with the provider thread so shared
 * runtimes cannot make an unrelated app thread look busy. Adapters pick the
 * kind; `background_task` is work they cannot name. Rosters persisted before
 * kinds existed carry no `kind` and load as `background_task`.
 */
export const OrchestrationV2PendingBackgroundTask = kindUnionWithFallback(
  [
    Schema.Struct({
      ...PendingBackgroundTaskFields,
      kind: Schema.Literal("subagent"),
      /** The subagent's own thread, when it has one. */
      childThreadId: Schema.optional(ThreadId),
      /** The computer to check before showing a remote child's last status as live. */
      remoteEnvironmentId: Schema.optional(EnvironmentId),
      startedAt: Schema.optional(IsoDateTime),
      usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
      /** Successfully completed siblings from this launch, counted on one waiting member only. */
      finishedSiblingCount: Schema.optional(NonNegativeInt),
      failedSiblingCount: Schema.optional(NonNegativeInt),
      /** Cancelled or interrupted. An idle child can resume and is not counted here. */
      stoppedSiblingCount: Schema.optional(NonNegativeInt),
      /** A held queued message, actionable from the parent chat. */
      held: Schema.optional(Schema.Struct({ runId: RunId, since: IsoDateTime })),
    }),
    Schema.Struct({
      ...PendingBackgroundTaskFields,
      kind: Schema.Literal("command"),
      /** The provider resumes the agent when this command ends. */
      wakesAgent: Schema.optional(Schema.Literal(true)),
    }),
    Schema.Struct({
      ...PendingBackgroundTaskFields,
      kind: Schema.Literal("monitor"),
      lastEventAt: Schema.optional(IsoDateTime),
      lastEventSummary: Schema.optional(TrimmedNonEmptyString),
    }),
    Schema.Struct({
      ...PendingBackgroundTaskFields,
      kind: Schema.Literal("background_task"),
      /** The scheduled wake of a one-shot timer, rendered in the client's time zone. */
      wakeAt: Schema.optional(IsoDateTime),
    }),
  ],
  (kind) => Schema.Struct({ ...PendingBackgroundTaskFields, kind }),
  ({ taskId, runId, parentTaskId, description }) => ({
    taskId,
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    ...(runId === undefined ? {} : { runId }),
    ...(description === undefined ? {} : { description }),
    kind: "background_task",
  }),
);
export type OrchestrationV2PendingBackgroundTask = typeof OrchestrationV2PendingBackgroundTask.Type;

/** Provider and adapter metadata that should not overwrite the app thread's title. */
export const OrchestrationV2ProviderThreadNativeMetadata = Schema.Struct({
  claudeAttachmentBudget: Schema.optional(
    Schema.Struct({ bytesUsed: NonNegativeInt, pagesUsed: NonNegativeInt }),
  ),
  /** Provider-reported selection for display, separate from the app's saved preferences. */
  modelSelection: Schema.optional(ModelSelection),
  title: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Version 2 scopes provider-derived item ids by provider instance. */
  itemIdentityVersion: Schema.optional(Schema.Literal(2)),
  /** Codex deduplicates additional context in memory; this survives its restart. */
  codexAdditionalContextDigest: Schema.optional(TrimmedNonEmptyString),
  /** The next accepted prompt can point Codex back to the full chat. */
  codexHistoryCondensed: Schema.optional(Schema.Literal(true)),
  /** ACP rejected this specific conversation's history. A broken transport alone is resumable. */
  invalidatedAcpSessionId: Schema.optional(TrimmedNonEmptyString),
  /** Base64 bytes sent as inline media to this native ACP session, including steers. */
  acpInlineMedia: Schema.optional(
    Schema.Struct({ sessionId: TrimmedNonEmptyString, bytes: NonNegativeInt }),
  ),
  /** ACP instruction blocks the native session already holds; survives runtime restarts. */
  acpInstructions: Schema.optional(
    Schema.Struct({
      sessionId: TrimmedNonEmptyString,
      /** Digest per delivered block ("" for an empty block); absent when none were delivered. */
      blocks: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      /** Context was compacted after delivery, so the next prompt resends every block. */
      compacted: Schema.optional(Schema.Literal(true)),
      deliveredAt: Schema.optional(IsoDateTime),
      /** Settled turns since a trusted context reading or a full delivery; 20 owes a full resend. */
      promptsWithoutReading: Schema.optional(NonNegativeInt),
    }),
  ),
  /** The instruction text a Muse session already holds; survives runtime restarts. */
  museInstructions: Schema.optional(
    Schema.Struct({
      sessionId: TrimmedNonEmptyString,
      /** Digest of the delivered text; absent when none was delivered. */
      digest: Schema.optional(Schema.String),
      /** Digest of the delivered text without the bot block, so a bot's memory edit is not a change. */
      rulesDigest: Schema.optional(Schema.String),
      /** Context was compacted after delivery, so the next prompt resends it. */
      compacted: Schema.optional(Schema.Literal(true)),
      deliveredAt: Schema.optional(IsoDateTime),
    }),
  ),
  /** The folder a Muse session's last prompt named, where a goal goes on working. */
  museFolder: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderThreadNativeMetadata =
  typeof OrchestrationV2ProviderThreadNativeMetadata.Type;

export const OrchestrationV2ProviderGoalStatus = Schema.Literals([
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
]);
export type OrchestrationV2ProviderGoalStatus = typeof OrchestrationV2ProviderGoalStatus.Type;

/**
 * A provider-native goal set with `/goal` (Codex, Claude, Grok, OpenCode 2, Step
 * Code, Muse and Qwen Code). The provider keeps working until it judges the objective met and
 * owns this state; T3 mirrors the latest native report. Usage fields are
 * provider-specific.
 */
export const OrchestrationV2ProviderGoal = Schema.Struct({
  objective: TrimmedNonEmptyString,
  status: OrchestrationV2ProviderGoalStatus,
  /** Codex, Grok, Step Code and Qwen Code accounting for the goal across its turns. */
  tokensUsed: Schema.optional(NonNegativeInt),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  timeUsedSeconds: Schema.optional(NonNegativeInt),
  /** Claude and OpenCode: evaluator checks that found the goal unmet, and the latest reason. */
  checks: Schema.optional(NonNegativeInt),
  lastCheck: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderGoal = typeof OrchestrationV2ProviderGoal.Type;

export const OrchestrationV2ProviderThread = Schema.Struct({
  id: ProviderThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerSessionId: Schema.NullOr(ProviderSessionId),
  appThreadId: Schema.NullOr(ThreadId),
  ownerNodeId: Schema.NullOr(NodeId),
  nativeThreadRef: Schema.NullOr(OrchestrationV2ProviderRef),
  nativeConversationHeadRef: Schema.NullOr(OrchestrationV2ProviderRef),
  status: Schema.Literals(["not_loaded", "idle", "active", "archived", "closed", "error"]),
  firstRunOrdinal: Schema.NullOr(PositiveInt),
  lastRunOrdinal: Schema.NullOr(PositiveInt),
  handoffIds: Schema.Array(ContextHandoffId),
  forkedFrom: Schema.NullOr(
    Schema.Struct({
      providerThreadId: ProviderThreadId,
      providerTurnId: Schema.optional(ProviderTurnId),
      checkpointId: Schema.optional(CheckpointId),
    }),
  ),
  // Optional Type so adapters can omit empty rosters; historical JSON decodes to [].
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationV2PendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * True while a provider keeps its prompt open across background tasks or
   * subagents after its initial reply ended (e.g. `agy acp` 1.5.15+).
   */
  waitingOnBackgroundWork: Schema.optional(Schema.Literal(true)),
  /** When this open prompt most recently entered its uninterrupted background wait. */
  backgroundWaitStartedAt: Schema.optional(IsoDateTime),
  contextUsage: Schema.optional(Schema.NullOr(ThreadTokenUsageSnapshot)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  nativeMetadata: Schema.optional(Schema.NullOr(OrchestrationV2ProviderThreadNativeMetadata)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Native goal on this provider thread; rows written before goals decode to null. */
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ProviderThread = typeof OrchestrationV2ProviderThread.Type;

export const OrchestrationV2HistoricalMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  /** A user-role prompt supplied by an agent, a schedule or a notification. */
  automatedPrompt: Schema.optionalKey(Schema.Literal(true)),
  text: Schema.String,
  runStatus: Schema.optional(Schema.String),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  itemId: TurnItemId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  status: Schema.String,
  kind: Schema.String,
  /** The text was cut to fit the handoff; the rest is read from the item. */
  shortened: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestrationV2HistoricalMessage = typeof OrchestrationV2HistoricalMessage.Type;

/** Which model wrote a handoff's brief. */
export const OrchestrationV2HandoffBriefSource = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
});
export type OrchestrationV2HandoffBriefSource = typeof OrchestrationV2HandoffBriefSource.Type;

export const OrchestrationV2ContextHandoff = Schema.Struct({
  id: ContextHandoffId,
  transferId: Schema.optional(Schema.NullOr(ContextTransferId)),
  /** The task that produced this result. Follow-ups can answer with identical text. */
  subagentTaskId: Schema.optionalKey(NodeId),
  threadId: ThreadId,
  targetRunId: RunId,
  fromProviderThreadIds: Schema.Array(ProviderThreadId),
  toProviderThreadId: ProviderThreadId,
  coveredRunOrdinals: Schema.Struct({
    from: PositiveInt,
    to: PositiveInt,
  }),
  strategy: Schema.Literals([
    "delta_since_target_last_seen",
    "fork_delta_summary",
    "full_thread_summary",
    "checkpoint_summary",
    "manual_context",
  ]),
  status: Schema.Literals(["pending", "ready", "failed", "superseded"]),
  summaryMessageId: Schema.NullOr(MessageId),
  summaryText: Schema.String,
  // Optional fields keep existing preview events and projections readable without a migration.
  history: Schema.optional(
    Schema.Struct({
      messages: Schema.Array(OrchestrationV2HistoricalMessage),
      coverage: Schema.String,
      omittedItems: NonNegativeInt,
      // IDs omitted during preparation, before the target's delivery budget is known.
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
      /** Files the covered runs changed, newest first, bounded. */
      changedFiles: Schema.optional(Schema.Array(Schema.String)),
      /** Background work the covered runs left running when the handoff was prepared. */
      pendingWork: Schema.optional(
        Schema.Array(Schema.Struct({ kind: Schema.String, label: Schema.String })),
      ),
    }),
  ),
  /**
   * The outgoing model's own account of the work, asked of its still-open session when the
   * selection moved. Recorded at delivery so a repeated delivery carries it again.
   * Clients receive it without the text.
   */
  brief: Schema.optional(
    Schema.Struct({ ...OrchestrationV2HandoffBriefSource.fields, text: Schema.String }),
  ),
  delivery: Schema.optional(
    Schema.Struct({
      nativeThreadId: Schema.String,
      status: Schema.Literals(["pending", "injected", "inline"]),
      itemIds: Schema.Array(TurnItemId),
      // Covered by recovery instructions, but not present in native model history.
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
    }),
  ),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
  createdByProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ContextHandoff = typeof OrchestrationV2ContextHandoff.Type;

/** Live context usage reported by the provider mid-turn (#8144). */
export const OrchestrationV2ProviderTurnTokenUsage = Schema.Struct({
  usedTokens: NonNegativeInt,
  maxTokens: Schema.optional(Schema.NullOr(NonNegativeInt)),
  inputTokens: Schema.optional(NonNegativeInt),
  cachedInputTokens: Schema.optional(NonNegativeInt),
  outputTokens: Schema.optional(NonNegativeInt),
  reasoningOutputTokens: Schema.optional(NonNegativeInt),
  /** The harness's active policy can reserve part of maxTokens for compaction. */
  compactsAutomatically: Schema.optional(Schema.Boolean),
  autoCompactThreshold: Schema.optional(PositiveInt),
  /** Prompt cache lifetime the provider wrote with this report. Clients treat
      the cache as cold once `updatedAt` is this old. */
  promptCacheTtlMs: Schema.optional(PositiveInt),
  /** ISO timestamp of the provider's report; string so wire encoding is stable. */
  updatedAt: Schema.String,
});
export type OrchestrationV2ProviderTurnTokenUsage =
  typeof OrchestrationV2ProviderTurnTokenUsage.Type;

/**
 * Output speed of a running or finished turn, from provider-reported output
 * tokens per model reply (one API response). `decode` times each reply from
 * its first observed output to its end; `end-to-end` times it from the request
 * and is used when a reply's first token was hidden (silent reasoning).
 * Clients show tok/s = outputTokens / (generatingMs / 1000). Built by
 * `@t3tools/shared/generationRate`.
 */
export const OrchestrationV2ProviderTurnGeneration = Schema.Struct({
  basis: Schema.Literals(["decode", "end-to-end"]),
  /** Output tokens of the replies in the rate. Short replies are left out. */
  outputTokens: NonNegativeInt,
  /** Summed reply windows of those replies, per `basis`. */
  generatingMs: NonNegativeInt,
  /** Every reply in the turn, including ones left out of the rate. */
  replies: NonNegativeInt,
  /** Output tokens of every reply in the turn. */
  totalOutputTokens: NonNegativeInt,
  /** The newest reply in the rate. */
  lastReply: Schema.optional(
    Schema.Struct({
      outputTokens: NonNegativeInt,
      generatingMs: NonNegativeInt,
      /** Request to first output, when both were observed. */
      firstTokenMs: Schema.optional(NonNegativeInt),
      endedAt: Schema.String,
    }),
  ),
  /** ISO timestamp of the newest reply end; string so wire encoding is stable. */
  updatedAt: Schema.String,
});
export type OrchestrationV2ProviderTurnGeneration =
  typeof OrchestrationV2ProviderTurnGeneration.Type;

export const OrchestrationV2ProviderTurn = Schema.Struct({
  id: ProviderTurnId,
  providerThreadId: ProviderThreadId,
  nodeId: NodeId,
  runAttemptId: Schema.NullOr(RunAttemptId),
  nativeTurnRef: Schema.NullOr(OrchestrationV2ProviderRef),
  /** The native session that held this turn, when a provider can move a thread between sessions. */
  nativeThreadRef: Schema.optional(OrchestrationV2ProviderRef),
  ordinal: PositiveInt,
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
  ]),
  /** This provider turn cannot accept native steering. */
  steeringUnavailable: Schema.optionalKey(Schema.Literal(true)),
  /** The provider interrupted this turn before recording its user message. */
  promptDropped: Schema.optionalKey(Schema.Literal(true)),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  tokenUsage: Schema.optional(OrchestrationV2ProviderTurnTokenUsage),
  turnTokenUsage: Schema.optional(TurnTokenUsage),
  generation: Schema.optional(OrchestrationV2ProviderTurnGeneration),
});
export type OrchestrationV2ProviderTurn = typeof OrchestrationV2ProviderTurn.Type;

/**
 * The provider turn a run attempt is on or ended with. A Codex goal keeps one
 * run open across several native turns, so an attempt's first turn is not
 * always its last.
 */
export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal">,
>(
  providerTurns: ReadonlyArray<Turn>,
  attemptId: RunAttemptId | null | undefined,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turn of providerTurns) {
    if (attemptId == null || turn.runAttemptId !== attemptId) continue;
    if (latest === undefined || turn.ordinal > latest.ordinal) latest = turn;
  }
  return latest;
}

/** A queued provider thread reserves a seat for the next run; it does not own the thread yet. */
export function isQueuedProviderThreadPlaceholder(
  providerThread: Pick<
    OrchestrationV2ProviderThread,
    "status" | "firstRunOrdinal" | "nativeThreadRef" | "providerSessionId"
  >,
): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

export const OrchestrationV2RuntimeRequest = Schema.Struct({
  id: RuntimeRequestId,
  nodeId: NodeId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeRequestRef: Schema.NullOr(OrchestrationV2ProviderRef),
  kind: Schema.Union([
    ProviderRequestKind,
    Schema.Literals(["dynamic_tool_call", "user_input", "auth_refresh"]),
  ]),
  status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
  responseCapability: Schema.Union([
    Schema.Struct({ type: Schema.Literal("live"), providerSessionId: ProviderSessionId }),
    Schema.Struct({ type: Schema.Literal("message") }),
    Schema.Struct({ type: Schema.Literal("not_resumable"), reason: Schema.String }),
  ]),
  createdAt: Schema.DateTimeUtc,
  resolvedAt: Schema.NullOr(Schema.DateTimeUtc),
  decision: Schema.optional(ProviderApprovalDecision),
  answers: Schema.optional(ProviderUserInputAnswers),
});
export type OrchestrationV2RuntimeRequest = typeof OrchestrationV2RuntimeRequest.Type;

/** A question that suspends a particular native turn until its response arrives. */
export function isLiveTurnQuestion(
  request: OrchestrationV2RuntimeRequest,
): request is OrchestrationV2RuntimeRequest & { readonly providerTurnId: ProviderTurnId } {
  return (
    request.kind === "user_input" &&
    request.status === "pending" &&
    request.responseCapability.type === "live" &&
    request.providerTurnId != null
  );
}

const SubagentNotificationSource = Schema.Struct({
  kind: Schema.Literal("subagent"),
  /** The subagent's own thread, when the notification reports one subagent. */
  childThreadId: Schema.optional(ThreadId),
});
const CommandNotificationSource = Schema.Struct({ kind: Schema.Literal("command") });

/**
 * What a notification reports on. Several pieces of work of one kind share
 * that kind; mixed or unnamed work is `background_task`.
 *
 * Sources are stored and sent in the shape clients before `subagent` and
 * `command` existed decode, since they reject a kind they do not know: a
 * command is `background_command`, and a subagent is `background_task` with
 * `work: "subagent"`, a field those clients ignore. Encoding picks the first
 * member that fits, so those come first. The plain `subagent` and `command`
 * members after them decode values that were already decoded once.
 */
export const OrchestrationV2NotificationSource = kindUnionWithFallback(
  [
    Schema.Struct({
      kind: Schema.Literal("delegated_task"),
      taskIds: Schema.Array(NodeId),
      /** The task's own thread, when the notification reports one task. */
      childThreadId: Schema.optional(ThreadId),
    }),
    Schema.Struct({
      kind: Schema.Literal("background_task"),
      work: Schema.Literal("subagent"),
      childThreadId: Schema.optional(ThreadId),
    }).pipe(
      Schema.decodeTo(Schema.toType(SubagentNotificationSource), {
        decode: SchemaGetter.transform(({ childThreadId }) =>
          childThreadId === undefined
            ? { kind: "subagent" as const }
            : { kind: "subagent" as const, childThreadId },
        ),
        encode: SchemaGetter.transform(({ childThreadId }) => ({
          kind: "background_task" as const,
          work: "subagent" as const,
          ...(childThreadId === undefined ? {} : { childThreadId }),
        })),
      }),
    ),
    Schema.Struct({ kind: Schema.Literal("background_command").transform("command") }),
    SubagentNotificationSource,
    CommandNotificationSource,
    Schema.Struct({ kind: Schema.Literal("monitor") }),
    Schema.Struct({ kind: Schema.Literal("background_task") }),
    /** SSHCode itself, such as a restart continuing an interrupted turn. */
    Schema.Struct({ kind: Schema.Literal("system") }),
  ],
  (kind) => Schema.Struct({ kind }),
  () => ({ kind: "background_task" }),
);
export type OrchestrationV2NotificationSource = typeof OrchestrationV2NotificationSource.Type;

// A notification records an observed event, not whether its payload has reached the agent.
// Provider delivery, wake policy, and agent-facing instructions belong to the backend.
export const OrchestrationV2Notification = Schema.Struct({
  source: OrchestrationV2NotificationSource,
  // Item status describes this timeline record; outcome describes the reported work.
  outcome: Schema.Literals(["completed", "failed", "cancelled", "updated", "unknown"]),
  summary: TrimmedNonEmptyString,
  detail: Schema.optional(Schema.String),
});
export type OrchestrationV2Notification = typeof OrchestrationV2Notification.Type;

/**
 * The sending chat of a message in a moved chat, when that chat is not on this computer. Rows show
 * its title; the agent reads the message as it did before the move.
 */
export const OrchestrationV2AwaySender = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optional(Schema.String),
});
export type OrchestrationV2AwaySender = typeof OrchestrationV2AwaySender.Type;

const threadSendFields = {
  /** The sending agent's thread in this environment. */
  senderThreadId: Schema.optional(ThreadId),
  /** Label for a sending agent from another environment when no local thread exists. */
  senderLabel: Schema.optional(Schema.String),
  linkedPeer: Schema.optional(ThreadLinkPeer),
  /** The sending agent's thread on another environment. */
  remoteSenderThreadId: Schema.optional(ThreadId),
  /** An independent thread's agent requested this run's result. */
  notifySenderOnCompletion: Schema.optional(Schema.Boolean),
};

export const OrchestrationV2ConversationMessage = Schema.Struct({
  notification: Schema.optional(OrchestrationV2Notification),
  ...OrchestrationV2CreationFields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  ...threadSendFields,
  awaySender: Schema.optional(OrchestrationV2AwaySender),
  id: MessageId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  streaming: Schema.Boolean,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  delegatedCompletion: Schema.optional(
    Schema.Struct({
      parentRunId: RunId,
      generation: PositiveInt,
      taskIds: Schema.Array(NodeId),
    }),
  ),
});
export type OrchestrationV2ConversationMessage = typeof OrchestrationV2ConversationMessage.Type;

export const OrchestrationV2PlanStep = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  status: Schema.Literals(["pending", "running", "completed"]),
  /** Durable server-owned boundary used to calculate elapsed time. */
  durationAnchorAt: Schema.optional(IsoDateTime),
  /** Elapsed time for a completed step. */
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2PlanStep = typeof OrchestrationV2PlanStep.Type;

export const OrchestrationV2UserInputQuestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  header: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  /** One reference picture shown above the options. */
  image: Schema.optional(UserInputImage),
  options: Schema.Array(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      description: TrimmedNonEmptyString,
      value: Schema.optional(Schema.String),
      image: Schema.optional(UserInputImage),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  /** Editable initial text. Answers preserve whitespace and allow an empty string when present. */
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
  /** Never answered on the user's behalf, however long it waits. */
  waitsForUser: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2UserInputQuestion = typeof OrchestrationV2UserInputQuestion.Type;

export interface OrchestrationV2ConditionalUserInputQuestion extends OrchestrationV2UserInputQuestion {
  readonly when?: string | undefined;
}

const WHEN_RECOMMENDED_SUFFIX = /\s*\(recommended\)\s*$/iu;

/**
 * The label a `when` condition names: trimmed, with a trailing `(Recommended)` suffix removed.
 * An option whose whole label is `(Recommended)` stays as written.
 */
export function normalizeUserInputWhenLabel(label: string): string {
  const trimmed = label.trim();
  const stripped = trimmed.replace(WHEN_RECOMMENDED_SUFFIX, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

/** True when the question's `when` (if set) names an option label of an earlier question. */
export function userInputWhenIsValid(
  questions: ReadonlyArray<{
    readonly options?: ReadonlyArray<{ readonly label: string }> | undefined;
    readonly when?: string | undefined;
  }>,
  index: number,
): boolean {
  const when = questions[index]?.when;
  if (when === undefined) return true;
  if (index === 0) return false;
  const wanted = normalizeUserInputWhenLabel(when);
  if (wanted.length === 0) return false;
  return questions
    .slice(0, index)
    .some((question) =>
      (question.options ?? []).some(
        (option) => normalizeUserInputWhenLabel(option.label) === wanted,
      ),
    );
}

/** Labels inferably chosen in an answer payload when explicit selection metadata is absent. */
export function inferUserInputSelectedOptionLabels(
  question: Pick<OrchestrationV2UserInputQuestion, "options">,
  answer: unknown,
): ReadonlyArray<string> {
  const values = Array.isArray(answer) ? answer : [answer];
  return values.flatMap((value) => {
    if (typeof value !== "string") return [];
    const normalized = normalizeUserInputWhenLabel(value);
    if (normalized.length === 0) return [];
    return question.options
      .filter(
        (option) =>
          (option.value ?? option.label) === value ||
          normalizeUserInputWhenLabel(option.label) === normalized,
      )
      .slice(0, 1)
      .map((option) => option.label);
  });
}

/** The pictures of the options an answer picked, by question id. Undefined when none. */
export function pickedUserInputImages(
  questions: ReadonlyArray<Pick<OrchestrationV2UserInputQuestion, "id" | "options">>,
  answers: Readonly<Record<string, unknown>>,
): Record<string, ReadonlyArray<UserInputImage>> | undefined {
  const entries = questions.flatMap((question) => {
    if (!question.options.some((option) => option.image !== undefined)) return [];
    const labels = new Set(inferUserInputSelectedOptionLabels(question, answers[question.id]));
    const images = question.options.flatMap((option) =>
      option.image !== undefined && labels.has(option.label) ? [option.image] : [],
    );
    return images.length > 0 ? [[question.id, images] as const] : [];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Questions as an agent reads them: each picture is its file name, since an
 * attachment id means nothing to a model and costs tokens.
 */
export function userInputQuestionsForAgent<
  Question extends Pick<OrchestrationV2UserInputQuestion, "image" | "options">,
>(questions: ReadonlyArray<Question>) {
  return questions.map(({ image, options, ...question }) => ({
    ...question,
    ...(image === undefined ? {} : { image: image.name }),
    options: options.map(({ image: optionImage, ...option }) => ({
      ...option,
      ...(optionImage === undefined ? {} : { image: optionImage.name }),
    })),
  }));
}

/** Questions visible given earlier picked option labels, evaluated in card order. */
export function shownUserInputQuestions<
  Question extends { readonly id: string; readonly when?: string | undefined },
>(
  questions: ReadonlyArray<Question>,
  selectedOptionLabelsByQuestionId: Readonly<Record<string, ReadonlyArray<string> | undefined>>,
): ReadonlyArray<Question> {
  const shown: Question[] = [];
  for (const question of questions) {
    const wanted =
      question.when === undefined ? undefined : normalizeUserInputWhenLabel(question.when);
    if (
      wanted === undefined ||
      (wanted.length > 0 &&
        shown.some((earlier) =>
          (selectedOptionLabelsByQuestionId[earlier.id] ?? []).some(
            (label) => normalizeUserInputWhenLabel(label) === wanted,
          ),
        ))
    ) {
      shown.push(question);
    }
  }
  return shown;
}

const OrchestrationV2PlanArtifactBaseFields = {
  id: PlanId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  status: Schema.Literals(["draft", "active", "completed", "superseded"]),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
} as const;

export const OrchestrationV2PlanArtifact = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2PlanArtifactBaseFields,
    kind: Schema.Literal("proposed_plan"),
    markdown: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2PlanArtifactBaseFields,
    kind: Schema.Literal("todo_list"),
    steps: Schema.Array(OrchestrationV2PlanStep),
    explanation: Schema.optional(Schema.String),
  }),
]);
export type OrchestrationV2PlanArtifact = typeof OrchestrationV2PlanArtifact.Type;

export const OrchestrationV2CheckpointFileSummary = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationV2CheckpointFileSummary = typeof OrchestrationV2CheckpointFileSummary.Type;

export const OrchestrationV2Checkpoint = Schema.Struct({
  id: CheckpointId,
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  parentCheckpointId: Schema.NullOr(CheckpointId),
  ordinalWithinScope: NonNegativeInt,
  appRunOrdinal: Schema.NullOr(PositiveInt),
  ref: CheckpointRef,
  status: Schema.Literals(["ready", "missing", "error", "stale"]),
  files: Schema.Array(OrchestrationV2CheckpointFileSummary),
  capturedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2Checkpoint = typeof OrchestrationV2Checkpoint.Type;

export const OrchestrationV2CheckpointRollbackRequest = Schema.Struct({
  scopeId: CheckpointScopeId,
  checkpointId: CheckpointId,
  requestedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2CheckpointRollbackRequest =
  typeof OrchestrationV2CheckpointRollbackRequest.Type;

export class OrchestrationV2CheckpointUnavailableError extends Schema.TaggedError<OrchestrationV2CheckpointUnavailableError>()(
  "OrchestrationV2CheckpointUnavailableError",
  {
    threadId: ThreadId,
    target: Schema.String,
  },
) {
  /** Shown to the person as it is; the fields name the thread and the target for logs. */
  override get message(): string {
    return "There is no saved point to go back to here. Nothing was changed.";
  }
}

export const OrchestrationV2TurnItemStatus = Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type OrchestrationV2TurnItemStatus = typeof OrchestrationV2TurnItemStatus.Type;

/** Owner-side file edits that came through a linked chat. */
const ThreadLinkedEdit = Schema.Struct({
  linkId: CommandId,
  editId: Schema.String,
  peer: Schema.String,
});

/** One structured file operation reported by a provider inside a file_change item. */
export const OrchestrationV2FileChangeDetail = Schema.Struct({
  operation: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  oldPath: Schema.optional(TrimmedNonEmptyString),
  fileType: Schema.optional(TrimmedNonEmptyString),
  mimeType: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2FileChangeDetail = typeof OrchestrationV2FileChangeDetail.Type;

export const OrchestrationV2ProviderFailureClass = Schema.Literals([
  "usage_limit",
  "billing_error",
  "subscription_error",
  "authentication_error",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type OrchestrationV2ProviderFailureClass = typeof OrchestrationV2ProviderFailureClass.Type;

const OrchestrationV2ProviderFailureMessage = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
);
const OrchestrationV2ProviderFailureCode = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const GoogleAccountVerificationUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(
    /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u,
  ),
);

/** The code of a row that only says a program is waited for. Nothing has failed. */
export const PROVIDER_WAIT_CODE = "provider_wait";
/** The code of a turn that a person's own act ended, such as restarting its agent. */
export const TURN_STOPPED_CODE = "turn_stopped";

/**
 * Transport-safe failure information suitable for persistence and display.
 * Producers must redact credentials before constructing this value. The
 * schema bounds every provider-controlled string as a second line of defense.
 */
export const OrchestrationV2ProviderFailure = Schema.Struct({
  class: OrchestrationV2ProviderFailureClass,
  message: OrchestrationV2ProviderFailureMessage,
  /** Plain-language explanation to display before opening the provider output. */
  summary: Schema.optionalKey(OrchestrationV2ProviderFailureMessage),
  code: Schema.NullOr(OrchestrationV2ProviderFailureCode),
  retryable: Schema.NullOr(Schema.Boolean),
  /** Reported reset time; absent when the provider cannot name one. */
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  verificationUrl: Schema.optionalKey(GoogleAccountVerificationUrl),
  /** A held GPU stopped this specific local model before the turn began. */
  // Model slot metadata (populated only by runtimes with local slot limits).
  /** The rejection applies to the model used in this turn. */
  usageLimitScope: Schema.optionalKey(Schema.Literal("model")),
  /** The provider's rejected usage-window ids, when it names them. */
  usageLimitWindowIds: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  ),
});
export type OrchestrationV2ProviderFailure = typeof OrchestrationV2ProviderFailure.Type;

/**
 * Provider-reported retry progress. Some providers expose all fields (Claude),
 * while others only expose `willRetry` and encode counters in display text
 * (Codex), so the protocol-specific values remain nullable.
 */
export const OrchestrationV2ProviderRetry = Schema.Struct({
  attempt: PositiveInt,
  maxAttempts: Schema.NullOr(PositiveInt),
  retryDelayMs: Schema.NullOr(NonNegativeInt),
});
export type OrchestrationV2ProviderRetry = typeof OrchestrationV2ProviderRetry.Type;

export const OrchestrationV2UserMessageInputIntent = Schema.Literals([
  "turn_start",
  "queued_turn",
  "steer",
  "promoted_queued_to_steer",
]);
export type OrchestrationV2UserMessageInputIntent =
  typeof OrchestrationV2UserMessageInputIntent.Type;

/** A same-harness model or effort change that took effect with this message. */
export const OrchestrationV2ModelSwitch = Schema.Struct({
  from: ModelSelection,
  to: ModelSelection,
});
export type OrchestrationV2ModelSwitch = typeof OrchestrationV2ModelSwitch.Type;

/**
 * Set by the adapter on a tool call that only waits: Codex's interruptible sleep (`until`) or its
 * wait for agents (`agents`, how many). Presentation only: lists show such a turn waiting.
 */
export const OrchestrationV2TurnItemWait = Schema.Struct({
  until: Schema.optional(IsoDateTime),
  agents: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2TurnItemWait = typeof OrchestrationV2TurnItemWait.Type;

/**
 * Set on a provider's subagent while the lead's call that launched it is still open, so the lead
 * waits on it (a Claude foreground Agent). Presentation only.
 */
const SubagentForeground = Schema.optional(Schema.Literal(true));

// The first tool event may precede its arguments. JSON drops an undefined input
// from the event log and snapshots, but later events must still replay.
const DynamicToolInput = Schema.Unknown.pipe(Schema.withDecodingDefault(Effect.succeed({})));

const OrchestrationV2TurnItemBaseFields = {
  toolNonExecutionKind: Schema.optional(Schema.String),
  toolSurface: Schema.optional(ToolActivitySurface),
  toolIcon: Schema.optional(ToolActivityIcon),
  toolSource: Schema.optional(ToolActivitySource),
  id: TurnItemId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
  parentItemId: Schema.NullOr(TurnItemId),
  ordinal: NonNegativeInt,
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  updatedAt: Schema.DateTimeUtc,
} as const;

export const OrchestrationV2FileSearchResult = Schema.Struct({
  fileName: TrimmedNonEmptyString,
  line: Schema.optional(PositiveInt),
  column: Schema.optional(PositiveInt),
  preview: Schema.optional(Schema.String),
});
export type OrchestrationV2FileSearchResult = typeof OrchestrationV2FileSearchResult.Type;

export const OrchestrationV2WebSearchResult = Schema.Struct({
  title: Schema.optional(Schema.String),
  url: Schema.optional(TrimmedNonEmptyString),
  snippet: Schema.optional(Schema.String),
});
export type OrchestrationV2WebSearchResult = typeof OrchestrationV2WebSearchResult.Type;

export const OrchestrationV2SecretRequestStatus = Schema.Literals([
  "pending",
  "saved",
  "declined",
  "cancelled",
]);
export type OrchestrationV2SecretRequestStatus = typeof OrchestrationV2SecretRequestStatus.Type;

/** `file`: the value goes to an owner-only file the agent's shell commands can read. */
export const OrchestrationV2SecretRequestDelivery = Schema.Literal("file");

/** One part of a credential asked for on one card, such as a key ID beside its secret. */
export const OrchestrationV2SecretRequestField = Schema.Struct({
  label: TrimmedNonEmptyString,
  placeholder: Schema.optional(Schema.String),
});
export type OrchestrationV2SecretRequestField = typeof OrchestrationV2SecretRequestField.Type;

/**
 * A secret an agent asked the user for. The value never passes through
 * orchestration: the item carries only what was asked and how it was answered.
 */
const OrchestrationV2SecretRequestFields = {
  type: Schema.Literal("secret_request"),
  label: TrimmedNonEmptyString,
  reason: Schema.String,
  placeholder: Schema.optional(Schema.String),
  apiKey: Schema.optional(ApiKeyRequest),
  delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
  /** A credential in parts: one value per field, in order. Absent for one value. */
  fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
  secretStatus: OrchestrationV2SecretRequestStatus,
} as const;

export const ASSISTANT_TURN_FRAMING_NOTICE_PREFIX = "assistant-turn-framing:";
export const AGENT_MODEL_NOTICE_PREFIX = "agent-model:";
/** Notices of subagents moving between chats; they sit after the chat's latest turn. */
export const SUBAGENTS_MOVED_NOTICE_PREFIX = "subagents-moved:";
/** What a move did not do: the chat stayed here, or a schedule could not come along. */
export const MOVE_NOTICE_PREFIX = "move-notice:";
/** Asks whether to pause a schedule that keeps finding nothing; see `ScheduledTask.pauseQuestion`. */
export const SCHEDULE_PAUSE_NOTICE_PREFIX = "schedule-pause:";

// Stored on the existing preparation item so a week's measurements survive trace rotation.
const LaunchDecision = Schema.String.check(Schema.isMaxLength(32));
const WorkspaceLaunch = Schema.Struct({
  readyAtMs: NonNegativeInt,
  spareClaim: Schema.optional(LaunchDecision),
  lastRefill: Schema.optional(Schema.Struct({ reason: LaunchDecision, at: NonNegativeInt })),
});

export const OrchestrationV2TurnItem = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("notification"),
    ...OrchestrationV2Notification.fields,
    emptyWake: Schema.optional(Schema.Literal(true)),
    /** The model or effort change this wake's run brought; see the `user_message` field. */
    modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
    /** In a moved chat, whose runs stayed behind: when the run this notice started began. */
    wokeAt: Schema.optional(Schema.DateTimeUtc),
    /** In a moved chat: what the agent was sent, since its history is rebuilt from the items. */
    promptText: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    ...OrchestrationV2CreationFields,
    type: Schema.Literal("user_message"),
    messageId: MessageId,
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    ...threadSendFields,
    awaySender: Schema.optional(OrchestrationV2AwaySender),
    inputIntent: OrchestrationV2UserMessageInputIntent,
    /** This run read the steer natively, or carried it inside its continuation prompt. */
    steerDeliveryRunId: Schema.optional(RunId),
    /**
     * A steer that reached an agent whose reply had ended and that was only waiting on background
     * work. Clients show it as a new message, not a steer.
     */
    agentWasWaiting: Schema.optional(Schema.Literal(true)),
    text: Schema.String,
    /** Same as the text of message `messageId`. */
    textOmitted: DedupedBodyMarker,
    context: Schema.optional(OrchestrationMessageContext),
    attachments: Schema.Array(ChatAttachment),
    modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("assistant_message"),
    messageId: MessageId,
    text: Schema.String,
    cutText: Schema.optional(Schema.String),
    textOmitted: DedupedBodyMarker,
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
    streaming: Schema.Boolean,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("reasoning"),
    text: Schema.String,
    streaming: Schema.Boolean,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("proposed_plan"),
    planId: PlanId,
    markdown: Schema.String,
    streaming: Schema.Boolean,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("todo_list"),
    planId: PlanId,
    steps: Schema.Array(OrchestrationV2PlanStep),
    explanation: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("user_input_request"),
    requestId: RuntimeRequestId,
    questions: Schema.Array(OrchestrationV2UserInputQuestion),
    questionAnswer: Schema.optional(UserInputAttachmentAnswerPayload),
    responseMode: Schema.optional(Schema.Literal("message")),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("file_change"),
    linkedEdit: Schema.optional(ThreadLinkedEdit),
    fileName: TrimmedNonEmptyString,
    additions: Schema.optional(NonNegativeInt),
    deletions: Schema.optional(NonNegativeInt),
    diffStr: Schema.optional(Schema.String),
    /** Set on timeline items when the tool's patch is available through getTurnItem. */
    diffOmitted: Schema.optional(Schema.Boolean),
    oldStr: Schema.optional(Schema.String),
    newStr: Schema.optional(Schema.String),
    changes: Schema.optional(Schema.Array(OrchestrationV2FileChangeDetail)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("command_execution"),
    input: Schema.String,
    output: Schema.optional(Schema.String),
    /** Set on the wire when output was withheld; fetch it with getTurnItem. */
    outputOmitted: Schema.optional(Schema.Boolean),
    outputIndicatesFailure: Schema.optional(Schema.Boolean),
    workspaceLaunch: Schema.optional(WorkspaceLaunch),
    exitCode: Schema.optional(Schema.Int),
    /** Set when the command is a monitor, so background work lists it as a monitor. */
    monitor: Schema.optional(Schema.Boolean),
    wakesAgent: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("file_search"),
    pattern: Schema.optional(Schema.String),
    results: Schema.optional(Schema.Array(OrchestrationV2FileSearchResult)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("web_search"),
    patterns: Schema.optional(Schema.Array(Schema.String)),
    results: Schema.optional(Schema.Array(OrchestrationV2WebSearchResult)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("approval_request"),
    requestId: RuntimeRequestId,
    requestKind: ProviderRequestKind,
    prompt: Schema.optional(Schema.String),
    /** App requesting access, for mcp-elicitation approvals (#8058). */
    appName: Schema.optional(Schema.String),
    /** Approval choices advertised by the provider (#8058). */
    options: Schema.optional(Schema.Array(ProviderApprovalOption)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("checkpoint"),
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
    files: Schema.Array(OrchestrationV2CheckpointFileSummary),
    /** Same as the files of checkpoint `checkpointId`. An older history page always marks them. */
    filesOmitted: DedupedBodyMarker,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("run_interrupt_request"),
    /** An account move interrupts the provider without stopping the work. */
    forAccountMove: Schema.optionalKey(Schema.Literal(true)),
    /** Send now. Also the only marker for keeping subagents on older servers. */
    sendsNext: Schema.optionalKey(Schema.Literal(true)),
    /** Only this reply was stopped. Its subagents and monitors work on. */
    keepHelpers: Schema.optionalKey(Schema.Literal(true)),
    message: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("run_interrupt_result"),
    message: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("system_notice"),
    message: Schema.String,
    movedSubagents: Schema.optional(OrchestrationV2MovedSubagents),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("error"),
    failure: OrchestrationV2ProviderFailure,
    retry: Schema.optional(OrchestrationV2ProviderRetry),
    automaticProviderRetry: Schema.optional(OrchestrationV2AutomaticProviderRetry),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("compaction"),
    driver: Schema.NullOr(ProviderDriverKind),
    summary: Schema.optional(Schema.String),
    beforeTokenCount: Schema.optional(NonNegativeInt),
    afterTokenCount: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("handoff"),
    contextHandoffId: ContextHandoffId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    fromProviderInstanceIds: Schema.Array(ProviderInstanceId),
    toProviderInstanceId: ProviderInstanceId,
    // Model selections active on the covered source runs and the target
    // model, so timelines can label the handoff by model rather than by
    // provider instance id. Absent on items persisted before these fields.
    fromModelSelections: Schema.optional(Schema.Array(ModelSelection)),
    toModel: Schema.optional(Schema.String),
    strategy: Schema.Literals([
      "delta_since_target_last_seen",
      "fork_delta_summary",
      "full_thread_summary",
      "checkpoint_summary",
      "manual_context",
    ]),
    summary: Schema.optional(Schema.String),
    /** Set once delivered with the outgoing model's brief. */
    brief: Schema.optional(OrchestrationV2HandoffBriefSource),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("fork"),
    source: Schema.Union([
      Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
      Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
      Schema.Struct({
        type: Schema.Literal("provider_thread"),
        providerThreadId: ProviderThreadId,
        providerTurnId: Schema.optional(ProviderTurnId),
      }),
    ]),
    targetThreadId: ThreadId,
    providerThreadId: Schema.optional(ProviderThreadId),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("thread_created"),
    targetThreadId: ThreadId,
    targetRunId: Schema.NullOr(RunId),
    targetProviderInstanceId: ProviderInstanceId,
    targetModel: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    ...OrchestrationV2SecretRequestFields,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("subagent"),
    subagentId: NodeId,
    childActivity: Schema.optional(SubagentChildActivity),
    usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
    origin: Schema.Literals(["provider_native", "app_owned"]),
    foreground: SubagentForeground,
    driver: ProviderDriverKind,
    providerInstanceId: ProviderInstanceId,
    childThreadId: Schema.NullOr(ThreadId),
    prompt: Schema.String,
    progress: Schema.optional(Schema.String),
    result: Schema.NullOr(Schema.String),
    /** Same as the prompt and result of subagent `subagentId`. */
    promptOmitted: DedupedBodyMarker,
    resultOmitted: DedupedBodyMarker,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemBaseFields,
    type: Schema.Literal("dynamic_tool"),
    toolName: Schema.NullOr(TrimmedNonEmptyString),
    wait: Schema.optional(OrchestrationV2TurnItemWait),
    viewedImagePath: Schema.optional(TrimmedNonEmptyString),
    /** Bounded image metadata for tool output, in asset-index order. */
    outputImages: Schema.optional(
      Schema.Array(
        Schema.Struct({
          mimeType: TrimmedNonEmptyString,
          unavailable: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    input: DynamicToolInput,
    output: Schema.optional(Schema.Unknown),
    overviewAction: Schema.optional(OverviewActionOffer),
    /** Set on the wire when output was withheld; fetch it with getTurnItem. */
    outputOmitted: Schema.optional(Schema.Boolean),
  }),
]);
export type OrchestrationV2TurnItem = typeof OrchestrationV2TurnItem.Type;

/**
 * Turn item types grow over time, so clients decode them forward-compatibly:
 * an item whose type this build does not know is dropped from snapshots and
 * history instead of failing the thread. A known type that does not decode
 * still fails. Arrays of projected rows filter on the row's nested item.
 */
const isUnknownTurnItem = hasUnknownUnionTag(OrchestrationV2TurnItem.members, "type");

const turnItemArray = <Members extends ReadonlyArray<Schema.Top & { readonly fields: object }>>(
  union: Schema.Union<Members>,
) => ForwardCompatibleUnionArray(union.members, "type");

/** Projected rows whose nested item may be of a type this build does not know. */
const projectedTurnItemArray = <Row extends Schema.Top, Item extends Schema.Top>(
  row: Row,
  rowWithUnknownItem: Item,
) =>
  Schema.Union([
    Schema.Array(row),
    Schema.Array(rowWithUnknownItem).pipe(
      Schema.decodeTo(
        Schema.Array(Schema.toType(row)),
        SchemaTransformation.transform<ReadonlyArray<Row["Type"]>, ReadonlyArray<Item["Type"]>>({
          decode: (rows) =>
            rows.filter(
              (projected) => !isUnknownUnionMember((projected as { readonly item: unknown }).item),
            ) as ReadonlyArray<Row["Type"]>,
          encode: (rows) => rows,
        }),
      ),
    ),
  ]);

export const OrchestrationV2ProjectedTurnItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  sourceItemId: TurnItemId,
  item: OrchestrationV2TurnItem,
});
export type OrchestrationV2ProjectedTurnItem = typeof OrchestrationV2ProjectedTurnItem.Type;

const OrchestrationV2EventBase = Schema.Struct({
  id: EventId,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  nodeId: Schema.optional(NodeId),
  driver: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  /** Changes state without recording new activity in the thread, such as closing leftovers. */
  cleanup: Schema.optional(Schema.Literal(true)),
  rawEventId: Schema.optional(RawEventId),
  occurredAt: Schema.DateTimeUtc,
});

export const OrchestrationV2DomainEvent = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("thread.created"),
    payload: OrchestrationV2AppThread,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literals([
      "thread.archived",
      "thread.unarchived",
      "thread.deleted",
      "thread.settled",
      "thread.unsettled",
      "thread.snoozed",
      "thread.unsnoozed",
      "thread.pinned",
      "thread.auto-settle-set",
      "thread.unpinned",
      "thread.pin-reordered",
      "thread.active-reordered",
      "thread.tool-overrides-updated",
      "thread.visited",
      "thread.marked-unread",
      "thread.metadata-updated",
      "thread.pull-request-synced",
      "thread.runtime-mode-updated",
      "thread.interaction-mode-updated",
      "thread.model-selection-updated",
      "thread.provider-switched",
    ]),
    threadLinkChanged: Schema.optional(Schema.Literal(true)),
    threadLinkResumed: Schema.optional(Schema.Literal(true)),
    payload: OrchestrationV2AppThread,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("thread.pull-request-link-updated"),
    payload: ThreadPullRequestLink,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.created"),
    payload: OrchestrationV2Run,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.updated"),
    payload: OrchestrationV2Run,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run.background-work-cancelled"),
    payload: OrchestrationV2RunBackgroundWorkCancelled,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run-attempt.created"),
    payload: OrchestrationV2RunAttempt,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("run-attempt.updated"),
    payload: OrchestrationV2RunAttempt,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("node.updated"),
    payload: OrchestrationV2ExecutionNode,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("subagent.updated"),
    payload: OrchestrationV2Subagent,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
    payload: OrchestrationV2ProviderSession,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("provider-session.detached"),
    payload: OrchestrationV2ProviderSessionDetached,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("provider-thread.updated"),
    payload: OrchestrationV2ProviderThread,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("provider-turn.updated"),
    payload: OrchestrationV2ProviderTurn,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("runtime-request.updated"),
    payload: OrchestrationV2RuntimeRequest,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("message.updated"),
    payload: OrchestrationV2ConversationMessage,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("turn-item.updated"),
    payload: OrchestrationV2TurnItem,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("plan.updated"),
    payload: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("checkpoint-scope.created"),
    payload: OrchestrationV2CheckpointScope,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("checkpoint.captured"),
    payload: OrchestrationV2Checkpoint,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("checkpoint.rollback-requested"),
    payload: OrchestrationV2CheckpointRollbackRequest,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("context-handoff.updated"),
    payload: OrchestrationV2ContextHandoff,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("context-transfer.created"),
    payload: OrchestrationV2ContextTransfer,
  }),
  Schema.Struct({
    ...OrchestrationV2EventBase.fields,
    type: Schema.Literal("context-transfer.updated"),
    payload: OrchestrationV2ContextTransfer,
  }),
]);
export type OrchestrationV2DomainEvent = typeof OrchestrationV2DomainEvent.Type;

/** A process can attach or stop long after the thread did any work. */
export function preservesThreadActivityTime(event: OrchestrationV2DomainEvent): boolean {
  return (
    event.cleanup === true ||
    ((event.type === "thread.model-selection-updated" ||
      event.type === "thread.provider-switched") &&
      event.payload.agentSelectionAfterRunId !== undefined) ||
    (event.type === "turn-item.updated" &&
      event.payload.type === "system_notice" &&
      event.payload.id.startsWith(AGENT_MODEL_NOTICE_PREFIX)) ||
    event.type === "provider-session.attached" ||
    event.type === "provider-session.updated" ||
    event.type === "provider-session.detached"
  );
}

export const OrchestrationV2ThreadProjection = Schema.Struct({
  /**
   * Lets a client drop undone turns from the older pages it keeps in front of a bounded
   * snapshot. `runIds` names them all, and is left out when there are very many.
   */
  rolledBackRuns: Schema.optionalKey(
    Schema.Struct({
      count: PositiveInt,
      lastId: RunId,
      runIds: Schema.optionalKey(Schema.Array(RunId)),
    }),
  ),
  /** Header sizes for local pictures on the opening screen. Never a URL or file contents. */
  openingImages: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        messageId: MessageId,
        path: Schema.String,
        ...ImageAttachmentDimensions.fields,
      }),
    ),
  ),
  thread: OrchestrationV2AppThread,
  runs: Schema.Array(OrchestrationV2Run),
  attempts: Schema.Array(OrchestrationV2RunAttempt),
  nodes: Schema.Array(OrchestrationV2ExecutionNode),
  subagents: Schema.Array(OrchestrationV2Subagent),
  providerSessions: Schema.Array(OrchestrationV2ProviderSession),
  providerThreads: Schema.Array(OrchestrationV2ProviderThread),
  providerTurns: Schema.Array(OrchestrationV2ProviderTurn),
  runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequest),
  messages: Schema.Array(OrchestrationV2ConversationMessage),
  plans: Schema.Array(OrchestrationV2PlanArtifact),
  turnItems: turnItemArray(OrchestrationV2TurnItem),
  checkpointScopes: Schema.Array(OrchestrationV2CheckpointScope),
  checkpoints: Schema.Array(OrchestrationV2Checkpoint),
  contextHandoffs: Schema.Array(OrchestrationV2ContextHandoff),
  contextTransfers: Schema.Array(OrchestrationV2ContextTransfer),
  visibleTurnItems: projectedTurnItemArray(
    OrchestrationV2ProjectedTurnItem,
    OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
      ...fields,
      item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
    })),
  ),
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ThreadProjection = typeof OrchestrationV2ThreadProjection.Type;

/** Downloads request the full transcript. Plain JSON remains the fallback for older servers. */
export const THREAD_TRANSCRIPT_EXPORT_ACCEPT =
  "application/vnd.sshcode.transcript+json, application/json";

export const OrchestrationV2ThreadTranscript = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  updatedAt: Schema.DateTimeUtc,
  items: Schema.Array(OrchestrationV2ProjectedTurnItem),
});
export type OrchestrationV2ThreadTranscript = typeof OrchestrationV2ThreadTranscript.Type;

export const OrchestrationV2ShellThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestrationV2ShellThreadStatus = typeof OrchestrationV2ShellThreadStatus.Type;

export const OrchestrationV2PendingRuntimeRequestSummary = Schema.Struct({
  id: RuntimeRequestId,
  kind: OrchestrationV2RuntimeRequest.fields.kind,
  createdAt: Schema.DateTimeUtc,
});
export type OrchestrationV2PendingRuntimeRequestSummary =
  typeof OrchestrationV2PendingRuntimeRequestSummary.Type;

export const OrchestrationV2LatestVisibleMessageSummary = Schema.Struct({
  id: MessageId,
  role: OrchestrationV2ConversationMessage.fields.role,
  text: Schema.String,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2LatestVisibleMessageSummary =
  typeof OrchestrationV2LatestVisibleMessageSummary.Type;

export const OrchestrationV2ThreadShellStep = Schema.Struct({
  /** The turn item type, e.g. command_execution or file_change. */
  itemType: Schema.String,
  /** A short detail: the command line, file name, search or tool name. */
  detail: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  /**
   * Still going: a command or tool the agent is waiting on. Lists keep such a chat "Working"
   * however long the step stays silent. Omitted by servers that predate it.
   */
  running: Schema.optional(Schema.Boolean),
  /** Last event for a command still in progress, separate from the chat and its read receipt. */
  lastCommandUpdateAt: Schema.optionalKey(IsoDateTime),
});
export type OrchestrationV2ThreadShellStep = typeof OrchestrationV2ThreadShellStep.Type;

export const OrchestrationV2ReplyAttention = Schema.Literals([
  "question",
  "decision",
  "blocked",
  "review",
  "done",
  "progress",
]);
export type OrchestrationV2ReplyAttention = typeof OrchestrationV2ReplyAttention.Type;

export const OrchestrationV2ThreadShell = Schema.Struct({
  appearance: Schema.optional(ThreadAppearance),
  detectedPicture: Schema.optional(Schema.NullOr(DetectedThreadPicture)),
  /** Mirrors `threadLinks[0]` for builds that read one link. */
  threadLink: Schema.optional(ThreadLinkShell),
  threadLinks: Schema.optional(ThreadLinkShells),
  ...OrchestrationV2CreationFields,
  id: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /** Pull request the user linked to this thread (#8160). */
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  /** Pull request discovered from the thread's current branch. */
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Messages the user pinned, oldest pin first; omitted by servers without pins. */
  pinnedMessages: Schema.optional(Schema.Array(ThreadPinnedMessage)),
  lineage: OrchestrationV2AppThreadLineage,
  forkedFrom: Schema.NullOr(OrchestrationV2AppThread.fields.forkedFrom),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
  movedFrom: Schema.optional(ThreadMovedFrom),
  movedTo: Schema.optional(ThreadMovedTo),
  accountTipDismissed: Schema.optionalKey(Schema.Literal(true)),
  moveImport: Schema.optional(MovedChatImportState),
  latestRunId: Schema.NullOr(RunId),
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activeRunId: Schema.NullOr(RunId),
  /** The running turn can outlive a change to the next turn's account. */
  activeRunProviderInstanceId: Schema.optionalKey(ProviderInstanceId),
  /**
   * orchestrationV2RunWorkStartedAt of the activity-owning run: a wake keeps
   * the start of the work it continues; request time while preparing.
   */
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activityRunStatus: Schema.optional(
    Schema.NullOr(Schema.Literals(["preparing", "starting", "running", "waiting"])),
  ),
  status: OrchestrationV2ShellThreadStatus,
  lastError: Schema.optional(Schema.NullOr(Schema.String)),
  lastErrorClass: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
  usageLimitResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** The failed latest run is tried again by itself then, so it does not need the user yet. */
  providerRetryAt: Schema.optionalKey(IsoDateTime),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummary),
  latestVisibleMessage: Schema.NullOr(OrchestrationV2LatestVisibleMessageSummary),
  /** Bounded excerpt for independent agent-created chat cards; never a message body. */
  createdChatPreview: Schema.optional(Schema.String),
  /**
   * The agent's latest step in its active run (a command line, an edited file, a tool),
   * so compact lists can show what it is doing. Omitted by servers that predate it.
   */
  currentStep: Schema.optional(Schema.NullOr(OrchestrationV2ThreadShellStep)),
  /** Last reported progress of the running Antigravity command that has been quiet the longest. */
  antigravityCommandQuietSince: Schema.optional(IsoDateTime),
  /**
   * Stages, time left and short updates while the chat works, only when Settings > Agents token
   * use is High. Omitted otherwise and by servers that predate it.
   */
  liveProgress: Schema.optional(OrchestrationV2LiveProgress),
  /**
   * What the final reply of the latest finished run asks of the user, from a small
   * local classifier. Omitted by servers that predate it.
   */
  replyAttention: Schema.optional(Schema.NullOr(OrchestrationV2ReplyAttention)),
  /**
   * One plain line for chat list rows: how the final reply of the latest finished run opens,
   * or, while a run works, how the agent's latest message in it opens (servers before this
   * send null then). Omitted by servers that predate it.
   */
  replyPreview: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The opening of the user's latest typed request, when the chat has moved on from its
   * title, so a compact box can say what it is on now. Omitted by servers that predate it.
   */
  latestRequest: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The box name the local box-namer model wrote from the title, when it is installed;
   * clients fall back to their own name from the title. Omitted by servers that predate it.
   */
  boxName: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The icon picture the session title model picked for the chat alongside its title
   * (`topic-<id>` or `topic-<id>-<n>`); clients otherwise pick one from the title.
   * Omitted by servers that predate it.
   */
  boxFace: Schema.optional(Schema.NullOr(Schema.String)),
  /** The chat's tab, null when it is in none. Omitted by servers that predate tabs. */
  chatTab: Schema.optional(Schema.NullOr(ChatTabRef)),
  /** Manual Long-running placement. Absent means the automatic rule. */
  longRunningOverride: Schema.optional(Schema.NullOr(Schema.Literals(["include", "exclude"]))),
  /** Distinct server-local days with a run or a user-authored message. Omitted at zero. */
  activityDayCount: Schema.optional(Schema.Number),
  /** Latest of those instants. Omitted when the chat has none. */
  activityLastAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Live autonomous work, including work left pending during a foreground run. */
  longRunningWork: Schema.optional(
    Schema.Struct({
      monitorCount: NonNegativeInt,
      backgroundTaskCount: NonNegativeInt,
      runningSubagentCount: NonNegativeInt,
    }),
  ),
  /** Earliest enabled recurring schedule bound to this chat. */
  nextScheduledRunAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** Per-chat subagents switch. Absent means on. */
  subagentsEnabled: Schema.optional(Schema.Boolean),
  /** The chat's first subagent while it runs and the user has not answered its ask. */
  firstSubagentAsk: Schema.optional(NodeId),
  comparison: Schema.optionalKey(Schema.NullOr(ModelComparison)),
  latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtc),
  /**
   * The last message the user wrote. Wakes and agent messages also use the
   * user role, so they move latestUserMessageAt but not this.
   */
  latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  hasActionableProposedPlan: Schema.Boolean,
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Named targets of the current thread waits, so Overview can spot a stale wait. */
  overviewWaitTargets: Schema.optional(
    Schema.Array(
      Schema.Struct({
        reference: TrimmedNonEmptyString,
        runId: Schema.optional(RunId),
      }),
    ),
  ),
  /**
   * Presentation only. Sent whenever the activity run is running: null while it works, set while
   * everything it has in progress only waits (sleeps, agent and chat waits, foreground
   * subagents). Also set between attempts while a chat waits for a connection.
   * `subagents` counts what it waits on when known. Absent from servers before it.
   */
  turnWait: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        connection: Schema.optionalKey(Schema.Literal(true)),
        since: Schema.optional(IsoDateTime),
        until: Schema.optional(IsoDateTime),
        subagents: Schema.optional(NonNegativeInt),
      }),
    ),
  ),
  // Normalized post-settlement background work for sidebar Waiting pills.
  // Empty when the latest root run is still active or no pending work remains.
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationV2PendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Start of the active provider's open-prompt wait, when it reports one. */
  backgroundWaitStartedAt: Schema.optional(IsoDateTime),
  // Distinct provider instances that have owned a root provider thread here,
  // in first-use order, so lists can show where a handed-off thread has been.
  // Omitted by servers that predate it; decodes to [].
  providerInstanceHistory: Schema.optional(Schema.Array(ProviderInstanceId)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Native goal on the active provider thread; omitted by servers without goals. */
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)),
  itemCount: NonNegativeInt,
  visibleItemCount: NonNegativeInt,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  archivedAt: Schema.NullOr(Schema.DateTimeUtc),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])),
  settledAt: Schema.NullOr(Schema.DateTimeUtc),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  /** Omitted by servers that predate thread pinning. */
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Set while the user has this chat's notifications muted. */
  notificationsMuted: Schema.optionalKey(Schema.Boolean),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Slot in the user-arranged pinned order; omitted by pre-reorder servers. */
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Slot in the user-arranged active order; omitted by pre-reorder servers. */
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /**
   * Omitted by servers that predate server-side visited tracking; clients fall
   * back to their local visited state when the field is absent.
   */
  /** MCP servers and skills this thread switches on or off. Absent: tools follow settings. */
  toolOverrides: Schema.optional(ThreadToolOverrides),
  lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  titleRegenerationFailure: Schema.optional(TitleRegenerationFailure),
  /** In-flight title regeneration marker; null/absent when no request is pending. */
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtc,
      }),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ThreadShell = typeof OrchestrationV2ThreadShell.Type;

const LIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * A subagent child that can still need the user or hold its parent. Shells that omit idle children
 * keep these, so every reader of live child rows (pending requests, working parents, background
 * work) still finds them.
 */
export function isLiveSubagentShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "status" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    (thread.activityRunStatus ?? null) !== null ||
    LIVE_SHELL_STATUSES.has(thread.status) ||
    thread.pendingRuntimeRequest !== null ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0
  );
}

export const OrchestrationV2ThreadShellSnapshot = Schema.Struct({
  schemaVersion: PositiveInt,
  snapshotSequence: NonNegativeInt,
  threads: Schema.Array(OrchestrationV2ThreadShell),
  archivedThreads: Schema.Array(OrchestrationV2ThreadShell),
});
export type OrchestrationV2ThreadShellSnapshot = typeof OrchestrationV2ThreadShellSnapshot.Type;

const ShellDecorationCursor = Schema.Struct({
  epoch: TrimmedNonEmptyString,
  revision: NonNegativeInt,
});
export type ShellDecorationCursor = typeof ShellDecorationCursor.Type;

export const OrchestrationV2ShellSnapshot = Schema.Struct({
  /** Retained in caches so a resume cannot reuse a different thread selection. */
  idleSubagentsOmitted: Schema.optionalKey(Schema.Literal(true)),
  idleAppOwnedSubagentsOmitted: Schema.optionalKey(Schema.Literal(true)),
  /** Tracks shell fields that change outside the application event log. */
  decorationCursor: Schema.optionalKey(ShellDecorationCursor),
  ...OrchestrationV2ThreadShellSnapshot.fields,
  projects: Schema.Array(OrchestrationProjectShell),
});
export type OrchestrationV2ShellSnapshot = typeof OrchestrationV2ShellSnapshot.Type;

export const OrchestrationV2ShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
    /** Wall time on this computer when the list was ready, for elapsed times on remote clients. */
    serverTimeMs: Schema.optionalKey(NonNegativeInt),
    decorationCursor: Schema.optionalKey(ShellDecorationCursor),
    /** The global event cursor covered by the preceding shell replay. */
    throughSequence: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationV2ShellSnapshot,
    /**
     * Workspace roots whose repository-identity resolution completed for this
     * enrichment refresh. Omitted on authoritative HTTP/initial WebSocket
     * snapshots. Older clients ignore the field.
     */
    resolvedRepositoryIdentityRoots: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * Stable digest of resolved project repository identities. Clients echo this as
     * `knownProjectIdentities` so caught-up shell resumes skip redundant metadata frames.
     */
    projectIdentities: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("project.updated"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project.removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.updated"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    thread: OrchestrationV2ThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.removed"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    threadId: ThreadId,
    /** The chat is gone for good, not archived. Older servers leave this out. */
    deleted: Schema.optional(Schema.Boolean),
  }),
]);
export type OrchestrationV2ShellStreamItem = typeof OrchestrationV2ShellStreamItem.Type;

export const OrchestrationV2StoredEvent = Schema.Struct({
  sequence: NonNegativeInt,
  commandId: Schema.NullOr(CommandId),
  event: OrchestrationV2DomainEvent,
});
export type OrchestrationV2StoredEvent = typeof OrchestrationV2StoredEvent.Type;

/** A pin as stored JSON: its time is an ISO string. */
export const ThreadPinnedMessageJson = ThreadPinnedMessage.mapFields((fields) => ({
  ...fields,
  pinnedAt: Schema.DateTimeUtcFromString,
}));

/** The whole chat list is read from these, so one chat's new word must not cost all of them. */
export const OrchestrationV2AppThreadJson = OrchestrationV2AppThread.mapFields((fields) => ({
  ...fields,
  createdBy: StoredWord(fields.createdBy, "system"),
  creationSource: StoredWord(fields.creationSource, "server"),
  // The strictest ones: the unknown mode may allow less than the others.
  runtimeMode: StoredWord(fields.runtimeMode, "approval-required"),
  interactionMode: StoredWord(fields.interactionMode, "plan"),
  // A chat of its own that nothing hides.
  lineage: OrchestrationV2AppThreadLineage.mapFields((lineage) => ({
    ...lineage,
    relationshipToParent: StoredWord(lineage.relationshipToParent, null),
  })),
  settledOverride: StoredWord(SettledOverride, null).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  pinnedMessages: Schema.optional(Schema.Array(ThreadPinnedMessageJson)),
  agentSelectionAt: Schema.optional(Schema.DateTimeUtcFromString),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  archivedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  settledAt: Schema.NullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  lastSnoozeWakeAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  lastVisitedAt: Schema.NullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtcFromString,
      }),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2AppThreadJson = typeof OrchestrationV2AppThreadJson.Type;

export const OrchestrationV2RunJson = OrchestrationV2Run.mapFields((fields) => ({
  ...fields,
  requestedAt: Schema.DateTimeUtcFromString,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  workStartedAt: Schema.optional(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2RunJson = typeof OrchestrationV2RunJson.Type;

export const OrchestrationV2RunAttemptJson = OrchestrationV2RunAttempt.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2RunAttemptJson = typeof OrchestrationV2RunAttemptJson.Type;

export const OrchestrationV2ExecutionNodeJson = OrchestrationV2ExecutionNode.mapFields(
  (fields) => ({
    ...fields,
    startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
    completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationV2ExecutionNodeJson = typeof OrchestrationV2ExecutionNodeJson.Type;

export const OrchestrationV2SubagentJson = OrchestrationV2Subagent.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  updatedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationV2SubagentJson = typeof OrchestrationV2SubagentJson.Type;

export const OrchestrationV2CheckpointScopeJson = OrchestrationV2CheckpointScope.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2CheckpointScopeJson = typeof OrchestrationV2CheckpointScopeJson.Type;

export const OrchestrationV2ProviderSessionJson = OrchestrationV2ProviderSession.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ProviderSessionJson = typeof OrchestrationV2ProviderSessionJson.Type;

export const OrchestrationV2ProviderSessionDetachedJson =
  OrchestrationV2ProviderSessionDetached.mapFields((fields) => ({
    ...fields,
    detachedAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationV2ProviderSessionDetachedJson =
  typeof OrchestrationV2ProviderSessionDetachedJson.Type;

export const OrchestrationV2ProviderThreadJson = OrchestrationV2ProviderThread.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ProviderThreadJson = typeof OrchestrationV2ProviderThreadJson.Type;

export const OrchestrationV2ContextHandoffJson = OrchestrationV2ContextHandoff.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ContextHandoffJson = typeof OrchestrationV2ContextHandoffJson.Type;

export const OrchestrationV2ContextTransferJson = OrchestrationV2ContextTransfer.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
    consumedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationV2ContextTransferJson = typeof OrchestrationV2ContextTransferJson.Type;

export const OrchestrationV2ProviderTurnJson = OrchestrationV2ProviderTurn.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2ProviderTurnJson = typeof OrchestrationV2ProviderTurnJson.Type;

export const OrchestrationV2RuntimeRequestJson = OrchestrationV2RuntimeRequest.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);
export type OrchestrationV2RuntimeRequestJson = typeof OrchestrationV2RuntimeRequestJson.Type;

export const OrchestrationV2ConversationMessageJson = OrchestrationV2ConversationMessage.mapFields(
  (fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ConversationMessageJson =
  typeof OrchestrationV2ConversationMessageJson.Type;

export const OrchestrationV2CheckpointJson = OrchestrationV2Checkpoint.mapFields((fields) => ({
  ...fields,
  capturedAt: Schema.DateTimeUtcFromString,
}));
export type OrchestrationV2CheckpointJson = typeof OrchestrationV2CheckpointJson.Type;

export const OrchestrationV2CheckpointRollbackRequestJson =
  OrchestrationV2CheckpointRollbackRequest.mapFields((fields) => ({
    ...fields,
    requestedAt: Schema.DateTimeUtcFromString,
  }));

const OrchestrationV2TurnItemJsonBaseFields = {
  ...OrchestrationV2TurnItemBaseFields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  completedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  updatedAt: Schema.DateTimeUtcFromString,
} as const;

export const OrchestrationV2TurnItemJson = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("notification"),
    ...OrchestrationV2Notification.fields,
    emptyWake: Schema.optional(Schema.Literal(true)),
    /** The model or effort change this wake's run brought; see the `user_message` field. */
    modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
    wokeAt: Schema.optional(Schema.DateTimeUtcFromString),
    promptText: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    ...OrchestrationV2CreationFields,
    type: Schema.Literal("user_message"),
    messageId: MessageId,
    scheduledTaskId: Schema.optional(ScheduledTaskId),
    ...threadSendFields,
    awaySender: Schema.optional(OrchestrationV2AwaySender),
    inputIntent: OrchestrationV2UserMessageInputIntent,
    /** This run read the steer natively, or carried it inside its continuation prompt. */
    steerDeliveryRunId: Schema.optional(RunId),
    agentWasWaiting: Schema.optional(Schema.Literal(true)),
    text: Schema.String,
    context: Schema.optional(OrchestrationMessageContext),
    attachments: Schema.Array(ChatAttachment),
    modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("assistant_message"),
    messageId: MessageId,
    text: Schema.String,
    cutText: Schema.optional(Schema.String),
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
    streaming: Schema.Boolean,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("reasoning"),
    text: Schema.String,
    streaming: Schema.Boolean,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("proposed_plan"),
    planId: PlanId,
    markdown: Schema.String,
    streaming: Schema.Boolean,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("todo_list"),
    planId: PlanId,
    steps: Schema.Array(OrchestrationV2PlanStep),
    explanation: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("user_input_request"),
    requestId: RuntimeRequestId,
    questions: Schema.Array(OrchestrationV2UserInputQuestion),
    questionAnswer: Schema.optional(UserInputAttachmentAnswerPayload),
    responseMode: Schema.optional(Schema.Literal("message")),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("file_change"),
    linkedEdit: Schema.optional(ThreadLinkedEdit),
    fileName: TrimmedNonEmptyString,
    additions: Schema.optional(NonNegativeInt),
    deletions: Schema.optional(NonNegativeInt),
    diffStr: Schema.optional(Schema.String),
    diffOmitted: Schema.optional(Schema.Boolean),
    oldStr: Schema.optional(Schema.String),
    newStr: Schema.optional(Schema.String),
    changes: Schema.optional(Schema.Array(OrchestrationV2FileChangeDetail)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("command_execution"),
    input: Schema.String,
    output: Schema.optional(Schema.String),
    /** Set on the wire when output was withheld; fetch it with getTurnItem. */
    outputOmitted: Schema.optional(Schema.Boolean),
    outputIndicatesFailure: Schema.optional(Schema.Boolean),
    workspaceLaunch: Schema.optional(WorkspaceLaunch),
    exitCode: Schema.optional(Schema.Int),
    /** Set when the command is a monitor, so background work lists it as a monitor. */
    monitor: Schema.optional(Schema.Boolean),
    wakesAgent: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("file_search"),
    pattern: Schema.optional(Schema.String),
    results: Schema.optional(Schema.Array(OrchestrationV2FileSearchResult)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("web_search"),
    patterns: Schema.optional(Schema.Array(Schema.String)),
    results: Schema.optional(Schema.Array(OrchestrationV2WebSearchResult)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("approval_request"),
    requestId: RuntimeRequestId,
    requestKind: ProviderRequestKind,
    prompt: Schema.optional(Schema.String),
    /** App requesting access, for mcp-elicitation approvals (#8058). */
    appName: Schema.optional(Schema.String),
    /** Approval choices advertised by the provider (#8058). */
    options: Schema.optional(Schema.Array(ProviderApprovalOption)),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("checkpoint"),
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
    files: Schema.Array(OrchestrationV2CheckpointFileSummary),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("run_interrupt_request"),
    /** An account move interrupts the provider without stopping the work. */
    forAccountMove: Schema.optionalKey(Schema.Literal(true)),
    /** Send now. Also the only marker for keeping subagents on older servers. */
    sendsNext: Schema.optionalKey(Schema.Literal(true)),
    /** Only this reply was stopped. Its subagents and monitors work on. */
    keepHelpers: Schema.optionalKey(Schema.Literal(true)),
    message: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("run_interrupt_result"),
    message: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("system_notice"),
    message: Schema.String,
    movedSubagents: Schema.optional(OrchestrationV2MovedSubagents),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("error"),
    failure: OrchestrationV2ProviderFailure,
    retry: Schema.optional(OrchestrationV2ProviderRetry),
    automaticProviderRetry: Schema.optional(OrchestrationV2AutomaticProviderRetry),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("compaction"),
    driver: Schema.NullOr(ProviderDriverKind),
    summary: Schema.optional(Schema.String),
    beforeTokenCount: Schema.optional(NonNegativeInt),
    afterTokenCount: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("handoff"),
    contextHandoffId: ContextHandoffId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    fromProviderInstanceIds: Schema.Array(ProviderInstanceId),
    toProviderInstanceId: ProviderInstanceId,
    fromModelSelections: Schema.optional(Schema.Array(ModelSelection)),
    toModel: Schema.optional(Schema.String),
    strategy: Schema.Literals([
      "delta_since_target_last_seen",
      "fork_delta_summary",
      "full_thread_summary",
      "checkpoint_summary",
      "manual_context",
    ]),
    summary: Schema.optional(Schema.String),
    brief: Schema.optional(OrchestrationV2HandoffBriefSource),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("fork"),
    source: Schema.Union([
      Schema.Struct({ type: Schema.Literal("run"), threadId: ThreadId, runId: RunId }),
      Schema.Struct({ type: Schema.Literal("node"), nodeId: NodeId }),
      Schema.Struct({
        type: Schema.Literal("provider_thread"),
        providerThreadId: ProviderThreadId,
        providerTurnId: Schema.optional(ProviderTurnId),
      }),
    ]),
    targetThreadId: ThreadId,
    providerThreadId: Schema.optional(ProviderThreadId),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("thread_created"),
    targetThreadId: ThreadId,
    targetRunId: Schema.NullOr(RunId),
    targetProviderInstanceId: ProviderInstanceId,
    targetModel: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    ...OrchestrationV2SecretRequestFields,
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("subagent"),
    subagentId: NodeId,
    childActivity: Schema.optional(SubagentChildActivity),
    usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
    origin: Schema.Literals(["provider_native", "app_owned"]),
    foreground: SubagentForeground,
    driver: ProviderDriverKind,
    providerInstanceId: ProviderInstanceId,
    childThreadId: Schema.NullOr(ThreadId),
    prompt: Schema.String,
    progress: Schema.optional(Schema.String),
    result: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    ...OrchestrationV2TurnItemJsonBaseFields,
    type: Schema.Literal("dynamic_tool"),
    toolName: Schema.NullOr(TrimmedNonEmptyString),
    wait: Schema.optional(OrchestrationV2TurnItemWait),
    viewedImagePath: Schema.optional(TrimmedNonEmptyString),
    /** Bounded image metadata for tool output, in asset-index order. */
    outputImages: Schema.optional(
      Schema.Array(
        Schema.Struct({
          mimeType: TrimmedNonEmptyString,
          unavailable: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    input: DynamicToolInput,
    output: Schema.optional(Schema.Unknown),
    overviewAction: Schema.optional(OverviewActionOffer),
    /** Set on the wire when output was withheld; fetch it with getTurnItem. */
    outputOmitted: Schema.optional(Schema.Boolean),
  }),
]);
export type OrchestrationV2TurnItemJson = typeof OrchestrationV2TurnItemJson.Type;

export const OrchestrationV2ProjectedTurnItemJson = OrchestrationV2ProjectedTurnItem.mapFields(
  (fields) => ({
    ...fields,
    item: OrchestrationV2TurnItemJson,
  }),
);
export type OrchestrationV2ProjectedTurnItemJson = typeof OrchestrationV2ProjectedTurnItemJson.Type;

export const OrchestrationV2ThreadProjectionJson = OrchestrationV2ThreadProjection.mapFields(
  (fields) => ({
    ...fields,
    thread: OrchestrationV2AppThreadJson,
    runs: Schema.Array(OrchestrationV2RunJson),
    attempts: Schema.Array(OrchestrationV2RunAttemptJson),
    nodes: Schema.Array(OrchestrationV2ExecutionNodeJson),
    subagents: Schema.Array(OrchestrationV2SubagentJson),
    providerSessions: Schema.Array(OrchestrationV2ProviderSessionJson),
    providerThreads: Schema.Array(OrchestrationV2ProviderThreadJson),
    providerTurns: Schema.Array(OrchestrationV2ProviderTurnJson),
    runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequestJson),
    messages: Schema.Array(OrchestrationV2ConversationMessageJson),
    plans: Schema.Array(OrchestrationV2PlanArtifact),
    turnItems: turnItemArray(OrchestrationV2TurnItemJson),
    checkpointScopes: Schema.Array(OrchestrationV2CheckpointScopeJson),
    checkpoints: Schema.Array(OrchestrationV2CheckpointJson),
    contextHandoffs: Schema.Array(OrchestrationV2ContextHandoffJson),
    contextTransfers: Schema.Array(OrchestrationV2ContextTransferJson),
    visibleTurnItems: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItemJson,
      OrchestrationV2ProjectedTurnItemJson.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItemJson.members, "type"),
      })),
    ),
    updatedAt: Schema.DateTimeUtcFromString,
  }),
);
export type OrchestrationV2ThreadProjectionJson = typeof OrchestrationV2ThreadProjectionJson.Type;

export const OrchestrationV2PendingRuntimeRequestSummaryJson =
  OrchestrationV2PendingRuntimeRequestSummary.mapFields((fields) => ({
    ...fields,
    createdAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationV2PendingRuntimeRequestSummaryJson =
  typeof OrchestrationV2PendingRuntimeRequestSummaryJson.Type;

export const OrchestrationV2LatestVisibleMessageSummaryJson =
  OrchestrationV2LatestVisibleMessageSummary.mapFields((fields) => ({
    ...fields,
    updatedAt: Schema.DateTimeUtcFromString,
  }));
export type OrchestrationV2LatestVisibleMessageSummaryJson =
  typeof OrchestrationV2LatestVisibleMessageSummaryJson.Type;

// A command in progress has a nested timestamp. It also crosses the disk
// boundary when a shell is saved without a transport codec.
const OrchestrationV2ThreadShellStepJson = OrchestrationV2ThreadShellStep.mapFields((fields) => ({
  ...fields,
  startedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));

export const OrchestrationV2ThreadShellJson = OrchestrationV2ThreadShell.mapFields((fields) => ({
  ...fields,
  pinnedMessages: Schema.optional(Schema.Array(ThreadPinnedMessageJson)),
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummaryJson),
  latestVisibleMessage: Schema.NullOr(OrchestrationV2LatestVisibleMessageSummaryJson),
  currentStep: Schema.optional(Schema.NullOr(OrchestrationV2ThreadShellStepJson)),
  latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  activityLastAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  archivedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  settledAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  pinnedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtcFromString,
      }),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}));
export type OrchestrationV2ThreadShellJson = typeof OrchestrationV2ThreadShellJson.Type;

export const OrchestrationV2ShellSnapshotJson = OrchestrationV2ShellSnapshot.mapFields(
  (fields) => ({
    ...fields,
    threads: Schema.Array(OrchestrationV2ThreadShellJson),
    archivedThreads: Schema.Array(OrchestrationV2ThreadShellJson),
  }),
);
export type OrchestrationV2ShellSnapshotJson = typeof OrchestrationV2ShellSnapshotJson.Type;

const OrchestrationV2JsonEventBaseFields = {
  ...OrchestrationV2EventBase.fields,
  occurredAt: Schema.DateTimeUtcFromString,
} as const;

export const OrchestrationV2DomainEventJson = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: OrchestrationV2AppThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literals([
      "thread.archived",
      "thread.unarchived",
      "thread.deleted",
      "thread.settled",
      "thread.unsettled",
      "thread.snoozed",
      "thread.unsnoozed",
      "thread.pinned",
      "thread.auto-settle-set",
      "thread.unpinned",
      "thread.pin-reordered",
      "thread.active-reordered",
      "thread.tool-overrides-updated",
      "thread.visited",
      "thread.marked-unread",
      "thread.pull-request-synced",
      "thread.metadata-updated",
      "thread.runtime-mode-updated",
      "thread.interaction-mode-updated",
      "thread.model-selection-updated",
      "thread.provider-switched",
    ]),
    threadLinkChanged: Schema.optional(Schema.Literal(true)),
    threadLinkResumed: Schema.optional(Schema.Literal(true)),
    payload: OrchestrationV2AppThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("thread.pull-request-link-updated"),
    payload: ThreadPullRequestLink,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.created"),
    payload: OrchestrationV2RunJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.updated"),
    payload: OrchestrationV2RunJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run.background-work-cancelled"),
    payload: OrchestrationV2RunBackgroundWorkCancelled,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run-attempt.created"),
    payload: OrchestrationV2RunAttemptJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("run-attempt.updated"),
    payload: OrchestrationV2RunAttemptJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("node.updated"),
    payload: OrchestrationV2ExecutionNodeJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("subagent.updated"),
    payload: OrchestrationV2SubagentJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literals(["provider-session.attached", "provider-session.updated"]),
    payload: OrchestrationV2ProviderSessionJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("provider-session.detached"),
    payload: OrchestrationV2ProviderSessionDetachedJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("provider-thread.updated"),
    payload: OrchestrationV2ProviderThreadJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("provider-turn.updated"),
    payload: OrchestrationV2ProviderTurnJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("runtime-request.updated"),
    payload: OrchestrationV2RuntimeRequestJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("message.updated"),
    payload: OrchestrationV2ConversationMessageJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("turn-item.updated"),
    payload: OrchestrationV2TurnItemJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("plan.updated"),
    payload: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("checkpoint-scope.created"),
    payload: OrchestrationV2CheckpointScopeJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("checkpoint.captured"),
    payload: OrchestrationV2CheckpointJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("checkpoint.rollback-requested"),
    payload: OrchestrationV2CheckpointRollbackRequestJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("context-handoff.updated"),
    payload: OrchestrationV2ContextHandoffJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("context-transfer.created"),
    payload: OrchestrationV2ContextTransferJson,
  }),
  Schema.Struct({
    ...OrchestrationV2JsonEventBaseFields,
    type: Schema.Literal("context-transfer.updated"),
    payload: OrchestrationV2ContextTransferJson,
  }),
]);
export type OrchestrationV2DomainEventJson = typeof OrchestrationV2DomainEventJson.Type;

export const OrchestrationV2MessageDispatchCommand = Schema.Struct({
  type: Schema.Literal("message.dispatch"),
  notification: Schema.optional(OrchestrationV2Notification),
  ...OrchestrationV2CreationFields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  senderThreadId: Schema.optional(ThreadId),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  /** Seed the temporary title and generate a durable replacement for the first message. */
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  sourcePlanRef: Schema.optional(Schema.Struct({ threadId: ThreadId, planId: PlanId })),
  restartContinuationOfRunId: Schema.optional(RunId),
  usageLimitContinuationOfRunId: Schema.optional(RunId),
  providerRetryContinuationOfRunId: Schema.optional(RunId),
  manualContinuationOfRunId: Schema.optional(RunId),
  /** Keep the clock on a Continue message that has no provider resume or prompt recovery. */
  continueWorkOfRunId: Schema.optional(RunId),
  usageLimitRecoveryRequestId: Schema.optional(CommandId),
  /** Resolve untargeted delivery against the server's serialized thread state. */
  deliveryIntent: Schema.optional(Schema.Literals(["auto", "steer", "restart"])),
  explicitQueue: Schema.optionalKey(Schema.Literal(true)),
  /** Internal notices may use native steering only, without starting or interrupting a turn. */
  steerExistingOnly: Schema.optional(Schema.Boolean),
  delegatedCompletion: Schema.optional(
    Schema.Struct({
      parentRunId: RunId,
      generation: PositiveInt,
      taskIds: Schema.Array(NodeId),
    }),
  ),
  dispatchMode: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("defer_start"),
      workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    }),
    Schema.Struct({ type: Schema.Literal("steer_active"), targetRunId: RunId }),
    Schema.Struct({ type: Schema.Literal("restart_active"), targetRunId: RunId }),
    Schema.Struct({ type: Schema.Literal("queue_after_active") }),
    Schema.Struct({ type: Schema.Literal("start_immediately") }),
  ]),
});

/** Only an actual picker action carries this receipt. It travels with the
 * command, never with a model selection reused by a child, retry or schedule. */
export const ModelPickerChoice = Schema.Struct({
  model: TrimmedNonEmptyString,
  modelPickedAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  effort: Schema.optionalKey(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      value: Schema.NullOr(TrimmedNonEmptyString),
      pickedAt: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
});
export type ModelPickerChoice = typeof ModelPickerChoice.Type;

export const CHAT_TITLE_CHANGED = "This chat was renamed elsewhere.";

export const OrchestrationV2Command = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.create"),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    title: TrimmedNonEmptyString,
    modelPick: Schema.optionalKey(ModelPickerChoice),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    branch: Schema.NullOr(TrimmedNonEmptyString),
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
    toolOverrides: Schema.optional(ThreadToolOverrides),
    remoteParent: Schema.optional(
      Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
    ),
    importedNativeThread: Schema.optional(
      Schema.Struct({
        ref: Schema.Struct({
          driver: ProviderDriverKind,
          nativeId: TrimmedNonEmptyString,
          strength: Schema.Literal("strong"),
        }),
        metadata: Schema.optional(OrchestrationV2ProviderThreadNativeMetadata),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.archive"),
    commandId: CommandId,
    threadId: ThreadId,
    /** Archive only an idle thread that has run nothing since this run. */
    afterRunId: Schema.optional(RunId),
    /**
     * Ids of the monitors the person was told this stops. While a durable job runs that is not
     * among them, or without this field, the server refuses.
     */
    stopsMonitors: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unarchive"),
    commandId: CommandId,
    threadId: ThreadId,
    expectedArchivedAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.delete"),
    commandId: CommandId,
    threadId: ThreadId,
    expectedArchivedAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.settle"),
    commandId: CommandId,
    threadId: ThreadId,
    settledAt: Schema.optional(Schema.DateTimeUtc),
    /** Set when an agent's settle of its own thread lands after that run: a waiting run keeps it. */
    afterRunId: Schema.optional(RunId),
  }),
  /**
   * Server-internal settlement (#8600): dispatched by the settlement sweep,
   * never by clients. Rejected when the thread changed after `snapshotAt` or
   * carries any explicit settled override, so automatic settlement can never
   * race a user action or clobber an explicit un-settle.
   */
  Schema.Struct({
    type: Schema.Literal("thread.auto-settle"),
    commandId: CommandId,
    threadId: ThreadId,
    snapshotAt: Schema.DateTimeUtc,
    settledAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unsettle"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.Literal("user"),
    /** Only undo the settlement the user made. */
    expectedSettledAt: Schema.optional(Schema.DateTimeUtc),
    /** Undo of a settle: the value from before it, so the chat keeps its place and time. */
    unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.snooze"),
    commandId: CommandId,
    threadId: ThreadId,
    snoozedUntil: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unsnooze"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.Literal("user"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.auto-settle.set"),
    commandId: CommandId,
    threadId: ThreadId,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pin"),
    commandId: CommandId,
    threadId: ThreadId,
    // Initial slot in the user-arranged pinned order (see thread.pin.reorder).
    // Optional: clients on pre-reorder servers omit it, and the pinned block
    // falls back to creation order for keyless threads.
    orderKey: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.unpin"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    /** Replaces the thread's tool switches; the next turn starts a session with them. */
    type: Schema.Literal("thread.tool-overrides.set"),
    commandId: CommandId,
    threadId: ThreadId,
    toolOverrides: ThreadToolOverrides,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pin.reorder"),
    commandId: CommandId,
    threadId: ThreadId,
    // Fractional-index key: pinned threads sort lexicographically by these
    // keys, so a drag writes one key to one thread — neighbors are never
    // touched. Clients compute a key that sorts between the dropped
    // position's neighbors. Null restores automatic ordering on Undo.
    orderKey: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.active.reorder"),
    commandId: CommandId,
    threadId: ThreadId,
    orderKey: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.visit"),
    commandId: CommandId,
    threadId: ThreadId,
    /**
     * Watermark of the thread state the viewer has seen (typically the shell's
     * updatedAt). The server keeps the maximum of the stored and supplied
     * values, so replays and out-of-order deliveries cannot move it backwards.
     */
    visitedAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.mark-unread"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.metadata.update"),
    commandId: CommandId,
    threadId: ThreadId,
    accountTipDismissed: Schema.optionalKey(Schema.Literal(true)),
    /** The user opened the model menu that shows Auto's stronger model (`autoModel.outgrown`). */
    autoModelOutgrownSeen: Schema.optionalKey(Schema.Literal(true)),
    /** Mutes or unmutes the chat's notifications. */
    notificationsMuted: Schema.optionalKey(Schema.Boolean),
    title: Schema.optional(TrimmedNonEmptyString),
    /** The title the user started editing, also on a retry. */
    expectedTitle: Schema.optional(TrimmedNonEmptyString),
    /** Kick off (true) or abandon (false) an async title regeneration. */
    regenerateTitle: Schema.optional(Schema.Boolean),
    branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    expectedWorktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    expectedBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    /** Reject unless no message or run has landed on this thread. */
    expectedEmpty: Schema.optional(Schema.Boolean),
    limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecoveryUpdate)),
    /** Link (object) or unlink (null) a pull request (#8160); absent leaves it unchanged. */
    linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
    /** Pin or unpin one message in the chat's pinned messages. */
    messagePin: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        pinned: Schema.Boolean,
        preview: ThreadPinnedMessage.fields.preview,
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.link"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    url: TrimmedNonEmptyString,
    source: ThreadPullRequestLinkSource,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.unlink"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-link.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    snapshot: ThreadPullRequestSnapshot,
    stack: Schema.NullOr(ThreadPullRequestStack),
  }),
  /** Start or stop the server watching a linked pull request for this thread's agent. */
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.watch"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    watching: Schema.Boolean,
    /** Links the pull request first when starting a watch on one the thread has not linked. */
    link: Schema.optional(
      Schema.Struct({ url: TrimmedNonEmptyString, source: ThreadPullRequestLinkSource }),
    ),
    /** A watch that settling or archiving ended goes on from here: the agent is told nothing twice. */
    resume: Schema.optional(ThreadPullRequestWatch),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    snapshotSequence: NonNegativeInt,
    expected: Schema.Struct({
      workspaceRoot: TrimmedNonEmptyString,
      branch: Schema.NullOr(TrimmedNonEmptyString),
      worktreePath: Schema.NullOr(TrimmedNonEmptyString),
      linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
      branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    }),
    branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    linkedPullRequest: Schema.optional(ThreadLinkedPullRequest),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.title.regeneration.complete"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: CommandId,
    title: Schema.optional(TrimmedNonEmptyString),
    titleLook: Schema.optional(ThreadTitleLook),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.runtime-mode.set"),
    commandId: CommandId,
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.interaction-mode.set"),
    commandId: CommandId,
    threadId: ThreadId,
    interactionMode: ProviderInteractionMode,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.model-selection.set"),
    commandId: CommandId,
    threadId: ThreadId,
    modelPick: Schema.optionalKey(ModelPickerChoice),
    modelSelection: ModelSelection,
    /** Apply this pending request immediately, if it is still current. */
    switchNow: Schema.optional(CommandId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    commandId: CommandId,
    threadId: ThreadId,
    providerSessionId: ProviderSessionId,
    reason: Schema.optional(Schema.String),
  }),
  OrchestrationV2MessageDispatchCommand,
  Schema.Struct({
    type: Schema.Literal("prepared-run.release"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    /** Why project setup did not complete; shown on the preparation item and told to the agent. */
    setupNotice: Schema.optional(Schema.String),
  }),
  /** Provider acceptance of a mailbox delivery; distinct from the agent reading its result. */
  Schema.Struct({
    type: Schema.Literal("notification.delivery.accept"),
    commandId: CommandId,
    threadId: ThreadId,
    messageId: MessageId,
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.progress"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    phase: Schema.Literals(["worktree", "setup"]),
    workspaceLaunch: Schema.optional(WorkspaceLaunch),
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    failure: OrchestrationV2ProviderFailure,
  }),
  /** Puts a run whose workspace preparation failed back into preparation. */
  Schema.Struct({
    type: Schema.Literal("prepared-run.retry"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  /** Stops one provider-native child while its owning run keeps working. */
  Schema.Struct({
    type: Schema.Literal("subagent.stop"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    subagentId: NodeId,
  }),
  Schema.Struct({
    type: Schema.Literal("run.interrupt"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    reason: Schema.optional(Schema.String),
    /**
     * Set by the Stop button. Stop also holds the queue, ends the thread's pull request
     * watches, and stops every delegated task under the thread.
     */
    holdQueue: Schema.optional(Schema.Boolean),
    /** Interrupt only this reply, preserving managed helpers, their wakes, and the queue. */
    keepHelpers: Schema.optional(Schema.Boolean),
    /** Deliver this queued user message first after interrupting the reply. */
    sendQueuedRunId: Schema.optionalKey(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("queued-message.promote-to-steer"),
    commandId: CommandId,
    threadId: ThreadId,
    queuedRunId: RunId,
    targetRunId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("queue.resume"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.reorder"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    beforeRunId: Schema.NullOr(RunId),
    /** Resolve the front at dispatch. Older computers still receive the first visible run as an anchor. */
    toFront: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.cancel"),
    retainMessage: Schema.optionalKey(Schema.Literal(true)),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("queued-run.edit"),
    context: Schema.optional(OrchestrationMessageContext),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    text: Schema.String,
    // Full replacement list. Absent = leave the message's attachments as-is,
    // so pre-attachment clients editing text keep the original attachments.
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    /** An answer sent from an open chat must not undo a later archive on another device. */
    requireUnarchived: Schema.optionalKey(Schema.Literal(true)),
    answers: Schema.optional(ProviderUserInputAnswers),
    attachmentsByQuestionId: Schema.optional(UserInputAttachments),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.user-input.dismiss"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  }),
  // The user is working on the question: its wait for an answer starts over. Only sent to
  // servers with the `questionKeepOpen` capability.
  Schema.Struct({
    type: Schema.Literal("thread.user-input.keep-open"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    commandId: CommandId,
    threadId: ThreadId,
    scopeId: CheckpointScopeId,
    checkpointId: CheckpointId,
    /** The newest turn the person saw. The undo is refused if a later one is in the chat. */
    throughRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.fork"),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationV2ThreadForkSourcePoint,
    title: Schema.optional(TrimmedNonEmptyString),
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.merge_back"),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    sourcePoint: OrchestrationV2ThreadForkSourcePoint,
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.request"),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    parentThreadId: ThreadId,
    parentRunId: RunId,
    parentNodeId: NodeId,
    task: TrimmedNonEmptyString,
    role: Schema.optional(OrchestrationV2SubagentRole),
    teamBoard: Schema.optional(Schema.Boolean),
    /** Assigned workflow policy travels with the child, independent of its title or model. */
    context: Schema.optional(OrchestrationMessageContext),
    title: Schema.optional(TrimmedNonEmptyString),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    // Omitted behaves as "settled_only" (no wake while the parent has a live
    // run); producers that want fire-and-forget wakes must set "always".
    completionWake: Schema.optional(Schema.Literals(["always", "settled_only"])),
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.wake-policy"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    completionWake: Schema.Literals(["always", "settled_only"]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.completion-delivery.acknowledge"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    observedByRunId: Schema.NullOr(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.completion-delivery.dispose"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.created.record"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    parentRunId: RunId,
    parentNodeId: NodeId,
    targetThreadId: ThreadId,
    targetRunId: Schema.NullOr(RunId),
  }),

  Schema.Struct({
    type: Schema.Literal("provider.switch"),
    commandId: CommandId,
    threadId: ThreadId,
    modelPick: Schema.optionalKey(ModelPickerChoice),
    modelSelection: ModelSelection,
    /** Apply this pending request immediately, if it is still current. */
    switchNow: Schema.optional(CommandId),
  }),
]);
export type OrchestrationV2Command = typeof OrchestrationV2Command.Type;

/**
 * Commands only the server dispatches. They stay out of
 * `OrchestrationV2Command`, the `dispatchCommand` payload, so no client can
 * send them.
 */
const OrchestrationV2InternalCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.created.report"),
    commandId: CommandId,
    threadId: ThreadId,
    startup: Schema.Literals(["started", "still starting", "failed"]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.cancel-requested"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),
  /**
   * Moves app-owned subagents of `fromThreadId`, with their children, to `threadId`'s live
   * run `runId`. The caller holds every listed thread's lock (and remote tasks' locks).
   */
  Schema.Struct({
    type: Schema.Literal("delegated_task.adopt"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    fromThreadId: ThreadId,
    childThreadIds: Schema.Array(ThreadId),
    /** Remote subagent child chats moved with this command. */
    remoteChildThreadIds: Schema.optional(Schema.Array(ThreadId)),
    /** Locked subagents below the moved children; they join the adopter's tree. */
    descendantThreadIds: Schema.Array(ThreadId),
  }),
  /** Updates a remote subagent child thread's recorded parent on the host where it runs. */
  Schema.Struct({
    type: Schema.Literal("thread.remote-parent.reparent"),
    commandId: CommandId,
    threadId: ThreadId,
    parentEnvironmentId: EnvironmentId,
    fromParentThreadId: ThreadId,
    toParentThreadId: ThreadId,
    generation: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    task: OrchestrationV2Subagent,
    /** The owning service delivers this terminal result to the parent independently. */
    completionNotifiedSeparately: Schema.optionalKey(Schema.Boolean),
    /** The server's workflow started it, not the lead's turn, so a Stop of that turn leaves it. */
    workflowStep: Schema.optionalKey(Schema.Boolean),
    /** The parent's live run that is being answered with this terminal result: no wake repeats it. */
    observedByRunId: Schema.optionalKey(RunId),
  }),
  /** Cancels a recovery that can no longer reach its selected provider. */
  Schema.Struct({
    type: Schema.Literal("provider-retry.cancel"),
    exhausted: Schema.optional(Schema.Boolean),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  /**
   * Records what a pull request watch saw, and wakes the agent in the same transaction when
   * `wake` is set. Rejected once the watch started at `startedAt` has ended, and a wake is
   * rejected on a settled or archived thread, so a read that raced either changes nothing.
   */
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-watch.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    startedAt: IsoDateTime,
    /** The watch to record, or null to end it. */
    watch: Schema.NullOr(ThreadPullRequestWatch),
    wake: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        text: Schema.String,
        notification: OrchestrationV2Notification,
      }),
    ),
  }),
  /** Records that the provider rollback `requestId` failed for good. */
  Schema.Struct({
    type: Schema.Literal("checkpoint.rollback.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: CommandId,
    message: TrimmedNonEmptyString,
    /**
     * Set when a restart cut the rewind off. True when some files may be restored: the chat
     * then keeps the message on its last turn, for whoever opens it later.
     */
    filesUncertain: Schema.optional(Schema.Boolean),
  }),
  /**
   * Follows a Stop once its provider returned: background work the settled
   * thread still shows on that provider thread is no longer reported by any
   * provider process, so it is marked interrupted. Only the stopped turn's run
   * and older runs are settled; a later run's work is its own. A subagent target
   * limits repair to that task and its runless child work, using a confirmed
   * provider outcome.
   */
  Schema.Struct({
    type: Schema.Literal("thread.background-work.settle"),
    commandId: CommandId,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(
      Schema.Struct({
        id: NodeId,
        stoppedAt: Schema.DateTimeUtc,
        outcome: Schema.Struct({
          status: Schema.Literals(["completed", "failed", "cancelled"]),
          completedAt: Schema.DateTimeUtc,
          result: Schema.NullOr(Schema.String),
        }),
      }),
    ),
  }),
  /**
   * Stop for one thread, whatever it is doing: interrupts its running turn, holds its queue,
   * ends its pull request watches, and drops pending delegated-task wakes. Nothing to stop is
   * an accepted no-op. Delegated tasks under the thread get their own `thread.stop`.
   */
  Schema.Struct({
    type: Schema.Literal("thread.stop"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.optional(Schema.String),
    /** A delayed workflow stop is valid only for the original turn and its queue. */
    stopRunIds: Schema.optionalKey(Schema.Array(RunId)),
    /** False when the caller already walks the child tasks under its dispatch limit. */
    stopDelegatedTasks: Schema.optional(Schema.Boolean),
  }),
  /**
   * Records or updates a secret an agent asked the user for. Internal so no
   * client can mark a request saved without the value being stored.
   */
  Schema.Struct({
    type: Schema.Literal("secret_request.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    label: TrimmedNonEmptyString,
    reason: Schema.String,
    placeholder: Schema.optional(Schema.String),
    apiKey: Schema.optional(ApiKeyRequest),
    delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
    fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
    secretStatus: OrchestrationV2SecretRequestStatus,
    /** Handle-only notice, committed to the outbox with the answer. Never the value. */
    answerNotice: Schema.optional(Schema.String),
    answerNoticeSummary: Schema.optional(Schema.String),
  }),
  /**
   * Shows questions an agent asked through the `ask_user` tool, for any
   * harness. The agent keeps working; the answer comes back as a message,
   * steering the run when it is still going, as Codex's async questions do.
   */
  Schema.Struct({
    type: Schema.Literal("user_question.ask"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    requestId: RuntimeRequestId,
    turnItemId: TurnItemId,
    questions: Schema.Array(OrchestrationV2UserInputQuestion),
  }),
]);
export type OrchestrationV2InternalCommand = typeof OrchestrationV2InternalCommand.Type;

/** The public decoder strips sourcePath; only validated server delegations can supply it. */
type PreparedDelegatedTaskRequest = Omit<
  Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
  "workspaceStrategy"
> & {
  readonly workspaceStrategy?: OrchestrationV2WorkspacePreparation | undefined;
  /** Recipient-owned files prepared by server intake. Never accepted from a public delegation. */
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  /** Recorded by the intake that resolved Auto. Never accepted from a client. */
  readonly autoModel?: ThreadAutoModel | undefined;
  /** The workflow JSON outbox can launch after its parent settles. Never decoded from a client. */
  readonly workflowAdmission?: true;
};

/** Everything the server's orchestrator accepts: client commands plus internal preparation. */
export type OrchestrationV2ServerCommand =
  | Exclude<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.request"
          | "message.dispatch"
          | "queued-run.cancel"
          | "runtime-request.respond"
          | "thread.archive"
          | "thread.create"
          | "thread.metadata.update"
          | "thread.title.regeneration.complete";
      }
    >
  | (Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }> & {
      /** Schedule withdrawal keeps a person's saved changes in the chat. */
      readonly retainEditedMessage?: true;
    })
  | (Extract<OrchestrationV2Command, { readonly type: "thread.title.regeneration.complete" }> & {
      readonly failure?: string;
    })
  | (Extract<OrchestrationV2Command, { readonly type: "thread.create" }> & {
      readonly worktreePending?: true;
      /** A schedule opening a new chat, including one configured by an agent. */
      readonly scheduledTaskId?: ScheduledTaskId;
      /** Recorded by the launch that resolved Auto. Never accepted from a client. */
      readonly autoModel?: ThreadAutoModel | undefined;
    })
  // An agent can archive a chat only while it is idle, checked under the thread lock.
  | (Extract<OrchestrationV2Command, { readonly type: "thread.archive" }> & {
      readonly creationSource?: "mcp";
    })
  // Only authenticated MCP intake can request a next-turn-only change and supply its notice.
  | (Extract<OrchestrationV2Command, { readonly type: "thread.model-selection.set" }> & {
      readonly creationSource: "mcp";
      readonly switchNow?: never;
      /** A GUI tap receipt is never part of an agent edit, including a user-requested one. */
      readonly modelPick?: never;
      readonly expectedSelection: ModelSelection;
      readonly notice: string;
    })
  | (Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }> & {
      readonly worktreePending?: boolean;
      /** Prepared by owner picture intake. Public metadata commands cannot supply asset references. */
      readonly appearancePatch?: {
        /** Only the title service can attach this compare-and-set suggestion. */
        readonly suggested?: { readonly forTitle: string; readonly code: string };
        readonly picture?: ThreadPicture | null;
        readonly background?: ThreadBackground | null;
      };
      readonly detectedPicture?: DetectedThreadPicture | null;
      /** Auto's stronger model for a chat still on its light pick. Kept once per chat. */
      readonly autoModelOutgrown?: AutoModelRoute;
      /** With `expectedEmpty`: what Auto starts this empty chat on, picked at its first message. */
      readonly autoStart?: Pick<
        OrchestrationV2AppThread,
        "modelSelection" | "runtimeMode" | "interactionMode"
      > & { readonly autoModel: ThreadAutoModel };
    })
  | (Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }> & {
      readonly mcpCallerThreadId?: ThreadId;
      /** Server-side proof of picked option labels (e.g. automatic pick or explicit metadata). */
      readonly selectedOptionLabelsByQuestionId?: Readonly<Record<string, ReadonlyArray<string>>>;
    })
  | (typeof OrchestrationV2MessageDispatchCommand.Type & {
      /** Recheck read receipts under the thread lock before committing a continuation. */
      readonly midTurnReplay?: {
        readonly prompt: string;
        readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
        /** What `prompt` asks again: its files and context stay whatever became of the messages. */
        readonly request?: Pick<OrchestrationV2ConversationMessage, "attachments" | "context">;
      };
      /** The run whose request this automatic retry repeats in its own text. */
      readonly carriesRequestOfRunId?: RunId;
      /** The provider queued but never read this steer. Restore its position on the server. */
      readonly unreadSteer?: {
        readonly runId: RunId;
        readonly afterRunOrdinal: number;
        readonly earlierMessages: ReadonlyArray<MessageId>;
        readonly requestedAt: OrchestrationV2Run["requestedAt"];
      };
      /** Server-owned redelivery after the adapter returned an unsupported steer. */
      readonly declinedSteerTurnId?: ProviderTurnId;
      /** Reserved by the original steer, including while the provider is deciding. */
      readonly steerQueuePosition?: number | undefined;
      /** Server-owned redelivery of a steer the turn refused; the turn stays steerable. */
      readonly refusedSteerTurnId?: ProviderTurnId;
      readonly linkedPeer?: ThreadLinkPeer;
      readonly senderLabel?: string;
      readonly remoteSenderThreadId?: ThreadId;
      readonly mcpAttachmentSend?: true;
      readonly notifySenderOnCompletion?: boolean;
      /** A completion delivered under the recipient's thread lock. */
      readonly threadSendCompletion?: true;
    })
  | PreparedDelegatedTaskRequest
  | Exclude<OrchestrationV2InternalCommand, { readonly type: "user_question.ask" }>
  | (Extract<OrchestrationV2InternalCommand, { readonly type: "user_question.ask" }> & {
      /** Full conditional question sequence for server-stepped `ask_user` follow-up cards. */
      readonly conditionalQuestions?: ReadonlyArray<OrchestrationV2ConditionalUserInputQuestion>;
    });

export const ORCHESTRATION_V2_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  searchThreads: "orchestration.searchThreads",
  searchThreadsStream: "orchestration.searchThreadsStream",
  searchIndexStatus: "orchestration.searchIndexStatus",
  rebuildSearchIndex: "orchestration.rebuildSearchIndex",
  searchThread: "orchestration.searchThread",
  searchThreadStream: "orchestration.searchThreadStream",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  getThreadCatchUp: "orchestration.getThreadCatchUp",
  getThreadShell: "orchestration.getThreadShell",
  getThreadFamily: "orchestration.getThreadFamily",
  getWorktreeThreadIds: "orchestration.getWorktreeThreadIds",
  getThreadProjection: "orchestration.getThreadProjection",
  getWorkflowScript: "orchestration.getWorkflowScript",
  stopWorkflow: "orchestration.stopWorkflow",
  backgroundToolCall: "orchestration.backgroundToolCall",
  stopMonitor: "orchestration.stopMonitor",
  subscribeMonitors: "orchestration.subscribeMonitors",
  getTurnItem: "orchestration.getTurnItem",
  launchThread: "orchestration.launchThread",
  startSubagent: "orchestration.startSubagent",
  subagentTakeoverSources: "orchestration.subagentTakeoverSources",
  takeOverSubagents: "orchestration.takeOverSubagents",
  subscribeArchivedShell: "orchestration.subscribeArchivedShell",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  subscribeCommandOutput: "orchestration.subscribeCommandOutput",
} as const;

export const OrchestrationV2SubscribeCommandOutputInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
});
export type OrchestrationV2SubscribeCommandOutputInput =
  typeof OrchestrationV2SubscribeCommandOutputInput.Type;

/**
 * Output of one command row, separate from the thread stream so it is never
 * persisted as events and only reaches clients that show the row expanded.
 * `replace` carries the whole bounded tail (first frame, or after the client
 * fell behind); `append` extends it. Text is terminal output, not display
 * text: `replace` carries the cleaned tail plus the cursor and style escapes
 * needed to resume, and `append` carries raw chunks. Clients must feed both
 * through `appendTerminalOutput` from `@t3tools/shared/terminalOutput`.
 * The stream ends after a frame with `running: false`.
 */
export const OrchestrationV2CommandOutputFrame = Schema.Struct({
  kind: Schema.Literals(["replace", "append"]),
  text: Schema.String,
  /** Earlier output was dropped to keep the tail bounded. */
  truncated: Schema.Boolean,
  running: Schema.Boolean,
});
export type OrchestrationV2CommandOutputFrame = typeof OrchestrationV2CommandOutputFrame.Type;

export class OrchestrationV2CommandOutputError extends Schema.TaggedError<OrchestrationV2CommandOutputError>()(
  "OrchestrationV2CommandOutputError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationV2ArchivedShellSnapshot = Schema.Struct({
  schemaVersion: PositiveInt,
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectShell),
  /** When this matches the request's knownThreadsDigest, threads is empty and the client keeps its rows. */
  threadsDigest: Schema.optional(TrimmedNonEmptyString),
  threads: Schema.Array(OrchestrationV2ThreadShell),
});
export type OrchestrationV2ArchivedShellSnapshot = typeof OrchestrationV2ArchivedShellSnapshot.Type;

export const OrchestrationV2ArchivedShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationV2ArchivedShellSnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.updated"),
    sequence: NonNegativeInt,
    thread: OrchestrationV2ThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.removed"),
    sequence: NonNegativeInt,
    threadId: ThreadId,
  }),
]);
export type OrchestrationV2ArchivedShellStreamItem =
  typeof OrchestrationV2ArchivedShellStreamItem.Type;

export const OrchestrationV2ThreadLaunchInput = Schema.Struct({
  commandId: CommandId,
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  threadId: Schema.optional(ThreadId),
  reuseExistingThread: Schema.optional(Schema.Boolean),
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  generateTitle: Schema.optional(Schema.Boolean),
  modelPick: Schema.optionalKey(ModelPickerChoice),
  /**
   * Auto: this server picks the model from the first message when the launch creates the chat.
   * `modelSelection` is then what it falls back to, and what older servers simply use.
   */
  autoModel: Schema.optionalKey(Schema.Boolean),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  initialMessage: Schema.optional(
    Schema.Struct({
      messageId: Schema.optional(MessageId),
      text: Schema.String,
      context: Schema.optional(OrchestrationMessageContext),
      attachments: Schema.Array(ChatAttachment),
    }),
  ),
});
export type OrchestrationV2ThreadLaunchInput = typeof OrchestrationV2ThreadLaunchInput.Type;

export const OrchestrationV2ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projection: OrchestrationV2ThreadProjection,
  resumed: Schema.Boolean,
});
export type OrchestrationV2ThreadLaunchResult = typeof OrchestrationV2ThreadLaunchResult.Type;

/** The user starts a subagent in a lead chat themselves, on the model they pick. */
export const OrchestrationV2StartSubagentInput = Schema.Struct({
  commandId: CommandId,
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  /** The lead chat: it gets the card and the result. */
  threadId: ThreadId,
  task: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
});
export type OrchestrationV2StartSubagentInput = typeof OrchestrationV2StartSubagentInput.Type;

export const OrchestrationV2StartSubagentResult = Schema.Struct({
  taskId: NodeId,
  childThreadId: ThreadId,
  /** Where the subagent works: its own copy of a repository, or the lead's folder. */
  workspace: Schema.Literals(["own_copy", "shared"]),
});
export type OrchestrationV2StartSubagentResult = typeof OrchestrationV2StartSubagentResult.Type;

export const OrchestrationV2DispatchCommandResult = Schema.Struct({
  sequence: NonNegativeInt,
  /** The archive this command made, for Undo even after a lost reply. */
  archivedAt: Schema.optional(IsoDateTime),
  /** The settlement to which Undo applies. */
  settledAt: Schema.optional(IsoDateTime),
});
export type OrchestrationV2DispatchCommandResult = typeof OrchestrationV2DispatchCommandResult.Type;

export const OrchestrationV2GetThreadProjectionInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationV2GetThreadProjectionInput =
  typeof OrchestrationV2GetThreadProjectionInput.Type;

export const SHELL_RESUME_MONITOR_THREAD_LIMIT = 256;

export const OrchestrationV2SubscribeShellInput = Schema.Struct({
  /**
   * When provided, the server skips the initial full shell snapshot and instead
   * replays shell events after this sequence before streaming live events.
   * Clients that already hold a cached (or HTTP-loaded) shell snapshot pass its
   * sequence here so the subscription resumes without re-sending the entire
   * projects/threads list (overlapping events are deduped by sequence on the
   * client).
   */
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /** Last synchronized revision of tab, schedule, and box changes. */
  decorationCursor: Schema.optionalKey(ShellDecorationCursor),
  /** Chats the client last saw with monitors, including monitors that may have ended off-stream. */
  refreshMonitorThreadIds: Schema.optionalKey(
    Schema.Array(ThreadId).check(Schema.isMaxLength(SHELL_RESUME_MONITOR_THREAD_LIMIT)),
  ),
  /** Requests a marker between initial catch-up and live delivery. */
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /**
   * Snapshots leave out idle provider-native children; read them with `getThreadFamily`. Send only to
   * servers that advertise `shellThreadFamilies`.
   */
  omitIdleSubagents: Schema.optionalKey(Schema.Boolean),
  /** Requires both shellThreadFamilies and shellAppOwnedSubagentOmission. */
  omitIdleAppOwnedSubagents: Schema.optionalKey(Schema.Boolean),
  /**
   * Digest of resolved project repository identities last received by this client.
   * When it matches the server's current project identities on a caught-up resume,
   * the server omits the redundant project metadata snapshot frame.
   */
  knownProjectIdentities: Schema.optionalKey(Schema.String),
});
export type OrchestrationV2SubscribeShellInput = typeof OrchestrationV2SubscribeShellInput.Type;

export const OrchestrationV2GetThreadFamilyInput = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    /**
     * Only what a view of this one chat starts with: the chat, the parents above it, its working
     * subagents and the newest finished ones. The rest come as ids in `olderFinishedIds`.
     * Servers that predate it answer with the whole family.
     */
    newest: Schema.optionalKey(Schema.Literal(true)),
    /**
     * Only this chat's own records of its finished subagents, in `finishedSubagents`. No rows.
     * Servers that predate it answer with the whole family.
     */
    finished: Schema.optionalKey(Schema.Literal(true)),
  }),
  // For pickers that can target any child, requested only when opened.
  Schema.Struct({
    all: Schema.Literal(true),
    /** Only when each child last ran, in `runs`, for those that ran since. No rows. */
    ranSince: Schema.optionalKey(IsoDateTime),
    /** Only the newest rows of each project, for what follows on from its last work. */
    newestOfProjects: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type OrchestrationV2GetThreadFamilyInput = typeof OrchestrationV2GetThreadFamilyInput.Type;

/** When a subagent's latest run worked, and on which account. */
export const OrchestrationV2SubagentRun = Schema.Struct({
  id: ThreadId,
  providerInstanceId: ProviderInstanceId,
  startedAt: Schema.DateTimeUtc,
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2SubagentRun = typeof OrchestrationV2SubagentRun.Type;

/**
 * The active subagent threads that share the requested thread's `lineage.rootThreadId`: its whole
 * subagent tree, in any run state. An unknown thread has an empty family; a deleted one still
 * names its root. The all-family request returns active children across trees for a picker.
 */
export const OrchestrationV2ThreadFamily = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  threads: Schema.Array(OrchestrationV2ThreadShell),
  /** Finished subagents of the chat whose rows a `newest` answer left out. */
  olderFinishedIds: Schema.optionalKey(Schema.Array(ThreadId)),
  /** With a `newest` answer: the chat's finished subagents on another computer, which has their rows. */
  remoteFinishedIds: Schema.optionalKey(Schema.Array(ThreadId)),
  /** Finished local chats known to be deleted. Archived chats are still readable. */
  deletedFinishedIds: Schema.optionalKey(Schema.Array(ThreadId)),
  /** The answer to `finished`: one record per subagent that has a chat, its texts cut to a line. */
  finishedSubagents: Schema.optionalKey(Schema.Array(OrchestrationV2Subagent)),
  /** The answer to `ranSince`. */
  runs: Schema.optionalKey(Schema.Array(OrchestrationV2SubagentRun)),
});
export type OrchestrationV2ThreadFamily = typeof OrchestrationV2ThreadFamily.Type;

export const OrchestrationV2GetWorktreeThreadIdsInput = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  /** Asks for `looseCommits` too, which takes a Git command. */
  countLooseCommits: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2GetWorktreeThreadIdsInput =
  typeof OrchestrationV2GetWorktreeThreadIdsInput.Type;

/** Active and archived threads on a worktree path, including subagent children a shell may leave out. */
export const OrchestrationV2WorktreeThreadIds = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
  /** The parent of each of them that is a subagent. Deleting a chat deletes its subagents. */
  subagentParents: Schema.optionalKey(Schema.Record(Schema.String, ThreadId)),
  /** Commits checked out there that are on no branch, tag or remote: they go with the worktree. */
  looseCommits: Schema.optionalKey(NonNegativeInt),
  ignoredEntries: Schema.optionalKey(Schema.Array(Schema.String)),
  moreIgnored: Schema.optionalKey(Schema.Boolean),
  /** Relative paths that would be lost. Null when the server could not check. */
  nestedRepositories: Schema.optionalKey(Schema.NullOr(WorktreeRepositories)),
  keptPath: Schema.optionalKey(Schema.String),
});
export type OrchestrationV2WorktreeThreadIds = typeof OrchestrationV2WorktreeThreadIds.Type;

export const OrchestrationV2SubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * When provided, the server skips the initial snapshot frame and instead
   * replays events after this sequence before streaming live events. Clients
   * that load the snapshot over HTTP pass the snapshot's sequence here so the
   * live subscription resumes without a gap (overlapping events are deduped by
   * sequence on the client).
   */
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /** Requests a marker between initial catch-up and live delivery. */
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /** Allows snapshot fallbacks to contain a bounded, pageable history window. */
  acceptBoundedSnapshot: Schema.optionalKey(Schema.Boolean),
  /**
   * Allows bounded snapshot fallbacks to omit `projection.turnItems` entries
   * that repeat local visible rows. See `turnItemsOmitLocalVisible`.
   */
  acceptCompactTurnItems: Schema.optionalKey(Schema.Boolean),
  /** Recent user turns in bounded fallbacks, clamped by the server to [1, 10]. */
  snapshotUserTurnLimit: Schema.optionalKey(Schema.Int),
  /** The client restores `*Omitted` bodies from records it already holds. */
  acceptDedupedBodies: Schema.optionalKey(Schema.Boolean),
  acceptCompactIds: Schema.optionalKey(Schema.Boolean),
  /** Accept append-only message text relative to a record delivered on this subscription. */
  acceptTextAppends: Schema.optionalKey(Schema.Boolean),
  /** Older clients only understand suffixes on message.updated, not streaming turn items. */
  acceptTurnItemTextAppends: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SubscribeThreadInput = typeof OrchestrationV2SubscribeThreadInput.Type;

/**
 * Server-side only: set it on a response for a client that opted in, and the
 * `withRecordIdTable` codec sends that response with an ID table.
 */
const IdTableMarker = Schema.optionalKey(Schema.Literal(true));

export const OrchestrationV2ThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projection: OrchestrationV2ThreadProjection,
  /**
   * Progressive history metadata. Omitted on full-projection caches and older
   * clients. When present with hasMoreHistory/cursor, the projection is a
   * bounded window and must not be treated as a complete timeline.
   */
  historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  hasMoreHistory: Schema.optionalKey(Schema.Boolean),
  /**
   * Max local turn ordinal from the authoritative full projection at snapshot
   * time. Optional for backward-compatible warm cache entries.
   */
  latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type OrchestrationV2ThreadDetailSnapshot = typeof OrchestrationV2ThreadDetailSnapshot.Type;

/**
 * Progressive cold open: full control-plane projection arrays with only a
 * recent window of timeline rows. `historyCursor` is opaque; clients must not
 * parse it. Resume live events with `afterSequence = snapshotSequence`.
 */
export const OrchestrationV2ThreadBoundedSnapshot = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    projection: OrchestrationV2ThreadProjection,
    historyCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    /**
     * Max local turn ordinal over the authoritative full projection turnItems.
     * Clients use this as a partial-timeline watermark when the bounded window
     * has no local rows (inherited-only).
     */
    latestLocalTurnOrdinal: Schema.NullOr(NonNegativeInt),
    /**
     * Set only for clients that opted in: `projection.turnItems` omits the items
     * of local visible rows, which lead the full list. Clients must restore them
     * with `boundedSnapshotProjection` before using the projection.
     */
    turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
    idTable: IdTableMarker,
  }),
  () => "projection",
);
export type OrchestrationV2ThreadBoundedSnapshot = typeof OrchestrationV2ThreadBoundedSnapshot.Type;

const HistoryItemKey = Schema.Struct({
  id: TurnItemId,
  ordinal: NonNegativeInt,
  threadId: Schema.optionalKey(ThreadId),
  type: Schema.optionalKey(Schema.Literal("fork")),
});

/** Older timeline page for progressive history. Rows are chronological. */
export const OrchestrationV2ThreadHistoryPage = withRecordIdTable(
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    /** A conversation request that opted into receiving a full intermediate page. */
    includesActivity: Schema.optionalKey(Schema.Literal(true)),
    /** The skipped range is [next, anchor) in timeline order. */
    jump: Schema.optionalKey(
      Schema.Struct({
        next: HistoryItemKey,
        anchor: HistoryItemKey,
        /** Oldest source first. Only clients requesting around=2 can order fork windows. */
        forkOrder: Schema.optionalKey(Schema.Array(ThreadId)),
      }),
    ),
    /** First contiguous item when interrupt dependencies precede the page. */
    pageStart: Schema.optionalKey(TurnItemId),
    items: projectedTurnItemArray(
      OrchestrationV2ProjectedTurnItem,
      OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
        ...fields,
        item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
      })),
    ),
    /**
     * The checkpoints of the page's own turns, which list the files each one changed. Left out
     * for a turn that changed too many to send.
     */
    checkpoints: Schema.optionalKey(Schema.Array(OrchestrationV2Checkpoint)),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    hasMoreHistory: Schema.Boolean,
    idTable: IdTableMarker,
  }),
  () => null,
);
export type OrchestrationV2ThreadHistoryPage = typeof OrchestrationV2ThreadHistoryPage.Type;

const knownDomainEventTypes: ReadonlySet<string> = new Set(
  OrchestrationV2DomainEvent.members.flatMap((member) => {
    const type = member.fields.type;
    return "literals" in type ? type.literals : [type.literal];
  }),
);

/** Whether `type` is an {@link OrchestrationV2DomainEvent} discriminant in this build. */
export function isKnownOrchestrationV2EventType(type: string): boolean {
  return knownDomainEventTypes.has(type);
}

/**
 * A thread event whose type this build does not know, or a turn-item.updated
 * carrying a turn item type it does not know. Newer servers add both; older
 * clients decode them to this case and skip them, still advancing their resume
 * cursor, instead of failing the whole subscription. A known type whose payload
 * does not decode still fails. Decode-only: servers never send it.
 */
const OrchestrationV2UnknownThreadStreamEvent = Schema.Struct({
  kind: Schema.Literal("event"),
  sequence: NonNegativeInt,
  event: Schema.Struct({
    type: Schema.String,
    payload: Schema.optional(Schema.Unknown),
  }).check(
    Schema.makeFilter(
      (event) =>
        !knownDomainEventTypes.has(event.type) ||
        (event.type === "turn-item.updated" && isUnknownTurnItem(event.payload)) ||
        "A known event type must decode in full.",
    ),
  ),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      kind: Schema.Literal("unknown-event"),
      sequence: NonNegativeInt,
      eventType: Schema.String,
    }),
    {
      decode: SchemaGetter.transform((item) => ({
        kind: "unknown-event" as const,
        sequence: item.sequence,
        eventType: item.event.type,
      })),
      encode: SchemaGetter.forbidden(() => "Servers never send unknown thread events."),
    },
  ),
);

export const OrchestrationV2ThreadStreamItem = withRecordIdTable(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("synchronized"),
    }),
    Schema.Struct({
      kind: Schema.Literal("snapshot"),
      snapshotSequence: NonNegativeInt,
      projection: OrchestrationV2ThreadProjection,
      /**
       * Progressive history metadata is present on bounded socket fallbacks and
       * absent on legacy-compatible full snapshots.
       */
      historyCursor: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
      hasMoreHistory: Schema.optionalKey(Schema.Boolean),
      latestLocalTurnOrdinal: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
      idTable: IdTableMarker,
    }),
    Schema.Struct({
      kind: Schema.Literal("event"),
      sequence: NonNegativeInt,
      event: OrchestrationV2DomainEvent,
      /** Wire-only message or streaming reply suffix. Restore before applying or saving the event. */
      textAppendFrom: Schema.optionalKey(NonNegativeInt),
    }),
    // After the known arm: union members are tried in order.
    OrchestrationV2UnknownThreadStreamEvent,
  ]),
  (item) => (item.kind === "snapshot" ? "projection" : undefined),
);
export type OrchestrationV2ThreadStreamItem = typeof OrchestrationV2ThreadStreamItem.Type;

export class OrchestrationV2DispatchCommandError extends Schema.TaggedError<OrchestrationV2DispatchCommandError>()(
  "OrchestrationV2DispatchCommandError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    /** The server can confirm this command did not commit its message. */
    notAccepted: Schema.optionalKey(Schema.Literal(true)),
    message: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** A visit has fixed boundaries even after the current read receipt arrives. */
export const ThreadCatchUpInput = Schema.Struct({
  threadId: ThreadId,
  since: IsoDateTime,
  through: IsoDateTime,
  /** Overview may also extend a live job's clipped sidebar line. */
  currentRunId: Schema.optionalKey(RunId),
});
export type ThreadCatchUpInput = typeof ThreadCatchUpInput.Type;
export const ThreadCatchUp = Schema.Struct({
  replies: NonNegativeInt,
  agentsCompleted: NonNegativeInt,
  agentsFailed: NonNegativeInt,
  restarts: NonNegativeInt,
  retries: NonNegativeInt,
  /** Kept separate from finished replies and never counted as a milestone. */
  current: Schema.optionalKey(Schema.Struct({ at: IsoDateTime, text: Schema.String })),
  updates: Schema.Array(
    Schema.Struct({
      at: IsoDateTime,
      text: Schema.String,
    }),
  ),
});
export type ThreadCatchUp = typeof ThreadCatchUp.Type;

export class OrchestrationV2GetThreadProjectionError extends Schema.TaggedError<OrchestrationV2GetThreadProjectionError>()(
  "OrchestrationV2GetThreadProjectionError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2GetShellSnapshotError extends Schema.TaggedError<OrchestrationV2GetShellSnapshotError>()(
  "OrchestrationV2GetShellSnapshotError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2ThreadLaunchError extends Schema.TaggedError<OrchestrationV2ThreadLaunchError>()(
  "OrchestrationV2ThreadLaunchError",
  {
    commandId: CommandId,
    projectId: ProjectId,
    /** The server can confirm this command did not commit its message. */
    notAccepted: Schema.optionalKey(Schema.Literal(true)),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationV2StartSubagentError extends Schema.TaggedError<OrchestrationV2StartSubagentError>()(
  "OrchestrationV2StartSubagentError",
  {
    threadId: ThreadId,
    /** Written for the person who pressed Start. */
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationV2SubagentTakeoverSourcesInput = Schema.Struct({
  /** The chat that would take them over; never listed itself. */
  threadId: ThreadId,
});
export type OrchestrationV2SubagentTakeoverSourcesInput =
  typeof OrchestrationV2SubagentTakeoverSourcesInput.Type;

/** A chat on this computer with subagents still working or holding an unread result. */
export const OrchestrationV2SubagentTakeoverSource = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Its subagent chats that would move. */
  count: NonNegativeInt,
});
export type OrchestrationV2SubagentTakeoverSource =
  typeof OrchestrationV2SubagentTakeoverSource.Type;

export const OrchestrationV2TakeOverSubagentsInput = Schema.Struct({
  commandId: CommandId,
  /** The chat taking over. Results, questions and follow-ups come to it from now on. */
  threadId: ThreadId,
  fromThreadId: ThreadId,
});
export type OrchestrationV2TakeOverSubagentsInput =
  typeof OrchestrationV2TakeOverSubagentsInput.Type;

export const OrchestrationV2TakeOverSubagentsResult = Schema.Struct({
  /** Subagent chats moved. */
  moved: NonNegativeInt,
  /** Why the others stayed, one line each. */
  skipped: Schema.Array(Schema.String),
});
export type OrchestrationV2TakeOverSubagentsResult =
  typeof OrchestrationV2TakeOverSubagentsResult.Type;

export class OrchestrationV2TakeOverSubagentsError extends Schema.TaggedError<OrchestrationV2TakeOverSubagentsError>()(
  "OrchestrationV2TakeOverSubagentsError",
  {
    threadId: ThreadId,
    /** Written for the person who pressed the button. */
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const OrchestrationV2StopWorkflowInput = Schema.Struct({
  threadId: ThreadId,
  subagentId: NodeId,
});
export type OrchestrationV2StopWorkflowInput = typeof OrchestrationV2StopWorkflowInput.Type;

export class OrchestrationV2StopWorkflowError extends Schema.TaggedError<OrchestrationV2StopWorkflowError>()(
  "OrchestrationV2StopWorkflowError",
  {
    threadId: ThreadId,
    subagentId: NodeId,
    reason: Schema.Literals(["not-running", "unsupported", "unavailable", "stop-failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-running":
        return "This workflow is no longer running.";
      case "unsupported":
        return "This agent cannot stop a workflow.";
      case "unavailable":
        return "This workflow is not running in the agent any more.";
      case "stop-failed":
        return "The workflow did not stop. Try again.";
    }
  }
}

/** Running tool calls to move to the background, so a waiting steer is read now. */
export const OrchestrationV2BackgroundToolCallInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  /** Presence opts in to batch handling, even if there are no additional calls. */
  additionalTurnItemIds: Schema.optional(Schema.Array(TurnItemId)),
});
export type OrchestrationV2BackgroundToolCallInput =
  typeof OrchestrationV2BackgroundToolCallInput.Type;

/** Legacy callers still receive void. Check the batch reply first since void accepts any value. */
export const OrchestrationV2BackgroundToolCallResult = Schema.Union([
  Schema.Struct({ handledBatch: Schema.Literal(true) }),
  Schema.Void,
]);
export type OrchestrationV2BackgroundToolCallResult =
  typeof OrchestrationV2BackgroundToolCallResult.Type;

export class OrchestrationV2BackgroundToolCallError extends Schema.TaggedError<OrchestrationV2BackgroundToolCallError>()(
  "OrchestrationV2BackgroundToolCallError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    reason: Schema.Literals(["not-running", "unsupported", "unavailable", "failed"]),
    handledBatch: Schema.optional(Schema.Literal(true)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-running":
        return "This already finished.";
      case "unsupported":
        return "This agent can't move a running command to the background.";
      case "unavailable":
        return "The agent that ran this command is gone.";
      case "failed":
        return "The command did not move to the background. Try again.";
    }
  }
}

export const OrchestrationV2GetWorkflowScriptInput = Schema.Struct({
  threadId: ThreadId,
  /** Absolute path from the workflow's runHandles.scriptPath. The server
   * re-derives containment; the client value is a hint, never trusted. */
  scriptPath: TrimmedNonEmptyString,
});
export type OrchestrationV2GetWorkflowScriptInput =
  typeof OrchestrationV2GetWorkflowScriptInput.Type;

export const OrchestrationV2GetWorkflowScriptResult = Schema.Struct({
  scriptPath: TrimmedNonEmptyString,
  contents: Schema.String,
  truncated: Schema.Boolean,
});
export type OrchestrationV2GetWorkflowScriptResult =
  typeof OrchestrationV2GetWorkflowScriptResult.Type;

/**
 * Shared by every read of a file the Claude harness persisted for a workflow
 * run — the script and each member's transcript. One vocabulary because both
 * reads apply identical containment rules.
 */
const WORKFLOW_FILE_ERROR_MESSAGES = {
  "invalid-path": "This is not a workflow file.",
  "root-unavailable": "The folder with the workflow files is gone.",
  "not-found": "This workflow file is gone.",
  "outside-root": "This file is not one of the workflow's own files, so it is not shown.",
  "wrong-extension": "This is not a workflow file.",
  "not-regular-file": "This is not a workflow file.",
  "changed-during-read": "This file changed while it was opened. Try again.",
  "read-failed": "This workflow file could not be read. Try again.",
} as const;

export class OrchestrationWorkflowFileError extends Schema.TaggedError<OrchestrationWorkflowFileError>()(
  "OrchestrationWorkflowFileError",
  {
    reason: Schema.Literals([
      "invalid-path",
      "root-unavailable",
      "not-found",
      "outside-root",
      "wrong-extension",
      "not-regular-file",
      "changed-during-read",
      "read-failed",
    ]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return WORKFLOW_FILE_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationV2GetTurnItemInput = Schema.Struct({
  threadId: ThreadId,
  itemId: TurnItemId,
  /** The item updatedAt the client last saw. Only keys the client cache. */
  revision: Schema.optional(Schema.String),
});
export type OrchestrationV2GetTurnItemInput = typeof OrchestrationV2GetTurnItemInput.Type;

/** One persisted turn item with its full, size-bounded input and output. */
export const OrchestrationV2GetTurnItemResult = Schema.Struct({
  item: Schema.NullOr(OrchestrationV2TurnItem),
});
export type OrchestrationV2GetTurnItemResult = typeof OrchestrationV2GetTurnItemResult.Type;

const WORKFLOW_SCRIPT_ERROR_MESSAGES = {
  "invalid-path": "This is not a workflow script.",
  "root-unavailable": "The folder with the workflow scripts is gone.",
  "not-found": "The script of this workflow is gone.",
  "outside-root": "This file is not one of the workflow's own scripts, so it is not shown.",
  "not-js": "This is not a workflow script.",
  "not-regular-file": "This is not a workflow script.",
  "changed-during-read": "This file changed while it was opened. Try again.",
  "read-failed": "The script of this workflow could not be read. Try again.",
} as const;

export class OrchestrationGetWorkflowScriptError extends Schema.TaggedError<OrchestrationGetWorkflowScriptError>()(
  "OrchestrationGetWorkflowScriptError",
  {
    reason: Schema.Literals([
      "invalid-path",
      "root-unavailable",
      "not-found",
      "outside-root",
      "not-js",
      "not-regular-file",
      "changed-during-read",
      "read-failed",
    ]),
    scriptPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return WORKFLOW_SCRIPT_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationV2SearchThreadInput = Schema.Struct({
  threadId: ThreadId,
  // Match the skill labels displayed by this client, including custom display names.
  skills: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMaxLength(200)),
        displayName: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
      }),
    ).check(Schema.isMaxLength(1_000)),
  ),
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  index: Schema.optionalKey(NonNegativeInt),
  // Select relative to an entry identity so updates before it do not shift navigation.
  offset: Schema.optionalKey(Schema.Int),
  start: Schema.optionalKey(
    Schema.Struct({ entryId: TrimmedNonEmptyString, occurrence: NonNegativeInt }),
  ),
  /**
   * Also search the names and results on subagents' cards. Their matches carry the id of the
   * card's item, which a client that does not ask for them could not place.
   */
  subagents: Schema.optionalKey(Schema.Boolean),
  /** Subagent cards showing the full report in place of the preview. */
  openReports: Schema.optionalKey(Schema.Array(NodeId)),
});
export type OrchestrationV2SearchThreadInput = typeof OrchestrationV2SearchThreadInput.Type;

export const OrchestrationV2ThreadFindMatch = Schema.Struct({
  entryId: TrimmedNonEmptyString,
  runId: Schema.NullOr(RunId),
  occurrence: NonNegativeInt,
  /** Later sections of an open report draw separately. Matches before this section include the title. */
  report: Schema.optionalKey(Schema.Struct({ index: NonNegativeInt, before: NonNegativeInt })),
});
export const OrchestrationV2SearchThreadResult = Schema.Struct({
  // Omitted by older servers. An early match has no final ordinal or total yet.
  complete: Schema.optionalKey(Schema.Boolean),
  snapshotSequence: NonNegativeInt,
  totalMatches: NonNegativeInt,
  activeIndex: NonNegativeInt,
  match: Schema.NullOr(OrchestrationV2ThreadFindMatch),
  // Counts and identities around the selection let clients step without another round trip.
  navigation: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        entryId: TrimmedNonEmptyString,
        runId: Schema.NullOr(RunId),
        startIndex: NonNegativeInt,
        count: NonNegativeInt,
      }),
    ).check(Schema.isMaxLength(17)),
  ),
});
export type OrchestrationV2SearchThreadResult = typeof OrchestrationV2SearchThreadResult.Type;

export class OrchestrationV2SearchThreadError extends Schema.TaggedError<OrchestrationV2SearchThreadError>()(
  "OrchestrationV2SearchThreadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "This chat could not be searched. Try again.";
  }
}

export const OrchestrationV2RpcSchemas = {
  searchThread: {
    input: OrchestrationV2SearchThreadInput,
    output: OrchestrationV2SearchThreadResult,
  },
  dispatchCommand: {
    input: OrchestrationV2Command,
    output: OrchestrationV2DispatchCommandResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  getArchivedShellSnapshot: {
    input: Schema.Struct({
      /** Null requests a first digest. Older clients omit this and always receive all rows. */
      knownThreadsDigest: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    }),
    output: OrchestrationV2ArchivedShellSnapshot,
  },
  getThreadCatchUp: {
    input: ThreadCatchUpInput,
    output: ThreadCatchUp,
  },
  getThreadShell: {
    input: Schema.Struct({ threadId: ThreadId }),
    output: Schema.NullOr(OrchestrationV2ThreadShell),
  },
  getThreadFamily: {
    input: OrchestrationV2GetThreadFamilyInput,
    output: OrchestrationV2ThreadFamily,
  },
  getWorktreeThreadIds: {
    input: OrchestrationV2GetWorktreeThreadIdsInput,
    output: OrchestrationV2WorktreeThreadIds,
  },
  getThreadProjection: {
    input: OrchestrationV2GetThreadProjectionInput,
    output: OrchestrationV2ThreadProjection,
  },
  stopWorkflow: {
    input: OrchestrationV2StopWorkflowInput,
    output: Schema.Void,
  },
  backgroundToolCall: {
    input: OrchestrationV2BackgroundToolCallInput,
    output: OrchestrationV2BackgroundToolCallResult,
  },
  getWorkflowScript: {
    input: OrchestrationV2GetWorkflowScriptInput,
    output: OrchestrationV2GetWorkflowScriptResult,
  },
  getTurnItem: {
    input: OrchestrationV2GetTurnItemInput,
    output: OrchestrationV2GetTurnItemResult,
  },
  launchThread: {
    input: OrchestrationV2ThreadLaunchInput,
    output: OrchestrationV2ThreadLaunchResult,
  },
  startSubagent: {
    input: OrchestrationV2StartSubagentInput,
    output: OrchestrationV2StartSubagentResult,
  },
  subagentTakeoverSources: {
    input: OrchestrationV2SubagentTakeoverSourcesInput,
    output: Schema.Array(OrchestrationV2SubagentTakeoverSource),
  },
  takeOverSubagents: {
    input: OrchestrationV2TakeOverSubagentsInput,
    output: OrchestrationV2TakeOverSubagentsResult,
  },
  subscribeArchivedShell: {
    input: Schema.Struct({}),
    output: OrchestrationV2ArchivedShellStreamItem,
  },
  subscribeShell: {
    input: OrchestrationV2SubscribeShellInput,
    output: OrchestrationV2ShellStreamItem,
  },
  subscribeThread: {
    input: OrchestrationV2SubscribeThreadInput,
    output: OrchestrationV2ThreadStreamItem,
  },
  subscribeCommandOutput: {
    input: OrchestrationV2SubscribeCommandOutputInput,
    output: OrchestrationV2CommandOutputFrame,
  },
} as const;

export const ProviderReplayEntry = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("expect_outbound"),
    label: Schema.optional(TrimmedNonEmptyString),
    frame: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal("emit_inbound"),
    label: Schema.optional(TrimmedNonEmptyString),
    frame: Schema.Unknown,
    afterMs: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_exit"),
    status: Schema.Literals(["success", "error", "cancelled"]),
    error: Schema.optional(Schema.Unknown),
  }),
]);
export type ProviderReplayEntry = typeof ProviderReplayEntry.Type;

export const ProviderReplayTranscript = Schema.Struct({
  provider: TrimmedNonEmptyString,
  protocol: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  scenario: TrimmedNonEmptyString,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
export type ProviderReplayTranscript = typeof ProviderReplayTranscript.Type;

export const ProviderReplayTranscriptHeader = Schema.Struct({
  type: Schema.Literal("transcript_start"),
  provider: TrimmedNonEmptyString,
  protocol: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  scenario: TrimmedNonEmptyString,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type ProviderReplayTranscriptHeader = typeof ProviderReplayTranscriptHeader.Type;

export const ProviderReplayNdjsonRecord = Schema.Union([
  ProviderReplayTranscriptHeader,
  ProviderReplayEntry,
]);
export type ProviderReplayNdjsonRecord = typeof ProviderReplayNdjsonRecord.Type;
