import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./state/models.ts";

const HOUR = 3_600_000;
const HOURS = 24;

/** What the day reads of a chat or subagent. */
export type DayThread = Pick<
  EnvironmentThreadShell,
  "createdAt" | "environmentId" | "latestUserMessageAt" | "providerInstanceId" | "runtime"
> & {
  readonly lineage: Pick<EnvironmentThreadShell["lineage"], "relationshipToParent">;
  readonly latestRun: Pick<
    NonNullable<EnvironmentThreadShell["latestRun"]>,
    "requestedAt" | "startedAt" | "completedAt"
  > | null;
};

export interface DayActivity {
  /** How busy each of the 24 hours was, 0 (quiet) to 4, relative to the busiest. */
  readonly levels: ReadonlyArray<0 | 1 | 2 | 3 | 4>;
  /** The hour `now` falls in, counted from the start; later hours have not happened. */
  readonly currentHour: number;
  /** Chats that were started, written to or ran in these hours. */
  readonly chats: number;
  /** Subagents that ran in these hours. */
  readonly subagents: number;
  /** Chats and subagents running right now. */
  readonly working: number;
  /** The `environment:instance` behind the most of these hours, for the card's colour. */
  readonly leadSource: string | null;
}

/** The hours each chat lit when last asked, and the clock they were read at. */
const hoursByThread = new WeakMap<
  DayThread,
  { readonly now: number; readonly start: number; readonly hours: number }
>();

/**
 * The hours a chat lights, one bit each. The day is counted again on every update of the list,
 * which changes a few chats of thousands, so an unchanged chat keeps its hours for the minute.
 */
function threadHours(thread: DayThread, now: number, start: number): number {
  const known = hoursByThread.get(thread);
  if (known !== undefined && known.now === now && known.start === start) return known.hours;
  const currentHour = Math.max(0, Math.min(HOURS - 1, Math.floor((now - start) / HOUR)));
  // `now` is the minute clock, so a chat made since its last tick reads as "after now";
  // it belongs to the current hour, not to nowhere until the next tick.
  const hourOf = (instant: number) =>
    instant >= start ? Math.min(currentHour, Math.floor((instant - start) / HOUR)) : null;
  const active = threadRuntimeIsActive(thread.runtime);
  let hours = 0;
  const run = thread.latestRun;
  const runStart = Date.parse(run?.startedAt ?? run?.requestedAt ?? "");
  const runEnd = active ? now : Date.parse(run?.completedAt ?? "");
  if (Number.isFinite(runStart)) {
    const end = Number.isFinite(runEnd) ? runEnd : runStart;
    const from = hourOf(Math.max(runStart, start));
    const to = hourOf(Math.min(end, now));
    if (from !== null && to !== null && end >= start) {
      for (let hour = from; hour <= to; hour++) hours |= 1 << hour;
    }
  } else if (active) {
    hours |= 1 << currentHour;
  }
  // A subagent's start and its lead's messages are the lead's doing, not a run of its own. A chat
  // nobody wrote in, like the one a new computer comes with, is not a chat of the day either.
  const used = run !== null || thread.latestUserMessageAt !== null;
  if (thread.lineage.relationshipToParent !== "subagent" && used) {
    for (const moment of [thread.createdAt, thread.latestUserMessageAt]) {
      const hour = hourOf(Date.parse(moment ?? ""));
      if (hour !== null) hours |= 1 << hour;
    }
  }
  hoursByThread.set(thread, { now, start, hours });
  return hours;
}

const sourceInstanceId = (thread: DayThread) =>
  thread.runtime && threadRuntimeIsActive(thread.runtime)
    ? thread.runtime.providerInstanceId
    : thread.providerInstanceId;

/** Whether two versions of a chat count the same towards the day. */
function countsAlike(before: DayThread, after: DayThread, now: number, start: number): boolean {
  return (
    before === after ||
    (before.lineage.relationshipToParent === after.lineage.relationshipToParent &&
      threadRuntimeIsActive(before.runtime) === threadRuntimeIsActive(after.runtime) &&
      before.environmentId === after.environmentId &&
      sourceInstanceId(before) === sourceInstanceId(after) &&
      threadHours(before, now, start) === threadHours(after, now, start))
  );
}

/**
 * `buildDayActivity` for a list that is asked about on every update. While agents work, updates
 * replace chats without changing what they add to the day; the last answer then stands, as the
 * same object, instead of counting every chat again.
 */
export function createDayActivityReader() {
  let last:
    | {
        readonly threads: ReadonlyArray<DayThread>;
        readonly now: number;
        readonly start: number;
        readonly activity: DayActivity;
      }
    | undefined;
  return (threads: ReadonlyArray<DayThread>, now: number, start: number): DayActivity => {
    const known = last;
    const activity =
      known !== undefined &&
      known.now === now &&
      known.start === start &&
      known.threads.length === threads.length &&
      threads.every((thread, index) => countsAlike(known.threads[index]!, thread, now, start))
        ? known.activity
        : buildDayActivity(threads, now, start);
    last = { threads, now, start, activity };
    return activity;
  };
}

/**
 * Twenty-four hours from `start` (epoch milliseconds, on an hour), by the hour, from the
 * chats and subagents the client already holds: each one lights the hours its latest run
 * spanned, plus the hours it was started and last written to. Start at local midnight for
 * today, or 23 hours before the current hour for the day up to now.
 */
export function buildDayActivity(
  threads: ReadonlyArray<DayThread>,
  now: number,
  start: number,
): DayActivity {
  const currentHour = Math.max(0, Math.min(HOURS - 1, Math.floor((now - start) / HOUR)));
  const counts = Array.from({ length: HOURS }, () => 0);
  let chats = 0;
  let subagents = 0;
  let working = 0;
  const hoursBySource = new Map<string, number>();
  for (const thread of threads) {
    const subagent = thread.lineage.relationshipToParent === "subagent";
    const active = threadRuntimeIsActive(thread.runtime);
    const hours = threadHours(thread, now, start);
    if (active) working++;
    if (hours === 0) continue;
    if (subagent) subagents++;
    else chats++;
    let lit = 0;
    for (let hour = 0; hour < HOURS; hour++) {
      if ((hours & (1 << hour)) === 0) continue;
      lit++;
      counts[hour] = (counts[hour] ?? 0) + 1;
    }
    const source = `${thread.environmentId}:${sourceInstanceId(thread)}`;
    hoursBySource.set(source, (hoursBySource.get(source) ?? 0) + lit);
  }
  const peak = Math.max(...counts);
  let leadSource: string | null = null;
  for (const [source, hours] of hoursBySource) {
    if (leadSource === null || hours > (hoursBySource.get(leadSource) ?? 0)) leadSource = source;
  }
  return {
    levels: counts.map((count) =>
      count === 0 ? 0 : (Math.max(1, Math.ceil((count / peak) * 4)) as 1 | 2 | 3 | 4),
    ),
    currentHour,
    chats,
    subagents,
    working,
    leadSource,
  };
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The card's one line: `6 chats · 14 subagents`, or what a quiet day says instead. */
export function dayActivitySummary(activity: Pick<DayActivity, "chats" | "subagents">) {
  if (activity.chats === 0 && activity.subagents === 0) return "Nothing yet";
  return [
    ...(activity.chats > 0 ? [plural(activity.chats, "chat")] : []),
    ...(activity.subagents > 0 ? [plural(activity.subagents, "subagent")] : []),
  ].join(" · ");
}
