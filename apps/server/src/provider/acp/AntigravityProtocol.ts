import { GoogleAccountVerificationUrl } from "@t3tools/contracts";
import type {
  OrchestrationV2ProviderFailure,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderUserInputAnswers,
  UserInputQuestion,
} from "@t3tools/contracts";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { toolTitleWithDetail } from "@t3tools/shared/toolActivity";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as AcpWireSchema from "effect-acp/schema-v1";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  acpToolCallDiffPatch,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { acpPromptFailure, acpRequestErrorMessage } from "@t3tools/provider-acp/server/failure";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

const TOOL_TEXT_LIMIT = 8_000;
const DIFF_PATCH_TEXT_LIMIT = 32_000;
const TOOL_TEXT_TRUNCATED = "[Earlier output truncated]\n\n";
const DIFF_PATCH_TRUNCATED = "\n... [diff truncated]";
const QUESTION_LABEL_LIMIT = 512;

const NATIVE_TEXT_FIELDS = [
  "command",
  "CommandLine",
  "command_line",
  "commandLine",
  "cwd",
  "Cwd",
  "WorkingDirectory",
  "working_dir",
  "workingDir",
  "combinedOutput",
  "combined_output",
  "imagePath",
] as const;
const NATIVE_NUMBER_FIELDS = ["exitCode", "exit_code"] as const;
type NativeToolFields = Partial<
  Record<(typeof NATIVE_TEXT_FIELDS)[number], string> &
    Record<(typeof NATIVE_NUMBER_FIELDS)[number], number>
>;

/** Each field by itself: a model that writes `Cwd: null` must not hide the command beside it. */
function nativeToolFields(raw: unknown): NativeToolFields | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const fields: NativeToolFields = {};
  for (const name of NATIVE_TEXT_FIELDS) {
    const value = raw[name];
    if (typeof value === "string") fields[name] = value;
  }
  for (const name of NATIVE_NUMBER_FIELDS) {
    const value = raw[name];
    if (typeof value === "number" && Number.isInteger(value)) fields[name] = value;
  }
  return fields;
}
const decodeSingleAnswer = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Tuple([Schema.String])]),
);
const decodeToolCallContent = Schema.decodeUnknownOption(AcpWireSchema.ToolCallContent);
const isToolCallMeta = Schema.is(Schema.Record(Schema.String, Schema.Json));

/**
 * The agent goes on running a command after its prompt ends, and replies by itself when the
 * command finishes. A daemon may never finish.
 */
export function antigravityCommandOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  const input = toolCall.data.rawInput;
  return toolCall.kind === "execute" && !(Predicate.isObject(input) && input.IsDaemon === true);
}

/**
 * agy's own `schedule` timer. Its call stays in progress until the timer fires, then the agent
 * wakes by itself with no prompt open (agy 1.5.13).
 */
export function isAntigravityTimerTool(toolCall: AcpToolCallState): boolean {
  const input = toolCall.data.rawInput;
  return (
    toolCall.kind !== "execute" &&
    Predicate.isObject(input) &&
    typeof input.DurationSeconds === "number" &&
    typeof input.Prompt === "string"
  );
}

/** A timer, or a schedule that repeats: it wakes the agent each time and its call stays open. */
export function isAntigravityScheduleTool(toolCall: AcpToolCallState): boolean {
  const input = toolCall.data.rawInput;
  return (
    isAntigravityTimerTool(toolCall) ||
    (toolCall.kind !== "execute" &&
      Predicate.isObject(input) &&
      typeof input.CronExpression === "string" &&
      input.CronExpression.trim() !== "" &&
      typeof input.Prompt === "string")
  );
}

/** Native questions share the permission method, but their choices are not approvals. */
export function isAntigravityUserInputRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
): boolean {
  return request.toolCall.toolCallId.startsWith("interaction_");
}

export function selectAntigravityPermissionOptionId(
  request: EffectAcpSchema.RequestPermissionRequest,
  decision: ProviderApprovalDecision,
): string | undefined {
  if (decision === "cancel" || isAntigravityUserInputRequest(request)) {
    return undefined;
  }
  const kind =
    decision === "accept" ? "allow_once" : decision === "decline" ? "reject_once" : "allow_always";
  const option = request.options.find((entry) => entry.kind === kind);
  return option?.optionId.trim() ? option.optionId : undefined;
}

/** Copy truncated text so V8 cannot retain the original large string. */
const SECURITY_WARNING_META_KEY = "agy.security.warning";
const WARNING_TEXT_LIMIT = 512;
const decodeSecurityWarning = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
);

/**
 * The agent marks "Allow Always" on shell and web tools with a prompt injection
 * warning in `_meta`. Surface it as option text so both clients can show it.
 */
function antigravitySecurityWarning(option: EffectAcpSchema.PermissionOption): string | undefined {
  const meta = option._meta;
  if (!Predicate.isObject(meta)) return undefined;
  const warning = Option.getOrUndefined(decodeSecurityWarning(meta[SECURITY_WARNING_META_KEY]));
  const text = warning?.message?.trim() || warning?.title?.trim();
  if (!text) return undefined;
  return text.length > WARNING_TEXT_LIMIT
    ? copyBoundedText(`${text.slice(0, WARNING_TEXT_LIMIT - 3)}...`)
    : text;
}

/** Only advertise decisions that the native request can honor. */
export function antigravityApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  if (isAntigravityUserInputRequest(request)) return [];
  const options: ProviderApprovalOption[] = [];
  const optionWithKind = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.find((entry) => entry.kind === kind && entry.optionId.trim());
  const once = optionWithKind("allow_once");
  if (once) {
    options.push({ decision: "accept", label: "Allow once" });
  }
  const always = optionWithKind("allow_always");
  if (always) {
    const warning = antigravitySecurityWarning(always);
    options.push({
      decision: "acceptForSession",
      label: "Allow for this thread",
      ...(warning ? { warning } : {}),
    });
  }
  if (optionWithKind("reject_once")) {
    options.push({ decision: "decline", label: "Deny" });
  }
  options.push({ decision: "cancel", label: "Cancel" });
  return options;
}

