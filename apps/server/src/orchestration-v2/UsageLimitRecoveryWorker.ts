import { CommandId, MessageId, type OrchestrationV2Command } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** The persisted run and reset form the identity of one recovery opportunity. */
export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  /** Since when auto-resume was on without a look at the chats, as while the computer slept. */
  missedSinceMs?: number,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  const stoppedMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (!Number.isFinite(resetMs) || resetMs <= stoppedMs) return null;
  // Delegated waits are armed before the child result can be delivered.
  // The scheduler still handles the owner’s independent choices on the child.
  const mayResume = autoResume && !ProjectionStore.isLeadManagedTask(thread);
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const armId = `limit-arm:${identity}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    // Turning the setting on must not wake stops whose reset passed long ago. Only a chat still
    // waiting for its reset takes a continuation, or one that stopped while the setting was on
    // and whose reset passed before this server looked again.
    const missed = mayResume && missedSinceMs !== undefined && stoppedMs >= missedSinceMs;
    if ((resetMs <= nowMs && !missed) || (!mayResume && !snooze)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(armId),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: mayResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (!recovery.autoResume || resetMs > nowMs) return null;
  // The setting may have changed since the server armed this run. An explicit
  // request from the chat's banner has its own command ID and still applies.
  if (
    !autoResume &&
    recovery.delegated === undefined &&
    (recovery.requestId === armId || recovery.requestId === `delegated-reset:${thread.latestRunId}`)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Your usage limit has reset. Continue the task from where it stopped; this is not a request for a status update.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

/** A run's end can be saved a little after its time, and so after a look that followed it. */
const LATE_SAVE_MS = 60_000;

export const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  // The last look that armed every chat it had to, while auto-resume was on. A computer that
  // sleeps in the seconds after a limit wakes past the reset with that chat still unarmed.
  let lastLookMs: number | undefined;
  return Effect.fn("UsageLimitRecoveryWorker.sweep")(function* () {
    const preferences = yield* settings.getSettings;
    const now = yield* DateTime.now;
    if (!preferences.autoResumeLimitedThreads) lastLookMs = undefined;
    const missedSinceMs = lastLookMs === undefined ? undefined : lastLookMs - LATE_SAVE_MS;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(missedSinceMs === undefined ? {} : { missedSince: DateTime.makeUnsafe(missedSinceMs) }),
    });
    const nowMs = DateTime.toEpochMillis(now);
    let armedAll = true;
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        missedSinceMs,
      );
      if (command === null) continue;
      yield* threads.dispatch(command).pipe(
        Effect.catchCause((cause) => {
          armedAll = false;
          return Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          });
        }),
      );
    }
    if (preferences.autoResumeLimitedThreads && armedAll) lastLookMs = nowMs;
  });
});

// The shared scheduler derives due work from persisted failures and recovery
// choices, so restarts need no timer restoration or connected client.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
