/** What both apps' forms for a scheduled task call things, and what they refuse to save. */
import {
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

/** Keep local input on a clash so the editor can show it for review before saving. */
export function scheduledTaskMerge<Draft>(
  base: Draft,
  local: Draft,
  incoming: Draft,
  disputed: readonly string[] = [],
) {
  const conflicts: string[] = [];
  function field<T>(
    name: string,
    read: (draft: Draft) => T,
    compareAs: (value: T) => unknown = (value) => value,
  ): T {
    const before = compareAs(read(base));
    const here = read(local);
    const there = read(incoming);
    const edited = compareAs(here);
    const latest = compareAs(there);
    if (Equal.equals(before, latest) || Equal.equals(edited, latest)) return here;
    // After a clash, typing the opening value again is an edit, too.
    if (Equal.equals(before, edited) && !disputed.includes(name)) return there;
    conflicts.push(name);
    return here;
  }
  return { field, conflicts };
}

/** By `Date#getDay`. */
export const SCHEDULED_TASK_WEEKDAY_LABELS = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;

/** A week as people read one, from Monday on. */
export const SCHEDULED_TASK_WEEK = [
  { day: 1, short: "Mo" },
  { day: 2, short: "Tu" },
  { day: 3, short: "We" },
  { day: 4, short: "Th" },
  { day: 5, short: "Fr" },
  { day: 6, short: "Sa" },
  { day: 0, short: "Su" },
] as const;

export const SCHEDULED_TASK_WORKSPACE_LABELS: Readonly<
  Record<OrchestrationV2ThreadLaunchWorkspaceStrategy["type"], string>
> = {
  worktree: "Create a new worktree",
  root: "Use the project checkout",
  existing_worktree: "Use a specific checkout",
};

export const SCHEDULED_TASK_GONE = "This scheduled task no longer exists.";
export const SCHEDULED_TASK_AWAY = "Reconnect this computer before saving.";

export const SCHEDULED_TASK_RUN_MISSED = "Run once when the computer is back";
export const SCHEDULED_TASK_LIMIT_HOURS = "Limit hours";
export const SCHEDULED_TASK_HOUR_FIELDS = [
  ["intervalStart", "From"],
  ["intervalEnd", "Until"],
] as const;
export const SCHEDULED_TASK_OVERNIGHT = "Starts on the selected days and ends the next day.";
export const INTERVAL_LIMITS_UPDATE = "Update SSHCode on this computer to limit hours or days.";
export const INVALID_INTERVAL_HOURS = "Choose different start and end times.";

/** Omit clears on older computers. The form reports an error for active options they lack. */
export function omitUnsupportedScheduleClears(
  schedule: ScheduledTaskUpsertSchedule,
  config:
    | Pick<ServerConfig, "scheduledTaskIntervalLimits" | "scheduledTaskCatchUp">
    | null
    | undefined,
): ScheduledTaskUpsertSchedule {
  if (
    schedule.type === "interval" &&
    !config?.scheduledTaskIntervalLimits &&
    !schedule.hours &&
    !schedule.weekdays?.length
  ) {
    return { type: "interval", everyMs: schedule.everyMs };
  }
  if (
    schedule.type === "fixed_time" &&
    !config?.scheduledTaskCatchUp &&
    schedule.runMissed === false
  ) {
    const { runMissed: _, ...rest } = schedule;
    return rest;
  }
  return schedule;
}

export function intervalTimes(hours?: string | null) {
  return {
    intervalStart: hours?.slice(0, 5) ?? "09:00",
    intervalEnd: hours?.slice(6) ?? "17:00",
  };
}

/** An untouched limit is omitted. Clearing one takes an explicit empty week or null hours. */
export function intervalFromDraft(draft: {
  readonly intervalMinutes: string;
  readonly intervalDays?: Iterable<number> | undefined;
  readonly limitHours?: boolean | undefined;
  readonly intervalStart: string;
  readonly intervalEnd: string;
}): Extract<ScheduledTaskUpsertSchedule, { type: "interval" }> | null {
  const { intervalDays, limitHours, intervalStart, intervalEnd } = draft;
  const weekdays = intervalDays && [...new Set(intervalDays)].sort((a, b) => a - b);
  if (
    weekdays &&
    (!weekdays.length || weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6))
  )
    return null;
  if (limitHours && (!intervalStart || !intervalEnd || intervalStart === intervalEnd)) return null;
  return {
    type: "interval",
    everyMs: Math.round(Number(draft.intervalMinutes) * 60_000),
    ...(weekdays ? { weekdays: weekdays.length === 7 ? [] : weekdays } : {}),
    ...(limitHours === undefined
      ? {}
      : { hours: limitHours ? `${intervalStart}-${intervalEnd}` : null }),
  };
}

