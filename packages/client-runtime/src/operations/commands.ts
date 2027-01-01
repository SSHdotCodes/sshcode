import { expandDebugCommand } from "@t3tools/shared/debugCommand";
import {
  collectComposerContextReferences,
  remapComposerContextAttachments,
} from "@t3tools/shared/composerContextReferences";
import {
  type ThreadLinkedPullRequest,
  CommandId,
  providerSteeringExecution,
  CheckpointId,
  CheckpointScopeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2CheckpointUnavailableError,
  OrchestrationV2MessageDispatchCommand,
  OrchestrationV2ThreadLaunchInput,
  WS_METHODS,
  type ChatAttachment,
  type MessageId,
  type ModelSelection,
  type ModelPickerChoice,
  type NodeId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2Command,
  type OrchestrationV2DispatchCommandResult,
  type OrchestrationV2CreationSource,
  type PlanId,
  type ProjectId,
  type ProjectIconOverride,
  type ProjectScript,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type ProviderUserInputAnswers,
  type RunId,
  type RuntimeMode,
  type RuntimeRequestId,
  ThreadId,
  type ThreadToolOverrides,
  type ThreadEnvMode,
  type UploadChatAttachment,
} from "@t3tools/contracts";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { backgroundWorkInterruptTarget } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Crypto from "effect/Crypto";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { getInitialServerConfig, request } from "../rpc/client.ts";
import {
  awaitSendSession,
  sendConnectedCommand,
  sendWithSocketRecovery,
  withSendTimeout,
} from "../rpc/pendingSend.ts";
import { checkpointAtTurn } from "../state/threadCheckpoints.ts";
import { deriveThreadRuntime, runToStop } from "../state/threadExecution.ts";

interface CommandMetadata {
  readonly commandId?: CommandId;
  readonly createdAt?: string;
  readonly creationSource?: OrchestrationV2CreationSource;
}

export interface CreateProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly createWorkspaceRootIfMissing?: boolean;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
}

export interface UpdateProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly autoPull?: boolean;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly faviconPath?: string | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
}

export interface DeleteProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly force?: boolean;
}

export interface CreateThreadInput extends CommandMetadata {
  readonly modelPick?: ModelPickerChoice;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

export interface ThreadCommandInput extends CommandMetadata {
  readonly threadId: ThreadId;
}

export interface ArchiveRowInput extends ThreadCommandInput {
  readonly expectedArchivedAt?: string;
}
export type DeleteThreadInput = ArchiveRowInput;
export interface ArchiveThreadInput extends ThreadCommandInput {
  /** Ids of the monitors the person was told this stops. */
  readonly stopsMonitors?: ReadonlyArray<string>;
}
export type UnarchiveThreadInput = ArchiveRowInput;
export type SettleThreadInput = ThreadCommandInput;

export interface UnsettleThreadInput extends ThreadCommandInput {
  readonly reason: "user";
  readonly expectedSettledAt?: string;
  /** Undo of a settle: the chat's `unsettledAt` from before it. Left out, the chat is back "now". */
  readonly unsettledAt?: string | null;
}

export interface PinThreadInput extends ThreadCommandInput {
  /** Initial slot in the user-arranged pinned order; omit to pin keyless. */
  readonly orderKey?: string;
}
export type UnpinThreadInput = ThreadCommandInput;

export interface ReorderPinnedThreadInput extends ThreadCommandInput {
  /** Fractional-index key; null restores automatic ordering on Undo. */
  readonly orderKey: string | null;
}

export interface ReorderActiveThreadInput extends ThreadCommandInput {
  /** Fractional-index key; null restores automatic ordering on Undo. */
  readonly orderKey: string | null;
}

export interface SnoozeThreadInput extends ThreadCommandInput {
  readonly snoozedUntil: string;
}

export interface UnsnoozeThreadInput extends ThreadCommandInput {
  readonly reason: "user";
}

export interface VisitThreadInput extends ThreadCommandInput {
  /** Watermark of the thread state the viewer has seen (ISO timestamp). */
  readonly visitedAt: string;
}

export type MarkThreadUnreadInput = ThreadCommandInput;

export interface UpdateThreadMetadataInput extends ThreadCommandInput {
  readonly modelPick?: ModelPickerChoice;
  readonly accountTipDismissed?: true;
  /** The model menu that offers Auto's stronger model was opened. */
  readonly autoModelOutgrownSeen?: true;
  /** Mutes or unmutes the chat's notifications on every device. */
  readonly notificationsMuted?: boolean;
  readonly limitRecovery?: import("@t3tools/contracts").OrchestrationV2LimitRecoveryUpdate | null;
  readonly title?: string;
  readonly expectedTitle?: string;
  readonly modelSelection?: ModelSelection;
  /** Applied after the model succeeds, before the next queued thread command. */
  readonly fallbackRuntimeMode?: RuntimeMode;
  readonly switchNow?: CommandId;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  /** Kick off an async title regeneration for the thread. */
  readonly regenerateTitle?: boolean;
  /** Link (object) or unlink (null) a pull request (#8160). */
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null;
  /** Apply only while no message or run has landed on the thread. */
  readonly expectedEmpty?: boolean;
}

export interface StartSubagentInput extends CommandMetadata {
  /** The lead chat: it gets the card and the result. */
  readonly threadId: ThreadId;
  readonly task: string;
  readonly modelSelection: ModelSelection;
}

export interface SetThreadRuntimeModeInput extends ThreadCommandInput {
  readonly runtimeMode: RuntimeMode;
}

export interface SetThreadInteractionModeInput extends ThreadCommandInput {
  readonly interactionMode: ProviderInteractionMode;
}

export interface SetThreadToolOverridesInput extends ThreadCommandInput {
  readonly toolOverrides: ThreadToolOverrides;
}

interface StartThreadBootstrap {
  readonly createThread?: {
    readonly modelPick?: ModelPickerChoice;
    /** Auto: the server picks the model, and `modelSelection` is what it falls back to. */
    readonly autoModel?: boolean;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly createdAt: string;
  };
  readonly prepareWorktree?: {
    /** V2 worktree launches always fail rather than falling back to the project checkout. */
    readonly requireWorktree?: boolean;
    readonly projectCwd: string;
    readonly baseBranch: string;
    readonly branch?: string;
    readonly startFromOrigin?: boolean;
  };
  readonly runSetupScript?: boolean;
}

export interface StartThreadTurnInput extends ThreadCommandInput {
  readonly manualContinuationOfRunId?: RunId;
  readonly continueWorkOfRunId?: RunId;
  readonly message: {
    readonly messageId: MessageId;
    readonly role: "user";
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext;
  };
  readonly modelSelection?: ModelSelection;
  readonly titleSeed?: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly bootstrap?: StartThreadBootstrap;
  readonly sourceProposedPlan?: { readonly threadId: ThreadId; readonly planId: PlanId };
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart" | "start";
  /** Replay the same command after a lost socket. The phone outbox handles its own retries. */
  readonly resendAfterSocketLoss?: boolean;
  /** Called right before each try leaves. A turn that fails before the first cannot have arrived. */
  readonly onSend?: () => void;
}

export class ForegroundReplyStarted extends Data.TaggedError("ForegroundReplyStarted") {
  override readonly message = "A reply started. Check the chat before stopping it.";
}

export interface InterruptThreadTurnInput extends ThreadCommandInput {
  readonly runId?: RunId;
  readonly subagentId?: NodeId;
  /** A confirmation for background work does not cover a new reply. */
  readonly backgroundOnly?: boolean;
  readonly keepHelpers?: boolean;
  readonly sendQueuedRunId?: RunId;
  /** Temporary caller compatibility while UI naming moves from turns to runs. */
  readonly turnId?: string;
}

export interface RespondToThreadApprovalInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision;
}

