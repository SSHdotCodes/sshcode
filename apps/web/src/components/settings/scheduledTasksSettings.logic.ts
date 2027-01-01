import {
  scheduledMessageInstant,
  scheduledMessageLocalDateTime,
} from "@t3tools/client-runtime/scheduled-message";
import {
  ScheduledTaskId,
  type EnvironmentId,
  type ProjectId,
  type ScheduledTask,
  type ScheduledTaskRunRecord,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertSchedule,
  type ModelSelection,
  type RuntimeMode,
  type ProviderInteractionMode,
  type ServerSettings,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  intervalFromDraft,
  intervalTimes,
  scheduledTaskMerge,
  SCHEDULED_TASK_WEEKDAY_LABELS,
} from "@t3tools/client-runtime/scheduled-task-form";
import { parseMaxDeliveryAge } from "@t3tools/client-runtime/scheduled-task-webhook";

import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import { resolveSelectableModel } from "@t3tools/shared/model";
import type { getCustomModelOptionsByInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";

import type { RepeatedMessage } from "./repeatedMessage";
import type { SidebarThreadSummary } from "../../types";
import { sidebarThreadAttentionLabel } from "../Sidebar.logic";
import type { ResolvedSettingsScope } from "./settingsScope";
import { formatClockTime, formatRelativeTime } from "../../timestampFormat";

/** "Dec 17, 12:00 PM", with the year only when it isn't this one. */
export function onceLabel(
  runAt: string,
  timestampFormat: TimestampFormat,
  nowMs = Date.now(),
): string {
  const date = new Date(runAt);
  const day = date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date(nowMs).getFullYear() ? {} : { year: "numeric" }),
  });
  return `${day}, ${formatClockTime(date.getTime(), timestampFormat)}`;
}

/** An interval in the largest unit that divides it: "Every day", "Every 2 hours", "Every 90 min". */
function intervalLabel(everyMs: number): string {
  for (const [size, one, many] of [
    [86_400_000, "day", "days"],
    [3_600_000, "hour", "hours"],
    [60_000, "min", "min"],
  ] as const) {
    const count = everyMs / size;
    if (Number.isInteger(count))
      return count === 1 && one !== "min" ? `Every ${one}` : `Every ${count} ${many}`;
  }
  return `Every ${Math.round(everyMs / 1000)} sec`;
}

/** What the chat of a task's latest run says in the chat list, as a line about that run. */
const RUN_ATTENTION: Readonly<Record<string, string>> = {
  Failed: "Last run failed",
  "Needs approval": "Last run needs approval",
  "Needs you": "Last run needs you",
  "Plan ready": "Last run has a plan ready",
  "Usage limit": "Last run hit a usage limit",
};
export function lastRunAttention(chat: SidebarThreadSummary | null): string | null {
  return (chat && RUN_ATTENTION[sidebarThreadAttentionLabel(chat) ?? ""]) ?? null;
}

/**
 * Tasks in the order somebody checks them: what failed, was missed or waits for an answer, then
 * what runs next, then those waiting for a webhook, and paused ones last.
 */
export function scheduledTaskOrder<
  T extends Pick<ScheduledTask, "id" | "enabled" | "lastRunStatus" | "missedRunAt" | "nextRunAt">,
>(tasks: ReadonlyArray<T>, needsLook: (task: T) => boolean = () => false): ScheduledTaskId[] {
  const rank = (task: T) =>
    !task.enabled
      ? 3
      : task.lastRunStatus === "failed" || task.missedRunAt !== undefined || needsLook(task)
        ? 0
        : task.nextRunAt !== null
          ? 1
          : 2;
  const due = (task: T) => (task.nextRunAt === null ? Infinity : Date.parse(task.nextRunAt));
  return tasks
    .map((task) => ({ id: task.id, rank: rank(task), due: due(task) }))
    .sort((a, b) => a.rank - b.rank || (a.due === b.due ? 0 : a.due - b.due))
    .map(({ id }) => id);
}