function copyBoundedText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function boundQuestionText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${prefix}...`);
}

function questionLabel(option: EffectAcpSchema.PermissionOption): string {
  return boundQuestionText(option.name.trim() || option.optionId, QUESTION_LABEL_LIMIT);
}

export function extractAntigravityUserInputQuestion(
  request: EffectAcpSchema.RequestPermissionRequest,
): UserInputQuestion | undefined {
  if (!isAntigravityUserInputRequest(request) || request.options.length === 0) {
    return undefined;
  }
  const ids = new Set<string>();
  for (const option of request.options) {
    if (!option.optionId.trim() || ids.has(option.optionId)) {
      return undefined;
    }
    ids.add(option.optionId);
  }
  const question = request.toolCall.title?.trim() || "Choose an option.";
  return {
    id: request.toolCall.toolCallId,
    header: "Question",
    question: boundQuestionText(question, TOOL_TEXT_LIMIT),
    multiSelect: false,
    allowCustomAnswer: false,
    options: request.options.map((option) => ({
      value: option.optionId,
      label: questionLabel(option),
      description: questionLabel(option),
    })),
  };
}

/** Return undefined for an invalid answer so the adapter keeps the question open. */
export function makeAntigravityUserInputResponse(
  request: EffectAcpSchema.RequestPermissionRequest,
  answers: ProviderUserInputAnswers,
): EffectAcpSchema.RequestPermissionResponse | undefined {
  if (extractAntigravityUserInputQuestion(request) === undefined) {
    return undefined;
  }
  const answer = Option.getOrUndefined(decodeSingleAnswer(answers[request.toolCall.toolCallId]));
  const value = typeof answer === "string" ? answer : answer?.[0];
  if (value === undefined) {
    return undefined;
  }
  const exact = request.options.find((option) => option.optionId === value);
  if (exact) {
    return { outcome: { outcome: "selected", optionId: exact.optionId } };
  }
  const matchingLabels = request.options.filter((option) => questionLabel(option) === value);
  const option = matchingLabels.length === 1 ? matchingLabels[0] : undefined;
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : undefined;
}

function boundText(text: string, limit = TOOL_TEXT_LIMIT): string {
  return text.length <= limit
    ? text
    : copyBoundedText(`${TOOL_TEXT_TRUNCATED}${text.slice(-limit)}`);
}

function boundCommandOutput(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (
    text.length <= limit ||
    (text.length <= limit + TOOL_TEXT_TRUNCATED.length && text.startsWith(TOOL_TEXT_TRUNCATED))
  ) {
    return text;
  }
  const tail = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyBoundedText(`${TOOL_TEXT_TRUNCATED}${tail}`);
}

function boundDiffPatch(text: string, limit = DIFF_PATCH_TEXT_LIMIT): string {
  if (
    text.length <= limit ||
    (text.length <= limit + DIFF_PATCH_TRUNCATED.length && text.endsWith(DIFF_PATCH_TRUNCATED))
  ) {
    return text;
  }
  const head = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${head}${DIFF_PATCH_TRUNCATED}`);
}

/**
 * Computes a compact unified patch for ACP v1 diffs whose `oldText`/`newText` exceed
 * `TOOL_TEXT_LIMIT` before tail-truncation can erase early edits, and head-bounds v2
 * `patch.text` so diff headers (`---`/`+++`/`@@`) stay intact on subsequent sanitizations.
 */
function sanitizeAntigravityDiffContent(
  entry: Record<string, unknown>,
  updateKind: EffectAcpSchema.ToolKind | null | undefined,
  budget: ToolPayloadBudget,
): EffectAcpSchema.ToolCallContent | undefined {
  if (Array.isArray(entry.changes)) {
    const changes = entry.changes.flatMap((candidate) => {
      if (!Predicate.isObject(candidate)) return [];
      const operation =
        candidate.operation === "add" ||
        candidate.operation === "modify" ||
        candidate.operation === "delete"
          ? candidate.operation
          : undefined;
      const path = typeof candidate.path === "string" ? candidate.path.trim() : "";
      if (operation === undefined || path.length === 0) return [];
      const boundedPath = boundText(path);
      return [{ operation, path: boundedPath }];
    });
    if (changes.length === 0) return undefined;
    const rawPatch = Predicate.isObject(entry.patch) ? entry.patch : undefined;
    const rawPatchText = typeof rawPatch?.text === "string" ? rawPatch.text : undefined;
    const boundedPatch =
      rawPatchText !== undefined && budget.text > 0
        ? boundDiffPatch(rawPatchText, Math.min(DIFF_PATCH_TEXT_LIMIT, budget.text))
        : undefined;
    if (boundedPatch !== undefined) {
      budget.text -= boundedPatch.length;
    }
    const format =
      typeof rawPatch?.format === "string" && rawPatch.format.trim().length > 0
        ? boundText(rawPatch.format.trim(), 64)
        : "unified";
    return {
      type: "diff",
      changes,
      ...(boundedPatch === undefined ? {} : { patch: { format, text: boundedPatch } }),
    };
  }
  if (typeof entry.path !== "string" || typeof entry.newText !== "string") {
    return undefined;
  }
  const path = entry.path.trim();
  if (path.length === 0) return undefined;
  const oldText = typeof entry.oldText === "string" ? entry.oldText : undefined;
  const rawLength = (oldText?.length ?? 0) + entry.newText.length;
  if (
    (oldText?.length ?? 0) <= TOOL_TEXT_LIMIT &&
    entry.newText.length <= TOOL_TEXT_LIMIT &&
    rawLength <= budget.text
  ) {
    return Option.getOrUndefined(decodeToolCallContent(sanitizeToolValue(entry, budget, 0)));
  }
  const patchText = acpToolCallDiffPatch([entry]);
  const boundedPatch =
    patchText !== undefined && budget.text > 0
      ? boundDiffPatch(patchText, Math.min(DIFF_PATCH_TEXT_LIMIT, budget.text))
      : undefined;
  if (boundedPatch !== undefined) {
    budget.text -= boundedPatch.length;
  }
  const operation = updateKind === "delete" ? "delete" : oldText === undefined ? "add" : "modify";
  return {
    type: "diff",
    changes: [{ operation, path: boundText(path) }],
    ...(boundedPatch === undefined ? {} : { patch: { format: "unified", text: boundedPatch } }),
  };
}

// 1.5 runtimes report command output as `output` and repeat it as content `text`.
const OUTPUT_TEXT_FIELDS = new Set(["combinedOutput", "combined_output", "output", "text"]);

interface ToolPayloadBudget {
  nodes: number;
  text: number;
}

function sanitizeToolValue(
  value: unknown,
  budget: ToolPayloadBudget,
  depth: number,
  field?: string,
): unknown {
  if (depth > 12 || budget.nodes-- <= 0) {
    return undefined;
  }
  if (typeof value === "string") {
    if (/^data:image\//i.test(value) || budget.text <= 0) {
      return undefined;
    }
    const bound =
      field !== undefined && OUTPUT_TEXT_FIELDS.has(field) ? boundCommandOutput : boundText;
    const text = bound(value, Math.min(TOOL_TEXT_LIMIT, budget.text));
    budget.text -= text.length;
    return text;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const entry of value) {
      if (budget.nodes <= 0) break;
      const sanitized = sanitizeToolValue(entry, budget, depth + 1);
      if (sanitized !== undefined) result.push(sanitized);
    }
    return result;
  }
  if (!Predicate.isObject(value)) {
    return value;
  }
  if (value.type === "diff" && Array.isArray(value.changes)) {
    return sanitizeAntigravityDiffContent(value, undefined, budget);
  }
  const entries: Array<readonly [string, unknown]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (budget.nodes <= 0) break;
    if (
      (value.type === "image" && (key === "data" || key === "blob")) ||
      (key === "blob" &&
        typeof value.mimeType === "string" &&
        value.mimeType.startsWith("image/")) ||
      ((key === "formatted_output" || key === "formattedOutput") &&
        (entry === value.combinedOutput || entry === value.combined_output))
    ) {
      continue;
    }
    const sanitized = sanitizeToolValue(entry, budget, depth + 1, key);
    if (sanitized !== undefined) entries.push([key, sanitized]);
  }
  return Object.fromEntries(entries);
}