export interface RespondToThreadUserInputInput extends ThreadCommandInput {
  readonly requireUnarchived?: boolean;
  readonly resendAfterSocketLoss?: boolean;
  readonly requestId: RuntimeRequestId;
  readonly answers: ProviderUserInputAnswers;
  readonly attachmentsByQuestionId?: import("@t3tools/contracts").UserInputAttachments;
}

export interface DismissThreadUserInputInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
}

export interface KeepThreadUserInputOpenInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
}

export interface RevertThreadCheckpointInput extends ThreadCommandInput {
  /** @deprecated A rewind is always sent again after a lost socket. */
  readonly resendAfterSocketLoss?: boolean;
  readonly restoreFiles?: boolean;
  readonly checkpointId?: string;
  readonly scopeId?: string;
  readonly turnCount?: number;
  /** The newest run the chat showed (`newestRunOrdinal`). The server refuses if there is a later one. */
  readonly throughRunOrdinal?: number;
  /** The open chat may already identify the target. Older pages can lack its checkpoint. */
  readonly knownCheckpoints?: ReadonlyArray<OrchestrationV2Checkpoint>;
}

export type StopThreadSessionInput = ThreadCommandInput;

export interface ForkThreadFromRunInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
  readonly title?: string;
}

export interface MergeThreadBackInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
}

export interface ReorderQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
  readonly beforeRunId: RunId | null;
  readonly toFront?: true;
}

export interface PromoteQueuedRunInput extends ThreadCommandInput {
  readonly queuedRunId: RunId;
  readonly targetRunId: RunId;
}

export interface CancelQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
}

export interface RetryWorkspacePreparationInput extends ThreadCommandInput {
  readonly runId: RunId;
}

export interface EditQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
  readonly text: string;
  /**
   * Full replacement attachment list for the queued message. Omitted =
   * text-only edit that leaves attachments untouched. `dataUrl` entries are
   * persisted against `messageId` (the queued run's user message) before
   * dispatch, so `messageId` is required whenever attachments are present.
   */
  readonly edit?: {
    readonly messageId: MessageId;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext;
  };
}

export const allocateCommandId = Effect.fn("EnvironmentCommands.allocateCommandId")(function* (
  input: CommandMetadata,
) {
  if (input.commandId !== undefined) return input.commandId;
  const crypto = yield* Crypto.Crypto;
  return CommandId.make(yield* crypto.randomUUIDv4().pipe(Effect.orDie));
});

const dispatch = (command: OrchestrationV2Command) =>
  request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command);

const getProjection = (threadId: ThreadId) =>
  request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, { threadId });

const supportsServerResolvedCommandContext = Effect.fn(
  "EnvironmentCommands.supportsServerResolvedCommandContext",
)(function* () {
  const config = yield* getInitialServerConfig();
  return config.environment.capabilities.serverResolvedCommandContext === true;
});

