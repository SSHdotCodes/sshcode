import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "./chatAttachment.ts";
import { SubagentTaskKind } from "./subagentRankings.ts";
import { ApiKeyRequest } from "./apiKey.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  ContextTransferId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import {
  ScheduledTaskMcpUpsertSchedule,
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
} from "./scheduledTask.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { ThreadLinkedPullRequest } from "./threadPullRequest.ts";
import { OrchestrationSearchThreadsInput } from "./threadSearch.ts";
import { ThreadTitleRegeneration } from "./threadTitle.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2UsageLimitPause,
  OrchestrationV2RunStatus,
  OrchestrationV2SubagentSeen,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2UserInputQuestion,
} from "./orchestrationV2.ts";
import {
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ProviderOptionSelectionValue,
} from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

// Infer the schema before annotating its encoded side, so branded input types stay intact.
const describeInput = <S extends Schema.Top>(schema: S, description: string): S["Rebuild"] =>
  Schema.annotateEncoded<S>({ description })(schema);

const OrchestratorMcpPrompt = TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
  description: "Complete task or message text for the target agent.",
});
const OrchestratorMcpTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
  description: "Optional concise display title.",
});
// MCP publishes the encoded side of these transforming string schemas.
const OrchestratorMcpClientRequestId = describeInput(
  TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  "Retry key.",
);

/**
 * OpenCode 1.15 has been observed serializing nested MCP union objects as JSON
 * strings. Keep the structured object as the documented form while accepting
 * that compatibility shape at the tool boundary and decoding it immediately.
 */
// `showUnsignedRequestParts` is Mac owner-only (A-E7b.4); keep it off the agent tool input schema.
const OrchestratorMcpScheduleFromJsonString = Schema.fromJsonString(
  ScheduledTaskMcpUpsertSchedule,
).annotate({
  description:
    "Compatibility-only JSON encoding of the schedule object. Prefer a structured object.",
});

const OrchestratorMcpSchedule = Schema.Union([
  ScheduledTaskMcpUpsertSchedule,
  OrchestratorMcpScheduleFromJsonString,
]).annotate({
  description: "Use the schedule object. Stringify only if required.",
});

/**
 * Shorthand `{ id: value }` record form for target model options. Unlike the
 * legacy-tolerant `ProviderOptionSelections` persistence schema, this decodes
 * strictly: a value that is not a string or boolean fails the request rather
 * than being silently dropped.
 */
const OrchestratorMcpTargetOptionsFromRecord = Schema.Record(
  Schema.String,
  ProviderOptionSelectionValue,
).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) =>
        Effect.succeed(Object.entries(record).map(([id, value]) => ({ id, value }))),
      encode: (selections: ReadonlyArray<ProviderOptionSelection>) =>
        Effect.succeed(
          Object.fromEntries(selections.map((selection) => [selection.id, selection.value])),
        ),
    }),
  ),
);

// Workflow provenance is client-only; agent tool schemas stay unchanged.
const McpCreationSource = Schema.Literals(["web", "mobile", "mcp", "provider", "server"]);

export const OrchestratorMcpTargetOptions = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  OrchestratorMcpTargetOptionsFromRecord,
]);
export type OrchestratorMcpTargetOptions = typeof OrchestratorMcpTargetOptions.Type;

export const OrchestratorMcpTarget = Schema.Struct({
  providerInstanceId: Schema.optional(
    describeInput(ProviderInstanceId, "Instance id from orchestrator_capabilities."),
  ),
  driverKind: Schema.optional(
    describeInput(ProviderDriverKind, "Prefer providerInstanceId when available."),
  ),
  model: Schema.optional(
    describeInput(
      TrimmedNonEmptyString,
      "Exact model id from orchestrator_capabilities (separate from providerInstanceId). Omit to inherit.",
    ),
  ),
  /**
   * Model option selections for the child (for example reasoning effort).
   * Accepts the canonical `[{ id, value }]` array or the shorthand
   * `{ id: value }` record; valid ids come from the option descriptors
   * advertised by orchestrator_capabilities. When omitted, options inherit
   * from the parent only on the same route. Configured personal effort or
   * a harness default takes precedence over inherited effort at turn start.
   */
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description: "Options from orchestrator_capabilities.",
    }),
  ),
  userNamedAccount: Schema.optional(
    Schema.Boolean.annotate({ description: "User named this exact account." }),
  ),
  userNamedModel: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Use only if the user named the exact model, including hidden, legacy, superseded or custom ids.",
    }),
  ),
});
export type OrchestratorMcpTarget = typeof OrchestratorMcpTarget.Type;

/** A subagent's target. `models` is advertised only where a router picks (withAutoTarget). */
export const OrchestratorMcpSubagentTarget = Schema.Struct({
  ...OrchestratorMcpTarget.fields,
  models: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200)))
      .check(Schema.isMaxLength(40))
      .annotate({ description: "Instead of model: Auto picks the best of these for the task." }),
  ),
});
export type OrchestratorMcpSubagentTarget = typeof OrchestratorMcpSubagentTarget.Type;

export const OrchestratorMcpRuntimeMode = Schema.Union([Schema.Literal("inherit"), RuntimeMode]);
export type OrchestratorMcpRuntimeMode = typeof OrchestratorMcpRuntimeMode.Type;

export const OrchestratorMcpInteractionMode = Schema.Union([
  Schema.Literal("inherit"),
  ProviderInteractionMode,
]);
export type OrchestratorMcpInteractionMode = typeof OrchestratorMcpInteractionMode.Type;

/** Wire input: a thread id or the short taskId of a child this thread owns. */
export const OrchestratorMcpThreadReference = TrimmedNonEmptyString;
export type OrchestratorMcpThreadReference = typeof OrchestratorMcpThreadReference.Type;

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const OrchestratorMcpDelegatedTaskStatus = Schema.Literals([
  "queued",
  "held",
  "starting",
  "running",
  "waiting",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpDelegatedTaskStatus = typeof OrchestratorMcpDelegatedTaskStatus.Type;

export const OrchestratorMcpTerminalDelegatedTaskStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpTerminalDelegatedTaskStatus =
  typeof OrchestratorMcpTerminalDelegatedTaskStatus.Type;

/** Flags ride on a subagent call the agent makes anyway, so flagging costs no extra step. */
export const OrchestratorMcpTaskGrades = Schema.Unknown.annotateKey({
  description: "Flag work that fell short of the brief: [{taskId,score:1-6,note}].",
});
export type OrchestratorMcpTaskGrades = typeof OrchestratorMcpTaskGrades.Type;

export const OrchestratorMcpGradesResult = Schema.Struct({
  saved: Schema.Number,
  skipped: Schema.Array(
    Schema.Struct({ taskId: Schema.optional(Schema.String), reason: Schema.String }),
  ),
});
export type OrchestratorMcpGradesResult = typeof OrchestratorMcpGradesResult.Type;

const attachmentPaths = Schema.optional(
  Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(4096)))
    .check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS))
    .annotate({
      description: "Workspace or attachments-directory files. 50 MiB total.",
    }),
);

