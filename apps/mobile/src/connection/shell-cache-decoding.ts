import {
  StoredOrchestrationShellSnapshot,
  type Persistence,
} from "@t3tools/client-runtime/platform";
import {
  isHelperThreadId,
  NonNegativeInt,
  OrchestrationV2ThreadShellJson,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { pendingSubagentRequestsByThread } from "@t3tools/client-runtime/state/threads";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { homeMachineSummaries } from "../lib/thread-summaries";
import { deferPullRequests, detachPullRequests } from "@t3tools/client-runtime/state/shell";
import { titleLook } from "@t3tools/shared/titleLook";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import {
  hasOnlyAllowedKeys,
  isNonNegativeInt,
  isNullableTrimmedNonEmptyString,
  isPlainObject,
  isProviderInstanceId,
  isTrimmedNonEmptyString,
  parseIsoUtc,
  parseNullableIsoUtc,
} from "./cache-decode-fast";

export const SHELL_PREVIEW_THREAD_LIMIT = 64;
const StoredShellPreviewStruct = StoredOrchestrationShellSnapshot.mapFields((fields) => ({
  ...fields,
  snapshot: fields.snapshot.mapFields((snapshot) => ({
    ...snapshot,
    previewCounts: Schema.optionalKey(
      Schema.Struct({
        visibleChats: NonNegativeInt,
        needsYou: NonNegativeInt,
        unread: Schema.Boolean,
        working: NonNegativeInt,
        pendingInput: NonNegativeInt,
      }),
    ),
  })),
}));
const StoredShellPreview = Schema.fromJsonString(StoredShellPreviewStruct);
export const encodeStoredShellPreview = Schema.encodeEffect(StoredShellPreview);

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStoredShell = Schema.decodeUnknownEffect(StoredOrchestrationShellSnapshot);
const decodeStoredShellPreviewRecord = Schema.decodeUnknownEffect(StoredShellPreviewStruct);
const decodeThreadShell = Schema.decodeUnknownEffect(OrchestrationV2ThreadShellJson);

const ACTORS = new Set(["user", "agent", "system"]);
const CREATION_SOURCES = new Set(["web", "mobile", "mcp", "provider", "server", "workflows"]);
const RUNTIME_MODES = new Set(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const INTERACTION_MODES = new Set(["default", "plan"]);
const SHELL_STATUSES = new Set([
  "idle",
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const FAILURE_CLASSES = new Set([
  "usage_limit",
  "billing_error",
  "subscription_error",
  "authentication_error",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
const RUNTIME_REQUEST_KINDS = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "dynamic_tool_call",
  "user_input",
  "auth_refresh",
]);
const MESSAGE_ROLES = new Set(["user", "assistant", "system"]);
const REPLY_ATTENTIONS = new Set(["question", "decision", "blocked", "review", "done", "progress"]);

const MODEL_SELECTION_KEYS = new Set(["instanceId", "model", "options"]);
const OPTION_SELECTION_KEYS = new Set(["id", "value"]);
const LINEAGE_KEYS = new Set([
  "parentThreadId",
  "parentEnvironmentId",
  "relationshipToParent",
  "rootThreadId",
  "reparentGeneration",
  "teamBoard",
]);
/** The look a title came with. A picture or background the user chose goes through Schema. */
const APPEARANCE_KEYS = new Set(["titleLook"]);
const PENDING_REQUEST_KEYS = new Set(["id", "kind", "createdAt"]);
const LATEST_MESSAGE_KEYS = new Set(["id", "role", "text", "updatedAt"]);
const LONG_RUNNING_WORK_KEYS = new Set([
  "monitorCount",
  "backgroundTaskCount",
  "runningSubagentCount",
]);
const THREAD_SHELL_KEYS = new Set([
  "appearance",
  "createdBy",
  "creationSource",
  "id",
  "projectId",
  "title",
  "providerInstanceId",
  "modelSelection",
  "runtimeMode",
  "interactionMode",
  "branch",
  "worktreePath",
  "linkedPullRequest",
  "pullRequests",
  "branchPullRequest",
  "pinnedMessages",
  "lineage",
  "forkedFrom",
  "activeProviderThreadId",
  "historyOrigin",
  "accountTipDismissed",
  "latestRunId",
  "latestRunRequestedAt",
  "latestRunStartedAt",
  "latestRunCompletedAt",
  "activeRunId",
  "activityRunStartedAt",
  "activityRunStatus",
  "status",
  "lastError",
  "lastErrorClass",
  "usageLimitResetAt",
  "providerRetryAt",
  "pendingRuntimeRequest",
  "latestVisibleMessage",
  "createdChatPreview",
  "currentStep",
  "antigravityCommandQuietSince",
  "replyAttention",
  "replyPreview",
  "latestRequest",
  "boxName",
  "boxFace",
  "chatTab",
  "longRunningOverride",
  "activityDayCount",
  "activityLastAt",
  "longRunningWork",
  "nextScheduledRunAt",
  "subagentsEnabled",
  "firstSubagentAsk",
  "comparison",
  "latestUserMessageAt",
  "latestUserAuthoredMessageAt",
  "hasActionableProposedPlan",
  "blockedOnThreadWait",
  "turnWait",
  "pendingBackgroundTasks",
  "preparingRemoteSubagents",
  "backgroundWaitStartedAt",
  "providerInstanceHistory",
  "goal",
  "itemCount",
  "visibleItemCount",
  "createdAt",
  "updatedAt",
  "archivedAt",
  "settledOverride",
  "settledAt",
  "unsettledAt",
  "snoozedUntil",
  "snoozedAt",
  "limitRecovery",
  "pinnedAt",
  "notificationsMuted",
  "autoSettleDisabledAt",
  "pinOrderKey",
  "activeOrderKey",
  "lastVisitedAt",
  "titleRegeneration",
  "deletedAt",
]);

const OPTIONAL_NULLABLE_DATE_FIELDS = [
  "latestRunRequestedAt",
  "latestRunStartedAt",
  "latestRunCompletedAt",
  "activityRunStartedAt",
  "latestUserAuthoredMessageAt",
  "activityLastAt",
  "unsettledAt",
  "snoozedUntil",
  "snoozedAt",
  "pinnedAt",
  "autoSettleDisabledAt",
  "lastVisitedAt",
] as const;

function isValidModelSelection(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, MODEL_SELECTION_KEYS)) return false;
  if (!isProviderInstanceId(value.instanceId) || !isTrimmedNonEmptyString(value.model)) {
    return false;
  }
  if (value.options !== undefined) {
    if (!Array.isArray(value.options)) return false;
    for (let index = 0; index < value.options.length; index += 1) {
      const option = value.options[index];
      if (!isPlainObject(option) || !hasOnlyAllowedKeys(option, OPTION_SELECTION_KEYS)) {
        return false;
      }
      if (
        !isTrimmedNonEmptyString(option.id) ||
        !(typeof option.value === "boolean" || isTrimmedNonEmptyString(option.value))
      ) {
        return false;
      }
    }
  }
  return true;
}

function isValidLineage(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, LINEAGE_KEYS)) return false;
  if (
    !isNullableTrimmedNonEmptyString(value.parentThreadId) ||
    !isTrimmedNonEmptyString(value.rootThreadId)
  ) {
    return false;
  }
  if (
    value.parentEnvironmentId !== undefined &&
    !isTrimmedNonEmptyString(value.parentEnvironmentId)
  ) {
    return false;
  }
  if (
    (value.reparentGeneration !== undefined && !isNonNegativeInt(value.reparentGeneration)) ||
    (value.teamBoard !== undefined && typeof value.teamBoard !== "boolean")
  ) {
    return false;
  }
  return (
    value.relationshipToParent === null ||
    value.relationshipToParent === "fork" ||
    value.relationshipToParent === "subagent"
  );
}