const persistAttachments = Effect.fn("EnvironmentCommands.persistAttachments")(function* (
  threadId: ThreadId,
  messageId: MessageId,
  attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>,
) {
  const stored = attachments.filter(
    (attachment): attachment is ChatAttachment => !("dataUrl" in attachment),
  );
  const uploads = attachments.filter(
    (attachment): attachment is UploadChatAttachment => "dataUrl" in attachment,
  );
  if (uploads.length === 0) return stored;
  const result = yield* request(WS_METHODS.assetsPersistChatAttachments, {
    threadId,
    messageId,
    attachments: uploads,
  });
  if (stored.length === 0) return result.attachments;
  const byUpload = new Map(
    uploads.map((attachment, index) => [attachment, result.attachments[index]]),
  );
  return attachments.flatMap((attachment) => {
    if (!("dataUrl" in attachment)) return [attachment];
    const persisted = byUpload.get(attachment);
    return persisted === undefined ? [] : [persisted];
  });
});

const mutateProject = Effect.fn("EnvironmentCommands.mutateProject")(function* (
  mutation:
    | {
        readonly type: "project.create";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
        readonly createWorkspaceRootIfMissing?: boolean;
        readonly defaultModelSelection?: ModelSelection | null;
        readonly scripts?: ReadonlyArray<ProjectScript>;
      }
    | {
        readonly type: "project.update";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly title?: string;
        readonly workspaceRoot?: string;
        readonly defaultModelSelection?: ModelSelection | null;
        readonly scripts?: ReadonlyArray<ProjectScript>;
      }
    | {
        readonly type: "project.delete";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly force?: boolean;
      },
) {
  return yield* request(WS_METHODS.projectsMutate, mutation);
});

export const createProject = Effect.fn("EnvironmentCommands.createProject")(function* (
  input: CreateProjectInput,
) {
  return yield* mutateProject({
    type: "project.create",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.createWorkspaceRootIfMissing === undefined
      ? {}
      : { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }),
    ...(input.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: input.defaultModelSelection }),
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
  });
});

export const updateProject = Effect.fn("EnvironmentCommands.updateProject")(function* (
  input: UpdateProjectInput,
) {
  return yield* mutateProject({
    type: "project.update",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
    ...(input.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: input.defaultModelSelection }),
    ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
    ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
    ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
    ...(input.defaultThreadEnvMode === undefined
      ? {}
      : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
  });
});

export const deleteProject = Effect.fn("EnvironmentCommands.deleteProject")(function* (
  input: DeleteProjectInput,
) {
  return yield* mutateProject({
    type: "project.delete",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    ...(input.force === undefined ? {} : { force: input.force }),
  });
});

export const createThread = Effect.fn("EnvironmentCommands.createThread")(function* (
  input: CreateThreadInput,
) {
  return yield* dispatch({
    type: "thread.create",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    ...(input.modelPick && { modelPick: input.modelPick }),
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    branch: input.branch,
    worktreePath: input.worktreePath,
  });
});

function simpleThreadCommand(
  type: "thread.delete" | "thread.unarchive" | "thread.settle" | "thread.pin" | "thread.unpin",
  input: ThreadCommandInput,
  expectedArchivedAt?: string,
) {
  return allocateCommandId(input).pipe(
    Effect.flatMap((commandId) => {
      const attempt = dispatch({
        type,
        commandId,
        threadId: input.threadId,
        ...(expectedArchivedAt !== undefined
          ? { expectedArchivedAt: DateTime.makeUnsafe(expectedArchivedAt) }
          : {}),
      });
      return type === "thread.pin" || type === "thread.unpin"
        ? attempt
        : sendConnectedCommand(attempt);
    }),
  );
}

export const deleteThread = Effect.fn("EnvironmentCommands.deleteThread")(function* (
  input: DeleteThreadInput,
) {
  return yield* simpleThreadCommand("thread.delete", input, input.expectedArchivedAt);
});

export const archiveThread = Effect.fn("EnvironmentCommands.archiveThread")(function* (
  input: ArchiveThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  const result = yield* sendConnectedCommand(
    dispatch({
      type: "thread.archive",
      commandId,
      threadId: input.threadId,
      ...(input.stopsMonitors?.length ? { stopsMonitors: input.stopsMonitors } : {}),
    }),
  );
  return yield* withUndoTime(result, input.threadId, "archivedAt");
});

const withUndoTime = Effect.fnUntraced(function* (
  result: OrchestrationV2DispatchCommandResult,
  threadId: ThreadId,
  field: "archivedAt" | "settledAt",
) {
  if (result[field] !== undefined) return result;
  // Earlier servers don't return the time. Read it now, before offering Undo, so both
  // server-side checks and client-side legacyEditChecks know which action Undo belongs to.
  // A failed read must not turn an accepted command into a failed one.
  const row = yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadShell, { threadId }).pipe(
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => null),
    // Servers from before `getThreadShell` answer with a defect.
    Effect.catchDefect(() => Effect.succeed(null)),
  );
  const time = row?.[field];
  return time ? { ...result, [field]: DateTime.formatIso(time) } : result;
});

export const unarchiveThread = Effect.fn("EnvironmentCommands.unarchiveThread")(function* (
  input: UnarchiveThreadInput,
) {
  return yield* simpleThreadCommand("thread.unarchive", input, input.expectedArchivedAt);
});

export const settleThread = Effect.fn("EnvironmentCommands.settleThread")(function* (
  input: SettleThreadInput,
) {
  const result = yield* simpleThreadCommand("thread.settle", input);
  return yield* withUndoTime(result, input.threadId, "settledAt");
});