/** Bound both retained raw events and display data before they enter the event stream. */
export function sanitizeAntigravityToolPayload(payload: unknown): unknown {
  return sanitizeToolValue(payload, { nodes: 512, text: 64_000 }, 0);
}

/** The runtime uses this before it retains tool state or dispatches raw callbacks. */
const ANTIGRAVITY_CLIENT_READ_TITLES = new Set([
  "Running client_view_file",
  "Run client_view_file?",
]);

function antigravityClientReadPath(update: {
  readonly title?: string | null;
  readonly locations?: ReadonlyArray<{ readonly path: string }> | null;
  readonly rawInput?: unknown;
}): string | undefined {
  if (!update.title || !ANTIGRAVITY_CLIENT_READ_TITLES.has(update.title)) return undefined;
  const target =
    update.locations?.[0]?.path ??
    (Predicate.isObject(update.rawInput) ? update.rawInput.absolute_path : undefined);
  return typeof target === "string" && target ? target : undefined;
}

/**
 * The agent never completes a subagent's `client_view_file` call, then fails every open call
 * with the next unrelated step error. Report reads T3 served as completed instead.
 */
export function makeAntigravityReadRepair() {
  type Outcome = "served" | "refused";
  const openReads = new Map<
    string,
    { readonly path: string; readonly sessionId: string; outcome?: Outcome }
  >();
  // The agent runs a client tool in a background task, so its request can precede the announcement.
  const earlyOutcomes: Array<{ readonly path: string; readonly outcome: Outcome }> = [];
  return {
    /** Earlier turns' rows are already settled, and their unanswered reads must not take credit. */
    reset: () => {
      openReads.clear();
      earlyOutcomes.length = 0;
    },
    /**
     * Each `fs/read_text_file` request answers the oldest open read of its path, in order.
     * Returns the call a served read completes, so T3 can report it without waiting.
     */
    attempted: (path: string, served: boolean) => {
      const outcome = served ? "served" : "refused";
      for (const [toolCallId, read] of openReads) {
        if (read.path !== path || read.outcome !== undefined) continue;
        read.outcome = outcome;
        return served ? { sessionId: read.sessionId, toolCallId } : undefined;
      }
      earlyOutcomes.push({ path, outcome });
      return undefined;
    },
    repair: (
      notification: EffectAcpSchema.SessionNotification,
    ): EffectAcpSchema.SessionNotification => {
      const update = notification.update;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return notification;
      }
      const path = antigravityClientReadPath(update);
      if (path !== undefined && !openReads.has(update.toolCallId)) {
        const early = earlyOutcomes.findIndex((entry) => entry.path === path);
        const outcome = early === -1 ? undefined : earlyOutcomes.splice(early, 1)[0]?.outcome;
        const sessionId = notification.sessionId;
        openReads.set(
          update.toolCallId,
          outcome === undefined ? { path, sessionId } : { path, sessionId, outcome },
        );
      }
      const read = openReads.get(update.toolCallId);
      if (update.status === "pending" || update.status === "in_progress") {
        return read?.outcome === "served"
          ? { ...notification, update: { ...update, status: "completed" } }
          : notification;
      }
      if (update.status !== "completed" && update.status !== "failed") return notification;
      openReads.delete(update.toolCallId);
      if (update.status === "completed" || read?.outcome !== "served") return notification;
      const { rawOutput: _stepError, ...rest } = update;
      return { ...notification, update: { ...rest, status: "completed" } };
    },
  };
}

/** Carries a whole plan past the limits on tool data, which would cut a long one. */
const WRITTEN_PLAN_META = "sshcode/writtenPlan";
const WRITTEN_PLAN_LIMIT = 200_000;

/** agy asks for an answer to a document it writes, most of all its `/plan`, in the file's metadata. */
const asksForApproval = (rawInput: unknown) =>
  Predicate.isObject(rawInput) &&
  Predicate.isObject(rawInput.ArtifactMetadata) &&
  rawInput.ArtifactMetadata.RequestFeedback === true;

function writtenPlan(
  update: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "tool_call" | "tool_call_update" }
  >,
): string | undefined {
  if (update.status !== "completed" || !asksForApproval(update.rawInput)) return undefined;
  const diff = update.content?.find((entry) => entry.type === "diff");
  const text: unknown = diff !== undefined && "newText" in diff ? diff.newText : undefined;
  return typeof text === "string" ? text.slice(0, WRITTEN_PLAN_LIMIT) : undefined;
}

/**
 * The plan of agy's `/plan`, which it writes to a file in a folder of its own and is told not to
 * repeat in its reply.
 */
export const antigravityPlanFile: NonNullable<AcpAdapterV2Flavor["planFile"]> = (toolCall) => {
  if (toolCall.kind !== "edit" || !asksForApproval(toolCall.data.rawInput)) return undefined;
  const { meta } = toolCall.data;
  const markdown = Predicate.isObject(meta) ? meta[WRITTEN_PLAN_META] : undefined;
  if (typeof markdown === "string") return { markdown };
  // Written without telling its text: the file's own row then shows it.
  return toolCall.status === "completed" ? undefined : {};
};

export function normalizeAntigravitySessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return notification;
  }
  const contentBudget = { nodes: 512, text: 32_000 };
  const content = update.content?.flatMap((entry) => {
    if (entry.type === "diff") {
      const sanitizedDiff = sanitizeAntigravityDiffContent(entry, update.kind, contentBudget);
      return sanitizedDiff === undefined ? [] : [sanitizedDiff];
    }
    const decoded = Option.getOrUndefined(
      decodeToolCallContent(sanitizeToolValue(entry, contentBudget, 0)),
    );
    return decoded === undefined ? [] : [decoded];
  });
  const sanitizedMeta = sanitizeAntigravityToolPayload(update._meta);
  const plan = writtenPlan(update);
  const meta =
    plan === undefined
      ? sanitizedMeta
      : { ...(Predicate.isObject(sanitizedMeta) ? sanitizedMeta : {}), [WRITTEN_PLAN_META]: plan };
  return {
    ...notification,
    update: {
      ...update,
      ...(typeof update.title === "string" ? { title: boundText(update.title) } : {}),
      ...(update.rawInput !== undefined
        ? { rawInput: sanitizeAntigravityToolPayload(update.rawInput) }
        : {}),
      ...(update.rawOutput !== undefined
        ? { rawOutput: sanitizeAntigravityToolPayload(update.rawOutput) }
        : {}),
      ...(update.content !== undefined ? { content: content ?? [] } : {}),
      ...(meta !== undefined ? { _meta: isToolCallMeta(meta) ? meta : null } : {}),
    },
  };
}

function antigravityUpdateSteps(
  rawInput: unknown,
):
  | Extract<EffectAcpSchema.SessionUpdate, { readonly sessionUpdate: "plan" }>["entries"]
  | undefined {
  if (!Predicate.isObject(rawInput) || !Array.isArray(rawInput.steps)) return undefined;
  const steps: ReadonlyArray<unknown> = rawInput.steps;
  return steps.flatMap((step) =>
    Predicate.isObject(step) && typeof step.title === "string"
      ? [
          {
            content: step.title,
            priority: "medium",
            status:
              step.status === "done"
                ? "completed"
                : step.status === "skipped"
                  ? "cancelled"
                  : step.status === "in_progress"
                    ? "in_progress"
                    : "pending",
          },
        ]
      : [],
  );
}

