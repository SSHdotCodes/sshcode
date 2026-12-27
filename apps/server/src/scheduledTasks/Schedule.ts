import { MIN_SCHEDULED_TASK_INTERVAL_MS, type ScheduledTaskSchedule } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MINUTE_MS = 60_000;

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

type Interval = Extract<ScheduledTaskSchedule, { type: "interval" }>;

/** An overnight window belongs to the weekday it opens on, even after midnight. */
export function allowsIntervalRun(schedule: Interval, at: DateTime.DateTime): boolean {
  if (!schedule.hours && !schedule.weekdays?.length) return true;
  const { hour, minute, weekDay } = DateTime.toParts(at);
  let day = weekDay;
  if (schedule.hours) {
    // The wire format pads both hours, so wall times compare in order.
    const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    const start = schedule.hours.slice(0, 5);
    const end = schedule.hours.slice(6);
    if (start < end) {
      if (time < start || time >= end) return false;
    } else if (time < end) {
      day = (day + 6) % 7;
    } else if (time < start) return false;
  }
  return !schedule.weekdays?.length || schedule.weekdays.includes(day);
}

/** The first minute on the new clock, when the offset changes before the next opening. */
function clockChange(from: DateTime.Zoned, until: DateTime.Zoned) {
  const offset = DateTime.zonedOffset(from);
  let low = Math.floor(DateTime.toEpochMillis(from) / MINUTE_MS);
  let high = Math.floor(DateTime.toEpochMillis(until) / MINUTE_MS);
  const at = (minute: number) =>
    DateTime.makeZonedUnsafe(minute * MINUTE_MS, { timeZone: from.zone });
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (DateTime.zonedOffset(at(mid)) === offset) low = mid;
    else high = mid;
  }
  return at(high);
}

function nextAllowedInterval(
  schedule: Interval,
  slot: DateTime.DateTime,
): DateTime.DateTime | null {
  if (allowsIntervalRun(schedule, slot)) return slot;
  const start = parseTimeOfDay(schedule.hours?.slice(0, 5) ?? "00:00");
  if (!start) return null;
  // Search at the current offset so a repeated hour stays on the correct side of the change.
  const local = DateTime.isZoned(slot)
    ? DateTime.setZoneOffset(slot, DateTime.zonedOffset(slot))
    : slot;
  for (let offset = 0; offset <= 7; offset++) {
    const opening = DateTime.setParts(DateTime.add(local, { days: offset }), {
      ...start,
      second: 0,
      millisecond: 0,
    });
    if (!DateTime.isGreaterThan(opening, slot) || !allowsIntervalRun(schedule, opening)) continue;
    if (!DateTime.isZoned(slot)) return opening;
    const actual = DateTime.setZone(opening, slot.zone);
    if (DateTime.zonedOffset(actual) === DateTime.zonedOffset(slot)) return actual;
    // A jump can land inside a window, skip it completely or reopen one that just closed.
    return nextAllowedInterval(schedule, clockChange(slot, actual));
  }
  return null;
}

export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
  intervalDueAt?: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") return DateTime.makeUnsafe(schedule.runAt);
  if (schedule.type === "interval") {
    // Persisted rows created before the one-minute floor remain readable, but
    // they must not retain their old high-frequency execution rate.
    const interval = Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
    // Keep the cadence through late polls. A more distant slot predates
    // a clock correction or lies across a closed window.
    const elapsed = intervalDueAt
      ? DateTime.toEpochMillis(from) - DateTime.toEpochMillis(intervalDueAt)
      : 0;
    const delay =
      elapsed < -interval ? interval : elapsed < 0 ? -elapsed : interval - (elapsed % interval);
    return nextAllowedInterval(schedule, DateTime.add(from, { milliseconds: delay }));
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = DateTime.setParts(DateTime.add(from, { days: offset }), {
      hour: time.hour,
      minute: time.minute,
      second: 0,
      millisecond: 0,
    });
    if (DateTime.toEpochMillis(candidate) <= DateTime.toEpochMillis(from)) continue;
    if (weekdays !== null && !weekdays.has(DateTime.toParts(candidate).weekDay)) continue;
    return candidate;
  }
  return null;
}