/** Asked before a delete: nothing brings the task, its history or its webhook URL back. */
export const deleteScheduledTaskQuestion = (task: Pick<ScheduledTask, "title" | "schedule">) => ({
  title: `Delete scheduled task "${task.title}"?`,
  message: `${task.schedule.type === "webhook" ? "Its webhook URL stops working. " : ""}Chats it already started are kept.`,
});

/**
 * What a save is missing, named by the form's own labels in form order; null when complete. A
 * prompt names its task, so without one the name is not asked for as well.
 */
export function missingScheduledTaskFieldsMessage(fields: {
  readonly name: string;
  readonly prompt: string;
  readonly project: boolean;
  readonly model: boolean;
}): string | null {
  const missing = [
    fields.name.trim() || !fields.prompt.trim() ? null : "Name",
    fields.project ? null : "Project",
    fields.prompt.trim() ? null : "Prompt",
    fields.model ? null : "Model",
  ].filter((label) => label !== null);
  if (missing.length === 0) return null;
  const list =
    missing.length <= 2
      ? missing.join(" and ")
      : `${missing.slice(0, -1).join(", ")}, and ${missing.at(-1)}`;
  return `Fill in ${list}.`;
}

/**
 * Whether a saved webhook task already has a signing secret stored on the computer.
 * Indirect sessions omit `task.webhook` to keep the bearer URL private, so a saved
 * signature configuration itself proves the secret is present.
 */
export function scheduledTaskHasWebhookSecret(
  task: Pick<ScheduledTask, "schedule" | "webhook"> | null | undefined,
): boolean {
  if (task?.schedule.type !== "webhook") return false;
  if (task.webhook !== undefined) return task.webhook.hasSecret;
  return task.schedule.signature !== null;
}

/** Null while the schedule can run. A null schedule is one the form could not read as its kind. */
export function scheduledTaskScheduleProblem(form: {
  readonly type: ScheduledTaskUpsertSchedule["type"];
  readonly schedule: ScheduledTaskUpsertSchedule | null;
  /** The computer already keeps a signing secret for this task. */
  readonly hasSecret: boolean;
}): { readonly title: string; readonly message: string } | null {
  const { type, schedule } = form;
  const invalid = {
    once: { title: "Invalid date and time", message: "Choose a valid date and time." },
    fixed_time: { title: "Invalid schedule", message: "Choose a time and at least one day." },
    interval: { title: "Invalid interval", message: "Enter an interval of at least one minute." },
    webhook: {
      title: "Invalid age limit",
      message: `Enter whole minutes from 1 to ${MAX_WEBHOOK_DELIVERY_AGE_MINUTES}, or leave it blank.`,
    },
  }[type];
  if (schedule === null) return invalid;
  if (schedule.type === "interval")
    return Number.isSafeInteger(schedule.everyMs) &&
      schedule.everyMs >= MIN_SCHEDULED_TASK_INTERVAL_MS
      ? null
      : invalid;
  if (schedule.type === "webhook" && schedule.signature)
    return schedule.signature.header && (schedule.signature.secret || form.hasSecret)
      ? null
      : {
          title: "Signing secret is required",
          message: "Enter the signature header and secret.",
        };
  return null;
}

/** Why a form cannot be saved yet, first by its empty fields, then its schedule and its folder. */
export function scheduledTaskFormProblem(
  form: Parameters<typeof missingScheduledTaskFieldsMessage>[0] &
    Parameters<typeof scheduledTaskScheduleProblem>[0] & {
      readonly workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy["type"];
      readonly checkoutPath: string;
    },
): { readonly title: string; readonly message: string } | null {
  const missing = missingScheduledTaskFieldsMessage(form);
  if (missing !== null) return { title: "Scheduled task is incomplete", message: missing };
  return (
    scheduledTaskScheduleProblem(form) ??
    (form.workspace === "existing_worktree" && !form.checkoutPath.trim()
      ? {
          title: "Checkout path is required",
          message: "Enter the path of the checkout to run in.",
        }
      : null)
  );
}

const NAME_LENGTH = 80;

/** What a task without a name of its own is called: the first line of what it asks. */
export function scheduledTaskNameFromPrompt(prompt: string): string {
  const line = prompt.trim().split("\n", 1)[0]!.trim();
  return line.length <= NAME_LENGTH ? line : line.slice(0, NAME_LENGTH - 1).trimEnd() + "…";
}