/**
 * agy reports its update_steps checklist only as tool calls, never as ACP `plan` updates. Each
 * call carrying steps becomes a plan update; its other updates name it by id only and are dropped.
 */
export function makeAntigravityUpdateStepsPlans() {
  const calls = new Set<string>();
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): EffectAcpSchema.SessionNotification | undefined => {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    const key = `${notification.sessionId}\u0000${update.toolCallId}`;
    if (
      typeof update.title === "string" &&
      /^(?:Run|Running) (?:default_api:)?update_steps\??$/.test(update.title) &&
      (update.kind === undefined || update.kind === null || update.kind === "other")
    ) {
      calls.add(key);
    }
    if (!calls.has(key)) return notification;
    if (update.status === "completed" || update.status === "failed") calls.delete(key);
    const entries = antigravityUpdateSteps(update.rawInput);
    return entries === undefined
      ? undefined
      : { ...notification, update: { sessionUpdate: "plan", entries } };
  };
}

function localImagePath(imagePath: string | undefined): string | undefined {
  if (!imagePath || imagePath.length > TOOL_TEXT_LIMIT) {
    return undefined;
  }
  const path = imagePath.trim();
  if (!isWorkspaceImagePreviewPath(path)) {
    return undefined;
  }
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return undefined;
      const pathname = decodeURIComponent(url.pathname);
      return /^\/[a-z]:\//i.test(pathname) ? pathname.slice(1) : pathname;
    } catch {
      return undefined;
    }
  }
  return /^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path) ? undefined : path;
}

function antigravityOrchestrationToolTitle(
  rawTitle: string | undefined,
  rawInput: unknown,
): string | undefined {
  if (rawTitle === undefined) return undefined;
  const input = Predicate.isObject(rawInput) ? rawInput : undefined;
  if (/^Run(?:ning)? manage_task\b/u.test(rawTitle)) {
    const action = typeof input?.Action === "string" ? input.Action.toLowerCase() : "";
    switch (action) {
      case "list":
        return "List background tasks";
      case "status":
        return "Check background task";
      case "kill":
        return "Stop background task";
      case "send_input":
        return "Send input to background task";
      default:
        return "Manage background task";
    }
  }
  if (/^Run(?:ning)? manage_subagents\b/u.test(rawTitle)) {
    const action = typeof input?.Action === "string" ? input.Action.toLowerCase() : "";
    switch (action) {
      case "list":
        return "List subagents";
      case "kill":
        return "Stop subagent";
      case "kill_all":
        return "Stop all subagents";
      default:
        return "Manage subagents";
    }
  }
  if (/^Run(?:ning)? schedule\b/u.test(rawTitle)) {
    if (typeof input?.DurationSeconds === "number") return "Set timer";
    if (typeof input?.CronExpression === "string") return "Schedule recurring job";
    return "Schedule task";
  }
  if (/^Run(?:ning)? run_workflow\b/u.test(rawTitle))
    return toolTitleWithDetail("Workflow", input?.Description);
  if (/^Run(?:ning)? define_subagent\b/u.test(rawTitle))
    return toolTitleWithDetail("Define subagent", input?.Name);
  if (/^Run(?:ning)? ask_question\b/u.test(rawTitle)) return "Asked a question";
  if (/^Run(?:ning)? send_message\b/u.test(rawTitle)) return "Message an agent";
  if (/^Run(?:ning)? swarm\b/u.test(rawTitle)) {
    switch (input?.action) {
      case "status":
        return "Check the swarm";
      case "models":
        return "List models for the swarm";
      case "model":
        return toolTitleWithDetail("Change a swarm worker's model", input.name);
      case "kill":
        return toolTitleWithDetail("Stop swarm worker", input.name);
      case "title":
        return toolTitleWithDetail("Name the swarm", input.title);
      default:
        return undefined;
    }
  }
  return undefined;
}

const firstNonEmpty = (...values: ReadonlyArray<string | undefined>): string | undefined => {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
};

const inputCommand = (input: NativeToolFields | undefined) =>
  firstNonEmpty(input?.CommandLine, input?.command_line, input?.commandLine, input?.command);

/** The whole command to approve, which agy sends in a field of its own. */
export function antigravityApprovalPrompt({
  toolCall,
}: EffectAcpSchema.RequestPermissionRequest): string | undefined {
  if (toolCall.kind !== "execute") return undefined;
  const input = nativeToolFields(toolCall.rawInput);
  return inputCommand(input);
}

export function normalizeAntigravityToolCall(toolCall: AcpToolCallState): AcpToolCallState {
  const input = nativeToolFields(toolCall.data.rawInput);
  const output = nativeToolFields(toolCall.data.rawOutput);
  const nativeCommand = firstNonEmpty(
    inputCommand(input),
    output?.commandLine,
    output?.command_line,
    toolCall.command,
  );
  const command = nativeCommand ? boundText(nativeCommand) : undefined;
  const nativeCwd = firstNonEmpty(
    input?.Cwd,
    input?.WorkingDirectory,
    input?.working_dir,
    input?.workingDir,
    input?.cwd,
    output?.workingDir,
    output?.working_dir,
  );
  const cwd = nativeCwd ? boundText(nativeCwd) : undefined;
  const nativeOutput = output?.combinedOutput ?? output?.combined_output;
  const aggregatedOutput =
    nativeOutput === undefined ? undefined : boundCommandOutput(nativeOutput);
  const exitCode = output?.exitCode ?? output?.exit_code;
  const imagePath = localImagePath(output?.imagePath);
  const sanitizedData = sanitizeAntigravityToolPayload(toolCall.data);
  const data: Record<string, unknown> = Predicate.isObject(sanitizedData) ? sanitizedData : {};
  const kind = toolCall.kind ?? (command !== undefined ? "execute" : undefined);
  const { meta } = toolCall.data;
  if (Predicate.isObject(meta) && typeof meta[WRITTEN_PLAN_META] === "string") data.meta = meta;
  if (kind !== undefined) data.kind = kind;
  if (command !== undefined) data.command = command;
  if (cwd !== undefined) data.cwd = cwd;
  if (imagePath !== undefined) data.imagePath = imagePath;
  if (kind === "execute") {
    data.item = {
      ...(Predicate.isObject(data.item) ? data.item : {}),
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }
  // agy takes the length of a `schedule` timer as text or as a number. Everything here reads a number.
  const { rawInput } = data;
  if (
    Predicate.isObject(rawInput) &&
    typeof rawInput.DurationSeconds === "string" &&
    /^\s*\d+\s*$/u.test(rawInput.DurationSeconds)
  ) {
    data.rawInput = { ...rawInput, DurationSeconds: Number(rawInput.DurationSeconds) };
  }
  const rawTitle = typeof data.title === "string" ? data.title : toolCall.title;
  const orchestrationTitle = antigravityOrchestrationToolTitle(rawTitle, data.rawInput);
  if (
    orchestrationTitle !== undefined &&
    typeof data.title !== "string" &&
    rawTitle !== undefined
  ) {
    data.title = boundText(rawTitle);
  }
  const title =
    orchestrationTitle ?? (toolCall.title !== undefined ? boundText(toolCall.title) : undefined);
  // agy marks the tool call complete once the command returns, even for a nonzero shell exit.
  const commandFailed =
    kind === "execute" &&
    toolCall.status === "completed" &&
    exitCode !== undefined &&
    exitCode !== 0;
  return {
    ...toolCall,
    ...(commandFailed ? { status: "failed" } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(command !== undefined
      ? { detail: command }
      : toolCall.detail !== undefined
        ? { detail: boundText(toolCall.detail) }
        : {}),
    data,
  };
}

/** Only commands still running after end_turn become background tasks. */
export function isAntigravityOpenCommand(toolCall: AcpToolCallState): boolean {
  return toolCall.kind === "execute" && toolCall.status === "inProgress";
}

const ANTIGRAVITY_SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  // agy 1.5 auto-approved calls.
  "Run invoke_subagent",
]);