/** Computers whose tasks can be shown, then those that are away with nothing but a hint. */
export function connectedFirst<T extends { readonly connection: { readonly phase: string } }>(
  environments: ReadonlyArray<T>,
): T[] {
  const away = ({ connection }: T) => Number(connection.phase !== "connected");
  return [...environments].sort((a, b) => away(a) - away(b));
}

/**
 * When a schedule runs. With its next run, a fixed time on a computer in another time zone also
 * says when that is here: "Daily at 9:00 AM (6:00 AM here)".
 */
export function scheduleLabel(
  schedule: ScheduledTaskSchedule,
  timestampFormat: TimestampFormat,
  nextRunAt: string | null = null,
): string {
  if (schedule.type === "webhook") return "On webhook";
  if (schedule.type === "once") return `Once · ${onceLabel(schedule.runAt, timestampFormat)}`;
  const weekdays = schedule.weekdays ?? [];
  const days =
    weekdays.length === 0
      ? "Daily"
      : weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5)
        ? "Weekdays"
        : weekdays.map((day) => SCHEDULED_TASK_WEEKDAY_LABELS[day]).join(", ");
  // These times belong to the computer running the task. Format without converting zones.
  const clock = (value: string) => {
    const [hours, minutes] = value.split(":").map(Number);
    return Number.isInteger(hours) && Number.isInteger(minutes)
      ? formatClockTime(new Date(2026, 0, 1, hours, minutes).getTime(), timestampFormat)
      : value;
  };
  if (schedule.type === "interval") {
    const every = intervalLabel(schedule.everyMs);
    const hours = schedule.hours?.split("-").map(clock).join("–");
    return [every, weekdays.length ? days : null, hours].filter(Boolean).join(" · ");
  }
  const time = clock(schedule.timeOfDay);
  const here = nextRunAt === null ? time : formatClockTime(Date.parse(nextRunAt), timestampFormat);
  return here === time ? `${days} at ${time}` : `${days} at ${time} (${here} here)`;
}

/** Why a daily run did not come, or null when none was missed. */
export function missedRunLabel(
  task: Pick<ScheduledTask, "missedRunAt">,
  timestampFormat: TimestampFormat,
  nowMs?: number,
): string | null {
  return task.missedRunAt === undefined
    ? null
    : `Missed ${onceLabel(task.missedRunAt, timestampFormat, nowMs)}: the computer was off or asleep`;
}

/**
 * Human label for a run timestamp. `formatRelativeTime` only handles the
 * past, and `nextRunAt` is a future instant — render "in 5m" style labels
 * for upcoming runs instead of a misleading "just now".
 */
