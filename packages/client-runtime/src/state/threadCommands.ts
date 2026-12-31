import {
  AuthOrchestrationOperateScope,
  authScopeRequiredResponse,
  CommandId,
  EnvironmentAuthorizationError,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";

import { findProjectedMessage } from "./orchestrationV2Projection.ts";
import type { EnvironmentThreadState } from "./threadState.ts";
import { afterDelay } from "./afterDelay.ts";
import { threadArrayIndexMap } from "./shellReducer.ts";
import { createOptimisticThreadLifecycle } from "./threadLifecycle.ts";
import * as DateTime from "effect/DateTime";

import { gotNoAnswer } from "../errors/transport.ts";
import { requestGuarded } from "../rpc/client.ts";
import { sendWithSocketRecovery } from "../rpc/pendingSend.ts";
import { createEnvironmentSessionAtoms, sessionDeniesScope } from "./session.ts";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
} from "./runtime.ts";
import {
  type ThreadCommandInput,
  type ArchiveThreadInput,
  type CancelQueuedRunInput,
  type RetryWorkspacePreparationInput,
  type CreateThreadInput,
  type DeleteThreadInput,
  type EditQueuedRunInput,
  type InterruptThreadTurnInput,
  type MarkThreadUnreadInput,
  type ForkThreadFromRunInput,
  type StartSubagentInput,
  type MergeThreadBackInput,
  type PromoteQueuedRunInput,
  type ReorderQueuedRunInput,
  type LinkThreadPullRequestInput,
  type RespondToThreadApprovalInput,
  type RespondToThreadUserInputInput,
  type DismissThreadUserInputInput,
  type KeepThreadUserInputOpenInput,
  type RevertThreadCheckpointInput,
  type SetThreadInteractionModeInput,
  type SetThreadRuntimeModeInput,
  type PinThreadInput,
  type ReorderPinnedThreadInput,
  type ReorderActiveThreadInput,
  type SetThreadAutoSettleInput,
  type SettleThreadInput,
  type SnoozeThreadInput,
  type StartThreadTurnInput,
  type StopThreadSessionInput,
  type UnarchiveThreadInput,
  type UnlinkThreadPullRequestInput,
  type UnpinThreadInput,
  type SetMessagePinInput,
  type WatchThreadPullRequestInput,
  type UnsettleThreadInput,
  type UnsnoozeThreadInput,
  type UpdateThreadMetadataInput,
  type VisitThreadInput,
  archiveThread,
  cancelQueuedRun,
  createThread,
  deleteThread,
  editQueuedRun,
  interruptThreadTurn,
  forkThreadFromRun,
  startSubagent,
  markThreadUnread,
  mergeThreadBack,
  promoteQueuedRun,
  reorderQueuedRun,
  resumeThreadQueue,
  retryWorkspacePreparation,
  linkThreadPullRequest,
  respondToThreadApproval,
  respondToThreadUserInput,
  dismissThreadUserInput,
  keepThreadUserInputOpen,
  revertThreadCheckpoint,
  setThreadInteractionMode,
  setThreadRuntimeMode,
  setThreadToolOverrides,
  pinThread,
  reorderPinnedThread,
  reorderActiveThread,
  setThreadAutoSettle,
  settleThread,
  snoozeThread,
  startThreadTurn,
  prepareThreadTurn,
  submitPreparedThreadTurn,
  type PreparedThreadTurn,
  stopThreadSession,
  unarchiveThread,
  unlinkThreadPullRequest,
  unpinThread,
  setMessagePin,
  pinnedMessagePreview,
  unsettleThread,
  unsnoozeThread,
  allocateCommandId,
  updateThreadMetadata,
  visitThread,
  watchThreadPullRequest,
} from "../operations/commands.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { awaitSendSession } from "../rpc/pendingSend.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";

export type LoadEarlierThreadHistoryInput = {
  readonly threadId: ThreadId;
  readonly throughEntryId?: string;
  readonly position?: ThreadHistoryController.ThreadHistoryPosition;
};