/** The ACP agent reports subagent calls as ordinary tools without child IDs or models. */
export function classifyAntigravitySubagentToolCall(
  toolCall: AcpToolCallState,
  rawPayload?: unknown,
): "subagent" | "mcp" | undefined {
  if (
    (toolCall.kind !== undefined && toolCall.kind !== "other") ||
    toolCall.title === undefined ||
    !ANTIGRAVITY_SUBAGENT_TITLES.has(toolCall.title)
  )
    return undefined;
  const update = Predicate.isObject(rawPayload) ? rawPayload.update : undefined;
  const meta = Predicate.isObject(update) ? update._meta : toolCall.data.meta;
  return Predicate.isObject(meta) && meta.is_mcp_tool_call === true ? "mcp" : "subagent";
}

/** History sends a completed start before the separate result and its final status. */
export function isAntigravitySubagentReplayStart(rawPayload: unknown): boolean {
  const update = Predicate.isObject(rawPayload) ? rawPayload.update : undefined;
  return (
    Predicate.isObject(update) &&
    update.sessionUpdate === "tool_call" &&
    update.status === "completed" &&
    (update.rawOutput === undefined || update.rawOutput === null)
  );
}

export function antigravitySubagentOutput(toolCall: AcpToolCallState): string | undefined {
  const output = toolCall.data.rawOutput;
  return typeof output === "string" && output.trim() ? boundText(output.trim()) : undefined;
}

/** agy's own title, which `normalizeAntigravityToolCall` keeps when it shows a plainer one. */
const nativeTitle = (tool: AcpToolCallState) =>
  (typeof tool.data.title === "string" ? tool.data.title : (tool.title ?? "")).trim();

/** Native metadata survives renamed tools. Older agy versions only supply the title. */
function swarmTool(tool: AcpToolCallState) {
  const { meta, rawInput } = tool.data;
  if (Predicate.isObject(meta) && meta.is_mcp_tool_call === true) return undefined;
  const native = Predicate.isObject(meta) ? meta.antigravity : undefined;
  const swarm =
    Predicate.isObject(native) && Predicate.isObject(native.swarm) ? native.swarm : undefined;
  const name =
    swarm?.tool ??
    /^Run(?:ning)? (swarm|post_message|swarm_wait|send_message|manage_subagents|read_board)\??$/u.exec(
      nativeTitle(tool),
    )?.[1];
  if (
    name === undefined ||
    (tool.kind !== undefined &&
      tool.kind !== "other" &&
      !(name === "swarm_wait" && tool.kind === "think") &&
      !(name === "read_board" && tool.kind === "read"))
  )
    return undefined;
  const input = Predicate.isObject(rawInput) ? rawInput : {};
  return { name, input, action: swarm?.action ?? input.action };
}

export function antigravityToolMayChangeSubagents(tool: AcpToolCallState) {
  const swarm = swarmTool(tool);
  if (swarm === undefined || (swarm.name === "swarm" && swarm.action === "add")) return false;
  return (
    tool.status === "completed" || (swarm.name === "swarm_wait" && tool.status === "inProgress")
  );
}

/** A completed swarm add is a launch acknowledgement. A batch shares one native task id. */
export function antigravitySwarmWorker(toolCall: AcpToolCallState) {
  const swarm = swarmTool(toolCall);
  if (swarm?.name !== "swarm" || swarm.action !== "add") return undefined;
  const { input } = swarm;
  const output = toolCall.data.rawOutput;
  const model =
    (Predicate.isObject(output) && nonEmptyRawField(output, ["model"])) ||
    nonEmptyRawField(input, ["model"]);
  const child = Predicate.isObject(output)
    ? nonEmptyRawField(output, ["conversation_id"])
    : undefined;
  const brief = nonEmptyRawField(input, ["brief"]);
  // The requested worker count can be arbitrarily large. Only take the supplied tasks.
  const tasks = Array.isArray(input.tasks)
    ? input.tasks
        .slice(0, 64)
        .flatMap((task: unknown) =>
          typeof task === "string" && task.trim() ? [boundText(task.trim())] : [],
        )
    : [];
  const batch = tasks.length > 1 || (typeof input.n === "number" && input.n > 1);
  const title = nonEmptyRawField(input, ["name"]) ?? (batch ? "Swarm workers" : "Swarm worker");
  return {
    title,
    childSessionId: !batch && child && /^[a-z0-9_-]{1,128}$/iu.test(child) ? child : null,
    prompt: boundText([brief, ...tasks].filter(Boolean).join("\n\n")) || title,
    model: model?.toLowerCase() === "inherit" ? undefined : model,
  };
}

function nonEmptyRawField(
  record: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return boundText(value.trim());
  }
  return undefined;
}

/** Extracts Role/TypeName, Prompt, and explicit Model from agy 1.5 `invoke_subagent` input. */
export function antigravitySubagentInput(toolCall: AcpToolCallState): {
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly model: string | undefined;
  readonly typeName: string | undefined;
} {
  const input = toolCall.data.rawInput;
  if (!Predicate.isObject(input)) {
    return { prompt: undefined, title: undefined, model: undefined, typeName: undefined };
  }
  const prompt = nonEmptyRawField(input, ["Prompt", "prompt"]);
  const typeName = nonEmptyRawField(input, ["TypeName", "typeName", "type_name"]);
  const title = nonEmptyRawField(input, ["Role", "role"]) ?? typeName;
  const rawModel = nonEmptyRawField(input, ["Model", "model"]);
  const model =
    rawModel !== undefined && rawModel.toLowerCase() !== "inherit" ? rawModel : undefined;
  return { prompt, title, model, typeName };
}

/** agy hands image requests to this built-in child; it runs Google's image model, not the chat's. */
export const ANTIGRAVITY_IMAGE_GENERATOR_TYPE = "image-generator";

/**
 * `agy acp` reports uncached input tokens in `usage.inputTokens` alongside
 * `cachedReadTokens` and `cachedWriteTokens`, so `totalTokens` equals
 * `inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens`.
 * `TurnTokenUsage` expects `inputTokens` to include cache read and write tokens.
 */
