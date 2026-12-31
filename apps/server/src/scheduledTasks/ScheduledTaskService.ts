import { botsActive, holdBotRoutine } from "../bots/botsRuntime.ts";
import {
  CommandId,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  SCHEDULE_PAUSED_CHAT_DELETED,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskListRunsInput,
  type ScheduledTaskListRunsResult,
  type ScheduledTaskRunRecord,
  type ScheduledTaskPreviewWebhookInput,
  type ScheduledTaskPreviewWebhookResult,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous digest for each decoded task.
import * as NodeCrypto from "node:crypto";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";

import * as OwnerSession from "../auth/OwnerSession.ts";
import type { AutoModel } from "../modelRouting/AutoModel.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import { pendingTaskNeeds } from "../mcp/pendingTaskRequests.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { followSystemTimeZone } from "../scheduling/systemTimeZone.ts";
import * as ScheduledTaskState from "./ScheduledTaskState.ts";
import { pauseQuestionOf, QuietRuns, quietStateAfterEdit } from "./QuietRuns.ts";
import * as ScheduledTaskShells from "./ScheduledTaskShells.ts";
import { SCHEDULE_MESSAGE_PREFIX } from "./scheduleMessageId.ts";
import {
  allowsIntervalRun,
  isMissedFixedTimeRun,
  isSameSchedule,
  MISSED_FIXED_TIME_GRACE_MS,
  nextScheduledRunAt,
  runAtAfterClockSetBack,
  runAtAfterZoneChange,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  previewWebhookPrompt,
  type WebhookRequest,
  type WebhookUnsignedPartsMode,
} from "./webhookTemplate.ts";
import {
  constantTimeEquals,
  verifyWebhookSignature,
  verifyWebhookSignatureMac,
  webhookSignatureDedupeKey,
} from "./webhookVerification.ts";

/** Path prefix of the environment route that receives webhook requests. */
import { withLocalTracing } from "@t3tools/shared/relayTracing";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";
/** Deliveries kept per task; older ones are pruned on insert. */
const WEBHOOK_DELIVERY_RETENTION = 50;
const RUN_HISTORY_PER_TASK = 50;
/** A chat that stays busy skips every occurrence, which must not push out what really ran. */
const SKIPPED_RUN_HISTORY_PER_TASK = 10;
const RUN_HISTORY_TOTAL = 1000;
/** Body text kept in the delivery log. Larger bodies are cut and flagged. */
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
/** Rendered prompt text kept in the delivery log. */
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
/** Deliveries one task may hold at once, running or waiting their turn. */
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
/** Waits between tries of a delivery that could not be sent: doubled each time, up to the longest. */
const WEBHOOK_FIRST_RETRY_MS = 5_000;
const WEBHOOK_LONGEST_RETRY_MS = 10 * 60_000;
/** Accepted deliveries per task per minute, enforced here as well as on the relay because the tunnel hostname is public too. */
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
/** Maximum `sig:` dedupe claim rows retained per task (A-E7b.2). */
const WEBHOOK_MAX_SIG_CLAIMS_PER_TASK = 50_000;
/** Minimum interval between periodic claim-table cleanup sweeps (A-E7b.2). */
const WEBHOOK_CLAIM_PRUNE_INTERVAL_MS = 60_000;

/**
 * Where a webhook task's public URL points: `${relayHookBaseUrl}/${taskId}/${token}`.
 * Null when the environment has no managed tunnel on T3 Connect; clients then show the path.
 */
interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

/**
 * The relay's hook URL prefix for this environment. The relay finds the
 * environment by its managed tunnel's key (the tunnel name's last segment),
 * so the URL never reveals the environment id.
 */
export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

/** A webhook delivery that cannot run; `reason` is shown in the delivery log. */
class WebhookDeliverySkipped extends Data.TaggedError("WebhookDeliverySkipped")<{
  readonly reason: string;
}> {}

interface RateWindow {
  readonly accepted: ReadonlyArray<number>;
  /** Whether a rejection was already logged in this window. */
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  /** Set by T3 Connect; the same id is never dispatched twice. */
  readonly relayDeliveryId?: string;
  /** When the relay received a held request; defaults to now. */
  readonly receivedAt?: string;
}

/** What the HTTP route should answer. `not_found` covers unknown hooks and wrong tokens alike. */
/**
 * What happened to one webhook request, as recorded in metrics and spans.
 * Sent back to the relay as `x-t3-hook-outcome`; never request contents.
 */
export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "signature_required"
  | "expired"
  | "not_found"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      /** A 202 covers more than a started run; this says which. */
      readonly outcome: "accepted" | "duplicate" | "prompt_too_long";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "signature_required" }
  | { readonly _tag: "disabled" }
  | {
      readonly _tag: "rate_limited";
      /** Too many requests to this hook, or too many runs already waiting. */
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const encodeTaskColumn = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeTaskColumn = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSchedule = Schema.decodeUnknownEffect(ScheduledTask.fields.schedule);
const hasOnceReceipts = Schema.is(
  Schema.Struct({ countedOnceRuns: Schema.Record(Schema.String, Schema.Unknown) }),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelection = Schema.decodeUnknownEffect(ScheduledTask.fields.modelSelection);
/** How the model was chosen, saved beside the selection it belongs to. */
const decodeModelChoice = Schema.decodeUnknownEffect(
  Schema.Struct({
    accountPinned: ScheduledTask.fields.accountPinned,
    autoModel: ScheduledTask.fields.autoModel,
  }),
);
const modelChoice = (task: {
  readonly accountPinned?: boolean | undefined;
  readonly autoModel?: boolean | undefined;
}) => ({
  ...(task.accountPinned === true ? { accountPinned: true } : {}),
  ...(task.autoModel === true ? { autoModel: true } : {}),
});
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  readonly webhookSecretRef?: string | null;
  readonly quiet_runs_json: string | null;
}

interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly error: string | null;
}

type PickForNewChat = AutoModel["Service"]["pickForNewChat"];

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    /** The router starts after this service and hands over how a task on Auto picks its model. */
    readonly useAutoModel: (pickForNewChat: PickForNewChat) => Effect.Effect<void>;
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly listRuns: (
      input: ScheduledTaskListRunsInput,
    ) => Effect.Effect<ScheduledTaskListRunsResult, ScheduledTaskError>;
    readonly previewWebhook: (
      input: ScheduledTaskPreviewWebhookInput,
    ) => Effect.Effect<ScheduledTaskPreviewWebhookResult, ScheduledTaskError>;
    /** Emits the full task list on subscribe and again after every change (CRUD, run transitions, reschedules). */
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    /** Partial update flipping only the enabled flag; never touches other fields. */
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<ScheduledTaskRunNowResult, ScheduledTaskError>;
    /** Issues a new URL token for a webhook task; the old URL stops working at once. */
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /**
     * Verifies, logs and dispatches one webhook request. Returns as soon as the
     * delivery is logged; the run itself continues in the background so senders
     * with short timeouts get their answer immediately.
     */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

// The decoded schedule excludes countedOnceRuns. The token changes on rotation even
// when this window cannot see the address, and is independent of the relay origin.
function taskEditMark(
  task: ScheduledTask,
  webhookToken: string | null,
  webhookSecretRef: string | null,
) {
  const definition = stableStringify({
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    schedule: task.schedule,
    projectId: task.projectId,
    threadId: task.threadId,
    workspaceStrategy: task.workspaceStrategy,
    modelSelection: task.modelSelection,
    ...modelChoice(task),
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
    webhookToken,
    // Never put a guessable signing secret into an unkeyed digest.
    ...(webhookSecretRef === null ? {} : { webhookSecretRef }),
  });
  return NodeCrypto.createHash("sha256").update(definition).digest("base64url");
}

const goneSchedule = (taskId: ScheduledTaskId) =>
  taskError("This schedule is gone. It may have been deleted.", { taskId });

const changedSchedule = (taskId: ScheduledTaskId) =>
  taskError("This schedule changed. Check the latest settings and save again.", { taskId });

const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

const MISSED_RUN = "The scheduled time was missed.";
const INTERRUPTED_RUN = "Run was interrupted by a server restart.";
// Older servers counted a routine accepted by a paused bot as a failed send.
const LEGACY_BOT_HOLD = "Held: the bot is paused.";

const SCHEDULED_SUFFIX = ":scheduled";
/** Names one occurrence of a repeating task, so sending it again after a restart adds no second message. */
const occurrenceKey = (task: Pick<ScheduledTask, "id" | "nextRunAt">) =>
  `${task.id}:${task.nextRunAt}${SCHEDULED_SUFFIX}`;

/** Whether a repeating task still owes the occurrence that a server stop or crash cut. */
function owesCutOccurrence(task: ScheduledTask, now: DateTime.DateTime): boolean {
  if (!task.enabled || task.schedule.type === "once") return false;
  const dueAt = Option.getOrUndefined(DateTime.make(task.nextRunAt ?? ""));
  return (
    dueAt !== undefined &&
    DateTime.toEpochMillis(dueAt) <= DateTime.toEpochMillis(now) &&
    !isMissedFixedTimeRun(task.schedule, dueAt, now)
  );
}

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // A stored interval can decode yet overflow the representable DateTime
  // range; an unrepresentable occurrence means the task has no next run.
  try {
    const anchor =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, anchor);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/** A newer slot may still be on time after days offline. The grace includes its last millisecond. */
function nextAfterSkip(task: ScheduledTask, now: DateTime.DateTime) {
  const due =
    task.schedule.type === "fixed_time" && task.nextRunAt !== null
      ? Option.getOrUndefined(DateTime.make(task.nextRunAt))
      : undefined;
  const from =
    due && isMissedFixedTimeRun(task.schedule, due, now)
      ? DateTime.subtract(now, { milliseconds: MISSED_FIXED_TIME_GRACE_MS + 1 })
      : now;
  return nextRunAt(task, from, task.nextRunAt);
}

/** What the schedule's row says about a run that ended before its result was saved. */
function cutRunMessage(cause: Cause.Cause<unknown>): string {
  if (Cause.hasInterruptsOnly(cause)) return "This run was stopped before it was done.";
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
  return isScheduledTaskError(failure)
    ? failure.message
    : "This run stopped because something in SSHCode went wrong.";
}

const isThreadNotFound = Schema.is(ThreadManagementService.ThreadManagementThreadNotFoundError);
const isThreadProjectionLoadError = Schema.is(
  ThreadManagementService.ThreadManagementProjectionLoadError,
);
const isOrchestratorProjectionError = Schema.is(Orchestrator.OrchestratorProjectionError);
const isProjectionThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

function isMissingThread(failure: unknown): boolean {
  if (isThreadNotFound(failure)) return true;
  // A deleted thread can still have a tombstone. A missing projection is also terminal.
  const projectionError = isThreadProjectionLoadError(failure) ? failure.cause : failure;
  return (
    isOrchestratorProjectionError(projectionError) &&
    isProjectionThreadNotFound(projectionError.cause)
  );
}