export type {
  ArchiveThreadInput,
  CancelQueuedRunInput,
  CreateThreadInput,
  DeleteThreadInput,
  EditQueuedRunInput,
  InterruptThreadTurnInput,
  MarkThreadUnreadInput,
  ForkThreadFromRunInput,
  MergeThreadBackInput,
  PromoteQueuedRunInput,
  ReorderQueuedRunInput,
  LinkThreadPullRequestInput,
  RespondToThreadApprovalInput,
  RespondToThreadUserInputInput,
  DismissThreadUserInputInput,
  KeepThreadUserInputOpenInput,
  RevertThreadCheckpointInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  PinThreadInput,
  ReorderPinnedThreadInput,
  ReorderActiveThreadInput,
  SetThreadAutoSettleInput,
  SettleThreadInput,
  SnoozeThreadInput,
  StartThreadTurnInput,
  StopThreadSessionInput,
  ThreadCommandInput,
  UnarchiveThreadInput,
  UnlinkThreadPullRequestInput,
  UnpinThreadInput,
  UnsettleThreadInput,
  UnsnoozeThreadInput,
  UpdateThreadMetadataInput,
  VisitThreadInput,
  WatchThreadPullRequestInput,
} from "../operations/commands.ts";

export function createThreadEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Crypto.Crypto | R, E>,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  onTitleFailure?: (message: string) => void,
  threadStateAtom?: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  // The apps leave the id to this command. After a lost answer the subagent can be at work already,
  // so the same task started again goes out under the id the server knows.
  const unansweredSubagents = new Map<string, CommandId>();
  const subagentStartKey = (environmentId: EnvironmentId, input: StartSubagentInput) =>
    JSON.stringify([environmentId, input.threadId, input.task, input.modelSelection]);
  const startSubagentOnce = Effect.fnUntraced(function* (input: StartSubagentInput) {
    const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const crypto = yield* Crypto.Crypto;
    const key = subagentStartKey(target.environmentId, input);
    const commandId =
      input.commandId ??
      unansweredSubagents.get(key) ??
      CommandId.make(yield* crypto.randomUUIDv4().pipe(Effect.orDie));
    unansweredSubagents.set(key, commandId);
    const answered = Effect.sync(() => unansweredSubagents.delete(key));
    return yield* startSubagent({ ...input, commandId }).pipe(
      Effect.tap(answered),
      Effect.tapError((error) => (gotNoAnswer(error) ? Effect.void : answered)),
    );
  });
  const commands = {
    create: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:create",
      execute: (input: CreateThreadInput) => createThread(input),
      scheduler,
      concurrency,
    }),
    delete: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:delete",
      execute: (input: DeleteThreadInput) => deleteThread(input),
      scheduler,
      concurrency,
    }),
    archive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:archive",
      execute: (input: ArchiveThreadInput) => archiveThread(input),
      scheduler,
      concurrency,
    }),
    unarchive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unarchive",
      execute: (input: UnarchiveThreadInput) => unarchiveThread(input),
      scheduler,
      concurrency,
    }),
    settle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:settle",
      execute: (input: SettleThreadInput) => settleThread(input),
      scheduler,
      concurrency,
    }),
    unsettle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unsettle",
      execute: (input: UnsettleThreadInput) => unsettleThread(input),
      scheduler,
      concurrency,
    }),
    snooze: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:snooze",
      execute: (input: SnoozeThreadInput) => snoozeThread(input),
      scheduler,
      concurrency,
    }),
    unsnooze: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unsnooze",
      execute: (input: UnsnoozeThreadInput) => unsnoozeThread(input),
      scheduler,
      concurrency,
    }),
    pin: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:pin",
      execute: (input: PinThreadInput) => pinThread(input),
      scheduler,
      concurrency,
    }),
    unpin: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unpin",
      execute: (input: UnpinThreadInput) => unpinThread(input),
      scheduler,
      concurrency,
    }),
    pinMessage: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:pin-message",
      execute: (input: SetMessagePinInput) => setMessagePin(input),
      scheduler,
      concurrency,
    }),
    reorderPin: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reorder-pin",
      execute: (input: ReorderPinnedThreadInput) => reorderPinnedThread(input),
      scheduler,
      concurrency,
    }),
    setAutoSettle: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-auto-settle",
      execute: (input: SetThreadAutoSettleInput) => setThreadAutoSettle(input),
      scheduler,
      concurrency,
    }),
    reorderActive: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reorder-active",
      execute: (input: ReorderActiveThreadInput) => reorderActiveThread(input),
      scheduler,
      concurrency,
    }),
    visit: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:visit",
      execute: (input: VisitThreadInput) => visitThread(input),
      scheduler,
      concurrency,
    }),
    markUnread: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:mark-unread",
      execute: (input: MarkThreadUnreadInput) => markThreadUnread(input),
      scheduler,
      concurrency,
    }),
    updateMetadata: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:update-metadata",
      execute: (input: UpdateThreadMetadataInput, registry, environmentId) => {
        if (!input.regenerateTitle || !onTitleFailure) return updateThreadMetadata(input);
        return Effect.gen(function* () {
          const commandId = yield* allocateCommandId(input);
          const { sequence } = yield* updateThreadMetadata({ ...input, commandId });
          // The command is accepted. Don't hold up messages or Stop while the model works.
          // This window alone watches for its reply, even if it arrived before the receipt.
          const source = snapshotAtom(environmentId);
          const observe = (snapshot: OrchestrationV2ShellSnapshot | null) => {
            if (!snapshot || snapshot.snapshotSequence < sequence) return;
            const index = threadArrayIndexMap(snapshot.threads).get(input.threadId);
            const thread = index === undefined ? undefined : snapshot.threads[index];
            if (thread?.titleRegeneration?.requestId === commandId) return;
            unsubscribe();
            cancelTimeout();
            const failure = thread?.titleRegenerationFailure;
            if (failure?.requestId === commandId) onTitleFailure(failure.message);
          };
          const unsubscribe = registry.subscribe(source, observe);
          // The server gives the model two minutes. Let a disconnected client catch up.
          const cancelTimeout = afterDelay(5 * 60_000, unsubscribe, { whileHidden: true });
          observe(registry.get(source));
          return { sequence };
        });
      },
      scheduler,
      concurrency,
    }),
    linkPullRequest: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:link-pull-request",
      execute: (input: LinkThreadPullRequestInput) => linkThreadPullRequest(input),
      scheduler,
      concurrency,
    }),
    unlinkPullRequest: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:unlink-pull-request",
      execute: (input: UnlinkThreadPullRequestInput) => unlinkThreadPullRequest(input),
      scheduler,
      concurrency,
    }),
    watchPullRequest: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:watch-pull-request",
      execute: (input: WatchThreadPullRequestInput) => watchThreadPullRequest(input),
      scheduler,
      concurrency,
    }),
    setRuntimeMode: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-runtime-mode",
      execute: (input: SetThreadRuntimeModeInput) => setThreadRuntimeMode(input),
      scheduler,
      concurrency,
    }),
    setInteractionMode: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-interaction-mode",
      execute: (input: SetThreadInteractionModeInput) => setThreadInteractionMode(input),
      scheduler,
      concurrency,
    }),
    waitForSendConnection: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:wait-for-send-connection",
      execute: (_input: void) => Effect.asVoid(awaitSendSession()),
    }),
    prepareTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:prepare-turn",
      execute: (input: StartThreadTurnInput) => prepareThreadTurn(input),
      scheduler,
      concurrency,
    }),
    submitPreparedTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:submit-prepared-turn",
      execute: (input: PreparedThreadTurn) => submitPreparedThreadTurn(input),
      scheduler,
      concurrency,
    }),
    setToolOverrides: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:set-tool-overrides",
      execute: setThreadToolOverrides,
      scheduler,
      concurrency,
    }),
    startTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:start-turn",
      execute: (input: StartThreadTurnInput, registry, environmentId) => {
        if (
          !threadStateAtom ||
          input.bootstrap ||
          input.dispatchMode === "restart" ||
          input.dispatchMode === "start"
        ) {
          return startThreadTurn(input);
        }
        const source = threadStateAtom({ environmentId, threadId: input.threadId });
        if (!registry.getNodes().has(source)) return startThreadTurn(input);
        const recorded = Effect.gen(function* () {
          if (!registry.getNodes().has(source)) return yield* Effect.never;
          const receipt = yield* Deferred.make<{ sequence: number }>();
          const unsubscribe = registry.subscribe(
            source,
            (state) => {
              if (
                state.status !== "live" ||
                state.appliedSequence === undefined ||
                Option.isNone(state.data)
              )
                return;
              const thread = state.data.value;
              // A run can arrive before its text. Auto and Steer can also restart a
              // turn, so a running turn alone does not confirm them.
              const message = findProjectedMessage(thread.messages, input.message.messageId);
              if (!message || message.threadId !== input.threadId) return;
              const run = thread.runs.findLast((run) => run.id === message.runId);
              if (run?.userMessageId === message.id) {
                if (input.dispatchMode !== "queue" && run.status !== "queued") return;
              } else {
                // A native steer joins an existing run. Its item names the live
                // provider turn, while a restart has no provider turn yet.
                if (input.dispatchMode === "queue") return;
                const item = thread.turnItems.findLast(
                  (item) => item.type === "user_message" && item.messageId === message.id,
                );
                if (
                  item?.type !== "user_message" ||
                  item.threadId !== input.threadId ||
                  item.runId !== message.runId ||
                  item.inputIntent !== "steer" ||
                  item.providerTurnId == null ||
                  (item.status !== "pending" && item.status !== "completed")
                )
                  return;
              }
              Deferred.doneUnsafe(receipt, Effect.succeed({ sequence: state.appliedSequence }));
            },
            { immediate: true },
          );
          return yield* Deferred.await(receipt).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
        });
        return startThreadTurn(input, recorded);
      },
      scheduler,
      concurrency,
    }),
    interruptTurn: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:interrupt-turn",
      execute: (input: InterruptThreadTurnInput) => interruptThreadTurn(input),
      scheduler,
      concurrency,
    }),
    respondToApproval: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:respond-to-approval",
      execute: (input: RespondToThreadApprovalInput) => respondToThreadApproval(input),
      scheduler,
      concurrency,
    }),
    respondToUserInput: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:respond-to-user-input",
      execute: (input: RespondToThreadUserInputInput) => respondToThreadUserInput(input),
      scheduler,
      concurrency,
    }),
    /**
     * What waits for the user, for an answer given outside its chat, such as on an alert. The phone
     * wakes with a connection that died meanwhile, so it is asked again on the next one.
     */
    readPendingQuestions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:read-pending-questions",
      tag: WS_METHODS.overviewNeedsYou,
      execute: (input) =>
        sendWithSocketRecovery(requestGuarded(WS_METHODS.overviewNeedsYou, input)),
    }),
    dismissUserInput: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:dismiss-user-input",
      execute: (input: DismissThreadUserInputInput) => dismissThreadUserInput(input),
      scheduler,
      concurrency,
    }),
    // Outside the chat's line, so the answer itself never waits behind it.
    keepUserInputOpen: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:keep-user-input-open",
      execute: (input: KeepThreadUserInputOpenInput) => keepThreadUserInputOpen(input),
    }),
    revertCheckpoint: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:revert-checkpoint",
      execute: (input: RevertThreadCheckpointInput) => revertThreadCheckpoint(input),
      scheduler,
      concurrency,
    }),
    stopSession: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:stop-session",
      execute: (input: StopThreadSessionInput) => stopThreadSession(input),
      scheduler,
      concurrency,
    }),
    forkFromRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:fork-from-run",
      execute: (input: ForkThreadFromRunInput) => forkThreadFromRun(input),
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.sourceThreadId]),
      },
    }),
    startSubagent: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:start-subagent",
      execute: startSubagentOnce,
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
    }),
    mergeBack: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:merge-back",
      execute: (input: MergeThreadBackInput) => mergeThreadBack(input),
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.sourceThreadId, input.targetThreadId]),
      },
    }),
    resumeThreadQueue: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:resume-queue",
      execute: (input: ThreadCommandInput) => resumeThreadQueue(input),
      scheduler,
      concurrency,
    }),
    reorderQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:reorder-queued-run",
      execute: (input: ReorderQueuedRunInput) => reorderQueuedRun(input),
      scheduler,
      concurrency,
    }),
    promoteQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:promote-queued-run",
      execute: (input: PromoteQueuedRunInput) => promoteQueuedRun(input),
      scheduler,
      concurrency,
    }),
    cancelQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:cancel-queued-run",
      execute: (input: CancelQueuedRunInput) => cancelQueuedRun(input),
      scheduler,
      concurrency,
    }),
    retryWorkspacePreparation: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:retry-workspace-preparation",
      execute: (input: RetryWorkspacePreparationInput) => retryWorkspacePreparation(input),
      scheduler,
      concurrency,
    }),
    editQueuedRun: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:edit-queued-run",
      execute: (input: EditQueuedRunInput) => editQueuedRun(input),
      scheduler,
      concurrency,
    }),
    loadEarlierHistory: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:thread:load-earlier-history",
      execute: (input: LoadEarlierThreadHistoryInput) =>
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const controller = yield* Effect.serviceOption(
            ThreadHistoryController.ThreadHistoryController,
          );
          if (Option.isNone(controller)) {
            return {
              _tag: "noop",
            } satisfies ThreadHistoryController.ThreadHistoryLoadEarlierResult;
          }
          return yield* controller.value.loadEarlier(
            supervisor.target.environmentId,
            input.threadId,
            input.throughEntryId,
            input.position,
          );
        }),
      // Paginating a transcript may await two HTTP pages. Serialize pagination
      // requests with each other, independently of this thread's mutations.
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, "history"]),
      },
    }),
    setAppearance: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:appearance",
      tag: WS_METHODS.threadAppearanceSet,
      scheduler,
      concurrency,
    }),
    uploadFeedback: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:commands:thread:upload-feedback",
      tag: WS_METHODS.providerUploadFeedback,
      // The provider sends its logs first, which can take minutes. Stop, answers and messages of
      // the same chat must not wait behind it.
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, "feedback"]),
      },
    }),
  };
  const optimistic = createOptimisticThreadLifecycle(snapshotAtom);
  const { sessionStateAtom } = createEnvironmentSessionAtoms(runtime);
  /**
   * For what a screen sends by itself. Where the host has said this client may not operate its
   * chats, nothing is sent or shown: a refusal would be taken back on screen and tried again.
   */
  const whereAllowed = <W extends { readonly environmentId: EnvironmentId }, A, Failed>(
    command: AtomCommand<W, A, Failed>,
  ): AtomCommand<W, A, Failed | EnvironmentAuthorizationError> => ({
    label: command.label,
    run: (registry, target) =>
      sessionDeniesScope(
        registry.get(sessionStateAtom(target.environmentId)),
        AuthOrchestrationOperateScope,
      )
        ? Promise.resolve(
            AsyncResult.fail(
              new EnvironmentAuthorizationError({
                ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
                message: `This connection requires ${AuthOrchestrationOperateScope}.`,
              }),
            ),
          )
        : command.run(registry, target),
  });
  return {
    ...commands,
    snapshotAtom: optimistic.snapshotAtom,
    // Picks belong to the thread, not a device's text draft. Keep them visible
    // until the shell stream reaches the command receipt (and roll back on failure).
    updateMetadata: optimistic.wrap(commands.updateMetadata, (thread, input) => ({
      ...thread,
      ...(input.accountTipDismissed === true ? { accountTipDismissed: true } : {}),
      ...(input.notificationsMuted === undefined
        ? {}
        : { notificationsMuted: input.notificationsMuted }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.modelSelection === undefined
        ? {}
        : {
            ...(input.fallbackRuntimeMode && { runtimeMode: input.fallbackRuntimeMode }),
            modelSelection: input.modelSelection,
            providerInstanceId: input.modelSelection.instanceId,
          }),
    })),
    setRuntimeMode: optimistic.wrap(commands.setRuntimeMode, (thread, input) => ({
      ...thread,
      runtimeMode: input.runtimeMode,
    })),
    setInteractionMode: optimistic.wrap(commands.setInteractionMode, (thread, input) => ({
      ...thread,
      interactionMode: input.interactionMode,
    })),
    settle: optimistic.wrap(commands.settle, (thread, _input, now, accepted) =>
      !accepted &&
      (thread.pendingRuntimeRequest !== null ||
        ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status))
        ? thread
        : {
            ...thread,
            pendingRuntimeRequest: null,
            settledOverride: "settled",
            settledAt: thread.settledOverride === "settled" ? (thread.settledAt ?? now) : now,
            unsettledAt: null,
            activeOrderKey: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedAt: null,
            snoozedUntil: null,
          },
    ),
    unsettle: optimistic.wrap(commands.unsettle, (thread, input, now) => ({
      ...thread,
      settledOverride: input.reason === "user" ? "active" : null,
      settledAt: null,
      unsettledAt:
        thread.settledOverride === "active"
          ? (thread.unsettledAt ?? null)
          : input.unsettledAt === undefined
            ? now
            : input.unsettledAt === null
              ? null
              : DateTime.makeUnsafe(input.unsettledAt),
    })),
    snooze: optimistic.wrap(commands.snooze, (thread, input, now, accepted) =>
      (!accepted &&
        (thread.pendingRuntimeRequest !== null ||
          ["preparing", "queued", "starting"].includes(thread.status))) ||
      !(Date.parse(input.snoozedUntil) > DateTime.toEpochMillis(now))
        ? thread
        : {
            ...thread,
            pendingRuntimeRequest: null,
            snoozedUntil: DateTime.makeUnsafe(input.snoozedUntil),
            snoozedAt:
              thread.snoozedUntil != null &&
              DateTime.formatIso(thread.snoozedUntil) === input.snoozedUntil
                ? (thread.snoozedAt ?? now)
                : now,
          },
    ),
    unsnooze: optimistic.wrap(commands.unsnooze, (thread) => ({
      ...thread,
      snoozedUntil: null,
      snoozedAt: null,
    })),
    setAutoSettle: optimistic.wrap(commands.setAutoSettle, (thread, input, now) => ({
      ...thread,
      autoSettleDisabledAt: input.enabled ? null : (thread.autoSettleDisabledAt ?? now),
    })),
    pin: optimistic.wrap(commands.pin, (thread, input, now) => ({
      ...thread,
      pinnedAt: thread.pinnedAt ?? now,
      pinOrderKey: thread.pinnedAt == null ? (input.orderKey ?? null) : thread.pinOrderKey,
      ...(thread.settledOverride === "settled"
        ? {
            settledOverride: "active" as const,
            settledAt: null,
            unsettledAt: now,
          }
        : {}),
      snoozedUntil: null,
      snoozedAt: null,
    })),
    unpin: optimistic.wrap(commands.unpin, (thread) => ({
      ...thread,
      pinnedAt: null,
      pinOrderKey: null,
    })),
    pinMessage: optimistic.wrap(commands.pinMessage, (thread, input, now) => {
      const others = (thread.pinnedMessages ?? []).filter(
        (pin) => pin.messageId !== input.messageId,
      );
      const pinnedMessages = input.pinned
        ? others.length === (thread.pinnedMessages ?? []).length
          ? [
              ...others,
              {
                messageId: input.messageId,
                pinnedAt: now,
                ...(input.text ? { preview: pinnedMessagePreview(input.text) } : {}),
              },
            ]
          : (thread.pinnedMessages ?? [])
        : others;
      const { pinnedMessages: _previous, ...rest } = thread;
      return pinnedMessages.length === 0 ? rest : { ...rest, pinnedMessages };
    }),
    reorderPin: optimistic.wrap(commands.reorderPin, (thread, input) => ({
      ...thread,
      pinOrderKey: input.orderKey,
    })),
    reorderActive: optimistic.wrap(commands.reorderActive, (thread, input) => ({
      ...thread,
      activeOrderKey: input.orderKey,
    })),
    // The open chat records its visit when a reply lands; showing it at once keeps
    // that chat out of the Unread count while the receipt round-trips.
    visit: whereAllowed(
      optimistic.wrap(commands.visit, (thread, input) => {
        const visitedAt = Date.parse(input.visitedAt);
        return Number.isNaN(visitedAt) ||
          (thread.lastVisitedAt != null &&
            DateTime.toEpochMillis(thread.lastVisitedAt) >= visitedAt)
          ? thread
          : { ...thread, lastVisitedAt: DateTime.makeUnsafe(visitedAt) };
      }),
    ),
    // As the server does it: seen just before the latest completion. A snooze that is over stays,
    // and with it "Woke".
    markUnread: optimistic.wrap(commands.markUnread, (thread) =>
      thread.lastVisitedAt === undefined || thread.latestRunCompletedAt == null
        ? thread
        : {
            ...thread,
            lastVisitedAt: DateTime.subtract(thread.latestRunCompletedAt, { milliseconds: 1 }),
          },
    ),
    // Lists leave archived rows out. Until accepted, a thread with tasks at work stays: the server
    // refuses it.
    archive: optimistic.wrap(commands.archive, (thread, _input, now, accepted) =>
      !accepted && (thread.longRunningWork?.runningSubagentCount ?? 0) > 0
        ? thread
        : { ...thread, archivedAt: now },
    ),
    // Hides the row as an archive does: `deletedAt` would also close the open thread, before the
    // server can refuse.
    delete: optimistic.wrap(commands.delete, (thread, _input, now) => ({
      ...thread,
      archivedAt: now,
    })),
  };
}