export function normalizeAntigravityPromptUsage(
  usage: EffectAcpSchema.Usage,
): EffectAcpSchema.Usage {
  const cachedRead = usage.cachedReadTokens ?? 0;
  const cachedWrite = usage.cachedWriteTokens ?? 0;
  if (cachedRead === 0 && cachedWrite === 0) return usage;
  const uncachedTotal = usage.inputTokens + cachedRead + cachedWrite + usage.outputTokens;
  if (usage.totalTokens === uncachedTotal) {
    return {
      ...usage,
      inputTokens: usage.inputTokens + cachedRead + cachedWrite,
    };
  }
  return usage;
}

// The runtime spells the wait to its two largest units, rounded down, or names the UTC minute.
const RUNTIME_QUOTA_NOTICE =
  /^Usage Limit Reached\n\nYou have reached your current quota for this period\.(?: Your limit will reset (?:in ((?:\d+ (?:day|hour|minute|second)s?)(?:, \d+ (?:day|hour|minute|second)s?)?)|on ([A-Z][a-z]{2}) (\d{1,2}), (\d{4}) (\d{2}):(\d{2}) UTC)\.)?$/u;
const RUNTIME_QUOTA_UNIT_MILLIS: Readonly<Record<string, number>> = {
  day: 86_400_000,
  hour: 3_600_000,
  minute: 60_000,
  second: 1_000,
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function runtimeQuotaResetAt(match: RegExpExecArray, now: DateTime.Utc): string | undefined {
  const [, wait, month, day, year, hour, minute] = match;
  if (wait !== undefined) {
    const units = wait.split(", ").map((part) => {
      const [amount, unit] = part.split(" ");
      return {
        amount: Number(amount),
        millis: RUNTIME_QUOTA_UNIT_MILLIS[unit!.replace(/s$/u, "")]!,
      };
    });
    // One more of the smallest unit shown keeps the rounded-down wait from ending early.
    const millis =
      units.reduce((total, unit) => total + unit.amount * unit.millis, 0) +
      Math.min(...units.map((unit) => unit.millis));
    return DateTime.formatIso(DateTime.add(now, { milliseconds: millis }));
  }
  const monthIndex = month === undefined ? -1 : MONTHS.indexOf(month);
  if (monthIndex < 0) return undefined;
  const iso = `${year}-${String(monthIndex + 1).padStart(2, "0")}-${day!.padStart(2, "0")}T${hour}:${minute}:00.000Z`;
  return Option.getOrUndefined(Option.map(DateTime.make(iso), DateTime.formatIso));
}

// The agy CLI passes on Google's notice, with the wait as a Go duration ("4h33m33s", "42.5s").
const CLI_QUOTA_NOTICE =
  /^(?:⚠\s*)?Individual quota reached\.[^\n]*?\bResets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?\.?(?:\s*\nError ID: \S+)?$/iu;

function cliQuotaResetAt(match: RegExpExecArray, now: DateTime.Utc): string | undefined {
  const [, hours, minutes, seconds] = match;
  if (hours === undefined && minutes === undefined && seconds === undefined) return undefined;
  const totalSeconds = (Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60 + Number(seconds ?? 0);
  return DateTime.formatIso(DateTime.add(now, { milliseconds: Math.round(totalSeconds * 1000) }));
}

// Google reports Go durations, including fractions and sub-second units.
const DELAY_UNITS: Record<string, number> = {
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
  ms: 1,
  us: 0.001,
  µs: 0.001,
  μs: 0.001,
  ns: 0.000001,
};
function quotaDelayResetAt(delay: string | undefined, now: DateTime.Utc) {
  if (!delay || delay.length > 128) return undefined;
  let millis = 0;
  let offset = 0;
  for (const part of delay.matchAll(/(\d+(?:\.\d+)?)(ms|ns|us|µs|μs|h|m|s)/gu)) {
    if (part.index !== offset) return undefined;
    millis += Number(part[1]) * DELAY_UNITS[part[2]!]!;
    offset += part[0].length;
  }
  if (offset !== delay.length || !Number.isSafeInteger(Math.round(millis))) return undefined;
  return Option.getOrUndefined(
    Option.map(DateTime.make(DateTime.toEpochMillis(now) + Math.round(millis)), DateTime.formatIso),
  );
}

const VerificationError = Schema.Struct({
  code: Schema.Literal(403),
  status: Schema.Literal("PERMISSION_DENIED"),
  details: Schema.Array(Schema.Unknown),
});
const QuotaError = Schema.Struct({
  code: Schema.Literal(429),
  status: Schema.Literal("RESOURCE_EXHAUSTED"),
  details: Schema.Array(Schema.Unknown),
});
const GoogleErrorResponse = Schema.Struct({ error: Schema.Union([VerificationError, QuotaError]) });
const decodeGoogleErrorResponse = Schema.decodeUnknownOption(GoogleErrorResponse);
const decodeGoogleErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(GoogleErrorResponse),
);
const decodeVerificationDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optional(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optional(Schema.Unknown) })),
    ),
  }),
);
const decodeQuotaDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("QUOTA_EXHAUSTED"),
    metadata: Schema.optional(
      Schema.Struct({
        quotaResetTimeStamp: Schema.optional(Schema.String),
        quotaResetDelay: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const decodeRetryInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.RetryInfo"),
    retryDelay: Schema.String,
  }),
);

const isGoogleAccountVerificationUrl = Schema.is(GoogleAccountVerificationUrl);

/** Extracts the HTTP error object when the agent includes it in diagnostic text. */
function googleErrorFromText(value: string) {
  const text = value.slice(0, 64_000);
  const start = text.search(/\{\s*"error"\s*:/u);
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString && char === "\\") i += 1;
    else if (char === '"') inString = !inString;
    else if (!inString && char === "{") depth += 1;
    else if (!inString && char === "}" && --depth === 0) {
      return Option.getOrUndefined(decodeGoogleErrorBody(text.slice(start, i + 1)));
    }
  }
  return undefined;
}

function googleFailure(
  error: NonNullable<EffectAcpSchema.PromptResponse["error"]>,
  now: DateTime.Utc,
) {
  const response =
    Option.getOrUndefined(decodeGoogleErrorResponse(error.data)) ??
    (typeof error.data === "string" ? googleErrorFromText(error.data) : undefined) ??
    googleErrorFromText(error.message);
  if (response === undefined) return undefined;
  if (response.error.code === 429) {
    const quota = response.error.details
      .map((detail) => decodeQuotaDetail(detail))
      .find(Option.isSome);
    if (quota === undefined) return undefined;
    const metadata = quota.value.metadata;
    const timestamp = metadata?.quotaResetTimeStamp;
    const reset =
      timestamp === undefined ? undefined : Option.getOrUndefined(DateTime.make(timestamp));
    const retry = response.error.details
      .map((detail) => decodeRetryInfo(detail))
      .find(Option.isSome);
    const resetAt =
      reset === undefined
        ? (quotaDelayResetAt(metadata?.quotaResetDelay, now) ??
          quotaDelayResetAt(retry?.value.retryDelay, now))
        : DateTime.formatIso(reset);
    return makeProviderFailure({
      class: "usage_limit",
      code: "antigravity_quota",
      message: "You have reached your Antigravity quota for this period.",
      ...(resetAt === undefined ? {} : { resetAt }),
    });
  }
  for (const detail of response.error.details) {
    const decoded = decodeVerificationDetail(detail);
    if (Option.isNone(decoded)) continue;
    const url = decoded.value.metadata?.validation_url;
    const message = "Verify your Google account, then try again.";
    return {
      ...makeProviderFailure({
        class: "permission_error",
        code: "VALIDATION_REQUIRED",
        message,
        summary: message,
        retryable: false,
      }),
      ...(isGoogleAccountVerificationUrl(url) ? { verificationUrl: url } : {}),
    };
  }
  return undefined;
}

