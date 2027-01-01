import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { armedBySetting } from "./limitWait.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const LIMIT_RESET_PROMPT =
  "Usage limit reset. Continue the task; files may have changed. This is not a request for a status update.";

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
    // Turning the setting on must not wake old stops. An owner can have asked for this one.
    const missed =
      mayResume &&
      (thread.autoResumeAtLimit === true ||
        (missedSinceMs !== undefined && stoppedMs >= missedSinceMs));
    // On when the turn stopped, off since: saved as off, or it would count as missed for good.
    const calledOff =
      !autoResume &&
      thread.autoResumeAtLimit === true &&
      !ProjectionStore.isLeadManagedTask(thread);
    if (!calledOff && ((resetMs <= nowMs && !missed) || (!mayResume && !snooze))) return null;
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
  // What the setting chose follows the setting until the reset. Left as it was, the chat would
  // promise a resume that is off, and turning the setting on weeks later would start old work.
  // An explicit request from the chat's banner has its own command ID and still applies.
  if (
    armedBySetting(recovery.requestId) &&
    recovery.delegated === undefined &&
    (recovery.autoResume ? !autoResume : mayResume && resetMs > nowMs)
  ) {
    const changes = Number(recovery.requestId?.split(`${armId}:`)[1] ?? 0);
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`${armId}:${changes + 1}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: !recovery.autoResume,
        // Somebody may have woken the chat since.
        snooze:
          recovery.snooze === true &&
          resetMs > nowMs &&
          thread.snoozedUntil != null &&
          DateTime.toEpochMillis(thread.snoozedUntil) === resetMs,
      },
    };
  }
  if (!recovery.autoResume || resetMs > nowMs) return null;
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
    text: LIMIT_RESET_PROMPT,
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
  const scope = yield* Effect.scope;
  const dispatching = new Set<ThreadId>();
  // How far back to check for a stop that reached its reset while the computer slept.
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
    let needsArming = false;
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        missedSinceMs,
      );
      if (command === null) continue;
      if (command.type === "thread.metadata.update" && command.limitRecovery?.autoResume)
        needsArming = true;
      // One chat can hold its lock for a long restore. Keep checking other chats on
      // every tick, without lining up copies of this command behind that lock.
      if (dispatching.has(thread.id)) continue;
      dispatching.add(thread.id);
      yield* Effect.suspend(() => threads.dispatch(command)).pipe(
        // Its account was turned off meanwhile. Waiting on, the chat would promise this for good
        // and start whenever the account is turned on again.
        Effect.catchTags({
          ThreadManagementProviderInstanceDisabledError: (error) =>
            command.type === "message.dispatch" && thread.latestRunId && thread.usageLimitResetAt
              ? threads.dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`limit-account-off:${command.commandId}`),
                  threadId: thread.id,
                  limitRecovery: {
                    runId: thread.latestRunId,
                    resetAt: thread.usageLimitResetAt,
                    autoResume: false,
                  },
                })
              : Effect.fail(error),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
        Effect.ensuring(Effect.sync(() => dispatching.delete(thread.id))),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }
    // Start watching even when the first dispatch waits. Keep looking back until the
    // database confirms the waits were armed, including after a failed write.
    if (preferences.autoResumeLimitedThreads && (lastLookMs === undefined || !needsArming))
      lastLookMs = nowMs;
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