const isThreadArchived = Schema.is(ThreadManagementService.ThreadManagementThreadArchivedError);
const isProviderOff = Schema.is(
  ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isRejectedDispatch = Schema.is(
  Schema.Union([
    Orchestrator.OrchestratorCommandRejectedError,
    Orchestrator.OrchestratorCommandPreviouslyRejectedError,
  ]),
);

const CHAT_DELETED = "Its chat was deleted.";

/** Why the same message can never go out, or null when another try may work. */
function finalDispatchReason(failure: unknown): string | null {
  if (isMissingThread(failure)) return CHAT_DELETED;
  if (isThreadArchived(failure)) return "Its chat is archived.";
  // The receipt of a rejection answers every later try the same way.
  if (isRejectedDispatch(failure)) return "Its chat did not accept the message.";
  return null;
}

/** Shown to the owner in Settings and to agents. The log has the cause. */
function dispatchErrorMessage(failure: unknown): string {
  const final = finalDispatchReason(failure);
  if (final !== null) return final;
  if (isThreadLaunchError(failure)) {
    switch (failure.operation) {
      case "resolve-project":
        return "Could not open its project.";
      case "provision-worktree":
      case "run-setup-script":
        return "Could not prepare its worktree.";
      default:
        return "Could not start its chat.";
    }
  }
  if (isProviderOff(failure)) return "Its provider is turned off.";
  if (isThreadProjectionLoadError(failure)) return "Could not load its chat.";
  if (isScheduledTaskError(failure)) return failure.message;
  return "Could not send the message.";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

const decodeRow = (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) =>
  Effect.gen(function* () {
    const storedSchedule = yield* decodeTaskColumn(row.schedule_json);
    const schedule = yield* decodeSchedule(storedSchedule);
    // Pausing clears the next time. An earlier send only finishes this message if it
    // has a receipt for the selected time. Leave older schedules without receipts alone,
    // and keep a crash error from an interrupted run of the current occurrence.
    const previousSend =
      schedule.type === "once" &&
      (row.last_run_status === "succeeded" ||
        (row.last_run_status === "failed" &&
          row.run_count > 0 &&
          row.last_run_error !== INTERRUPTED_RUN)) &&
      hasOnceReceipts(storedSchedule) &&
      !Object.hasOwn(storedSchedule.countedOnceRuns, iso(DateTime.makeUnsafe(schedule.runAt)));
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const storedSelection = yield* decodeTaskColumn(row.model_selection_json);
    const modelSelection = yield* decodeModelSelection(storedSelection);
    const choice = yield* decodeModelChoice(storedSelection);
    const pauseQuestion = pauseQuestionOf(row.quiet_runs_json);
    const task = yield* decodeTask({
      // The stored id decodes through the task schema so a corrupt value fails
      // as a typed parse error, not a `ScheduledTaskId.make` defect.
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      workspaceStrategy,
      modelSelection,
      ...modelChoice(choice),
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: previousSend ? null : row.last_run_at,
      lastRunStatus: previousSend ? "never" : row.last_run_status,
      lastRunError: previousSend ? null : row.last_run_error,
      runCount: row.run_count,
      ...(webhook === undefined ? {} : { webhook }),
      ...(pauseQuestion === undefined ? {} : { pauseQuestion }),
    });
    return {
      ...task,
      editMark: taskEditMark(task, row.webhook_token, row.webhookSecretRef ?? null),
    };
  }).pipe(
    Effect.mapError((cause) => {
      // The typed diagnostic can only carry an id that itself decodes; a
      // corrupt stored id is omitted rather than re-thrown as a defect.
      const taskId = decodeTaskId(row.task_id);
      return taskError("The saved data of this schedule could not be read.", {
        ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
        cause,
      });
    }),
  );

/** Select poll candidates before decoding their schedules or other JSON payloads. */
export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.backgroundRead);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is a freeform string at the schema level; a stored value
      // that cannot parse as a DateTime would defect the poll below, so the
      // row is skipped here like any other corrupt row.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push(task);
      } else {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto.Crypto;
    const devices = yield* E2eDeviceStore.E2eDeviceStore;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const pickForNewChat = yield* Ref.make<PickForNewChat | null>(null);
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const durableState = yield* ScheduledTaskState.ScheduledTaskState;
    const acceptanceLock = yield* Semaphore.make(1);
    const lastClaimPruneAtMs = yield* Ref.make<number | null>(null);
    // A folder that is not a Git repository, No project included, cannot hold a worktree. "main"
    // is what the forms and tools fill in for a task, so it stands for the project's main branch.
    const runnableWorkspaceStrategy = Effect.fn("ScheduledTaskService.runnableWorkspaceStrategy")(
      function* (
        projectId: ProjectId,
        strategy: ScheduledTask["workspaceStrategy"],
      ): Effect.fn.Return<ScheduledTask["workspaceStrategy"]> {
        if (strategy.type !== "worktree") return strategy;
        if (yield* threadLaunch.isNonGitProject(projectId)) return { type: "root" };
        return strategy.baseRef === "main"
          ? { ...strategy, baseRef: yield* threadLaunch.mainBranch(projectId) }
          : strategy;
      },
    );
    const delivering = new Set<string>();
    /** Deliveries that could not be sent, and when to try them again. */
    const webhookRetries = new Map<string, { readonly tries: number; readonly at: number }>();
    // Webhook deliveries for one task dispatch in arrival order rather than
    // being dropped while an earlier delivery is still dispatching.
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Sliding(1) coalesces the dirty-signal: every notification triggers a
    // full list() re-emit anyway, so a slow subscriber only ever needs the
    // latest signal — an unbounded backlog would just grow memory.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const shellSchedules = yield* Effect.serviceOption(ScheduledTaskShells.ScheduledTaskShells);
    const notifyChanged = Effect.gen(function* () {
      if (Option.isSome(shellSchedules)) yield* shellSchedules.value.refresh;
      yield* PubSub.publish(changesPubSub, undefined);
    });
    const quietRuns = yield* Effect.serviceOption(QuietRuns);
    if (Option.isSome(quietRuns))
      yield* quietRuns.value.changes.pipe(
        Stream.runForEach(() => PubSub.publish(changesPubSub, undefined)),
        Effect.forkScoped,
      );

    const { webhooks } = durableState;
    // Move legacy plaintext before serving any reads. The private writes
    // finish first, so a failed migration leaves the original rows intact.
    const migrateHooks = Effect.gen(function* () {
      const rows = yield* sql<
        Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">
      >`
        SELECT task_id, webhook_token, webhook_secret FROM scheduled_tasks
        WHERE webhook_token IS NOT NULL OR webhook_secret IS NOT NULL
      `;
      for (const row of rows) {
        const token = yield* webhooks.migrate(row.task_id, "token", row.webhook_token);
        const secret = yield* webhooks.migrate(row.task_id, "signature", row.webhook_secret);
        if (token === row.webhook_token && secret === row.webhook_secret) continue;
        yield* sql`UPDATE scheduled_tasks SET webhook_token=${token}, webhook_secret=${secret} WHERE task_id=${row.task_id}`;
      }
    });
    yield* sql.withTransaction(migrateHooks).pipe(
      Effect.catchTags({
        ScheduledTaskError: () =>
          Effect.logWarning("Could not migrate legacy webhook credentials. Will retry on restart."),
      }),
    );
    // A delete confirmation must see the same row as the list, including when a
    // webhook lost its key and the owner can only remove it.
    const rowsForDisplay = (id?: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret,
        quiet_runs_json
      FROM scheduled_tasks
      ${id === undefined ? sql`ORDER BY updated_at DESC, task_id ASC` : sql`WHERE task_id = ${id}`}
    `.pipe(
        Effect.flatMap(
          Effect.forEach((row) =>
            webhooks.read([row]).pipe(
              Effect.map(([opened]) => opened ?? row),
              // Its own row says so, with no address. The other schedules stay listed.
              Effect.catch(({ message }) =>
                Effect.succeed({
                  ...row,
                  webhook_token: null,
                  webhook_secret: null,
                  last_run_status: "failed",
                  last_run_error: message,
                }),
              ),
            ),
          ),
        ),
      );

    // Strict decode for the API surface: a corrupt row is a visible error.
    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* rowsForDisplay();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(rows, (row) => decodeRow(row, origin), { concurrency: 1 });
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret,
        quiet_runs_json
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(Effect.flatMap(webhooks.read<ScheduledTaskRow>));

    /** Load a task, returning `null` when it does not exist; real load/decode failures propagate. */
    const findTaskDetails = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("This schedule could not be loaded. Try again.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      const task = yield* decodeRow(row, origin ?? (yield* readWebhookOrigin));
      return { task, token: row.webhook_token, secretRef: row.webhookSecretRef ?? null };
    });
    const findTask = (id: ScheduledTaskId, origin?: WebhookOrigin) =>
      findTaskDetails(id, origin).pipe(Effect.map((details) => details?.task ?? null));

    // A pause clears next_run_at too. Only the receipt for this occurrence proves it ran.
    const completedOnce = Effect.fnUntraced(function* (task: ScheduledTask) {
      if (task.schedule.type !== "once" || task.nextRunAt !== null || task.runCount === 0)
        return false;
      const runAt = iso(DateTime.makeUnsafe(task.schedule.runAt));
      const [row] = yield* sql<{ tracked: number; counted: number }>`
        SELECT json_type(schedule_json, '$.countedOnceRuns') IS NOT NULL AS tracked,
               json_type(schedule_json, ${`$.countedOnceRuns."${runAt}"`}) IS NOT NULL AS counted
        FROM scheduled_tasks WHERE task_id = ${task.id}
      `.pipe(
        Effect.mapError((cause) =>
          taskError("This schedule could not be loaded. Try again.", { taskId: task.id, cause }),
        ),
      );
      if (row?.tracked) return Boolean(row.counted);
      // Older rows predate receipts. Their retained history identifies the occurrence.
      const history = (yield* durableState.read).runs.filter((run) => run.taskId === task.id);
      return (
        history.length === 0 ||
        history.some(
          (run) =>
            run.id === `scheduled-task:${task.id}:once:${runAt}` &&
            (run.dispatchStatus === "dispatched" || run.dispatchStatus === "failed"),
        )
      );
    });

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("This schedule could not be loaded. Try again.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = crypto.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) =>
        taskError("The webhook address could not be made. Try again.", { cause }),
      ),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* goneSchedule(id);
      }
      return task;
    });

    // Run-state columns (last_run_*, run_count) are intentionally absent from
    // the conflict clause: they are owned by the run transitions below, and a
    // concurrent settings save must not overwrite an in-flight increment.
    // Check existence in the write itself so an edit cannot undo a deletion
    // that landed after upsert loaded the previous task.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      newOnceOccurrence: boolean,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        /** False when the save carried no new secret, so a concurrent change survives. */
        readonly secretChanged: boolean;
      },
      quietState: string | null,
      edit?: { readonly expectedEditMark: string; readonly keepNextRun: boolean },
    ) =>
      Effect.gen(function* () {
        const token = yield* webhooks.protect(task.id, "token", webhook.token);
        const secretRef = yield* webhooks.protect(task.id, "signature", webhook.secret);
        const write = sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          webhook_token,
          webhook_secret,
          quiet_runs_json
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${encodeTaskColumn(newOnceOccurrence ? { ...task.schedule, countedOnceRuns: {} } : task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${encodeTaskColumn(task.workspaceStrategy)},
          ${encodeTaskColumn({ ...task.modelSelection, ...modelChoice(task) })},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${token},
          ${secretRef},
          ${quietState}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = CASE
            WHEN json_type(scheduled_tasks.schedule_json, '$.countedOnceRuns') IS NULL
            THEN excluded.schedule_json
            ELSE json_set(excluded.schedule_json, '$.countedOnceRuns',
                          json_extract(scheduled_tasks.schedule_json, '$.countedOnceRuns'))
          END,
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          creation_source = excluded.creation_source,
          updated_at = excluded.updated_at,
          -- A run or a clock change can finish while the editor checks the workspace.
          next_run_at = CASE WHEN ${edit?.keepNextRun ? 1 : 0} = 1
            THEN scheduled_tasks.next_run_at ELSE excluded.next_run_at END,
          quiet_runs_json = excluded.quiet_runs_json,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
          Effect.flatMap((rows) =>
            rows.length > 0 ? Effect.succeed(true) : goneSchedule(task.id),
          ),
        );
        const guarded =
          edit === undefined
            ? write
            : sql.withTransaction(
                Effect.gen(function* () {
                  const [row] = yield* getRows(task.id);
                  if (!row) return yield* goneSchedule(task.id);
                  const current = yield* decodeRow(row);
                  if (current.editMark === edit.expectedEditMark) return yield* write;
                  // The reply may have been lost. Leave the next run and quiet count alone on retry.
                  if (current.editMark === taskEditMark(task, webhook.token, secretRef))
                    return false;
                  return yield* changedSchedule(task.id);
                }),
              );
        return yield* guarded.pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("This schedule could not be saved. Try again.", {
                  taskId: task.id,
                  cause,
                }),
          ),
        );
      });

    const deleteRow = ({ id, expectedEditMark }: ScheduledTaskDeleteInput) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (expectedEditMark !== undefined) {
              const [row] = yield* rowsForDisplay(id);
              if (row && (yield* decodeRow(row)).editMark !== expectedEditMark)
                return yield* taskError("This schedule changed. Check it before deleting it.", {
                  taskId: id,
                });
            }
            yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE task_id = ${id}`;
            yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("This schedule could not be deleted. Try again.", { taskId: id, cause }),
          ),
        );

    // Run-state transitions use targeted UPDATEs (never the full-row upsert) so
    // a completing run cannot resurrect a deleted task or clobber concurrent
    // edits to the task definition.
    // Saving the history can take long enough for a pause or edit. Claim only the slot
    // the poll checked, even when both writes have the same timestamp.
    const markRunning = (task: ScheduledTask, startedAtIso: string, scheduled: boolean) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_status = 'running',
            last_run_error = NULL
        WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
          AND (${scheduled ? 1 : 0} = 0 OR (
            enabled = 1 AND last_run_status <> 'running'
            AND updated_at = ${task.updatedAt} AND next_run_at = ${task.nextRunAt}
          ))
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("This schedule could not be started. Try again.", { taskId: task.id, cause }),
        ),
        Effect.map((rows) => rows.length > 0),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly pause: boolean;
      readonly startedAtIso: string;
      readonly lastRunAt: string;
      readonly onceRunAt: string | null;
      readonly legacyReplay: boolean;
    }) => {
      // Commit the occurrence receipt and its count together, independent of the run history.
      const receiptPath =
        input.onceRunAt === null ? null : `$.countedOnceRuns."${input.onceRunAt}"`;
      return sql<{ run_count: number }>`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            last_run_at = ${input.lastRunAt},
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            enabled = CASE WHEN ${input.pause ? 1 : 0} = 1 THEN 0 ELSE enabled END,
            run_count = run_count + CASE
              WHEN run_count > 0 AND ${receiptPath} IS NOT NULL AND (
                json_type(schedule_json, ${receiptPath}) IS NOT NULL OR
                (json_type(schedule_json, '$.countedOnceRuns') IS NULL AND ${input.legacyReplay ? 1 : 0} = 1)
              ) THEN 0
              ELSE 1
            END,
            schedule_json = CASE
              WHEN ${receiptPath} IS NULL THEN schedule_json
              ELSE json_set(schedule_json, ${receiptPath}, 1)
            END
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING run_count
      `.pipe(
        Effect.mapError((cause) =>
          taskError("The result of this run could not be saved.", { taskId: input.id, cause }),
        ),
      );
    };

    // Escape hatch: if anything fails between markRunning and markCompleted,
    // write a full terminal record so runDueTasks neither skips the task forever
    // (it filters out 'running' rows) nor re-fires it immediately for recurring
    // work. One-shot messages and runs the server's stop cut instead retry their
    // stable dispatch identity, which can safely replay an accepted command.
    const releaseStuckRun = (
      task: ScheduledTask,
      startedAtIso: string,
      message: string,
      cut: boolean,
    ) => {
      const release = Effect.gen(function* () {
        const now = yield* localNow;
        // Read the origin first, then read and write the task in one transaction, so a pause,
        // resume or edit cannot land in between.
        const origin = yield* readWebhookOrigin;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // Compute the next occurrence from the current row so a schedule
            // edited while the run was in flight is honoured; fall back to the
            // run's snapshot only if the re-read itself fails.
            const reread = yield* Effect.result(findTask(task.id, origin));
            if (Result.isSuccess(reread) && reread.success === null) return; // deleted — nothing to release
            const source =
              Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
            const again = cut && owesCutOccurrence(source, now);
            // A later run of this task has its own start and is not this one's to end.
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = ${message},
                  next_run_at = ${again ? source.nextRunAt : nextAfterSkip(source, now)},
                  updated_at = ${iso(now)},
                  run_count = run_count + ${again || task.schedule.type === "once" ? 0 : 1}
              WHERE task_id = ${task.id} AND last_run_status = 'running'
                AND last_run_at = ${startedAtIso}
            `;
          }),
        );
        yield* notifyChanged;
      });
      return release.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not release stuck schedule task run; trying again", {
            taskId: task.id,
            cause,
          }).pipe(
            // A full disk refuses this too. Nothing else frees the task before a restart.
            Effect.andThen(
              release.pipe(
                Effect.retry(Schedule.spaced("5 seconds")),
                Effect.delay("5 seconds"),
                Effect.forkIn(serviceScope),
              ),
            ),
            Effect.asVoid,
          ),
        ),
      );
    };

    const saveRun = (record: ScheduledTaskRunRecord) =>
      durableState
        .update((state) => {
          const previous = state.runs.find((run) => run.id === record.id);
          const updated = { ...record, scheduledAt: previous?.scheduledAt ?? record.scheduledAt };
          const runs = [updated, ...state.runs.filter((run) => run.id !== record.id)];
          const counts = new Map<string, number>();
          return {
            ...state,
            runs: runs
              .filter((run) => {
                const skipped = run.dispatchStatus === "skipped";
                const key = `${skipped ? "skipped" : "sent"}:${run.taskId}`;
                const count = (counts.get(key) ?? 0) + 1;
                counts.set(key, count);
                return count <= (skipped ? SKIPPED_RUN_HISTORY_PER_TASK : RUN_HISTORY_PER_TASK);
              })
              .slice(0, RUN_HISTORY_TOTAL),
          };
        })
        .pipe(Effect.asVoid);

    /** The runs of a chat, and those of them that this task sent and that still wait their turn. */
    const queuedRuns = Effect.fn("ScheduledTaskService.queuedRuns")(function* (
      task: ScheduledTask,
      threadId: ThreadId,
    ) {
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const queued = runs.filter((run) => run.status === "queued");
      if (queued.length === 0) return { runs, queued };
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: queued.map((run) => run.userMessageId),
      });
      const sent = new Set(
        messages.filter((message) => message.scheduledTaskId === task.id).map(({ id }) => id),
      );
      return { runs, queued: queued.filter((run) => sent.has(run.userMessageId)) };
    });

    const hasQueuedOccurrence = Effect.fn("ScheduledTaskService.hasQueuedOccurrence")(function* (
      task: ScheduledTask,
      threadId: ThreadId,
    ) {
      const { runs, queued } = yield* queuedRuns(task, threadId);
      const busy = runs.some(ThreadManagementService.isActiveRun);
      return queued.some(({ userMessageId, queueHeld, queueHoldReason: reason }) => {
        // This occurrence can already wait there itself when a restart cut its dispatch.
        if (userMessageId === `${SCHEDULE_MESSAGE_PREFIX}${occurrenceKey(task)}`) return false;
        // After Stop or a failed run it waits for a person. The next occurrence goes out past it
        // once the chat is idle, or the schedule would never run again.
        const waitsForPerson =
          reason?.kind !== "background_work" &&
          reason?.kind !== "restart" &&
          // The failed turn's automatic retry releases it.
          !(
            reason?.kind === "failure" &&
            runs.some(
              (run) =>
                run.id === reason.sourceRunId && run.automaticProviderRetry?.status === "scheduled",
            )
          );
        return busy || !queueHeld || !waitsForPerson;
      });
    });

    const withdrawRun = (taskId: ScheduledTaskId, threadId: ThreadId, runId: RunId) =>
      threadManagement
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`scheduled-task-withdraw:${runId}`),
          retainEditedMessage: true,
          threadId,
          runId,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not take back a queued schedule run", {
              taskId,
              runId,
              cause,
            }),
          ),
        );

    /** Takes back what a repeating task still has in its chat's queue once it is paused or deleted. */
    const withdrawQueued = (task: ScheduledTask) =>
      Effect.gen(function* () {
        const { threadId } = task;
        if (threadId === null) return;
        if (task.schedule.type !== "interval" && task.schedule.type !== "fixed_time") return;
        for (const run of (yield* queuedRuns(task, threadId)).queued) {
          // "Run now" was asked for by hand and stays.
          if (!run.userMessageId.endsWith(SCHEDULED_SUFFIX)) continue;
          yield* withdrawRun(task.id, threadId, run.id);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not take back a queued schedule run", {
            taskId: task.id,
            cause,
          }),
        ),
        // Pause and Delete answer at once, also while the chat is busy with a long command.
        Effect.forkIn(serviceScope, { startImmediately: true }),
      );

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly receivedAt: string;
      },
      manualCommandId?: CommandId,
    ) {
      let markedAt: string | null = null;
      const run = Effect.gen(function* () {
        let skipped: string | null = null;
        const selectedAt = yield* localNow;

        // The in-memory snapshot may be stale: re-read before touching run
        // state. The task may have been deleted, paused, or postponed since
        // the poll loaded it — none of those may fire.
        const active = yield* findTask(task.id);
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          // A manual run on a just-deleted task must fail loudly, not report
          // a successful run that never dispatched.
          if (trigger !== "scheduled") {
            return yield* taskError("This schedule is gone. It may have been deleted.", {
              taskId: task.id,
            });
          }
          return task;
        }
        // A next_run_at corrupted between the poll read and this re-read must
        // not defect the poll; an unparseable value is treated as not due.
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(selectedAt))
        ) {
          return active;
        }
        // A busy chat keeps one occurrence; skipped intervals are never replayed.
        if (
          trigger === "scheduled" &&
          active.schedule.type !== "once" &&
          active.threadId !== null
        ) {
          const queued = yield* hasQueuedOccurrence(active, ThreadId.make(active.threadId)).pipe(
            Effect.orElseSucceed(() => false),
          );
          if (queued) {
            yield* rescheduleMissedRun(
              active,
              yield* localNow,
              "The previous occurrence is still queued.",
            );
            return active;
          }
          // The lookup can outlive a pause or edit. Only dispatch the occurrence we checked.
          const current = yield* findTask(active.id);
          if (
            !current?.enabled ||
            current.updatedAt !== active.updatedAt ||
            current.editMark !== active.editMark ||
            current.createdAt !== active.createdAt ||
            current.nextRunAt !== active.nextRunAt
          )
            return active;
        }
        // A queued delivery must not run a task that was paused, deleted and
        // recreated under the same id, or switched to another trigger while
        // it waited for its turn.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : !active.enabled
                  ? "The task was paused before this delivery ran."
                  : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        // A webhook run is keyed by its delivery so the same delivery can
        // never dispatch twice.
        const onceRunAt =
          active.schedule.type === "once" ? iso(DateTime.makeUnsafe(active.schedule.runAt)) : null;
        const fireKey =
          webhook === undefined
            ? onceRunAt !== null
              ? // Stable across a crash between dispatch and recording completion.
                // The orchestrator's durable command receipt makes recovery a replay.
                `${active.id}:once:${onceRunAt}`
              : trigger === "manual"
                ? `${active.id}:manual:${manualCommandId ?? (yield* crypto.randomUUIDv4().pipe(Effect.mapError((cause) => taskError("This schedule could not be started. Try again.", { cause }))))}`
                : occurrenceKey(active)
            : `${active.id}:webhook:${webhook.deliveryId}`;
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`${SCHEDULE_MESSAGE_PREFIX}${fireKey}`);
        const { runs } = yield* durableState.read;
        const previous = runs.find((run) => run.id === commandId);
        // Resume delivers held routines as one note, with no individual chat receipt.
        // A retry of the same press must not deliver it again as a separate message.
        const alreadyHeld = previous?.heldByBot || previous?.error === LEGACY_BOT_HOLD;
        // Send now can save the delivery before a crash leaves the one-time schedule
        // unfinished. Finish that same occurrence, even if the bot has since changed state.
        const delivered =
          alreadyHeld ||
          (previous?.dispatchStatus === "dispatched" &&
            (previous.trigger === "manual" || manualCommandId !== undefined));
        if (
          trigger === "manual" &&
          delivered &&
          (onceRunAt === null ||
            (active.lastRunStatus === "succeeded" && active.nextRunAt === null))
        ) {
          // A later run may already have replaced the result of the press being retried.
          return withHistory(
            active,
            runs.filter((run) => run.taskId === active.id),
          );
        }
        // Older tasks recorded an occurrence in history and cleared its next run on completion.
        const legacyReplay =
          onceRunAt !== null &&
          active.nextRunAt === null &&
          active.runCount > 0 &&
          (active.lastRunStatus === "succeeded" || active.lastRunStatus === "failed") &&
          (previous?.dispatchStatus === "dispatched" || previous?.dispatchStatus === "failed");
        // Dispatch from the fresh row so prompt/model/binding edits made
        // after the poll read are honoured. A webhook prompt was rendered
        // from the row when the request arrived.
        const prompt = webhook?.prompt ?? active.prompt;
        const occurrence: ScheduledTaskRunRecord = {
          id: commandId,
          taskId: active.id,
          projectId: active.projectId,
          scheduledAt:
            trigger === "scheduled"
              ? (active.nextRunAt ?? iso(selectedAt))
              : (webhook?.receivedAt ?? iso(selectedAt)),
          trigger,
          dispatchStatus: "dispatching",
          dispatchedAt: null,
          error: null,
          threadId: active.threadId,
          messageId,
          runId: null,
          runStatus: null,
          finishedAt: null,
        };
        if (!delivered) yield* saveRun(occurrence);
        // The computer may have slept or corrected its clock while we checked the chat
        // and saved history. Claim only a slot that is still due on this clock.
        const startedAt = yield* localNow;
        if (trigger === "scheduled" && Option.isSome(parsedNextRunAt)) {
          const due = parsedNextRunAt.value;
          if (DateTime.isGreaterThan(due, startedAt)) {
            // The same occurrence is still ahead. Don't leave it marked as sending.
            yield* durableState.update((state) => ({
              ...state,
              runs: state.runs.filter(
                (run) => run.id !== commandId || run.dispatchStatus !== "dispatching",
              ),
            }));
            return active;
          }
          const skip = isMissedFixedTimeRun(active.schedule, due, startedAt)
            ? MISSED_RUN
            : active.schedule.type === "interval" && !allowsIntervalRun(active.schedule, startedAt)
              ? "Outside the scheduled days or hours."
              : null;
          if (skip !== null) {
            if ((yield* rescheduleMissedRun(active, startedAt, skip)) === undefined)
              yield* saveRun({
                ...occurrence,
                dispatchStatus: "skipped",
                error: "The schedule changed before this run could start.",
              });
            return active;
          }
        }
        const startedAtIso = iso(startedAt);
        markedAt = startedAtIso;
        if (!(yield* markRunning(active, startedAtIso, trigger === "scheduled"))) {
          markedAt = null;
          const error =
            trigger === "scheduled"
              ? "The schedule changed before this run could start."
              : "This schedule is gone. It may have been deleted.";
          if (!delivered) yield* saveRun({ ...occurrence, dispatchStatus: "skipped", error });
          if (trigger !== "scheduled") return yield* taskError(error, { taskId: active.id });
          return active;
        }
        yield* notifyChanged;

        // Effect.exit (not Effect.result) so defects and interruptions in the
        // dispatch are also captured and recorded as a failed run instead of
        // aborting before markCompleted.
        const result = yield* Effect.exit(
          Effect.gen(function* () {
            if (delivered) return null;
            const targetThreadId = active.threadId;
            const draftTarget =
              active.schedule.type === "once" &&
              active.schedule.prepareWorkspace === true &&
              targetThreadId !== null;
            // Launch uses this suffix for its initial message. Keep it even when a
            // manual send wins the draft, so recovery never changes message identity.
            const deliveryCommandId = draftTarget
              ? CommandId.make(`${commandId}:initial-message`)
              : commandId;
            const sendToTarget = () => {
              if (targetThreadId === null)
                return Effect.fail(
                  taskError("This schedule has no chat to send to. Edit it and pick one.", {
                    taskId: active.id,
                  }),
                );
              const send = (mode: "auto" | "queue") =>
                threadManagement.sendToThread({
                  projectId: active.projectId,
                  commandId: deliveryCommandId,
                  threadId: targetThreadId,
                  messageId,
                  scheduledTaskId: active.id,
                  text: prompt,
                  attachments: [],
                  // No model: a chat that already exists keeps the one its owner picked.
                  // The schedule's stored model switched a bound chat every morning and
                  // it stayed switched until the owner's next message.
                  mode,
                  createdBy: active.createdBy,
                  creationSource: active.creationSource,
                });
              // A turn that waits on a question takes no agent's message, and a one-time schedule
              // has no later run: it waits in the queue for the answer.
              return active.schedule.type === "once"
                ? send("auto").pipe(
                    Effect.catchTags({
                      OrchestratorSteerBlockedByQuestionError: () => send("queue"),
                    }),
                  )
                : send("queue");
            };
            const targetIsEmpty = () =>
              Effect.gen(function* () {
                if (targetThreadId === null) return false;
                const records = yield* threadManagement.getProjectThreadRecords(
                  { projectId: active.projectId, threadId: targetThreadId },
                  ["runs"],
                );
                return (
                  records.runs.length === 0 &&
                  (yield* threadManagement.getMessageCount(targetThreadId)) === 0
                );
              });
            // An accepted outer claim identifies a launch replay. An initial-message
            // receipt alone belongs to normal delivery after the draft was already
            // used (or lost its empty-thread claim), so replay that same send path.
            const prepareTarget =
              draftTarget &&
              ((yield* threadManagement.hasReceipt(commandId, { acceptedOnly: true })) ||
                (!(yield* threadManagement.hasReceipt(deliveryCommandId, { acceptedOnly: true })) &&
                  (yield* targetIsEmpty())));
            if (targetThreadId !== null) {
              // A paused bot holds its routines and gets them as one note when resumed;
              // while Bots are off, saved bots' routines must not run at all.
              const hold = holdBotRoutine(targetThreadId, prompt);
              if (hold !== null && (yield* hold)) {
                if (botsActive()) return null;
                skipped = "Skipped: Bots are off.";
                return yield* taskError(skipped, { taskId: active.id });
              }
            }
            if (targetThreadId !== null && !prepareTarget) {
              return yield* sendToTarget();
            }
            const pick = active.autoModel === true ? yield* Ref.get(pickForNewChat) : null;
            return yield* threadLaunch
              .launch({
                commandId,
                projectId: active.projectId,
                ...(prepareTarget && targetThreadId !== null
                  ? { threadId: targetThreadId, reuseExistingThread: true }
                  : {}),
                title: active.title,
                modelSelection: active.modelSelection,
                // Unpinned tasks use the account with room; a named choice stays exact.
                preferAccountWithRoom: !active.accountPinned,
                ...(pick === null
                  ? {}
                  : {
                      pickModel: pick({
                        projectId: active.projectId,
                        text: prompt,
                        attachments: [],
                        fallback: active.modelSelection,
                        runtimeMode: active.runtimeMode,
                        interactionMode: active.interactionMode,
                      }),
                    }),
                runtimeMode: active.runtimeMode,
                interactionMode: active.interactionMode,
                workspaceStrategy: yield* runnableWorkspaceStrategy(
                  active.projectId,
                  active.workspaceStrategy,
                ),
                initialMessage: {
                  messageId,
                  scheduledTaskId: active.id,
                  text: prompt,
                  attachments: [],
                  ...(prepareTarget ? { deliveryIntent: "auto" as const } : {}),
                },
                createdBy: active.createdBy,
                creationSource: active.creationSource,
              })
              .pipe(
                Effect.catchTags({
                  ThreadLaunchError: (failure) =>
                    Effect.gen(function* () {
                      if (
                        !prepareTarget ||
                        failure.operation !== "update-thread" ||
                        (yield* targetIsEmpty())
                      )
                        return yield* failure;
                      // A send committed between our read and the launch's empty-thread
                      // claim. Deliver normally against the now-current thread state.
                      return yield* sendToTarget();
                    }),
                }),
              );
          }),
        );

        const completedAt = yield* localNow;
        const runSucceeded = result._tag === "Success";
        const dispatched = result._tag === "Success" ? result.value : null;
        const failure =
          result._tag === "Failure"
            ? Option.getOrUndefined(Cause.findErrorOption(result.cause))
            : undefined;
        const heldByBot = delivered ? alreadyHeld : runSucceeded && dispatched === null;
        const finalReason = skipped ?? finalDispatchReason(failure);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(failure);
        const projection = dispatched?.projection;
        const run =
          dispatched && "run" in dispatched
            ? dispatched.run
            : projection?.runs.find((candidate) => candidate.userMessageId === messageId);
        const record: ScheduledTaskRunRecord = {
          ...occurrence,
          dispatchStatus: runSucceeded ? "dispatched" : "failed",
          dispatchedAt: runSucceeded ? iso(completedAt) : null,
          ...(heldByBot ? { heldByBot: true } : {}),
          error: lastRunError,
          threadId:
            dispatched !== null && "threadId" in dispatched
              ? dispatched.threadId
              : (projection?.thread.id ?? active.threadId),
          runId: run?.id ?? null,
          runStatus: run?.status ?? null,
          finishedAt:
            run?.completedAt === null || run?.completedAt === undefined
              ? null
              : iso(run.completedAt),
        };
        if (!delivered || previous?.error === LEGACY_BOT_HOLD) yield* saveRun(record);
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        // Read the origin first, then re-read and write the task in one transaction so a pause,
        // resume or edit cannot land between reading the schedule and saving its next run.
        const origin = yield* readWebhookOrigin;
        const { current, completed, runCount, wrote, editMark } = yield* sql.withTransaction(
          Effect.gen(function* () {
            const details = yield* findTaskDetails(task.id, origin);
            const current = details?.task ?? null;
            const scheduleSource = current ?? task;
            // Every later run would fail the same way. A run that found an older chat, before an edit
            // moved the schedule to another one, says nothing about the schedule as it is now.
            const pause =
              webhook === undefined &&
              finalReason === CHAT_DELETED &&
              scheduleSource.enabled &&
              scheduleSource.schedule.type !== "once" &&
              scheduleSource.threadId === active.threadId;
            // The poll skips a task while it starts a run. A replacement slot set by an edit
            // belongs to the next poll, as does a fixed time that passed during Run now.
            const keepNextRun =
              scheduleSource.enabled &&
              scheduleSource.nextRunAt !== null &&
              (scheduleSource.nextRunAt !== active.nextRunAt ||
                (trigger === "manual" &&
                  scheduleSource.schedule.type === "fixed_time" &&
                  scheduleSource.nextRunAt <= iso(completedAt)));
            const lastRunAt = delivered ? (previous?.dispatchedAt ?? startedAtIso) : startedAtIso;
            const completed: ScheduledTask = {
              ...scheduleSource,
              enabled: scheduleSource.enabled && !pause,
              updatedAt: iso(completedAt),
              lastRunAt,
              nextRunAt:
                pause ||
                (scheduleSource.schedule.type === "once" &&
                  isSameSchedule(active.schedule, scheduleSource.schedule))
                  ? null
                  : keepNextRun
                    ? scheduleSource.nextRunAt
                    : nextRunAt(
                        scheduleSource,
                        completedAt,
                        trigger === "scheduled" ? scheduleSource.nextRunAt : null,
                      ),
              lastRunStatus,
              ...(heldByBot ? { lastRunHeldByBot: true } : {}),
              lastRunError: pause ? SCHEDULE_PAUSED_CHAT_DELETED : lastRunError,
            };
            let runCount = completed.runCount;
            let wrote = false;
            if (current?.createdAt === active.createdAt) {
              // startedAtIso in the guard ensures this writes only to the row this
              // run marked as running — a task deleted mid-run and recreated with
              // the same id (idempotent commandId replay) must not be stamped.
              const [stored] = yield* markCompleted({
                id: task.id,
                completedAtIso: completed.updatedAt,
                nextRunAtIso: completed.nextRunAt,
                status: lastRunStatus,
                error: completed.lastRunError,
                pause,
                startedAtIso,
                lastRunAt,
                onceRunAt,
                legacyReplay,
              });
              runCount = stored?.run_count ?? runCount;
              wrote = true;
            }
            const editMark =
              pause && details
                ? taskEditMark(completed, details.token, details.secretRef)
                : undefined;
            return { current, completed, runCount, wrote, editMark };
          }),
        );
        if (wrote) yield* notifyChanged;
        if (trigger === "scheduled" && runSucceeded && (current === null || !current.enabled)) {
          // Pause or delete landed while our scheduled message was being sent; take it back now.
          yield* withdrawQueued({
            ...active,
            threadId:
              dispatched !== null && "threadId" in dispatched
                ? dispatched.threadId
                : (projection?.thread.id ?? active.threadId),
          });
        }
        if (webhook !== undefined && finalReason !== null)
          return yield* new WebhookDeliverySkipped({ reason: finalReason });
        return {
          ...completed,
          runCount,
          ...(editMark === undefined ? {} : { editMark }),
        };
      }).pipe(
        Effect.onError((cause) => {
          if (markedAt === null) return Effect.void;
          const cut = Cause.hasInterruptsOnly(cause);
          // Only the server's stop interrupts a scheduled run; its message says so in words.
          const message = cut && trigger === "scheduled" ? INTERRUPTED_RUN : cutRunMessage(cause);
          return releaseStuckRun(task, markedAt, message, cut);
        }),
      );
      // Acquisition and cleanup must remain attached even if dispatch is interrupted.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          return [true, new Set(active).add(task.id)] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger === "scheduled"
              ? Effect.succeed(task)
              : Effect.fail(taskError("This schedule is already running.", { taskId: task.id })),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    // A due fixed-time run that is long past its slot (server was off or
    // asleep) is skipped and re-aimed at its next occurrence, not fired late.
    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = MISSED_RUN,
    ) {
      const next = nextAfterSkip(task, now);
      const updated = yield* sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
        WHERE task_id = ${task.id}
          AND created_at = ${task.createdAt}
          AND updated_at = ${task.updatedAt}
          AND next_run_at = ${task.nextRunAt}
          AND enabled = 1
          AND last_run_status != 'running'
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("The missed run could not be planned again.", { taskId: task.id, cause }),
        ),
      );
      // The poll snapshot can outlive an edit, pause, deletion or manual run.
      // Only advance the exact row that was due when this poll loaded it.
      if (updated.length === 0) return;
      yield* saveRun({
        id: CommandId.make(`scheduled-task:${occurrenceKey(task)}`),
        taskId: task.id,
        projectId: task.projectId,
        scheduledAt: task.nextRunAt!,
        trigger: "scheduled",
        dispatchStatus: "skipped",
        dispatchedAt: null,
        error: reason,
        threadId: task.threadId,
        messageId: MessageId.make(`scheduled-task-message:${occurrenceKey(task)}`),
        runId: null,
        runStatus: null,
        finishedAt: null,
      });
      yield* Effect.logInfo("Skipping schedule task run", {
        reason,
        taskId: task.id,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      yield* notifyChanged;
      return next !== null && next <= iso(now);
    });

    const alignedZone = yield* Ref.make<string | null>(null);

    /**
     * Moves next runs that no longer fit the computer's clock. Tasks saved later than now date
     * from before it was set back, and fixed times were set for the time zone it was in.
     */
    const realignNextRuns = Effect.fn("ScheduledTaskService.realignNextRuns")(function* (
      now: DateTime.Zoned,
    ) {
      const zone = DateTime.zoneToString(now.zone);
      const zoneChanged = (yield* Ref.get(alignedZone)) !== zone;
      const rows = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND last_run_status <> 'running' AND next_run_at IS NOT NULL
          AND (${zoneChanged ? 1 : 0} = 1
            OR (next_run_at > ${iso(now)} AND updated_at > ${iso(now)}))
      `.pipe(NodeSqliteClient.backgroundRead);
      let moved = false;
      for (const row of rows) {
        const decoded = yield* Effect.result(decodeRow(row));
        const dueAt = Option.getOrUndefined(DateTime.make(row.next_run_at ?? ""));
        if (Result.isFailure(decoded) || dueAt === undefined) continue;
        const { schedule } = decoded.success;
        const next =
          runAtAfterClockSetBack(schedule, dueAt, now) ??
          runAtAfterZoneChange(schedule, dueAt, now);
        if (next === null) continue;
        const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET next_run_at = ${iso(next)}, updated_at = ${iso(now)}
          WHERE task_id = ${row.task_id} AND updated_at = ${row.updated_at}
            AND next_run_at = ${row.next_run_at} AND enabled = 1
            AND last_run_status <> 'running'
          RETURNING task_id
        `;
        moved ||= updated.length > 0;
      }
      yield* Ref.set(alignedZone, zone);
      if (moved) yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks")(function* () {
      yield* Effect.sync(followSystemTimeZone);
      const now = yield* localNow;
      yield* realignNextRuns(now).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not move schedule tasks after the clock changed", { cause }),
        ),
      );
      const tasks = yield* listDueTasks(now).pipe(
        Effect.mapError((cause) =>
          taskError("Your schedules could not be loaded. Try again.", { cause }),
        ),
      );
      const due = tasks.flatMap((task) =>
        task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
      );
      yield* Effect.forEach(
        due,
        ({ task, dueAt }) =>
          Effect.gen(function* () {
            if (isMissedFixedTimeRun(task.schedule, dueAt, now)) {
              const dueAgain = yield* rescheduleMissedRun(task, now);
              if (!dueAgain) return;
            }
            // Re-read the saved slot in runTask, even at the very end of the grace period.
            yield* runTask(task, "scheduled");
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
            ),
            // A stalled dispatch must not hold the scheduler permit. activeRuns
            // still prevents the same task starting twice across ticks.
            Effect.forkIn(serviceScope, { startImmediately: true }),
          ),
        { discard: true },
      );
    });

    // Recover from a crash or hard shutdown mid-run: rows stuck in 'running'
    // would otherwise be skipped by the due-task filter forever. The dispatch
    // may already have gone out before the crash. The occurrence is kept and
    // replays its stable command identity, so an interrupted delivery is neither
    // lost nor accepted twice. Recurring work whose time has long passed advances
    // and counts the attempt. Schedules are JSON, so recovery runs per row.
    const runKey = (row: ScheduledTaskRow) => `${row.task_id} ${row.last_run_at}`;
    // The first look decides which runs a stop cut. A later try can meet runs of this server, and
    // those are released with their own outcome, even while a full disk makes that wait too.
    let cutRuns: ReadonlySet<string> | undefined;
    const releaseCutRuns = Effect.gen(function* () {
      // Not through `webhooks.read`: one webhook whose key cannot be opened would keep every
      // schedule here stuck.
      const running = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks WHERE last_run_status = 'running'
      `;
      if (cutRuns === undefined) {
        const started: ReadonlySet<string | null> = yield* Ref.get(activeRuns);
        cutRuns = new Set(running.filter((row) => !started.has(row.task_id)).map(runKey));
      }
      const stuck = running.filter((row) => cutRuns?.has(runKey(row)));
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const again = owesCutOccurrence(task, now);
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = ${INTERRUPTED_RUN},
                    next_run_at = ${again ? task.nextRunAt : nextAfterSkip(task, now)},
                    updated_at = ${iso(now)},
                    run_count = run_count + ${again || task.schedule.type === "once" ? 0 : 1}
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
                  AND last_run_at IS ${row.last_run_at}
              `;
              return;
            }
            // The schedule cannot be decoded, so the next occurrence cannot
            // be computed — still release the row so it is not stuck in
            // 'running' (the lenient poller skips it, so it cannot re-fire).
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = ${INTERRUPTED_RUN},
                  updated_at = ${iso(now)},
                  run_count = run_count + 1
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
                AND last_run_at IS ${row.last_run_at}
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    });
    yield* releaseCutRuns.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs; trying again", {
          cause,
        }).pipe(
          // A server that starts on a full disk cannot write this yet.
          Effect.andThen(
            releaseCutRuns.pipe(
              Effect.retry(Schedule.spaced("5 seconds")),
              Effect.delay("5 seconds"),
              Effect.forkScoped,
            ),
          ),
        ),
      ),
    );

    // The delivery history distinguishes a routine held by a bot from a message sent
    // to its chat. Editing the schedule must report the same outcome as listing it.
    const withHistory = (
      task: ScheduledTask,
      runs: ReadonlyArray<ScheduledTaskRunRecord>,
    ): ScheduledTask => {
      const latest = runs[0];
      const missed =
        task.schedule.type === "fixed_time" &&
        latest?.dispatchStatus === "skipped" &&
        latest.error === MISSED_RUN;
      const ran = runs.find((run) => run.dispatchStatus !== "skipped");
      const held =
        (task.lastRunStatus === "failed" && task.lastRunError === LEGACY_BOT_HOLD) ||
        (task.lastRunStatus === "succeeded" && ran?.heldByBot);
      const sent =
        !held &&
        task.lastRunStatus === "succeeded" &&
        ran?.dispatchStatus === "dispatched" &&
        (task.threadId === null || task.threadId === ran.threadId);
      return {
        ...task,
        ...(missed ? { missedRunAt: latest.scheduledAt } : {}),
        ...(held
          ? {
              lastRunStatus: "succeeded" as const,
              lastRunError: null,
              lastRunHeldByBot: true as const,
            }
          : {}),
        ...(sent && task.threadId === null && ran.threadId
          ? { lastRunThreadId: ran.threadId }
          : {}),
        ...(sent && ran.runId ? { lastRunId: ran.runId } : {}),
      };
    };

    const list: ScheduledTaskService["Service"]["list"] = () =>
      Effect.zipWith(listRows(), durableState.read, (tasks, { runs }) => {
        const history = Map.groupBy(runs, (run) => run.taskId);
        return {
          tasks: tasks.map((task) => withHistory(task, history.get(task.id) ?? [])),
        };
      }).pipe(
        Effect.mapError((cause) =>
          taskError("Your schedules could not be loaded. Try again.", { cause }),
        ),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before taking the snapshot so a change landing between
          // the two is buffered by the subscription rather than dropped.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const saveDefinition: ScheduledTaskService["Service"]["upsert"] = (input) =>
      Effect.gen(function* () {
        const now = yield* localNow;
        const uuid =
          input.commandId === undefined
            ? yield* crypto
                .randomUUIDv4()
                .pipe(
                  Effect.mapError((cause) =>
                    taskError("This schedule could not be saved. Try again.", { cause }),
                  ),
                )
            : null;
        const id =
          input.id ??
          ScheduledTaskId.make(
            input.commandId ? `scheduled-task:${input.commandId}` : `scheduled-task:${uuid}`,
          );
        const existingTask =
          input.requireExisting || input.expectedEditMark !== undefined
            ? yield* loadTask(id)
            : yield* findTask(id);
        if (existingTask !== null && input.id === undefined && input.commandId !== undefined) {
          return { task: existingTask };
        }
        // Changing projects doesn't move a chat. Check every new destination, including
        // schedules and edits from older clients.
        if (
          input.threadId != null &&
          (existingTask === null ||
            existingTask.projectId !== input.projectId ||
            existingTask.threadId !== input.threadId)
        ) {
          yield* threadManagement
            .getProjectThreadRecords({ projectId: input.projectId, threadId: input.threadId }, [])
            .pipe(
              Effect.mapError((cause) =>
                taskError(
                  cause._tag === "ThreadManagementThreadNotFoundError"
                    ? "This chat isn't in that project. Keep the chat's project."
                    : "Could not check the chat's project. Try again.",
                  { taskId: id, cause },
                ),
              ),
            );
        }
        const owner = yield* OwnerSession.current;
        const requireEncryption = (yield* devices.requireState) !== "off";
        // Keep the existing next_run_at when the schedule itself is untouched:
        // editing a title or prompt must not postpone (or resurrect) a due
        // run — only schedule/enabled changes restart the clock.
        let schedule: ScheduledTask["schedule"];
        if (input.schedule.type === "webhook") {
          const existingShowUnsigned =
            existingTask?.schedule.type === "webhook"
              ? (existingTask.schedule.showUnsignedRequestParts ?? false)
              : false;
          const nextShowUnsigned =
            input.schedule.showUnsignedRequestParts === undefined
              ? existingShowUnsigned
              : input.schedule.showUnsignedRequestParts;
          if (
            requireEncryption &&
            Option.isNone(owner) &&
            nextShowUnsigned !== existingShowUnsigned
          ) {
            return yield* taskError(
              "Changing unsigned webhook request details requires the SSHCode desktop app on this Mac.",
              { taskId: id },
            );
          }
          schedule = {
            type: "webhook",
            signature:
              input.schedule.signature == null
                ? null
                : {
                    header: input.schedule.signature.header.toLowerCase(),
                    encoding: input.schedule.signature.encoding,
                    prefix: input.schedule.signature.prefix,
                  },
            maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
            ...(nextShowUnsigned ? { showUnsignedRequestParts: true } : {}),
          };
        } else if (
          input.schedule.type === "fixed_time" &&
          input.schedule.runMissed === undefined &&
          existingTask?.schedule.type === "fixed_time" &&
          existingTask.schedule.runMissed
        ) {
          // An older editor omits this choice. Only an explicit false switches it off.
          schedule = { ...input.schedule, runMissed: true };
        } else if (
          input.schedule.type === "interval" &&
          existingTask?.schedule.type === "interval"
        ) {
          // Editors that predate limits omit both. An empty day list or null hours clears them.
          schedule = {
            ...input.schedule,
            weekdays: input.schedule.weekdays ?? existingTask.schedule.weekdays,
            hours:
              input.schedule.hours === undefined
                ? existingTask.schedule.hours
                : input.schedule.hours,
          };
        } else {
          schedule = input.schedule;
        }
        if (
          schedule.type === "once" &&
          (existingTask === null || !isSameSchedule(existingTask.schedule, schedule)) &&
          Date.parse(schedule.runAt) <= DateTime.toEpochMillis(now)
        ) {
          return yield* taskError("Choose a future date and time for the message.", { taskId: id });
        }
        const webhook =
          input.schedule.type === "webhook"
            ? yield* Effect.gen(function* () {
                const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
                // Saving a webhook task keeps its URL; only rotate changes it.
                const token = existing?.token ?? (yield* newWebhookToken);
                const signature =
                  input.schedule.type === "webhook" ? input.schedule.signature : null;
                // A secretRef is a value the user entered for an agent; this
                // save consumes it, so it cannot be used again. A replay of a
                // save that already used it keeps the secret that save stored.
                const replay = input.commandId !== undefined && existing?.secret != null;
                const fromRef =
                  signature?.secretRef === undefined
                    ? undefined
                    : yield* secretRequests
                        .consume({ ref: signature.secretRef, projectId: input.projectId })
                        .pipe(
                          Effect.catch((error) =>
                            replay
                              ? Effect.succeed(undefined)
                              : Effect.fail(taskError(error.message, { taskId: id })),
                          ),
                        );
                // A ref, when given, is the only source: a plain secret sent
                // alongside it must not replace what a replayed save stored.
                const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
                const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
                const secretChanged =
                  signature == null || provided !== undefined || existing === null;
                if (signature != null && secret === null) {
                  return yield* taskError("A webhook signature check needs a signing secret.", {
                    taskId: id,
                  });
                }
                return { token, secret, secretChanged };
              })
            : { token: null, secret: null, secretChanged: true };
        const scheduleUnchanged =
          existingTask !== null &&
          existingTask.enabled === input.enabled &&
          isSameSchedule(existingTask.schedule, schedule);
        const keepCompleted =
          existingTask !== null &&
          input.enabled &&
          !scheduleUnchanged &&
          isSameSchedule(existingTask.schedule, schedule) &&
          (yield* completedOnce(existingTask));
        const task: ScheduledTask = {
          id,
          title: input.title,
          prompt: input.prompt,
          enabled: input.enabled,
          schedule,
          projectId: input.projectId,
          threadId: input.threadId ?? null,
          // A prompt or time edit must not turn a temporary fallback into a permanent choice.
          // Delivery still checks the project on every run.
          workspaceStrategy: Equal.equals(existingTask?.workspaceStrategy, input.workspaceStrategy)
            ? input.workspaceStrategy
            : yield* runnableWorkspaceStrategy(input.projectId, input.workspaceStrategy),
          modelSelection: input.modelSelection,
          ...modelChoice({
            accountPinned: input.accountPinned,
            autoModel:
              input.autoModel ??
              (existingTask?.autoModel === true &&
                existingTask.modelSelection.instanceId === input.modelSelection.instanceId &&
                existingTask.modelSelection.model === input.modelSelection.model),
          }),
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
          creationSource: input.creationSource ?? "web",
          createdAt: existingTask?.createdAt ?? iso(now),
          updatedAt: iso(now),
          nextRunAt: keepCompleted
            ? null
            : scheduleUnchanged
              ? existingTask.nextRunAt
              : nextRunAt({ enabled: input.enabled, schedule }, now),
          lastRunAt: existingTask?.lastRunAt ?? null,
          lastRunStatus: existingTask?.lastRunStatus ?? "never",
          lastRunError: existingTask?.lastRunError ?? null,
          runCount: existingTask?.runCount ?? 0,
        };
        const newOnceOccurrence =
          schedule.type === "once" &&
          (existingTask === null || !isSameSchedule(existingTask.schedule, schedule));
        const write = saveTask(
          task,
          input.requireExisting === true,
          newOnceOccurrence,
          webhook,
          quietStateAfterEdit(task.updatedAt),
          input.expectedEditMark === undefined
            ? undefined
            : {
                expectedEditMark: input.expectedEditMark,
                keepNextRun: scheduleUnchanged,
              },
        );
        // An older window forgets its command id when the dialog closes.
        // Only the very same pending one-shot message in this chat is a retry.
        // Check and insert together so two windows cannot both miss each other.
        const checkPending =
          input.id === undefined &&
          input.commandId !== undefined &&
          task.enabled &&
          task.schedule.type === "once" &&
          task.threadId !== null &&
          task.creationSource === "web" &&
          task.createdBy === "user";
        const saved = checkPending
          ? yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const rows = yield* sql<{ task_id: ScheduledTaskId }>`
                SELECT task_id FROM scheduled_tasks
                WHERE thread_id = ${task.threadId} AND next_run_at = ${task.nextRunAt}
                  AND enabled = 1 AND created_by = 'user' AND creation_source = 'web'
                  AND prompt = ${task.prompt} AND json_extract(schedule_json, '$.type') = 'once'
              `;
                  for (const row of rows) {
                    const pending = yield* findTask(row.task_id);
                    if (pending && pending.editMark === taskEditMark(task, null, null))
                      return pending;
                  }
                  return yield* write;
                }),
              )
              .pipe(
                Effect.mapError((cause) =>
                  isScheduledTaskError(cause)
                    ? cause
                    : taskError("This schedule could not be saved. Try again.", {
                        cause,
                        taskId: id,
                      }),
                ),
              )
          : yield* write;
        if (typeof saved !== "boolean") return { task: saved };
        if (saved) {
          yield* notifyChanged;
          if (existingTask?.enabled && !task.enabled) yield* withdrawQueued(existingTask);
        }
        const current = (yield* findTask(id)) ?? task;
        if (current.lastRunStatus === "never") return { task: current };
        const runs = (yield* durableState.read).runs.filter((run) => run.taskId === id);
        return { task: withHistory(current, runs) };
      });

    const createLock = yield* KeyedLock.make<string>();
    const upsert: ScheduledTaskService["Service"]["upsert"] = (input) =>
      input.id === undefined && input.commandId !== undefined
        ? createLock.withLock(input.commandId, saveDefinition(input))
        : saveDefinition(input);

    /** "Keep running": no answer to give when it was already answered, withdrawn or edited away. */
    const keepRunning = (id: ScheduledTaskId, questionId: string) =>
      sql`
        UPDATE scheduled_tasks
        SET quiet_runs_json = json_set(quiet_runs_json, '$.keepsRunning', json('true'))
        WHERE task_id = ${id} AND enabled = 1
          AND json_extract(quiet_runs_json, '$.questionId') = ${questionId}
      `.pipe(
        Effect.mapError((cause) =>
          taskError("This schedule could not be changed. Try again.", { taskId: id, cause }),
        ),
        Effect.andThen(notifyChanged),
        Effect.andThen(loadTask(id)),
        Effect.map((task) => ({ task })),
      );

    // Read the schedule and set its next run together. Otherwise Resume can send a message
    // at its old time after another window moved it.
    const changeEnabled = (input: ScheduledTaskSetEnabledInput, origin: WebhookOrigin) =>
      Effect.gen(function* () {
        const answers = input.pauseQuestionId ?? null;
        const existing = yield* findTask(input.id, origin);
        if (!existing) return yield* goneSchedule(input.id);
        if (existing.enabled === input.enabled) return { existing, changed: false };
        const now = yield* localNow;
        const updatedAt = iso(now);
        const next =
          input.enabled && (yield* completedOnce(existing))
            ? null
            : nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
        // A Pause that loses to "Keep running" in another window must leave queued runs alone.
        const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${updatedAt},
              quiet_runs_json = CASE
                WHEN ${input.enabled ? 1 : 0} = 1
                  AND json_extract(quiet_runs_json, '$.keepsRunning') IS NOT 1
                THEN ${quietStateAfterEdit(updatedAt)}
                ELSE quiet_runs_json
              END
          WHERE task_id = ${input.id}
            AND (json_extract(quiet_runs_json, '$.keepsRunning') IS NOT 1
              OR json_extract(quiet_runs_json, '$.questionId') IS NOT ${answers})
          RETURNING task_id
        `;
        return { existing, changed: updated.length > 0 };
      }).pipe(
        sql.withTransaction,
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("This schedule could not be changed. Try again.", {
                taskId: input.id,
                cause,
              }),
        ),
      );

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = (input) =>
      Effect.gen(function* () {
        if (input.enabled && input.pauseQuestionId != null)
          return yield* keepRunning(input.id, input.pauseQuestionId);
        const { existing, changed } = yield* changeEnabled(input, yield* readWebhookOrigin);
        if (!changed) return { task: existing };
        yield* notifyChanged;
        if (!input.enabled) yield* withdrawQueued(existing);
        return { task: yield* loadTask(input.id) };
      });

    const deleteTask: ScheduledTaskService["Service"]["delete"] = Effect.fnUntraced(
      function* (input) {
        const task = yield* findTask(input.id).pipe(Effect.orElseSucceed(() => null));
        return yield* deleteRow(input).pipe(
          Effect.andThen(
            Effect.all([
              Ref.update(webhookRateWindows, (windows) => {
                const next = new Map(windows);
                next.delete(input.id);
                return next;
              }),
              Ref.update(webhookPermits, (permits) => {
                const next = new Map(permits);
                next.delete(input.id);
                return next;
              }),
            ]),
          ),
          Effect.andThen(notifyChanged),
          Effect.andThen(task === null ? Effect.void : withdrawQueued(task)),
          Effect.as({ id: input.id }),
        );
      },
    );

    const runNow: ScheduledTaskService["Service"]["runNow"] = (input: ScheduledTaskRunNowInput) =>
      Effect.gen(function* () {
        const task = yield* loadTask(input.id);
        if (task.schedule.type === "webhook") {
          // There is no request to render the prompt from.
          return yield* taskError("Webhook tasks run when their URL receives a request.", {
            taskId: input.id,
          });
        }
        const next = yield* runTask(task, "manual", undefined, input.commandId).pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("This schedule could not be run. Try again.", {
                  taskId: input.id,
                  cause,
                }),
          ),
        );
        return { task: next };
      });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = (input) =>
      Effect.gen(function* () {
        const task = yield* loadTask(input.id);
        if (task.schedule.type !== "webhook") {
          return yield* taskError("Only webhooks have an address to replace.", {
            taskId: input.id,
          });
        }
        const token = yield* webhooks.protect(input.id, "token", yield* newWebhookToken);
        const now = yield* localNow;
        // Matching created_at keeps a rotation from landing on a task deleted
        // and recreated under the same id since it was loaded.
        const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
          Effect.mapError((cause) =>
            taskError("The webhook address could not be replaced. Try again.", {
              taskId: input.id,
              cause,
            }),
          ),
        );
        if (updated.length === 0) {
          return yield* taskError("This schedule was deleted or replaced.", { taskId: input.id });
        }
        yield* notifyChanged;
        return { task: yield* loadTask(input.id) };
      });

    const deliveryHeaders = (row: WebhookDeliveryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliveryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliveryRow>`
        SELECT * FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        Effect.map((rows) => ({ deliveries: rows.map(decodeDeliverySummary) })),
        Effect.mapError((cause) =>
          taskError("The calls to this webhook could not be loaded. Try again.", {
            taskId: input.id,
            cause,
          }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = (input) =>
      Effect.gen(function* () {
        const rows = yield* sql<WebhookDeliveryRow>`
          SELECT * FROM scheduled_task_webhook_deliveries
          WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
          Effect.mapError((cause) =>
            taskError("This webhook call could not be loaded. Try again.", {
              taskId: input.id,
              cause,
            }),
          ),
        );
        const row = rows[0];
        if (row === undefined) {
          return yield* taskError("This webhook call is gone.", { taskId: input.id });
        }
        return {
          delivery: {
            ...decodeDeliverySummary(row),
            query: row.query,
            headers: deliveryHeaders(row),
            body: row.body,
            bodyTruncated: row.body_truncated === 1,
            renderedPrompt: row.rendered_prompt,
          },
        };
      });

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const truncated = input.request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      const loggedBody = truncated
        ? new TextDecoder().decode(input.request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT))
        : input.request.bodyText;
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Conditional on the task existing, so a delivery racing a delete
            // cannot leave rows that a recreated task with the same id would show.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt?.slice(0, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT) ?? null},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${input.taskId}
              AND delivery_id NOT IN (
                SELECT delivery_id FROM scheduled_task_webhook_deliveries
                WHERE task_id = ${input.taskId}
                -- rowid breaks timestamp ties in arrival order; delivery ids are random.
                ORDER BY received_at DESC, rowid DESC
                LIMIT ${WEBHOOK_DELIVERY_RETENTION}
              )
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("This webhook call could not be saved.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql`
        UPDATE scheduled_task_webhook_deliveries
        SET outcome = 'dispatch_failed', error = ${message}
        WHERE delivery_id = ${deliveryId}
      `.pipe(Effect.ignore);

    /**
     * Sliding one-minute window counting every request with a valid token,
     * including ones the signature check later rejects.
     */
    const takeRateSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookRateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((at) => nowMs - at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, nowMs], rejectedLogged: false }),
          ];
        },
      );

    const webhookPermit = (id: ScheduledTaskId) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(webhookPermits)).get(id);
        if (existing !== undefined) return existing;
        const created = yield* Semaphore.make(1);
        return yield* Ref.modify(webhookPermits, (permits) => {
          const raced = permits.get(id);
          return raced === undefined
            ? [created, new Map(permits).set(id, created)]
            : [raced, permits];
        });
      });

    // Detached from the request so the HTTP response does not wait for the
    // run; scoped to the service so shutdown interrupts it.
    const serviceScope = yield* Effect.scope;

    /**
     * Records one handled request on the span and in metrics. `outcome` is
     * finer than the result tag: it separates a full queue and an oversized
     * prompt from the rest, which is what an operator needs to act on.
     */
    const observeDelivery = (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) =>
      Effect.gen(function* () {
        const source = request.relayDeliveryId === undefined ? "direct" : "relay";
        yield* Effect.annotateCurrentSpan({
          "scheduled_task.webhook.outcome": outcome,
          "scheduled_task.webhook.source": source,
        });
        yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
        if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
          const heldMs = Math.max(
            0,
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
          );
          yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
          yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
        }
      });

    const pruneExpiredClaims = (now: DateTime.DateTime, force = false) =>
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(now);
        const shouldRun = yield* Ref.modify(lastClaimPruneAtMs, (last) => {
          if (
            !force &&
            last !== null &&
            nowMs >= last &&
            nowMs - last < WEBHOOK_CLAIM_PRUNE_INTERVAL_MS
          ) {
            return [false, last] as const;
          }
          return [true, nowMs] as const;
        });
        if (!shouldRun) return;
        const cutoff48h = iso(DateTime.subtract(now, { hours: 48 }));
        const cutoff30d = iso(DateTime.subtract(now, { days: 30 }));
        // Two indexed statements on seen_at (idx_scheduled_task_webhook_relay_deliveries_seen):
        // relay ids keep 48 hours; verified sig: claims keep 30 days (A-E7b.2).
        yield* sql`
          DELETE FROM scheduled_task_webhook_relay_deliveries
          WHERE seen_at < ${cutoff48h} AND relay_delivery_id NOT LIKE 'sig:%'
        `.pipe(Effect.ignore);
        yield* sql`
          DELETE FROM scheduled_task_webhook_relay_deliveries
          WHERE seen_at < ${cutoff30d}
        `.pipe(Effect.ignore);
      });

    const insertSigClaim = (taskId: ScheduledTaskId, sigKey: string, seenAt: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
              VALUES (${sigKey}, ${taskId}, ${seenAt})
              ON CONFLICT (relay_delivery_id) DO NOTHING
            `;
            const [row] = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count
              FROM scheduled_task_webhook_relay_deliveries
              WHERE task_id = ${taskId} AND relay_delivery_id LIKE 'sig:%'
            `;
            const excess = (row?.count ?? 0) - WEBHOOK_MAX_SIG_CLAIMS_PER_TASK;
            if (excess > 0) {
              yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE rowid IN (
                  SELECT rowid FROM scheduled_task_webhook_relay_deliveries
                  WHERE task_id = ${taskId} AND relay_delivery_id LIKE 'sig:%'
                  ORDER BY seen_at ASC, rowid ASC
                  LIMIT ${excess}
                )
              `;
              yield* Effect.logWarning(
                "This hook got more than 50,000 requests in 30 days; the oldest can now be repeated.",
                { taskId },
              );
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("This webhook call could not be saved.", { taskId, cause }),
          ),
        );

    const releaseSigClaim = (taskId: ScheduledTaskId, sigKey: string) =>
      sql`
        DELETE FROM scheduled_task_webhook_relay_deliveries
        WHERE relay_delivery_id = ${sigKey} AND task_id = ${taskId}
      `.pipe(Effect.ignore);

    const releaseSigDelivery = (delivery: ScheduledTaskState.PendingWebhookDelivery) =>
      Effect.gen(function* () {
        if (delivery.relayDeliveryId !== null && delivery.relayDeliveryId.startsWith("sig:")) {
          yield* releaseSigClaim(delivery.taskId, delivery.relayDeliveryId);
        }
        yield* durableState
          .update((state) => ({
            ...state,
            deliveries: state.deliveries.filter(
              (entry) => entry.deliveryId !== delivery.deliveryId,
            ),
          }))
          .pipe(Effect.ignore);
      }).pipe(acceptanceLock.withPermits(1), Effect.uninterruptible);

    const claimDelivery = (
      delivery: Pick<
        ScheduledTaskState.PendingWebhookDelivery,
        "taskId" | "deliveryId" | "relayDeliveryId"
      >,
    ) =>
      Effect.gen(function* () {
        if (delivery.relayDeliveryId === null) return;
        const now = yield* localNow;
        if (delivery.relayDeliveryId.startsWith("sig:")) {
          yield* insertSigClaim(delivery.taskId, delivery.relayDeliveryId, iso(now));
          return;
        }
        yield* sql`INSERT INTO scheduled_task_webhook_relay_deliveries (relay_delivery_id, task_id, seen_at)
        VALUES (${delivery.relayDeliveryId}, ${delivery.taskId}, ${iso(now)})
        ON CONFLICT (relay_delivery_id) DO NOTHING`.pipe(
          Effect.mapError((cause) =>
            taskError("This webhook call could not be saved.", { taskId: delivery.taskId, cause }),
          ),
        );
      });

    const enqueueDelivery = (delivery: ScheduledTaskState.PendingWebhookDelivery) => {
      const isSigDelivery = delivery.relayDeliveryId?.startsWith("sig:") === true;
      const settle = claimDelivery(delivery).pipe(
        Effect.tap(() => Effect.sync(() => webhookRetries.delete(delivery.deliveryId))),
        Effect.andThen(
          durableState.update((state) => ({
            ...state,
            deliveries: state.deliveries.filter(
              (entry) => entry.deliveryId !== delivery.deliveryId,
            ),
          })),
        ),
      );
      let turnStarted = false;
      const dispatch = Effect.gen(function* () {
        const task = yield* findTask(delivery.taskId);
        if (task === null || task.createdAt !== delivery.taskCreatedAt) {
          yield* markDeliveryFailed(delivery.deliveryId, "The task was deleted or replaced.");
          yield* isSigDelivery ? releaseSigDelivery(delivery) : settle;
          return;
        }
        const tries = webhookRetries.get(delivery.deliveryId)?.tries ?? 0;
        const maxAgeMinutes =
          (task.schedule.type === "webhook" ? task.schedule.maxDeliveryAgeMinutes : null) ??
          MAX_WEBHOOK_DELIVERY_AGE_MINUTES;
        const ageMs = (yield* Clock.currentTimeMillis) - Date.parse(delivery.receivedAt);
        if (tries > 0 && ageMs > maxAgeMinutes * 60_000) {
          yield* markDeliveryFailed(delivery.deliveryId, "Gave up: it could not be sent in time.");
          yield* settle;
          return;
        }
        const completed = yield* runTask(task, "webhook", {
          deliveryId: delivery.deliveryId,
          prompt: delivery.prompt,
          receivedAt: delivery.receivedAt,
        });
        if (completed.lastRunStatus === "failed") {
          yield* markDeliveryFailed(
            delivery.deliveryId,
            `${completed.lastRunError ?? "Could not send the message."}${isSigDelivery ? "" : " Trying again."}`,
          );
          if (!isSigDelivery) {
            const wait = Math.min(WEBHOOK_FIRST_RETRY_MS * 2 ** tries, WEBHOOK_LONGEST_RETRY_MS);
            webhookRetries.set(delivery.deliveryId, {
              tries: tries + 1,
              at: (yield* Clock.currentTimeMillis) + wait,
            });
          }
          yield* Metrics.increment(Metrics.webhookRunsTotal, { outcome: "failed" });
          if (isSigDelivery) yield* releaseSigDelivery(delivery);
          return;
        }
        turnStarted = true;
        yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
            WHERE delivery_id = ${delivery.deliveryId}`.pipe(
          Effect.mapError((cause) =>
            taskError("The result of this webhook call could not be saved.", {
              taskId: delivery.taskId,
              cause,
            }),
          ),
        );
        yield* settle;
        yield* Metrics.increment(Metrics.webhookRunsTotal, { outcome: "started" });
      }).pipe(
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            markDeliveryFailed(delivery.deliveryId, skipped.reason).pipe(
              Effect.andThen(isSigDelivery ? releaseSigDelivery(delivery) : settle),
              Effect.asVoid,
            ),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Webhook dispatch remains pending", {
                taskId: delivery.taskId,
                cause,
              }).pipe(
                Effect.andThen(
                  isSigDelivery && !turnStarted
                    ? markDeliveryFailed(delivery.deliveryId, "Could not send the message.").pipe(
                        Effect.andThen(releaseSigDelivery(delivery)),
                      )
                    : Effect.void,
                ),
              ),
        ),
        Effect.withSpan("ScheduledTaskService.runWebhookDelivery", {
          root: true,
          attributes: {
            "scheduled_task.id": delivery.taskId,
            "scheduled_task.webhook.delivery_id": delivery.deliveryId,
          },
        }),
      );
      // The worker owns the reservation, including waiting for its task's permit.
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          if (delivering.has(delivery.deliveryId)) return false;
          delivering.add(delivery.deliveryId);
          return true;
        }),
        (reserved) =>
          reserved
            ? webhookPermit(delivery.taskId).pipe(
                Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
              )
            : Effect.void,
        (reserved) =>
          Effect.sync(() => {
            if (reserved) delivering.delete(delivery.deliveryId);
          }),
      ).pipe(
        // A relay-delivered webhook is traced to the relay; the run it starts is local
        // work whose spans carry workspace paths (upstream #42450).
        withLocalTracing,
        Effect.forkIn(serviceScope, { startImmediately: true }),
        Effect.asVoid,
      );
    };

    const recoverDeliveries = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      // Read under acceptanceLock so a delivery whose replay claim has not landed yet cannot be
      // dispatched before its admission commits or rolls back.
      const { deliveries } = yield* acceptanceLock.withPermits(1)(durableState.read);
      for (const delivery of deliveries) {
        const wait = (webhookRetries.get(delivery.deliveryId)?.at ?? now) - now;
        // A longer wait dates from before the computer's clock was set back.
        if (wait > 0 && wait <= WEBHOOK_LONGEST_RETRY_MS) continue;
        yield* enqueueDelivery(delivery);
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    const triggerWebhookUnobserved = (request: WebhookTriggerRequest) =>
      Effect.gen(function* () {
        const taskId = decodeTaskId(request.hookId);
        const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
          Effect.as({ _tag: "not_found" as const }),
        );
        if (Option.isNone(taskId)) return yield* notFound;
        const rows = yield* getRows(taskId.value).pipe(
          Effect.mapError((cause) =>
            taskError("This schedule could not be loaded. Try again.", {
              taskId: taskId.value,
              cause,
            }),
          ),
        );
        const row = rows[0];
        // A wrong token is indistinguishable from an unknown hook, so the URL
        // does not reveal which hooks exist.
        if (
          row === undefined ||
          row.webhook_token === null ||
          !constantTimeEquals(request.token, row.webhook_token)
        ) {
          return yield* notFound;
        }
        const task = yield* decodeRow(row);
        yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
        const schedule = task.schedule;
        if (schedule.type !== "webhook") return yield* notFound;

        const requireEncryption = (yield* devices.requireState) !== "off";
        const now = yield* localNow;
        // While require is on, relay-supplied fields decide nothing; time is the Mac's clock (A-E7b.3).
        // While require is off, a receive time is never later than now so a direct caller cannot
        // pin the delivery in the log or slip past maxDeliveryAgeMinutes.
        const receivedAt = requireEncryption
          ? now
          : request.receivedAt === undefined
            ? now
            : DateTime.min(
                Option.getOrElse(DateTime.make(request.receivedAt), () => now),
                now,
              );
        const observe = (outcome: WebhookDeliveryOutcome) =>
          observeDelivery(request, outcome, receivedAt, now);
        const randomDeliveryId = () =>
          crypto.randomUUIDv4().pipe(
            Effect.map((uuid) => ScheduledTaskWebhookDeliveryId.make(`delivery:${uuid}`)),
            Effect.mapError((cause) =>
              taskError("This webhook call could not be saved.", { cause }),
            ),
          );
        const logWithId = (
          id: ScheduledTaskWebhookDeliveryId,
          outcome: ScheduledTaskWebhookDeliveryOutcome,
          details: {
            readonly signatureVerified?: boolean;
            readonly missing?: ReadonlyArray<string>;
            readonly renderedPrompt?: string;
            readonly error?: string;
          } = {},
        ) =>
          recordDelivery({
            id,
            taskId: task.id,
            receivedAt: iso(receivedAt),
            request,
            outcome,
            signatureVerified: details.signatureVerified ?? false,
            missing: details.missing ?? [],
            renderedPrompt: details.renderedPrompt ?? null,
            ...(details.error === undefined ? {} : { error: details.error }),
          });

        if (requireEncryption) {
          // A-E7b.1: token -> rate limit -> disabled (no claim) -> signature verify (no claim) ->
          // canonical sig: key -> under acceptanceLock: dedupe, insert claim, append pending, fork.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* pruneExpiredClaims(now);
              const slot = yield* takeRateSlot(task.id, DateTime.toEpochMillis(now));
              if (slot !== "allowed") {
                if (slot === "first_rejected") {
                  yield* logWithId(yield* randomDeliveryId(), "rate_limited");
                }
                yield* observe("rate_limited");
                return { _tag: "rate_limited" as const, outcome: "rate_limited" as const };
              }
              if (!task.enabled) {
                yield* logWithId(yield* randomDeliveryId(), "disabled");
                yield* observe("disabled");
                return { _tag: "disabled" as const };
              }
              const signature = schedule.signature;
              if (signature === null) {
                yield* logWithId(yield* randomDeliveryId(), "rejected_signature", {
                  signatureVerified: false,
                  error: "Unsigned webhooks are off while this Mac requires end-to-end encryption.",
                });
                yield* observe("signature_required");
                return { _tag: "signature_required" as const };
              }
              const mac =
                row.webhook_secret === null
                  ? null
                  : verifyWebhookSignatureMac({
                      signature,
                      secret: row.webhook_secret,
                      headers: request.headers,
                      body: request.body,
                    });
              if (mac === null) {
                yield* logWithId(yield* randomDeliveryId(), "rejected_signature", {
                  signatureVerified: false,
                });
                yield* observe("rejected_signature");
                return { _tag: "rejected_signature" as const };
              }
              const sigKey = webhookSignatureDedupeKey({
                taskId: task.id,
                mac,
                body: request.body,
              });
              const sigDeliveryId = ScheduledTaskWebhookDeliveryId.make(`delivery:${sigKey}`);
              const state = yield* durableState.read;
              const pending = state.deliveries.find(
                (entry) => entry.deliveryId === sigDeliveryId && entry.taskId === task.id,
              );
              if (pending !== undefined) {
                yield* enqueueDelivery(pending);
                yield* observe("duplicate");
                return {
                  _tag: "accepted" as const,
                  deliveryId: sigDeliveryId,
                  outcome: "duplicate" as const,
                };
              }
              const claimed = yield* sql<{ relay_delivery_id: string }>`
                SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${sigKey} AND task_id = ${task.id}
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("This webhook call could not be loaded. Try again.", {
                    taskId: task.id,
                    cause,
                  }),
                ),
              );
              if (claimed.length > 0) {
                yield* observe("duplicate");
                return {
                  _tag: "accepted" as const,
                  deliveryId: sigDeliveryId,
                  outcome: "duplicate" as const,
                };
              }
              const unsignedMode: WebhookUnsignedPartsMode = schedule.showUnsignedRequestParts
                ? "mark"
                : "strip";
              const rendered = renderWebhookPrompt(task.prompt, request, unsignedMode);
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* logWithId(sigDeliveryId, "dispatch_failed", {
                  signatureVerified: true,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                  error: "The filled-in prompt is too long.",
                });
                yield* insertSigClaim(task.id, sigKey, iso(now));
                yield* observe("prompt_too_long");
                return {
                  _tag: "accepted" as const,
                  deliveryId: sigDeliveryId,
                  outcome: "prompt_too_long" as const,
                };
              }
              if (
                state.deliveries.filter(
                  (entry) => entry.taskId === task.id && entry.taskCreatedAt === task.createdAt,
                ).length >= WEBHOOK_MAX_QUEUED_PER_TASK
              ) {
                yield* observe("queue_full");
                return { _tag: "rate_limited" as const, outcome: "queue_full" as const };
              }
              const delivery: ScheduledTaskState.PendingWebhookDelivery = {
                deliveryId: sigDeliveryId,
                taskId: task.id,
                taskCreatedAt: task.createdAt,
                receivedAt: iso(now),
                relayDeliveryId: sigKey,
                prompt: rendered.prompt,
              };
              // Both are written before the dispatch is forked (A-E7b.1.5), the delivery first: it
              // turns repeats away like the claim does, and runs after a crash in between. A claim
              // alone would turn the sender's retry away for a delivery that nobody has.
              yield* durableState.update((current) => ({
                ...current,
                deliveries: [...current.deliveries, delivery],
              }));
              yield* insertSigClaim(task.id, sigKey, iso(now)).pipe(
                Effect.onError(() =>
                  durableState
                    .update((current) => ({
                      ...current,
                      deliveries: current.deliveries.filter(
                        (entry) => entry.deliveryId !== sigDeliveryId,
                      ),
                    }))
                    .pipe(Effect.ignore({ log: "Warn" })),
                ),
              );
              yield* logWithId(sigDeliveryId, "accepted", {
                signatureVerified: true,
                missing: rendered.missing,
                renderedPrompt: rendered.prompt,
              });
              yield* observe("accepted");
              yield* enqueueDelivery(delivery);
              return {
                _tag: "accepted" as const,
                deliveryId: sigDeliveryId,
                outcome: "accepted" as const,
              };
            }).pipe(acceptanceLock.withPermits(1)),
          );
        }

        const deliveryId =
          request.relayDeliveryId === undefined
            ? yield* randomDeliveryId()
            : ScheduledTaskWebhookDeliveryId.make(`delivery:relay:${request.relayDeliveryId}`);
        // Serialize admission with durable ownership; cancellation cannot leave a
        // saved delivery without its recovery owner.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* pruneExpiredClaims(now);
            if (request.relayDeliveryId !== undefined) {
              const pending = (yield* durableState.read).deliveries.find(
                (entry) => entry.deliveryId === deliveryId,
              );
              if (pending !== undefined) {
                yield* enqueueDelivery(pending);
                yield* observe("duplicate");
                return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
              }
              const claimed = yield* sql<{ relay_delivery_id: string }>`
                SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("This webhook call could not be loaded. Try again.", {
                    taskId: task.id,
                    cause,
                  }),
                ),
              );
              if (claimed.length > 0) {
                // Claims are written only after dispatch or a terminal refusal.
                yield* observe("duplicate");
                return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
              }
            }
            const log = (
              outcome: ScheduledTaskWebhookDeliveryOutcome,
              details: {
                readonly signatureVerified?: boolean;
                readonly missing?: ReadonlyArray<string>;
                readonly renderedPrompt?: string;
                readonly error?: string;
              } = {},
            ) => logWithId(deliveryId, outcome, details);

            // Only the first rejected request in a window is logged, so a flood
            // cannot write rows or push the real deliveries out of the log.
            const slot = yield* takeRateSlot(task.id, DateTime.toEpochMillis(now));
            if (slot !== "allowed") {
              if (slot === "first_rejected") yield* log("rate_limited");
              yield* observe("rate_limited");
              return { _tag: "rate_limited" as const, outcome: "rate_limited" as const };
            }
            if (!task.enabled) {
              yield* log("disabled");
              yield* claimDelivery({
                deliveryId,
                taskId: task.id,
                relayDeliveryId: request.relayDeliveryId ?? null,
              });
              yield* observe("disabled");
              return { _tag: "disabled" as const };
            }
            const signature = schedule.signature;
            if (signature !== null) {
              const verified =
                row.webhook_secret !== null &&
                verifyWebhookSignature({
                  signature,
                  secret: row.webhook_secret,
                  headers: request.headers,
                  body: request.body,
                });
              if (!verified) {
                yield* log("rejected_signature");
                yield* claimDelivery({
                  deliveryId,
                  taskId: task.id,
                  relayDeliveryId: request.relayDeliveryId ?? null,
                });
                yield* observe("rejected_signature");
                return { _tag: "rejected_signature" as const };
              }
            }
            const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
            if (
              maxAgeMinutes !== null &&
              DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
                maxAgeMinutes * 60_000
            ) {
              yield* log("expired", { signatureVerified: signature !== null });
              yield* claimDelivery({
                deliveryId,
                taskId: task.id,
                relayDeliveryId: request.relayDeliveryId ?? null,
              });
              yield* observe("expired");
              return { _tag: "expired" as const };
            }

            const rendered = renderWebhookPrompt(task.prompt, request);
            // A provider refuses a turn this long, so it is not started. The
            // delivery is not retryable, so the claim is kept. Providers trim
            // the prompt before checking, so whitespace around it is free.
            if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
              yield* log("dispatch_failed", {
                signatureVerified: signature !== null,
                missing: rendered.missing,
                renderedPrompt: rendered.prompt,
                error: "The filled-in prompt is too long.",
              });
              yield* claimDelivery({
                deliveryId,
                taskId: task.id,
                relayDeliveryId: request.relayDeliveryId ?? null,
              });
              yield* observe("prompt_too_long");
              return { _tag: "accepted" as const, deliveryId, outcome: "prompt_too_long" as const };
            }
            const state = yield* durableState.read;
            if (
              state.deliveries.filter(
                (entry) => entry.taskId === task.id && entry.taskCreatedAt === task.createdAt,
              ).length >= WEBHOOK_MAX_QUEUED_PER_TASK
            ) {
              yield* observe("queue_full");
              return { _tag: "rate_limited" as const, outcome: "queue_full" as const };
            }
            const delivery: ScheduledTaskState.PendingWebhookDelivery = {
              deliveryId,
              taskId: task.id,
              taskCreatedAt: task.createdAt,
              receivedAt: iso(receivedAt),
              relayDeliveryId: request.relayDeliveryId ?? null,
              prompt: rendered.prompt,
            };
            // This file owns execution before the log or HTTP acceptance. A crash
            // at any later instruction can replay the same command identity.
            yield* durableState.update((current) => ({
              ...current,
              deliveries: [...current.deliveries, delivery],
            }));
            yield* log("accepted", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
            });
            yield* observe("accepted");
            yield* enqueueDelivery(delivery);
            return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
          }).pipe(acceptanceLock.withPermits(1)),
        );
      });

    const listRuns: ScheduledTaskService["Service"]["listRuns"] = (input) =>
      Effect.gen(function* () {
        const sending = (yield* Ref.get(activeRuns)).has(input.id);
        const state = yield* durableState.read;
        const history = state.runs.filter((run) => run.taskId === input.id);
        const cursor =
          input.before === undefined ? -1 : history.findIndex((run) => run.id === input.before);
        if (input.before !== undefined && cursor === -1)
          return yield* taskError("Run history changed. Reload the latest runs.", {
            taskId: input.id,
          });
        const start = cursor + 1;
        const page = history.slice(start, start + (input.limit ?? 20));
        const threadIds = new Set(
          page.flatMap((entry) => (entry.threadId === null ? [] : [entry.threadId])),
        );
        const projections = new Map(
          yield* Effect.forEach(threadIds, (threadId) =>
            threadManagement
              .getThreadRecords(threadId, ["runs", "messages", "runtimeRequests", "nodes"], {
                pendingRuntimeRequestControls: true,
                messageIds: page
                  .filter((entry) => entry.threadId === threadId)
                  .map((entry) => entry.messageId),
              })
              .pipe(
                // Keep the persisted run history accessible after its chat is removed.
                Effect.catchIf(
                  (cause) => isMissingThread(cause),
                  () => Effect.succeed(null),
                ),
                Effect.map((projection) => [threadId, projection] as const),
                Effect.mapError((cause) =>
                  taskError("This run could not be loaded. Try again.", {
                    taskId: input.id,
                    cause,
                  }),
                ),
              ),
          ),
        );
        // Open cards belong to a particular turn, even in a chat used by many schedules.
        // They are live state, never saved alongside the outcome.
        const open = new Map<CommandId, ScheduledTaskRunRecord["needs"]>();
        const refreshed = page.map((entry) => {
          if (entry.error === LEGACY_BOT_HOLD)
            return {
              ...entry,
              dispatchStatus: "dispatched" as const,
              error: null,
              heldByBot: true as const,
            };
          if (entry.heldByBot) return entry;
          if (entry.threadId === null) return entry;
          const projection = projections.get(entry.threadId);
          // A steer shares another prompt's run and can move to a follow-up if declined.
          const assigned = projection?.messages?.find(
            (message) => message.id === entry.messageId,
          )?.runId;
          const run = projection?.runs.find((candidate) =>
            assigned != null
              ? candidate.id === assigned
              : candidate.userMessageId === entry.messageId || candidate.id === entry.runId,
          );
          if (projection == null || run === undefined) return entry;
          // A turn that a retry or a restart carries on ends with its last run.
          const last = ThreadManagementService.latestContinuation(projection.runs, run);
          if (projection.runtimeRequests?.length) {
            const needs = pendingTaskNeeds({
              runtimeRequests: projection.runtimeRequests.filter((request) =>
                projection.nodes.some(
                  (node) => node.id === request.nodeId && node.runId === last.id,
                ),
              ),
            });
            if (needs) open.set(entry.id, needs);
          }
          const finishedAt = last.completedAt === null ? null : iso(last.completedAt);
          return entry.runId === run.id &&
            entry.runStatus === last.status &&
            entry.finishedAt === finishedAt
            ? entry
            : { ...entry, runId: run.id, runStatus: last.status, finishedAt };
        });
        if (page.some((entry, index) => entry !== refreshed[index])) {
          const updates = new Map(refreshed.map((run) => [run.id, run]));
          const originals = new Map(page.map((run) => [run.id, run]));
          // Only a copy of what the chats say: the history can be read without it.
          yield* durableState
            .update((current) => ({
              ...current,
              runs: current.runs.map((run) =>
                run === originals.get(run.id) ? (updates.get(run.id) ?? run) : run,
              ),
            }))
            .pipe(Effect.ignore({ log: "Warn" }));
        }
        return {
          // Keep the stored chat identity for history, but only offer a link while it opens.
          runs: refreshed.map((stored) => {
            // A disk that filled up in the middle of a run kept its end from being saved.
            const run =
              stored.dispatchStatus !== "dispatching" || sending
                ? stored
                : stored.runId !== null
                  ? { ...stored, dispatchStatus: "dispatched" as const }
                  : {
                      ...stored,
                      dispatchStatus: "interrupted" as const,
                      error: "The end of this run could not be saved.",
                    };
            if (run.threadId === null) return run;
            const projection = projections.get(run.threadId);
            if (projection == null || projection.thread?.deletedAt != null)
              return { ...run, threadId: null };
            const needs = open.get(run.id);
            if (needs) return { ...run, needs };
            if (
              run.runStatus === "cancelled" &&
              projection.runs.some(
                (candidate) =>
                  candidate.userMessageId === run.messageId && candidate.retainQueuedMessage,
              )
            )
              return { ...run, retainQueuedMessage: true as const };
            return run;
          }),
          nextCursor: start + page.length < history.length ? (page.at(-1)?.id ?? null) : null,
        };
      });

    const previewWebhook: ScheduledTaskService["Service"]["previewWebhook"] = (input) =>
      Effect.gen(function* () {
        const task = yield* findTask(input.id);
        if (task?.schedule.type !== "webhook")
          return yield* taskError("This webhook is gone. It may have been deleted.", {
            taskId: input.id,
          });
        const requireEncryption = (yield* devices.requireState) !== "off";
        const unsignedMode: WebhookUnsignedPartsMode =
          requireEncryption && task.schedule.signature !== null
            ? task.schedule.showUnsignedRequestParts
              ? "mark"
              : "strip"
            : "allow";
        const rendered = previewWebhookPrompt(
          input.template ?? task.prompt,
          {
            ...input,
            headers: Object.fromEntries(
              Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value]),
            ),
          },
          WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
          unsignedMode,
        );
        return {
          prompt: rendered.prompt,
          missing: rendered.missing,
          characterCount: rendered.characterCount,
          tooLong: rendered.trimmedCharacterCount > PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          truncated: rendered.truncated,
        };
      });

    yield* localNow.pipe(Effect.flatMap((now) => pruneExpiredClaims(now, true)));
    // A full disk must not keep the server, and every chat with it, from starting.
    yield* durableState
      .update((state) =>
        state.runs.some((run) => run.dispatchStatus === "dispatching")
          ? {
              ...state,
              runs: state.runs.map((run) =>
                run.dispatchStatus === "dispatching"
                  ? {
                      ...run,
                      dispatchStatus: "interrupted" as const,
                      error: "Dispatch was interrupted by a server restart.",
                    }
                  : run,
              ),
            }
          : state,
      )
      .pipe(Effect.ignore({ log: "Warn" }));
    // Link moves seal the source and pause its schedules in one transaction.
    // Refresh open lists after commit, and repair moves sealed by older servers.
    if (Object.hasOwn(threadManagement, "streamDomainEventsFiltered"))
      yield* ThreadManagementService.streamDomainEventsFiltered(threadManagement, {
        eventTypes: ["thread.archived"],
        filter: (event) =>
          event.type === "thread.archived" && event.payload.movedTo?.linkId !== undefined,
      }).pipe(
        Stream.runForEach(() => notifyChanged.pipe(Effect.ignore({ log: "Warn" }))),
        Effect.ignore({ log: "Warn" }),
        Effect.forkScoped({ startImmediately: true }),
      );
    yield* Effect.gen(function* () {
      const paused = yield* sql`
        UPDATE scheduled_tasks
        SET enabled = 0, next_run_at = NULL, updated_at = ${iso(yield* localNow)}
        WHERE enabled = 1 AND thread_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS t
          WHERE t.thread_id = scheduled_tasks.thread_id AND t.archived_at IS NOT NULL
            AND json_extract(t.payload_json, '$.movedTo.linkId') IS NOT NULL
        )
        RETURNING task_id
      `;
      if (paused.length > 0) yield* notifyChanged;
    }).pipe(Effect.ignore({ log: "Warn" }));
    // Pause and delete commit before their background withdrawal. Finish any that a
    // crash cut, before the server resumes queues. Only clock-fired repeats qualify.
    yield* Effect.gen(function* () {
      const missed = yield* sql<{ task_id: ScheduledTaskId; thread_id: ThreadId; run_id: RunId }>`
        SELECT json_extract(message.payload_json, '$.scheduledTaskId') AS task_id,
               run.thread_id, run.run_id
        FROM orchestration_v2_projection_runs AS run
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        CROSS JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = run.thread_id
        CROSS JOIN orchestration_v2_projection_messages AS message
          ON message.message_id = CASE WHEN json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.userMessageId') END
          AND message.thread_id = run.thread_id
        WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND run.status = 'queued'
          AND thread.archived_at IS NULL
          AND thread.deleted_at IS NULL
          AND message.message_id GLOB ${`${SCHEDULE_MESSAGE_PREFIX}*${SCHEDULED_SUFFIX}`}
          AND CASE WHEN json_valid(message.payload_json) THEN
            json_extract(message.payload_json, '$.scheduledTaskId') IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM scheduled_tasks AS task
              WHERE task.task_id = json_extract(message.payload_json, '$.scheduledTaskId')
                AND task.enabled = 1
            )
          END
      `;
      for (const row of missed) yield* withdrawRun(row.task_id, row.thread_id, row.run_id);
    }).pipe(Effect.ignore({ log: "Warn" }));
    // Older versions could leave a task on without its next run, which never comes due.
    yield* Effect.gen(function* () {
      const rows = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NULL AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      const now = yield* localNow;
      for (const row of rows) {
        const task = yield* Effect.option(decodeRow(row));
        if (Option.isNone(task)) continue;
        // Webhook tasks and used one-time tasks have none, and a one-time task is not sent late.
        const usedOnce = task.value.schedule.type === "once" && (yield* completedOnce(task.value));
        const next = usedOnce ? null : nextRunAt(task.value, now);
        if (next === null || next <= iso(now)) continue;
        yield* sql`
          UPDATE scheduled_tasks
          SET next_run_at = ${next}
          WHERE task_id = ${row.task_id}
            AND enabled = 1
            AND next_run_at IS NULL
            AND last_run_status <> 'running'
        `;
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restore missing schedule task runs", { cause }),
      ),
    );
    yield* scheduler.register(
      "scheduled-tasks",
      recoverDeliveries.pipe(Effect.andThen(runDueTasks())),
    );
    return ScheduledTaskService.of({
      useAutoModel: (pick) => Ref.set(pickForNewChat, pick),
      list,
      listRuns,
      previewWebhook,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
