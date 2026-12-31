import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import {
  CommandId,
  MessageId,
  RunId,
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2Run,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

/** 24-hour "HH:MM" wall-clock time. Mirrors `parseTimeOfDay` on the server. */
const TimeOfDay = TrimmedNonEmptyString.check(
  Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/, { expected: "a 24-hour time such as 09:30" }),
).annotate({ description: "Local HH:MM, e.g. 09:30." });

export const MIN_SCHEDULED_TASK_INTERVAL_MS = 60_000;

const ScheduledTaskIntervalMs = Schema.Int.check(Schema.isGreaterThan(0)).annotate({
  description: "Positive interval in milliseconds.",
});

const Weekdays = Schema.optional(
  Schema.Array(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })).annotate({
      description: "0=Sunday through 6=Saturday.",
    }),
  ).annotate({
    description: "Omit for daily.",
  }),
);

const isTimeOfDay = Schema.is(TimeOfDay);
const IntervalLimits = {
  weekdays: Weekdays,
  hours: Schema.optional(
    Schema.NullOr(
      Schema.String.check(
        Schema.makeFilter(
          (value) => {
            const start = value.slice(0, 5);
            const end = value.slice(6);
            return (
              value.length === 11 &&
              value[5] === "-" &&
              start !== end &&
              isTimeOfDay(start) &&
              isTimeOfDay(end)
            );
          },
          { expected: "two different times such as 09:00-17:00" },
        ),
      ),
    ),
  ).annotate({ description: "Local HH:MM-HH:MM, overnight allowed. Null clears." }),
};

const ScheduledTaskIntervalSchedule = Schema.Struct({
  type: Schema.Literal("interval").annotate({
    description: "Select interval scheduling.",
  }),
  ...IntervalLimits,
  everyMs: ScheduledTaskIntervalMs,
}).annotate({
  description: "Run repeatedly after a fixed number of milliseconds.",
});

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** One absolute instant, independent of the environment's local time zone. */
const ScheduledTaskOnceSchedule = Schema.Struct({
  type: Schema.Literal("once"),
  /** A newly persisted empty target prepares its chosen workspace on delivery. */
  prepareWorkspace: Schema.optional(Schema.Boolean),
  runAt: TrimmedNonEmptyString.check(
    Schema.isPattern(UTC_TIME, { expected: "a UTC time such as 2027-01-15T14:30:00Z" }),
    Schema.makeFilter(
      (value) => {
        const instant = DateTime.make(value);
        return (
          !UTC_TIME.test(value) ||
          (Option.isSome(instant) &&
            DateTime.formatIso(instant.value).slice(0, 19) === value.slice(0, 19))
        );
      },
      { expected: "a date that exists" },
    ),
  ).annotate({
    description: "UTC ISO time. If missed, deliver on reconnect.",
  }),
});

const ScheduledTaskFixedTimeSchedule = Schema.Struct({
  type: Schema.Literal("fixed_time").annotate({
    description: "Select a fixed local wall-clock time.",
  }),
  timeOfDay: TimeOfDay,
  runMissed: Schema.optional(Schema.Boolean).annotate({
    description: "fixed_time: catch up once (default false).",
  }),
  weekdays: Weekdays,
}).annotate({
  description: "Run at a fixed local wall-clock time on selected weekdays.",
});

const ScheduledTaskWebhookSignatureFields = {
  header: TrimmedNonEmptyString.annotate({
    description: "Signature header, e.g. x-hub-signature-256.",
  }),
  encoding: Schema.Literals(["hex", "base64"]).annotate({
    description: "HMAC-SHA256 encoding.",
  }),
  prefix: Schema.String.annotate({
    description: "Digest prefix, e.g. 'sha256=' or empty.",
  }),
};

/** HMAC-SHA256 over the raw request body. The secret is never part of the read model. */
export const ScheduledTaskWebhookSignature = Schema.Struct(
  ScheduledTaskWebhookSignatureFields,
).annotate({ description: "Optional HMAC-SHA256 signature check over the raw request body." });
export type ScheduledTaskWebhookSignature = typeof ScheduledTaskWebhookSignature.Type;

