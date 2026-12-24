import {
  CommandId,
  EventId,
  QUIET_RUNS_BEFORE_PAUSE_QUESTION,
  type RunId,
  SCHEDULE_PAUSE_NOTICE_PREFIX,
  SCHEDULE_PAUSE_QUESTION,
  ScheduledTask,
  ScheduledTaskId,
  type SchedulePauseQuestion,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readRun, type RunFiles } from "./quietRunRules.ts";
import { repeatsWithinADay } from "./Schedule.ts";

/** `scheduled_tasks.quiet_runs_json`. Times are ISO, as in the message table. */
const QuietState = Schema.Struct({
  /** Runs in a row that found nothing. */
  runs: Schema.Int,
  /** The last run's reply (`replyKey`), for the next one to repeat. */
  reply: Schema.optional(Schema.String),
  lastThreadId: Schema.optional(ThreadId),
  /** When the last run ended. Whatever was written to its chat since starts the count over. */
  since: Schema.optional(Schema.String),
  /** Runs asked for before the schedule was saved or resumed say nothing about it now. */
  editedAt: Schema.optional(Schema.String),
  questionId: Schema.optional(TurnItemId),
  keepsRunning: Schema.optional(Schema.Boolean),
});
type QuietState = typeof QuietState.Type;
const QuietStateJson = Schema.fromJsonString(QuietState);
const decodeState = Schema.decodeUnknownOption(QuietStateJson);
const encodeState = Schema.encodeSync(QuietStateJson);
const decodeSchedule = Schema.decodeUnknownOption(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);

/** The count of a schedule that was just saved or resumed. */
export const quietStateAfterEdit = (editedAt: string) => encodeState({ runs: 0, editedAt });

/** The count of a schedule arriving from another computer: an open question, or its answer. */
export const quietStateFromQuestion = (question: SchedulePauseQuestion | undefined) =>
  question === undefined
    ? null
    : encodeState({
        runs: QUIET_RUNS_BEFORE_PAUSE_QUESTION,
        questionId: question.id,
        ...(question.keepsRunning === true ? { keepsRunning: true } : {}),
      });

export function pauseQuestionOf(json: string | null): SchedulePauseQuestion | undefined {
  const state = Option.getOrUndefined(decodeState(json));
  return state?.questionId === undefined
    ? undefined
    : {
        id: state.questionId,
        ...(state.keepsRunning === true ? { keepsRunning: true } : {}),
      };
}

interface TaskRow {
  readonly enabled: number;
  readonly schedule_json: string;
  readonly thread_id: string | null;
  readonly quiet_runs_json: string | null;
}

/**
 * Asks, once, whether to pause a frequent schedule that found nothing three times in a row. It
 * looks once at each run that completed, at what is already stored, and never pauses anything.
 */