export const pinThread = Effect.fn("EnvironmentCommands.pinThread")(function* (
  input: PinThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  return yield* dispatch({
    type: "thread.pin",
    commandId,
    threadId: input.threadId,
    ...(input.orderKey === undefined ? {} : { orderKey: input.orderKey }),
  });
});

export interface SetThreadAutoSettleInput extends ThreadCommandInput {
  readonly enabled: boolean;
}
export const setThreadAutoSettle = Effect.fn("EnvironmentCommands.setThreadAutoSettle")(function* (
  input: SetThreadAutoSettleInput,
) {
  return yield* dispatch({
    type: "thread.auto-settle.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    enabled: input.enabled,
  });
});

export const reorderPinnedThread = Effect.fn("EnvironmentCommands.reorderPinnedThread")(function* (
  input: ReorderPinnedThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  return yield* dispatch({
    type: "thread.pin.reorder",
    commandId,
    threadId: input.threadId,
    orderKey: input.orderKey,
  });
});

export const reorderActiveThread = Effect.fn("EnvironmentCommands.reorderActiveThread")(function* (
  input: ReorderActiveThreadInput,
) {
  return yield* dispatch({
    type: "thread.active.reorder",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    orderKey: input.orderKey,
  });
});

/** The start of a message as one line, for its pin in the pinned list. */
export function pinnedMessagePreview(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 240 ? line : `${line.slice(0, 239).trimEnd()}…`;
}

export interface SetMessagePinInput extends ThreadCommandInput {
  readonly messageId: import("@t3tools/contracts").MessageId;
  readonly pinned: boolean;
  /** The message's text; its start is kept for the pinned list. */
  readonly text?: string;
}
/** Pins or unpins one message in the chat's pinned messages. */
export const setMessagePin = Effect.fn("EnvironmentCommands.setMessagePin")(function* (
  input: SetMessagePinInput,
) {
  return yield* dispatch({
    type: "thread.metadata.update",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    messagePin: {
      messageId: input.messageId,
      pinned: input.pinned,
      ...(input.pinned && input.text ? { preview: pinnedMessagePreview(input.text) } : {}),
    },
  });
});

export const unpinThread = Effect.fn("EnvironmentCommands.unpinThread")(function* (
  input: UnpinThreadInput,
) {
  return yield* simpleThreadCommand("thread.unpin", input);
});

export const unsettleThread = Effect.fn("EnvironmentCommands.unsettleThread")(function* (
  input: UnsettleThreadInput,
) {
  return yield* sendConnectedCommand(
    dispatch({
      type: "thread.unsettle",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      reason: input.reason,
      ...(input.expectedSettledAt !== undefined
        ? { expectedSettledAt: DateTime.makeUnsafe(input.expectedSettledAt) }
        : {}),
      ...(input.unsettledAt === undefined
        ? {}
        : {
            unsettledAt: input.unsettledAt === null ? null : DateTime.makeUnsafe(input.unsettledAt),
          }),
    }),
  );
});

export const snoozeThread = Effect.fn("EnvironmentCommands.snoozeThread")(function* (
  input: SnoozeThreadInput,
) {
  return yield* sendConnectedCommand(
    dispatch({
      type: "thread.snooze",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      snoozedUntil: input.snoozedUntil,
    }),
  );
});

export const unsnoozeThread = Effect.fn("EnvironmentCommands.unsnoozeThread")(function* (
  input: UnsnoozeThreadInput,
) {
  return yield* sendConnectedCommand(
    dispatch({
      type: "thread.unsnooze",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      reason: input.reason,
    }),
  );
});

export const visitThread = Effect.fn("EnvironmentCommands.visitThread")(function* (
  input: VisitThreadInput,
) {
  return yield* dispatch({
    type: "thread.visit",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    visitedAt: input.visitedAt,
  });
});

export const markThreadUnread = Effect.fn("EnvironmentCommands.markThreadUnread")(function* (
  input: MarkThreadUnreadInput,
) {
  return yield* dispatch({
    type: "thread.mark-unread",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
  });
});