export const OrchestratorMcpDelegateTaskInput = Schema.Struct({
  task: describeInput(
    OrchestratorMcpPrompt,
    "Self-contained subagent brief (goal, files/base, constraints, verification).",
  ),
  attachmentPaths,
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([
      OrchestratorMcpSubagentTarget,
      Schema.fromJsonString(OrchestratorMcpSubagentTarget),
    ]),
  ),
  /** Advertised only where a router picks (withAutoTarget). */
  modelReason: Schema.optional(
    describeInput(
      TrimmedNonEmptyString,
      "With a model you name yourself: what Auto can't know, e.g. the user asked for it.",
    ),
  ),
  title: Schema.optional(OrchestratorMcpTitle),
  role: Schema.optional(
    OrchestratorMcpTaskRole.annotate({
      description: "Task kind: implementation, research, review, design, test, or general.",
    }),
  ),
  isolation: Schema.optional(
    Schema.Literals(["shared", "worktree"]).annotate({
      description: "Default shared. Worktree runs setup; outside Git it needs repositoryPath.",
    }),
  ),
  teamBoard: Schema.optional(
    describeInput(Schema.Boolean, "Default on if shared except research/review. Worktrees opt in."),
  ),
  withEdits: Schema.optional(
    describeInput(Schema.Boolean, "Include edits in a worktree subagent. Default false."),
  ),
  repositoryPath: Schema.optional(
    describeInput(
      TrimmedNonEmptyString,
      "Absolute checkout path to use or copy. Defaults to parent's.",
    ),
  ),
  mode: Schema.optional(
    Schema.Literals(["async", "wait"]).annotate({
      description: "Defaults to async. Wait only if needed now.",
    }),
  ),
  timeoutMs: Schema.optional(Schema.Number).annotate({
    description: "Default 4 min. Timeout does not cancel the child.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({
      description:
        "Default inherit; override only for user-requested supervision (approval modes pause in the subagent chat; modes above yours fail; state read-only limits in brief).",
    }),
  ),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  grades: Schema.optionalKey(OrchestratorMcpTaskGrades),
});
export type OrchestratorMcpDelegateTaskInput = typeof OrchestratorMcpDelegateTaskInput.Type;

export const OrchestratorMcpCouncilInput = Schema.Struct({
  question: describeInput(
    OrchestratorMcpPrompt,
    "The decision or question, self-contained: members see only this and context.",
  ),
  context: Schema.optional(
    describeInput(
      OrchestratorMcpPrompt,
      "What members need to know: constraints, options considered, relevant files (they can read the checkout).",
    ),
  ),
  members: Schema.Array(
    Schema.Struct({
      /** Left out only for `model: "auto"`. */
      providerInstanceId: Schema.optional(ProviderInstanceId),
      model: TrimmedNonEmptyString,
    }),
  )
    .check(Schema.isMinLength(2), Schema.isMaxLength(4))
    .annotate({
      description:
        "2-4 current strongest models from orchestrator_capabilities, ideally different providers. Honor the user's model choices.",
    }),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 60 * 60 * 1_000 })),
  ).annotate({
    description:
      "How long to wait for all answers. Default 15 minutes; later answers wake you when they finish.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpCouncilInput = typeof OrchestratorMcpCouncilInput.Type;

export const OrchestratorMcpDelegateTaskResult = Schema.Struct({
  grades: Schema.optional(OrchestratorMcpGradesResult),
  childThreadLink: Schema.optional(Schema.String),
  /** Stable short handle. Canonical ids remain valid inputs. */
  taskId: NodeId,
  status: OrchestratorMcpDelegatedTaskStatus,
  workState: Schema.Literals(["working", "paused", "waiting_for_children", "result_available"]),
  usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
  /** Present (true) only while later child runs are pending. */
  hasPendingChildRuns: Schema.optionalKey(Schema.Literal(true)),
  /** Omitted while it is the task's current run or there is none. */
  latestTerminalRunId: Schema.optional(RunId),
  /** Omitted until a later run of the child ends. */
  latestTerminalStatus: Schema.optionalKey(OrchestratorMcpTerminalDelegatedTaskStatus),
  /** Omitted while it would repeat summary or there is none. */
  latestTerminalSummary: Schema.optionalKey(Schema.String),
  /** Omitted while it is resultContextTransferId or there is none. */
  latestTerminalResultContextTransferId: Schema.optional(ContextTransferId),
  providerInstanceId: ProviderInstanceId,
  /** Omitted while no model is recorded yet. */
  model: Schema.optionalKey(Schema.String),
  /** The original run's result text; omitted until it produces one. */
  summary: Schema.optionalKey(Schema.String),
  /** More original result text at this UTF-16 offset; pass it to task_status. */
  nextSummaryOffset: Schema.optionalKey(NonNegativeInt),
  seen: Schema.optional(OrchestrationV2SubagentSeen),
  failure: Schema.optional(
    // An agent reads the message and the code only where summary does not already say them.
    Schema.Struct({
      ...OrchestrationV2ProviderFailure.fields,
      message: Schema.optionalKey(OrchestrationV2ProviderFailure.fields.message),
      code: Schema.optionalKey(OrchestrationV2ProviderFailure.fields.code),
      retryable: Schema.optionalKey(OrchestrationV2ProviderFailure.fields.retryable),
    }).annotate({
      description:
        "Structured provider failure for a failed task, when available. retryable indicates a transient provider failure; the task is still incomplete.",
    }),
  ),
  /** Omitted until the original run's result can transfer context. */
  resultContextTransferId: Schema.optionalKey(ContextTransferId),
  pendingRequests: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: RuntimeRequestId,
        kind: Schema.String,
        label: Schema.String.check(Schema.isMaxLength(80)),
        questions: Schema.optionalKey(Schema.Array(OrchestrationV2UserInputQuestion)),
        threadId: Schema.optionalKey(ThreadId),
      }),
    ),
  ).annotate({
    description: "For a direct child, use taskId as threadId in t3_pending_request_*.",
  }),
  /** Present (true) only while a blocking question waits. */
  hasPendingQuestion: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "Blocking question ends mode=wait. Read/respond to user_input with t3_pending_request_* and its id/threadId; completion still wakes this thread.",
  }),
  /** A worktree child's own checkout and recorded branch, for reviewing and merging its commits. */
  worktree: Schema.optional(
    Schema.Struct({ path: Schema.String, branch: Schema.NullOr(Schema.String) }),
  ),
  /** How the request was adjusted to run (for example, no worktree), or that a repeat check found no change. */
  notice: Schema.optional(Schema.String),
  /** Present (true) only on the call whose wait elapsed. */
  waitTimedOut: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "The timeout does not cancel the child. Snapshot task_status reads omit it and use status for liveness.",
  }),
});
export type OrchestratorMcpDelegateTaskResult = typeof OrchestratorMcpDelegateTaskResult.Type;