export function relativeLabel(value: string | null, nowMs = Date.now()): string {
  if (!value) return "Not scheduled";
  const diffMs = new Date(value).getTime() - nowMs;
  if (diffMs <= 0) {
    const relative = formatRelativeTime(value, nowMs);
    if (!relative) return "Not scheduled";
    return relative.suffix ? `${relative.value} ${relative.suffix}` : relative.value;
  }
  // The page's clock stands at the start of the minute; rounding up would show 8 of every 7.
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "in under a minute";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

export function nextRunLabel(
  value: string | null,
  nowMs: number,
  style: "full" | "compact" = "full",
): string {
  if (!value) return "Not scheduled";
  const due = Date.parse(value);
  if (due <= nowMs) return nowMs - due < 60_000 ? "Due now" : `Due ${relativeLabel(value, nowMs)}`;
  const when = relativeLabel(value, nowMs);
  return style === "compact" ? when : `Next run ${when}`;
}

/**
 * When something happened. The page's clock stands at the start of the minute, and another
 * computer's may be behind, so a run a moment ago must not read as one still to come.
 */
export function pastLabel(value: string, nowMs: number): string {
  return relativeLabel(value, Math.max(nowMs, Date.parse(value)));
}

/** A skipped occurrence or one still in the queue has no message to reveal. */
export function scheduledRunJump(
  environmentId: EnvironmentId,
  run: Pick<
    ScheduledTaskRunRecord,
    | "projectId"
    | "threadId"
    | "messageId"
    | "dispatchedAt"
    | "dispatchStatus"
    | "runStatus"
    | "retainQueuedMessage"
  >,
) {
  if (
    run.threadId === null ||
    run.dispatchStatus !== "dispatched" ||
    run.runStatus === null ||
    run.runStatus === "queued" ||
    run.runStatus === "preparing" ||
    (run.runStatus === "cancelled" && !run.retainQueuedMessage) ||
    run.runStatus === "rolled_back"
  )
    return null;
  return {
    environmentId,
    projectId: run.projectId,
    threadId: run.threadId,
    messageId: run.messageId,
    messageCreatedAt: run.dispatchedAt,
    source: "user" as const,
    snippet: "",
  };
}

/** Runs that failed or wait for an answer stand above the rest, so forty fine ones can't hide one. */
export function runHistoryGroups<
  T extends Pick<ScheduledTaskRunRecord, "needs" | "dispatchStatus" | "runStatus">,
>(runs: ReadonlyArray<T>): ReadonlyArray<{ title: string | null; runs: ReadonlyArray<T> }> {
  const attention: T[] = [];
  const others: T[] = [];
  for (const run of runs)
    (run.needs ||
    run.runStatus === "failed" ||
    run.dispatchStatus === "failed" ||
    run.dispatchStatus === "interrupted"
      ? attention
      : others
    ).push(run);
  return attention.length && others.length
    ? [
        { title: "Failed or waiting", runs: attention },
        { title: "Other runs", runs: others },
      ]
    : runs.length
      ? [{ title: null, runs }]
      : [];
}

export function runHistoryLabel(
  run: Pick<ScheduledTaskRunRecord, "trigger" | "scheduledAt" | "dispatchedAt">,
  timestampFormat: TimestampFormat,
  nowMs: number,
): string {
  const when = pastLabel(run.dispatchedAt ?? run.scheduledAt, nowMs);
  if (
    run.trigger === "scheduled" &&
    run.dispatchedAt !== null &&
    Date.parse(run.dispatchedAt) - Date.parse(run.scheduledAt) >= 60_000
  ) {
    return `${when} · scheduled for ${onceLabel(run.scheduledAt, timestampFormat, nowMs)}`;
  }
  return `${when} · ${run.trigger}`;
}

/** Project IDs belong to an environment, including when a grouped project spans machines. */
export function matchesScheduledTaskScope(
  scope: ResolvedSettingsScope,
  environmentId: EnvironmentId,
  projectId: ProjectId,
): boolean {
  if (scope.kind === "unavailable" || !scope.environmentIds.includes(environmentId)) return false;
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.some(
      (member) => member.environmentId === environmentId && member.id === projectId,
    );
  }
  return true;
}

export type ScheduleMode = "fixed" | "interval" | "webhook" | "once";
export type WorkspaceMode = "root" | "worktree" | "existing_worktree";