export const updateThreadMetadata = Effect.fn("EnvironmentCommands.updateThreadMetadata")(
  function* (input: UpdateThreadMetadataInput) {
    const commandId = yield* allocateCommandId(input);
    let result = null;
    if (
      input.title !== undefined ||
      input.branch !== undefined ||
      input.worktreePath !== undefined ||
      input.regenerateTitle !== undefined ||
      input.linkedPullRequest !== undefined ||
      input.limitRecovery !== undefined ||
      input.accountTipDismissed === true ||
      input.autoModelOutgrownSeen === true ||
      input.notificationsMuted !== undefined
    ) {
      result = yield* dispatch({
        type: "thread.metadata.update",
        ...(input.limitRecovery === undefined ? {} : { limitRecovery: input.limitRecovery }),
        commandId,
        threadId: input.threadId,
        ...(input.accountTipDismissed === true ? { accountTipDismissed: true } : {}),
        ...(input.autoModelOutgrownSeen === true ? { autoModelOutgrownSeen: true } : {}),
        ...(input.notificationsMuted === undefined
          ? {}
          : { notificationsMuted: input.notificationsMuted }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.expectedTitle === undefined ? {} : { expectedTitle: input.expectedTitle }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
        ...(input.expectedEmpty === true ? { expectedEmpty: true } : {}),
        ...(input.regenerateTitle === undefined ? {} : { regenerateTitle: input.regenerateTitle }),
        ...(input.linkedPullRequest === undefined
          ? {}
          : { linkedPullRequest: input.linkedPullRequest }),
      });
    }
    if (input.modelSelection !== undefined) {
      const type = (yield* supportsServerResolvedCommandContext())
        ? ("thread.model-selection.set" as const)
        : modelSelectionCommandType(
            (yield* getProjection(input.threadId)).thread.providerInstanceId,
            input.modelSelection,
          );
      result = yield* dispatch({
        type,
        commandId: result === null ? commandId : CommandId.make(`${commandId}:model-selection`),
        threadId: input.threadId,
        modelSelection: input.modelSelection,
        ...(input.modelPick && { modelPick: input.modelPick }),
        ...(input.switchNow === undefined ? {} : { switchNow: input.switchNow }),
      });
      if (input.fallbackRuntimeMode !== undefined) {
        result = yield* setThreadRuntimeMode({
          threadId: input.threadId,
          commandId: CommandId.make(`${commandId}:runtime-mode`),
          runtimeMode: input.fallbackRuntimeMode,
        });
      }
    }
    return result ?? { sequence: 0 };
  },
);

export const setThreadRuntimeMode = Effect.fn("EnvironmentCommands.setThreadRuntimeMode")(
  function* (input: SetThreadRuntimeModeInput) {
    return yield* dispatch({
      type: "thread.runtime-mode.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
    });
  },
);

export const setThreadInteractionMode = Effect.fn("EnvironmentCommands.setThreadInteractionMode")(
  function* (input: SetThreadInteractionModeInput) {
    return yield* dispatch({
      type: "thread.interaction-mode.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      interactionMode: input.interactionMode,
    });
  },
);

export const setThreadToolOverrides = Effect.fn("EnvironmentCommands.setThreadToolOverrides")(
  function* (input: SetThreadToolOverridesInput) {
    return yield* dispatch({
      type: "thread.tool-overrides.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      toolOverrides: input.toolOverrides,
    });
  },
);
/** A send ready for the wire. The durable phone outbox can save it after uploads and before submission. */
export const PreparedThreadTurn = Schema.Union([
  OrchestrationV2MessageDispatchCommand,
  OrchestrationV2ThreadLaunchInput.mapFields((fields) => ({ ...fields, threadId: ThreadId })),
]);
export type PreparedThreadTurn = typeof PreparedThreadTurn.Type;

export const prepareThreadTurn = Effect.fn("EnvironmentCommands.prepareThreadTurn")(function* (
  input: StartThreadTurnInput,
) {
  const message = expandDebugCommand(input.message.text, input.message.context);
  const text = message.text;
  const commandId = yield* allocateCommandId(input);
  const attachments = yield* persistAttachments(
    input.threadId,
    input.message.messageId,
    input.message.attachments,
  );
  const context = remapComposerContextAttachments(
    message.context,
    input.message.attachments,
    attachments,
  );
  // Retry only the read, never the attachment upload. The phone outbox owns its retries.
  const readThread = () => {
    const read = getProjection(input.threadId);
    return input.resendAfterSocketLoss ? sendWithSocketRecovery(read) : read;
  };
  const bootstrap = input.bootstrap?.createThread;
  const prepareWorktree = input.bootstrap?.prepareWorktree;
  if (bootstrap !== undefined || prepareWorktree !== undefined) {
    const existingProjection = bootstrap === undefined ? yield* readThread() : null;
    const thread = bootstrap ?? existingProjection!.thread;
    const workspaceStrategy =
      prepareWorktree !== undefined
        ? {
            type: "worktree" as const,
            baseRef: prepareWorktree.baseBranch,
            ...(prepareWorktree.branch === undefined ? {} : { branch: prepareWorktree.branch }),
            ...(prepareWorktree.startFromOrigin === undefined
              ? {}
              : { startFromOrigin: prepareWorktree.startFromOrigin }),
          }
        : bootstrap?.worktreePath
          ? {
              type: "existing_worktree" as const,
              worktreePath: bootstrap.worktreePath,
              ...(bootstrap.branch === null ? {} : { branch: bootstrap.branch }),
            }
          : {
              type: "root" as const,
              ...(bootstrap?.branch === null || bootstrap?.branch === undefined
                ? {}
                : { branch: bootstrap.branch }),
            };
    return {
      commandId,
      creationSource: input.creationSource ?? "web",
      threadId: input.threadId,
      ...(bootstrap === undefined ? { reuseExistingThread: true } : {}),
      projectId: thread.projectId,
      title: input.titleSeed ?? thread.title,
      generateTitle: input.titleSeed !== undefined,
      modelSelection: input.modelSelection ?? thread.modelSelection,
      // With Auto nobody picked this model, so it carries no picker receipt.
      ...(bootstrap?.autoModel === true
        ? { autoModel: true }
        : bootstrap?.modelPick && { modelPick: bootstrap.modelPick }),
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy,
      initialMessage: {
        messageId: input.message.messageId,
        text,
        ...(context ? { context } : {}),
        attachments,
      },
    } satisfies PreparedThreadTurn;
  }

  const requestedMode = input.dispatchMode ?? "auto";
  const continuedWork =
    input.continueWorkOfRunId === undefined
      ? {}
      : { continueWorkOfRunId: input.continueWorkOfRunId };
  if (requestedMode === "start") {
    return {
      type: "message.dispatch",
      commandId,
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      threadId: input.threadId,
      messageId: input.message.messageId,
      ...continuedWork,
      ...(input.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: input.manualContinuationOfRunId }),
      text,
      ...(context ? { context } : {}),
      attachments,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.sourceProposedPlan === undefined
        ? {}
        : { sourcePlanRef: input.sourceProposedPlan }),
      dispatchMode: { type: "start_immediately" },
    } satisfies PreparedThreadTurn;
  }

  const serverResolvesCommandContext = yield* supportsServerResolvedCommandContext();
  const projection = serverResolvesCommandContext ? null : yield* readThread();
  const activeRun = projection?.runs.findLast(
    (run) =>
      run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting",
  );
  const activeProviderThread =
    activeRun === undefined
      ? undefined
      : projection?.providerThreads.find((thread) => thread.id === activeRun.providerThreadId);
  const activeProviderSession =
    activeProviderThread?.providerSessionId === null ||
    activeProviderThread?.providerSessionId === undefined
      ? undefined
      : projection?.providerSessions.find(
          (session) => session.id === activeProviderThread.providerSessionId,
        );
  const dispatchMode = serverResolvesCommandContext
    ? requestedMode === "queue"
      ? ({ type: "queue_after_active" } as const)
      : ({ type: "start_immediately" } as const)
    : activeRun === undefined
      ? ({ type: "start_immediately" } as const)
      : requestedMode === "steer"
        ? ({ type: "steer_active", targetRunId: activeRun.id } as const)
        : requestedMode === "restart"
          ? ({ type: "restart_active", targetRunId: activeRun.id } as const)
          : requestedMode === "queue"
            ? ({ type: "queue_after_active" } as const)
            : providerSteeringExecution(activeProviderSession) !== null
              ? ({ type: "steer_active", targetRunId: activeRun.id } as const)
              : ({ type: "queue_after_active" } as const);
  const shouldSendTitleSeed =
    input.titleSeed !== undefined &&
    (serverResolvesCommandContext || projection?.messages.length === 0);
  return {
    type: "message.dispatch",
    commandId,
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    messageId: input.message.messageId,
    ...continuedWork,
    text,
    ...(context ? { context } : {}),
    attachments,
    ...(shouldSendTitleSeed ? { titleSeed: input.titleSeed } : {}),
    ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    ...(input.sourceProposedPlan === undefined ? {} : { sourcePlanRef: input.sourceProposedPlan }),
    ...(serverResolvesCommandContext && requestedMode !== "queue"
      ? { deliveryIntent: requestedMode }
      : {}),
    dispatchMode,
  } satisfies PreparedThreadTurn;
}, withSendTimeout);