export const OrchestratorMcpCouncilResult = Schema.Struct({
  answers: Schema.Array(
    Schema.Struct({
      providerInstanceId: Schema.NullOr(Schema.String),
      model: Schema.NullOr(Schema.String),
      taskId: Schema.NullOr(NodeId),
      status: Schema.String,
      answer: Schema.NullOr(Schema.String),
      /** More of a long answer at this offset; pass it to task_status as summaryOffset. */
      nextSummaryOffset: Schema.optionalKey(NonNegativeInt),
      waitTimedOut: Schema.Boolean,
      /** What the member waits for a reply to. */
      pendingRequests: OrchestratorMcpDelegateTaskResult.fields.pendingRequests,
      error: Schema.optional(Schema.String),
    }),
  ),
  note: Schema.String,
});
export type OrchestratorMcpCouncilResult = typeof OrchestratorMcpCouncilResult.Type;

export const OrchestratorMcpTaskStatusInput = Schema.Struct({
  /** Required unless `team` asks for every direct child instead. */
  taskId: Schema.optionalKey(
    describeInput(
      NodeId,
      "Task handle, full taskId, or unique clientRequestId from this parent thread.",
    ),
  ),
  /** UTF-16 offset into the published summary, as supplied in a clipped wake. */
  summaryOffset: Schema.optionalKey(NonNegativeInt),
  waitForChangeMs: Schema.optionalKey(
    describeInput(NonNegativeInt, "Wait for a status change for up to 25 seconds."),
  ),
  team: Schema.optionalKey(
    describeInput(
      Schema.Union([Schema.Boolean, NonNegativeInt]),
      "Instead of taskId: true lists your direct children, all open ones first; pass nextCursor for more.",
    ),
  ),
  grades: Schema.optionalKey(OrchestratorMcpTaskGrades),
});
export type OrchestratorMcpTaskStatusInput = typeof OrchestratorMcpTaskStatusInput.Type;

/**
 * One direct child in a `task_status` team page, from records this computer already holds.
 * It never carries whole briefs, results or messages; `task_status({taskId})` reads those.
 */
export const OrchestratorMcpTaskTeamEntry = Schema.Struct({
  taskId: NodeId,
  /** What the child was started for, in a few words; absent only on an untitled record. */
  title: Schema.optionalKey(Schema.String),
  /** The recorded state; `unknown` when no record says what the child is doing. */
  status: Schema.Literals([
    "queued",
    "running",
    "waiting",
    "paused",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
    "unknown",
  ]),
  /** Omitted while no model is recorded yet. */
  model: Schema.optionalKey(Schema.String),
  /** Omitted for a child on this computer, as in t3_thread_list. */
  computer: Schema.optionalKey(Schema.Literals(["Mac", "Remote", "unknown"])),
  /** Time in the current state, such as "45s", "12m", "3h" or "2d". */
  age: Schema.String,
  usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
  /** Present (true) only while a question or approval waits for an answer. */
  needsInput: Schema.optionalKey(Schema.Literal(true)),
  /** Present (true) once a result is ready for task_status({taskId}). */
  hasResult: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestratorMcpTaskTeamEntry = typeof OrchestratorMcpTaskTeamEntry.Type;

export const OrchestratorMcpTaskTeamResult = Schema.Struct({
  tasks: Schema.Array(OrchestratorMcpTaskTeamEntry),
  total: NonNegativeInt,
  /** Present only while more children remain; pass it back as `team`. */
  nextCursor: Schema.optionalKey(NonNegativeInt),
  grades: Schema.optional(OrchestratorMcpGradesResult),
});
export type OrchestratorMcpTaskTeamResult = typeof OrchestratorMcpTaskTeamResult.Type;

export const OrchestratorMcpTaskCancelInput = Schema.Struct({
  taskId: describeInput(
    NodeId,
    "Task handle, full taskId, or unique clientRequestId from this parent thread.",
  ),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpTaskCancelInput = typeof OrchestratorMcpTaskCancelInput.Type;

export const OrchestratorMcpTaskCancelResult = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals(["cancel_requested", "completed", "failed", "cancelled", "interrupted"]),
});
export type OrchestratorMcpTaskCancelResult = typeof OrchestratorMcpTaskCancelResult.Type;

export const OrchestratorMcpMergeTaskInput = Schema.Struct({
  taskId: Schema.Union([NodeId, Schema.Array(NodeId)]),
  message: Schema.optional(Schema.String),
});
export type OrchestratorMcpMergeTaskInput = typeof OrchestratorMcpMergeTaskInput.Type;

export const OrchestratorMcpMergeTaskResult = Schema.Struct({ text: Schema.String });
export type OrchestratorMcpMergeTaskResult = typeof OrchestratorMcpMergeTaskResult.Type;

export const OrchestratorMcpCreateThreadRequest = Schema.Struct({
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  target: Schema.optional(OrchestratorMcpTarget),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});
export type OrchestratorMcpCreateThreadRequest = typeof OrchestratorMcpCreateThreadRequest.Type;

export const OrchestratorMcpCreateThreadsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  threads: Schema.Array(OrchestratorMcpCreateThreadRequest).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpCreateThreadsInput = typeof OrchestratorMcpCreateThreadsInput.Type;

export const OrchestratorMcpCreatedThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  Schema.Literal("preparing"),
  OrchestratorMcpDelegatedTaskStatus,
  Schema.Literal("rolled_back"),
]);
export type OrchestratorMcpCreatedThreadStatus = typeof OrchestratorMcpCreatedThreadStatus.Type;

