import { secretRequestAnswerCommand } from "./secretRequestAnswer.ts";
import { deliverThreadSendCompletion } from "./ThreadSendCompletion.ts";
import { steerRecovery } from "./MidTurnMessageReplay.ts";
import { threadSendFields } from "./NotificationMailbox.ts";
import { createdChatFailureCommand } from "./createdChatFailure.ts";
import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as HandoffBriefService from "./HandoffBriefService.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { RUNTIME_MODE_CHANGED } from "@t3tools/provider-core/server/failure";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  isStorageUnavailable,
  ProviderStorageRetry,
  repeatUntilStorageAvailable,
} from "../persistence/retrySqliteFull.ts";
import * as QuietRuns from "../scheduledTasks/QuietRuns.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import { EffectWorkerSlot } from "./EffectWorkerSlot.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadAccess from "../mcp/threadAccess.ts";

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Effects that spend their time waiting for a provider process, a model or the snapshot of a
 * folder, not on this server's own work. Each belongs to one chat and the outbox already runs a
 * chat's effects one at a time, so holding a worker slot would only make other chats wait: sixty
 * agents started together would come up four at a time, and only four that finish together could
 * share a snapshot.
 */
const WAITS_WITHOUT_SLOT: ReadonlySet<EffectOutbox.OrchestrationEffectRequestV2["type"]> = new Set([
  ...EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
  "provider-session.detach",
  "thread-title.generate",
  "checkpoint.capture",
]);

/** Seen failed at two of these in a row, a turn's unanswered steer is given up. */
const UNANSWERED_STEER_CHECK = "5 seconds";
/** As many looks at a turn that ended well: longer than any program's own limit for an answer. */
const UNANSWERED_AFTER_END_CHECKS = 12;

/**
 * Pure interrupt races with hard process teardown or a dead session produce
 * "not active" protocol errors. Retrying those only delays recovery.
 *
 * Do not apply this to `provider-turn.restart`: that compound effect also runs
 * detach and start. Swallowing a start failure that happens to mention
 * "is not active" would drop the outbox item without ever starting the
 * replacement turn.
 */
export function isNonRetryableProviderTurnControlFailure(
  effectType: string,
  errorText: string,
): boolean {
  // An unanswered steer may already have been accepted. Replaying the
  // effect, including as a follow-up after completion, would deliver it twice.
  if (effectType === "provider-turn.steer") {
    return errorText.includes("CodexAppServerUnresponsiveError");
  }
  if (effectType !== "provider-turn.interrupt") {
    return false;
  }
  return (
    /is not active/i.test(errorText) ||
    /hard teardown is already in progress/i.test(errorText) ||
    /treating as already interrupted/i.test(errorText) ||
    /treating as already stopped/i.test(errorText)
  );
}