/** Matches how long the relay holds a request for an offline environment. */
export const MAX_WEBHOOK_DELIVERY_AGE_MINUTES = 24 * 60;

const WebhookMaxDeliveryAgeMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }),
).annotate({
  description:
    "Skip requests the relay held longer than this many minutes while the environment was offline. Null runs every request.",
});

const ScheduledTaskWebhookSchedule = Schema.Struct({
  type: Schema.Literal("webhook").annotate({
    description: "Run when the task's webhook URL receives a request.",
  }),
  signature: Schema.NullOr(ScheduledTaskWebhookSignature),
  // Optional so rows saved before this setting existed still decode.
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
  /** Pass unsigned headers, query, method and path into the prompt under required encryption (owner-only). */
  showUnsignedRequestParts: Schema.optional(Schema.Boolean),
}).annotate({
  description:
    "Run on each request to the task's webhook URL. The prompt may use {{body.path}}, {{headers.name}}, {{query.name}}, {{body}} and {{request}} placeholders.",
});

const ScheduledTaskUpsertWebhookBaseFields = {
  type: Schema.Literal("webhook").annotate({
    description: "Run when the task's webhook URL receives a request.",
  }),
  signature: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        ...ScheduledTaskWebhookSignatureFields,
        secret: Schema.optional(TrimmedNonEmptyString).annotate({
          description: "Shared signing secret. Omit to keep the stored secret.",
        }),
        secretRef: Schema.optional(SecretRef).annotate({
          description:
            "A secret the user entered through request_secret, used instead of secret. It is consumed by this save.",
        }),
      }),
    ),
  ).annotate({
    description: "Signature check; omit or null to accept requests by URL token only.",
  }),
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
};

const WEBHOOK_UPSERT_DESCRIPTION =
  "Run on each request to the task's webhook URL. The prompt may use {{body.path}}, {{headers.name}}, {{query.name}}, {{body}} and {{request}} placeholders.";

const ScheduledTaskUpsertWebhookSchedule = Schema.Struct({
  ...ScheduledTaskUpsertWebhookBaseFields,
  /** Pass unsigned headers, query, method and path into the prompt under required encryption (owner-only). */
  showUnsignedRequestParts: Schema.optional(Schema.Boolean),
}).annotate({ description: WEBHOOK_UPSERT_DESCRIPTION });

const ScheduledTaskMcpUpsertWebhookSchedule = Schema.Struct(
  ScheduledTaskUpsertWebhookBaseFields,
).annotate({ description: WEBHOOK_UPSERT_DESCRIPTION });

/**
 * Read model for persisted schedules. Keep accepting legacy sub-minute rows so
 * users can list, disable, edit, or delete them after the write minimum changes.
 */
export const ScheduledTaskSchedule = Schema.Union([
  ScheduledTaskIntervalSchedule,
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskWebhookSchedule,
]).annotate({
  description:
    "Structured trigger. Pass an object with type 'interval', 'fixed_time', 'once' or 'webhook'.",
});
export type ScheduledTaskSchedule = typeof ScheduledTaskSchedule.Type;

const ScheduledTaskUpsertIntervalSchedule = Schema.Struct({
  type: Schema.Literal("interval").annotate({
    description: "Select interval scheduling.",
  }),
  ...IntervalLimits,
  everyMs: ScheduledTaskIntervalMs.check(
    Schema.isGreaterThanOrEqualTo(MIN_SCHEDULED_TASK_INTERVAL_MS),
  ).annotate({
    description: "Interval in ms, minimum 60000.",
  }),
}).annotate({
  description: "Run repeatedly after a fixed number of milliseconds.",
});

/** Mutation model: newly created or updated interval schedules run at most once per minute. */
export const ScheduledTaskUpsertSchedule = Schema.Union([
  ScheduledTaskUpsertIntervalSchedule,
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskUpsertWebhookSchedule,
]).annotate({
  description:
    "Writable trigger. Pass an object with type 'interval', 'fixed_time', 'once' or 'webhook'.",
});
export type ScheduledTaskUpsertSchedule = typeof ScheduledTaskUpsertSchedule.Type;