export const OrchestratorMcpCreatedThread = Schema.Struct({
  startup: Schema.Literals(["started", "still starting", "failed"]),
  error: Schema.optional(Schema.String),
  notice: Schema.optional(Schema.String),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpCreatedThreadStatus,
  title: Schema.String,
  createdBy: OrchestrationV2Actor,
  creationSource: McpCreationSource,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
});
export type OrchestratorMcpCreatedThread = typeof OrchestratorMcpCreatedThread.Type;

export const OrchestratorMcpCreateThreadsResult = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreatedThread),
});
export type OrchestratorMcpCreateThreadsResult = typeof OrchestratorMcpCreateThreadsResult.Type;

export const OrchestratorMcpThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestratorMcpThreadStatus = typeof OrchestratorMcpThreadStatus.Type;

const OrchestratorMcpProjectTarget = Schema.optional(
  ProjectId.annotate({
    description: "Defaults to this thread's project. Required outside a thread.",
  }),
);

// Codex hides `minimum` and `maximum` from the model, so a value above the maximum clamps on
// decode instead of failing the call; pagination returns the rest. Values below 1 still fail:
// 0 asks for nothing, and answering it with one item would be a different request.
export const clampedPositiveInt = (maximum: number) =>
  PositiveInt.pipe(
    Schema.decodeTo(
      PositiveInt.check(Schema.isLessThanOrEqualTo(maximum)),
      SchemaTransformation.transform({
        decode: (value) => Math.min(value, maximum),
        encode: (value) => value,
      }),
    ),
  );

export const OrchestratorMcpThreadListInput = Schema.Struct({
  projectId: OrchestratorMcpProjectTarget,
  statuses: Schema.optional(
    Schema.Array(OrchestratorMcpThreadStatus).check(Schema.isMaxLength(10)),
  ),
  titleContains: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  settled: Schema.optional(Schema.Boolean),
  snoozed: Schema.optional(Schema.Boolean),
  includeSubagents: Schema.optional(Schema.Boolean),
  includeDetails: Schema.optional(Schema.Boolean).annotate({
    description: "Add permission modes, creation metadata and item counts.",
  }),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
});
export type OrchestratorMcpThreadListInput = typeof OrchestratorMcpThreadListInput.Type;

const ThreadBackgroundFields = {
  blockedOnThreadWait: Schema.optional(Schema.Boolean).annotate({
    description: "Waiting on threads.",
  }),
  pendingBackgroundTasks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        taskId: TrimmedNonEmptyString,
        kind: Schema.Literals(["subagent", "command", "monitor", "background_task"]),
        description: Schema.optional(TrimmedNonEmptyString),
        childThreadId: Schema.optional(ThreadId),
        status: Schema.optional(Schema.Literal("paused")),
        usageLimitPause: Schema.optional(OrchestrationV2UsageLimitPause),
      }),
    ),
  ).annotate({ description: "Open background work." }),
};

/** A list row; fields with no value are left out, and t3_thread_read has the rest. */
export const OrchestratorMcpThreadListItem = Schema.Struct({
  ...ThreadBackgroundFields,
  /** The handle of the caller's own subagent, which every tool takes in place of threadId. */
  taskId: Schema.optionalKey(NodeId),
  threadId: ThreadId,
  title: Schema.String,
  createdBy: OrchestrationV2Actor,
  creationSource: Schema.optionalKey(McpCreationSource),
  status: OrchestratorMcpThreadStatus,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  linkedPullRequest: Schema.optional(ThreadLinkedPullRequest),
  settled: Schema.Boolean,
  settledAt: Schema.optional(IsoDateTime),
  snoozed: Schema.Boolean,
  /** When a snoozed thread wakes. */
  snoozedUntil: Schema.optional(IsoDateTime),
  /** Present only for a pinned thread. */
  pinned: Schema.optional(Schema.Boolean),
  parentThreadId: Schema.optional(ThreadId),
  relationshipToParent: Schema.optional(Schema.Literals(["fork", "subagent"])),
  itemCount: Schema.optionalKey(NonNegativeInt),
  createdAt: Schema.optionalKey(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadListItem = typeof OrchestratorMcpThreadListItem.Type;

export const OrchestratorMcpThreadListResult = Schema.Struct({
  projectId: ProjectId,
  /** The calling thread, or null when the caller is not a SSHCode thread. */
  currentThreadId: Schema.NullOr(ThreadId),
  threads: Schema.Array(OrchestratorMcpThreadListItem),
  nextCursor: Schema.NullOr(NonNegativeInt),
  total: NonNegativeInt,
  /** Chats on other computers linked to the calling chat; `threadId` is what a send takes. */
  linkedChats: Schema.optionalKey(
    Schema.Array(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
  ),
});
export type OrchestratorMcpThreadListResult = typeof OrchestratorMcpThreadListResult.Type;

export const OrchestratorMcpThreadReadInput = Schema.Struct({
  threadId: OrchestratorMcpThreadReference,
  itemId: Schema.optional(TurnItemId),
  textOffset: Schema.optional(NonNegativeInt),
  view: Schema.optional(Schema.Literals(["messages", "activity", "user"])),
  afterPosition: Schema.optional(NonNegativeInt),
  /** Read the latest items in position order; beforePosition continues backwards. */
  fromEnd: Schema.optional(Schema.Boolean),
  beforePosition: Schema.optional(NonNegativeInt),
  /** Case-insensitive, all-words search, returning matches newest first. */
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
  /** 0 leaves runs out. */
  runLimit: Schema.optional(NonNegativeInt.check(Schema.isLessThanOrEqualTo(50))),
  maxCharsPerItem: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50_000))),
  includeDetails: Schema.optional(Schema.Boolean).annotate({
    description: "Add run and message ids, modes and defaults.",
  }),
});
export type OrchestratorMcpThreadReadInput = typeof OrchestratorMcpThreadReadInput.Type;

/**
 * Services, other computers and outside MCP clients always fill every required-looking field. A
 * chat's agent gets defaults and ids left out unless it asks for `includeDetails`, and only the
 * chat's status past the first page.
 */
export const OrchestratorMcpThreadDetail = Schema.Struct({
  ...ThreadBackgroundFields,
  threadId: ThreadId,
  projectId: Schema.optionalKey(ProjectId),
  title: Schema.String,
  createdBy: Schema.optionalKey(OrchestrationV2Actor),
  creationSource: Schema.optionalKey(McpCreationSource),
  status: OrchestratorMcpThreadStatus,
  /** Omitted until the thread has a run. */
  latestRunId: Schema.optionalKey(RunId),
  lastErrorClass: Schema.optionalKey(OrchestrationV2ProviderFailureClass),
  usageLimitResetAt: Schema.optionalKey(IsoDateTime),
  /** Omitted while no run is active. */
  activeRunId: Schema.optionalKey(RunId),
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(Schema.String),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  linkedPullRequest: Schema.optionalKey(ThreadLinkedPullRequest),
  titleRegeneration: Schema.optionalKey(ThreadTitleRegeneration),
  branch: Schema.optionalKey(Schema.String),
  worktreePath: Schema.optionalKey(Schema.String),
  parentThreadId: Schema.optionalKey(ThreadId),
  relationshipToParent: Schema.optionalKey(Schema.Literals(["fork", "subagent"])),
  runCount: Schema.optionalKey(NonNegativeInt),
  itemCount: Schema.optionalKey(NonNegativeInt),
  pendingRequestCount: Schema.optionalKey(NonNegativeInt),
  archived: Schema.optionalKey(Schema.Boolean),
  settled: Schema.optionalKey(Schema.Boolean),
  settledAt: Schema.optionalKey(IsoDateTime),
  snoozed: Schema.optionalKey(Schema.Boolean),
  /** When a snoozed thread wakes; omitted when it is not snoozed. */
  snoozedUntil: Schema.optionalKey(IsoDateTime),
  /** Present only for a pinned thread. */
  pinned: Schema.optional(Schema.Boolean),
  createdAt: Schema.optionalKey(IsoDateTime),
  updatedAt: Schema.optionalKey(IsoDateTime),
});
export type OrchestratorMcpThreadDetail = typeof OrchestratorMcpThreadDetail.Type;

export const OrchestratorMcpThreadRun = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  status: OrchestrationV2RunStatus,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  requestedAt: IsoDateTime,
  /** Omitted until the run starts. */
  startedAt: Schema.optionalKey(IsoDateTime),
  /** Omitted until the run ends. */
  completedAt: Schema.optionalKey(IsoDateTime),
});
export type OrchestratorMcpThreadRun = typeof OrchestratorMcpThreadRun.Type;