export interface OrchestrationEffectExecutorV2Shape {
  /**
   * Runs one claimed effect. `willRetry` is true when the worker will retry a
   * failure, so a step can fail and try again instead of settling the run.
   * `setFilesRestored` notes on a rewind's own row whether its files are back.
   */
  readonly execute: (
    effect: EffectOutbox.OrchestrationEffectV2,
    options?: {
      readonly willRetry: boolean;
      readonly setFilesRestored?: (
        restored: boolean,
      ) => Effect.Effect<void, EffectOutbox.EffectOutboxError>;
    },
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
}

export class OrchestrationEffectExecutorV2 extends Context.Service<
  OrchestrationEffectExecutorV2,
  OrchestrationEffectExecutorV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2") {}

export const layerExecutor: Layer.Layer<
  OrchestrationEffectExecutorV2,
  never,
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunFinalizationService.RunFinalizationService
  | CheckpointRollbackService.CheckpointRollbackServiceV2
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | RuntimeRequestService.RuntimeRequestServiceV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | ThreadManagementService.ThreadManagementService
  | ServerSettings.ServerSettingsService
  | EffectOutbox.EffectOutboxV2
> = Layer.effect(
  OrchestrationEffectExecutorV2,
  Effect.gen(function* () {
    const runFinalization = yield* RunFinalizationService.RunFinalizationService;
    const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
    const checkpointRollback = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const agentScope = yield* AgentScope;
    const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
    const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
    const threadTitleRegeneration =
      yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    // Prepares the workspace of a restarted run. Test runtimes without
    // workspaces leave such a run preparing.
    const threadLaunch = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
    const handoffBriefs = yield* Effect.serviceOption(HandoffBriefService.HandoffBriefService);
    const quietRuns = yield* Effect.serviceOption(QuietRuns.QuietRuns);
    const teamBoard = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
    const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
    const mayStillRead = (reader: OrchestrationV2ThreadShell, threadId: ThreadId) =>
      ThreadAccess.mayStillRead(threads, reader, threadId);
    /**
     * The outbox drops a start after its last attempt. A run still on "starting" then would stay
     * there, with the chat's queue behind it, until the server restarts.
     */
    const endRunThatNeverStarted =
      (effect: EffectOutbox.OrchestrationEffectV2, runId: RunId, willRetry: boolean) =>
      <E>(cause: Cause.Cause<E>) =>
        willRetry || Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : providerTurnStart
              .abandon({ threadId: effect.threadId, runId, cause: Cause.squash(cause) })
              .pipe(
                Effect.catchCause((abandonCause) =>
                  Effect.logWarning("Failed to end a run whose provider turn never started", {
                    effectId: effect.id,
                    cause: abandonCause,
                  }),
                ),
              );
    /**
     * The agent forgot the subagents of the turns an undo took back, so their work reaches nobody.
     * Those on another computer end with their card, and agents' own ones with their session.
     */
    const stopUndoneSubagents = (threadId: ThreadId, commandId: CommandId) =>
      Effect.gen(function* () {
        const { subagents } = yield* threads.getThreadRecords(threadId, ["subagents"], {
          activeSubagentsOnly: true,
        });
        const working = subagents.filter(
          (task) => task.origin === "app_owned" && task.remote === undefined,
        );
        if (working.length === 0) return;
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runIds: working.flatMap((task) => task.runId ?? []),
        });
        const undone = new Set(
          runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
        );
        for (const task of working) {
          if (task.childThreadId === null || task.runId === null || !undone.has(task.runId))
            continue;
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${commandId}:undone:${task.childThreadId}`),
            threadId: task.childThreadId,
            reason: "The message that started it was taken back.",
          });
        }
      }).pipe(
        // The undo itself is done, so this must not make it look failed.
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to stop the subagents of an undone turn", { threadId, cause }),
        ),
      );
    return OrchestrationEffectExecutorV2.of({
      execute: (effect, options) => {
        const willRetry = options?.willRetry ?? false;
        switch (effect.request.type) {
          case "secret-request.answered": {
            const request = effect.request;
            return Effect.gen(function* () {
              const thread = yield* threads.getThreadShell(effect.threadId);
              if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
                return;
              yield* threads.dispatch(secretRequestAnswerCommand(effect.threadId, request));
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "subagent-update.held":
            return Effect.die("Only the MCP parent watcher can claim held updates.");
          case "thread-send.complete":
            return deliverThreadSendCompletion(
              threads,
              effect.threadId,
              effect.commandId,
              effect.request,
              mayStillRead,
              fileSystem,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "scheduled-run.ended":
            return Option.isSome(quietRuns)
              ? quietRuns.value.runEnded({ threadId: effect.threadId, ...effect.request })
              : Effect.void;
          case "created-chat.failure": {
            const request = effect.request;
            return Effect.gen(function* () {
              const creator = yield* threads.getThreadShell(request.creatorThreadId);
              if (creator === null || creator.deletedAt !== null) return;
              if (!(yield* mayStillRead(creator, effect.threadId))) return;
              yield* threads.dispatch(createdChatFailureCommand(effect.threadId, request));
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-runtime.continue": {
            const sourceRunId = effect.request.sourceRunId;
            const accountMove = effect.request.accountMove;
            return Effect.gen(function* () {
              const newest =
                accountMove === undefined
                  ? yield* outbox.pendingRestartContinuation(effect.threadId)
                  : undefined;
              return yield* continueRestartedRun({
                threadId: effect.threadId,
                sourceRunId,
                accountMove,
                overtaken: newest !== undefined && newest !== sourceRunId,
              });
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(ServerSettings.ServerSettingsService, settings),
              Effect.flatMap((runId) =>
                runId === undefined || Option.isNone(threadLaunch)
                  ? Effect.void
                  : threadLaunch.value.prepareRun({
                      commandId: CommandId.make(`command:restart-continuation:${sourceRunId}`),
                      threadId: effect.threadId,
                      runId,
                    }),
              ),
              // A continuation that will never run still owes a delegated parent a result.
              Effect.tapError(() =>
                willRetry
                  ? Effect.void
                  : threads.recoverDelegatedTask(effect.threadId, sourceRunId, "restart"),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-continuation.await":
            // Settle after a quiet turn's grace period or check for a delegated limit reset.
            return threads.recoverDelegatedTask(effect.threadId, effect.request.sourceRunId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "provider-session.runtime-mode.apply": {
            const request = effect.request;
            return Effect.gen(function* () {
              const thread = yield* threads.getThreadShell(effect.threadId);
              if (
                thread?.activeProviderThreadId !== request.providerThreadId ||
                thread.runtimeMode !== request.runtimeMode ||
                thread.archivedAt !== null ||
                thread.deletedAt !== null
              )
                return;
              const runtime = yield* providerSessions.get(request.providerSessionId);
              if (Option.isNone(runtime) || runtime.value.setRuntimeMode === undefined) return;
              const change = runtime.value.setRuntimeMode(request);
              if (request.stricter !== true) return yield* change;
              // An agent that does not take a stricter mode may not go on in the looser one.
              const taken = yield* change.pipe(
                Effect.map((answer) => answer !== "unanswered"),
                Effect.catch((cause) =>
                  Effect.logWarning("Agent refused a stricter permission mode", { cause }).pipe(
                    Effect.as(false),
                  ),
                ),
              );
              if (!taken)
                yield* providerSessions.detach({
                  providerSessionId: request.providerSessionId,
                  threadId: effect.threadId,
                  detail: RUNTIME_MODE_CHANGED,
                });
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.detach": {
            const detach = providerSessions.detach({
              providerSessionId: effect.request.providerSessionId,
              threadId: effect.threadId,
              ...(effect.request.detail === undefined ? {} : { detail: effect.request.detail }),
              ...(effect.request.revokeMcpCredential === undefined
                ? {}
                : { revokeMcpCredential: effect.request.revokeMcpCredential }),
            });
            const handoffBrief = effect.request.handoffBrief;
            return (
              handoffBrief === undefined || Option.isNone(handoffBriefs)
                ? detach
                : handoffBriefs.value.requestThenDetach({
                    threadId: effect.threadId,
                    providerSessionId: effect.request.providerSessionId,
                    targetInstanceId: handoffBrief.targetInstanceId,
                    detach,
                  })
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-turn.start":
            return providerTurnStart
              .start({
                threadId: effect.threadId,
                runId: effect.request.runId,
                willRetry,
                attempt: effect.attemptCount,
              })
              .pipe(
                Effect.tapCause(endRunThatNeverStarted(effect, effect.request.runId, willRetry)),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-turn.interrupt": {
            const request = effect.request;
            return providerTurnControl
              .interrupt({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                ...(request.cancelsWakes === true ? { cancelsWakes: true } : {}),
                ...(request.subagent === undefined
                  ? {}
                  : {
                      subagent: {
                        ...request.subagent,
                        requestedAt: DateTime.makeUnsafe(effect.createdAt),
                      },
                    }),
              })
              .pipe(
                Effect.tapError((cause) =>
                  request.subagent === undefined
                    ? Effect.void
                    : Effect.logWarning("orchestration-v2.subagent-stop-failed", {
                        effectId: effect.id,
                        cause,
                      }),
                ),
                Effect.catch((cause) =>
                  request.subagent === undefined &&
                  isNonRetryableProviderTurnControlFailure(
                    request.type,
                    Cause.pretty(Cause.fail(cause)),
                  )
                    ? Effect.void
                    : Effect.fail(cause),
                ),
                // A targeted Stop repairs only an outcome the provider actually observed.
                // A full-turn Stop retains its existing process-teardown repair.
                Effect.andThen((outcome) =>
                  request.subagent !== undefined && outcome === undefined
                    ? Effect.void
                    : threads.dispatch({
                        type: "thread.background-work.settle",
                        commandId: CommandId.make(`${effect.id}:background-work-settled`),
                        ...(request.subagent === undefined || outcome === undefined
                          ? {}
                          : {
                              subagent: {
                                id: request.subagent.id,
                                stoppedAt: DateTime.makeUnsafe(effect.createdAt),
                                outcome,
                              },
                            }),
                        threadId: effect.threadId,
                        providerThreadId: request.providerThreadId,
                        providerTurnId: request.providerTurnId,
                      }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-turn.steer": {
            const request = effect.request;
            const boardSteer =
              request.steerExistingOnly === true && request.messageId.startsWith("team-board:");
            const steer = providerTurnControl.steer({
              threadId: effect.threadId,
              providerSessionId: effect.request.providerSessionId,
              providerThreadId: effect.request.providerThreadId,
              providerTurnId: effect.request.providerTurnId,
              messageId: effect.request.messageId,
            });
            const deliver = boardSteer
              ? Effect.uninterruptibleMask((restore) =>
                  Effect.suspend(() => {
                    const receipt = teamBoard?.reserveSteer(
                      effect.threadId,
                      request.messageId,
                      effect.commandId,
                    );
                    if (receipt === undefined) return Effect.void;
                    return restore(steer).pipe(
                      Effect.onExit((exit) => receipt.finish(Exit.isSuccess(exit))),
                    );
                  }),
                )
              : steer;
            // A provider whose turn is over may never answer the steer, and the checkpoint and
            // every later send wait behind it. One that does answer says the turn is over, and
            // the message then goes on as the next turn, so it gets time to. After a turn that
            // ended well the message goes on like that also without an answer. After a Stop it
            // waits for the user's next message, and an undo asked for meanwhile can begin.
            const turnOverWithoutAnswer = Effect.gen(function* () {
              const turnEnd = Effect.gen(function* () {
                const { messages, providerTurns } = yield* threads.getThreadRecords(
                  effect.threadId,
                  ["messages", "providerTurns"],
                  { messageIds: [request.messageId], providerTurnIds: [request.providerTurnId] },
                );
                const runId = messages[0]?.runId;
                if (runId == null) return undefined;
                const { runs } = yield* threads.getThreadRecords(effect.threadId, ["runs"], {
                  runIds: [runId],
                });
                if (runs[0]?.status === "failed") return "failed" as const;
                const turn = providerTurns?.find((turn) => turn.id === request.providerTurnId);
                if (turn?.status === "completed") return "completed" as const;
                return turn?.status === "interrupted" || turn?.status === "cancelled"
                  ? ("stopped" as const)
                  : undefined;
                // A read that fails says nothing. The next look asks again.
              }).pipe(Effect.orElseSucceed(() => undefined));
              let looks = 0;
              let end: "failed" | "completed" | "stopped" | undefined;
              do {
                yield* Effect.sleep(UNANSWERED_STEER_CHECK);
                const seen = yield* turnEnd;
                looks = seen !== undefined && seen === end ? looks + 1 : 1;
                end = seen;
              } while (
                end === undefined ||
                looks < (end === "completed" ? UNANSWERED_AFTER_END_CHECKS : 2)
              );
              yield* Effect.logWarning("Gave up on a steer its provider never answered", {
                effectId: effect.id,
                threadId: effect.threadId,
              });
              if (end === "failed") return true as const;
              return yield* new ProviderTurnControlService.ProviderTurnControlError({
                threadId: effect.threadId,
                operation: "steer",
                providerTurnId: request.providerTurnId,
                turnCompleted: true,
              });
            });
            return deliver.pipe(
              Effect.raceFirst(turnOverWithoutAnswer),
              Effect.tap((gaveUp) =>
                Effect.gen(function* () {
                  // Not accepted, so a subagent's result it carried is delivered again.
                  if (gaveUp === true) return;
                  if (boardSteer || effect.request.type !== "provider-turn.steer") return;
                  const messageId = effect.request.messageId;
                  const projection = yield* threads.getThreadRecords(
                    effect.threadId,
                    ["messages"],
                    { messageIds: [effect.request.messageId] },
                  );
                  const message = projection.messages.find((row) => row.id === messageId);
                  if (message?.delegatedCompletion === undefined) return;
                  yield* threads.dispatch({
                    type: "notification.delivery.accept",
                    commandId: CommandId.make(`command:mailbox-accepted:${effect.id}`),
                    threadId: effect.threadId,
                    messageId: message.id,
                  });
                  // The model has read it: failing here would steer it in a second time.
                }).pipe(
                  repeatUntilStorageAvailable,
                  Effect.provideService(ProviderStorageRetry, "until_available"),
                ),
              ),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (
                    !("turnCompleted" in error) ||
                    (!error.turnCompleted && !error.queueFollowUp) ||
                    effect.request.type !== "provider-turn.steer"
                  ) {
                    return yield* error;
                  }
                  if (effect.request.steerExistingOnly === true) return;
                  const messageId = effect.request.messageId;
                  const projection = yield* threads.getThreadRecords(
                    effect.threadId,
                    ["messages", "runs", "turnItems"],
                    {
                      messageDelivery: { messageId },
                      turnItemTypes: ["user_message"],
                      turnItemMessageIds: [messageId],
                    },
                  );
                  // Process loss can re-arm the original effect. Pending steers are owned by
                  // restart/retry or queue recovery. A late worker must not send another copy.
                  const item = projection.turnItems.find(
                    (entry) => entry.type === "user_message" && entry.messageId === messageId,
                  );
                  if (item?.type === "user_message") {
                    const owner = steerRecovery(item);
                    if (owner !== "worker" && (error.turnCompleted || owner !== "queue")) return;
                  }
                  const message = projection.messages.find((item) => item.id === messageId);
                  const run = projection.runs.find((item) => item.id === message?.runId);
                  if (message === undefined || run === undefined) return yield* error;
                  if (projection.thread.deletedAt !== null) return;
                  // Recovery already gave it a turn of its own.
                  if (run.userMessageId === message.id) return;
                  // The turn can end while Stop is still on its way. Starting a follow-up
                  // then would undo the Stop.
                  const { turnItems: stops } = yield* threads.getThreadRecords(
                    effect.threadId,
                    ["turnItems"],
                    { turnItemTypes: ["run_interrupt_request"], turnItemRunIds: [run.id] },
                  );
                  const stopped = stops.some(
                    (stop) => stop.type === "run_interrupt_request" && !stop.forAccountMove,
                  );
                  if (stopped && item?.type === "user_message") {
                    // Records that it was never read, so the user's next message brings it.
                    yield* threads
                      .dispatch({
                        type: "message.dispatch",
                        commandId: CommandId.make(`command:steer-follow-up:${effect.id}`),
                        threadId: effect.threadId,
                        messageId: message.id,
                        text: message.text,
                        attachments: message.attachments,
                        createdBy: message.createdBy,
                        creationSource: message.creationSource,
                        dispatchMode: { type: "queue_after_active" },
                        unreadSteer: {
                          runId: run.id,
                          afterRunOrdinal: effect.request.afterRunOrdinal ?? run.ordinal,
                          earlierMessages: [],
                          requestedAt: message.createdAt,
                        },
                      })
                      .pipe(
                        // Only this write tells that the message was not read.
                        repeatUntilStorageAvailable,
                        Effect.provideService(ProviderStorageRetry, "until_available"),
                        Effect.ignore({ log: "Warn" }),
                      );
                    return;
                  }
                  const owned = message.delegatedCompletion;
                  // Stop drops other news. Send now and Stop reply end only the turn it was sent into.
                  if (
                    owned === undefined &&
                    (ProjectionStore.allWorkWasStopped(stops) ||
                      (stopped && message.notification === undefined))
                  )
                    return;
                  if (owned !== undefined) {
                    // The agent can read a result itself while its turn decides on the steer, and
                    // Stop settles its subagents' results. A stop that lets them work on, as "Send
                    // now" does, still owes this one, and it holds back the next.
                    const { runs: parents } = yield* threads.getThreadRecords(
                      effect.threadId,
                      ["runs"],
                      { runIds: [owned.parentRunId] },
                    );
                    const cohort = parents[0]?.delegatedCompletion;
                    if (cohort?.disposition !== "open" || cohort.delivery?.messageId !== message.id)
                      return;
                  }
                  // The continuation of a turn that a restart cut repeats the messages it left
                  // unread, and results are offered again. Nobody repeats other news, so that
                  // queues behind the continuation.
                  if (
                    (message.notification === undefined ||
                      message.delegatedCompletion !== undefined) &&
                    (yield* outbox.pendingRestartContinuation(effect.threadId)) === run.id
                  )
                    return;
                  // Notifications must be queued messages.
                  const queued =
                    message.delegatedCompletion !== undefined || message.notification !== undefined;
                  // Reuse the message identity and a stable command receipt so an outbox
                  // retry cannot append a duplicate message or start a second follow-up.
                  yield* threads
                    .dispatch({
                      type: "message.dispatch",
                      commandId: CommandId.make(`command:steer-follow-up:${effect.id}`),
                      threadId: effect.threadId,
                      messageId: message.id,
                      text: message.text,
                      ...(message.context ? { context: message.context } : {}),
                      attachments: message.attachments,
                      // A user's follow-up starts on the thread's saved selection,
                      // which already holds the steer's choice. A delegated
                      // completion stays pinned to the run it reports to.
                      ...(message.delegatedCompletion === undefined
                        ? {}
                        : { modelSelection: run.modelSelection }),
                      dispatchMode: {
                        type: queued ? "queue_after_active" : "start_immediately",
                      },
                      steerQueuePosition: effect.request.queuePosition,
                      ...(error.steeringDeclined
                        ? error.steerRefused
                          ? { refusedSteerTurnId: effect.request.providerTurnId }
                          : { declinedSteerTurnId: effect.request.providerTurnId }
                        : {}),
                      createdBy: message.createdBy,
                      creationSource: message.creationSource,
                      ...(message.delegatedCompletion === undefined
                        ? {}
                        : { delegatedCompletion: message.delegatedCompletion }),
                      ...(message.notification === undefined
                        ? {}
                        : { notification: message.notification }),
                      ...(message.scheduledTaskId === undefined
                        ? {}
                        : { scheduledTaskId: message.scheduledTaskId }),
                      ...threadSendFields(message),
                    })
                    .pipe(
                      // The turn that just completed leaves no further retry
                      // target once the instance is off: the completed turn
                      // stands as the thread's result instead of going
                      // through the outbox's bounded retry on a refusal that
                      // retrying cannot change.
                      Effect.catchTags({
                        ThreadManagementProviderInstanceDisabledError: (disabledError) =>
                          Effect.logInfo(
                            "orchestration-v2.effect-worker.steer-follow-up-disabled",
                            {
                              threadId: effect.threadId,
                              messageId: message.id,
                              projectId: disabledError.projectId,
                              instanceId: disabledError.instanceId,
                            },
                          ),
                      }),
                    );
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-turn.restart":
            return providerTurnControl
              .interruptAndAwaitTerminal({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                providerTurnId: effect.request.providerTurnId,
                interruptedAttemptId: effect.request.interruptedAttemptId,
                ...(effect.request.sessionTransition?.type === "replace"
                  ? {
                      replacementProviderSessionId:
                        effect.request.sessionTransition.replacementProviderSessionId,
                    }
                  : {}),
              })
              .pipe(
                Effect.andThen(
                  effect.request.sessionTransition?.type === "replace"
                    ? providerSessions.detach({
                        providerSessionId: effect.request.providerSessionId,
                        threadId: effect.threadId,
                        detail: "Selection change requires a provider session restart.",
                      })
                    : effect.request.sessionTransition?.type === "detach"
                      ? providerSessions.detach({
                          providerSessionId: effect.request.providerSessionId,
                          threadId: effect.threadId,
                          detail: "Provider thread handoff replaced this session binding.",
                        })
                      : Effect.void,
                ),
                Effect.andThen(
                  providerTurnStart.start({
                    threadId: effect.threadId,
                    runId: effect.request.runId,
                    willRetry,
                    attempt: effect.attemptCount,
                  }),
                ),
                Effect.tapCause(endRunThatNeverStarted(effect, effect.request.runId, willRetry)),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "runtime-request.respond":
            return runtimeRequests
              .respond({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                requestId: effect.request.requestId,
                ...(effect.request.decision === undefined
                  ? {}
                  : { decision: effect.request.decision }),
                ...(effect.request.answers === undefined
                  ? {}
                  : { answers: effect.request.answers }),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-thread.rollback":
            if (effect.request.interrupted === true) {
              // Its first claim since it was asked for: the server ended before it began.
              const untouched = effect.attemptCount <= 1;
              return threads
                .dispatch({
                  type: "checkpoint.rollback.fail",
                  commandId: CommandId.make(`${effect.commandId}:rollback-interrupted`),
                  threadId: effect.threadId,
                  requestId: effect.commandId,
                  message: untouched
                    ? CheckpointRollbackService.ROLLBACK_NOT_BEGUN_MESSAGE
                    : CheckpointRollbackService.ROLLBACK_INTERRUPTED_MESSAGE,
                  filesUncertain: !untouched,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                  ),
                );
            }
            return checkpointRollback
              .execute({
                requestId: effect.commandId,
                threadId: effect.threadId,
                providerThreadId: effect.request.providerThreadId,
                checkpointId: effect.request.checkpointId,
                scopeId: effect.request.scopeId,
                ...(effect.request.restoreFiles === undefined
                  ? {}
                  : { restoreFiles: effect.request.restoreFiles }),
                filesRestored: effect.request.filesRestored === true,
                willRetry,
                ...(options?.setFilesRestored === undefined
                  ? {}
                  : { setFilesRestored: options.setFilesRestored }),
                ...(effect.request.selectedInstanceId === undefined
                  ? {}
                  : { selectedInstanceId: effect.request.selectedInstanceId }),
                ...(effect.request.asked === undefined ? {} : { asked: effect.request.asked }),
              })
              .pipe(
                // The last failed attempt tells waiting clients it failed,
                // instead of leaving them to time out. Clients get a fixed
                // message; the worker logs the full cause for each attempt.
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "checkpoint.rollback.fail",
                          commandId: CommandId.make(`${effect.commandId}:rollback-failed`),
                          threadId: effect.threadId,
                          requestId: effect.commandId,
                          message: CheckpointRollbackService.rollbackFailureMessage(cause),
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Effect.logWarning("Failed to record rollback failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                          ),
                        ),
                ),
                Effect.andThen(stopUndoneSubagents(effect.threadId, effect.commandId)),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "checkpoint.capture": {
            const { runId, scopeId } = effect.request;
            return runFinalization
              .finalize({ willRetry, threadId: effect.threadId, runId, scopeId })
              .pipe(
                // A redelivered capture emits no terminal event to wake the parent.
                Effect.flatMap((result) =>
                  result === "already-captured"
                    ? threads.recoverCheckpointDelegation(effect.threadId, runId)
                    : Effect.void,
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "terminal.cleanup":
            return resourceCleanup.cleanupTerminals(effect.threadId).pipe(
              // A project takes its chats with it without their own delete command.
              Effect.andThen(agentScope.endLeft?.({ threadId: effect.threadId }) ?? Effect.void),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "preview.cleanup":
            return resourceCleanup.cleanupPreviews(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "attachment.cleanup":
            return resourceCleanup.cleanupAttachments(effect.request.attachmentIds).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "thread-title.generate":
            return threadTitleRegeneration
              .execute({
                threadId: effect.threadId,
                requestId: effect.commandId,
                kind: effect.request.kind,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "delegated-tasks.stop":
            if (effect.request.undoneTurnsOnly === true)
              return stopUndoneSubagents(effect.threadId, effect.commandId);
            return threads
              .stopDelegatedTasks({
                threadId: effect.threadId,
                commandId: effect.commandId,
                reason: effect.request.reason,
              })
              .pipe(
                Effect.andThen(
                  effect.request.deleteSubagentThreads === true
                    ? threads.deleteDelegatedTasks({
                        threadId: effect.threadId,
                        commandId: effect.commandId,
                      })
                    : Effect.void,
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
        }
      },
    });
  }),
);

export class OrchestrationEffectWorkerError extends Schema.TaggedError<OrchestrationEffectWorkerError>()(
  "OrchestrationEffectWorkerError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectWorkerError = Schema.is(OrchestrationEffectWorkerError);

// Only the claiming worker settles its row, and a running row blocks every later effect on its
// thread until the server restarts. So settling waits out a database that is locked, full or
// unwritable. onError masks interruption, so retries must restore it.
const settlementRetrySchedule = Schedule.exponential("100 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(5))),
  ),
);
const retryWhileUnavailable = <A>(settlement: Effect.Effect<A, EffectOutbox.EffectOutboxError>) =>
  Effect.interruptible(
    Effect.retry(settlement, { schedule: settlementRetrySchedule, while: isStorageUnavailable }),
  );

interface EffectWorkerLane {
  readonly awaitWork: Effect.Effect<void>;
  readonly runOnce: Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextClaimableAt: Effect.Effect<
    Option.Option<DateTime.Utc>,
    OrchestrationEffectWorkerError
  >;
}

export interface OrchestrationEffectWorkerV2Shape extends EffectWorkerLane {
  readonly reservedLanes: Effect.Effect<
    Readonly<Record<EffectOutbox.ReservedEffectClaimLane, EffectWorkerLane>>
  >;
  readonly runRecoveryOnce: Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly drain: (maxEffects?: number) => Effect.Effect<number, OrchestrationEffectWorkerError>;
}

export class OrchestrationEffectWorkerV2 extends Context.Service<
  OrchestrationEffectWorkerV2,
  OrchestrationEffectWorkerV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectWorkerV2") {}

export interface OrchestrationEffectWorkerOptions {
  readonly workerId?: string;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
}

export const layerWithOptions = (
  options: OrchestrationEffectWorkerOptions = {},
): Layer.Layer<
  OrchestrationEffectWorkerV2,
  never,
  EffectOutbox.EffectOutboxV2 | OrchestrationEffectExecutorV2
> =>
  Layer.effect(
    OrchestrationEffectWorkerV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const executor = yield* OrchestrationEffectExecutorV2;
      const workerId = options.workerId ?? `orchestration-v2:${process.pid}`;
      const leaseDurationMs = Math.max(1, options.leaseDurationMs ?? 30_000);
      const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
      const wasCancelled = (effectId: string) =>
        outbox.get(effectId).pipe(
          Effect.map(
            Option.match({
              onNone: () => false,
              onSome: (effect) => effect.status === "cancelled",
            }),
          ),
        );
      const requeueClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : outbox
              .retry({
                effectId: effect.id,
                workerId,
                error: `Worker failed before settling the claimed effect: ${Cause.pretty(cause)}`,
                delayMs: 0,
              })
              .pipe(
                retryWhileUnavailable,
                Effect.flatMap((requeued) =>
                  requeued
                    ? Effect.logWarning("Requeued effect after unexpected worker failure", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      })
                    : Effect.logWarning("Could not requeue effect after worker lost its lease", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      }),
                ),
                Effect.catchCause((requeueCause) =>
                  Effect.logError("Failed to requeue effect after unexpected worker failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                    error: Cause.pretty(requeueCause),
                  }),
                ),
              );
      const terminalizeClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return outbox
          .fail({
            effectId: effect.id,
            workerId,
            error: `Worker failed to settle a process-bound effect after execution started: ${Cause.pretty(cause)}`,
          })
          .pipe(
            retryWhileUnavailable,
            Effect.flatMap((failed) =>
              failed
                ? Effect.logError("Terminalized process-bound effect after settlement failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                  })
                : Effect.logWarning(
                    "Could not terminalize process-bound effect after worker lost its lease",
                    {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    },
                  ),
            ),
            Effect.catchCause((failCause) =>
              Effect.logError(
                "Failed to terminalize process-bound effect after settlement failure",
                {
                  effectId: effect.id,
                  effectType: effect.request.type,
                  error: Cause.pretty(failCause),
                },
              ),
            ),
          );
      };
      const recoverPostSuccessSettlement = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.some(
          (effectType) => effectType === effect.request.type,
        )
          ? requeueClaim(effect, cause)
          : terminalizeClaim(effect, cause);

      const runOnce = (
        lane: EffectOutbox.EffectClaimLane = "all",
        excludeRestartContinuations = false,
      ) =>
        Effect.gen(function* () {
          const claimExit = yield* Effect.exit(
            outbox.claimNext({ workerId, leaseDurationMs, excludeRestartContinuations, lane }),
          );
          yield* increment(orchestrationEffectClaimsTotal, {
            result: Exit.isFailure(claimExit)
              ? "error"
              : Option.isNone(claimExit.value)
                ? "empty"
                : "claimed",
          });
          if (Exit.isFailure(claimExit)) return yield* Effect.failCause(claimExit.cause);
          const claimed = claimExit.value;
          if (Option.isNone(claimed)) {
            return false;
          }
          const effect = claimed.value;
          // Arm the process-local cancellation signal before re-reading durable
          // state. A cancellation that commits after the row read has begun can
          // then still win the execution race instead of falling into the gap
          // between the read and signal registration.
          const cancellation = outbox
            .awaitCancellation(effect.id)
            .pipe(Effect.as("cancelled" as const));
          const cancelledBeforeExecution = yield* Effect.gen(function* () {
            const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
            const eligibleAt = Math.max(
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.createdAt)),
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt)),
            );
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationEffectQueueWait,
                metricAttributes({ effect_type: effect.request.type }),
              ),
              Duration.millis(Math.max(0, claimedAt - eligibleAt)),
            );
            // Cancellation can commit after the durable claim but before the
            // process-local Deferred is registered. Re-read the authoritative row
            // once before starting external work; later cancellations use the
            // Deferred raced below.
            if (yield* wasCancelled(effect.id)) {
              yield* outbox.clearCancellation(effect.id);
              return true;
            }
            return false;
          }).pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (cancelledBeforeExecution) return true;

          // From here the effect settles its own row whenever it ends, slot or not.
          if (WAITS_WITHOUT_SLOT.has(effect.request.type)) yield* (yield* EffectWorkerSlot).release;

          const execution = executor
            .execute(effect, {
              willRetry: effect.attemptCount < maxAttempts,
              setFilesRestored: (restored) =>
                outbox
                  .setFilesRestored({ effectId: effect.id, workerId, restored })
                  .pipe(retryWhileUnavailable),
            })
            .pipe(Effect.as("executed" as const));
          const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
            Effect.ensuring(outbox.clearCancellation(effect.id)),
          );
          if (Exit.isSuccess(exit) && exit.value === "cancelled") {
            return true;
          }
          if (Exit.isSuccess(exit)) {
            return yield* Effect.gen(function* () {
              // Going back in line here would do the work twice, such as repeat a steer.
              const completed = yield* outbox
                .succeed({ effectId: effect.id, workerId })
                .pipe(retryWhileUnavailable);
              if (!completed) {
                if (yield* wasCancelled(effect.id)) return true;
                return yield* new OrchestrationEffectWorkerError({
                  operation: "complete",
                  effectId: effect.id,
                  cause: "The worker no longer owns the effect lease.",
                });
              }
              return true;
            }).pipe(Effect.onError((cause) => recoverPostSuccessSettlement(effect, cause)));
          }

          const error = Cause.pretty(exit.cause);
          const nonRetryable = isNonRetryableProviderTurnControlFailure(effect.request.type, error);
          yield* Effect.logWarning("Orchestration effect execution failed", {
            effectId: effect.id,
            effectType: effect.request.type,
            attemptCount: effect.attemptCount,
            nonRetryable,
            error,
          });
          // Prefer succeed for terminal interrupt races so the outbox does not
          // keep a failed interrupt around; fail only when we must not retry.
          const updated = nonRetryable
            ? yield* outbox
                .succeed({ effectId: effect.id, workerId })
                .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
            : effect.attemptCount >= maxAttempts
              ? yield* outbox
                  .fail({ effectId: effect.id, workerId, error })
                  .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
              : yield* outbox
                  .retry({
                    effectId: effect.id,
                    workerId,
                    error,
                    delayMs: Math.min(30_000, 100 * 2 ** Math.max(0, effect.attemptCount - 1)),
                  })
                  .pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (!updated) {
            if (yield* wasCancelled(effect.id)) return true;
            return yield* new OrchestrationEffectWorkerError({
              operation: "reschedule",
              effectId: effect.id,
              cause: "The worker no longer owns the effect lease.",
            });
          }
          return true;
        }).pipe(
          Effect.mapError((cause) =>
            isOrchestrationEffectWorkerError(cause)
              ? cause
              : new OrchestrationEffectWorkerError({ operation: "run", cause }),
          ),
        );

      const forLane = (
        lane: EffectOutbox.EffectClaimLane,
        availability: EffectOutbox.EffectAvailability,
      ): EffectWorkerLane => ({
        awaitWork: availability.awaitAvailable,
        runOnce: runOnce(lane),
        nextClaimableAt: availability.nextClaimableAt.pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectWorkerError({
                operation: "next-claimable",
                cause,
              }),
          ),
        ),
      });

      return OrchestrationEffectWorkerV2.of({
        ...forLane("all", outbox),
        reservedLanes: outbox.reservedLanes.pipe(
          Effect.map((lanes) => ({
            "non-start": forLane("non-start", lanes["non-start"]),
            "interactive-start": forLane("interactive-start", lanes["interactive-start"]),
          })),
        ),
        runRecoveryOnce: runOnce("all", true),
        drain: (maxEffects = Number.MAX_SAFE_INTEGER) =>
          Effect.gen(function* () {
            let completed = 0;
            while (completed < maxEffects && (yield* runOnce())) {
              completed += 1;
            }
            return completed;
          }),
      });
    }),
  );

export const layer = layerWithOptions();

export interface OrchestrationEffectDaemonOptions {
  readonly concurrency?: number;
  readonly livenessPollIntervalMs?: number;
}

const DEFAULT_EFFECT_WORKER_CONCURRENCY = 4;
const DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS = 30_000;
// A provider request can go unanswered indefinitely. After this wait the slot takes other
// work, while the stuck execution keeps its running row (which holds back only its own
// chat) and settles it whenever it ends. It is never cancelled here.
const EFFECT_WORKER_SLOT_WAIT = Duration.seconds(30);

export const runDaemonWithOptions = (options: OrchestrationEffectDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* OrchestrationEffectWorkerV2;
      const reservedLanes = yield* worker.reservedLanes;
      const scope = yield* Effect.scope;
      const requestedConcurrency = options.concurrency ?? DEFAULT_EFFECT_WORKER_CONCURRENCY;
      const concurrency = Number.isFinite(requestedConcurrency)
        ? Math.max(1, Math.floor(requestedConcurrency))
        : DEFAULT_EFFECT_WORKER_CONCURRENCY;
      const requestedLivenessPollIntervalMs =
        options.livenessPollIntervalMs ?? DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessPollIntervalMs)
        ? Math.max(1, Math.floor(requestedLivenessPollIntervalMs))
        : DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      // Post-commit notifications are the low-latency path. `availableAt` is the
      // durable retry schedule, and the long liveness poll only recovers from a
      // missed in-process notification or work inserted by another process.
      const runWorker = Effect.fnUntraced(function* (lane: EffectWorkerLane) {
        while (true) {
          // An effect waiting on a busy model slot gives its slot back right away.
          const released = yield* Deferred.make<void>();
          const attempt = yield* lane.runOnce.pipe(
            Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
            Effect.catchCause((cause) =>
              Effect.logWarning("Orchestration effect worker failed", cause).pipe(
                Effect.as("failed" as const),
              ),
            ),
            Effect.provideService(EffectWorkerSlot, {
              release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
            }),
            Effect.forkIn(scope),
          );
          const outcome = yield* Fiber.join(attempt).pipe(
            Effect.raceFirst(Deferred.await(released).pipe(Effect.as("worked" as const))),
            Effect.timeoutOption(EFFECT_WORKER_SLOT_WAIT),
            Effect.map(Option.getOrElse(() => "worked" as const)),
          );
          if (outcome === "worked") {
            yield* Effect.yieldNow;
            continue;
          }
          if (outcome === "failed") {
            // A due row can remain visible when a claim UPDATE fails. Do not
            // feed that past deadline back into the scheduler and retry at the
            // one-millisecond floor; let transient database failures cool off.
            yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
            continue;
          }

          const nextClaimableAt = yield* lane.nextClaimableAt.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Failed to read the next orchestration effect deadline",
                cause,
              ).pipe(Effect.as(Option.none<DateTime.Utc>())),
            ),
          );
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const sleepMs = Option.match(nextClaimableAt, {
            onNone: () => livenessPollIntervalMs,
            onSome: (availableAt) => {
              const untilAvailable = DateTime.toEpochMillis(availableAt) - now;
              return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
            },
          });
          yield* Effect.raceFirst(
            lane.awaitWork.pipe(Effect.as("notified" as const)),
            Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
          );
        }
      });

      return yield* Effect.all(
        [
          ...Array.from({ length: concurrency }, () => runWorker(worker)),
          // Reserve capacity for completion and controls even during a start
          // burst, and for a user's own start while agent starts fill the pool.
          runWorker(reservedLanes["non-start"]),
          runWorker(reservedLanes["interactive-start"]),
        ],
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }),
  );

export const runDaemon = runDaemonWithOptions();
