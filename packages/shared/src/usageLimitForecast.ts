// @effect-diagnostics globalDate:off -- Forecasts are phrased in the viewer's zone, from wall-clock "now" via Date and Intl.
/**
 * Where a provider's limits are heading at the faster of recent and average spend, phrased the
 * way Claude's usage page puts it. Shared by web and mobile.
 *
 * @module usageLimitForecast
 */
import type { ServerProviderResetCredits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  currentResetCredits,
  formatDuration,
  isUsageWindowAlmostOut,
  isUsageWindowLimited,
  type LimitPoolWindow,
  untilAnnouncedReset,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

/**
 * Where a window is heading at its faster measured pace: running
 * dry before its reset (`runsOut`), lasting to the reset (`lasts`), or
 * already spent (`out`). `at` is the projected empty time for `runsOut`.
 */
export type LimitForecast =
  | {
      readonly kind: "runsOut";
      readonly windowId: string;
      readonly label: string;
      readonly at: number;
      readonly resetsAt: number;
      readonly pace: "average" | "recent";
    }
  | {
      readonly kind: "lasts" | "out" | "almostOut" | "steady";
      readonly windowId: string;
      readonly label: string;
      readonly resetsAt: number;
    };

const DEFAULT_WINDOW_MINS: Partial<Record<ServerProviderUsageWindow["kind"], number>> = {
  session: 5 * 60,
  weekly: 7 * 24 * 60,
};

/**
 * Window length: as reported, else the usual length for its kind. A monthly
 * window runs from the same date a calendar month before its reset.
 */
function windowLengthMs(window: ServerProviderUsageWindow, resetsAt: number): number | null {
  if (window.windowDurationMins !== undefined) {
    return window.windowDurationMins > 0 ? window.windowDurationMins * MINUTE : null;
  }
  const mins = DEFAULT_WINDOW_MINS[window.kind];
  if (mins !== undefined) return mins * MINUTE;
  if (window.kind !== "monthly") return null;
  return (
    resetsAt -
    DateTime.toEpochMillis(DateTime.subtract(DateTime.makeUnsafe(resetsAt), { months: 1 }))
  );
}

/** Effective start and span of a window, accounting for a mid-period banked reset. */
function windowSpan(
  window: ServerProviderUsageWindow,
  resetsAt: number,
): { readonly start: number; readonly length: number } | null {
  const fullLength = windowLengthMs(window, resetsAt);
  if (fullLength === null || fullLength <= 0) return null;
  const openedAt = resetsAt - fullLength;
  const restarted = window.restartedAt === undefined ? Number.NaN : Date.parse(window.restartedAt);
  const start =
    Number.isFinite(restarted) && restarted > openedAt && restarted < resetsAt
      ? restarted
      : openedAt;
  return { start, length: resetsAt - start };
}

/**
 * Early in a window a few busy minutes would project a run-out that the rest
 * of the window never sees, so a pace needs a tenth of the window behind it.
 */
const MIN_FORECAST_ELAPSED_SHARE = 0.1;

interface TimedMember {
  readonly used: number;
  readonly limited: boolean;
  /** Percent per millisecond; null when neither pace is known yet. */
  readonly rate: number | null;
  readonly usesRecent: boolean;
  readonly resetsAt: number;
}

/**
 * Projects a pool at each account's faster pace, refilling at its soonest reset.
 * Recent measurements have their own sampling guard and can speak before the
 * average has enough of its window behind it.
 */
export function limitForecast(
  window: Pick<ServerProviderUsageWindow, "id" | "label" | "usedPercent" | "limited"> & {
    readonly members: readonly { readonly window: ServerProviderUsageWindow }[];
  },
  now: number,
): LimitForecast | null {
  const timed = window.members.flatMap(({ window: reported }): ReadonlyArray<TimedMember> => {
    const member = untilAnnouncedReset(reported, now);
    const resetsAt = resetMillis(member);
    if (resetsAt === null || resetsAt <= now) return [];
    const span = windowSpan(member, resetsAt);
    const length = span?.length ?? null;
    const elapsed = span === null ? null : Math.max(0, Math.min(span.length, now - span.start));
    const limited = isUsageWindowLimited(member);
    const used = limited ? 100 : Math.max(0, Math.min(100, member.usedPercent));
    const average =
      length !== null && elapsed !== null && elapsed >= length * MIN_FORECAST_ELAPSED_SHARE
        ? used / elapsed
        : null;
    // An account at its limit cannot contribute more spending before the first reset.
    if (limited) return [{ used, limited, rate: 0, usesRecent: false, resetsAt }];
    // Missing history can fall back to the average. A measured flat period supersedes it.
    if (member.recentUsageFlat) return [{ used, limited, rate: 0, usesRecent: false, resetsAt }];
    const recent = validRecentPace(member);
    const usesRecent = recent !== null && (average === null || recent / HOUR > average);
    const rate = usesRecent ? recent / HOUR : average;
    return [{ used, limited, rate, usesRecent, resetsAt }];
  });
  // A pool forecast describes the whole bar, including each member's next refill.
  if (timed.length === 0 || timed.length !== window.members.length) return null;
  const resetsAt = Math.min(...timed.map((member) => member.resetsAt));
  const base = { windowId: window.id, label: window.label, resetsAt };
  if (timed.every((member) => member.limited)) return { kind: "out", ...base };
  if (isUsageWindowAlmostOut(window)) return { kind: "almostOut", ...base };
  if (
    window.members.every(
      ({ window: member }) => member.recentUsageFlat || isUsageWindowLimited(member),
    )
  ) {
    return { kind: "steady", ...base };
  }
  const left = timed.reduce((sum, member) => sum + (100 - member.used), 0) / timed.length;
  if (timed.some((member) => member.rate === null)) return null;
  const rate = timed.reduce((sum, member) => sum + member.rate!, 0) / timed.length;
  if (rate <= 0) return { kind: "lasts", ...base };
  const at = now + left / rate;
  return at < resetsAt
    ? {
        kind: "runsOut",
        ...base,
        at,
        pace: timed.some((member) => member.usesRecent) ? "recent" : "average",
      }
    : { kind: "lasts", ...base };
}

/** The same forecast and sentence for an individual account's window. */
export function usageWindowForecast(
  window: ServerProviderUsageWindow,
  now: number,
): LimitForecast | null {
  return limitForecast({ ...window, members: [{ window }] }, now);
}

function validRecentPace(window: ServerProviderUsageWindow): number | null {
  if (window.recentUsageFlat) return null;
  const rate = window.recentPercentPerHour;
  return rate !== undefined && Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** An active window's empty time at its measured recent pace, before its reset. */
export function recentUsageRunOut(window: ServerProviderUsageWindow, now: number): number | null {
  const rate = validRecentPace(window);
  const reset = resetMillis(untilAnnouncedReset(window, now));
  if (
    rate === null ||
    reset === null ||
    reset <= now ||
    !Number.isFinite(now) ||
    !Number.isFinite(window.usedPercent) ||
    window.usedPercent >= 100 ||
    isUsageWindowLimited(window)
  )
    return null;
  const at = now + ((100 - Math.max(0, window.usedPercent)) / rate) * HOUR;
  return at < reset ? at : null;
}

/**
 * A limit worth interrupting for: at 70% or more and, at the last hour's
 * pace, empty within two hours and before its reset. `resetKey` names the
 * window's current period, so a client warns once per period.
 */
export function limitPaceWarning(
  window: ServerProviderUsageWindow,
  now: number,
): { readonly at: number; readonly resetKey: string } | null {
  if (!(window.usedPercent >= LIMIT_WARNING_MIN_USED_PERCENT)) return null;
  const at = recentUsageRunOut(window, now);
  const resetKey = limitPeriodKey(window);
  if (at === null || resetKey === null || at - now > 2 * HOUR) return null;
  return { at, resetKey };
}

/** Below this share of a window used, a pace warning is neither raised nor kept. */
export const LIMIT_WARNING_MIN_USED_PERCENT = 70;

/**
 * When an announced reset is due, in words: "later today", "tomorrow", "by 7:00 PM", "any minute".
 * A post without a time of day is saved as the last minute of its day, which can be the small
 * hours of the next one here.
 */
export function announcedResetWhen(
  by: string,
  now: number,
  clock: (ms: number) => string = defaultClock,
): string {
  const at = Date.parse(by);
  if (at <= now) return "any minute";
  const wholeDay = new Date(at).getUTCMinutes() === 59;
  const day = wholeDay ? Math.max(now, at - 4 * HOUR) : at;
  const days = daysAhead(day, now);
  const name = days === 0 ? "" : days === 1 ? "tomorrow" : WEEKDAYS[new Date(day).getDay()]!;
  if (wholeDay) return days === 0 ? "later today" : name;
  return `by ${clock(at)}${name && ` ${name}`}`;
}

/** The last minute of a day here, as an announced reset with no time of day is saved. */
export function endOfDayIn(days: number, now: number): string {
  const at = new Date(now);
  return DateTime.formatIso(
    DateTime.makeUnsafe(
      new Date(at.getFullYear(), at.getMonth(), at.getDate() + days, 23, 59).getTime(),
    ),
  );
}

/**
 * Names a window's current period: its id and the hour it resets. Reported resets wobble by
 * seconds between readings, so the hour is what tells one period from the next. That hour turns
 * at :37:30, where no round time falls: at :30 the wobble alone would name a new period.
 */
export function limitPeriodKey(window: ServerProviderUsageWindow): string | null {
  const reset = resetMillis(window);
  return reset === null ? null : `${window.id}:${Math.round((reset - 7.5 * MINUTE) / HOUR)}`;
}

/**
 * The forecast a provider's headline leads with: the window that runs dry
 * soonest, else the longest one that lasts, so "you'll make it" speaks for
 * the reset that matters most.
 */
export function poolForecast(
  windows: readonly LimitPoolWindow[],
  now: number,
): LimitForecast | null {
  const forecasts = windows.flatMap((window) => {
    // An older reading stopped counting when it was read; projecting part of the pool
    // would describe a different allowance than the bar.
    if (window.members.some((member) => member.account.asOf !== undefined)) return [];
    const forecast = limitForecast(window, now);
    return forecast === null ? [] : [forecast];
  });
  const emptyAt = (forecast: LimitForecast) =>
    forecast.kind === "runsOut"
      ? forecast.at
      : forecast.kind === "out" || forecast.kind === "almostOut"
        ? now
        : null;
  const short = forecasts
    .filter((forecast) => emptyAt(forecast) !== null)
    .sort(
      (left, right) =>
        emptyAt(left)! - emptyAt(right)! ||
        Number(right.kind === "out") - Number(left.kind === "out") ||
        left.resetsAt - right.resetsAt,
    );
  if (short[0]) return short[0];
  return [...forecasts].sort((left, right) => right.resetsAt - left.resetsAt)[0] ?? null;
}

/**
 * A Google plan also serves Claude and GPT from one shared allowance (`3p-*`; `claude-*`/`gpt-*`
 * quotas on older accounts), but it is bought for Gemini: its headline follows Gemini's limits
 * and the shared pool speaks for itself under its own bar.
 */
export function isBorrowedModelsWindow(driver: string, window: { readonly id: string }): boolean {
  return driver === "antigravity" && /^(3p-|claude-|gpt-)/.test(window.id);
}

/** The windows a provider's headline forecast speaks for: its own models' limits when it has any. */
export function headlineWindows<T extends { readonly id: string }>(
  driver: string,
  windows: readonly T[],
): readonly T[] {
  const own = windows.filter((window) => !isBorrowedModelsWindow(driver, window));
  return own.length > 0 ? own : windows;
}

/** A shared pool's own warning, shown under its bar: only when it runs dry before its reset. */
export function borrowedPoolForecast(
  driver: string,
  window: LimitPoolWindow,
  now: number,
): LimitForecast | null {
  if (!isBorrowedModelsWindow(driver, window)) return null;
  const forecast = poolForecast([window], now);
  return forecast && forecast.kind !== "lasts" && forecast.kind !== "steady" ? forecast : null;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Whole calendar days from `now` to `at`, in local time. */
function daysAhead(at: number, now: number): number {
  return Math.round((startOfDay(at) - startOfDay(now)) / DAY);
}

function defaultClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function dayPart(ms: number): string | null {
  const hour = new Date(ms).getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 22) return "evening";
  return null;
}

function dateLabel(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Within this, a clock time reads better than "tomorrow" past midnight. */
const SOON = 12 * HOUR;

/** `in about 40m`, `around 4:30 PM`, `tomorrow morning`, `Monday evening`, `Oct 24`. */
function whenPhrase(at: number, now: number, clock: (ms: number) => string): string {
  if (at - now < HOUR) return `in about ${formatDuration(Math.max(at - now, MINUTE))}`;
  const days = daysAhead(at, now);
  const part = dayPart(at);
  if (days === 0 || at - now < SOON) return `around ${clock(at)}`;
  if (days === 1) return part ? `tomorrow ${part}` : `tomorrow around ${clock(at)}`;
  const weekday = WEEKDAYS[new Date(at).getDay()];
  if (days < 7) return part ? `${weekday} ${part}` : `${weekday} around ${clock(at)}`;
  return dateLabel(at);
}

/** `the 2:00 AM reset`, `tomorrow's reset`, `Wednesday's reset`, `the Oct 24 reset`. */
function resetPhrase(resetsAt: number, now: number, clock: (ms: number) => string): string {
  const days = daysAhead(resetsAt, now);
  if (days === 0 || resetsAt - now < SOON) return `the ${clock(resetsAt)} reset`;
  if (days === 1) return "tomorrow's reset";
  if (days < 7) return `${WEEKDAYS[new Date(resetsAt).getDay()]}'s reset`;
  return `the ${dateLabel(resetsAt)} reset`;
}

/**
 * The forecast as a sentence in local time, as Claude's usage page puts it:
 * "At this pace you'll run out Monday evening, before Wednesday's reset."
 * `warn` marks the sentences that call for attention.
 */
export function describeLimitForecast(
  forecast: LimitForecast,
  now: number,
  clock: (ms: number) => string = defaultClock,
): { readonly text: string; readonly warn: boolean } {
  const reset = resetPhrase(forecast.resetsAt, now, clock);
  switch (forecast.kind) {
    case "almostOut":
      return { text: `Almost out: under 1% left until ${reset}.`, warn: true };
    case "runsOut":
      return {
        text: `At ${forecast.pace === "recent" ? "the last hour's" : "this"} pace you'll run out ${whenPhrase(forecast.at, now, clock)}, before ${reset}.`,
        warn: true,
      };
    case "out":
      return { text: `Limit reached until ${reset}.`, warn: true };
    case "steady":
      return { text: "No increase recorded in the last 30 minutes.", warn: false };
    case "lasts":
      return { text: `On pace to make it to ${reset}.`, warn: false };
  }
}

/**
 * A banked reset clears the current limits, so it is worth spending only when it gives back at
 * least this long before the limit would have reset anyway.
 */
export const BANKED_RESET_MIN_GAIN_MS = 12 * HOUR;

/**
 * When an account's banked reset is worth using: now (out or almost out, long before the reset),
 * when a limit runs out later this period, before the credit expires, or not this period.
 */
export type BankedResetTip =
  | { readonly kind: "now"; readonly out: boolean; readonly resetsAt: number }
  | {
      readonly kind: "atRunOut";
      readonly at: number;
      readonly resetsAt: number;
      readonly pace: "average" | "recent";
    }
  | { readonly kind: "beforeExpiry"; readonly expiresAt: number; readonly resetsAt: number }
  | { readonly kind: "notNeeded"; readonly resetsAt: number; readonly out: boolean }
  | { readonly kind: "notNeeded"; readonly resetsAt: number; readonly runsOutAt?: number };

export function bankedResetTip(
  limits: {
    readonly windows: readonly ServerProviderUsageWindow[];
    readonly resetCredits?: ServerProviderResetCredits | undefined;
  },
  now: number,
): BankedResetTip | null {
  const credits = currentResetCredits(limits.resetCredits, now);
  if (credits === undefined || credits.availableCount <= 0) return null;
  const forecasts = limits.windows.flatMap((window) => {
    const forecast = usageWindowForecast(window, now);
    return forecast === null ? [] : [forecast];
  });
  if (forecasts.length === 0) return null;
  const emptyAt = (forecast: LimitForecast) =>
    forecast.kind === "runsOut"
      ? forecast.at
      : forecast.kind === "out" || forecast.kind === "almostOut"
        ? now
        : null;
  const parsedExpiry = credits.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : Number.NaN;
  const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : null;
  const short = forecasts
    .flatMap((forecast) => {
      const at = emptyAt(forecast);
      return at === null ? [] : [{ forecast, at }];
    })
    .sort((left, right) => left.at - right.at);
  const worthIt = short.find(
    ({ forecast, at }) => forecast.resetsAt - at >= BANKED_RESET_MIN_GAIN_MS,
  );
  if (worthIt && (expiresAt === null || expiresAt > worthIt.at)) {
    const { forecast, at } = worthIt;
    return forecast.kind === "runsOut"
      ? { kind: "atRunOut", at, resetsAt: forecast.resetsAt, pace: forecast.pace }
      : { kind: "now", out: forecast.kind === "out", resetsAt: forecast.resetsAt };
  }
  const resetsAt = Math.max(...forecasts.map((forecast) => forecast.resetsAt));
  if (expiresAt !== null && expiresAt <= resetsAt) {
    return { kind: "beforeExpiry", expiresAt, resetsAt };
  }
  const first = short[0];
  if (!first && forecasts.some((forecast) => forecast.kind === "steady")) return null;
  if (!first) return { kind: "notNeeded", resetsAt };
  const { forecast } = first;
  return forecast.kind === "runsOut"
    ? { kind: "notNeeded", resetsAt: forecast.resetsAt, runsOutAt: forecast.at }
    : { kind: "notNeeded", resetsAt: forecast.resetsAt, out: forecast.kind === "out" };
}

/** `2 days`, `20 hours`: how long before its own reset a limit runs dry. */
function gapPhrase(ms: number): string {
  const days = Math.round(ms / DAY);
  if (ms >= 36 * HOUR) return `${days} days`;
  const hours = Math.max(1, Math.round(ms / HOUR));
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** The Limits page's sentence for an account's banked reset, `name` being the account. */
export function describeBankedResetTip(
  tip: BankedResetTip,
  name: string,
  now: number,
  clock: (ms: number) => string = defaultClock,
): string {
  const reset = resetPhrase(tip.resetsAt, now, clock);
  switch (tip.kind) {
    case "now":
      return tip.out
        ? `${name} is out until ${reset}. Use the banked reset now to keep work running.`
        : `${name} is almost out, ${gapPhrase(tip.resetsAt - now)} before ${reset}. Use the banked reset when it runs out to keep work running.`;
    case "atRunOut":
      return `At ${tip.pace === "recent" ? "the last hour's" : "this"} pace ${name} runs out ${whenPhrase(tip.at, now, clock)}, ${gapPhrase(tip.resetsAt - tip.at)} before ${reset}. Use the banked reset then to keep work running.`;
    case "beforeExpiry":
      return `The banked reset expires ${whenPhrase(tip.expiresAt, now, clock)}, before ${reset}. Use it before then, best once ${name} is nearly out.`;
    case "notNeeded":
      if ("out" in tip) {
        return `${name} is ${tip.out ? "out" : "nearly out"}, but ${reset} is close. Keep the banked reset.`;
      }
      if (tip.runsOutAt === undefined) {
        return `No need for the banked reset yet: at this pace ${name} lasts to ${reset}.`;
      }
      return `No need for the banked reset yet: ${name} runs out only ${gapPhrase(tip.resetsAt - tip.runsOutAt)} before ${reset}.`;
  }
}

/**
 * The line a run-out warning adds when spending the banked reset then keeps work going, or null
 * when the limit's own reset comes soon enough.
 */
export function bankedResetMomentText(tip: BankedResetTip | null): string | null {
  if (tip?.kind === "now") {
    return tip.out
      ? "Use your banked reset now to keep work running."
      : "Use your banked reset when it runs out to keep work running.";
  }
  if (tip?.kind === "atRunOut")
    return "Use your banked reset when it runs out to keep work running.";
  return null;
}

/** A long limit's leftover is mentioned this close to its reset: enough time to start work on it. */
const LEFTOVER_NOTICE_MS = 12 * HOUR;
/** A banked reset is one click, but needs a limit that is nearly out first. */
const BANKED_RESET_NOTICE_MS = DAY;
/** Less than this left over is a week well used. */
const LEFTOVER_MIN_PERCENT = 25;

/** Something paid for that is gone unused soon. */
export interface ExpiringAllowance {
  /** Names it and its period, so it is mentioned once. */
  readonly key: string;
  readonly at: number;
  readonly what:
    | { readonly kind: "limit"; readonly label: string; readonly leftPercent: number }
    | { readonly kind: "bankedReset"; readonly tip: BankedResetTip };
}

/** What is left of a window at its reset, in percent, when work goes on at its faster pace. */
function leftAtReset(window: ServerProviderUsageWindow, resetsAt: number, now: number): number {
  const used = Math.max(0, Math.min(100, window.usedPercent));
  const span = windowSpan(window, resetsAt);
  const elapsed = span === null ? 0 : now - span.start;
  const average =
    span !== null && elapsed >= span.length * MIN_FORECAST_ELAPSED_SHARE ? used / elapsed : 0;
  const rate = window.recentUsageFlat
    ? 0
    : Math.max(average, (validRecentPace(window) ?? 0) / HOUR);
  return 100 - used - rate * (resetsAt - now);
}

/**
 * The weekly or monthly allowance of an account that resets soon with much of it left, and a
 * banked reset that expires soon. A session limit comes back every few hours, so its leftover is
 * no loss.
 */
export function expiringAllowances(
  driver: string,
  limits: {
    readonly windows: readonly ServerProviderUsageWindow[];
    readonly resetCredits?: ServerProviderResetCredits | undefined;
  },
  now: number,
): ReadonlyArray<ExpiringAllowance> {
  const found: ExpiringAllowance[] = [];
  const long = headlineWindows(driver, limits.windows)
    .filter(
      (window) =>
        (window.kind === "weekly" || window.kind === "monthly") &&
        window.informational !== true &&
        window.payAsYouGo !== true,
    )
    // One that is late moves on with the clock, and would be told again and again.
    .map((window) =>
      Date.parse(window.announcedResetAt ?? "") > now ? untilAnnouncedReset(window, now) : window,
    );
  const wholeAccount = long.filter(
    (window) => window.modelIds === undefined && window.providerIds === undefined,
  );
  const usable = wholeAccount.length > 0 ? wholeAccount : long;
  // A week with room is no use while the month is spent.
  const blocked = wholeAccount.some((window) => isUsageWindowLimited(window));
  const leftover = blocked
    ? undefined
    : usable.find((window) => {
        const resetsAt = resetMillis(window);
        return (
          resetsAt !== null &&
          resetsAt > now &&
          resetsAt - now <= LEFTOVER_NOTICE_MS &&
          !isUsageWindowLimited(window) &&
          leftAtReset(window, resetsAt, now) >= LEFTOVER_MIN_PERCENT
        );
      });
  if (leftover)
    found.push({
      key: limitPeriodKey(leftover)!,
      at: resetMillis(leftover)!,
      what: {
        kind: "limit",
        label: leftover.label,
        leftPercent: Math.floor(100 - leftover.usedPercent),
      },
    });
  const tip = bankedResetTip(limits, now);
  if (tip?.kind === "beforeExpiry" && tip.expiresAt - now <= BANKED_RESET_NOTICE_MS)
    found.push({
      key: `banked:${Math.round((tip.expiresAt - 7.5 * MINUTE) / HOUR)}`,
      at: tip.expiresAt,
      what: { kind: "bankedReset", tip },
    });
  return found;
}

/** The words of a notice about what several accounts are about to lose. */
export function describeExpiringAllowances(
  expiring: ReadonlyArray<{ readonly account: string; readonly allowance: ExpiringAllowance }>,
  now: number,
  clock: (ms: number) => string = defaultClock,
): { readonly title: string; readonly description: string } | null {
  const first = expiring[0];
  if (first === undefined) return null;
  if (expiring.length === 1) {
    const { account, allowance } = first;
    return allowance.what.kind === "limit"
      ? {
          title: `${account} \u00b7 ${allowance.what.label}: ${allowance.what.leftPercent}% left`,
          description: `It resets ${whenPhrase(allowance.at, now, clock)}. What is left then is lost.`,
        }
      : {
          title: `${account}: banked reset expires soon`,
          description: describeBankedResetTip(allowance.what.tip, account, now, clock),
        };
  }
  return {
    title: `${expiring.length} allowances expire soon`,
    description: [...expiring]
      .sort((left, right) => left.allowance.at - right.allowance.at)
      .map(({ account, allowance: { at, what } }) => {
        const until = daysAhead(at, now) === 0 || at - now < SOON ? "" : "tomorrow ";
        return `${account}: ${what.kind === "limit" ? `${what.leftPercent}% left` : "banked reset"} until ${until}${clock(at)}`;
      })
      .join("\n"),
  };
}