/** MCP tool input schedule model: omits Mac-owner-only `showUnsignedRequestParts`. */
export const ScheduledTaskMcpUpsertSchedule = Schema.Union([
  ScheduledTaskUpsertIntervalSchedule,
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskMcpUpsertWebhookSchedule,
]);
export type ScheduledTaskMcpUpsertSchedule = typeof ScheduledTaskMcpUpsertSchedule.Type;

export const ScheduledTaskRunStatus = Schema.Literals(["never", "running", "succeeded", "failed"]);
export type ScheduledTaskRunStatus = typeof ScheduledTaskRunStatus.Type;

/** Where a webhook task receives requests. Present only on webhook tasks. */
export const ScheduledTaskWebhookEndpoint = Schema.Struct({
  /** Environment-relative path including the secret token; works on any origin that reaches the environment. */
  path: TrimmedNonEmptyString,
  /** Public T3 Connect URL, or null when the environment is not linked to T3 Connect. */
  url: Schema.NullOr(TrimmedNonEmptyString),
  hasSecret: Schema.Boolean,
});
export type ScheduledTaskWebhookEndpoint = typeof ScheduledTaskWebhookEndpoint.Type;

/** Runs in a row that find nothing new before the app asks whether to pause the schedule. */
export const QUIET_RUNS_BEFORE_PAUSE_QUESTION = 3;
export const SCHEDULE_PAUSE_QUESTION = `Found nothing new ${QUIET_RUNS_BEFORE_PAUSE_QUESTION} times in a row`;

/** The app asked whether to pause this schedule. Nothing pauses or waits until the user answers. */
export const SchedulePauseQuestion = Schema.Struct({
  /** Also the id of the notice in the chat, when the schedule runs in one. */
  id: TurnItemId,
  /** Answered with "Keep running": it is not asked again until the schedule is edited. */
  keepsRunning: Schema.optional(Schema.Boolean),
});
export type SchedulePauseQuestion = typeof SchedulePauseQuestion.Type;

/** `lastRunError` of a repeating schedule that turned itself off: its chat is gone for good. */
export const SCHEDULE_PAUSED_CHAT_DELETED = "Paused: its chat was deleted.";

export const ScheduledTask = Schema.Struct({
  id: ScheduledTaskId,
  /** Opaque server mark for the settings shown to the editor. Runs leave it alone. */
  editMark: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  /** An account picked by name; absent or false keeps new launches balanced. */
  accountPinned: Schema.optionalKey(Schema.Boolean),
  /** Auto picks the model when a run starts a chat; `modelSelection` is then its fallback. */
  autoModel: Schema.optionalKey(Schema.Boolean),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunError: Schema.NullOr(Schema.String),
  /** The bot accepted this routine for the note it gets on resume. */
  lastRunHeldByBot: Schema.optionalKey(Schema.Literal(true)),
  /** A fixed time that passed while the computer was off or asleep, until something runs again. */
  missedRunAt: Schema.optional(IsoDateTime),
  /** The chat the latest run started, for tasks that start one each time; it says how the run went. */
  lastRunThreadId: Schema.optional(ThreadId),
  /** Which run got the message, so later replies in the same chat don't count against it. */
  lastRunId: Schema.optionalKey(RunId),
  runCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  webhook: Schema.optional(ScheduledTaskWebhookEndpoint),
  pauseQuestion: Schema.optional(SchedulePauseQuestion),
});
export type ScheduledTask = typeof ScheduledTask.Type;

export const ScheduledTaskListInput = Schema.Struct({});
export type ScheduledTaskListInput = typeof ScheduledTaskListInput.Type;

export const ScheduledTaskListResult = Schema.Struct({
  // Trigger types grow over time; a client must not lose the whole list over
  // one task it cannot decode.
  tasks: ForwardCompatibleArray(ScheduledTask),
});
export type ScheduledTaskListResult = typeof ScheduledTaskListResult.Type;