export const OrchestratorMcpThreadTimelineItem = Schema.Struct({
  position: NonNegativeInt,
  /** Omitted for an agent when local. */
  visibility: Schema.optionalKey(Schema.Literals(["local", "inherited", "synthetic"])),
  /** Omitted when the item belongs to the thread being read. */
  sourceThreadId: Schema.optionalKey(ThreadId),
  /** Omitted for an agent when the item is whole. */
  itemId: Schema.optionalKey(TurnItemId),
  subagentId: Schema.optional(NodeId),
  runId: Schema.optionalKey(RunId),
  messageId: Schema.optionalKey(MessageId),
  createdBy: Schema.optionalKey(OrchestrationV2Actor),
  creationSource: Schema.optionalKey(McpCreationSource),
  type: Schema.String,
  /** Omitted for an agent when completed. */
  status: Schema.optionalKey(OrchestrationV2TurnItemStatus),
  title: Schema.optionalKey(Schema.String),
  /** Omitted when the item has no text. */
  text: Schema.optionalKey(Schema.String),
  snippet: Schema.optional(Schema.String),
  /** Present (true) only while more text remains at nextTextOffset. */
  textTruncated: Schema.optionalKey(Schema.Literal(true)),
  nextTextOffset: Schema.optional(NonNegativeInt),
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadTimelineItem = typeof OrchestratorMcpThreadTimelineItem.Type;

export const OrchestratorMcpThreadReadResult = Schema.Struct({
  thread: OrchestratorMcpThreadDetail,
  recentRuns: Schema.optionalKey(Schema.Array(OrchestratorMcpThreadRun)),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  /** Exclusive backward cursor, also used to continue a bounded search. */
  prevPosition: Schema.optional(Schema.NullOr(NonNegativeInt)),
  search: Schema.optional(
    Schema.Struct({
      scannedItems: NonNegativeInt,
      scanLimitReached: Schema.Boolean,
      /** Null means the scan bound was reached before another match could be found. */
      hasMoreMatches: Schema.NullOr(Schema.Boolean),
    }),
  ),
});
export type OrchestratorMcpThreadReadResult = typeof OrchestratorMcpThreadReadResult.Type;

export const OrchestratorMcpThreadSearchInput = Schema.Struct({
  query: OrchestrationSearchThreadsInput.fields.query,
  projectId: Schema.optional(ProjectId),
  limit: Schema.optional(clampedPositiveInt(50)),
});
export type OrchestratorMcpThreadSearchInput = typeof OrchestratorMcpThreadSearchInput.Type;

/** One chat with the words of a search, and the message that says them best. */
export const OrchestratorMcpThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Present when part of the query matched the chat's model. */
  model: Schema.optionalKey(Schema.String),
  /** When the message was written, else the chat's last activity. */
  at: Schema.optionalKey(IsoDateTime),
  /**
   * `assistant` is the chat's own agent, `agent` another one that wrote into the chat. Omitted,
   * with itemId when only chat metadata matched. A short snippet can explain the match.
   */
  by: Schema.optionalKey(Schema.Literals(["user", "assistant", "agent", "system"])),
  snippet: Schema.optionalKey(Schema.String),
  /** The message, as t3_thread_read takes it. */
  itemId: Schema.optionalKey(TurnItemId),
  /** The caller's own chat, where its question is usually a hit itself. */
  thisChat: Schema.optionalKey(Schema.Literal(true)),
});