export const submitPreparedThreadTurn = Effect.fn("EnvironmentCommands.submitPreparedThreadTurn")(
  function* (
    turn: PreparedThreadTurn,
    resendAfterSocketLoss = false,
    onSend?: () => void,
    recorded?: Effect.Effect<{ sequence: number }>,
  ) {
    const attempt = Effect.gen(function* () {
      onSend?.();
      if (!("type" in turn)) return yield* request(ORCHESTRATION_V2_WS_METHODS.launchThread, turn);
      if (!recorded) return yield* dispatch(turn);

      // Let the host finish its post-commit work when the live chat answers first.
      // Only this attempt stays alive: socket recovery must not retry a confirmed send.
      const pending = yield* withSendTimeout(dispatch(turn)).pipe(Effect.forkDetach);
      return yield* Effect.raceFirst(Fiber.join(pending), recorded).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(pending)),
      );
    });
    return yield* resendAfterSocketLoss
      ? sendWithSocketRecovery(attempt)
      : withSendTimeout(attempt);
  },
);

export const startThreadTurn = Effect.fn("EnvironmentCommands.startThreadTurn")(function* (
  input: StartThreadTurnInput,
  recorded?: Effect.Effect<{ sequence: number }>,
) {
  if (input.resendAfterSocketLoss) yield* awaitSendSession();
  return yield* submitPreparedThreadTurn(
    yield* prepareThreadTurn(input),
    input.resendAfterSocketLoss,
    input.onSend,
    recorded,
  );
});

/**
 * Stop for the thread's latest work: interrupts the active run, cancels a pending provider
 * retry, or stops a settled run's background work. With no run to stop, it ends the thread's pull request
 * watches, the only background work that has no run.
 */
export const interruptThreadTurn = Effect.fn("EnvironmentCommands.interruptThreadTurn")(function* (
  input: InterruptThreadTurnInput,
) {
  if (input.subagentId !== undefined) {
    const projection = yield* sendConnectedCommand(getProjection(input.threadId));
    const subagent = projection.subagents.find((agent) => agent.id === input.subagentId);
    if (subagent?.runId == null) return { sequence: 0 };
    return yield* sendConnectedCommand(
      dispatch({
        type: "subagent.stop",
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        runId: subagent.runId,
        subagentId: subagent.id,
      }),
    );
  }
  let runId = input.runId ?? (input.turnId as RunId | undefined);
  if (runId === undefined) {
    const projection = yield* getProjection(input.threadId);
    if (input.backgroundOnly) {
      const runtime = deriveThreadRuntime(projection);
      if (runtime?.activeRunId != null && !runtime.waitingOnBackgroundWork)
        return yield* new ForegroundReplyStarted();
    }
    runId = runToStop(projection.runs, input.keepHelpers === true)?.id;
    if (runId === undefined && input.keepHelpers !== true) {
      const recovery = projection.thread.limitRecovery;
      runId =
        recovery?.autoResume && recovery.delegated !== undefined
          ? recovery.runId
          : backgroundWorkInterruptTarget(projection)?.id;
    }
    if (runId === undefined) {
      if (input.keepHelpers === true) return { sequence: 0 };
      let result = { sequence: 0 };
      for (const link of visibleThreadPullRequests(projection.thread.pullRequests ?? [])) {
        if (link.watch === undefined) continue;
        result = yield* dispatch({
          type: "thread.pull-request.watch",
          commandId: yield* allocateCommandId(result.sequence === 0 ? input : {}),
          threadId: input.threadId,
          host: link.host,
          repository: link.repository,
          number: link.number,
          watching: false,
        });
      }
      return result;
    }
  }
  if (runId === undefined) return { sequence: 0 };
  // A Stop lost with its connection would leave the agent working without a word.
  return yield* sendConnectedCommand(
    dispatch({
      type: "run.interrupt",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runId,
      ...(input.sendQueuedRunId !== undefined
        ? { keepHelpers: true, sendQueuedRunId: input.sendQueuedRunId }
        : input.keepHelpers === true
          ? { keepHelpers: true }
          : { holdQueue: true }),
    }),
  );
});

