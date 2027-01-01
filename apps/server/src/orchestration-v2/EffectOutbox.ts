import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ModelSelection,
  type OrchestrationV2Run,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  RuntimeMode,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { RUNTIME_MODE_CHANGED } from "@t3tools/provider-core/server/failure";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { HeldParentMessage } from "../mcp/HeldParentMessages.ts";
import { announceBoxChange } from "../sessionBoxes/boxNamerCache.ts";
import { forkParkedChore } from "../serverActivation.ts";

const AccountMove = Schema.Struct({
  modelSelection: ModelSelection,
  accountName: Schema.String,
  retainedQueueRunIds: Schema.optional(Schema.Array(RunId)),
  settled: Schema.Boolean,
  quiet: Schema.optional(Schema.Boolean),
});
export type AccountMoveRequest = typeof AccountMove.Type;

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("subagent-update.held"),
    message: HeldParentMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("secret-request.answered"),
    turnItemId: TurnItemId,
    text: Schema.String,
    summary: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-send.complete"),
    runId: RunId,
    assignedRunId: RunId,
    messageId: MessageId,
    senderThreadId: ThreadId,
  }),
  /** A schedule's run completed: count it if it found nothing (QuietRuns). */
  Schema.Struct({
    type: Schema.Literal("scheduled-run.ended"),
    runId: RunId,
    taskId: ScheduledTaskId,
  }),
  Schema.Struct({
    type: Schema.Literal("created-chat.failure"),
    creatorThreadId: ThreadId,
    title: Schema.String,
    error: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    accountMove: Schema.optional(AccountMove),
  }),
  /**
   * Holds a delegated child's result until the check for a continuation. Due after
   * a quiet turn's grace period or immediately for a remote subagent at its limit.
   */
  Schema.Struct({
    type: Schema.Literal("provider-continuation.await"),
    sourceRunId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    /** Set on terminal detaches (thread archive/delete): revoke the thread's MCP credentials. */
    revokeMcpCredential: Schema.optional(Schema.Boolean),
    /**
     * The selection moved to a provider that the next send hands off to: ask this session for
     * a brief first, and detach it once that is written.
     */
    handoffBrief: Schema.optional(Schema.Struct({ targetInstanceId: ProviderInstanceId })),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.runtime-mode.apply"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    runtimeMode: RuntimeMode,
    /** Stricter than the mode before it: an agent that does not take it is stopped. */
    stricter: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cancelsWakes: Schema.optional(Schema.Boolean),
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    afterRunOrdinal: Schema.optional(Schema.Number),
    queuePosition: Schema.optional(Schema.Int),
    modelSelection: Schema.optional(ModelSelection),
    steerExistingOnly: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    /** The files are back already, so another attempt must not restore them over newer edits. */
    filesRestored: Schema.optional(Schema.Boolean),
    /** The server ended before the files were back. It is reported, never run again. */
    interrupted: Schema.optional(Schema.Boolean),
    /** The account selected at the request, when the last answer came from another one. */
    selectedInstanceId: Schema.optional(ProviderInstanceId),
    /** The messages the chat held at the request. Those sent since are not taken back. */
    asked: Schema.optional(
      Schema.Struct({ lastRunOrdinal: Schema.Int, queuedRunIds: Schema.Array(RunId) }),
    ),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  /** Closes a deleted thread's preview sessions, ending their server browser tabs. */
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  /** Follows a Stop: sends `thread.stop` to every delegated task under the stopped thread. */
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
    /** Delete the stopped threads as well as stopping them; set only by thread.delete. */
    deleteSubagentThreads: Schema.optionalKey(Schema.Literal(true)),
    /** Stop only the tasks of turns that were taken back; the chat itself goes on. */
    undoneTurnsOnly: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  // Recovery terminalizes the old turn first; steering then follows the
  // existing queue-follow-up path instead of targeting a dead process.
  "provider-turn.steer",
  "created-chat.failure",
  "thread-send.complete",
  "scheduled-run.ended",
  "secret-request.answered",
  "provider-runtime.continue",
  "provider-continuation.await",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-title.generate",
  "delegated-tasks.stop",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.runtime-mode.apply",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.steer",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

// Stop still cancels a steer. Process loss preserves it for delivery after the
// old turn is reconciled, through EffectWorker's ordinary follow-up path.
export const PROCESS_LOSS_EFFECT_TYPES = PROCESS_BOUND_EFFECT_TYPES.filter(
  (type) => type !== "provider-turn.steer",
);

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/**
 * How long a succeeded or cancelled effect row is kept after it completes.
 * Claiming, recovery, the orchestrator and storage cleanup only ask whether a
 * row is pending, running or failed, so a missing succeeded or cancelled row
 * reads the same as a present one. Its one other use is deduplication: `enqueue`
 * ignores an id that already exists, and ids are deterministic per command or
 * run. Command retries are deduplicated by their receipts first, and a run's
 * effects are re-enqueued only around one server restart, so a week is far
 * longer than either and leaves recent history for debugging.
 * Failed rows are kept, except for held notes: storage cleanup keeps a deleted
 * thread's worktree while any of its effects failed.
 */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export type ReservedEffectClaimLane = "non-start" | "interactive-start";
export type EffectClaimLane = "all" | ReservedEffectClaimLane;

export interface EffectAvailability {
  readonly awaitAvailable: Effect.Effect<void>;
  readonly nextClaimableAt: Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
}

export interface EffectOutboxV2Shape extends EffectAvailability {
  readonly reservedLanes: Effect.Effect<
    Readonly<Record<ReservedEffectClaimLane, EffectAvailability>>
  >;
  readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  /** MCP waits for the next steerable turn or the original deadline and sends a batch. */
  readonly heldUpdates: Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly groupHeldUpdates: (
    ids: ReadonlyArray<string>,
    threadId: ThreadId,
    commandId: CommandId,
    projectId?: ProjectId,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly settleHeldUpdates: (
    ids: ReadonlyArray<string>,
    delivered: boolean,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  /**
   * The run of this thread that a restart cut and whose continuation is still to be sent,
   * retried or declined. Account moves, which use the same effect, are not included.
   */
  readonly pendingRestartContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<RunId | undefined, EffectOutboxError>;
  /** Includes account switches and a moved chat's first turn, which also start by themselves. */
  readonly hasPendingContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly steersForMessage: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** Messages whose steer has not finished: the provider may never have been handed them. */
  readonly unsettledSteers: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<MessageId>, EffectOutboxError>;
  readonly requeueFailedSteers: (input: {
    readonly threadId: ThreadId;
    readonly providerTurnIds: ReadonlyArray<string>;
  }) => Effect.Effect<number, EffectOutboxError>;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly signalCancellations: (
    effectIds: ReadonlyArray<string>,
    threadId: ThreadId,
  ) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (input: {
    readonly workerId: string;
    readonly leaseDurationMs: number;
    readonly excludeRestartContinuations?: boolean;
    readonly lane?: EffectClaimLane;
  }) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  /** Notes on a running rewind whether its files are back, for a retry or the next start. */
  readonly setFilesRestored: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly restored: boolean;
  }) => Effect.Effect<void, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  /**
   * Deletes succeeded and cancelled rows, and held notes no build could read, once they are older
   * than `SETTLED_EFFECT_RETENTION`. Returns the count.
   */
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

/** An interrupt that arrived after natural completion no longer owns the message queue. */
export const accountMoveHoldsQueue = (outbox: EffectOutboxV2Shape, run: OrchestrationV2Run) =>
  pendingAccountMove(outbox, run.id).pipe(
    Effect.map(
      (move) =>
        move !== undefined &&
        (move.settled ||
          (move.quiet === true && run.status === "failed") ||
          ["preparing", "starting", "running", "interrupted", "cancelled"].includes(run.status)),
    ),
  );

export function isAccountMoveContinuationSource(
  source: Pick<OrchestrationV2Run, "status">,
  move: AccountMoveRequest,
): boolean {
  return (
    source.status === "interrupted" ||
    source.status === "cancelled" ||
    (move.quiet === true &&
      (source.status === "failed" || (source.status === "completed" && move.settled)))
  );
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

export const hasPendingContinuation = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql`
    SELECT 1 FROM orchestration_v2_effect_outbox
    WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
      AND effect_type IN ('provider-runtime.continue', 'moved-chat.arrive', 'subagent-update.held')
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.mapError((cause) => new EffectOutboxError({ operation: "pending-continuation", cause })),
  );

/** False also for a chat with failed effects: nothing tries those again once the chat is deleted. */
export const hasUnfinishedEffects = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql`
    SELECT 1 FROM orchestration_v2_effect_outbox
    WHERE thread_id = ${threadId} AND status IN ('pending', 'running') LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.mapError((cause) => new EffectOutboxError({ operation: "unfinished", cause })),
  );

const accountMoveForRun = (outbox: EffectOutboxV2["Service"], runId: RunId, pendingOnly: boolean) =>
  outbox
    .get(`effect:restart-continuation:${runId}`)
    .pipe(
      Effect.map((row) =>
        Option.isSome(row) &&
        (!pendingOnly || row.value.status === "pending" || row.value.status === "running") &&
        row.value.request.type === "provider-runtime.continue"
          ? row.value.request.accountMove
          : undefined,
      ),
    );

export const pendingAccountMove = (outbox: EffectOutboxV2["Service"], runId: RunId) =>
  accountMoveForRun(outbox, runId, true);

/** A late source error can arrive after the continuation effect has settled. */
export const movedRun = (outbox: EffectOutboxV2["Service"], runId: RunId) =>
  accountMoveForRun(outbox, runId, false);

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      leaseExpiresAt: row.lease_expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Availability is only a bounded latency hint; durable rows remain
    // authoritative. Retaining a small burst lets multiple worker slots wake
    // for distinct threads without allowing notifications to grow unbounded.
    const available = {
      all: yield* Queue.dropping<void>(64),
      "non-start": yield* Queue.dropping<void>(1),
      "interactive-start": yield* Queue.dropping<void>(1),
    };
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    // A restart can be declined without a new run event. Refresh the list after
    // the durable change, including for clients that reconnect across it.
    const signalSettled = (effectIds: ReadonlyArray<string>, threadId?: ThreadId) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          if (threadId !== undefined && effectId.startsWith("effect:restart-continuation:"))
            announceBoxChange(threadId);
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const notifyAvailable = (count = 1) =>
      Effect.gen(function* () {
        if (count < 1) return;
        yield* Queue.offerAll(
          available.all,
          Array.from({ length: Math.min(64, Math.floor(count)) }, () => undefined),
        );
        // A general worker must not consume the only wake for a reserved worker.
        yield* Queue.offer(available["non-start"], undefined);
        yield* Queue.offer(available["interactive-start"], undefined);
      });
    const lanePredicate = (lane: EffectClaimLane) => {
      switch (lane) {
        case "all":
          return sql`1 = 1`;
        case "non-start":
          return sql`candidate.effect_type NOT IN ('provider-turn.start', 'provider-turn.restart')`;
        case "interactive-start":
          // Use the initiating message, so a user sending into a subagent chat
          // can still start their turn while the background workers are busy.
          return sql`candidate.effect_type IN ('provider-turn.start', 'provider-turn.restart')
            AND NOT EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_runs AS run
              JOIN orchestration_v2_projection_messages AS message
                ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
              WHERE run.run_id = json_extract(candidate.payload_json, '$.runId')
                AND json_extract(message.payload_json, '$.createdBy') IN ('agent', 'system')
            )`;
      }
    };
    /** Stop, a permission mode, the answer to a request and the end of a deleted or archived chat. */
    const passesHeldSteer = (row: "candidate" | "active") => {
      const effect = sql.literal(row);
      return sql`(
        ${effect}.effect_type IN (
          'provider-turn.interrupt', 'runtime-request.respond', 'delegated-tasks.stop',
          'provider-session.runtime-mode.apply'
        )
        OR (${effect}.effect_type = 'provider-session.detach' AND (
          COALESCE(json_extract(${effect}.payload_json, '$.revokeMcpCredential'), 0) = 1
          OR COALESCE(json_extract(${effect}.payload_json, '$.detail'), '') = ${RUNTIME_MODE_CHANGED}
        ))
      )`;
    };
    // Each thread runs its effects one at a time, in enqueue (rowid) order. An earlier
    // effect waiting out a retry backoff still blocks later ones, so a turn
    // cannot start while a failed rollback is about to restore files. Recovery skips
    // restart continuations and the sender notifications that depend on their decisions.
    // Title generation is correlated metadata work, so it has its own
    // per-thread lane and cannot delay provider lifecycle effects. A
    // continuation grace waits on purpose, so it has one too: it must not
    // hold back the continuation run it is waiting for.
    const claimableCandidatePredicate = (now?: DateTime.Utc, excludeRestartContinuations = false) =>
      sql`
        ${now === undefined ? sql`1 = 1` : sql`candidate.available_at <= ${DateTime.formatIso(now)}`}
        AND candidate.status = 'pending'
        -- MCP owns held batches. They must never hold up the turn that will take them.
        AND candidate.effect_type != 'subagent-update.held'
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.effect_type != 'subagent-update.held'
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type NOT IN ('provider-runtime.continue', 'thread-send.complete')`
                    : sql`1 = 1`
                }
              )
            )
            -- Only terminal runs can be discarded while Git is capturing. A successful
            -- run is still waiting for its capture here. File restores always stay in order.
            AND NOT (
              active.effect_type = 'checkpoint.capture'
              -- A stopped switch can leave a detach and child stop ahead of the
              -- rewind. Only a cross-provider handoff has a brief. Account changes
              -- and child deletion stay in sequence.
              AND (
                (candidate.effect_type = 'provider-thread.rollback'
                  AND COALESCE(json_extract(candidate.payload_json, '$.restoreFiles'), 1) = 0)
                OR (candidate.effect_type = 'provider-session.detach'
                  AND json_extract(candidate.payload_json, '$.handoffBrief.targetInstanceId') IS NOT NULL)
                OR (candidate.effect_type = 'delegated-tasks.stop'
                  AND json_extract(candidate.payload_json, '$.deleteSubagentThreads') IS NULL)
              )
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs AS captured
                WHERE captured.thread_id = active.thread_id
                  AND captured.run_id = json_extract(active.payload_json, '$.runId')
                  AND captured.status IN ('interrupted', 'cancelled', 'failed')
              )
            )
            -- The provider can hold a steer while native children run, or while it waits for
            -- an approval. What controls it must still get through, also past other work that
            -- waits behind that steer. A session that has to go passes the steer alone. Keep
            -- every other ordering constraint.
            AND NOT (
              active.effect_type = 'provider-turn.steer'
              AND candidate.effect_type = 'provider-session.detach'
            )
            AND NOT (
              ${passesHeldSteer("candidate")}
              AND (
                active.effect_type = 'provider-turn.steer'
                OR (
                  active.status = 'pending'
                  AND NOT ${passesHeldSteer("active")}
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_effect_outbox AS steer
                    WHERE steer.thread_id = active.thread_id
                      AND steer.status IN ('pending', 'running')
                      AND steer.effect_type = 'provider-turn.steer'
                      AND steer.rowid < active.rowid
                  )
                )
              )
            )
            AND (
              CASE candidate.effect_type
                WHEN 'thread-title.generate' THEN 1
                WHEN 'provider-continuation.await' THEN 2
                ELSE 0
              END
            ) = (
              CASE active.effect_type
                WHEN 'thread-title.generate' THEN 1
                WHEN 'provider-continuation.await' THEN 2
                ELSE 0
              END
            )
        )
      `;

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    // A future write proves the wall clock moved back. Preserve each retry's
    // own delay, including fractions of a second, and release ready work now.
    const resetDeadlines = (now: string) =>
      sql`
      UPDATE orchestration_v2_effect_outbox
      SET available_at = strftime(
        '%Y-%m-%dT%H:%M:%fZ', ${now},
        printf('+%.3f seconds', max(0, unixepoch(available_at, 'subsec') - unixepoch(updated_at, 'subsec')))
      ), updated_at = ${now}
      WHERE status = 'pending' AND updated_at > ${now}
    `.pipe(Effect.withTracerEnabled(false));
    let lastClaim: string | undefined;
    const availability = (lane: EffectClaimLane): EffectAvailability => ({
      awaitAvailable: Queue.take(available[lane]),
      nextClaimableAt: Effect.gen(function* () {
        const earliest = sql<{ readonly available_at: string; readonly updated_at: string }>`
          SELECT candidate.available_at, candidate.updated_at
          FROM orchestration_v2_effect_outbox AS candidate
          WHERE ${claimableCandidatePredicate()} AND ${lanePredicate(lane)}
          ORDER BY candidate.available_at LIMIT 1
        `.pipe(Effect.withTracerEnabled(false));
        let row = (yield* earliest)[0];
        // The clock can also move between claims or while the server is off.
        if (row === undefined) return Option.none();
        const now = DateTime.formatIso(yield* DateTime.now);
        if (row.updated_at > now) {
          yield* resetDeadlines(now);
          row = (yield* earliest)[0];
          if (row === undefined) return Option.none();
        }
        const availableAt = row.available_at;
        const parsed = DateTime.make(availableAt);
        if (Option.isNone(parsed)) {
          return yield* new EffectOutboxError({
            operation: "next-claimable",
            cause: `Invalid available_at timestamp: ${availableAt}`,
          });
        }
        return parsed;
      }).pipe(
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
    });

    const service: EffectOutboxV2Shape = {
      enqueue: (effects) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* Effect.forEach(
            effects,
            (effect) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO NOTHING
            `,
            { concurrency: 1, discard: true },
          );
          // Do not signal here: callers enqueue inside a larger transaction,
          // and workers must only observe availability after that transaction
          // commits. EventSink owns the corresponding post-commit notification.
        }).pipe(Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause }))),
      heldUpdates: sql<EffectRow>`
        SELECT * FROM orchestration_v2_effect_outbox
        WHERE status IN ('pending', 'failed') AND effect_type = 'subagent-update.held'
        ORDER BY rowid
      `.pipe(
        Effect.flatMap((rows) =>
          // Only a build that could not read a note fails it. This one can after an update or a
          // rollback, and sends it after all. A note it cannot read must neither keep the server
          // from starting nor hold this chat's other notes.
          Effect.forEach(rows, (row) =>
            Effect.gen(function* () {
              const decoded = yield* Effect.result(rowToEffect(row));
              const readable = Result.isSuccess(decoded);
              if (readable === (row.status === "failed")) {
                const now = DateTime.formatIso(yield* DateTime.now);
                yield* sql`UPDATE orchestration_v2_effect_outbox
                  SET status = ${readable ? "pending" : "failed"}, updated_at = ${now},
                      completed_at = ${readable ? null : now},
                      last_error = ${readable ? null : "This server build cannot decode the held update."}
                  WHERE effect_id = ${row.effect_id} AND status = ${row.status}`;
                if (!readable)
                  yield* Effect.logWarning("Failing a held update this build cannot decode", {
                    effectId: row.effect_id,
                    cause: decoded.failure,
                  });
              }
              return readable ? [decoded.success] : [];
            }),
          ),
        ),
        Effect.map((effects) => effects.flat()),
        Effect.mapError((cause) => new EffectOutboxError({ operation: "held-updates", cause })),
      ),
      // Store the *actual* command before sending. Its receipt covers all members
      // even if the server goes down before it can mark the group delivered.
      groupHeldUpdates: (ids, threadId, commandId, projectId) =>
        sql`UPDATE orchestration_v2_effect_outbox
          SET thread_id = ${threadId}, command_id = ${commandId},
              payload_json = ${projectId === undefined ? sql`payload_json` : sql`json_set(payload_json, '$.message.projectId', ${projectId})`}
          WHERE effect_id IN ${sql.in(ids)} AND effect_type = 'subagent-update.held' AND status = 'pending'
        `.pipe(
          Effect.asVoid,
          Effect.mapError((cause) => new EffectOutboxError({ operation: "group-held", cause })),
        ),
      settleHeldUpdates: (ids, delivered) =>
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`UPDATE orchestration_v2_effect_outbox
          SET status = ${delivered ? "succeeded" : "cancelled"}, updated_at = ${now}, completed_at = ${now},
              payload_json = json_set(payload_json, '$.message.text', '', '$.message.senderTitle', '')
          WHERE effect_id IN ${sql.in(ids)} AND effect_type = 'subagent-update.held' AND status = 'pending'`;
          yield* signalSettled(ids);
        }).pipe(
          Effect.mapError((cause) => new EffectOutboxError({ operation: "settle-held", cause })),
        ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined
              ? Effect.succeed(Option.none())
              : rowToEffect(row).pipe(Effect.map(Option.some));
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      ...availability("all"),
      reservedLanes: Effect.succeed({
        "non-start": availability("non-start"),
        "interactive-start": availability("interactive-start"),
      }),
      notifyAvailable,
      steersForMessage: (threadId, messageId) =>
        sql<EffectRow>`
          SELECT * FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.steer'
            AND json_extract(payload_json, '$.messageId') = ${messageId}
          ORDER BY rowid ASC
        `.pipe(
          Effect.flatMap((rows) => decodeRows("steers-for-message", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "steers-for-message", cause }),
          ),
        ),
      unsettledSteers: (threadId) =>
        sql<{ readonly messageId: MessageId }>`
          SELECT json_extract(payload_json, '$.messageId') AS "messageId"
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
            AND effect_type = 'provider-turn.steer'
        `.pipe(
          Effect.map((rows) => rows.map((row) => row.messageId)),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "unsettled-steers", cause }),
          ),
        ),
      requeueFailedSteers: ({ threadId, providerTurnIds }) =>
        Effect.gen(function* () {
          if (providerTurnIds.length === 0) return 0;
          // The thread/status/type index orders equal keys by rowid, so this
          // reads only the latest 100 failed steers without sorting history.
          // Not decoded: a steer another build wrote must not stop the chat's recovery.
          const candidates = yield* sql<{
            readonly effect_id: string;
            readonly provider_turn_id: unknown;
          }>`
            SELECT effect_id, json_extract(payload_json, '$.providerTurnId') AS provider_turn_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND status = 'failed'
              AND effect_type = 'provider-turn.steer'
            ORDER BY rowid DESC
            LIMIT 100
          `;
          const targets = new Set<unknown>(providerTurnIds);
          const ids = candidates
            .filter((candidate) => targets.has(candidate.provider_turn_id))
            .map((candidate) => candidate.effect_id);
          if (ids.length === 0) return 0;
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'pending', attempt_count = 0, available_at = ${now},
              lease_owner = NULL, lease_expires_at = NULL, completed_at = NULL,
              updated_at = ${now}, last_error = NULL
            WHERE effect_id IN ${sql.in(ids)} AND status = 'failed'
            RETURNING effect_id
          `;
          if (rows.length > 0) yield* notifyAvailable(rows.length);
          return rows.length;
        }).pipe(
          Effect.mapError((cause) => new EffectOutboxError({ operation: "recover-steers", cause })),
        ),
      hasPendingContinuation: (threadId) => hasPendingContinuation(sql, threadId),
      pendingRestartContinuation: (threadId) =>
        sql<{ readonly run_id: RunId }>`
          SELECT json_extract(payload_json, '$.sourceRunId') AS run_id
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND status IN ('pending', 'running')
            AND effect_type = 'provider-runtime.continue'
            AND json_type(payload_json, '$.accountMove') IS NULL
          ORDER BY rowid DESC
          LIMIT 1
        `.pipe(
          Effect.map((rows) => rows[0]?.run_id),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "pending-continuation", cause }),
          ),
        ),
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      cancelUnsettled: ({ threadId, effectTypes, reason }) =>
        Effect.gen(function* () {
          if (effectTypes.length === 0) return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        }).pipe(
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause }),
          ),
        ),
      signalCancellations: (effectIds, threadId) =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            effectIds,
            (effectId) => {
              const signal = cancellationSignals.get(effectId);
              return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
            },
            { discard: true },
          );
          yield* signalSettled(effectIds, threadId);
          // Cancellation can unblock other pending work on the same thread.
          // This method is deliberately post-commit, so it is also the safe
          // place to wake claimers after the durable status change.
          if (effectIds.length > 0) yield* notifyAvailable(effectIds.length);
        }),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) =>
        Effect.sync(() => {
          cancellationSignals.delete(effectId);
        }),
      awaitSettled: (effectId) =>
        Effect.gen(function* () {
          // Registered before the read, so a settle right after it still resolves.
          const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
          settledSignals.set(effectId, signal);
          const effect = yield* service.get(effectId);
          if (Option.exists(effect, ({ status }) => status === "pending" || status === "running")) {
            return yield* Deferred.await(signal);
          }
          // Settled already: release every waiter that shares this signal.
          yield* signalSettled([effectId]);
        }),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            lease_expires_at = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE status IN ('pending', 'running')
            AND effect_type IN ${sql.in(PROCESS_LOSS_EFFECT_TYPES)}
          RETURNING effect_id
        `;
        // Files may have been edited since, so a rewind that has yet to restore them stops here.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_set(payload_json, '$.interrupted', json('true'))
          WHERE status IN ('pending', 'running')
            AND effect_type = 'provider-thread.rollback'
            AND COALESCE(json_extract(payload_json, '$.restoreFiles'), 1) != 0
            AND COALESCE(json_extract(payload_json, '$.filesRestored'), 0) = 0
        `;
        const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            lease_expires_at = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
          RETURNING effect_id
        `;
        if (requeuedRows.length > 0) yield* notifyAvailable(requeuedRows.length);
        return { requeued: requeuedRows.length, cancelled: cancelledRows.length };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      claimNext: ({
        workerId,
        leaseDurationMs,
        excludeRestartContinuations = false,
        lane = "all",
      }) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          // The clock may also have gone back while the server was off.
          if (lastClaim === undefined || nowIso < lastClaim) yield* resetDeadlines(nowIso);
          lastClaim = nowIso;
          const leaseExpiresAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(1, leaseDurationMs) }),
          );
          // Empty safety claims are expected while the daemon is idle. Tracing
          // this query records the full SQL text on every poll and can dominate
          // the local trace without adding actionable information.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              lease_expires_at = ${leaseExpiresAt},
              updated_at = ${nowIso},
              last_error = NULL
            WHERE effect_id = (
              SELECT candidate.effect_id
              FROM orchestration_v2_effect_outbox AS candidate
              WHERE ${claimableCandidatePredicate(now, excludeRestartContinuations)}
                AND ${lanePredicate(lane)}
                AND ${excludeRestartContinuations ? sql`candidate.effect_type NOT IN ('provider-runtime.continue', 'thread-send.complete')` : sql`1 = 1`}
              ORDER BY candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
              LIMIT 1
            )
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        }).pipe(
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "claim", cause }),
          ),
        ),
      succeed: ({ effectId, workerId }) =>
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly thread_id: ThreadId }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING thread_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId], rows[0]!.thread_id);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        }).pipe(
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
          ),
        ),
      setFilesRestored: ({ effectId, workerId, restored }) =>
        sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_set(payload_json, '$.filesRestored', json(${restored ? "true" : "false"}))
          WHERE effect_id = ${effectId}
            AND status = 'running'
            AND lease_owner = ${workerId}
        `.pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "files-restored", effectId, cause }),
          ),
        ),
      retry: ({ effectId, workerId, error, delayMs }) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = ${availableAt},
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        }).pipe(
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
          ),
        ),
      fail: ({ effectId, workerId, error }) =>
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly thread_id: ThreadId }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING thread_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId], rows[0]!.thread_id);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        }).pipe(
          Effect.mapError((cause) => new EffectOutboxError({ operation: "fail", effectId, cause })),
        ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Each batch is its own statement, so a large backlog never holds the
        // write lock for long and writers can commit between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled', 'failed')
              -- No other failed row goes, but a note no build could read still has its text.
              AND (status != 'failed' OR effect_type = 'subagent-update.held')
              AND completed_at < ${cutoff}
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

/** The retention scan holds the writer even when nothing expires. Leave startup to recovery. */
export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParkedChore(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