// Match a single error even when agy appends another service's diagnostic.
const API_ERROR =
  /Error ([45]\d{2}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/su;
// The saved error is protobuf, whose length byte before the status name can be a letter.
// Known names are matched by themselves so that letter is not read as part of the code.
const KNOWN_STATUS_ERROR =
  /(CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code ([45]\d{2})\): ([^\p{Cc}]+)/u;
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code ([45]\d{2})\): ([^\p{Cc}]+)/u;

// A saved Claude thinking block with no valid signature is rejected on every later send.
// The protobuf length byte before "messages" can itself be a letter.
const INVALID_THINKING_SIGNATURE =
  /messages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/u;

function nativeApiFailure(text: string, reachedModel: boolean) {
  const api = API_ERROR.exec(text);
  const status = api === null ? (KNOWN_STATUS_ERROR.exec(text) ?? STATUS_ERROR.exec(text)) : null;
  if (api === null && status === null) return undefined;
  const statusCode = Number(api?.[1] ?? status?.[2]);
  const code = api?.[3] ?? status?.[1];
  const message = (api?.[2] ?? status?.[3])?.trim();
  const failure = makeProviderFailure({
    class: "provider_error",
    statusCode,
    code,
    message:
      message && !/^<(?:!doctype|html)/iu.test(message)
        ? message
        : `Antigravity returned HTTP ${statusCode}.`,
  });
  // A 404 before the first response can mean an unavailable model. Only a
  // documented transient edge failure in a live turn is safe to continue.
  if (
    statusCode === 404 &&
    code === "NOT_FOUND" &&
    reachedModel &&
    failure.class === "provider_error" &&
    failure.message === "Requested entity was not found."
  ) {
    return { ...failure, retryable: true };
  }
  return failure;
}

/**
 * agy (1.5.31) ends a turn whose history holds more inline media than one request can carry
 * with a reply that is only this warning, on an ordinary `end_turn`:
 * "⚠ agent executor error: generating and executing: resolving message[205] media:
 * mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824".
 * Its own summarization fails the same way ("pre-invocation hook: context summarization: …"),
 * and every later request resends that message, so the native session cannot go on.
 */
export const ANTIGRAVITY_MEDIA_LIMIT_CODE = "ANTIGRAVITY_MEDIA_LIMIT";
const MEDIA_LIMIT_DETAIL =
  "mediaresolve: request inline media budget exceeded: request media exceeds limit (\\d+)";
const MEDIA_LIMIT_ERROR = new RegExp(MEDIA_LIMIT_DETAIL, "u");
// The whole reply, so an answer that quotes the warning is left alone.
const MEDIA_LIMIT_REPLY = new RegExp(
  `^⚠\\uFE0F?[^\\S\\r\\n]*agent executor error: (?:[^:\\r\\n]{1,120}: ){0,8}${MEDIA_LIMIT_DETAIL}(?:\\s*\\r?\\nError ID: [\\w-]{1,128})?$`,
  "u",
);

/** The byte limit when `reply` is agy's media-limit warning and nothing else. */
export function antigravityMediaLimitReply(reply: string | null | undefined): string | undefined {
  const text = reply?.trim();
  if (!text || text.length > 2_048) return undefined;
  return MEDIA_LIMIT_REPLY.exec(text)?.[1];
}

function mediaLimitFailure(limit: string) {
  return makeProviderFailure({
    class: "provider_error",
    code: ANTIGRAVITY_MEDIA_LIMIT_CODE,
    message: `Antigravity's conversation holds more image data than one request can carry (request media exceeds limit ${limit} bytes). The next message starts a fresh Antigravity session with this chat's history.`,
    // The same native session fails the same way; only a fresh one can continue.
    retryable: false,
  });
}

/**
 * agy (1.6.3) ends a turn it could not finish with a reply that is only this line, on an
 * ordinary `end_turn`: "⚠ agent executor error: generating and executing: A response attempt
 * was blocked by content safety filters\nOutput retries exhausted after 4 attempts".
 */
const EXECUTOR_ERROR_REPLY =
  /^⚠\uFE0F?[^\S\r\n]*agent executor error: (?:generating and executing: )?([^\r\n]+(?:\r?\nOutput retries exhausted after \d+ attempts)?)(?:\s*\r?\nError ID: [\w-]{1,128})?$/u;

function executorErrorFailure(reply: string) {
  const message = reply.length > 4_096 ? undefined : EXECUTOR_ERROR_REPLY.exec(reply)?.[1]?.trim();
  if (!message) return undefined;
  if (/\bblocked by content safety filters\b/u.test(message)) {
    return makeProviderFailure({
      class: "provider_error",
      code: "SAFETY",
      message,
      summary:
        "Google's safety filter blocked every reply to this message. Try wording it differently.",
      retryable: false,
    });
  }
  return (
    nativeApiFailure(message, false) ?? makeProviderFailure({ class: "provider_error", message })
  );
}