export const OrchestratorMcpThreadSearchResult = Schema.Struct({
  matches: Schema.Array(OrchestratorMcpThreadSearchMatch),
  more: Schema.optionalKey(Schema.Literal(true)),
  notice: Schema.optionalKey(Schema.String),
});
export type OrchestratorMcpThreadSearchResult = typeof OrchestratorMcpThreadSearchResult.Type;

export const OrchestratorMcpThreadSendInput = Schema.Struct({
  threadId: OrchestratorMcpThreadReference,
  message: OrchestratorMcpPrompt,
  attachmentPaths,
  mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  grades: Schema.optionalKey(OrchestratorMcpTaskGrades),
});
export type OrchestratorMcpThreadSendInput = typeof OrchestratorMcpThreadSendInput.Type;

export const OrchestratorMcpThreadSendResult = Schema.Struct({
  grades: Schema.optional(OrchestratorMcpGradesResult),
  /** Omitted for an agent, which named the chat. */
  threadId: Schema.optionalKey(ThreadId),
  /** Omitted for an agent: no tool takes it. */
  messageId: Schema.optionalKey(MessageId),
  /** Omitted when taskId names the run; null while `held` before the message has one. */
  runId: Schema.optionalKey(Schema.NullOr(RunId)),
  /** Short handle for a follow-up to an app-owned child; the previous task stays terminal. */
  taskId: Schema.optional(NodeId),
  status: Schema.NullOr(OrchestrationV2RunStatus),
  delivery: Schema.Literals(["started", "queued", "steered", "restarted", "held"]),
  notice: Schema.optionalKey(Schema.String),
});
export type OrchestratorMcpThreadSendResult = typeof OrchestratorMcpThreadSendResult.Type;

export const OrchestratorMcpThreadWaitInput = Schema.Struct({
  threadId: OrchestratorMcpThreadReference,
  runId: Schema.optional(RunId),
  timeoutMs: Schema.optional(Schema.Number),
});
export type OrchestratorMcpThreadWaitInput = typeof OrchestratorMcpThreadWaitInput.Type;

export const OrchestratorMcpThreadWaitResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpThreadStatus,
  timedOut: Schema.Boolean,
  notice: Schema.optional(Schema.String),
});
export type OrchestratorMcpThreadWaitResult = typeof OrchestratorMcpThreadWaitResult.Type;

export const OrchestratorMcpThreadInterruptInput = Schema.Struct({
  threadId: OrchestratorMcpThreadReference,
  runId: Schema.optional(RunId),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadInterruptInput = typeof OrchestratorMcpThreadInterruptInput.Type;

export const OrchestratorMcpThreadInterruptResult = Schema.Struct({
  notice: Schema.optional(Schema.String),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: Schema.Union([
    Schema.Literal("interrupt_requested"),
    Schema.Literal("no_active_run"),
    Schema.Literals(["completed", "failed", "cancelled", "interrupted", "rolled_back"]),
  ]),
});
export type OrchestratorMcpThreadInterruptResult = typeof OrchestratorMcpThreadInterruptResult.Type;

export const OrchestratorMcpCapabilitiesInput = Schema.Struct({
  /** Scope the evidence only. Keep catalog availability and the user's order intact. */
  taskKind: Schema.optional(SubagentTaskKind),
  /** Optional short task brief for an optional local model suggestion. */
  task: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  modelSearch: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
  includeOptions: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpCapabilitiesInput = typeof OrchestratorMcpCapabilitiesInput.Type;

export const OrchestratorMcpProviderCapability = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  /** Omitted for an agent when providerInstanceId starts with it. */
  driverKind: Schema.optionalKey(ProviderDriverKind),
  displayName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.optionalKey(Schema.NullOr(Schema.String)),
      /** Model options a target may select (for example reasoning effort). */
      options: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
      family: Schema.optional(Schema.String),
      yourRuns: Schema.optionalKey(Schema.String),
      /** Present (false) only for a model its provider says cannot read images. */
      images: Schema.optionalKey(Schema.Literal(false)),
      /** Present (true) only where a subagent on this model takes audio and video files as input. */
      audioVideo: Schema.optionalKey(Schema.Literal(true)),
      /** Native listening via attachmentPaths, without implying support for video. */
      audio: Schema.optionalKey(Schema.Literal(true)),
      /** Local-slot models: chats the model runs at once. */
      maxRunning: Schema.optionalKey(PositiveInt),
      /** Loaded local-slot models: of those, in use now. */
      inUse: Schema.optionalKey(NonNegativeInt),
      /** Loaded local-slot models: SSHCode chats waiting for a slot, when any are. */
      waiting: Schema.optionalKey(NonNegativeInt),
      /** Loaded local-slot models: requests the engine queued beyond its slots, when any are. */
      engineQueued: Schema.optionalKey(NonNegativeInt),
      /** Local-slot models: "runs N at once, M in use now", plus any waiting or queued. */
      slots: Schema.optionalKey(Schema.String),
      isLegacy: Schema.optional(Schema.Boolean),
      /** The newer version of this family/line, possibly on another provider instance. */
      supersededBy: Schema.optional(Schema.String),
      supersededByProviderInstanceId: Schema.optional(ProviderInstanceId),
      contextWindow: Schema.optionalKey(PositiveInt),
      /** The provider said this model is gone. */
      unavailable: Schema.optionalKey(Schema.String),
      recentFailure: Schema.optionalKey(Schema.String).annotate({
        description: "Recent consecutive failures.",
      }),
    }),
  ),
  /** All matching models, present only while more remain past `nextCursor`. */
  totalModels: Schema.optionalKey(NonNegativeInt),
  /** Cursor for the next page; omitted on the last one. */
  nextCursor: Schema.optionalKey(NonNegativeInt),
  /** Runtime modes the provider offers; omitted when it offers all, or for an agent its own. */
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  /** With a router pick: how much of the weekly limit this model's account has used. */
  weeklyUsedPercent: Schema.optionalKey(Schema.Number),
  /** Present (false) only when it cannot run a child task now; constraints or accountUnavailable say why. */
  canRunChildTask: Schema.optionalKey(Schema.Literal(false)),
  /** Why it cannot run a child task; omitted when nothing stops it. */
  constraints: Schema.optionalKey(Schema.Array(Schema.String)),
  /** All models on this instance share this account failure. Recheck, not guaranteed recovery. */
  accountUnavailable: Schema.optional(
    Schema.Struct({
      reason: Schema.String,
      recheckAt: Schema.optional(IsoDateTime),
    }),
  ),
  /** When to use this provider, for one that isn't an ordinary cloud provider. */
  note: Schema.optional(Schema.String),
  /** Present only when the provider trains on what it is sent, always or with an option on. */
  dataUse: Schema.optionalKey(Schema.String),
  /** Its latest run failed: a usage limit (until it resets) or a provider error. Pick another. */
  recentFailure: Schema.optional(Schema.String),
  /** Open incident on the provider's public status feed. */
  incident: Schema.optional(Schema.String),
  balance: Schema.optionalKey(Schema.String),
});
export type OrchestratorMcpProviderCapability = typeof OrchestratorMcpProviderCapability.Type;