export const respondToThreadApproval = Effect.fn("EnvironmentCommands.respondToThreadApproval")(
  function* (input: RespondToThreadApprovalInput) {
    const attempt = dispatch({
      type: "runtime-request.respond",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
      decision: input.decision,
    });
    return yield* sendWithSocketRecovery(attempt);
  },
);

export const respondToThreadUserInput = Effect.fn("EnvironmentCommands.respondToThreadUserInput")(
  function* (input: RespondToThreadUserInputInput) {
    const attempt = dispatch({
      type: "runtime-request.respond",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
      ...(input.requireUnarchived ? { requireUnarchived: true as const } : {}),
      answers: input.answers,
      ...(input.attachmentsByQuestionId === undefined
        ? {}
        : { attachmentsByQuestionId: input.attachmentsByQuestionId }),
    });
    return yield* input.resendAfterSocketLoss
      ? sendWithSocketRecovery(attempt)
      : withSendTimeout(attempt);
  },
);

export const dismissThreadUserInput = Effect.fn("EnvironmentCommands.dismissThreadUserInput")(
  function* (input: DismissThreadUserInputInput) {
    const attempt = dispatch({
      type: "thread.user-input.dismiss",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
    });
    return yield* sendWithSocketRecovery(attempt);
  },
);

/** The user is working on the question, so the server lets it wait longer. */
export const keepThreadUserInputOpen = Effect.fn("EnvironmentCommands.keepThreadUserInputOpen")(
  function* (input: KeepThreadUserInputOpenInput) {
    return yield* dispatch({
      type: "thread.user-input.keep-open",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
    });
  },
);

export const revertThreadCheckpoint = Effect.fn("EnvironmentCommands.revertThreadCheckpoint")(
  function* (input: RevertThreadCheckpointInput) {
    const atTurn = (checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>) =>
      input.turnCount === undefined ? undefined : checkpointAtTurn(checkpoints, input.turnCount);
    const known = input.knownCheckpoints && atTurn(input.knownCheckpoints);
    let checkpoint =
      input.checkpointId !== undefined && input.scopeId !== undefined
        ? {
            id: CheckpointId.make(input.checkpointId),
            scopeId: CheckpointScopeId.make(input.scopeId),
          }
        : known?.threadId === input.threadId &&
            (known.status === "ready" || known.status === "missing")
          ? known
          : undefined;
    if (!checkpoint || !(yield* supportsServerResolvedCommandContext())) {
      // A bare ordinal can refer to different work after reconnecting.
      const read = getProjection(input.threadId);
      const { checkpoints } = yield* checkpoint || input.throughRunOrdinal !== undefined
        ? sendConnectedCommand(read)
        : read;
      // Another window can replace a turn while its checkpoint is being checked.
      const target = checkpoint;
      const persisted = target
        ? checkpoints.find(
            (candidate) => candidate.id === target.id && candidate.scopeId === target.scopeId,
          )
        : atTurn(checkpoints);
      // A missing checkpoint (no git repository) still rewinds the conversation.
      if (!persisted || (persisted.status !== "ready" && persisted.status !== "missing")) {
        return yield* new OrchestrationV2CheckpointUnavailableError({
          threadId: input.threadId,
          target:
            input.checkpointId === undefined
              ? `run ordinal ${input.turnCount ?? "unknown"}`
              : `checkpoint ${input.checkpointId}`,
        });
      }
      checkpoint = persisted;
    }
    // Only the answer can be lost. The message is gone then, and the caller has to hear of it.
    return yield* sendWithSocketRecovery(
      dispatch({
        type: "checkpoint.rollback",
        ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        scopeId: checkpoint.scopeId,
        checkpointId: checkpoint.id,
        ...(input.throughRunOrdinal === undefined
          ? {}
          : { throughRunOrdinal: input.throughRunOrdinal }),
      }),
    );
  },
);

export const stopThreadSession = Effect.fn("EnvironmentCommands.stopThreadSession")(function* (
  input: StopThreadSessionInput,
) {
  const projection = yield* getProjection(input.threadId);
  const commandId = yield* allocateCommandId(input);
  let result = { sequence: 0 };
  for (const session of projection.providerSessions) {
    result = yield* dispatch({
      type: "provider-session.detach",
      commandId: CommandId.make(`${commandId}:detach:${session.id}`),
      threadId: input.threadId,
      providerSessionId: session.id,
      reason: "client-requested",
    });
  }
  return result;
});