function isValidAppearance(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, APPEARANCE_KEYS)) return false;
  const look = value.titleLook;
  return look === undefined || (typeof look === "string" && titleLook(look) !== null);
}

/**
 * Hydrate a canonical cached thread shell in plain JS, returning `null` when
 * rare/nested optional fields or non-canonical values require Effect Schema.
 */
export function tryFastHydrateThreadShell(raw: unknown): OrchestrationV2ThreadShell | null {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, THREAD_SHELL_KEYS)) return null;
  if (
    typeof raw.createdBy !== "string" ||
    !ACTORS.has(raw.createdBy) ||
    typeof raw.creationSource !== "string" ||
    !CREATION_SOURCES.has(raw.creationSource) ||
    !isTrimmedNonEmptyString(raw.id) ||
    !isTrimmedNonEmptyString(raw.projectId) ||
    typeof raw.title !== "string" ||
    !isProviderInstanceId(raw.providerInstanceId) ||
    !isValidModelSelection(raw.modelSelection) ||
    typeof raw.runtimeMode !== "string" ||
    !RUNTIME_MODES.has(raw.runtimeMode) ||
    typeof raw.interactionMode !== "string" ||
    !INTERACTION_MODES.has(raw.interactionMode) ||
    !isNullableTrimmedNonEmptyString(raw.branch) ||
    !isNullableTrimmedNonEmptyString(raw.worktreePath) ||
    !isValidLineage(raw.lineage) ||
    (raw.appearance !== undefined && !isValidAppearance(raw.appearance)) ||
    raw.forkedFrom !== null ||
    !isNullableTrimmedNonEmptyString(raw.activeProviderThreadId) ||
    !isNullableTrimmedNonEmptyString(raw.latestRunId) ||
    !isNullableTrimmedNonEmptyString(raw.activeRunId) ||
    typeof raw.status !== "string" ||
    !SHELL_STATUSES.has(raw.status) ||
    typeof raw.hasActionableProposedPlan !== "boolean" ||
    !isNonNegativeInt(raw.itemCount) ||
    !isNonNegativeInt(raw.visibleItemCount) ||
    !(
      raw.settledOverride === null ||
      raw.settledOverride === "settled" ||
      raw.settledOverride === "active"
    )
  ) {
    return null;
  }

  // Rare/complex nested optional fields fall back per-thread to Effect Schema when non-null/non-empty.
  if (
    (raw.linkedPullRequest !== undefined && raw.linkedPullRequest !== null) ||
    (raw.branchPullRequest !== undefined && raw.branchPullRequest !== null) ||
    (raw.currentStep !== undefined && raw.currentStep !== null) ||
    (raw.turnWait !== undefined && raw.turnWait !== null) ||
    (raw.chatTab !== undefined && raw.chatTab !== null) ||
    (raw.comparison !== undefined && raw.comparison !== null) ||
    (raw.goal !== undefined && raw.goal !== null) ||
    (raw.limitRecovery !== undefined && raw.limitRecovery !== null) ||
    (raw.titleRegeneration !== undefined && raw.titleRegeneration !== null)
  ) {
    return null;
  }
  if (
    (raw.pullRequests !== undefined &&
      (!Array.isArray(raw.pullRequests) || raw.pullRequests.length > 0)) ||
    (raw.pinnedMessages !== undefined &&
      (!Array.isArray(raw.pinnedMessages) || raw.pinnedMessages.length > 0)) ||
    (raw.pendingBackgroundTasks !== undefined &&
      (!Array.isArray(raw.pendingBackgroundTasks) || raw.pendingBackgroundTasks.length > 0)) ||
    (raw.preparingRemoteSubagents !== undefined &&
      (!Array.isArray(raw.preparingRemoteSubagents) || raw.preparingRemoteSubagents.length > 0))
  ) {
    return null;
  }

  if (raw.providerInstanceHistory !== undefined) {
    if (!Array.isArray(raw.providerInstanceHistory)) return null;
    for (let index = 0; index < raw.providerInstanceHistory.length; index += 1) {
      if (!isProviderInstanceId(raw.providerInstanceHistory[index])) return null;
    }
  }

  if (
    (raw.historyOrigin !== undefined &&
      raw.historyOrigin !== "native" &&
      raw.historyOrigin !== "v1_import") ||
    (raw.accountTipDismissed !== undefined && raw.accountTipDismissed !== true) ||
    (raw.notificationsMuted !== undefined && typeof raw.notificationsMuted !== "boolean") ||
    (raw.activityRunStatus !== undefined &&
      raw.activityRunStatus !== null &&
      (typeof raw.activityRunStatus !== "string" ||
        !ACTIVE_RUN_STATUSES.has(raw.activityRunStatus))) ||
    (raw.lastError !== undefined && raw.lastError !== null && typeof raw.lastError !== "string") ||
    (raw.lastErrorClass !== undefined &&
      raw.lastErrorClass !== null &&
      (typeof raw.lastErrorClass !== "string" || !FAILURE_CLASSES.has(raw.lastErrorClass))) ||
    (raw.usageLimitResetAt !== undefined &&
      raw.usageLimitResetAt !== null &&
      typeof raw.usageLimitResetAt !== "string") ||
    (raw.providerRetryAt !== undefined && typeof raw.providerRetryAt !== "string") ||
    (raw.createdChatPreview !== undefined && typeof raw.createdChatPreview !== "string") ||
    (raw.antigravityCommandQuietSince !== undefined &&
      typeof raw.antigravityCommandQuietSince !== "string") ||
    (raw.replyAttention !== undefined &&
      raw.replyAttention !== null &&
      (typeof raw.replyAttention !== "string" || !REPLY_ATTENTIONS.has(raw.replyAttention))) ||
    (raw.replyPreview !== undefined &&
      raw.replyPreview !== null &&
      typeof raw.replyPreview !== "string") ||
    (raw.latestRequest !== undefined &&
      raw.latestRequest !== null &&
      typeof raw.latestRequest !== "string") ||
    (raw.boxName !== undefined && raw.boxName !== null && typeof raw.boxName !== "string") ||
    (raw.boxFace !== undefined && raw.boxFace !== null && typeof raw.boxFace !== "string") ||
    (raw.longRunningOverride !== undefined &&
      raw.longRunningOverride !== null &&
      raw.longRunningOverride !== "include" &&
      raw.longRunningOverride !== "exclude") ||
    (raw.activityDayCount !== undefined &&
      (typeof raw.activityDayCount !== "number" || !Number.isFinite(raw.activityDayCount))) ||
    (raw.nextScheduledRunAt !== undefined &&
      raw.nextScheduledRunAt !== null &&
      typeof raw.nextScheduledRunAt !== "string") ||
    (raw.subagentsEnabled !== undefined && typeof raw.subagentsEnabled !== "boolean") ||
    (raw.firstSubagentAsk !== undefined && !isTrimmedNonEmptyString(raw.firstSubagentAsk)) ||
    (raw.blockedOnThreadWait !== undefined && typeof raw.blockedOnThreadWait !== "boolean") ||
    (raw.backgroundWaitStartedAt !== undefined &&
      typeof raw.backgroundWaitStartedAt !== "string") ||
    (raw.pinOrderKey !== undefined && !isNullableTrimmedNonEmptyString(raw.pinOrderKey)) ||
    (raw.activeOrderKey !== undefined && !isNullableTrimmedNonEmptyString(raw.activeOrderKey))
  ) {
    return null;
  }

  if (raw.longRunningWork !== undefined) {
    if (
      !isPlainObject(raw.longRunningWork) ||
      !hasOnlyAllowedKeys(raw.longRunningWork, LONG_RUNNING_WORK_KEYS) ||
      !isNonNegativeInt(raw.longRunningWork.monitorCount) ||
      !isNonNegativeInt(raw.longRunningWork.backgroundTaskCount) ||
      !isNonNegativeInt(raw.longRunningWork.runningSubagentCount)
    ) {
      return null;
    }
  }

  const createdAt = parseIsoUtc(raw.createdAt);
  const updatedAt = parseIsoUtc(raw.updatedAt);
  const archivedAt = parseNullableIsoUtc(raw.archivedAt);
  const settledAt = parseNullableIsoUtc(raw.settledAt);
  const deletedAt = parseNullableIsoUtc(raw.deletedAt);
  const latestUserMessageAt = parseNullableIsoUtc(raw.latestUserMessageAt);
  if (
    createdAt === undefined ||
    updatedAt === undefined ||
    archivedAt === undefined ||
    settledAt === undefined ||
    deletedAt === undefined ||
    latestUserMessageAt === undefined
  ) {
    return null;
  }

  let pendingRuntimeRequest: OrchestrationV2ThreadShell["pendingRuntimeRequest"] = null;
  if (raw.pendingRuntimeRequest !== null) {
    if (
      !isPlainObject(raw.pendingRuntimeRequest) ||
      !hasOnlyAllowedKeys(raw.pendingRuntimeRequest, PENDING_REQUEST_KEYS) ||
      !isTrimmedNonEmptyString(raw.pendingRuntimeRequest.id) ||
      typeof raw.pendingRuntimeRequest.kind !== "string" ||
      !RUNTIME_REQUEST_KINDS.has(raw.pendingRuntimeRequest.kind)
    ) {
      return null;
    }
    const reqCreatedAt = parseIsoUtc(raw.pendingRuntimeRequest.createdAt);
    if (reqCreatedAt === undefined) return null;
    pendingRuntimeRequest = {
      id: raw.pendingRuntimeRequest.id as NonNullable<
        OrchestrationV2ThreadShell["pendingRuntimeRequest"]
      >["id"],
      kind: raw.pendingRuntimeRequest.kind as NonNullable<
        OrchestrationV2ThreadShell["pendingRuntimeRequest"]
      >["kind"],
      createdAt: reqCreatedAt,
    };
  }

  let latestVisibleMessage: OrchestrationV2ThreadShell["latestVisibleMessage"] = null;
  if (raw.latestVisibleMessage !== null) {
    if (
      !isPlainObject(raw.latestVisibleMessage) ||
      !hasOnlyAllowedKeys(raw.latestVisibleMessage, LATEST_MESSAGE_KEYS) ||
      !isTrimmedNonEmptyString(raw.latestVisibleMessage.id) ||
      typeof raw.latestVisibleMessage.role !== "string" ||
      !MESSAGE_ROLES.has(raw.latestVisibleMessage.role) ||
      typeof raw.latestVisibleMessage.text !== "string"
    ) {
      return null;
    }
    const msgUpdatedAt = parseIsoUtc(raw.latestVisibleMessage.updatedAt);
    if (msgUpdatedAt === undefined) return null;
    latestVisibleMessage = {
      id: raw.latestVisibleMessage.id as NonNullable<
        OrchestrationV2ThreadShell["latestVisibleMessage"]
      >["id"],
      role: raw.latestVisibleMessage.role as NonNullable<
        OrchestrationV2ThreadShell["latestVisibleMessage"]
      >["role"],
      text: raw.latestVisibleMessage.text,
      updatedAt: msgUpdatedAt,
    };
  }

  let optionalDates: Array<readonly [string, DateTime.Utc | null]> | null = null;
  for (let index = 0; index < OPTIONAL_NULLABLE_DATE_FIELDS.length; index += 1) {
    const field = OPTIONAL_NULLABLE_DATE_FIELDS[index]!;
    if (field in raw) {
      const parsedDate = parseNullableIsoUtc(raw[field]);
      if (parsedDate === undefined) return null;
      if (optionalDates === null) optionalDates = [];
      optionalDates.push([field, parsedDate]);
    }
  }

  // All checks passed; mutate this freshly JSON-parsed object in place to avoid copying every row.
  raw.createdAt = createdAt;
  raw.updatedAt = updatedAt;
  raw.archivedAt = archivedAt;
  raw.settledAt = settledAt;
  raw.deletedAt = deletedAt;
  raw.latestUserMessageAt = latestUserMessageAt;
  raw.pendingRuntimeRequest = pendingRuntimeRequest;
  raw.latestVisibleMessage = latestVisibleMessage;
  if (raw.pendingBackgroundTasks === undefined) raw.pendingBackgroundTasks = [];
  if (raw.providerInstanceHistory === undefined) raw.providerInstanceHistory = [];
  if (optionalDates !== null) {
    for (let index = 0; index < optionalDates.length; index += 1) {
      const [field, value] = optionalDates[index]!;
      raw[field] = value;
    }
  }

  return raw as unknown as OrchestrationV2ThreadShell;
}