/**
 * The next run of a recurring task whose `dueAt` was set before the computer's clock went
 * back, or null while `dueAt` still stands. A small correction right after a fixed-time run
 * makes that same time come round again, so one skipped occurrence is left alone.
 */
export function runAtAfterClockSetBack(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type !== "interval" && schedule.type !== "fixed_time") return null;
  const next = nextScheduledRunAt(schedule, now, dueAt);
  if (next === null) return null;
  const latest = schedule.type === "interval" ? next : nextScheduledRunAt(schedule, next);
  return latest !== null && DateTime.isGreaterThan(dueAt, latest) ? next : null;
}

/**
 * The fixed time in the time zone of `now` that a run set in another zone stands for, or null
 * while `dueAt` still stands. It is the nearest one, so no day gets a second run. A day whose
 * time has passed here already keeps the run it had.
 */
export function runAtAfterZoneChange(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.Zoned,
): DateTime.DateTime | null {
  if (schedule.type === "interval" && DateTime.isGreaterThan(dueAt, now)) {
    const here = DateTime.setZone(dueAt, now.zone);
    return allowsIntervalRun(schedule, here) ? null : nextAllowedInterval(schedule, here);
  }
  if (schedule.type !== "fixed_time") return null;
  const here = DateTime.setZone(dueAt, now.zone);
  let next = nextScheduledRunAt(schedule, DateTime.subtract(here, { hours: 12 }));
  // Zones lie up to 26 hours apart. Without a run on every day, the nearest one can be further
  // back than half a day, and the one after it days away.
  if (next !== null && DateTime.isGreaterThan(next, DateTime.add(here, { hours: 12 })))
    next = nextScheduledRunAt(schedule, DateTime.subtract(here, { hours: 26 }));
  if (next === null || !DateTime.isGreaterThan(next, now)) return null;
  return DateTime.toEpochMillis(next) === DateTime.toEpochMillis(dueAt) ? null : next;
}

/**
 * Canonical form of a weekday mask, mirroring how `nextScheduledRunAt` reads
 * it: order and duplicates are irrelevant, and an empty/omitted mask means the
 * same as explicitly listing all seven days — daily.
 */
function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

/** Semantic equality for schedules: true iff both fire at the same times. */
export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "once") {
    return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  }
  if (a.type === "interval") {
    return (
      b.type === "interval" &&
      a.everyMs === b.everyMs &&
      (a.hours ?? null) === (b.hours ?? null) &&
      weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
    );
  }
  // Webhook tasks never have a next run, whatever their signature settings.
  if (a.type === "webhook") return b.type === "webhook";
  if (b.type !== "fixed_time") return false;
  // The contract accepts padded and unpadded hours ("9:00" and "09:00"), so
  // compare the parsed time — string equality would treat a format-only edit
  // as a schedule change and recompute the pending run.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
  );
}

/** Whether it runs more than once in 24 hours. A fixed time comes round once a day at most. */
export function repeatsWithinADay(schedule: ScheduledTaskSchedule): boolean {
  return schedule.type === "interval" && schedule.everyMs < 24 * 60 * MINUTE_MS;
}

/**
 * How late a fixed-time run may fire before it counts as missed. Covers poll
 * jitter and short sleeps, while a server booted hours after the slot skips
 * to the next occurrence instead of firing stale work at a random time.
 */
export const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

/**
 * True when a due fixed-time run was missed by more than the grace window and
 * should be rescheduled to its next occurrence instead of firing now.
 * Interval schedules are never considered missed: an overdue interval task
 * catching up with a single run is the desired behaviour.
 */
export function isMissedFixedTimeRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  // A single stored due time names the catch-up. Its successor is calculated from now.
  if (schedule.type !== "fixed_time" || schedule.runMissed) return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}