export interface DraftState {
  readonly editingId: string | null;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly scheduleMode: ScheduleMode;
  readonly intervalMinutes: string;
  readonly intervalDays?: ReadonlySet<number> | undefined;
  readonly limitHours?: boolean | undefined;
  readonly intervalStart: string;
  readonly intervalEnd: string;
  readonly timeOfDay: string;
  readonly runMissed?: boolean | undefined;
  readonly onceAt: string;
  readonly savedRunAt: string | null;
  readonly prepareWorkspace: boolean;
  readonly weekdays: ReadonlySet<number>;
  readonly projectId: string;
  readonly threadId: string;
  readonly workspaceMode: WorkspaceMode;
  readonly baseRef: string;
  readonly startFromOrigin: boolean;
  readonly existingWorktreePath: string;
  readonly modelKey: string;
  readonly accountPinned: boolean;
  /** Auto picks the model of each new chat; `modelKey` is what it falls back to. */
  readonly autoModel: boolean;
  /** Not editable in the dialog, but preserved so editing an agent-created task keeps its modes. */
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /**
   * The task's original model selection. The picker only edits
   * `instanceId:model`; keeping the source object preserves provider options
   * (reasoning, temperature, …) when the model itself is left unchanged.
   */
  readonly baseModelSelection: ModelSelection | null;
  readonly signatureEnabled: boolean;
  readonly signatureHeader: string;
  readonly signatureEncoding: "hex" | "base64";
  readonly signaturePrefix: string;
  /** Write-only: empty keeps the secret already stored on the server. */
  readonly signatureSecret: string;
  /** Minutes as typed; empty runs every held request regardless of age. */
  readonly maxDeliveryAgeMinutes: string;
}

/** GitHub's signature settings, the most common sender. */
export const WEBHOOK_SIGNATURE_DEFAULTS = {
  signatureHeader: "x-hub-signature-256",
  signatureEncoding: "hex",
  signaturePrefix: "sha256=",
} as const;

export function createEmptyDraft(projectId: string, now = Date.now()): DraftState {
  return {
    editingId: null,
    title: "",
    prompt: "",
    enabled: true,
    scheduleMode: "fixed",
    intervalMinutes: "15",
    ...intervalTimes(),
    timeOfDay: "09:00",
    onceAt: scheduledMessageLocalDateTime(now + 3_600_000),
    savedRunAt: scheduledMessageInstant(now + 3_600_000, now),
    prepareWorkspace: false,
    weekdays: new Set([1, 2, 3, 4, 5]),
    projectId,
    threadId: "",
    workspaceMode: "worktree",
    baseRef: "main",
    startFromOrigin: true,
    existingWorktreePath: "",
    modelKey: "",
    accountPinned: false,
    autoModel: false,
    runtimeMode: "full-access",
    interactionMode: "default",
    baseModelSelection: null,
    signatureEnabled: false,
    ...WEBHOOK_SIGNATURE_DEFAULTS,
    signatureSecret: "",
    maxDeliveryAgeMinutes: "",
  };
}

type TaskWords = Pick<DraftState, "title" | "prompt">;
let unfinishedTask: TaskWords | null = null;

/** Keeps what was written in a new task that is closed unsaved; null once it is saved or given up. */
export function keepUnfinishedTask(words: TaskWords | null): void {
  unfinishedTask = words && { title: words.title, prompt: words.prompt };
}

/** A new task, with the words of one that was closed by Escape or a click beside the form. */
export function createNewTaskDraft(projectId: string): DraftState {
  return { ...createEmptyDraft(projectId), ...unfinishedTask };
}

/** Null when the draft's time, date or age limit is invalid; the caller reports it and does not save. */
export function scheduleFromDraft(draft: DraftState): ScheduledTaskUpsertSchedule | null {
  if (draft.scheduleMode === "once") {
    // The minute picker loses seconds and cannot distinguish the two hours when clocks go back.
    const runAt =
      draft.savedRunAt && scheduledMessageLocalDateTime(draft.savedRunAt) === draft.onceAt
        ? draft.savedRunAt
        : (scheduledMessageInstant(draft.onceAt) ?? scheduledMessageInstant(draft.onceAt, 0));
    return runAt === null
      ? null
      : { type: "once", runAt, ...(draft.prepareWorkspace ? { prepareWorkspace: true } : {}) };
  }
  if (draft.scheduleMode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    const secret = draft.signatureSecret.trim();
    return {
      type: "webhook",
      signature: draft.signatureEnabled
        ? {
            header: draft.signatureHeader.trim(),
            encoding: draft.signatureEncoding,
            prefix: draft.signaturePrefix,
            ...(secret ? { secret } : {}),
          }
        : null,
      maxDeliveryAgeMinutes,
    };
  }
  if (draft.scheduleMode === "interval") return intervalFromDraft(draft);
  // The time field reads "" while it is empty or half typed.
  if (!draft.timeOfDay) return null;
  const selectedEveryDay = draft.weekdays.size === 0 || draft.weekdays.size === 7;
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(draft.runMissed === undefined ? {} : { runMissed: draft.runMissed }),
    ...(selectedEveryDay ? {} : { weekdays: [...draft.weekdays].toSorted() }),
  };
}