export class QuietRuns extends Context.Service<
  QuietRuns,
  {
    /** Called once the run and its checkpoint are stored. Safe to repeat; never fails. */
    readonly runEnded: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly taskId: ScheduledTaskId;
    }) => Effect.Effect<void>;
    /** Ticks when a schedule's `pauseQuestion` changed. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/scheduledTasks/QuietRuns") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const changes = yield* PubSub.sliding<void>(1);

  /** Null when this schedule is not one to ask about, or no longer. */
  const readTask = Effect.fnUntraced(function* (taskId: ScheduledTaskId) {
    const [row] = yield* sql<TaskRow>`
      SELECT enabled, schedule_json, thread_id, quiet_runs_json
      FROM scheduled_tasks WHERE task_id = ${taskId}
    `;
    if (row === undefined || row.enabled !== 1) return null;
    const schedule = Option.getOrUndefined(decodeSchedule(row.schedule_json));
    if (schedule === undefined || !repeatsWithinADay(schedule)) return null;
    const state: QuietState = Option.getOrElse(decodeState(row.quiet_runs_json), () => ({
      runs: 0,
    }));
    return state.keepsRunning === true ? null : { threadId: row.thread_id, state };
  });

  const readFiles = Effect.fnUntraced(function* (checkpointId: string | null) {
    // A checkpoint lists no files, too, when there was no earlier one to compare it with.
    const [row] = yield* sql<{ files: number | null; compared: number }>`
      SELECT json_array_length(taken.payload_json, '$.files') AS files,
             taken.status = 'ready' AND earlier.status IS 'ready' AS compared
      FROM orchestration_v2_projection_checkpoints AS taken
      LEFT JOIN orchestration_v2_projection_checkpoints AS earlier
        ON earlier.checkpoint_id = taken.parent_checkpoint_id
      WHERE taken.checkpoint_id = ${checkpointId}
    `;
    const files: RunFiles =
      (row?.files ?? 0) > 0 ? "changed" : row?.compared === 1 ? "unchanged" : "unknown";
    return files;
  });

  const count = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly taskId: ScheduledTaskId;
  }) {
    const { runs, turnItems } = yield* projections.getThreadRecords(
      input.threadId,
      ["runs", "turnItems"],
      { runIds: [input.runId], turnItemRunIds: [input.runId] },
    );
    const run = runs[0];
    if (run?.status !== "completed" || run.completedAt === null) return;
    const seen = readRun(turnItems, yield* readFiles(run.checkpointId));
    const askedAt = DateTime.formatIso(run.requestedAt);
    const endedAt = DateTime.formatIso(run.completedAt);

    // The row is read again inside the transaction, so an edit or an answer that landed
    // meanwhile is never written over.
    const changed = yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* readTask(input.taskId);
        if (task === null) return false;
        const { state } = task;
        if (state.editedAt !== undefined && askedAt < state.editedAt) return false;
        // Counted already: this check is a repeat.
        if (state.since !== undefined && endedAt <= state.since) return false;
        const chats = [input.threadId, state.lastThreadId ?? input.threadId];
        const [other] = yield* sql<{ at: string | null }>`
          SELECT MAX(created_at) AS at FROM orchestration_v2_projection_messages
          WHERE thread_id IN ${sql.in(chats)} AND role = 'user'
            AND created_at > ${state.since ?? askedAt}
            AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
        `;
        const writtenAt = other?.at ?? null;
        const foundNothing =
          seen.onlyLooked &&
          (seen.reply === "" || seen.reply === state.reply) &&
          // Written to while it ran: not the schedule's work alone.
          (writtenAt === null || writtenAt < askedAt);
        const quiet = foundNothing ? (writtenAt === null ? state.runs : 0) + 1 : 0;
        const questionId =
          quiet < QUIET_RUNS_BEFORE_PAUSE_QUESTION
            ? undefined
            : (state.questionId ?? TurnItemId.make(SCHEDULE_PAUSE_NOTICE_PREFIX + input.runId));
        const next = encodeState({
          runs: quiet,
          reply: seen.reply,
          lastThreadId: input.threadId,
          since: endedAt,
          ...(state.editedAt === undefined ? {} : { editedAt: state.editedAt }),
          ...(questionId === undefined ? {} : { questionId }),
        });
        yield* sql`UPDATE scheduled_tasks SET quiet_runs_json = ${next} WHERE task_id = ${input.taskId}`;
        return questionId !== state.questionId;
      }),
    );
    if (changed) yield* PubSub.publish(changes, undefined);
  });

  /** One line in the chat. It is no new activity: no alert, no unread mark, nothing to the agent. */
  const writeNotice = Effect.fnUntraced(function* (threadId: ThreadId, id: TurnItemId) {
    const now = yield* DateTime.now;
    yield* eventSink.commitCommand({
      commandId: CommandId.make(`command:${id}`),
      threadId,
      commandType: "schedule.pause-question",
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make(`notice:${id}`),
          type: "turn-item.updated",
          threadId,
          cleanup: true,
          occurredAt: now,
          payload: {
            id,
            threadId,
            type: "system_notice",
            message: SCHEDULE_PAUSE_QUESTION,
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
        },
      ],
    });
  });

  const runEnded: QuietRuns["Service"]["runEnded"] = (input) =>
    Effect.gen(function* () {
      if ((yield* readTask(input.taskId)) === null) return;
      yield* count(input);
      // Read back rather than carried over: a repeat after a crash still writes the notice, and
      // its command id keeps it to one. Schedules that start a chat per run get no line in it.
      const task = yield* readTask(input.taskId);
      const id = TurnItemId.make(SCHEDULE_PAUSE_NOTICE_PREFIX + input.runId);
      if (task?.state.questionId === id && task.threadId === input.threadId)
        yield* writeNotice(input.threadId, id);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.logWarning("Could not check whether a schedule found nothing", {
              taskId: input.taskId,
              runId: input.runId,
              cause,
            }),
      ),
    );

  return QuietRuns.of({ runEnded, changes: Stream.fromPubSub(changes) });
});

export const layer = Layer.effect(QuietRuns, make);
