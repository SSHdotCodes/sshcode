import { harnessIdentityTint } from "@t3tools/shared/harnessMascots";
import { hasPausedSubagents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { EnvironmentId, ScheduledTask, ServerConfig } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { collectLimitAccounts, isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import type { AccountSelection } from "@t3tools/shared/accountBalance";
import { accountsByRoom, accountStandings } from "./accountRoutes.ts";
import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import { namedReset } from "./providerHealth.ts";
import { chatNeedsYou, isChatOnSettledShelf } from "./state/chatOrder.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./state/models.ts";
import {
  compareSessionBoxes,
  presentSessionBoxCached,
  sessionBoxConnectionPresentation,
  sessionBoxFacesFor,
  sessionBoxGroup,
  sessionBoxFaceThreads,
  type SessionBoxPresentation,
} from "./state/sessionBoxes.ts";

const DAY = 86_400_000;
// Made on first use, so the dashboard follows the viewer's time zone at that moment.
let localDayFormat: Intl.DateTimeFormat | undefined;
const localDay = () =>
  (localDayFormat ??= new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }));
const monthName = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" });
let resetDateFormat: Intl.DateTimeFormat | undefined;
const resetDate = () =>
  (resetDateFormat ??= new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }));
let taskStartFormat: Intl.DateTimeFormat | undefined;
const scheduledTaskStartTime = () =>
  (taskStartFormat ??= new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }));