export const OrchestratorMcpCapabilitiesResult = Schema.Struct({
  /** The calling thread, or null when the caller is not a SSHCode thread. */
  parentThreadId: Schema.NullOr(ThreadId),
  /** The calling thread's selection, or null when the caller is not a SSHCode thread. */
  inheritedProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  inheritedModel: Schema.NullOr(Schema.String),
  runtimeMode: RuntimeMode,
  /** Omitted for an agent in the default mode. */
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  providers: Schema.Array(OrchestratorMcpProviderCapability),
  /** For an agent: providers the user switched off, which are then left out of `providers`. */
  disabled: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  /** Optional compact one-line default subagent model pick when `task` is provided and a local routing hook is active. */
  routerPick: Schema.optionalKey(Schema.String),
  /** Present when `providers` holds only the pick and its backup. */
  more: Schema.optionalKey(Schema.String),
  features: Schema.optionalKey(
    Schema.Struct({
      appOwnedSubagents: Schema.Boolean,
      asyncPolling: Schema.Boolean,
      cancellation: Schema.Boolean,
      batchThreadCreation: Schema.Boolean,
      threadManagement: Schema.Boolean,
      incrementalThreadRead: Schema.Boolean,
      scheduledTasks: Schema.Boolean,
      maxBatchThreads: Schema.Number,
    }),
  ),
});
export type OrchestratorMcpCapabilitiesResult = typeof OrchestratorMcpCapabilitiesResult.Type;

export const OrchestratorMcpScheduleTaskInput = Schema.Struct({
  projectId: OrchestratorMcpProjectTarget,
  prompt: OrchestratorMcpPrompt.annotate({
    description: "Prompt executed on every scheduled run.",
  }),
  schedule: OrchestratorMcpSchedule,
  title: Schema.optional(OrchestratorMcpTitle),
  enabled: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
  /**
   * When true (the default), the scheduled task fires into the calling thread
   * on each run instead of launching a fresh thread. This is the recurring
   * "wake up in this thread" behaviour reserved for agent-created tasks.
   */
  bindToCurrentThread: Schema.optional(
    Schema.Boolean.annotate({
      description: "True (default) posts here. False opens a new chat per run.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpScheduleTaskInput = typeof OrchestratorMcpScheduleTaskInput.Type;

/** Create a task, or update one when scheduledTaskId is supplied. */
export const OrchestratorMcpSaveScheduledTaskInput = Schema.Struct({
  ...OrchestratorMcpScheduleTaskInput.fields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  prompt: Schema.optional(OrchestratorMcpPrompt),
  schedule: Schema.optional(OrchestratorMcpSchedule),
});
export type OrchestratorMcpSaveScheduledTaskInput =
  typeof OrchestratorMcpSaveScheduledTaskInput.Type;

export const SCHEDULED_TASK_HELD = "held until the bot resumes";
export const ScheduledTaskMcpRunStatus = Schema.Literals([
  ...ScheduledTaskRunStatus.literals,
  SCHEDULED_TASK_HELD,
]);

/** Summary of a scheduled task returned by the schedule/list/update tools. */
export const OrchestratorMcpScheduledTask = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  title: Schema.String,
  /** Full prompt, returned by list_scheduled_tasks filtered by scheduledTaskId. */
  prompt: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  projectId: ProjectId,
  boundThreadId: Schema.NullOr(ThreadId),
  schedule: ScheduledTaskSchedule,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskMcpRunStatus,
  /** Legacy field. New replies point to the owner-only task view. */
  webhookUrl: Schema.optional(Schema.String).annotate({
    description:
      "Older servers only. For new webhooks, the owner can copy the URL from the task on a direct connection. Never include the bearer URL in chat.",
  }),
  webhookSignature: Schema.optional(Schema.Literals(["none", "set"])).annotate({
    description: "Whether requests must carry a valid signature.",
  }),
  /** Template and signature mechanics, delivered only with webhook tasks. */
  webhookSetup: Schema.optional(Schema.String),
});
export type OrchestratorMcpScheduledTask = typeof OrchestratorMcpScheduledTask.Type;

export const OrchestratorMcpScheduleTaskResult = OrchestratorMcpScheduledTask;
export type OrchestratorMcpScheduleTaskResult = typeof OrchestratorMcpScheduleTaskResult.Type;

export const OrchestratorMcpListScheduledTasksInput = Schema.Struct({
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "Defaults to this thread's project, or all projects outside a thread.",
    }),
  ),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  finished: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpListScheduledTasksInput =
  typeof OrchestratorMcpListScheduledTasksInput.Type;

export const OrchestratorMcpListScheduledTasksResult = Schema.Struct({
  tasks: Schema.Array(OrchestratorMcpScheduledTask),
  /** Says how many finished tasks were left out and how to get them. */
  note: Schema.optionalKey(Schema.String),
});
export type OrchestratorMcpListScheduledTasksResult =
  typeof OrchestratorMcpListScheduledTasksResult.Type;

export const OrchestratorMcpUpdateScheduledTaskInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  projectId: OrchestratorMcpProjectTarget,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  schedule: Schema.optional(OrchestratorMcpSchedule),
  enabled: Schema.optional(Schema.Boolean),
  bindToCurrentThread: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpUpdateScheduledTaskInput =
  typeof OrchestratorMcpUpdateScheduledTaskInput.Type;

export const OrchestratorMcpRequestSecretInput = Schema.Struct({
  apiKey: Schema.optional(ApiKeyRequest),
  label: TrimmedNonEmptyString.annotate({
    description: "What you need, shown as the card's title, e.g. 'GitHub webhook secret'.",
  }),
  reason: TrimmedNonEmptyString.annotate({
    description:
      "One or two sentences on what it is for and where the user gets or also enters it.",
  }),
  placeholder: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Hint inside the input, e.g. 'Paste your GitHub token'.",
  }),
  delivery: Schema.optional(Schema.Literals(["secretRef", "file"])).annotate({
    description:
      "file (default): a private 24h file to read inside commands, e.g. sudo -S -p '' <cmd> < <file>, ssh <host> \"sudo -S -p '' <cmd>\" < <file>, or TOKEN=\"$(cat <file>)\" <cli>. secretRef: one use, only for a tool that takes one.",
  }),
  fields: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString,
        placeholder: Schema.optional(TrimmedNonEmptyString),
      }),
    ).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
    description:
      "Reuse to get the same card or its saved result again, including after the answer message.",
  }),
  askAgain: Schema.optional(Schema.Boolean).annotate({
    description: "The saved value was wrong: new card, new clientRequestId.",
  }),
});
export type OrchestratorMcpRequestSecretInput = typeof OrchestratorMcpRequestSecretInput.Type;

