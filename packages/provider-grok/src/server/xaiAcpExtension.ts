import type {
  OrchestrationV2ProviderGoal,
  OrchestrationV2WorkflowAgent,
  ProviderUserInputAnswers,
  UserInputQuestion,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type {
  AcpAdapterV2CompactionReport,
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

const xAiStopReasonMissingMetaKey = "xAiStopReasonMissing";
export const xAiRateLimitedErrorCode = -32003;
const completedXAiPromptIdLimit = 128;

const XAiPromptCompleteNotification = Schema.Struct({
  sessionId: Schema.String,
  promptId: Schema.optional(Schema.String),
  stopReason: Schema.optional(Schema.String),
  agentResult: Schema.optional(Schema.NullOr(Schema.Unknown)),
  usage: Schema.optional(Schema.Unknown),
});

type XAiPromptCompleteNotification = typeof XAiPromptCompleteNotification.Type;

/**
 * Grok persists root turn completion as an extension session update:
 * `{ params: { sessionId, update: {
 *   sessionUpdate: "turn_completed", prompt_id, stop_reason } } }`.
 * The open-source runtime forwards it as `x.ai/session_notification` and
 * stores/replays it as `_x.ai/session/update`; released 0.2.106 forwards the
 * underscore alias `_x.ai/session_notification`. Current source also emits
 * the fire-and-forget canonical `x.ai/session/prompt_complete`, while released
 * builds use the underscore alias.
 */
const XAiSessionUpdateNotification = Schema.Struct({
  sessionId: Schema.String,
  update: Schema.Struct({
    sessionUpdate: Schema.String,
    prompt_id: Schema.optional(Schema.String),
    promptId: Schema.optional(Schema.String),
    stop_reason: Schema.optional(Schema.String),
    stopReason: Schema.optional(Schema.String),
    agent_result: Schema.optional(Schema.NullOr(Schema.Unknown)),
    usage: Schema.optional(Schema.Unknown),
    // subagent_finished
    child_session_id: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    output: Schema.optional(Schema.NullOr(Schema.String)),
    // Text for a subagent or a compaction, an object for a failed turn.
    error: Schema.optional(Schema.Unknown),
    // auto_compact_*, retry_state and hook_annotation
    type: Schema.optional(Schema.Unknown),
    tokens_used: Schema.optional(Schema.Unknown),
    context_window: Schema.optional(Schema.Unknown),
    tokens_before: Schema.optional(Schema.Unknown),
    tokens_after: Schema.optional(Schema.Unknown),
    attempt: Schema.optional(Schema.Unknown),
    max_retries: Schema.optional(Schema.Unknown),
    reason: Schema.optional(Schema.Unknown),
    message: Schema.optional(Schema.Unknown),
    // goal_updated, with `status` and `tokens_used`
    objective: Schema.optional(Schema.Unknown),
    token_budget: Schema.optional(Schema.Unknown),
    elapsed_ms: Schema.optional(Schema.Unknown),
    // workflow_updated, with `status` and `objective`
    run_id: Schema.optional(Schema.Unknown),
    name: Schema.optional(Schema.Unknown),
    phases: Schema.optional(Schema.Unknown),
    agents: Schema.optional(Schema.Unknown),
    pause_message: Schema.optional(Schema.Unknown),
    result_summary: Schema.optional(Schema.Unknown),
  }),
  _meta: Schema.optional(Schema.Unknown),
});

type XAiSessionUpdateNotification = typeof XAiSessionUpdateNotification.Type;

const decodeXAiSessionUpdateNotification = Schema.decodeUnknownEffect(XAiSessionUpdateNotification);

const xAiSessionNotificationMethods = [
  "x.ai/session_notification",
  "_x.ai/session_notification",
  "_x.ai/session/update",
] as const;

const XAI_TASK_COMPLETED_PROMPT_ID_PREFIX = "task-completed-";

/**
 * Map a Grok `_x.ai/session/update` payload to a prompt-complete shape when it
 * is a root `turn_completed` for a real prompt id. Returns null for hooks,
 * background task completions, and other update kinds.
 */
export function xAiPromptCompleteFromSessionUpdate(
  notification: XAiSessionUpdateNotification,
): XAiPromptCompleteNotification | null {
  const update = notification.update;
  if (update.sessionUpdate !== "turn_completed") {
    return null;
  }
  const promptId = nonEmptyString(update.prompt_id) ?? nonEmptyString(update.promptId);
  // Require prompt id so we never session-fallback match a background task
  // completion (`task-completed-*`) or an unrelated CLI turn.
  if (promptId === undefined || promptId.startsWith(XAI_TASK_COMPLETED_PROMPT_ID_PREFIX)) {
    return null;
  }
  const stopReason = nonEmptyString(update.stop_reason) ?? nonEmptyString(update.stopReason);
  return {
    sessionId: notification.sessionId,
    promptId,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(update.usage === undefined ? {} : { usage: update.usage }),
    ...(update.agent_result === undefined ? {} : { agentResult: update.agent_result }),
  };
}

/**
 * Grok answers a finished background command in its own turn, tagging every
 * frame with a `task-completed-*` prompt id instead of the one T3 sent.
 */
export function isXAiTaskCompletedWakeNotification(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const promptId = notification._meta?.promptId;
  return typeof promptId === "string" && promptId.startsWith(XAI_TASK_COMPLETED_PROMPT_ID_PREFIX);
}

/**
 * Turns Grok opens itself with something to say: a report on finished work, the next round on a
 * goal, a plan answered after a restart, or the answer to a message steered in after a turn's last
 * step. Its turns on monitor events (`notifications-<id>`) are not among them.
 */
const isWakeReportPromptId = (promptId: unknown): boolean =>
  typeof promptId === "string" &&
  /^(?:(?:task|subagent|workflow)-completed|interject-fallback|goal-summary|goal-classifier-nudge|notifications-goal|plan-resume)-/u.test(
    promptId,
  );

export function isXAiWakeReportNotification(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  return isWakeReportPromptId(notification._meta?.promptId);
}

interface PendingXAiPromptCompletion {
  readonly lastResponseTokens?: number;
  readonly retryEvent?: number;
  readonly sessionId: string;
  readonly promptId: string;
  readonly deferred: Deferred.Deferred<
    EffectAcpSchema.PromptResponse,
    EffectAcpErrors.AcpRequestError
  >;
}

export interface XAiAcpSubagentUpdate {
  readonly nativeTaskId: string;
  readonly prompt: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly nativeType?: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly childSessionId: string | null;
  readonly result: string | null;
  /**
   * When false, the ACP adapter also projects a normal tool turn item for this
   * tool call (used for get_command_or_subagent_output hydration). Default true.
   */
  readonly suppressNormalTool?: boolean;
}

export interface XAiAcpBackgroundToolMutation {
  readonly taskId: string;
  readonly status: "running" | "completed" | "failed";
  readonly appendOutput: string;
}

export interface XAiAcpSubagentEndNotice {
  readonly childSessionId: string;
  readonly status: "completed" | "failed";
}

const XAI_UUID_RE = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/**
 * Background shell and monitor task ids. Explicit background work gets a UUID;
 * a command Grok moves to the background after its block timeout keeps its
 * tool call id (`call-<uuid>-<n>`) as the task id.
 */
const XAI_TASK_ID_RE = `(?:call-)?${XAI_UUID_RE}(?:-\\d+)?`;

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sessionEventNumber(sessionId: string, meta: unknown) {
  const id = unknownRecord(meta)?.eventId;
  if (typeof id !== "string" || !id.startsWith(`${sessionId}-`)) return undefined;
  const suffix = id.slice(sessionId.length + 1);
  const sequence = Number(suffix);
  return /^\d+$/u.test(suffix) && Number.isSafeInteger(sequence) ? sequence : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function titleKey(toolCall: AcpToolCallState): string {
  return (toolCall.title ?? "").trim().toLowerCase();
}

function decodeByteText(value: unknown): string | undefined {
  if (typeof value === "string") return nonEmptyString(value);
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return undefined;
  if (!value.every((entry) => typeof entry === "number")) return undefined;
  try {
    return nonEmptyString(new TextDecoder().decode(Uint8Array.from(value as number[])));
  } catch {
    return undefined;
  }
}

function xAiToolOutputText(toolCall: AcpToolCallState): string | undefined {
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  if (rawOutput !== undefined) {
    const direct =
      nonEmptyString(rawOutput.text) ??
      nonEmptyString(rawOutput.output_for_prompt) ??
      decodeByteText(rawOutput.output);
    if (direct !== undefined) return direct;
    const result = unknownRecord(rawOutput.Result) ?? unknownRecord(rawOutput.result);
    if (result !== undefined) {
      const nested =
        nonEmptyString(result.output) ??
        nonEmptyString(result.text) ??
        decodeByteText(result.output);
      if (nested !== undefined) return nested;
    }
  }
  if (typeof toolCall.data.rawOutput === "string") {
    return nonEmptyString(toolCall.data.rawOutput);
  }
  const content = toolCall.data.content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((entry) => {
      const record = unknownRecord(entry);
      const nested = unknownRecord(record?.content);
      return nonEmptyString(nested?.text) ?? nonEmptyString(record?.text) ?? [];
    })
    .join("\n")
    .trim();
  return text.length > 0 ? text : undefined;
}

function firstUuidMatch(text: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(text);
  return match?.[1];
}

function extractXAiChildSessionId(output: string | undefined): string | null {
  if (output === undefined) return null;
  return (
    firstUuidMatch(output, new RegExp(`(?:^|\\n)\\s*Agent ID:\\s*(${XAI_UUID_RE})\\b`, "i")) ??
    firstUuidMatch(output, new RegExp(`(?:^|\\n)\\s*subagent_id:\\s*(${XAI_UUID_RE})\\b`, "i")) ??
    firstUuidMatch(output, new RegExp(`===\\s*Task\\s+(${XAI_UUID_RE})\\s*===`, "i")) ??
    null
  );
}

function isXAiAsyncSpawnAck(output: string | undefined): boolean {
  if (output === undefined) return false;
  if (/subagent started in background/i.test(output)) return true;
  return (
    new RegExp(`subagent_id:\\s*${XAI_UUID_RE}`, "i").test(output) &&
    /get_command_or_subagent_output/i.test(output)
  );
}

function isXAiMonitorStartAck(output: string | undefined): boolean {
  if (output === undefined) return false;
  return /monitor started\s*\(\s*task\s+/i.test(output);
}

function isXAiSpawnOrTaskTool(
  toolCall: AcpToolCallState,
  rawInput: Record<string, unknown> | undefined,
): boolean {
  const title = titleKey(toolCall);
  if (title === "task" || title === "spawn_subagent" || title.includes("spawn subagent")) {
    return true;
  }
  const variant = nonEmptyString(rawInput?.variant)?.toLowerCase();
  if (variant === "cursortask" || variant === "task" || variant === "spawn_subagent") {
    return true;
  }
  if (nonEmptyString(rawInput?.subagent_type) !== undefined) return true;
  if (nonEmptyString(rawInput?.subagentType) !== undefined) return true;
  return false;
}

function isXAiGetSubagentOutputTool(
  toolCall: AcpToolCallState,
  rawInput: Record<string, unknown> | undefined,
): boolean {
  const title = titleKey(toolCall);
  if (
    title === "get_command_or_subagent_output" ||
    title.includes("get_command_or_subagent_output") ||
    title === "wait_commands_or_subagents"
  ) {
    return true;
  }
  const variant = nonEmptyString(rawInput?.variant)?.toLowerCase();
  if (variant === "taskoutput" || variant === "task_output") return true;
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const outputType = nonEmptyString(rawOutput?.type)?.toLowerCase();
  if (outputType === "taskoutput" || outputType === "task_output") return true;
  // ACP often titles this tool with the finished subagent label.
  if (title.startsWith("[subagent:") && Array.isArray(rawInput?.task_ids)) return true;
  return false;
}

export function isXAiMonitorTool(toolCall: AcpToolCallState): boolean {
  const title = titleKey(toolCall);
  if (title === "monitor" || title.startsWith("monitor ")) return true;
  const rawInput = unknownRecord(toolCall.data.rawInput);
  const variant = nonEmptyString(rawInput?.variant)?.toLowerCase();
  if (variant === "monitor") return true;
  // Live start ACKs often keep a generic title ("Tool") and only mark the
  // structured envelope as Monitor; title rewrite to description must not
  // prevent monitor registration / inProgress forcing.
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const outputType = nonEmptyString(rawOutput?.type)?.toLowerCase();
  if (outputType === "monitor") return true;
  // Released clients can wrap the start ACK as plain Text and omit the Monitor
  // variant. The ACK is still unambiguous and contains the task id required for
  // background tracking, even after a generic title is rewritten from
  // rawInput.description.
  return isXAiMonitorStartAck(xAiToolOutputText(toolCall));
}

/**
 * A shell command Grok runs in the background (asked for, or moved there after
 * its auto-background timeout) acknowledges with
 * `{ type: "BackgroundTaskStarted", task_id }` and completes its tool call
 * while the process still runs. Like a monitor, it ends only with
 * `x.ai/task_completed` for that task id.
 */
export function xAiBackgroundShellTaskId(toolCall: AcpToolCallState): string | undefined {
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  return nonEmptyString(rawOutput?.type) === "BackgroundTaskStarted"
    ? nonEmptyString(rawOutput?.task_id)
    : undefined;
}

export function extractXAiMonitorTaskId(toolCall: AcpToolCallState): string | undefined {
  const backgroundShellTaskId = xAiBackgroundShellTaskId(toolCall);
  if (backgroundShellTaskId !== undefined) return backgroundShellTaskId;
  if (!isXAiMonitorTool(toolCall)) return undefined;
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  // Live ACP start ACK: { type: "Monitor", taskId, timeoutMs, persistent }
  if (rawOutput !== undefined && nonEmptyString(rawOutput.type)?.toLowerCase() === "monitor") {
    const structured = nonEmptyString(rawOutput.taskId) ?? nonEmptyString(rawOutput.task_id);
    if (structured !== undefined) return structured;
  }
  const output = xAiToolOutputText(toolCall);
  if (output !== undefined) {
    const fromAck = firstUuidMatch(
      output,
      new RegExp(`monitor started\\s*\\(\\s*task\\s+(${XAI_UUID_RE})\\b`, "i"),
    );
    if (fromAck !== undefined) return fromAck;
  }
  const rawInput = unknownRecord(toolCall.data.rawInput);
  return (
    nonEmptyString(rawInput?.task_id) ??
    nonEmptyString(rawInput?.taskId) ??
    (Array.isArray(rawInput?.task_ids) ? nonEmptyString(rawInput.task_ids[0]) : undefined)
  );
}

/**
 * Live Monitor start ACK `{ type: "Monitor", persistent: true }` (or matching
 * rawInput). Persistent monitors should not hold root-turn deferred finalize.
 */
export function isXAiPersistentMonitor(toolCall: AcpToolCallState): boolean {
  if (!isXAiMonitorTool(toolCall)) return false;
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  if (rawOutput !== undefined && nonEmptyString(rawOutput.type)?.toLowerCase() === "monitor") {
    return rawOutput.persistent === true;
  }
  const rawInput = unknownRecord(toolCall.data.rawInput);
  return rawInput?.persistent === true;
}

/**
 * When get_command_or_subagent_output / TaskOutput completes registered monitor
 * task(s), return hydration for each completed background tool id.
 */
export function extractXAiBackgroundTaskCompletion(toolCall: AcpToolCallState): ReadonlyArray<{
  readonly taskId: string;
  readonly status: "running" | "completed" | "failed";
  readonly appendOutput: string;
}> {
  const rawInput = unknownRecord(toolCall.data.rawInput);
  if (!isXAiGetSubagentOutputTool(toolCall, rawInput) || isRefusedPoll(toolCall)) return [];
  // Caller matches taskId against registered background tools (monitors).
  // Subagent hydration stays on extractXAiAcpSubagentUpdate.
  const several = polledTaskResults(toolCall);
  if (several !== undefined) {
    return several.map(({ taskId, status, result }) => ({
      taskId,
      status: backgroundTaskStatus(status),
      appendOutput: result ?? "",
    }));
  }
  const text = xAiToolOutputText(toolCall);
  const status = backgroundTaskStatus(statusFromGetOutputTool(toolCall, text));
  const appendOutput = resultFromGetOutputTool(toolCall, text) ?? "";
  // Prefer the completed identity from the result/header over the request list
  // (one call can poll multiple task_ids).
  const resultTaskId = resultTaskIdFromGetOutputTool(toolCall, text, XAI_TASK_ID_RE);
  if (resultTaskId !== undefined) {
    return [{ taskId: resultTaskId, status, appendOutput }];
  }
  const requestIds: string[] = [];
  const push = (value: unknown) => {
    const id = nonEmptyString(value);
    if (id !== undefined && new RegExp(`^${XAI_TASK_ID_RE}$`, "i").test(id)) {
      requestIds.push(id);
    }
  };
  if (Array.isArray(rawInput?.task_ids)) {
    for (const entry of rawInput.task_ids) push(entry);
  }
  push(rawInput?.task_id);
  push(rawInput?.taskId);
  const unique = [...new Set(requestIds)];
  return unique.map((taskId) => ({ taskId, status, appendOutput }));
}

/**
 * A finished kill_command_or_subagent call is the genuine end signal for every
 * task id it names: older Grok CLIs emit no `x.ai/task_completed` for a killed
 * task. A failed kill is not proof the target stopped, so leave the existing
 * task state unchanged until a genuine terminal signal arrives.
 *
 * Grok 1.0.62 retitles the finished call ("kill call-364 (killed)"), tags its
 * input `variant: "KillTask"` and reports `{ type: "KillTask", Result:
 * { task_id, outcome } }`.
 */
export function extractXAiKilledBackgroundTasks(toolCall: AcpToolCallState): ReadonlyArray<{
  readonly taskId: string;
  readonly status: "running" | "completed" | "failed";
  readonly appendOutput: string;
}> {
  const title = titleKey(toolCall);
  const rawInput = unknownRecord(toolCall.data.rawInput);
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const variant = nonEmptyString(rawInput?.variant)?.toLowerCase();
  const outputType = nonEmptyString(rawOutput?.type)?.toLowerCase();
  if (
    !title.includes("kill_command_or_subagent") &&
    variant !== "kill" &&
    variant !== "killtask" &&
    outputType !== "killtask"
  ) {
    return [];
  }
  if (toolCall.status !== "completed") return [];
  const taskIds: string[] = [];
  const push = (value: unknown) => {
    const id = nonEmptyString(value);
    if (id !== undefined) taskIds.push(id);
  };
  const toEnd = () =>
    [...new Set(taskIds)].map((taskId) => ({
      taskId,
      status: "completed" as const,
      appendOutput: "",
    }));
  const ended = (value: unknown) => {
    const outcome = nonEmptyString(value)?.toLowerCase();
    return outcome === "killed" || outcome === "already_exited";
  };
  // A batch kill reports each task separately.
  const batch = unknownRecord(rawOutput?.MultiResult) ?? unknownRecord(rawOutput?.multiResult);
  if (Array.isArray(batch?.results)) {
    for (const entry of batch.results) {
      const each = unknownRecord(entry);
      if (ended(each?.outcome)) push(each?.task_id);
    }
    return toEnd();
  }
  const result = unknownRecord(rawOutput?.Result) ?? unknownRecord(rawOutput?.result);
  const outcome = result?.outcome ?? rawOutput?.outcome;
  if (outcome !== undefined && !ended(outcome)) return [];
  if (Array.isArray(rawInput?.task_ids)) {
    for (const entry of rawInput.task_ids) push(entry);
  }
  push(rawInput?.task_id);
  push(rawInput?.taskId);
  push(result?.task_id);
  return toEnd();
}

const XAiTaskLifecycleNotification = Schema.Struct({
  sessionId: Schema.String,
  update: Schema.Struct({
    sessionUpdate: Schema.String,
    task_id: Schema.optional(Schema.String),
    tool_call_id: Schema.optional(Schema.String),
    command: Schema.optional(Schema.String),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    monitor_description: Schema.optional(Schema.NullOr(Schema.String)),
    task_snapshot: Schema.optional(
      Schema.Struct({
        task_id: Schema.optional(Schema.String),
        output: Schema.optional(Schema.String),
        exit_code: Schema.optional(Schema.NullOr(Schema.Number)),
        signal: Schema.optional(Schema.NullOr(Schema.String)),
        explicitly_killed: Schema.optional(Schema.Boolean),
        command: Schema.optional(Schema.String),
        display_command: Schema.optional(Schema.NullOr(Schema.String)),
        description: Schema.optional(Schema.NullOr(Schema.String)),
        // `TaskKind` in grok-build crates/common/xai-tool-runtime/src/notification.rs.
        kind: Schema.optional(Schema.String),
      }),
    ),
  }),
  _meta: Schema.optional(Schema.Unknown),
});

type XAiTaskLifecycleNotification = typeof XAiTaskLifecycleNotification.Type;

export interface XAiBackgroundTaskLifecycleMutation {
  readonly sessionId: string;
  readonly taskId: string;
  readonly status: "running" | "completed" | "failed";
  /** Final output from `task_completed.task_snapshot`, when Grok sent one. */
  readonly output?: string;
  /** What the task is and how to name it, when Grok said. */
  readonly report?:
    | { readonly kind: "command"; readonly label?: string; readonly exitCode?: number }
    | { readonly kind: "monitor"; readonly label?: string };
}

function xAiBackgroundTaskReport(
  update: XAiTaskLifecycleNotification["update"],
): XAiBackgroundTaskLifecycleMutation["report"] {
  const snapshot = update.task_snapshot;
  const monitorDescription = nonEmptyString(update.monitor_description ?? undefined);
  const displayCommand = nonEmptyString(snapshot?.display_command ?? undefined);
  const isMonitor =
    snapshot?.kind === "monitor" ||
    monitorDescription !== undefined ||
    displayCommand?.startsWith("[monitor]") === true;
  // Grok's snapshot defaults `kind` to bash; anything that carries a command is one.
  const isCommand =
    snapshot?.kind === "bash" || snapshot?.command !== undefined || update.command !== undefined;
  if (!isMonitor && !isCommand) return undefined;
  const label =
    monitorDescription ??
    nonEmptyString(snapshot?.description ?? undefined) ??
    nonEmptyString(update.description ?? undefined) ??
    displayCommand?.replace(/^\[monitor\]\s*/, "") ??
    nonEmptyString(snapshot?.command) ??
    nonEmptyString(update.command);
  const named = label === undefined ? {} : { label };
  if (isMonitor) return { kind: "monitor", ...named };
  const exitCode = snapshot?.exit_code;
  return { kind: "command", ...named, ...(typeof exitCode === "number" ? { exitCode } : {}) };
}

/**
 * A task that ended by itself has an exit code. One that crashed, or that Grok cut off after ten
 * hours or 5 GB of output, has a signal instead. So has a stopped one, which ended as intended, and
 * one that Grok finds dead when it opens a session again. Older builds do not say who stopped it.
 */
function xAiTaskFailed(
  snapshot: NonNullable<XAiTaskLifecycleNotification["update"]["task_snapshot"]>,
): boolean {
  if (typeof snapshot.exit_code === "number") return snapshot.exit_code !== 0;
  return (
    nonEmptyString(snapshot.signal) !== undefined &&
    snapshot.signal !== "session_restart" &&
    snapshot.explicitly_killed === false
  );
}

export function xAiBackgroundTaskLifecycleMutation(
  notification: XAiTaskLifecycleNotification,
  status: "running" | "completed",
): XAiBackgroundTaskLifecycleMutation | null {
  const update = notification.update;
  const taskId =
    nonEmptyString(update.task_snapshot?.task_id) ??
    nonEmptyString(update.task_id) ??
    nonEmptyString(update.tool_call_id);
  if (taskId === undefined) return null;
  const snapshot = update.task_snapshot;
  const output = snapshot?.output;
  const report = xAiBackgroundTaskReport(update);
  return {
    sessionId: notification.sessionId,
    taskId,
    status:
      status === "completed" && snapshot !== undefined && xAiTaskFailed(snapshot)
        ? "failed"
        : status,
    ...(output === undefined ? {} : { output }),
    ...(report === undefined ? {} : { report }),
  };
}

/**
 * Grok task lifecycle notifications use canonical `x.ai/task_*` methods in
 * current builds; older 0.2.x builds used `_x.ai/task_*`. Interactive cancel
 * preserves tasks that were already backgrounded (and some older builds could
 * background the cancelled foreground command), so both spellings must be
 * tracked. Residual frames then buffer instead of waking synthetic
 * continuations, and pending-background-work stays truthful until the task
 * ends (or the model kills it via kill_command_or_subagent).
 */
export const registerXAiBackgroundTaskTracking = (
  runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "handleExtNotification">,
  apply: (mutation: XAiBackgroundTaskLifecycleMutation) => Effect.Effect<void>,
): Effect.Effect<void, EffectAcpErrors.AcpError> =>
  Effect.forEach(
    [
      ["x.ai/task_backgrounded", "running"],
      ["_x.ai/task_backgrounded", "running"],
      ["x.ai/task_completed", "completed"],
      ["_x.ai/task_completed", "completed"],
    ] as const,
    ([method, status]) =>
      runtime.handleExtNotification(method, XAiTaskLifecycleNotification, (notification) => {
        const mutation = xAiBackgroundTaskLifecycleMutation(notification, status);
        return mutation === null ? Effect.void : apply(mutation);
      }),
    { discard: true },
  );

const xAiMcpServerStatusMethods = ["x.ai/mcp/server_status", "_x.ai/mcp/server_status"] as const;

const XAiMcpServerStatus = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  detail: Schema.optional(Schema.NullOr(Schema.String)),
});

/** Grok calls a server "unavailable" as well when a person switched it off or removed it. */
const xAiMcpServerTakenAway = (reason: string | null | undefined) =>
  reason === "config_removed" || reason === "disabled";

/** Grok says when an MCP server fails, once per try, and goes on without its tools. */
export const registerXAiMcpServerStatus = (
  runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "handleExtNotification">,
  report: AcpAdapterV2ExtensionContext["reportMcpServer"],
): Effect.Effect<void, EffectAcpErrors.AcpError> =>
  Effect.forEach(
    xAiMcpServerStatusMethods,
    (method) =>
      runtime.handleExtNotification(
        method,
        XAiMcpServerStatus,
        ({ name, status, reason, detail }) =>
          report({
            name,
            error:
              status === "unavailable" && !xAiMcpServerTakenAway(reason) ? (detail ?? "") : null,
            signInCommand: `grok mcp login ${name}`,
          }),
      ),
    { discard: true },
  );

/**
 * A background subagent's end, sent on its PARENT session as
 * `{ sessionUpdate: "subagent_finished", child_session_id, status, output, error }`
 * (grok-build `crates/codegen/xai-grok-shell/src/extensions/notification.rs`
 * `SessionUpdate::SubagentFinished`). `status` is exactly "completed",
 * "failed" or "cancelled" (`SubagentResult::status()` in
 * `crates/codegen/xai-grok-tools/src/implementations/grok_build/task/types.rs`);
 * `output` is the final text of a completed subagent and `error` the message
 * of a failed one. Grok follows it with its own `subagent-completed-<id>` wake
 * turn when `will_wake` is true.
 */
export interface XAiSubagentFinishedNotice {
  readonly sessionId: string;
  readonly childSessionId: string;
  readonly status: "completed" | "failed" | "cancelled";
  readonly result: string | null;
}

/** Null for other session updates, and for a status Grok does not define. */
export function xAiSubagentFinishedNotice(
  notification: XAiSessionUpdateNotification,
): XAiSubagentFinishedNotice | null {
  const update = notification.update;
  const childSessionId = nonEmptyString(update.child_session_id);
  if (update.sessionUpdate !== "subagent_finished" || childSessionId === undefined) return null;
  const status = update.status;
  if (status !== "completed" && status !== "failed" && status !== "cancelled") return null;
  const text = status === "completed" ? update.output : textOrUndefined(update.error);
  return {
    sessionId: notification.sessionId,
    childSessionId,
    status,
    result: nonEmptyString(text ?? undefined) ?? null,
  };
}

const textOrUndefined = (value: unknown) => (typeof value === "string" ? value : undefined);

const positiveCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** Grok names why it paused (`user_paused`, `infra_paused`, …). */
const xAiGoalStatus = (status: string | undefined) =>
  status?.endsWith("paused") || status === "interrupted"
    ? "paused"
    : status === "active" ||
        status === "blocked" ||
        status === "budget_limited" ||
        status === "complete"
      ? status
      : undefined;

/** Undefined for an update that is not about the goal, null for a goal that is gone. */
export function xAiGoalReport({
  update,
}: XAiSessionUpdateNotification): OrchestrationV2ProviderGoal | null | undefined {
  if (update.sessionUpdate !== "goal_updated") return undefined;
  if (update.status === "cleared") return null;
  const objective = textOrUndefined(update.objective)?.trim();
  const status = xAiGoalStatus(update.status);
  if (!objective || status === undefined) return undefined;
  const tokensUsed = positiveCount(update.tokens_used);
  const tokenBudget = positiveCount(update.token_budget);
  const elapsed = positiveCount(update.elapsed_ms);
  return {
    objective,
    status,
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(elapsed === undefined ? {} : { timeUsedSeconds: Math.floor(elapsed / 1000) }),
  };
}

const XAI_WORKFLOW_AGENT_STATES: Record<string, OrchestrationV2WorkflowAgent["state"]> = {
  starting: "queued",
  running: "running",
  done: "completed",
  completed: "completed",
  failed: "failed",
  cancelled: "failed",
};

const XAI_WORKFLOW_STATUSES: Record<string, AcpAdapterV2SubagentUpdate["status"]> = {
  active: "running",
  complete: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

/** Undefined for an update that is not about a workflow. */
export function xAiWorkflowReport({
  update,
}: XAiSessionUpdateNotification): AcpAdapterV2SubagentUpdate | undefined {
  if (update.sessionUpdate !== "workflow_updated") return undefined;
  const runId = nonEmptyString(update.run_id);
  const name = nonEmptyString(update.name);
  if (runId === undefined || name === undefined) return undefined;
  const phases = (Array.isArray(update.phases) ? update.phases : []).flatMap((entry, index) => {
    const title = nonEmptyString(unknownRecord(entry)?.title);
    return title === undefined ? [] : [{ index, title }];
  });
  const agents = (Array.isArray(update.agents) ? update.agents : []).flatMap(
    (entry, index): ReadonlyArray<OrchestrationV2WorkflowAgent> => {
      const agent = unknownRecord(entry);
      const label = nonEmptyString(agent?.label);
      if (label === undefined) return [];
      const agentId = nonEmptyString(agent?.agent_id);
      const phase = phases.find((candidate) => candidate.title === agent?.phase);
      const model = nonEmptyString(agent?.model);
      const totalTokens = positiveCount(agent?.tokens_used);
      const durationMs = positiveCount(agent?.duration_ms);
      return [
        {
          index,
          label,
          state: XAI_WORKFLOW_AGENT_STATES[nonEmptyString(agent?.state) ?? ""] ?? "running",
          ...(agentId === undefined ? {} : { agentId }),
          ...(phase === undefined ? {} : { phaseIndex: phase.index, phaseTitle: phase.title }),
          ...(model === undefined ? {} : { model }),
          ...(totalTokens === undefined ? {} : { totalTokens }),
          ...(durationMs === undefined ? {} : { durationMs }),
        },
      ];
    },
  );
  const durationMs = positiveCount(update.elapsed_ms);
  return {
    nativeTaskId: runId,
    title: name,
    prompt: nonEmptyString(update.objective) ?? name,
    model: null,
    // The rest are ways to pause; it goes on after `/workflow resume`.
    status: XAI_WORKFLOW_STATUSES[update.status ?? ""] ?? "idle",
    childSessionId: null,
    result: nonEmptyString(update.result_summary) ?? nonEmptyString(update.pause_message) ?? null,
    workflow: { name, phases, agents, ...(durationMs === undefined ? {} : { durationMs }) },
  };
}

/**
 * Grok answers `/deep-research`, `/workflow` and a saved workflow's name without a model, so the
 * reply counts no tokens. So does it for a few commands that start nothing.
 */
export const xAiReplyStartsWork = (
  text: string,
  response: EffectAcpSchema.PromptResponse,
): boolean =>
  response._meta?.usage === undefined &&
  /^\s*\/(?!(?:compact|context|feedback|goal|session-info)\b)/u.test(text);

/** Null for an update that is not about Grok shortening its own context. */
export function xAiCompactionReport(
  notification: XAiSessionUpdateNotification,
): AcpAdapterV2CompactionReport | null {
  const { sessionId, update } = notification;
  switch (update.sessionUpdate) {
    case "auto_compact_started": {
      const beforeTokens = positiveCount(update.tokens_used);
      const contextWindow = positiveCount(update.context_window);
      return {
        sessionId,
        status: "running",
        ...(beforeTokens === undefined ? {} : { beforeTokens }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
      };
    }
    case "auto_compact_completed": {
      const beforeTokens = positiveCount(update.tokens_before);
      const afterTokens = positiveCount(update.tokens_after);
      return {
        sessionId,
        status: "completed",
        ...(beforeTokens === undefined ? {} : { beforeTokens }),
        ...(afterTokens === undefined ? {} : { afterTokens }),
      };
    }
    case "auto_compact_failed": {
      // Its first line tells terminal users to type /new.
      const error = textOrUndefined(update.error)
        ?.split("\n")
        .filter((line) => !/(?:^|\s)\/new\b/u.test(line))
        .join("\n")
        .trim();
      return { sessionId, status: "failed", ...(error ? { error } : {}) };
    }
    case "auto_compact_cancelled":
      return { sessionId, status: "failed", error: "Compaction was stopped." };
    default:
      return null;
  }
}

/**
 * Shows what Grok reports about its own session: a background subagent's end, a
 * compaction, an API retry (up to 50 of them) and a hook that stopped something. These
 * arrive on the session notification methods that also carry turn completion, and each
 * method keeps one handler; a runtime from {@link makeXAiPromptCompletionRuntime} settles
 * its prompt from each notification before passing it to this handler.
 */
export const registerXAiSessionUpdates = (
  context: Pick<
    AcpAdapterV2ExtensionContext,
    | "endOwnTurn"
    | "endReply"
    | "finishSubagent"
    | "reportCompaction"
    | "reportGoal"
    | "reportNotice"
    | "reportProviderRetry"
    | "reportWorkflow"
  > & {
    readonly runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "handleExtNotification">;
  },
): Effect.Effect<void, EffectAcpErrors.AcpError> =>
  Effect.forEach(
    xAiSessionNotificationMethods,
    (method) =>
      context.runtime.handleExtNotification(
        method,
        XAiSessionUpdateNotification,
        (notification) => {
          const { sessionId, update } = notification;
          const finished = xAiSubagentFinishedNotice(notification);
          if (finished !== null) return context.finishSubagent(finished);
          const compaction = xAiCompactionReport(notification);
          if (compaction !== null) return context.reportCompaction(compaction);
          const goal = xAiGoalReport(notification);
          if (goal !== undefined) return context.reportGoal({ sessionId, goal });
          const workflow = xAiWorkflowReport(notification);
          if (workflow !== undefined)
            return context.reportWorkflow({ sessionId, update: workflow });
          if (update.sessionUpdate === "retry_state" && update.type === "retrying") {
            const attempt = positiveCount(update.attempt);
            const maxAttempts = positiveCount(update.max_retries);
            return context.reportProviderRetry({
              sessionId,
              inStream: true,
              failure: makeProviderFailure({
                message: textOrUndefined(update.reason),
                class: "provider_error",
                retryable: true,
              }),
              ...(attempt === undefined ? {} : { attempt }),
              ...(maxAttempts === undefined ? {} : { maxAttempts }),
            });
          }
          if (update.sessionUpdate === "response_completed") return context.endReply({ sessionId });
          if (
            update.sessionUpdate === "turn_completed" &&
            isWakeReportPromptId(update.prompt_id ?? update.promptId)
          ) {
            const cause = xAiPromptFailure({
              sessionId,
              stopReason: update.stop_reason ?? update.stopReason,
              agentResult: update.agent_result,
            });
            return context.endOwnTurn({ sessionId, ...(cause === null ? {} : { cause }) });
          }
          if (update.sessionUpdate === "hook_annotation") {
            const message = textOrUndefined(update.message)
              ?.replace(/^\u26a0\ufe0f?\s*/u, "")
              .trim();
            if (message) return context.reportNotice({ sessionId, message });
          }
          return Effect.void;
        },
      ),
    { discard: true },
  );

/**
 * Grok ACP often sends `title: "Tool"` even when rawInput has a useful
 * description or variant (especially Monitor). Prefer description/variant so
 * the timeline matches Claude-style tool names rather than a generic label.
 */
export function isGenericAcpToolTitle(title: string | undefined): boolean {
  const key = (title ?? "").trim().toLowerCase();
  return key.length === 0 || key === "tool" || key === "tool call" || key === "terminal";
}

export function resolveXAiAcpToolTitle(toolCall: AcpToolCallState): string | undefined {
  if (!isGenericAcpToolTitle(toolCall.title)) {
    return nonEmptyString(toolCall.title);
  }
  const rawInput = unknownRecord(toolCall.data.rawInput);
  const description = nonEmptyString(rawInput?.description);
  const variant = nonEmptyString(rawInput?.variant)?.toLowerCase();
  if (description !== undefined) {
    if (variant === "monitor" && !description.toLowerCase().startsWith("monitor")) {
      return `Monitor: ${description}`;
    }
    return description;
  }
  if (variant === "monitor") return "Monitor";
  if (variant === "task" || variant === "cursortask" || variant === "spawn_subagent") {
    return "Task";
  }
  if (variant === "taskoutput" || variant === "task_output") return "Task output";
  if (variant !== undefined) {
    return variant;
  }
  const command =
    nonEmptyString(rawInput?.command) ??
    nonEmptyString(unknownRecord(toolCall.data.rawOutput)?.command);
  if (command !== undefined) {
    return command.length > 80 ? `${command.slice(0, 77)}...` : command;
  }
  return nonEmptyString(toolCall.title);
}

/** The CLI can carry an MCP application error in a successful tool invocation. */
export function readXAiMcpOutput(value: unknown) {
  const raw = unknownRecord(value);
  if (raw?.type !== "MCP") return undefined;
  const output = unknownRecord(raw.output);
  const failed = typeof output?.Error === "string";
  const text = failed ? output.Error : output?.OkayOutput;
  return typeof text === "string" ? { text, failed } : undefined;
}

// Grok calls MCP tools through its `use_tool` built-in as "<server>__<tool>" and wraps results as
// { type: "MCP", output: { OkayOutput } | { Error } }; rewrite both into the generic ACP MCP shapes.
function normalizeXAiMcpToolCall(toolCall: AcpToolCallState): AcpToolCallState {
  const meta = unknownRecord(toolCall.data.meta);
  const rawInput = unknownRecord(toolCall.data.rawInput);
  const toolName = nonEmptyString(rawInput?.tool_name) ?? "";
  const separator = toolName.indexOf("__");
  const isUseTool =
    unknownRecord(meta?.["x.ai/tool"])?.name === "use_tool" &&
    separator > 0 &&
    separator + 2 < toolName.length;
  const output = readXAiMcpOutput(toolCall.data.rawOutput);
  if (!isUseTool && output === undefined) return toolCall;
  return {
    ...toolCall,
    data: {
      ...toolCall.data,
      ...(isUseTool
        ? {
            meta: { ...meta, is_mcp_tool_call: true },
            rawInput: {
              server: toolName.slice(0, separator),
              tool: toolName.slice(separator + 2),
              arguments: unknownRecord(rawInput?.tool_input) ?? {},
            },
          }
        : {}),
      ...(output === undefined
        ? {}
        : {
            rawOutput: {
              ...(output.failed ? { isError: true } : {}),
              content: [{ type: "text", text: output.text }],
            },
          }),
    },
  };
}

/**
 * Normalize Grok ACP tool presentation and monitor lifecycle:
 * - replace generic titles ("Tool") with description / variant labels
 * - structured Monitor start ACK stays running
 * - text start ACK stays running
 * - structured Bash results with exit_code are terminal, unless Grok itself
 *   still reports the tool running. Grok 1.0.41 streams every monitor tick as
 *   `status: "in_progress"` with a Bash-shaped rawOutput whose exit_code is
 *   already 0, and never sends a completed status for the monitor; its end
 *   arrives as `_x.ai/task_completed`.
 */
export function normalizeXAiAcpToolCallState(incoming: AcpToolCallState): AcpToolCallState {
  const toolCall = normalizeXAiMcpToolCall(incoming);
  const name = nonEmptyString(
    unknownRecord(unknownRecord(toolCall.data.meta)?.["x.ai/tool"])?.name,
  );
  const resolvedTitle = resolveXAiAcpToolTitle(toolCall);
  const withTitle =
    (resolvedTitle !== undefined && resolvedTitle !== toolCall.title) ||
    (name !== undefined && name !== toolCall.data.name)
      ? {
          ...toolCall,
          ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
          ...(name === undefined ? {} : { data: { ...toolCall.data, name } }),
        }
      : toolCall;

  const rawOutput = unknownRecord(withTitle.data.rawOutput);
  const outputType = nonEmptyString(rawOutput?.type)?.toLowerCase();
  const reportedRunning = withTitle.status === "inProgress" || withTitle.status === "pending";
  if (outputType === "bash" && !reportedRunning) {
    // Same key set as the adapter's command projection (commandExitCode).
    const exitCode = ["exit_code", "exitCode", "code"]
      .map((key) => rawOutput?.[key])
      .find((value) => typeof value === "number" && Number.isInteger(value));
    if (typeof exitCode === "number") {
      // Older Grok acknowledges a permission this way before the command runs. A finished
      // command always names its output, also when it printed nothing.
      const namesOutput =
        rawOutput?.output !== undefined || rawOutput?.output_for_prompt !== undefined;
      if (exitCode === 0 && !namesOutput && !xAiToolOutputText(withTitle)?.trim()) {
        return { ...withTitle, status: "inProgress" };
      }
      return {
        ...withTitle,
        status: exitCode === 0 ? "completed" : "failed",
      };
    }
  }
  if (xAiBackgroundShellTaskId(withTitle) !== undefined) {
    // Start acknowledgement only; the command still runs in the background.
    return { ...withTitle, status: "inProgress" };
  }
  if (!isXAiMonitorTool(withTitle)) {
    return withTitle;
  }
  if (outputType === "monitor") {
    // Start registration only; process still running in the background.
    return { ...withTitle, status: "inProgress" };
  }
  const output = xAiToolOutputText(withTitle);
  if (withTitle.status === "completed" && isXAiMonitorStartAck(output)) {
    return { ...withTitle, status: "inProgress" };
  }
  return withTitle;
}

/**
 * Parse Grok synthetic monitor traffic that arrives as root text chunks
 * (`<monitor-event>` lines, batched `<monitor>` event blocks, and
 * "Monitor ... ended" reminders). Coalesced chunks may contain several events;
 * return every match so later progress / end notices are not dropped.
 */
export function extractXAiAcpBackgroundToolMutation(
  text: string,
): ReadonlyArray<XAiAcpBackgroundToolMutation> {
  const mutations: XAiAcpBackgroundToolMutation[] = [];

  const eventRe = new RegExp(
    `<monitor-event\\s+task_id=["']?(${XAI_UUID_RE})["']?\\s*>\\s*([\\s\\S]*?)\\s*</monitor-event>`,
    "gi",
  );
  for (const eventMatch of text.matchAll(eventRe)) {
    if (eventMatch[1] === undefined) continue;
    const line = (eventMatch[2] ?? "").trim();
    mutations.push({
      taskId: eventMatch[1],
      status: "running",
      appendOutput: line.length > 0 ? `${line}\n` : "",
    });
  }

  // Batched form: "N monitor events from 1 monitor ...:\n<monitor
  // description="..." task_id="...">\n[1] line\n</monitor>". Still a running
  // monitor; must track and filter like single-event chatter.
  const batchedRe = new RegExp(
    `<monitor\\s[^>]*task_id=["']?(${XAI_UUID_RE})["']?[^>]*>\\s*([\\s\\S]*?)\\s*</monitor>`,
    "gi",
  );
  for (const batchedMatch of text.matchAll(batchedRe)) {
    if (batchedMatch[1] === undefined) continue;
    const lines = (batchedMatch[2] ?? "").trim();
    mutations.push({
      taskId: batchedMatch[1],
      status: "running",
      appendOutput: lines.length > 0 ? `${lines}\n` : "",
    });
  }

  const endedRe = new RegExp(`Monitor\\s+["']?(${XAI_UUID_RE})["']?\\s+ended`, "gi");
  for (const endedMatch of text.matchAll(endedRe)) {
    if (endedMatch[1] === undefined) continue;
    // Only the "Monitor … ended …" clause is outcome text. Description/output
    // after the header can contain words like "error" without meaning failure.
    const outcomeClause = (endedMatch[0] ?? "").trim();
    const afterHeader = text.slice((endedMatch.index ?? 0) + endedMatch[0].length);
    const outcomeTail = afterHeader.split(/\n/)[0] ?? "";
    const outcome = `${outcomeClause}${outcomeTail}`;
    const summary = text.replace(/<\/?system-reminder>/gi, "").trim();
    mutations.push({
      taskId: endedMatch[1],
      status:
        /exited\s*\(\s*code\s*0\s*\)/i.test(outcome) || /ended cleanly/i.test(outcome)
          ? "completed"
          : /exited|failed|error|signal/i.test(outcome)
            ? "failed"
            : "completed",
      appendOutput: summary.length > 0 ? `${summary}\n` : "Monitor ended.\n",
    });
  }

  return mutations;
}

/**
 * Parse Grok's root-session subagent end reminder ("Background subagent
 * "<uuid>" (general-purpose: "...") completed successfully."). The agent is
 * free to skip get_command_or_subagent_output hydration, so this reminder can
 * be the only terminal signal for the subagent row; a row stuck on running
 * holds deferred finalize (and the whole run) open until harness timeout.
 */
function stripLeadingBalancedParenGroup(text: string): string {
  const trimmed = text.replace(/^\s+/, "");
  if (!trimmed.startsWith("(")) return trimmed;
  let depth = 0;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return trimmed.slice(index + 1).replace(/^\s+/, "");
    }
  }
  return trimmed;
}

export function extractXAiAcpSubagentEndNotice(text: string): XAiAcpSubagentEndNotice | undefined {
  const match = text.match(new RegExp(`Background subagent\\s+["']?(${XAI_UUID_RE})["']?`, "i"));
  if (match?.[1] === undefined) return undefined;
  // Skip the parenthesized descriptor (subagent type and title) so its words
  // cannot masquerade as the outcome verb. Balance parens so nested titles
  // like `(general-purpose: "Check (backend) failed")` do not leak.
  // The lines after the sentence can carry the subagent's own output.
  const [tail = ""] = stripLeadingBalancedParenGroup(
    text.slice((match.index ?? 0) + match[0].length),
  ).split("\n", 1);
  if (/completed successfully/i.test(tail)) {
    return { childSessionId: match[1], status: "completed" };
  }
  if (
    /\b(failed|failure|errored|error|crashed|cancelled|canceled|interrupted|timed out)\b/i.test(
      tail,
    )
  ) {
    return { childSessionId: match[1], status: "failed" };
  }
  if (/\b(completed|finished|ended)\b/i.test(tail)) {
    return { childSessionId: match[1], status: "completed" };
  }
  return undefined;
}

function taskIdsFromGetOutputTool(
  toolCall: AcpToolCallState,
  rawInput: Record<string, unknown> | undefined,
): ReadonlyArray<string> {
  const ids: string[] = [];
  const push = (value: unknown) => {
    const text = nonEmptyString(value);
    if (text !== undefined && new RegExp(`^${XAI_UUID_RE}$`, "i").test(text)) {
      ids.push(text);
    }
  };
  if (Array.isArray(rawInput?.task_ids)) {
    for (const entry of rawInput.task_ids) push(entry);
  }
  push(rawInput?.task_id);
  push(rawInput?.taskId);
  const resultId = resultTaskIdFromGetOutputTool(toolCall, xAiToolOutputText(toolCall));
  if (resultId !== undefined) ids.push(resultId);
  return [...new Set(ids)];
}

function structuredTaskIdFromGetOutputTool(toolCall: AcpToolCallState): string | undefined {
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const result = unknownRecord(rawOutput?.Result) ?? unknownRecord(rawOutput?.result);
  return (
    nonEmptyString(result?.task_id) ??
    nonEmptyString(result?.taskId) ??
    nonEmptyString(rawOutput?.task_id) ??
    nonEmptyString(rawOutput?.taskId)
  );
}

/**
 * Identity of the task the get_output envelope actually reports (not the
 * request list). Subagent ids are UUIDs; background task callers pass
 * {@link XAI_TASK_ID_RE}.
 */
function resultTaskIdFromGetOutputTool(
  toolCall: AcpToolCallState,
  output: string | undefined,
  idPattern: string = XAI_UUID_RE,
): string | undefined {
  const structured = structuredTaskIdFromGetOutputTool(toolCall);
  if (structured !== undefined && new RegExp(`^${idPattern}$`, "i").test(structured)) {
    return structured;
  }
  if (output === undefined) return undefined;
  const taskHeader = firstUuidMatch(
    output,
    new RegExp(`===\\s*Task\\s+(${idPattern})\\s*===`, "i"),
  );
  return taskHeader;
}

/**
 * A message sent while Grok waits on tasks ends the wait, not the tasks. Grok words that as a
 * "cancelled" result for the first task it waited on (grok-build `interrupted_wait_tool_result`).
 */
function isInterruptedWait(result: Record<string, unknown> | undefined): boolean {
  return typeof result?.output === "string" && result.output.startsWith("Wait interrupted: ");
}

/** What a structured poll result says about its task, when it says so. */
function polledStatus(
  result: Record<string, unknown> | undefined,
): "running" | "completed" | "failed" | "cancelled" | undefined {
  switch (nonEmptyString(result?.status)?.toLowerCase()) {
    case "completed":
    case "success":
      return "completed";
    case "failed":
    case "error":
    case "timed_out":
      return "failed";
    case "cancelled":
      return isInterruptedWait(result) ? "running" : "cancelled";
    case "initializing":
    case "running":
    case "pending":
      return "running";
    default:
      return undefined;
  }
}

/** A command or monitor the agent stopped itself ended as intended, like one it killed. */
const backgroundTaskStatus = (status: "running" | "completed" | "failed" | "cancelled") =>
  status === "cancelled" ? "completed" : status;

function polledOutput(result: Record<string, unknown> | undefined): string | null | undefined {
  if (isInterruptedWait(result)) return null;
  const structured =
    nonEmptyString(result?.output) ??
    nonEmptyString(result?.text) ??
    decodeByteText(result?.output);
  if (structured === undefined) return undefined;
  // Drop trailing machine meta blocks when present.
  const cleaned = structured
    .replace(/<subagent_meta>[\s\S]*?<\/subagent_meta>/gi, "")
    .replace(/<subagent_result>[\s\S]*?<\/subagent_result>/gi, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * A poll that failed by itself (unusable arguments, a hook's refusal) says nothing about the tasks
 * it names: they go on. "Not found" is an answer, because nothing will ever report on that task.
 */
function isRefusedPoll(toolCall: AcpToolCallState): boolean {
  return (
    toolCall.status === "failed" &&
    unknownRecord(toolCall.data.rawOutput)?.TaskNotFound === undefined
  );
}

/**
 * A poll or wait that names several tasks answers with
 * `{ MultiResult: { results: [{ task_id, status, output }] } }` and no text. A task Grok does not
 * know ("not_found") is left out. Undefined for any other answer.
 */
function polledTaskResults(toolCall: AcpToolCallState) {
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const batch = unknownRecord(rawOutput?.MultiResult) ?? unknownRecord(rawOutput?.multiResult);
  if (!Array.isArray(batch?.results)) return undefined;
  return batch.results.flatMap((entry) => {
    const result = unknownRecord(entry);
    const taskId = nonEmptyString(result?.task_id);
    const status = polledStatus(result);
    return taskId === undefined || status === undefined
      ? []
      : [{ taskId, status, result: polledOutput(result) ?? null }];
  });
}

function resultFromGetOutputTool(
  toolCall: AcpToolCallState,
  output: string | undefined,
): string | null {
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const structured = polledOutput(
    unknownRecord(rawOutput?.Result) ?? unknownRecord(rawOutput?.result),
  );
  if (structured !== undefined) return structured;
  if (output === undefined) return null;
  const marker = output.match(/=== Output ===\s*([\s\S]*)$/i);
  const body = (marker?.[1] ?? output).trim();
  return body.length > 0 ? body : null;
}

function statusFromGetOutputTool(
  toolCall: AcpToolCallState,
  output: string | undefined,
): "running" | "completed" | "failed" | "cancelled" {
  if (toolCall.status === "failed") return "failed";
  const rawOutput = unknownRecord(toolCall.data.rawOutput);
  const result = unknownRecord(rawOutput?.Result) ?? unknownRecord(rawOutput?.result);
  const structuredStatus = polledStatus(result);
  if (structuredStatus !== undefined) return structuredStatus;
  if (typeof result?.exit_code === "number") {
    return result.exit_code === 0 ? "completed" : "failed";
  }
  if (output !== undefined) {
    if (/Status:\s*failed/i.test(output) || /Exit Code:\s*-?(?!0\b)\d+/i.test(output)) {
      return "failed";
    }
    if (/Status:\s*completed/i.test(output) || /Status:\s*success/i.test(output)) {
      return "completed";
    }
    if (/Status:\s*running/i.test(output) || /Status:\s*pending/i.test(output)) {
      return "running";
    }
  }
  // A completed get_output tool call only means the poll RPC returned. Without
  // a task-level terminal status or exit code, the requested task is still
  // running and must remain registered for subsequent polling.
  return "running";
}

/**
 * Recognizes Grok Task / spawn_subagent envelopes and get_command hydration
 * without teaching the generic ACP adapter about xAI tool names.
 *
 * Current Grok CLI returns spawn_subagent immediately with a background ACK
 * (`subagent_id: ...`). That must stay `running` until child work finishes or
 * get_command_or_subagent_output reports a terminal status.
 */
export function extractXAiAcpSubagentUpdate(
  toolCall: AcpToolCallState,
): XAiAcpSubagentUpdate | undefined {
  const rawInput = unknownRecord(toolCall.data.rawInput);
  const output = xAiToolOutputText(toolCall);

  if (isXAiGetSubagentOutputTool(toolCall, rawInput)) {
    // Its own step shows why it was refused.
    if (isRefusedPoll(toolCall)) return undefined;
    const several = polledTaskResults(toolCall);
    if (several !== undefined) {
      const children = several.filter(({ taskId }) =>
        new RegExp(`^${XAI_UUID_RE}$`, "i").test(taskId),
      );
      // One update names one child. Each child's own end also arrives as `subagent_finished`.
      const child = children.find(({ status }) => status !== "running") ?? children[0];
      if (child === undefined) return undefined;
      return {
        nativeTaskId: toolCall.toolCallId,
        prompt: "",
        title: null,
        model: null,
        status: child.status,
        childSessionId: child.taskId,
        result: child.result,
        // A command in the same poll keeps the step that shows its result.
        suppressNormalTool: children.length === several.length,
      };
    }
    // A mixed poll can request a child first but return a command. Trust the result.
    const returned = structuredTaskIdFromGetOutputTool(toolCall);
    if (returned !== undefined && !new RegExp(`^${XAI_UUID_RE}$`, "i").test(returned))
      return undefined;
    const taskIds = taskIdsFromGetOutputTool(toolCall, rawInput);
    // Prefer the completed task identity from the result/header over the first
    // requested task_ids entry (one call can poll multiple task_ids).
    const childSessionId =
      resultTaskIdFromGetOutputTool(toolCall, output) ??
      taskIds[0] ??
      extractXAiChildSessionId(output);
    if (childSessionId === null) return undefined;
    // Prefer the durable subagent row as the completion surface (Claude/Codex
    // style). Suppress the noisy TaskOutput tool card; monitor hydration is
    // handled separately via extractBackgroundTaskCompletion.
    return {
      nativeTaskId: toolCall.toolCallId,
      prompt: "",
      title: null,
      model: null,
      status: statusFromGetOutputTool(toolCall, output),
      childSessionId,
      result: resultFromGetOutputTool(toolCall, output),
      suppressNormalTool: true,
    };
  }

  if (!isXAiSpawnOrTaskTool(toolCall, rawInput)) return undefined;

  const childSessionId = extractXAiChildSessionId(output);
  const asyncSpawnAck = isXAiAsyncSpawnAck(output);
  const legacyResult =
    output
      ?.replace(new RegExp(`(?:^|\\n)\\s*Agent ID:\\s*${XAI_UUID_RE}[^\\n]*(?:\\n|$)`, "gi"), "\n")
      .replace(
        new RegExp(`(?:^|\\n)\\s*subagent_id:\\s*${XAI_UUID_RE}[^\\n]*(?:\\n|$)`, "gi"),
        "\n",
      )
      .trim() || null;

  let status: "running" | "completed" | "failed";
  if (toolCall.status === "failed") {
    status = "failed";
  } else if (asyncSpawnAck) {
    // Spawn RPC completed, but the child is still running.
    status = "running";
  } else if (toolCall.status === "completed") {
    status = "completed";
  } else {
    status = "running";
  }

  const nativeType =
    nonEmptyString(rawInput?.subagent_type) ?? nonEmptyString(rawInput?.subagentType);

  return {
    nativeTaskId: toolCall.toolCallId,
    prompt: nonEmptyString(rawInput?.prompt) ?? "",
    title: nonEmptyString(rawInput?.description) ?? null,
    model: nonEmptyString(rawInput?.model) ?? null,
    ...(nativeType === undefined ? {} : { nativeType }),
    status,
    childSessionId,
    result: asyncSpawnAck ? null : legacyResult,
    suppressNormalTool: true,
  };
}

const XAiAskUserQuestionOption = Schema.Struct({
  label: Schema.String,
  description: Schema.optional(Schema.String),
  preview: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
});

const XAiAskUserQuestion = Schema.Struct({
  id: Schema.optional(Schema.String),
  question: Schema.String,
  options: Schema.Array(XAiAskUserQuestionOption),
  multiSelect: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const XAiAskUserQuestionParams = Schema.Struct({
  sessionId: Schema.String,
  toolCallId: Schema.String,
  questions: Schema.Array(XAiAskUserQuestion),
  mode: Schema.Literals(["default", "plan"]),
});

const XAiWrappedAskUserQuestionParams = Schema.Struct({
  method: Schema.Literals(["x.ai/ask_user_question", "_x.ai/ask_user_question"]),
  params: XAiAskUserQuestionParams,
});

export const XAiAskUserQuestionRequest = Schema.Union([
  XAiAskUserQuestionParams,
  XAiWrappedAskUserQuestionParams,
]);

type XAiAskUserQuestionRequestParams = typeof XAiAskUserQuestionParams.Type;
type XAiAskUserQuestionRequest = typeof XAiAskUserQuestionRequest.Type;

// ---------------------------------------------------------------------------
// x.ai/exit_plan_mode — plan approval gate (mirrors Grok Build TUI plan window)
// ---------------------------------------------------------------------------

const XAiExitPlanModeParams = Schema.Struct({
  sessionId: Schema.String,
  toolCallId: Schema.String,
  planContent: Schema.optional(Schema.NullOr(Schema.String)),
});

const XAiWrappedExitPlanModeParams = Schema.Struct({
  method: Schema.Literals(["x.ai/exit_plan_mode", "_x.ai/exit_plan_mode"]),
  params: XAiExitPlanModeParams,
});

export const XAiExitPlanModeRequest = Schema.Union([
  XAiExitPlanModeParams,
  XAiWrappedExitPlanModeParams,
]);

type XAiExitPlanModeRequestParams = typeof XAiExitPlanModeParams.Type;
type XAiExitPlanModeRequest = typeof XAiExitPlanModeRequest.Type;

export function unwrapExitPlanModeParams(
  params: XAiExitPlanModeRequest,
): XAiExitPlanModeRequestParams {
  return "params" in params ? params.params : params;
}

/** The call that hands in a plan, which the chat shows as a plan card. */
export const isXAiPlanHandIn = (toolCall: AcpToolCallState): boolean =>
  toolCall.data.name === "exit_plan_mode" || /^CreatePlan\b/u.test(toolCall.title ?? "");

/** Empty-state copy when Grok exits plan mode without a plan file. */
export const XAI_EMPTY_PLAN_MARKDOWN =
  "# No plan written yet\n\n(The agent exited plan mode without writing a plan.)";

export function extractXAiExitPlanMarkdown(
  params: XAiExitPlanModeRequest,
  fallback?: string | null,
): string {
  const content = unwrapExitPlanModeParams(params).planContent;
  // Grok 2 repeats the plan's name and to-dos as front matter.
  const fromRequest =
    typeof content === "string"
      ? trimmed(content.replace(/^---\r?\n[\w-]+:[\s\S]*?\r?\n---\r?\n/u, ""))
      : undefined;
  if (fromRequest) {
    return fromRequest;
  }
  const fromFallback = fallback?.trim();
  if (fromFallback && fromFallback.length > 0) {
    return fromFallback;
  }
  return XAI_EMPTY_PLAN_MARKDOWN;
}

/**
 * The chat shows the plan as a card, and the person answers it in their next message. `abandoned`
 * would tell Grok that they dropped the plan, and it drops this text.
 */
export const XAI_PLAN_TAKEN = {
  outcome: "cancelled",
  feedback:
    "No changes yet: I can see the plan and am reading it. End your turn; I answer in my next message.",
} as const;

function normalizeFsPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

function pathHasTraversalSegment(normalized: string): boolean {
  return normalized.split("/").includes("..");
}

function addGrokSessionPrefix(
  prefixes: Set<string>,
  homeOrRoot: string,
  nestedGrokDir: boolean,
): void {
  const root = normalizeFsPath(homeOrRoot);
  if (!root) {
    return;
  }
  prefixes.add(nestedGrokDir ? `${root}/.grok/sessions/` : `${root}/sessions/`);
}

/** Injected host bits so these helpers stay off `process.platform` / `process.env`. */
export interface GrokPlanPathHost {
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}

function grokPlanSessionPrefixes(host: GrokPlanPathHost): ReadonlySet<string> {
  const { environment } = host;
  const prefixes = new Set<string>();
  addGrokSessionPrefix(prefixes, host.homeDirectory, true);
  addGrokSessionPrefix(prefixes, "~", true);
  addGrokSessionPrefix(prefixes, environment.HOME ?? "", true);
  addGrokSessionPrefix(prefixes, environment.USERPROFILE ?? "", true);
  // ACP mock and isolated Grok spawns use a HOME that is not the server process home.
  addGrokSessionPrefix(prefixes, "/tmp/mock-home", true);
  const grokHome = environment.GROK_HOME ?? "";
  addGrokSessionPrefix(prefixes, grokHome, false);
  addGrokSessionPrefix(prefixes, grokHome, true);
  return prefixes;
}

const CANONICAL_HOME_GROK_SESSION_PATH =
  /^(?:\/home\/[^/]+|\/Users\/[^/]+|[a-zA-Z]:\/Users\/[^/]+)\/\.grok\/sessions\/(?:[^/]+\/)+plan\.md$/;
const CASE_INSENSITIVE_CANONICAL_HOME_GROK_SESSION_PATH = new RegExp(
  CANONICAL_HOME_GROK_SESSION_PATH.source,
  "i",
);

/**
 * True when a path is Grok's session plan file under a Grok home
 * (`~/.grok/sessions/.../plan.md`, `$HOME/.grok/sessions/...`, or `$GROK_HOME/sessions/...`).
 * Deliberately does not match workspace files named `plan.md` (e.g. docs/plan.md
 * or a repo-local `.grok/sessions/.../plan.md`).
 */
export function isGrokPlanMarkdownPath(
  path: string | undefined | null,
  host: GrokPlanPathHost,
): boolean {
  if (typeof path !== "string") {
    return false;
  }
  const normalized = path.trim().replace(/\\/g, "/");
  const win32 = host.platform === "win32";
  const haystack = win32 ? normalized.toLowerCase() : normalized;
  if (
    normalized.length === 0 ||
    !haystack.endsWith("/plan.md") ||
    pathHasTraversalSegment(normalized)
  ) {
    return false;
  }
  for (const prefix of grokPlanSessionPrefixes(host)) {
    const needle = win32 ? prefix.toLowerCase() : prefix;
    if (!haystack.startsWith(needle)) {
      continue;
    }
    const rest = haystack.slice(needle.length);
    // Session layout: <home>/.grok/sessions/<encoded-cwd>/<session-id>/plan.md
    if (rest !== "plan.md" && rest.endsWith("plan.md")) {
      return true;
    }
  }
  return (
    win32 ? CASE_INSENSITIVE_CANONICAL_HOME_GROK_SESSION_PATH : CANONICAL_HOME_GROK_SESSION_PATH
  ).test(haystack);
}

/** Whether a tool call writes Grok's session plan file, which the chat shows as a plan card. */
export function writesGrokPlanFile(toolCall: AcpToolCallState, host: GrokPlanPathHost): boolean {
  const input = unknownRecord(toolCall.data.rawInput);
  return (
    [input?.content, input?.new_string].some((text) => typeof text === "string") &&
    isGrokPlanMarkdownPath(nonEmptyString(input?.file_path ?? input?.path), host)
  );
}

/**
 * Extract plan markdown from a Grok write/edit tool call targeting plan.md.
 * Used so T3 can show the plan while plan mode is still active (before exit).
 */
export function extractGrokPlanMarkdownFromToolCallData(
  data: Record<string, unknown> | undefined,
  host: GrokPlanPathHost,
): string | undefined {
  if (!data) {
    return undefined;
  }

  let sawPlanWrite = false;
  const takePlanText = (
    value: string | undefined,
    filePath: string | undefined,
  ): string | undefined => {
    if (!isGrokPlanMarkdownPath(filePath, host) || value === undefined) {
      return undefined;
    }
    sawPlanWrite = true;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const rawInput = data.rawInput;
  if (isRecord(rawInput)) {
    const filePath =
      (typeof rawInput.file_path === "string" ? rawInput.file_path : undefined) ??
      (typeof rawInput.path === "string" ? rawInput.path : undefined);
    const content = typeof rawInput.content === "string" ? rawInput.content : undefined;
    const fromRaw = takePlanText(content, filePath);
    if (fromRaw !== undefined) {
      return fromRaw;
    }
  }

  const content = data.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block) || block.type !== "diff") {
        continue;
      }
      const path = typeof block.path === "string" ? block.path : undefined;
      const newText = typeof block.newText === "string" ? block.newText : undefined;
      const fromDiff = takePlanText(newText, path);
      if (fromDiff !== undefined) {
        return fromDiff;
      }
    }
  }

  return sawPlanWrite ? "" : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length > 0 ? text : undefined;
}

function unwrapAskUserQuestionParams(
  params: XAiAskUserQuestionRequest,
): XAiAskUserQuestionRequestParams {
  return "params" in params ? params.params : params;
}

type XAiQuestion = XAiAskUserQuestionRequestParams["questions"][number];

// A card keeps no blank text and trims the rest, so answers are matched on the same trimmed text.
const xAiQuestionId = (question: XAiQuestion): string =>
  trimmed(question.id) ?? trimmed(question.question) ?? "question";
const xAiOptionLabel = (option: XAiQuestion["options"][number], index: number): string =>
  trimmed(option.label) ?? `Option ${index + 1}`;

export function extractXAiAskUserQuestions(
  params: XAiAskUserQuestionRequest,
): ReadonlyArray<UserInputQuestion> {
  return unwrapAskUserQuestionParams(params).questions.map((question) => ({
    id: xAiQuestionId(question),
    header: "Question",
    question: trimmed(question.question) ?? "Choose an answer.",
    multiSelect: question.multiSelect === true,
    options:
      question.options.length > 0
        ? question.options.map((option, index) => {
            const label = xAiOptionLabel(option, index);
            return { label, description: trimmed(option.description) ?? label };
          })
        : [{ label: "OK", description: "Continue" }],
  }));
}

export function extractXAiAskUserQuestionIdentity(params: XAiAskUserQuestionRequest): {
  readonly sessionId: string;
  readonly toolCallId: string;
} {
  const unwrapped = unwrapAskUserQuestionParams(params);
  return {
    sessionId: unwrapped.sessionId,
    toolCallId: unwrapped.toolCallId,
  };
}

interface XAiAskUserQuestionAnnotation {
  readonly preview?: string;
  readonly notes?: string;
}

interface XAiAskUserQuestionAcceptedResponse {
  readonly outcome: "accepted";
  readonly answers: Record<string, ReadonlyArray<string>>;
  readonly annotations?: Record<string, XAiAskUserQuestionAnnotation>;
}

interface XAiAskUserQuestionCancelledResponse {
  readonly outcome: "cancelled";
}

interface NormalizedXAiAnswer {
  readonly questionText: string;
  readonly selectedLabels: ReadonlyArray<string>;
  readonly annotation?: XAiAskUserQuestionAnnotation;
}

function answerValues(answer: unknown): ReadonlyArray<string> {
  if (Array.isArray(answer)) {
    return answer.flatMap((entry) => {
      const text = typeof entry === "string" ? trimmed(entry) : undefined;
      return text ? [text] : [];
    });
  }
  const text = typeof answer === "string" ? trimmed(answer) : undefined;
  return text ? [text] : [];
}

function normalizeAnswerForXAi(
  question: XAiQuestion,
  answer: unknown,
): NormalizedXAiAnswer | undefined {
  const values = answerValues(answer);
  if (values.length === 0) {
    return undefined;
  }

  const optionByLabel = new Map(
    question.options.map((option, index) => [xAiOptionLabel(option, index), option]),
  );
  const resolvedValues = values.map((value) => ({
    value,
    option: optionByLabel.get(value),
  }));
  const selectedLabels = resolvedValues.flatMap(({ option }) => (option ? [option.label] : []));
  const notes = resolvedValues.flatMap(({ option, value }) => (option ? [] : [value]));
  const preview =
    question.multiSelect === true
      ? undefined
      : resolvedValues.map(({ option }) => trimmed(option?.preview)).find((value) => value);

  const annotation =
    preview || notes.length > 0
      ? {
          ...(preview ? { preview } : {}),
          ...(notes.length > 0 ? { notes: notes.join("\n") } : {}),
        }
      : undefined;

  return {
    questionText: question.question,
    selectedLabels: selectedLabels.length > 0 ? selectedLabels : ["Other"],
    ...(annotation ? { annotation } : {}),
  };
}

function findQuestionAnswer(answers: ProviderUserInputAnswers, question: XAiQuestion): unknown {
  return answers[xAiQuestionId(question)] ?? answers[question.question];
}

export function makeXAiAskUserQuestionResponse(
  params: XAiAskUserQuestionRequest,
  answers: ProviderUserInputAnswers,
): XAiAskUserQuestionAcceptedResponse {
  const questions = unwrapAskUserQuestionParams(params).questions;
  const normalized = questions.flatMap((question) => {
    const entry = normalizeAnswerForXAi(question, findQuestionAnswer(answers, question));
    return entry ? [entry] : [];
  });
  const annotations = Object.fromEntries(
    normalized.flatMap((entry) =>
      entry.annotation ? [[entry.questionText, entry.annotation] as const] : [],
    ),
  );

  return {
    outcome: "accepted",
    answers: Object.fromEntries(
      normalized.map((entry) => [entry.questionText, entry.selectedLabels]),
    ),
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

export function makeXAiAskUserQuestionCancelledResponse(): XAiAskUserQuestionCancelledResponse {
  return { outcome: "cancelled" };
}

function promptIdFromResponse(response: EffectAcpSchema.PromptResponse): string | undefined {
  const meta = response._meta;
  if (meta === null || typeof meta !== "object") {
    return undefined;
  }
  const promptId = meta.promptId ?? meta.requestId;
  return typeof promptId === "string" && promptId.length > 0 ? promptId : undefined;
}

function normalizeXAiStopReason(value: string | undefined): EffectAcpSchema.StopReason {
  switch (value) {
    case "cancelled":
    case "end_turn":
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
      return value;
    default:
      return "end_turn";
  }
}

const tokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const isGrokTurnUsage = Schema.is(
  Schema.Struct({
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    totalTokens: tokenCount,
    cachedReadTokens: Schema.optional(tokenCount),
    cacheCreationTokens: Schema.optional(tokenCount),
    reasoningTokens: Schema.optional(tokenCount),
  }),
);

function grokPromptUsage(value: unknown): EffectAcpSchema.Usage | undefined {
  if (!isGrokTurnUsage(value)) return undefined;
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    totalTokens: value.totalTokens,
    ...(value.cachedReadTokens === undefined ? {} : { cachedReadTokens: value.cachedReadTokens }),
    ...(value.cacheCreationTokens === undefined
      ? {}
      : { cachedWriteTokens: value.cacheCreationTokens }),
    ...(value.reasoningTokens === undefined ? {} : { thoughtTokens: value.reasoningTokens }),
  };
}

function promptResponseFromXAi(
  notification: XAiPromptCompleteNotification,
  contextTokens?: number,
): EffectAcpSchema.PromptResponse {
  const stopReason = normalizeXAiStopReason(notification.stopReason);
  // Values originate from a decoded JSON-RPC payload, so they are JSON even
  // though the x.ai schema types agentResult as unknown.
  const meta: Record<string, Schema.Json> = {
    sessionId: notification.sessionId,
  };
  if (contextTokens !== undefined) meta.totalTokens = contextTokens;
  if (notification.stopReason === undefined) {
    meta[xAiStopReasonMissingMetaKey] = true;
  }
  if (notification.promptId !== undefined) {
    meta.promptId = notification.promptId;
    meta.requestId = notification.promptId;
  }
  if (notification.agentResult !== undefined) {
    meta.agentResult = notification.agentResult as Schema.Json;
  }
  const usage = grokPromptUsage(notification.usage);
  return {
    stopReason,
    ...(usage === undefined ? {} : { usage }),
    _meta: meta,
  };
}

/**
 * Grok settles a failed prompt with `stopReason: "error"` and the provider's
 * message in `agentResult` before its `session/prompt` RPC error arrives. The
 * completion wins the race, so it must carry the failure itself.
 */
function xAiPromptFailure(
  notification: XAiPromptCompleteNotification,
): EffectAcpErrors.AcpRequestError | null {
  if (notification.stopReason === "rate_limit") {
    return new EffectAcpErrors.AcpRequestError({
      code: xAiRateLimitedErrorCode,
      errorMessage: "Grok usage limit reached. Try again later.",
    });
  }
  if (notification.stopReason === "error") {
    // Grok's raw result is unbounded provider text: keep it only as the cause.
    const agentResult = nonEmptyString(notification.agentResult);
    return new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Grok ended the turn with an error.",
      operation: "receive-response",
      ...(agentResult === undefined ? {} : { cause: new XAiPromptFailureText(agentResult) }),
    });
  }
  return null;
}

/**
 * Grok's own text for a failed prompt. A plain Error rather than a schema
 * error so the unbounded provider text never becomes a structured attribute;
 * it is read back only at the presentation boundary.
 */
export class XAiPromptFailureText extends Error {}

const registerXAiPromptCompletionFallback = (
  pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>,
  sessionId: string,
  promptId: string,
) =>
  Deferred.make<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpRequestError>().pipe(
    Effect.tap((deferred) =>
      Ref.update(pendingRef, (pending) => [...pending, { sessionId, promptId, deferred }]),
    ),
    Effect.map((deferred) => ({ deferred, promptId })),
  );

const unregisterXAiPromptCompletionFallback = (
  pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>,
  deferred: Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpRequestError>,
) => Ref.update(pendingRef, (pending) => pending.filter((entry) => entry.deferred !== deferred));

const abortPendingPromptCompletions = (
  pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>,
  sessionId?: string,
) =>
  Ref.modify(pendingRef, (pending) => {
    const [toAbort, remaining] = pending.reduce<
      [ReadonlyArray<PendingXAiPromptCompletion>, ReadonlyArray<PendingXAiPromptCompletion>]
    >(
      ([aborting, kept], entry) =>
        sessionId === undefined || entry.sessionId === sessionId
          ? [[...aborting, entry], kept]
          : [aborting, [...kept, entry]],
      [[], []],
    );
    if (toAbort.length === 0) {
      return [Effect.void, pending] as const;
    }
    return [
      Effect.forEach(
        toAbort,
        (entry) =>
          Deferred.succeed(
            entry.deferred,
            promptResponseFromXAi({
              sessionId: entry.sessionId,
              promptId: entry.promptId,
              stopReason: "cancelled",
              agentResult: null,
            }),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
      remaining,
    ] as const;
  }).pipe(Effect.flatten);

const resolveXAiPromptCompletionFallback = ({
  pendingRef,
  completedPromptIdsRef,
  notification,
}: {
  readonly pendingRef: Ref.Ref<ReadonlyArray<PendingXAiPromptCompletion>>;
  readonly completedPromptIdsRef: Ref.Ref<ReadonlyArray<string>>;
  readonly notification: XAiPromptCompleteNotification;
}) =>
  Ref.get(completedPromptIdsRef).pipe(
    Effect.flatMap((completedPromptIds) => {
      if (
        notification.promptId !== undefined &&
        completedPromptIds.includes(notification.promptId)
      ) {
        return Effect.void;
      }
      return Ref.modify(pendingRef, (pending) => {
        const index =
          notification.promptId !== undefined
            ? pending.findIndex(
                (entry) =>
                  entry.sessionId === notification.sessionId &&
                  entry.promptId === notification.promptId,
              )
            : (() => {
                const sessionPendingIndexes = pending.flatMap((entry, entryIndex) =>
                  entry.sessionId === notification.sessionId ? [entryIndex] : [],
                );
                if (sessionPendingIndexes.length !== 1) {
                  return -1;
                }
                return sessionPendingIndexes[0] ?? -1;
              })();
        if (index < 0) {
          return [Effect.void, pending] as const;
        }
        const entry = pending[index];
        if (!entry) {
          return [Effect.void, pending] as const;
        }
        const failure = xAiPromptFailure(notification);
        const settle =
          failure !== null
            ? Deferred.fail(entry.deferred, failure).pipe(Effect.asVoid)
            : Deferred.succeed(
                entry.deferred,
                promptResponseFromXAi(notification, entry.lastResponseTokens),
              ).pipe(Effect.asVoid);
        return [settle, [...pending.slice(0, index), ...pending.slice(index + 1)]] as const;
      }).pipe(Effect.flatten);
    }),
  );

const rememberCompletedXAiPromptId = (
  completedPromptIdsRef: Ref.Ref<ReadonlyArray<string>>,
  response: EffectAcpSchema.PromptResponse,
  fallbackPromptId: string,
) => {
  const promptId = promptIdFromResponse(response) ?? fallbackPromptId;
  if (promptId.length === 0) {
    return Effect.void;
  }
  return Ref.update(completedPromptIdsRef, (completedPromptIds) => {
    if (completedPromptIds.includes(promptId)) {
      return completedPromptIds;
    }
    return [...completedPromptIds, promptId].slice(-completedXAiPromptIdLimit);
  });
};

const XAiMcpProgress = Schema.Struct({
  sessionId: Schema.String,
  total: Schema.Number,
  connected: Schema.Number,
});
const decodeXAiMcpServerName = Schema.decodeUnknownOption(
  Schema.Struct({ sessionId: Schema.String, name: Schema.String }),
);
const XAiMcpInitialized = Schema.Struct({ sessionId: Schema.String });

/** Longest wait of a prompt for SSHCode's tools. Grok says when a server failed, too. */
const TOOL_SERVER_WAIT = "30 seconds";

/**
 * Grok answers session/new and session/load before its tool servers are connected, and tells a
 * prompt sent meanwhile "Do not attempt to use tools from these servers yet". It takes that back
 * at the next prompt at the earliest, and not at all in a resumed session. Returns the wait that
 * a prompt makes for `server`.
 */
const trackXAiToolServer = Effect.fn("trackXAiToolServer")(function* (
  runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "handleExtNotification">,
  server: string,
  /** Gives a server's status to whoever else asked for it: the client keeps one handler. */
  passOn: (method: string, params: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>,
) {
  const connecting = new Map<
    string,
    { readonly ready: Deferred.Deferred<void>; readonly named: Set<string>; connected: number }
  >();
  const settle = (sessionId: string) =>
    Effect.suspend(() => {
      const waiting = connecting.get(sessionId);
      connecting.delete(sessionId);
      return waiting === undefined
        ? Effect.void
        : Deferred.succeed(waiting.ready, undefined).pipe(Effect.asVoid);
    });
  // A server is named once it is ready or has failed, and counted once its tools are listed,
  // in either order. Prompts are told to leave it alone until both happened.
  const settleOnceCounted = (sessionId: string) =>
    Effect.suspend(() => {
      const waiting = connecting.get(sessionId);
      return waiting?.named.has(server) === true && waiting.connected >= waiting.named.size
        ? settle(sessionId)
        : Effect.void;
    });
  yield* Effect.forEach(
    ["x.ai", "_x.ai"] as const,
    (prefix) =>
      Effect.all(
        [
          runtime.handleExtNotification(
            `${prefix}/mcp/init_progress`,
            XAiMcpProgress,
            ({ sessionId, total, connected }) =>
              Effect.suspend(() => {
                const waiting = connecting.get(sessionId);
                if (waiting !== undefined) waiting.connected = connected;
                else if (connected === 0 && total > 0)
                  connecting.set(sessionId, {
                    ready: Deferred.makeUnsafe<void>(),
                    named: new Set(),
                    connected,
                  });
                return settleOnceCounted(sessionId);
              }),
          ),
          runtime.handleExtNotification(`${prefix}/mcp/server_status`, Schema.Unknown, (params) =>
            Effect.suspend(() => {
              const status = Option.getOrUndefined(decodeXAiMcpServerName(params));
              if (status === undefined) return Effect.void;
              connecting.get(status.sessionId)?.named.add(status.name);
              return settleOnceCounted(status.sessionId);
            }).pipe(Effect.andThen(passOn(`${prefix}/mcp/server_status`, params))),
          ),
          runtime.handleExtNotification(
            `${prefix}/mcp_initialized`,
            XAiMcpInitialized,
            ({ sessionId }) => settle(sessionId),
          ),
        ],
        { discard: true },
      ),
    { discard: true },
  );
  return (sessionId: string) =>
    Effect.suspend(() => {
      const waiting = connecting.get(sessionId);
      return waiting === undefined
        ? Effect.void
        : Deferred.await(waiting.ready).pipe(
            Effect.timeoutOption(TOOL_SERVER_WAIT),
            Effect.andThen(settle(sessionId)),
          );
    });
});

const XAiScheduledTaskNotification = Schema.Struct({
  sessionId: Schema.String,
  update: Schema.Struct({ task_id: Schema.String }),
});

/**
 * Grok's own schedules (`scheduler_create`, `/loop`) run inside its process and wake the agent
 * each time. Reports them to the session as listed background work, so that its process is kept.
 */
const trackXAiSchedules = Effect.fn("trackXAiSchedules")(function* (
  runtime: Pick<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    "handleExtNotification" | "handleSessionUpdate"
  >,
) {
  type Handler = Parameters<typeof runtime.handleSessionUpdate>[0];
  const schedules = new Map<string, Set<string>>();
  let onSessionUpdate: Handler = () => Effect.void;
  const list = (sessionId: string) =>
    Effect.suspend(() =>
      onSessionUpdate({
        sessionId,
        update: { sessionUpdate: "state_update", state: "running", background: [] },
      }),
    );
  yield* Effect.forEach(
    ["x.ai", "_x.ai"] as const,
    (prefix) =>
      Effect.all(
        [
          runtime.handleExtNotification(
            `${prefix}/scheduled_task_created`,
            XAiScheduledTaskNotification,
            ({ sessionId, update }) => {
              const ids = schedules.get(sessionId) ?? new Set();
              schedules.set(sessionId, ids.add(update.task_id));
              return list(sessionId);
            },
          ),
          runtime.handleExtNotification(
            `${prefix}/scheduled_task_deleted`,
            XAiScheduledTaskNotification,
            ({ sessionId, update }) =>
              schedules.get(sessionId)?.delete(update.task_id) ? list(sessionId) : Effect.void,
          ),
        ],
        { discard: true },
      ),
    { discard: true },
  );
  return {
    /** Lists a session's schedules again: a resumed one names them before anyone listens for it. */
    relist: (sessionId: string) =>
      Effect.suspend(() => (schedules.get(sessionId)?.size ? list(sessionId) : Effect.void)),
    // Every state update replaces the whole list, so each one carries the schedules.
    handleSessionUpdate: (handler: Handler) =>
      Effect.suspend(() => {
        onSessionUpdate = (notification) => {
          const { sessionId, update } = notification;
          const ids = schedules.get(sessionId);
          if (update.sessionUpdate !== "state_update" || !ids?.size) return handler(notification);
          const scheduled = [...ids].map((taskId) => ({ type: "scheduled_task", taskId }));
          return handler({
            ...notification,
            update: { ...update, background: [...(update.background ?? []), ...scheduled] },
          });
        };
        return runtime.handleSessionUpdate(onSessionUpdate);
      }),
  };
});

/**
 * Grok-specific ACP runtime wrapper. Races `session/prompt` against root-matched
 * terminal notifications:
 * - session notification/update + `turn_completed` + matching `prompt_id`
 * - `x.ai/session/prompt_complete` (open-source fire-and-forget signal)
 * - `_x.ai/session/prompt_complete` (released-build alias)
 *
 * Pending entries are keyed by root sessionId + T3-injected promptId, so
 * foreign/child sessions and `task-completed-*` ids do not settle the root turn.
 */
export const makeXAiPromptCompletionRuntime = Effect.fn("makeXAiPromptCompletionRuntime")(
  function* (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    /** The tool server a prompt waits for; none when the session was given none. */
    options?: { readonly waitForServer?: string | undefined },
  ) {
    // Grok sends turn completion and other session updates (subagent_finished)
    // on the same extension methods, and the client keeps one handler per
    // method. This wrapper owns those methods, and a server's status while prompts
    // wait for one: it settles prompts itself, then passes each notification to the
    // handler registered on the wrapped runtime.
    const sessionNotificationHandlers = new Map<
      string,
      (params: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>
    >();
    const passOn = (method: string, params: unknown) =>
      Effect.suspend(() => sessionNotificationHandlers.get(method)?.(params) ?? Effect.void);
    const toolsReady =
      options?.waitForServer === undefined
        ? () => Effect.void
        : yield* trackXAiToolServer(runtime, options.waitForServer, passOn);
    const schedules = yield* trackXAiSchedules(runtime);
    const ownedMethods = new Set<string>([
      ...xAiSessionNotificationMethods,
      ...(options?.waitForServer === undefined ? [] : xAiMcpServerStatusMethods),
    ]);
    let nextPromptFallbackId = 0;
    const allocatePromptFallbackId = Effect.sync(() => {
      nextPromptFallbackId += 1;
      return `t3-xai-prompt-${nextPromptFallbackId}`;
    });
    const pendingXAiPromptCompletionsRef = yield* Ref.make<
      ReadonlyArray<PendingXAiPromptCompletion>
    >([]);
    const completedXAiPromptIdsRef = yield* Ref.make<ReadonlyArray<string>>([]);

    const settleFromPromptComplete = (notification: XAiPromptCompleteNotification) =>
      resolveXAiPromptCompletionFallback({
        pendingRef: pendingXAiPromptCompletionsRef,
        completedPromptIdsRef: completedXAiPromptIdsRef,
        notification,
      }).pipe(Effect.catch(() => Effect.void));

    yield* Effect.forEach(
      ["x.ai/session/prompt_complete", "_x.ai/session/prompt_complete"] as const,
      (method) =>
        runtime.handleExtNotification(
          method,
          XAiPromptCompleteNotification,
          settleFromPromptComplete,
        ),
      { discard: true },
    );

    yield* Effect.forEach(
      xAiSessionNotificationMethods,
      (method) =>
        runtime.handleExtNotification(method, Schema.Unknown, (params) =>
          decodeXAiSessionUpdateNotification(params).pipe(
            Effect.flatMap((notification) => {
              // Grok 1 can send the retry notice before it flushes the failed reply's text.
              // Its event ids preserve the original order, even within one millisecond.
              const { sessionId, update, _meta } = notification;
              if (update.sessionUpdate === "retry_state" && update.type === "retrying") {
                const retryEvent = sessionEventNumber(sessionId, _meta);
                if (retryEvent === undefined) return Effect.void;
                const id = update.prompt_id ?? update.promptId ?? unknownRecord(_meta)?.promptId;
                return Ref.update(pendingXAiPromptCompletionsRef, (pending) => {
                  const prompt = pending[0];
                  if (
                    pending.length !== 1 ||
                    prompt?.sessionId !== sessionId ||
                    (id !== undefined && id !== prompt.promptId)
                  )
                    return pending;
                  return [{ ...prompt, retryEvent: Math.max(retryEvent, prompt.retryEvent ?? 0) }];
                });
              }
              if (notification.update.sessionUpdate === "response_completed") {
                const usage = unknownRecord(notification.update.usage);
                const counts = [
                  usage?.input_tokens,
                  usage?.output_tokens,
                  usage?.cache_read_input_tokens ?? 0,
                  usage?.cache_creation_input_tokens ?? 0,
                ];
                if (
                  counts.every(
                    (n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
                  )
                ) {
                  const lastResponseTokens = counts.reduce((sum, n) => sum + n, 0);
                  return Ref.update(pendingXAiPromptCompletionsRef, (pending) =>
                    pending.map((entry) =>
                      entry.sessionId === notification.sessionId
                        ? { ...entry, lastResponseTokens }
                        : entry,
                    ),
                  );
                }
              }
              const complete = xAiPromptCompleteFromSessionUpdate(notification);
              return complete === null ? Effect.void : settleFromPromptComplete(complete);
            }),
            Effect.ignore,
            Effect.andThen(passOn(method, params)),
          ),
        ),
      { discard: true },
    );

    return {
      ...runtime,
      handleExtNotification: (method, payload, handler) =>
        ownedMethods.has(method)
          ? Effect.sync(() => {
              sessionNotificationHandlers.set(method, (params) =>
                Schema.decodeUnknownEffect(payload)(params).pipe(
                  Effect.mapError((error) =>
                    EffectAcpErrors.AcpProtocolParseError.fromSchemaError(
                      "decode-notification-payload",
                      method,
                      error,
                    ),
                  ),
                  Effect.flatMap(handler),
                ),
              );
            })
          : runtime.handleExtNotification(method, payload, handler),
      handleSessionUpdate: (handler) =>
        schedules.handleSessionUpdate((notification) => {
          const { sessionId, update, _meta } = notification;
          if (
            update.sessionUpdate === "agent_message_chunk" &&
            update.content.type === "text" &&
            _meta?.eventId !== undefined
          ) {
            const prompt = Ref.getUnsafe(pendingXAiPromptCompletionsRef).find(
              (entry) => entry.sessionId === sessionId && entry.promptId === _meta.promptId,
            );
            if (prompt?.retryEvent !== undefined) {
              const event = sessionEventNumber(sessionId, _meta);
              if (event !== undefined && event < prompt.retryEvent) return Effect.void;
            }
          }
          return handler(notification);
        }),
      prompt: (payload, promptOptions?) =>
        Effect.gen(function* () {
          const started = yield* runtime.start();
          yield* schedules.relist(started.sessionId);
          const promptId = yield* allocatePromptFallbackId;
          const fallback = yield* registerXAiPromptCompletionFallback(
            pendingXAiPromptCompletionsRef,
            started.sessionId,
            promptId,
          );
          const cancelledResponse = promptResponseFromXAi({
            sessionId: started.sessionId,
            promptId: fallback.promptId,
            stopReason: "cancelled",
            agentResult: null,
          });
          const promptRpcFiber = yield* toolsReady(started.sessionId).pipe(
            Effect.andThen(
              runtime.prompt(
                {
                  ...payload,
                  _meta: {
                    ...payload._meta,
                    promptId: fallback.promptId,
                    requestId: fallback.promptId,
                  },
                },
                promptOptions,
              ),
            ),
            Effect.forkChild,
          );
          return yield* Effect.raceFirst(
            Fiber.join(promptRpcFiber).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.succeed(cancelledResponse)
                  : Effect.failCause(cause),
              ),
            ),
            Deferred.await(fallback.deferred),
          ).pipe(
            Effect.map((response) => {
              if (response.usage != null) return response;
              const usage = grokPromptUsage(response._meta?.usage);
              return usage === undefined ? response : { ...response, usage };
            }),
            Effect.tap((response) =>
              rememberCompletedXAiPromptId(completedXAiPromptIdsRef, response, fallback.promptId),
            ),
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Fiber.interrupt(promptRpcFiber).pipe(Effect.ignore);
                yield* unregisterXAiPromptCompletionFallback(
                  pendingXAiPromptCompletionsRef,
                  fallback.deferred,
                );
              }),
            ),
          );
        }),
      cancel: Effect.gen(function* () {
        // Do not call start here: cancellation must be able to reach the
        // underlying runtime when startup is stalled. Pending entries already
        // carry their session ids, and this runtime owns all of them.
        yield* abortPendingPromptCompletions(pendingXAiPromptCompletionsRef);
        yield* runtime.cancel;
      }),
    } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
  },
);