export const forkThreadFromRun = Effect.fn("EnvironmentCommands.forkThreadFromRun")(function* (
  input: ForkThreadFromRunInput,
) {
  return yield* dispatch({
    type: "thread.fork",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "run", runId: input.runId },
    ...(input.title === undefined ? {} : { title: input.title }),
  });
});

/** The user starts a subagent in a lead chat on the model they picked. */
export const startSubagent = Effect.fn("EnvironmentCommands.startSubagent")(function* (
  input: StartSubagentInput,
) {
  return yield* request(ORCHESTRATION_V2_WS_METHODS.startSubagent, {
    commandId: yield* allocateCommandId(input),
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    task: input.task,
    modelSelection: input.modelSelection,
  });
});

export const mergeThreadBack = Effect.fn("EnvironmentCommands.mergeThreadBack")(function* (
  input: MergeThreadBackInput,
) {
  return yield* dispatch({
    type: "thread.merge_back",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "run", runId: input.runId },
  });
});

export const resumeThreadQueue = Effect.fn("EnvironmentCommands.resumeThreadQueue")(function* (
  input: ThreadCommandInput,
) {
  return yield* dispatch({
    type: "queue.resume",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
  });
});

export const reorderQueuedRun = Effect.fn("EnvironmentCommands.reorderQueuedRun")(function* (
  input: ReorderQueuedRunInput,
) {
  return yield* dispatch({
    type: "queued-run.reorder",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
    beforeRunId: input.beforeRunId,
    ...(input.toFront ? { toFront: true } : {}),
  });
});

export const promoteQueuedRun = Effect.fn("EnvironmentCommands.promoteQueuedRun")(function* (
  input: PromoteQueuedRunInput,
) {
  return yield* dispatch({
    type: "queued-message.promote-to-steer",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    queuedRunId: input.queuedRunId,
    targetRunId: input.targetRunId,
  });
});

export const cancelQueuedRun = Effect.fn("EnvironmentCommands.cancelQueuedRun")(function* (
  input: CancelQueuedRunInput,
) {
  return yield* dispatch({
    type: "queued-run.cancel",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
  });
});

export const retryWorkspacePreparation = Effect.fn("EnvironmentCommands.retryWorkspacePreparation")(
  function* (input: RetryWorkspacePreparationInput) {
    return yield* dispatch({
      type: "prepared-run.retry",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runId: input.runId,
    });
  },
);

const prepareQueuedRunEdit = Effect.fn("EnvironmentCommands.prepareQueuedRunEdit")(function* (
  input: EditQueuedRunInput,
) {
  const attachments =
    input.edit === undefined
      ? undefined
      : yield* persistAttachments(input.threadId, input.edit.messageId, input.edit.attachments);
  const suppliedContext = input.edit?.context;
  const expanded = expandDebugCommand(input.text, suppliedContext);
  const missingDebugRefs = new Set(
    collectComposerContextReferences(input.text)
      .filter(
        (reference) =>
          reference.kind === "debug" &&
          !suppliedContext?.records.some((record) => record.contextId === reference.contextId),
      )
      .map((reference) => reference.contextId),
  );
  let sourceContext = suppliedContext;
  if (
    (input.edit === undefined && expanded.context !== suppliedContext) ||
    missingDebugRefs.size > 0
  ) {
    const projection = yield* sendWithSocketRecovery(getProjection(input.threadId));
    const run = projection.runs.find((run) => run.id === input.runId);
    const savedContext = projection.messages.find(
      (message) => message.id === run?.userMessageId,
    )?.context;
    const records =
      input.edit === undefined
        ? savedContext?.records
        : [
            ...(suppliedContext?.records ?? []),
            ...(savedContext?.records.filter(
              (record) => record.kind === "debug" && missingDebugRefs.has(record.contextId),
            ) ?? []),
          ];
    if (records?.length) sourceContext = { version: 1, records };
  }
  const message = expandDebugCommand(input.text, sourceContext);
  const context =
    attachments === undefined
      ? message.context
      : remapComposerContextAttachments(
          message.context,
          input.edit?.attachments ?? [],
          attachments,
        );
  return {
    type: "queued-run.edit",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
    text: message.text,
    ...(attachments === undefined ? {} : { attachments }),
    ...(context ? { context } : {}),
  } satisfies OrchestrationV2Command;
}, withSendTimeout);

export const editQueuedRun = Effect.fn("EnvironmentCommands.editQueuedRun")(function* (
  input: EditQueuedRunInput,
) {
  yield* awaitSendSession();
  return yield* sendWithSocketRecovery(dispatch(yield* prepareQueuedRunEdit(input)));
});

export type LinkThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.link" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export type UnlinkThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.unlink" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const linkThreadPullRequest = Effect.fn("EnvironmentCommands.linkThreadPullRequest")(
  function* (input: LinkThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.link",
      commandId: yield* allocateCommandId(input),
    });
  },
);
export type WatchThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.watch" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const watchThreadPullRequest = Effect.fn("EnvironmentCommands.watchThreadPullRequest")(
  function* (input: WatchThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.watch",
      commandId: yield* allocateCommandId(input),
    });
  },
);
export const unlinkThreadPullRequest = Effect.fn("EnvironmentCommands.unlinkThreadPullRequest")(
  function* (input: UnlinkThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.unlink",
      commandId: yield* allocateCommandId(input),
    });
  },
);
