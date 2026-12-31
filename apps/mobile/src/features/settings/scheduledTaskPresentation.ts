import { isFinishedOnceTask } from "@t3tools/client-runtime/scheduled-message";
import { HELD_BOT_ROUTINE } from "@t3tools/client-runtime/scheduled-task-history";
import type { ScheduledTask, ScheduledTaskUpsertSchedule } from "@t3tools/contracts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function formatScheduledTaskInterval(everyMs: number): string {
  const units = [
    [7 * DAY, "week"],
    [DAY, "day"],
    [HOUR, "hour"],
    [MINUTE, "minute"],
    [1_000, "second"],
    [1, "millisecond"],
  ] as const;
  let remaining = everyMs;
  const parts: string[] = [];
  for (const [size, unit] of units) {
    const count = Math.floor(remaining / size);
    if (count === 0) continue;
    if (count === 1 && remaining === everyMs && remaining === size) return `Every ${unit}`;
    parts.push(`${count} ${unit}${count === 1 ? "" : "s"}`);
    remaining %= size;
  }
  return `Every ${parts.join(" ")}`;
}

function localCalendarDay(date: Date): number {
  // Compare calendar days, not 24-hour spans: DST days can have 23 or 25 hours.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

export function formatNextScheduledTaskRun(nextRunAt: string, now: number): string {
  const next = new Date(nextRunAt);
  const current = new Date(now);
  const remaining = next.getTime() - now;
  if (!Number.isFinite(remaining)) return "Next run unavailable";
  if (remaining <= 0) return "Next run due";

  const days = localCalendarDay(next) - localCalendarDay(current);
  if (days === 0) {
    if (remaining < MINUTE) return "Next run in less than a minute";
    const minutes = Math.round(remaining / MINUTE);
    const unit = minutes < 60 ? "minute" : "hour";
    const count = minutes < 60 ? minutes : Math.round(remaining / HOUR);
    return `Next run in ${count} ${unit}${count === 1 ? "" : "s"}`;
  }

  const time = next.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 1) return `Next run tomorrow at ${time}`;
  if (days <= 7) {
    return `Next run next ${next.toLocaleDateString([], { weekday: "long" })} at ${time}`;
  }
  const date = next.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(next.getFullYear() !== current.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return `Next run ${date} at ${time}`;
}

export const WEEKDAYS = [
  { index: 1, label: "Mon" },
  { index: 2, label: "Tue" },
  { index: 3, label: "Wed" },
  { index: 4, label: "Thu" },
  { index: 5, label: "Fri" },
  { index: 6, label: "Sat" },
  { index: 0, label: "Sun" },
] as const;

/** A task's stored "HH:MM" as this device writes a time. */
export function formatTime(value: string): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  const time = new Date(2026, 0, 1, hours, minutes);
  return time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function repeatLabel(weekdays: ReadonlyArray<number>): string {
  const days = new Set(weekdays);
  if (days.size === 7) return "Every day";
  if (days.size === 5 && [1, 2, 3, 4, 5].every((day) => days.has(day))) return "Weekdays";
  return (
    WEEKDAYS.filter((day) => days.has(day.index))
      .map((day) => day.label)
      .join(", ") || "Choose days"
  );
}

/** "Weekdays at 9:00 AM", "Once · …": when a task runs. */
export function describeSchedule(
  schedule: ScheduledTask["schedule"] | ScheduledTaskUpsertSchedule,
  formatInstant: (instant: string) => string,
): string {
  if (schedule.type === "webhook") return "On webhook";
  if (schedule.type === "once") return `Once · ${formatInstant(schedule.runAt)}`;
  if (schedule.type === "interval") {
    const hours = schedule.hours?.split("-").map(formatTime).join("–");
    const days = schedule.weekdays?.length ? repeatLabel(schedule.weekdays) : null;
    return [formatScheduledTaskInterval(schedule.everyMs), days, hours].filter(Boolean).join(" · ");
  }
  const days = schedule.weekdays?.length ? repeatLabel(schedule.weekdays) : "Every day";
  return `${days} at ${formatTime(schedule.timeOfDay)}`;
}

/** The line under a task's name on both phones: when it runs, and what comes next. */
export function describeScheduledTask(
  task: Pick<
    ScheduledTask,
    "schedule" | "enabled" | "nextRunAt" | "lastRunStatus" | "lastRunHeldByBot" | "missedRunAt"
  > & { readonly lastRunAt?: ScheduledTask["lastRunAt"] },
  now: number,
  formatInstant: (instant: string) => string = (instant) => new Date(instant).toLocaleString(),
): string {
  if (task.schedule.type === "once" && isFinishedOnceTask(task, now)) {
    const when = formatInstant(
      task.lastRunStatus === "succeeded" && task.lastRunAt ? task.lastRunAt : task.schedule.runAt,
    );
    if (task.lastRunHeldByBot) return `${HELD_BOT_ROUTINE} · ${when}`;
    return task.lastRunStatus === "succeeded" ? `Sent ${when}` : `Paused before it ran · ${when}`;
  }
  const next = !task.enabled
    ? "Paused"
    : task.schedule.type === "webhook"
      ? "Listening"
      : task.nextRunAt
        ? formatNextScheduledTaskRun(task.nextRunAt, now)
        : "Not scheduled";
  const missed = task.missedRunAt ? ` · Missed ${formatInstant(task.missedRunAt)}` : "";
  const held = task.lastRunHeldByBot ? ` · ${HELD_BOT_ROUTINE}` : "";
  return `${describeSchedule(task.schedule, formatInstant)} · ${next}${missed}${held}`;
}