export const ScheduledTaskUpsertInput = Schema.Struct({
  id: Schema.optional(ScheduledTaskId),
  requireExisting: Schema.optional(Schema.Boolean).annotate({
    description: "Reject the save if the task no longer exists, for edits from a client form.",
  }),
  /** Reject an edit if the task changed after the form built its save. */
  expectedEditMark: Schema.optional(TrimmedNonEmptyString),
  commandId: Schema.optional(CommandId),
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskUpsertSchedule,
  projectId: ProjectId,
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  /** An account picked by name; absent or false keeps new launches balanced. */
  accountPinned: Schema.optionalKey(Schema.Boolean),
  /**
   * Auto picks the model when a run starts a chat; `modelSelection` is then its fallback. Left
   * out, a saved task stays on Auto until its model changes: older clients do not send this.
   */
  autoModel: Schema.optionalKey(Schema.Boolean),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: Schema.optional(OrchestrationV2Actor),
  creationSource: Schema.optional(OrchestrationV2CreationSource),
});
export type ScheduledTaskUpsertInput = typeof ScheduledTaskUpsertInput.Type;

/** Partial update that flips only the enabled flag — never overwrites other fields. */
export const ScheduledTaskSetEnabledInput = Schema.Struct({
  id: ScheduledTaskId,
  enabled: Schema.Boolean,
  /** Answers this pause question: false pauses, true keeps running. The first answer stands. */
  pauseQuestionId: Schema.optional(TurnItemId),
});
export type ScheduledTaskSetEnabledInput = typeof ScheduledTaskSetEnabledInput.Type;

export const ScheduledTaskDeleteInput = Schema.Struct({
  id: ScheduledTaskId,
  expectedEditMark: Schema.optional(TrimmedNonEmptyString),
});
export type ScheduledTaskDeleteInput = typeof ScheduledTaskDeleteInput.Type;

export const ScheduledTaskRunNowInput = Schema.Struct({
  id: ScheduledTaskId,
  /** Names one press of Run now: sent again after a lost answer, it is not another run. */
  commandId: Schema.optionalKey(CommandId),
});
export type ScheduledTaskRunNowInput = typeof ScheduledTaskRunNowInput.Type;

export const ScheduledTaskRotateWebhookTokenInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskRotateWebhookTokenInput = typeof ScheduledTaskRotateWebhookTokenInput.Type;

export const ScheduledTaskWebhookDeliveryId = TrimmedNonEmptyString.pipe(
  Schema.brand("ScheduledTaskWebhookDeliveryId"),
);
export type ScheduledTaskWebhookDeliveryId = typeof ScheduledTaskWebhookDeliveryId.Type;