const hydrateThreadShellList = Effect.fnUntraced(function* (rawThreads: ReadonlyArray<unknown>) {
  const result: Array<OrchestrationV2ThreadShell> = [];
  for (let index = 0; index < rawThreads.length; index += 1) {
    const rawThread = rawThreads[index];
    const fast = tryFastHydrateThreadShell(rawThread);
    result.push(fast !== null ? fast : yield* decodeThreadShell(rawThread));
  }
  return result;
});

/** Selected during persistence, never by parsing the full cache at startup. */
export function firstScreenShellSnapshot(
  snapshot: OrchestrationV2ShellSnapshot,
  environmentId: EnvironmentId,
): Persistence.EnvironmentShellPreview {
  const visible = snapshot.threads.filter((thread) => !isHelperThreadId(thread.id));
  const requests = pendingSubagentRequestsByThread(visible);
  // Child requests affect a parent's badge, but children have no preview row or count.
  const topLevel = visible.filter((thread) => thread.lineage.relationshipToParent !== "subagent");
  const navigation = topLevel
    .filter((thread) => thread.archivedAt === null)
    .map((thread) => presentThreadShell(environmentId, thread, requests.get(thread.id) ?? null));
  const machine = homeMachineSummaries(navigation).get(environmentId);
  const previewCounts: Persistence.ShellPreviewCounts = {
    visibleChats: navigation.length,
    needsYou: machine?.needsYou ?? 0,
    unread: machine?.unread ?? false,
    working: navigation.filter(isThreadWorking).length,
    pendingInput: navigation.filter(
      (thread) => thread.hasPendingApprovals || thread.hasPendingUserInput,
    ).length,
  };
  const priority = (thread: OrchestrationV2ThreadShell) =>
    thread.pinnedAt != null
      ? 0
      : thread.pendingRuntimeRequest != null ||
          ["preparing", "starting", "running", "waiting"].includes(thread.status)
        ? 1
        : thread.settledOverride === "settled"
          ? 3
          : 2;
  const threads = topLevel
    .map((thread) => ({
      thread,
      priority: priority(thread),
      at: DateTime.toEpochMillis(thread.updatedAt),
    }))
    .sort(
      (left, right) =>
        left.priority - right.priority ||
        right.at - left.at ||
        left.thread.id.localeCompare(right.thread.id),
    )
    .slice(0, SHELL_PREVIEW_THREAD_LIMIT)
    .map(({ thread }) => thread);
  const projects = new Set(threads.map((thread) => thread.projectId));
  return {
    ...snapshot,
    projects: snapshot.projects.filter((project) => projects.has(project.id)),
    threads,
    archivedThreads: [],
    previewCounts,
  };
}