// The tool description and the note say what "asked" means; the schema does not repeat it.
const RequestSecretAsked = Schema.Struct({
  status: Schema.Literal("asked"),
  clientRequestId: OrchestratorMcpClientRequestId,
  note: Schema.String,
});
const RequestSecretApiKeySaved = Schema.Struct({
  status: Schema.Literal("api_key_saved"),
  note: Schema.String,
});
const RequestSecretUnanswered = Schema.Struct({
  status: Schema.Literals(["declined", "cancelled"]).annotate({
    description:
      "declined: the user chose not to. cancelled: the card was dismissed; use a new clientRequestId to ask again.",
  }),
});

/** One ref or file with its `deletedAt`, or a list of them in field order for a card with fields. */
const RequestSecretSaved = Schema.Struct({
  status: Schema.Literal("saved"),
  secretRef: Schema.optional(SecretRef).annotate({
    description: "Works once, in a tool that takes a secretRef; you never see the value.",
  }),
  file: Schema.optional(Schema.String).annotate({
    description: "Owner-only file with the value; reuse it for this chat's later commands.",
  }),
  secretRefs: Schema.optional(Schema.Array(SecretRef)),
  files: Schema.optional(Schema.Array(Schema.String)),
  deletedAt: Schema.optional(Schema.String).annotate({ description: "When the file is deleted." }),
  // Set when an earlier card for the same secret answered: which one, and how to ask anyway.
  clientRequestId: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});

export const OrchestratorMcpRequestSecretResult = Schema.Union([
  RequestSecretAsked,
  RequestSecretApiKeySaved,
  RequestSecretSaved,
  RequestSecretUnanswered,
]);
export type OrchestratorMcpRequestSecretResult = typeof OrchestratorMcpRequestSecretResult.Type;

/** An API key never comes back as a handle: it stays in the vault for prepare_api_key. */
export const OrchestratorMcpRequestApiKeyResult = Schema.Union([
  RequestSecretAsked,
  RequestSecretApiKeySaved,
  RequestSecretUnanswered,
]);
export type OrchestratorMcpRequestApiKeyResult = typeof OrchestratorMcpRequestApiKeyResult.Type;

const OrchestratorMcpAskUserOption = Schema.Struct({
  label: TrimmedNonEmptyString.annotate({ description: "The choice as the user sees it." }),
  description: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "One short line on what picking it means.",
  }),
  image: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Absolute path to a PNG/JPEG/WebP/GIF shown with this option.",
  }),
});

const OrchestratorMcpAskUserQuestion = Schema.Struct({
  question: TrimmedNonEmptyString.annotate({ description: "The full question." }),
  image: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Absolute path to a PNG/JPEG/WebP/GIF shown above the options.",
  }),
  header: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "A label of a few words, e.g. 'Database'. Defaults to 'Question'.",
  }),
  options: Schema.optional(Schema.Array(OrchestratorMcpAskUserOption)).annotate({
    description:
      'Choices; the user can always write their own answer. Put the one you recommend first, its label ending in "(Recommended)". Omit for a free-text question.',
  }),
  multiSelect: Schema.optional(Schema.Boolean).annotate({
    description: "Let the user pick more than one option.",
  }),
  when: Schema.optional(Schema.String).annotate({
    description: "Show only if an earlier answer is this option label.",
  }),
  important: Schema.optional(Schema.Boolean).annotate({
    description:
      "Set for spending beyond approval or decisions only the user can make or that are hard to undo. Recommendations apply after 10 minutes unless any question on the card is important or the card is over 70 min old at restart.",
  }),
});

export const OrchestratorMcpAskUserInput = Schema.Struct({
  questions: Schema.Array(OrchestratorMcpAskUserQuestion).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
    description: "Reuse to retry a call that lost its result: one card is shown.",
  }),
});
export type OrchestratorMcpAskUserInput = typeof OrchestratorMcpAskUserInput.Type;

export const OrchestratorMcpAskUserResult = Schema.Struct({
  requestId: RuntimeRequestId,
  status: Schema.Literal("asked"),
  note: Schema.String,
});
export type OrchestratorMcpAskUserResult = typeof OrchestratorMcpAskUserResult.Type;

export const OrchestratorMcpDeleteScheduledTaskInput = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
});
export type OrchestratorMcpDeleteScheduledTaskInput =
  typeof OrchestratorMcpDeleteScheduledTaskInput.Type;

export const OrchestratorMcpDeleteScheduledTaskResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  deleted: Schema.Boolean,
});
export type OrchestratorMcpDeleteScheduledTaskResult =
  typeof OrchestratorMcpDeleteScheduledTaskResult.Type;

export class OrchestratorMcpFailure extends Schema.TaggedError<OrchestratorMcpFailure>()(
  "OrchestratorMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "parent_not_active",
      "provider_unavailable",
      "account_unavailable",
      "model_unavailable",
      "runtime_mode_escalation_denied",
      "interaction_mode_escalation_denied",
      "task_not_found",
      "task_not_cancellable",
      "thread_not_found",
      "run_not_found",
      "thread_not_sendable",
      "thread_not_interruptible",
      "invalid_request",
      "orchestration_error",
      "thread_credential_required",
      "target_required",
    ]),
    message: Schema.String,
    failure: Schema.optionalKey(OrchestrationV2ProviderFailure),
  },
) {}