export const ScheduledTaskWebhookDeliveryOutcome = Schema.Literals([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);
export type ScheduledTaskWebhookDeliveryOutcome = typeof ScheduledTaskWebhookDeliveryOutcome.Type;

export const ScheduledTaskWebhookDeliverySummary = Schema.Struct({
  id: ScheduledTaskWebhookDeliveryId,
  taskId: ScheduledTaskId,
  receivedAt: IsoDateTime,
  method: TrimmedNonEmptyString,
  contentType: Schema.NullOr(Schema.String),
  bodyBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  outcome: ScheduledTaskWebhookDeliveryOutcome,
  /** True when a configured signature matched; false when none was configured. */
  signatureVerified: Schema.Boolean,
  /** Template placeholders that had no value in this request and rendered empty. */
  missingFields: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type ScheduledTaskWebhookDeliverySummary = typeof ScheduledTaskWebhookDeliverySummary.Type;

export const ScheduledTaskWebhookDelivery = Schema.Struct({
  ...ScheduledTaskWebhookDeliverySummary.fields,
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  /** Body as UTF-8 text, cut at the log limit; see bodyTruncated. */
  body: Schema.String,
  bodyTruncated: Schema.Boolean,
  renderedPrompt: Schema.NullOr(Schema.String),
});
export type ScheduledTaskWebhookDelivery = typeof ScheduledTaskWebhookDelivery.Type;

export const ScheduledTaskListWebhookDeliveriesInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskListWebhookDeliveriesInput =
  typeof ScheduledTaskListWebhookDeliveriesInput.Type;

export const ScheduledTaskListWebhookDeliveriesResult = Schema.Struct({
  deliveries: Schema.Array(ScheduledTaskWebhookDeliverySummary),
});
export type ScheduledTaskListWebhookDeliveriesResult =
  typeof ScheduledTaskListWebhookDeliveriesResult.Type;

export const ScheduledTaskGetWebhookDeliveryInput = Schema.Struct({
  id: ScheduledTaskId,
  deliveryId: ScheduledTaskWebhookDeliveryId,
});
export type ScheduledTaskGetWebhookDeliveryInput = typeof ScheduledTaskGetWebhookDeliveryInput.Type;

export const ScheduledTaskGetWebhookDeliveryResult = Schema.Struct({
  delivery: ScheduledTaskWebhookDelivery,
});
export type ScheduledTaskGetWebhookDeliveryResult =
  typeof ScheduledTaskGetWebhookDeliveryResult.Type;

export const ScheduledTaskMutationResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskMutationResult = typeof ScheduledTaskMutationResult.Type;

export const ScheduledTaskDeleteResult = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteResult = typeof ScheduledTaskDeleteResult.Type;

export const ScheduledTaskRunNowResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskRunNowResult = typeof ScheduledTaskRunNowResult.Type;

export class ScheduledTaskError extends Schema.TaggedError<ScheduledTaskError>()(
  "ScheduledTaskError",
  {
    message: Schema.String,
    taskId: Schema.optional(ScheduledTaskId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ScheduledTaskRunRecord = Schema.Struct({
  id: CommandId,
  taskId: ScheduledTaskId,
  projectId: ProjectId,
  scheduledAt: IsoDateTime,
  trigger: Schema.Literals(["scheduled", "manual", "webhook"]),
  dispatchStatus: Schema.Literals([
    "dispatching",
    "dispatched",
    "failed",
    "interrupted",
    "skipped",
  ]),
  dispatchedAt: Schema.NullOr(IsoDateTime),
  /** Delivered in the bot's batch of updates, with no separate agent turn. */
  heldByBot: Schema.optionalKey(Schema.Literal(true)),
  error: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  messageId: MessageId,
  runId: Schema.NullOr(RunId),
  runStatus: Schema.NullOr(OrchestrationV2Run.fields.status),
  /** A question can stay open after its agent has finished. */
  needs: Schema.optionalKey(Schema.Literals(["approval", "input"])),
  /** A cancelled queue entry that still has a message to open in the chat. */
  retainQueuedMessage: Schema.optionalKey(Schema.Literal(true)),
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type ScheduledTaskRunRecord = typeof ScheduledTaskRunRecord.Type;

export const ScheduledTaskListRunsInput = Schema.Struct({
  id: ScheduledTaskId,
  before: Schema.optional(CommandId),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type ScheduledTaskListRunsInput = typeof ScheduledTaskListRunsInput.Type;
export const ScheduledTaskListRunsResult = Schema.Struct({
  runs: Schema.Array(ScheduledTaskRunRecord),
  nextCursor: Schema.NullOr(CommandId),
});
export type ScheduledTaskListRunsResult = typeof ScheduledTaskListRunsResult.Type;

export const ScheduledTaskPreviewWebhookInput = Schema.Struct({
  id: ScheduledTaskId,
  template: Schema.optional(Schema.String.check(Schema.isMaxLength(131072))),
  method: Schema.String.check(Schema.isMaxLength(32)),
  path: Schema.String.check(Schema.isMaxLength(8192)),
  query: Schema.String.check(Schema.isMaxLength(16384)),
  headers: Schema.Record(
    Schema.String.check(Schema.isMaxLength(256)),
    Schema.String.check(Schema.isMaxLength(16384)),
  ).check(Schema.isMaxProperties(100)),
  bodyText: Schema.String.check(Schema.isMaxLength(1048576)),
});
export type ScheduledTaskPreviewWebhookInput = typeof ScheduledTaskPreviewWebhookInput.Type;
export const ScheduledTaskPreviewWebhookResult = Schema.Struct({
  prompt: Schema.String,
  missing: Schema.Array(Schema.String),
  characterCount: Schema.Int,
  tooLong: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type ScheduledTaskPreviewWebhookResult = typeof ScheduledTaskPreviewWebhookResult.Type;