// Calendar arithmetic uses UTC day ordinals after assigning each instant to
// its local date. DST then cannot create a missing or duplicated heatmap day.
function dayOrdinal(instant: number): number {
  const parts = localDay().formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((value) => value.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day")) / DAY;
}

type DashboardThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "deletedAt" | "visibleItemCount" | "lineage"
>;

interface NewChatActivity {
  readonly days: Array<{
    readonly date: string;
    readonly count: number;
    readonly future: boolean;
    readonly level: 0 | 1 | 2 | 3 | 4;
  }>;
  readonly total: number;
  readonly activeDays: number;
  readonly month: { readonly chats: number; readonly activeDays: number };
  readonly delta: { readonly chats: number; readonly activeDays: number };
  readonly pace: {
    readonly daysInMonth: number;
    readonly current: number[];
    readonly previous: number[];
    readonly month: string;
    readonly previousMonth: string;
  };
}

const newChatActivityCache = new WeakMap<
  readonly DashboardThread[],
  Map<string, NewChatActivity>
>();

/**
 * A bounded, read-only summary of loaded chats. `scope: "all"` counts every connected
 * computer: the activity is the person's, wherever a chat ran, so the card does not empty
 * out when a new chat is pointed at another computer.
 */
export function buildNewChatActivity(
  threads: readonly DashboardThread[],
  environmentId: string | null,
  now: number,
  scope: "computer" | "all" = "computer",
): NewChatActivity {
  const today = dayOrdinal(now);
  const cacheKey = `${scope}\u0000${scope === "all" ? "" : (environmentId ?? "")}\u0000${today}`;
  const byKey = newChatActivityCache.get(threads);
  const cached = byKey?.get(cacheKey);
  if (cached !== undefined) return cached;

  const date = DateTime.toPartsUtc(DateTime.makeUnsafe(today * DAY));
  const monthStart = Date.UTC(date.year, date.month - 1, 1) / DAY;
  const previousMonthStart = Date.UTC(date.year, date.month - 2, 1) / DAY;
  const start = today - date.weekDay - 25 * 7;
  const minDay = Math.min(start, previousMonthStart);
  // Wide 1-day UTC padding guarantees any local instant inside [minDay, today] passes
  // while skipping out-of-window chats before Intl formatting or Set allocation.
  const minInstant = (minDay - 1) * DAY;
  const maxInstant = (today + 2) * DAY;
  const counts = new Map<number, number>();
  const seen = new Set<string>();
  for (const thread of threads) {
    if (
      (scope === "computer" && thread.environmentId !== environmentId) ||
      thread.deletedAt !== null ||
      thread.visibleItemCount === 0 ||
      thread.lineage.relationshipToParent === "subagent"
    )
      continue;
    const instant = Date.parse(thread.createdAt);
    if (!Number.isFinite(instant) || instant < minInstant || instant >= maxInstant) continue;
    const key = `${thread.environmentId}:${thread.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const day = dayOrdinal(instant);
    if (day > today || day < minDay) continue;
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const level = activityLevels(
    [...counts].filter(([day]) => day >= start).map(([, count]) => count),
  );
  const days = Array.from({ length: 26 * 7 }, (_, index) => {
    const day = start + index;
    const count = counts.get(day) ?? 0;
    return {
      date: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(day * DAY)),
      count,
      future: day > today,
      level: level(count),
    };
  });
  const month = { chats: 0, activeDays: 0 };
  const previousMonth = { chats: 0, activeDays: 0 };
  // Month to date against the same days of last month, so the 7th compares 7 days.
  const elapsed = today - monthStart;
  for (const [day, count] of counts) {
    const bucket =
      day >= monthStart
        ? month
        : day >= previousMonthStart && day - previousMonthStart <= elapsed
          ? previousMonth
          : null;
    if (bucket) {
      bucket.chats += count;
      bucket.activeDays += 1;
    }
  }
  // Running totals by day of the month: this month up to today, last month for as many
  // days as this month has, so the two lines show who is ahead on the same day.
  const daysInMonth = Date.UTC(date.year, date.month, 1) / DAY - monthStart;
  const runningTotals = (from: number, length: number) => {
    let sum = 0;
    return Array.from({ length }, (_, index) => (sum += counts.get(from + index) ?? 0));
  };
  const result: NewChatActivity = {
    days,
    total: days.reduce((sum, day) => sum + day.count, 0),
    activeDays: days.filter((day) => day.count > 0).length,
    month,
    delta: {
      chats: month.chats - previousMonth.chats,
      activeDays: month.activeDays - previousMonth.activeDays,
    },
    pace: {
      daysInMonth,
      current: runningTotals(monthStart, elapsed + 1),
      previous: runningTotals(
        previousMonthStart,
        Math.min(daysInMonth, monthStart - previousMonthStart),
      ),
      month: monthName.format(monthStart * DAY),
      previousMonth: monthName.format(previousMonthStart * DAY),
    },
  };
  const nextByKey = byKey ?? new Map<string, NewChatActivity>();
  if (nextByKey.size >= 8) nextByKey.clear();
  nextByKey.set(cacheKey, result);
  if (byKey === undefined) newChatActivityCache.set(threads, nextByKey);
  return result;
}

export type ChatPace = ReturnType<typeof buildNewChatActivity>["pace"];

/**
 * The pace chart's geometry for a `width` by `height` box: this month's running total as
 * a line with the area under it and a dot on today, last month's as a second line. Both
 * share one scale, so the gap between them on today is the delta the card states.
 */
export function chatPaceChart(pace: ChatPace, width: number, height: number) {
  // Room for the today dot and the stroke at the edges.
  const inset = 4;
  const lastDay = Math.max(pace.daysInMonth - 1, 1);
  const top = Math.max(pace.current.at(-1) ?? 0, pace.previous.at(-1) ?? 0, 1);
  const x = (index: number) => inset + (index / lastDay) * (width - inset * 2);
  const y = (total: number) => height - inset - (total / top) * (height - inset * 2);
  const point = (total: number, index: number) => `${x(index).toFixed(1)} ${y(total).toFixed(1)}`;
  const line = (totals: ReadonlyArray<number>) =>
    totals.map((total, index) => `${index === 0 ? "M" : "L"}${point(total, index)}`).join("");
  const today = pace.current.length - 1;
  const current = line(pace.current);
  const previousEnd = pace.previous.length - 1;
  const previousTotal = pace.previous[previousEnd] ?? 0;
  return {
    current,
    previous: line(pace.previous),
    area:
      today > 0
        ? `${current}L${x(today).toFixed(1)} ${height - inset}L${x(0).toFixed(1)} ${height - inset}Z`
        : "",
    today: { x: x(today), y: y(pace.current[today] ?? 0) },
    /**
     * Where last month's line ends and what it reached, for a label there. Null when it
     * reached nothing, or when today's dot is close enough for the two to collide.
     */
    previousEnd:
      previousTotal > 0 && x(previousEnd) - x(today) > width * 0.15
        ? { x: x(previousEnd), y: y(previousTotal), total: previousTotal }
        : null,
  };
}

export function formatChatDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : delta < 0 ? `\u2212${-delta}` : "0";
}

/**
 * Heatmap shades follow the user's own busy days (quartiles of active days), so a
 * steady seven-chats-a-day habit still shows light and heavy days.
 */
function activityLevels(activeCounts: ReadonlyArray<number>): (count: number) => 0 | 1 | 2 | 3 | 4 {
  // A copied sort, not toSorted(): this runs on the phone's Hermes, which lacks it.
  const sorted = activeCounts.filter((count) => count > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return () => 0;
  const at = (fraction: number) => sorted[Math.floor(fraction * (sorted.length - 1))]!;
  const [low, mid, high] = [at(0.25), at(0.5), at(0.75)];
  if (sorted[0] === sorted.at(-1)) return (count) => (count === 0 ? 0 : 3);
  return (count) => (count === 0 ? 0 : count <= low ? 1 : count <= mid ? 2 : count <= high ? 3 : 4);
}

/** Absolute reset times remain truthful without a timer or background polling. */
export function formatQuotaReset(resetsAt: string | undefined): string {
  const instant = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  return Number.isFinite(instant) ? resetDate().format(namedReset(instant)) : "Not reported";
}

/** Reuses the account deduplication used by Usage, including pooled sources. */
export function newChatUsageWindows(
  config: Pick<ServerConfig, "providers" | "usageLimitSources"> | null,
  environmentId: EnvironmentId,
  driver: string | null,
  /**
   * The account the selected model runs on. A provider with several accounts (a second
   * subscription) shows only that account's limits. Without a selection, every account of
   * the provider shows.
   */
  instanceId?: string | null,
) {
  const accounts = collectLimitAccounts(
    new Map([
      [environmentId, { entry: { target: { label: "This computer" } }, serverConfig: config }],
    ]),
  );
  const sourceKey = instanceId ? `${environmentId}:${instanceId}` : null;
  const selectedName = config?.providers
    .find((provider) => provider.instanceId === instanceId)
    ?.displayName?.trim();
  return (
    accounts
      .filter((account) =>
        sourceKey === null
          ? driver === null || account.driver === driver
          : account.sourceKeys.includes(sourceKey),
      )
      .flatMap((account) =>
        account.limits.windows.map((window) => ({
          ...window,
          key: `${account.key}:${window.id}`,
          accountLabel:
            selectedName ||
            (account.displayName ?? (account.driver === "claudeAgent" ? "Claude" : account.driver)),
          checkedAt: account.limits.checkedAt,
        })),
      )
      // A used-up window leads, whatever its percentage, then the one closest to its limit; ties
      // go to the one resetting first.
      // `flatMap` returned a new array, so sorting it in place is safe on Hermes.
      .sort(
        (left, right) =>
          Number(isUsageWindowLimited(right)) - Number(isUsageWindowLimited(left)) ||
          right.usedPercent - left.usedPercent ||
          resetOrder(left.resetsAt) - resetOrder(right.resetsAt),
      )
  );
}

/** One of the user's accounts of the selected model's provider, on the new-chat screen. */
export interface NewChatAccountRow {
  readonly instanceId: string;
  readonly name: string;
  /** The limit that decides for this model: its tightest weekly or monthly one, or what blocks it. */
  readonly limit: {
    readonly label: string;
    readonly usedPercent: number;
    readonly resetsAt?: string;
  } | null;
  /** No limit to show because the account's limits could not be read, not because it has none. */
  readonly limitsUnknown: boolean;
  /** The account this new chat is set to start on. */
  readonly current: boolean;
}

/**
 * The accounts a new chat of `selection.model` could start on, as equals: one row each, the
 * one with the most to spare first, in an order that holds still when the chat moves
 * between them. Null when
 * the model runs on a single account. `note` says where new chats start and why.
 */
export function newChatAccounts(
  config: Pick<ServerConfig, "providers"> | null,
  selection: AccountSelection | null,
  now: number,
  /** Leaves out accounts this chat could not start the model on. */
  accepts?: (provider: ServerConfig["providers"][number], model: string) => boolean,
): { readonly rows: ReadonlyArray<NewChatAccountRow>; readonly note: string | null } | null {
  if (!config || !selection) return null;
  const nameOf = (instanceId: string) =>
    config.providers.find((provider) => provider.instanceId === instanceId)?.displayName ??
    instanceId;
  const standings = accountStandings(
    config.providers,
    selection,
    now,
    nameOf,
    accepts ? (provider) => accepts(provider, selection.model) : undefined,
  );
  if (standings.byInstance.size === 0) return null;
  const rows: NewChatAccountRow[] = [];
  for (const provider of config.providers) {
    const standing = standings.byInstance.get(provider.instanceId);
    if (!standing) continue;
    const limit = standing.blockedBy ?? standing.limit;
    rows.push({
      instanceId: provider.instanceId,
      name: nameOf(provider.instanceId),
      limit: limit
        ? {
            label: limit.label,
            usedPercent: 100 - limit.remainingPercent,
            ...(limit.resetsAt === undefined ? {} : { resetsAt: limit.resetsAt }),
          }
        : null,
      limitsUnknown: !limit && provider.usageLimits?.unavailable !== undefined,
      current: provider.instanceId === selection.instanceId,
    });
  }
  return {
    rows: accountsByRoom(rows, (row) => row.instanceId, standings.byInstance),
    note: standings.newChatNote,
  };
}

function resetOrder(resetsAt: string | undefined) {
  const instant = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  return Number.isFinite(instant) ? instant : Number.POSITIVE_INFINITY;
}

export function chatBackdropTint(driver: string | null | undefined, agentId?: string | null) {
  return harnessIdentityTint(driver, agentId);
}

function mixHex(color: string, target: number, amount: number) {
  return `#${[1, 3, 5]
    .map((index) =>
      Math.round(
        Number.parseInt(color.slice(index, index + 2), 16) * (1 - amount) + target * amount,
      )
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/**
 * Colors for the two horizon masks. The glow is the identity hue; the thin rim runs hotter,
 * toward white on dark themes and deeper on light ones, so the arc reads as light. The new
 * chat's cloud has a warmer centre than the rim on dark themes: a broad area that white
 * washes out the cards over it.
 */
export function chatBackdropPalette(driver: string | null | undefined, agentId?: string | null) {
  const glow = chatBackdropTint(driver, agentId);
  return {
    glow,
    rimDark: mixHex(glow, 255, 0.55),
    rimLight: mixHex(glow, 0, 0.2),
    cloudCoreDark: mixHex(glow, 255, 0.3),
  };
}

const BACKDROP_MOODS = ["working", "waiting", "done", "failed"] as const;
export type ChatBackdropMood = "idle" | (typeof BACKDROP_MOODS)[number];

/**
 * How the arc behind a conversation follows its turn, from the mascot's state so the two
 * agree: the mascot's other moments (a greeting, an idea) leave the arc at rest.
 */
export function chatBackdropMood(mascotState: string): ChatBackdropMood {
  return BACKDROP_MOODS.find((mood) => mood === mascotState) ?? "idle";
}

export type UpcomingScheduledTask = Pick<
  ScheduledTask,
  "id" | "title" | "enabled" | "schedule" | "nextRunAt" | "threadId"
>;

export interface UpcomingScheduledTaskEntry<
  A extends UpcomingScheduledTask = UpcomingScheduledTask,
> {
  readonly task: A;
  readonly runAt: string;
  readonly startsLabel: string;
}

/** The upcoming one-time task's clock time on the viewer's clock. */
export function formatScheduledTaskStart(runAt: string): string {
  return scheduledTaskStartTime().format(Date.parse(runAt));
}

/**
 * Enabled one-time tasks due in the next twelve hours, soonest first. `nextRunAt`
 * is the scheduler's source of truth; a past or missing one is either overdue catch-up
 * or already spent, not an upcoming start.
 */
export function selectUpcomingScheduledTasks<A extends UpcomingScheduledTask>(
  tasks: ReadonlyArray<A>,
  now: number,
  limit = 3,
): UpcomingScheduledTaskEntry<A>[] {
  const horizon = now + 12 * 60 * 60 * 1000;
  return tasks
    .filter((task) => {
      if (!task.enabled || task.schedule.type !== "once" || task.nextRunAt === null) return false;
      const instant = Date.parse(task.nextRunAt);
      return Number.isFinite(instant) && instant >= now && instant <= horizon;
    })
    .map((task) => ({ task, runAt: task.nextRunAt! }))
    .sort(
      (left, right) =>
        Date.parse(left.runAt) - Date.parse(right.runAt) ||
        left.task.id.localeCompare(right.task.id),
    )
    .slice(0, limit)
    .map((entry) => ({ ...entry, startsLabel: formatScheduledTaskStart(entry.runAt) }));
}

export interface HappeningNowEntry {
  readonly thread: EnvironmentThreadShell;
  readonly box: SessionBoxPresentation;
  readonly updatedAt: string;
  /** `chatNeedsYou`; the others are working. */
  readonly needsYou: boolean;
}

/**
 * The chats that need the user right now, then the ones working: the same status text and
 * ranking as the Board. Subagents ride on their parent chat, snoozed chats stay
 * away, and work cached from a machine that is not connected does not count as running.
 */
export function selectHappeningNow(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    readonly now: number;
    readonly connectionPhase: (
      environmentId: EnvironmentId,
    ) => EnvironmentConnectionPhase | undefined;
    readonly connectionChecking?: (environmentId: EnvironmentId) => boolean;
    /** Machines whose server tracks snoozing; elsewhere `snoozedUntil` is not trusted. */
    readonly snoozes?: (environmentId: EnvironmentId) => boolean;
    /** When this device last opened each chat, by `environment:chat`, for older servers. */
    readonly visits?: Readonly<Record<string, string | undefined>>;
    /** Chats the caller's lists leave out; asked only about the few that are active. */
    readonly isHidden?: (thread: EnvironmentThreadShell) => boolean;
    /** Text-only lists can skip matching paintings against every chat on every update. */
    readonly assignFaces?: boolean;
    /** The client's clock format, when it has a setting beyond the device locale. */
    readonly formatClockTime?: ((at: number) => string) | undefined;
  },
) {
  const entries: HappeningNowEntry[] = [];
  let faces: ReturnType<typeof sessionBoxFacesFor> | null = null;
  for (const thread of threads) {
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    )
      continue;
    if (
      thread.snoozedUntil != null &&
      Date.parse(thread.snoozedUntil) > options.now &&
      options.snoozes?.(thread.environmentId) !== false
    )
      continue;
    // Snoozes were handled above. Only failures can depend on when this device visited.
    const needsYou = chatNeedsYou(
      thread.snoozedUntil == null ? thread : { ...thread, snoozedUntil: null },
      thread.runtime?.status === "failed"
        ? options.visits?.[`${thread.environmentId}:${thread.id}`]
        : undefined,
      options.now,
    );
    // A failed turn that is tried again by itself is still at work, and so is a lead whose
    // subagents run on after its turn ("idle") or are paused by a limit (unless settled).
    const works =
      threadRuntimeIsActive(thread.runtime) ||
      thread.runtime?.status === "idle" ||
      (!isChatOnSettledShelf(thread) && hasPausedSubagents(thread.source.pendingBackgroundTasks)) ||
      thread.runtime?.retryAt !== undefined;
    if (!needsYou && !works) continue;
    if (options.isHidden?.(thread) === true) continue;
    if (options.assignFaces !== false) faces ??= sessionBoxFacesFor(sessionBoxFaceThreads(threads));
    const box = sessionBoxConnectionPresentation(
      presentSessionBoxCached(thread, {
        now: options.now,
        // A failure says "Failed" until the chat is opened.
        unseen: needsYou,
        face: faces?.get(thread.id),
        formatClockTime: options.formatClockTime,
      }),
      options.connectionPhase(thread.environmentId),
      options.connectionChecking?.(thread.environmentId) === true,
    );
    if (sessionBoxGroup(box, needsYou) === "recent") continue;
    entries.push({ thread, box, updatedAt: thread.updatedAt, needsYou });
  }
  entries.sort(compareSessionBoxes);
  const needsYou = entries.filter((entry) => entry.needsYou).length;
  return { entries, needsYou, working: entries.length - needsYou };
}