export const decodeStoredShellPreview = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJson(raw);
  if (
    isPlainObject(parsed) &&
    isPlainObject(parsed.snapshot) &&
    Array.isArray(parsed.snapshot.threads) &&
    Array.isArray(parsed.snapshot.archivedThreads)
  ) {
    const rawThreads = parsed.snapshot.threads;
    const rawArchivedThreads = parsed.snapshot.archivedThreads;
    const envelope = yield* decodeStoredShellPreviewRecord({
      ...parsed,
      snapshot: { ...parsed.snapshot, threads: [], archivedThreads: [] },
    });
    const threads = yield* hydrateThreadShellList(rawThreads);
    const archivedThreads = yield* hydrateThreadShellList(rawArchivedThreads);
    return {
      ...envelope,
      snapshot: { ...envelope.snapshot, threads, archivedThreads },
    };
  }
  return yield* decodeStoredShellPreviewRecord(parsed);
});

/**
 * Decode the shell cache payload with each thread's pull request links left out, so the
 * thread list can paint first; `loadPullRequests` decodes the links afterwards.
 */
export const decodeStoredShellSnapshot = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJson(raw);
  const rawLinks = Predicate.isObject(parsed) ? detachPullRequests(parsed.snapshot) : [];
  if (
    isPlainObject(parsed) &&
    isPlainObject(parsed.snapshot) &&
    Array.isArray(parsed.snapshot.threads) &&
    Array.isArray(parsed.snapshot.archivedThreads)
  ) {
    const rawThreads = parsed.snapshot.threads;
    const rawArchivedThreads = parsed.snapshot.archivedThreads;
    const envelope = yield* decodeStoredShell({
      ...parsed,
      snapshot: { ...parsed.snapshot, threads: [], archivedThreads: [] },
    });
    const threads = yield* hydrateThreadShellList(rawThreads);
    const archivedThreads = yield* hydrateThreadShellList(rawArchivedThreads);
    return {
      ...envelope,
      snapshot: deferPullRequests({ ...envelope.snapshot, threads, archivedThreads }, rawLinks),
    };
  }
  const stored = yield* decodeStoredShell(parsed);
  return { ...stored, snapshot: deferPullRequests(stored.snapshot, rawLinks) };
});