type TaskFields = Pick<
  ScheduledTask,
  | "id"
  | "title"
  | "prompt"
  | "enabled"
  | "schedule"
  | "projectId"
  | "threadId"
  | "workspaceStrategy"
  | "modelSelection"
  | "accountPinned"
  | "autoModel"
  | "runtimeMode"
  | "interactionMode"
>;

export function taskToDraft(task: TaskFields, defaultOnceAt?: string): DraftState {
  const schedule = task.schedule;
  const interval = schedule.type === "interval" ? schedule : undefined;
  const weekdays =
    schedule.type === "fixed_time" && schedule.weekdays && schedule.weekdays.length > 0
      ? new Set(schedule.weekdays)
      : new Set([0, 1, 2, 3, 4, 5, 6]);
  return {
    editingId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    scheduleMode:
      schedule.type === "once"
        ? "once"
        : schedule.type === "interval"
          ? "interval"
          : schedule.type === "webhook"
            ? "webhook"
            : "fixed",
    intervalMinutes:
      schedule.type === "interval" ? String(Math.max(1, schedule.everyMs / 60_000)) : "15",
    intervalDays: interval?.weekdays?.length ? new Set(interval.weekdays) : undefined,
    limitHours: interval?.hours == null ? undefined : true,
    ...intervalTimes(interval?.hours),
    runMissed: schedule.type === "fixed_time" ? schedule.runMissed : undefined,
    // An agent can save "5:00"; the time field only shows "05:00".
    timeOfDay: schedule.type === "fixed_time" ? schedule.timeOfDay.padStart(5, "0") : "09:00",
    onceAt:
      schedule.type === "once"
        ? scheduledMessageLocalDateTime(schedule.runAt)
        : (defaultOnceAt ?? scheduledMessageLocalDateTime(Date.now() + 3_600_000)),
    savedRunAt: schedule.type === "once" ? schedule.runAt : null,
    prepareWorkspace: schedule.type === "once" && schedule.prepareWorkspace === true,
    weekdays,
    projectId: task.projectId,
    threadId: task.threadId ?? "",
    workspaceMode: task.workspaceStrategy.type,
    baseRef: task.workspaceStrategy.type === "worktree" ? task.workspaceStrategy.baseRef : "main",
    startFromOrigin:
      task.workspaceStrategy.type === "worktree"
        ? (task.workspaceStrategy.startFromOrigin ?? false)
        : true,
    existingWorktreePath:
      task.workspaceStrategy.type === "existing_worktree"
        ? task.workspaceStrategy.worktreePath
        : "",
    modelKey: `${task.modelSelection.instanceId}:${task.modelSelection.model}`,
    accountPinned: task.accountPinned === true,
    autoModel: task.autoModel === true,
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
    baseModelSelection: task.modelSelection,
    ...(schedule.type === "webhook" && schedule.signature !== null
      ? {
          signatureEnabled: true,
          signatureHeader: schedule.signature.header,
          signatureEncoding: schedule.signature.encoding,
          signaturePrefix: schedule.signature.prefix,
        }
      : { signatureEnabled: false, ...WEBHOOK_SIGNATURE_DEFAULTS }),
    signatureSecret: "",
    maxDeliveryAgeMinutes:
      schedule.type === "webhook" && schedule.maxDeliveryAgeMinutes != null
        ? String(schedule.maxDeliveryAgeMinutes)
        : "",
  };
}