/** What made agy try a model request again, from the text it records for the failed attempt. */
export function antigravityRetryFailure(
  detail: string,
  now: DateTime.Utc,
): OrchestrationV2ProviderFailure {
  return (
    antigravityPromptStopFailure({
      stopReason: "error",
      error: { code: -32603, message: detail },
      reachedModel: true,
      replyText: undefined,
      now,
    }) ?? makeProviderFailure({ class: "provider_error", message: detail, retryable: true })
  );
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/** Maps JSON-RPC prompt errors carrying agy's inline media limit so the session retires. */
export function antigravityPromptFailure(cause: unknown): OrchestrationV2ProviderFailure {
  if (isAcpRequestError(cause)) {
    const limit = MEDIA_LIMIT_ERROR.exec(acpRequestErrorMessage(cause).slice(0, 64_000))?.[1];
    if (limit !== undefined) return mediaLimitFailure(limit);
  }
  return acpPromptFailure(cause);
}

// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf length bytes and field tags can look like letters or digits on either side.
const STREAM_IDLE_TIMEOUT = /request failed: stream idle timeout(?![A-Za-z_])/u;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./u;
const TRANSPORT_ERROR_LINE =
  /(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/u;

/**
 * Antigravity reports a spent quota as an ordinary reply and then ends the prompt. Its managed
 * ACP runtime writes its own notice, "Usage Limit Reached\n\nYou have reached your current
 * quota for this period. Your limit will reset in 4 hours, 33 minutes.", and ends on `refusal`
 * (the SDK's QUOTA_EXHAUSTED stop), or on `end_turn` when the model call threw. The agy CLI
 * passes on Google's notice, "⚠ Individual quota reached. Please upgrade your subscription to
 * increase your limits. Resets in 4h33m33s.", and ends on `end_turn`; Google AI Ultra and Pro
 * word it alike, and Pro has also shown the request's error id on a line below. Only a reply
 * that is a notice and nothing else counts, so an answer quoting one is left alone.
 */
export function antigravityPromptStopFailure(input: {
  readonly stopReason: EffectAcpSchema.StopReason;
  readonly reachedModel?: boolean;
  readonly replyText: string | undefined;
  readonly error?: EffectAcpSchema.PromptResponse["error"];
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderFailure | undefined {
  if (input.stopReason === "error" && input.error != null) {
    const error = input.error;
    const reported = googleFailure(error, input.now);
    if (reported !== undefined) return reported;
    const mediaLimit = MEDIA_LIMIT_ERROR.exec(error.message.slice(0, 64_000))?.[1];
    if (mediaLimit !== undefined) return mediaLimitFailure(mediaLimit);
    const wrappedNotice = /RESOURCE_EXHAUSTED \(code 429\):[^\S\r\n]*([^\p{Cc}]+)/u.exec(
      error.message.slice(0, 64_000),
    )?.[1];
    const message = wrappedNotice?.trim() ?? error.message.trim();
    const notice = CLI_QUOTA_NOTICE.exec(message);
    const resetAt = notice === null ? undefined : cliQuotaResetAt(notice, input.now);
    if (resetAt !== undefined) {
      return makeProviderFailure({
        class: "usage_limit",
        code: "antigravity_quota",
        message,
        resetAt,
      });
    }
    if (input.reachedModel !== undefined) {
      if (INVALID_THINKING_SIGNATURE.test(error.message)) {
        return makeProviderFailure({
          class: "provider_error",
          code: "INVALID_THINKING_SIGNATURE",
          message:
            "Antigravity cannot reuse this conversation. Your next message starts a fresh session with this chat’s history.",
          retryable: true,
        });
      }
      const failure = nativeApiFailure(error.message, input.reachedModel);
      if (failure !== undefined) return failure;
    }
    // Only native error steps establish whether it is safe to continue from the model's work.
    if (
      input.reachedModel === undefined ||
      /(?:HTTP [45]\d\d|RESOURCE_EXHAUSTED|PERMISSION_DENIED)/u.test(error.message)
    )
      return undefined;
    const timeout = STREAM_IDLE_TIMEOUT.test(message);
    if (!timeout && !NETWORK_ISSUE_BANNER.test(message) && !TRANSPORT_ERROR_LINE.test(message))
      return undefined;
    return {
      class: "transport_error",
      code: timeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
      message: timeout
        ? "Antigravity timed out waiting for a response."
        : "Antigravity lost its connection to the server.",
      retryable: input.reachedModel,
    };
  }
  if (input.stopReason !== "refusal" && input.stopReason !== "end_turn") return undefined;
  const message = input.replyText?.trim();
  if (!message) return undefined;
  const mediaLimit = antigravityMediaLimitReply(message);
  if (mediaLimit !== undefined) return mediaLimitFailure(mediaLimit);
  let resetAt: string | undefined;
  const runtime = RUNTIME_QUOTA_NOTICE.exec(message);
  if (runtime !== null) {
    resetAt = runtimeQuotaResetAt(runtime, input.now);
  } else {
    const cli = CLI_QUOTA_NOTICE.exec(message);
    resetAt = cli === null ? undefined : cliQuotaResetAt(cli, input.now);
    // The CLI's notice always names its wait.
    if (resetAt === undefined) return executorErrorFailure(message);
  }
  return makeProviderFailure({
    class: "usage_limit",
    code: "antigravity_quota",
    message,
    ...(resetAt === undefined ? {} : { resetAt }),
  });
}

// agy kills a command through its own `manage_task` tool. It reports the command failed with no
// exit code and nothing printed at the moment the kill call runs, and names no tool call.
const AGENT_KILL_WINDOW_MILLIS = 2_000;
const MANAGED_RUNTIME_KILL_NOTE = /^Killed by manage_task\([^)]*\)$/u;

function isAntigravityKillCall(toolCall: AcpToolCallState): boolean {
  const input = toolCall.data.rawInput;
  const rawTitle =
    typeof toolCall.data.title === "string" ? toolCall.data.title : (toolCall.title ?? "");
  return (
    /^Run(?:ning)? manage_task\b/u.test(rawTitle) &&
    Predicate.isObject(input) &&
    typeof input.Action === "string" &&
    input.Action.toLowerCase() === "kill"
  );
}

/** A failed command with no exit code and no output, or the managed runtime's kill note. */
function antigravityCommandStopShape(toolCall: AcpToolCallState): "silent" | "killed" | undefined {
  if (toolCall.status !== "failed" || toolCall.kind !== "execute") return undefined;
  const { rawOutput, content, item } = toolCall.data;
  if (typeof rawOutput === "string" && MANAGED_RUNTIME_KILL_NOTE.test(rawOutput.trim())) {
    return "killed";
  }
  const reported = Predicate.isObject(item) ? item : {};
  const printed =
    (rawOutput !== undefined && rawOutput !== null && rawOutput !== "") ||
    (Array.isArray(content) && content.length > 0);
  return reported.exitCode === undefined && reported.aggregatedOutput === undefined && !printed
    ? "silent"
    : undefined;
}

/**
 * One turn's matcher for commands the agent stopped itself: a command that fails silently
 * while a `manage_task` kill call runs, or within two seconds of it, was killed, not broken.
 * Returns the tool call ids to show as stopped, including a failure reported just before the
 * kill call that explains it.
 */
export function makeAntigravityStoppedTools() {
  const kills = new Map<string, { readonly from: number; until: number | undefined }>();
  const unexplained = new Map<string, number>();
  const killedAt = (at: number) =>
    [...kills.values()].some(
      (kill) =>
        at >= kill.from - AGENT_KILL_WINDOW_MILLIS &&
        (kill.until === undefined || at <= kill.until + AGENT_KILL_WINDOW_MILLIS),
    );
  return (toolCall: AcpToolCallState, nowMillis: number): ReadonlyArray<string> => {
    if (isAntigravityKillCall(toolCall)) {
      if (toolCall.status === "failed") {
        kills.delete(toolCall.toolCallId);
        return [];
      }
      const kill = kills.get(toolCall.toolCallId) ?? { from: nowMillis, until: undefined };
      if (toolCall.status === "completed") kill.until ??= nowMillis;
      kills.set(toolCall.toolCallId, kill);
      const explained = [...unexplained].flatMap(([id, at]) => (killedAt(at) ? [id] : []));
      for (const id of explained) unexplained.delete(id);
      return explained;
    }
    const shape = antigravityCommandStopShape(toolCall);
    if (shape === undefined) return [];
    if (shape === "killed" || killedAt(nowMillis)) return [toolCall.toolCallId];
    unexplained.set(toolCall.toolCallId, nowMillis);
    return [];
  };
}
