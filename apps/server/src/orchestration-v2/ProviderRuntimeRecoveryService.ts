import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type ProviderThreadId,
  type ProviderSessionId,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { moveQueue } from "./AccountMove.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isProviderStorageFailure } from "../persistence/retrySqliteFull.ts";
import { restartContinuationRun, undeliveredAccountMove } from "./RestartContinuation.ts";
import {
  isAgentSentMessage,
  isAutomaticWakeMessage,
  isBufferedProviderNotification,
} from "./NotificationMailbox.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  latestStartedRun,
  cancelledRosterTaskWork,
  awaitingProviderThreadId,
  cancelledTurnItemWork,
  withDriverShellWake,
  mergeRestartCancelledBackgroundWork,
  neverReachedProvider,
} from "./RestartBackgroundNote.ts";

export class ProviderRuntimeRecoveryError extends Schema.TaggedError<ProviderRuntimeRecoveryError>()(
  "ProviderRuntimeRecoveryError",
  {
    operation: Schema.Literals(["read-projections", "reconcile", "drain-outbox"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider runtime recovery failed during ${this.operation}.`;
  }
}

export interface ProviderRuntimeRecoverySummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export interface ProviderRuntimeReconciliationSummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export class ProviderRuntimeRecoveryService extends Context.Service<
  ProviderRuntimeRecoveryService,
  {
    readonly reconcile: (
      trigger: "startup" | "shutdown",
    ) => Effect.Effect<ProviderRuntimeReconciliationSummary, ProviderRuntimeRecoveryError>;
    /** The first step of a stop: from here on nothing waits for a full disk. */
    readonly beginShutdown: Effect.Effect<void>;
    readonly prepareForShutdown: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly recover: Effect.Effect<ProviderRuntimeRecoverySummary, ProviderRuntimeRecoveryError>;
  }
>()("t3/orchestration-v2/ProviderRuntimeRecoveryService") {}

function nonterminalRuns(projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
  return projection.runs.filter((run) => {
    const status: string = run.status;
    return (
      status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    );
  });
}

/**
 * A thread's recovery state. That read keeps only live provider turns, so an unfinished run
 * without one is looked up here: a turn that already ended must not pass for one that never began.
 */
export const recoveryStateWithEndedTurns = Effect.fnUntraced(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getRuntimeRecoveryProjection" | "getThreadRecords"
  >,
  threadId: ThreadId,
) {
  const state = yield* projections.getRuntimeRecoveryProjection(threadId);
  const unanswered = state.runs.flatMap((run) =>
    (run.status === "starting" || run.status === "running") &&
    run.activeAttemptId !== null &&
    !state.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId)
      ? [run.activeAttemptId]
      : [],
  );
  if (unanswered.length === 0) return state;
  const { providerTurns } = yield* projections.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: unanswered,
  });
  return { ...state, providerTurns: [...state.providerTurns, ...providerTurns] };
});

/**
 * Runs whose provider turn finished but whose own end was not saved yet. The provider did
 * the work, so nothing was cut: they finish the way a live run does.
 */
function finishedRunIds(projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
  return new Set(
    projection.runs
      .filter(
        (run) =>
          run.status === "running" &&
          latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status ===
            "completed",
      )
      .map((run) => run.id),
  );
}

function isBackgroundCapableTurnItemType(type: string): boolean {
  return type === "command_execution" || type === "dynamic_tool" || type === "subagent";
}

function isNonterminalTurnItemStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isNonterminalNodeStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

/**
 * A delegate_task child. Its own thread is reconciled and continued on its own
 * and reports back through the app, so it is not provider background work.
 */
function isAppOwnedDelegation(task: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly childThreadId: ThreadId | null;
}): boolean {
  return task.origin === "app_owned" && task.childThreadId !== null;
}

function isAppOwnedDelegationItem(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
): boolean {
  return item.type === "subagent" && isAppOwnedDelegation(item);
}

function providerThreadHasPendingBackgroundTasks(
  providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
): boolean {
  return (providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
}

/**
 * Resolve providerInstanceId for a stale background-capable turn item whose
 * run is missing/null (or not found). Prefer an existing run, then a subagent
 * item's own instance id, then the item's provider thread, then a last-resort
 * first provider thread, then the thread's selected provider.
 */
function resolveStaleBackgroundItemProviderInstanceId(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
): OrchestrationV2ThreadProjection["thread"]["providerInstanceId"] {
  if (item.runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === item.runId);
    if (run !== undefined) {
      return run.providerInstanceId;
    }
  }
  if (item.type === "subagent") {
    return item.providerInstanceId;
  }
  if (item.providerThreadId !== null && item.providerThreadId !== undefined) {
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === item.providerThreadId,
    );
    if (providerThread !== undefined) {
      return providerThread.providerInstanceId;
    }
  }
  return projection.providerThreads[0]?.providerInstanceId ?? projection.thread.providerInstanceId;
}

/** Process-bound items lose their callbacks when the provider process ends. */
const cancelledItem = (
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  now: DateTime.Utc,
): OrchestrationV2ThreadProjection["turnItems"][number] =>
  item.type === "command_execution"
    ? {
        ...item,
        status: "cancelled",
        output: [item.output, "The command's result was lost when the provider process ended."]
          .filter(Boolean)
          .join("\n\n"),
        completedAt: now,
        updatedAt: now,
      }
    : {
        ...item,
        ...("streaming" in item ? { streaming: false } : {}),
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      };

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const readRecoveryState = (threadId: ThreadId) =>
    recoveryStateWithEndedTurns(projections, threadId);
  const reconcileProjection = Effect.fn("ProviderRuntimeRecoveryService.reconcileProjection")(
    function* (
      stored: ProjectionStore.ProjectionRuntimeRecoveryState,
      trigger: "startup" | "shutdown",
      queueContinuation: boolean,
      continuationSessions: ProjectionStore.ProjectionRuntimeRecoveryState["providerSessions"],
    ) {
      const now = yield* DateTime.now;
      const finished = finishedRunIds(stored);
      const finishedStatus = (run: OrchestrationV2Run) =>
        (stored.nodes.find((node) => node.id === run.rootNodeId)?.checkpointScopeId ?? null) !==
        null
          ? ("waiting" as const)
          : ("completed" as const);
      const projection: ProjectionStore.ProjectionRuntimeRecoveryState =
        finished.size === 0
          ? stored
          : {
              ...stored,
              runs: stored.runs.map((run) => {
                if (!finished.has(run.id)) return run;
                const status = finishedStatus(run);
                return status === "waiting"
                  ? { ...run, status }
                  : { ...run, status, completedAt: now };
              }),
            };
      const runs = [] as Array<OrchestrationV2ThreadProjection["runs"][number]>;
      for (const run of nonterminalRuns(projection)) {
        // Its checkpoint capture is queued below and completes it.
        if (finished.has(run.id)) continue;
        if (run.status === "waiting") {
          const checkpointEffects = yield* outbox
            .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "reconcile",
                    threadId: projection.thread.id,
                    cause,
                  }),
              ),
            );
          const hasReplayableCheckpoint = checkpointEffects.some(
            (effect) =>
              effect.request.type === "checkpoint.capture" &&
              effect.request.runId === run.id &&
              (effect.status === "pending" || effect.status === "running"),
          );
          if (hasReplayableCheckpoint) continue;
        }
        runs.push(run);
      }
      const messageRequestNodeIds = new Set(
        projection.runtimeRequests
          .filter(
            (request) =>
              request.status === "pending" && request.responseCapability.type === "message",
          )
          .map((request) => request.nodeId),
      );
      const requests = projection.runtimeRequests.filter(
        (request) => request.status === "pending" && request.responseCapability.type !== "message",
      );
      // Delegated task rows, items and nodes stay open: the child settles them.
      const delegatedTaskNodeIds = new Set<string>([
        ...(projection.subagents ?? []).filter(isAppOwnedDelegation).map((subagent) => subagent.id),
        ...(projection.turnItems ?? []).flatMap((item) =>
          item.type === "subagent" && isAppOwnedDelegation(item) ? [item.subagentId] : [],
        ),
      ]);
      const detail = `Cancelled because the server ${trigger === "startup" ? "restarted" : "shut down"} before the provider work completed.`;
      const commandId = CommandId.make(
        `command:runtime-reconcile:${trigger}:${projection.thread.id}:${DateTime.formatIso(now)}`,
      );
      const allocateEventId = () =>
        ids.allocate.event({ threadId: projection.thread.id, commandId }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
      const events: Array<OrchestrationV2DomainEvent> = [];
      const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      for (const run of projection.runs) {
        if (!finished.has(run.id)) continue;
        const base = {
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        };
        events.push({ id: yield* allocateEventId(), type: "run.updated", ...base, payload: run });
        for (const attempt of projection.attempts) {
          if (attempt.id !== run.activeAttemptId) continue;
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            ...base,
            nodeId: attempt.rootNodeId,
            payload: { ...attempt, status: "completed", completedAt: now },
          });
        }
        const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
        if (rootNode === undefined) continue;
        const checkpointScopeId = rootNode.checkpointScopeId;
        events.push({
          id: yield* allocateEventId(),
          type: "node.updated",
          ...base,
          nodeId: rootNode.id,
          payload: {
            ...rootNode,
            status: checkpointScopeId !== null ? "waiting" : "completed",
            completedAt: checkpointScopeId !== null ? null : now,
          },
        });
        if (checkpointScopeId === null) continue;
        effects.push({
          id: `effect:checkpoint.capture:${run.id}`,
          commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
          threadId: projection.thread.id,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId: checkpointScopeId,
          },
        });
      }
      const { pendingAccountMove: deferred, ...thread } = projection.thread;
      const pendingMove =
        thread.archivedAt === null && thread.deletedAt === null ? deferred : undefined;
      const applyingMove = trigger === "startup" ? pendingMove : undefined;
      const latestRun = latestExecutedRun(projection.runs);
      const requestedSource =
        pendingMove && projection.runs.find((run) => run.id === pendingMove.sourceRunId);
      // A buffered wake may have begun on the source session before shutdown.
      const moveSource =
        requestedSource &&
        (latestRun?.providerInstanceId === requestedSource.providerInstanceId &&
        latestRun.providerThreadId === requestedSource.providerThreadId
          ? latestRun
          : requestedSource);
      const followsPendingMove = (run: OrchestrationV2Run) =>
        moveSource?.providerThreadId != null &&
        run.providerInstanceId === thread.providerInstanceId &&
        run.modelSelection.model === thread.modelSelection.model;
      // Background work that outlived its settled turn. The provider transcript
      // cannot record its death, so the next provider turn is told instead.
      // Shutdown records it too: a graceful restart cancels it there first.
      // Keyed by the provider thread that lost the work: only its turns are told.
      const cancelledBackgroundWork = new Map<
        ProviderThreadId,
        Array<OrchestrationV2RestartCancelledBackgroundWork>
      >();
      const cancelledBackgroundNativeIds = new Set<string>();
      const recordCancelledBackgroundWork = (
        providerThreadId: ProviderThreadId | null | undefined,
        cancelled: OrchestrationV2RestartCancelledBackgroundWork,
      ) => {
        if (providerThreadId == null) return;
        const work = withDriverShellWake(
          cancelled,
          (projection.providerThreads ?? []).find((thread) => thread.id === providerThreadId)
            ?.driver,
        );
        const existing = cancelledBackgroundWork.get(providerThreadId);
        if (existing === undefined) cancelledBackgroundWork.set(providerThreadId, [work]);
        else existing.push(work);
      };
      const recordCancelledBackgroundItem = (
        item: OrchestrationV2ThreadProjection["turnItems"][number],
      ) => {
        if (!isBackgroundCapableTurnItemType(item.type)) return;
        const awaiting = awaitingProviderThreadId(item, projection.runs);
        const child =
          item.providerThreadId === awaiting
            ? undefined
            : projection.providerThreads.find((thread) => thread.id === item.providerThreadId);
        const work = cancelledTurnItemWork(item, child?.nativeThreadRef?.nativeId ?? undefined);
        if (work === undefined) return;
        recordCancelledBackgroundWork(awaiting, work);
        if (child?.nativeThreadRef?.nativeId)
          cancelledBackgroundNativeIds.add(child.nativeThreadRef.nativeId);
        if (item.nativeItemRef?.nativeId != null) {
          cancelledBackgroundNativeIds.add(item.nativeItemRef.nativeId);
        }
      };
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const queuedMessages =
        queuedRuns.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["messages"], {
                messageIds: queuedRuns.map((run) => run.userMessageId),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).messages;
      const bufferedMessageIds = new Set(
        queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
      );
      const automaticWakeMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.scheduledTaskId !== undefined ||
              isAutomaticWakeMessage(message) ||
              isAgentSentMessage(message),
          )
          .map((message) => message.id),
      );
      // Graceful shutdown prepares the continuation before reconciliation.
      // Carry a hold across a second interruption only along that same chain.
      const interrupted = latestRun ? runs.find((run) => run.id === latestRun.id) : undefined;
      const knownMessages = new Set(queuedMessages.map((message) => message.id));
      for (const run of queuedRuns) {
        if (bufferedMessageIds.has(run.userMessageId)) {
          runs.push(run);
          continue;
        }
        const prior = run.queueHoldReason?.kind === "restart" ? run.queueHoldReason : undefined;
        if (run.queueHeld === true) {
          if (!prior || interrupted?.restartContinuationOfRunId !== prior.sourceRunId) continue;
        } else {
          if (automaticWakeMessageIds.has(run.userMessageId) || followsPendingMove(run)) continue;
          // Without an interrupted source startup uses the same checks as an ordinary run end.
          if (!interrupted && knownMessages.has(run.userMessageId)) continue;
        }
        const queueHoldReason: OrchestrationV2Run["queueHoldReason"] = interrupted
          ? {
              kind: "restart",
              sourceRunId: interrupted.id,
              worktreePath: prior ? prior.worktreePath : thread.worktreePath,
              requiresWorktree:
                prior?.requiresWorktree ?? interrupted.workspacePreparation?.type === "worktree",
            }
          : { kind: "manual" };
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queueHeld: true, queueHoldReason },
        });
      }
      for (const request of requests) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: request.nodeId,
          occurredAt: now,
          payload: {
            ...request,
            status: trigger === "startup" ? "expired" : "cancelled",
            responseCapability: {
              type: "not_resumable",
              reason: `The server ${trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`,
            },
            resolvedAt: now,
          },
        });
      }
      for (const run of runs) {
        const providerStartRequested = projection.attempts.find(
          (attempt) => attempt.id === run.activeAttemptId,
        )?.providerStartRequested;
        const retryNotRequested =
          providerStartRequested !== true &&
          ((run.status === "starting" && run.startedAt === null) ||
            (run.status === "running" && providerStartRequested === false)) &&
          !projection.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId);
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...run,
            status: "cancelled",
            queuePosition: null,
            completedAt: now,
            // The turn had begun: a message that came from the queue stays in the chat.
            // A notice still waiting in the queue was never shown there.
            ...(run.status === "queued" ? {} : { retainQueuedMessage: true as const }),
            // App-side running/startedAt precede provider admission. Only an
            // explicit not-requested marker makes a running retry safe to re-arm.
            ...(retryNotRequested &&
            run.providerRetryContinuationOfRunId !== undefined &&
            run.automaticProviderRetry?.status === "started"
              ? {
                  automaticProviderRetry: {
                    ...run.automaticProviderRetry,
                    status: "scheduled" as const,
                    scheduledAt: DateTime.formatIso(now),
                  },
                }
              : {}),
          },
        });
        for (const attempt of projection.attempts.filter(
          (candidate) =>
            candidate.runId === run.id &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "cancelled", completedAt: now },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !messageRequestNodeIds.has(candidate.id) &&
            !delegatedTaskNodeIds.has(candidate.id) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        for (const providerTurn of projection.providerTurns.filter(
          (candidate) =>
            candidate.runAttemptId !== null &&
            projection.attempts.some(
              (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
            ) &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: providerTurn.nodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...providerTurn, status: "cancelled", completedAt: now },
          });
        }
        for (const message of projection.messages.filter(
          (candidate) => candidate.runId === run.id && candidate.streaming,
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "message.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...message, streaming: false, updatedAt: now },
          });
        }
        for (const item of projection.turnItems.filter(
          (candidate) =>
            candidate.runId === run.id &&
            (candidate.nodeId === null || !messageRequestNodeIds.has(candidate.nodeId)) &&
            // The orchestrator requeues steers that the provider never read.
            !(
              candidate.type === "user_message" &&
              candidate.status === "pending" &&
              (candidate.inputIntent === "steer" ||
                candidate.inputIntent === "promoted_queued_to_steer")
            ) &&
            candidate.type !== "secret_request" &&
            !isAppOwnedDelegationItem(candidate) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          // A running turn can resume without its native children.
          if (
            run.status === "waiting" ||
            run.id === moveSource?.id ||
            (item.type === "subagent" && item.origin === "provider_native")
          )
            recordCancelledBackgroundItem(item);
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: cancelledItem(item, now),
          });
        }
      }
      const cutRuns = runs.filter((run) => run.status !== "queued" && run.id !== moveSource?.id);
      if (cutRuns.length > 0) {
        const firstOrdinal = yield* projections.getNextTurnItemOrdinal(projection.thread.id).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "read-projections",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
        for (const [index, run] of cutRuns.entries()) {
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "server-restart" }),
              threadId: projection.thread.id,
              runId: run.id,
              nodeId: null,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: firstOrdinal + index,
              status: "completed",
              title: trigger === "startup" ? "Server restart" : "Server shutdown",
              type: "system_notice",
              message: `The server ${trigger === "startup" ? "restarted" : "shut down"} before this turn finished.`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        }
      }
      // A blocking delegate_task wait dies with the turn that made it, and its
      // continuation never got the tool result. Let the child's result wake
      // the parent like an async task, so it reaches the continued turn.
      // Terminal unread waits are adopted by recoverDelegatedTasks through the
      // wake-policy command, which also commits their completion mailbox entry.
      const cutRunIds = new Set(runs.map((run) => run.id));
      for (const task of projection.subagents ?? []) {
        if (
          task.origin !== "app_owned" ||
          task.runId === null ||
          !cutRunIds.has(task.runId) ||
          task.completionWake !== "settled_only" ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        events.push({
          id: yield* allocateEventId(),
          type: "subagent.updated",
          threadId: projection.thread.id,
          runId: task.runId,
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: { ...task, completionWake: "always", updatedAt: now },
        });
      }
      const cleanupStart = events.length;
      // Process loss also orphans background-capable turn items on already-
      // settled runs (e.g. post-settle Waiting work). Skip items already
      // cancelled above for recovered nonterminal runs to avoid duplicate
      // cancellation events.
      const recoveredNonterminalRunIds = new Set(runs.map((run) => run.id));
      const cancelledStaleNodeIds = new Set<string>();
      // Background work also asks after its run settled. Its card closes with its request.
      const requestIds = new Set(requests.map((request) => request.id));
      const requestCards =
        requests.length === 0
          ? undefined
          : yield* projections
              .getThreadRecords(projection.thread.id, ["nodes", "turnItems"], {
                pendingRuntimeRequestControls: true,
                turnItemTypes: ["approval_request", "user_input_request"],
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              );
      const isRequestCard = (item: OrchestrationV2ThreadProjection["turnItems"][number]) =>
        (item.type === "approval_request" || item.type === "user_input_request") &&
        requestIds.has(item.requestId);
      const openNodes = [...projection.nodes, ...(requestCards?.nodes ?? [])];
      for (const item of [
        ...(projection.turnItems ?? []).filter((candidate) => !isRequestCard(candidate)),
        ...(requestCards?.turnItems ?? []).filter(isRequestCard),
      ]) {
        if (item.runId !== null && recoveredNonterminalRunIds.has(item.runId)) {
          continue;
        }
        if (
          item.type === "secret_request" ||
          !(isBackgroundCapableTurnItemType(item.type) || isRequestCard(item))
        ) {
          continue;
        }
        if (!isNonterminalTurnItemStatus(item.status) || isAppOwnedDelegationItem(item)) {
          continue;
        }
        const providerInstanceId = resolveStaleBackgroundItemProviderInstanceId(item, projection);
        recordCancelledBackgroundItem(item);
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null || item.nodeId === undefined ? {} : { nodeId: item.nodeId }),
          providerInstanceId,
          occurredAt: now,
          payload: cancelledItem(item, now),
        });
        if (item.nodeId !== null && item.nodeId !== undefined) {
          const staleItemNode = openNodes.find(
            (candidate) =>
              candidate.id === item.nodeId && isNonterminalNodeStatus(candidate.status),
          );
          if (staleItemNode !== undefined && !cancelledStaleNodeIds.has(staleItemNode.id)) {
            cancelledStaleNodeIds.add(staleItemNode.id);
            events.push({
              id: yield* allocateEventId(),
              type: "node.updated",
              threadId: projection.thread.id,
              ...(item.runId === null ? {} : { runId: item.runId }),
              nodeId: staleItemNode.id,
              providerInstanceId,
              occurredAt: now,
              payload: { ...staleItemNode, status: "cancelled", completedAt: now },
            });
          }
        }
      }
      // No provider process outlives the server, so a native subagent still open
      // here never reports its end, whatever state its run and item are in.
      for (const subagent of projection.subagents ?? []) {
        events.push(
          ...(yield* endOrphanedNativeSubagent({
            projection,
            subagentId: subagent.id,
            status: "cancelled",
            now,
            emitted: events,
            allocateEventId,
          })),
        );
      }
      // A provider-native subagent thread has no runs; left running, the child
      // would show as working forever.
      events.push(
        ...(yield* endRunlessRootTurns({
          threadId: projection.thread.id,
          providerInstanceId: projection.thread.providerInstanceId,
          projection,
          status: "cancelled",
          now,
          emitted: events,
          allocateEventId,
        })),
      );
      // All provider processes are gone on startup/shutdown: clear any
      // persisted Waiting roster (including idle threads from settled roots)
      // and idle active threads without resurrecting active status.
      for (const providerThread of projection.providerThreads ?? []) {
        const needsIdle = providerThread.status === "active";
        const needsRosterClear = providerThreadHasPendingBackgroundTasks(providerThread);
        if (!needsIdle && !needsRosterClear) {
          continue;
        }
        if (providerThread.ownerNodeId === null) {
          for (const task of providerThread.pendingBackgroundTasks ?? []) {
            if (
              cancelledBackgroundNativeIds.has(task.taskId) ||
              (task.parentTaskId !== undefined &&
                cancelledBackgroundNativeIds.has(task.parentTaskId))
            )
              continue;
            cancelledBackgroundNativeIds.add(task.taskId);
            recordCancelledBackgroundWork(providerThread.id, cancelledRosterTaskWork(task));
          }
        }
        events.push({
          id: yield* allocateEventId(),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThread,
            status: needsIdle ? "idle" : providerThread.status,
            pendingBackgroundTasks: [],
            updatedAt: now,
          },
        });
      }
      for (const session of projection.providerSessions.filter(
        (candidate) => candidate.status !== "stopped" && candidate.status !== "error",
      )) {
        events.push({
          id: yield* allocateEventId(),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: { ...session, status: "stopped", updatedAt: now, lastError: null },
        });
      }
      for (const [providerThreadId, work] of cancelledBackgroundWork) {
        const noteRun = latestStartedRun(projection.runs, providerThreadId);
        if (noteRun === null) continue;
        // Its own event: a run snapshot read before this commit could regress
        // a lifecycle change (e.g. a checkpoint completing the run) made since.
        events.push({
          id: yield* allocateEventId(),
          type: "run.background-work-cancelled",
          threadId: projection.thread.id,
          runId: noteRun.id,
          providerInstanceId: noteRun.providerInstanceId,
          occurredAt: now,
          payload: {
            runId: noteRun.id,
            restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
              noteRun.restartCancelledBackgroundWork ?? [],
              work,
            ),
          },
        });
      }
      // Keep activity for interrupted turns and explicit moves. Repairing
      // stale items, rosters and sessions leaves settled chats in place.
      for (let index = cleanupStart; index < events.length; index++) {
        events[index] = { ...events[index]!, cleanup: true };
      }
      if (applyingMove) {
        const target = applyingMove.modelSelection;
        events.push({
          id: yield* allocateEventId(),
          type: "thread.provider-switched",
          threadId: thread.id,
          providerInstanceId: target.instanceId,
          occurredAt: now,
          payload: {
            ...thread,
            modelSelection: target,
            providerInstanceId: target.instanceId,
            updatedAt: now,
          },
        });
        if (moveSource?.providerThreadId != null) {
          const following = queuedRuns.filter(
            (run) => !bufferedMessageIds.has(run.userMessageId) && followsPendingMove(run),
          );
          const movedQueue = moveQueue(
            { ...projection, checkpointScopes: [] },
            following,
            thread.modelSelection,
            target,
            moveSource.providerThreadId,
            true,
            false,
            now,
          );
          for (const event of movedQueue) events.push({ ...event, id: yield* allocateEventId() });
        }
      }
      const cut = restartContinuationRun(
        { ...projection, providerSessions: continuationSessions },
        now,
      );
      // A steer is recorded as read when it is sent. One the provider was never handed goes
      // back to unread for the continuation to repeat, or text the turn wrote meanwhile would
      // count as its answer. Without a continuation, the effect worker sends it by itself.
      if (queueContinuation && cutRuns.length > 0) {
        const readFailed = (cause: unknown) =>
          new ProviderRuntimeRecoveryError({
            operation: "read-projections",
            threadId: thread.id,
            cause,
          });
        const unsettled = yield* outbox
          .unsettledSteers(thread.id)
          .pipe(Effect.mapError(readFailed));
        // A clean stop has closed the sessions by now, but prepareForShutdown noted the run.
        const continuedRunId =
          unsettled.length === 0
            ? undefined
            : (cut?.id ??
              (yield* outbox
                .pendingRestartContinuation(thread.id)
                .pipe(Effect.mapError(readFailed))));
        const { turnItems } =
          continuedRunId === undefined || !cutRuns.some((run) => run.id === continuedRunId)
            ? { turnItems: [] }
            : yield* projections
                .getThreadRecords(thread.id, ["turnItems"], {
                  turnItemRunIds: [continuedRunId],
                  turnItemTypes: ["user_message"],
                  turnItemMessageIds: unsettled,
                })
                .pipe(Effect.mapError(readFailed));
        for (const item of turnItems) {
          if (
            item.type !== "user_message" ||
            item.status !== "completed" ||
            item.steerDeliveryRunId !== undefined
          )
            continue;
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: thread.id,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: { ...item, status: "pending", completedAt: null, updatedAt: now },
          });
        }
      }
      // prepareForShutdown noted what to continue while providers were live. Until they are
      // gone, agents still start subagents and send messages, which only this pass sees.
      const candidate =
        trigger === "startup" ||
        (cut &&
          pendingMove === undefined &&
          neverReachedProvider(cut, projection.attempts, projection.providerTurns))
          ? cut
          : undefined;
      const continuationRun =
        applyingMove &&
        moveSource &&
        (runs.some((run) => run.id === moveSource.id) ||
          moveSource.status === "interrupted" ||
          moveSource.status === "cancelled" ||
          ((moveSource.status === "waiting" || moveSource.status === "completed") &&
            moveSource.providerThreadId !== null &&
            ((applyingMove.waitingForAgentWake && moveSource.id === applyingMove.sourceRunId) ||
              [
                ...(cancelledBackgroundWork.get(moveSource.providerThreadId) ?? []),
                ...(moveSource.restartCancelledBackgroundWork ?? []),
              ].some((work) => work.kind === "shell"))))
          ? moveSource
          : !applyingMove &&
              candidate &&
              // A clean stop saves it either way: the next start continues it or lists it.
              (trigger === "shutdown" ||
                queueContinuation ||
                undeliveredAccountMove(candidate, projection))
            ? candidate
            : undefined;
      // Continuing after updates is off: Overview lists the cut run instead.
      if (
        trigger === "startup" &&
        candidate &&
        !continuationRun &&
        projection.thread.archivedAt === null &&
        projection.thread.deletedAt === null
      ) {
        (yield* NeedsYouTracker).recordStoppedRun({
          threadId: projection.thread.id,
          runId: candidate.id,
          reason: "setting",
          at: now,
        });
      }
      if (continuationRun)
        effects.push({
          id: `effect:restart-continuation:${continuationRun.id}`,
          commandId,
          threadId: projection.thread.id,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: continuationRun.id,
            ...(applyingMove
              ? {
                  accountMove: {
                    modelSelection: applyingMove.modelSelection,
                    accountName: applyingMove.accountName,
                    settled:
                      continuationRun.status === "waiting" ||
                      continuationRun.status === "completed",
                    quiet: true,
                    retainedQueueRunIds: queuedRuns
                      .filter(
                        (run) =>
                          run.providerInstanceId !== thread.providerInstanceId ||
                          run.modelSelection.model !== thread.modelSelection.model,
                      )
                      .map((run) => run.id),
                  },
                }
              : {}),
          },
        });
      const stoppedSessions = projection.providerSessions.filter(
        (candidate) => candidate.status !== "stopped" && candidate.status !== "error",
      ).length;
      let retiredEffects: number;
      if (events.length === 0) {
        const retiredEffectIds = yield* outbox
          .cancelUnsettled({
            threadId: projection.thread.id,
            effectTypes: EffectOutbox.PROCESS_LOSS_EFFECT_TYPES,
            reason: detail,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause: { detail, cause },
                }),
            ),
          );
        yield* outbox.signalCancellations(retiredEffectIds);
        retiredEffects = retiredEffectIds.length;
      } else {
        const result = yield* eventSink
          .commitCommand({
            commandId,
            threadId: projection.thread.id,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events,
            effects,
            cancelUnsettledEffects: {
              effectTypes: EffectOutbox.PROCESS_LOSS_EFFECT_TYPES,
              reason: detail,
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        retiredEffects = result.cancelledEffectCount;
      }
      return {
        terminalizedRuns: runs.length,
        stoppedSessions,
        closedRequests: requests.length,
        retiredEffects,
      };
    },
  );

  const reconcile = (trigger: "startup" | "shutdown") =>
    Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const threadIds = yield* projections
        .getRecoveryThreadIds("runtime")
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
          ),
        );
      let terminalizedRuns = 0;
      let stoppedSessions = 0;
      let closedRequests = 0;
      let retiredEffects = 0;
      let recoveredSteers = 0;
      // Reconciliation stops shared sessions while visiting their first thread.
      // That write must not make later bound threads ineligible to continue.
      const sessionsBeforeReconciliation = new Map<
        ProviderSessionId,
        ProjectionStore.ProjectionRuntimeRecoveryState["providerSessions"][number]
      >();
      const reconcileThread = Effect.fnUntraced(function* (threadId: ThreadId) {
        const projection = yield* readRecoveryState(threadId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "read-projections",
                threadId,
                cause,
              }),
          ),
        );
        // Preserve eligible work when settings are unavailable. The effect
        // requires a successful opt-in check before it can dispatch the turn.
        const queueContinuation =
          currentSettings === null ||
          resolveProjectSettings(currentSettings, projection.thread.projectId).settings
            .continueThreadsAfterServerUpdate;
        if (
          trigger === "startup" &&
          projection.thread.archivedAt === null &&
          projection.thread.deletedAt === null &&
          projection.thread.settledOverride !== "settled"
        ) {
          const activeAttemptIds = new Set(
            nonterminalRuns(projection).map((run) => run.activeAttemptId),
          );
          const stoppedSessionIds = new Set(
            projection.providerSessions
              .filter((session) => session.status === "stopped" || session.status === "error")
              .map((session) => session.id),
          );
          const orphanedThreadIds = new Set(
            projection.providerThreads
              .filter(
                (thread) =>
                  thread.providerSessionId !== null &&
                  stoppedSessionIds.has(thread.providerSessionId),
              )
              .map((thread) => thread.id),
          );
          const providerTurnIds = projection.providerTurns
            .filter(
              (turn) =>
                turn.status === "running" &&
                turn.runAttemptId !== null &&
                activeAttemptIds.has(turn.runAttemptId) &&
                orphanedThreadIds.has(turn.providerThreadId),
            )
            .map((turn) => turn.id);
          if (providerTurnIds.length > 0) {
            // Re-arm before terminalizing the run. If recovery itself is cut,
            // this pending steer survives the next restart too. The worker
            // starts only after reconciliation has ended the old turn.
            recoveredSteers += yield* outbox
              .requeueFailedSteers({ threadId, providerTurnIds })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({ operation: "reconcile", threadId, cause }),
                ),
              );
          }
        }
        const continuationSessions = new Map(
          projection.providerSessions.map((session) => {
            const original = sessionsBeforeReconciliation.get(session.id) ?? session;
            sessionsBeforeReconciliation.set(session.id, original);
            return [session.id, original] as const;
          }),
        );
        // A settled turn waiting on background work omits stopped sessions
        // from its recovery projection. Restore only sessions this pass saw.
        for (const providerThread of projection.providerThreads) {
          if (providerThread.providerSessionId === null) continue;
          const original = sessionsBeforeReconciliation.get(providerThread.providerSessionId);
          if (original !== undefined) continuationSessions.set(original.id, original);
        }
        const result = yield* reconcileProjection(projection, trigger, queueContinuation, [
          ...continuationSessions.values(),
        ]);
        terminalizedRuns += result.terminalizedRuns;
        stoppedSessions += result.stoppedSessions;
        closedRequests += result.closedRequests;
        retiredEffects += result.retiredEffects;
      });
      for (const threadId of threadIds) {
        yield* reconcileThread(threadId).pipe(
          // A chat with a row this build cannot read, such as after going back to an older
          // version, must not keep the server from starting. A database that cannot be
          // written is no fault of the chat's, and leaving it out would strand its work.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause) && !isProviderStorageFailure(cause),
            (cause) =>
              Effect.logError("Left a thread out of runtime recovery", {
                threadId,
                trigger,
                cause,
              }),
          ),
        );
      }
      const outboxReconciliation = yield* outbox.reconcileAfterProcessLoss.pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeRecoveryError({ operation: "drain-outbox", cause }),
        ),
      );
      return {
        terminalizedRuns,
        stoppedSessions,
        closedRequests,
        retiredEffects: retiredEffects + outboxReconciliation.cancelled,
        requeuedEffects: outboxReconciliation.requeued + recoveredSteers,
      } satisfies ProviderRuntimeReconciliationSummary;
    });

  // Snapshot intent only while providers are live. A provider may finish while
  // this commits; reconciliation reads fresh state after shutdown, and delivery
  // rejects any source run that actually completed. When continuing after updates is off,
  // delivery lists the run in Overview instead: this process cannot tell the next one.
  const prepareForShutdown = Effect.gen(function* () {
    const threadIds = yield* projections.getRecoveryThreadIds("runtime");
    for (const threadId of threadIds) {
      yield* Effect.gen(function* () {
        const projection = yield* readRecoveryState(threadId);
        // Startup enqueues the account-aware continuation under this run's
        // effect ID. A shutdown snapshot would occupy that ID first.
        if (projection.thread.pendingAccountMove !== undefined) return;
        const run = restartContinuationRun(projection, yield* DateTime.now);
        if (!run) return;
        const commandId = CommandId.make(`command:restart-prepare:${run.id}`);
        yield* eventSink.writeWithEffects({
          commandId,
          events: [],
          effects: [
            {
              id: `effect:restart-continuation:${run.id}`,
              commandId,
              threadId,
              request: { type: "provider-runtime.continue", sourceRunId: run.id },
            },
          ],
        });
      }).pipe(
        // One failing thread must not cost the threads after it their continuation.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Failed to prepare a restart continuation", { threadId, cause }),
        ),
      );
    }
  }).pipe(
    Effect.mapError((cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause })),
  );

  const recover = Effect.gen(function* () {
    return (yield* reconcile("startup")) satisfies ProviderRuntimeRecoverySummary;
  });

  return ProviderRuntimeRecoveryService.of({
    reconcile,
    beginShutdown: eventSink.stopWaitingForStorage,
    prepareForShutdown,
    recover,
  });
});

export const layer = Layer.effect(ProviderRuntimeRecoveryService, make);