/** A new daily task that sends the message where it was written. */
export function repeatedMessageDraft(message: RepeatedMessage): DraftState {
  return {
    ...taskToDraft({
      ...message,
      id: ScheduledTaskId.make("new"),
      title: "",
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: message.timeOfDay },
    }),
    editingId: null,
  };
}

/** Only form fields cross over. A webhook needs its own URL and a fresh signing secret. */
export function duplicateTaskDraft(task: ScheduledTask, now = Date.now()): DraftState {
  const draft = taskToDraft(task);
  return {
    ...draft,
    editingId: null,
    title: `Copy of ${task.title}`,
    enabled: false,
    ...(draft.savedRunAt && Date.parse(draft.savedRunAt) <= now
      ? { onceAt: "", savedRunAt: null }
      : {}),
  };
}

/** Saved schedules omit disabled hour limits and full weeks. */
export function comparableTaskDraft(draft: DraftState) {
  return {
    ...draft,
    limitHours: draft.limitHours === true,
    intervalDays: draft.intervalDays?.size === 7 ? undefined : draft.intervalDays,
  };
}

/** The name and prompt can change independently. Keep the run settings together so two edits
 * cannot combine into a schedule or destination neither window chose. Enabled has its own switch. */
export function mergeTaskDraft(
  base: DraftState,
  local: DraftState,
  incoming: DraftState,
  disputed: readonly string[] = [],
) {
  const settings = (draft: DraftState) => {
    const {
      title: _title,
      prompt: _prompt,
      enabled: _enabled,
      ...rest
    } = comparableTaskDraft(draft);
    return rest;
  };
  const { field, conflicts } = scheduledTaskMerge(base, local, incoming, disputed);
  const title = field("Name", (draft) => draft.title);
  const prompt = field("Prompt", (draft) => draft.prompt);
  const run = field("Run settings", settings);
  return {
    conflicts,
    draft: conflicts.length ? null : { ...run, title, prompt, enabled: incoming.enabled },
  };
}

/** A named account survives catalog changes and edits to unrelated schedule fields. */
export function scheduledTaskModelSelection(
  settings: ServerSettings,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
  entries: readonly ProviderInstanceEntry[],
  modelOptionsByInstance: ReturnType<typeof getCustomModelOptionsByInstance>,
  draft?: { readonly selection: ModelSelection; readonly accountPinned: boolean },
): ModelSelection | null {
  if (
    draft &&
    (draft.accountPinned ||
      entries.some((entry) => entry.instanceId === draft.selection.instanceId && entry.enabled))
  ) {
    return draft.selection;
  }
  const available = entries.filter(isProviderInstancePickerReady).map((entry) => ({
    entry,
    models: (modelOptionsByInstance.get(entry.instanceId) ?? []).filter(
      (model) => !model.isLegacy && !model.isUnavailable,
    ),
  }));
  const configured = resolveProjectSettings(settings, project?.id ?? null, project).settings
    .defaultModelSelection;
  for (const selection of [configured, settings.defaultModelSelection]) {
    if (!selection) continue;
    const account = available.find(({ entry }) => entry.instanceId === selection.instanceId);
    if (!account) continue;
    const model = resolveSelectableModel(account.entry.driverKind, selection.model, account.models);
    if (model) return model === selection.model ? selection : { ...selection, model };
  }
  const models = available.flatMap(({ entry, models }) =>
    models.map((model) => ({ instanceId: entry.instanceId, model })),
  );
  const fallback = models.find(({ model }) => model.isDefault) ?? models[0];
  return fallback ? { instanceId: fallback.instanceId, model: fallback.model.slug } : null;
}

/**
 * Where the address of a webhook task would be. A saved task comes without it on devices that may
 * not see addresses, and saving again does not change that.
 */
export function missingWebhookUrlText(task: Pick<ScheduledTask, "schedule"> | null): string {
  return task?.schedule.type === "webhook"
    ? "This device may not see the URL. Open this task in the SSHCode app on its computer."
    : "The URL appears after you save.";
}
