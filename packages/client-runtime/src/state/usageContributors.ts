import { localDateTimeFormatter } from "@t3tools/shared/dayTime";
import {
  type EnvironmentId,
  type ServerConfig,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  isHelperThreadId,
  ProviderInstanceId,
  type ServerProviderUsageWindow,
  type ThreadId,
  usagePlanWeight,
  type UsageContributors,
  type UsageContributorsInput,
} from "@t3tools/contracts";
import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import {
  announcedResetWhen,
  bankedResetTip,
  headlineWindows,
  limitPeriodKey,
  usageWindowForecast,
} from "@t3tools/shared/usageLimitForecast";
import { chatAccountTipState, runningChatAccountTip } from "../planTip.ts";
import { namedReset } from "../providerHealth.ts";
import {
  announcedResetMillis,
  currentAccountWeek,
  formatReadTime,
  isUsageWindowAlmostOut,
  isUsageWindowLimited,
  remainingPercent,
  remainingPercentLabel,
  type LimitAccount,
  untilAnnouncedReset,
  weeklyWindowStart,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentThreadShell } from "./models.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";
import { resolveUsageAccess } from "./usageAccess.ts";

export interface PlanSource {
  readonly environmentId: EnvironmentId;
  readonly instanceIds: UsageContributorsInput["instanceIds"];
}

interface PlanQuery {
  readonly since: string | null;
  readonly sources: readonly PlanSource[];
  /** Only turns on these models, for a limit that covers one model family. */
  readonly modelIds?: readonly string[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type PlanAccount = Pick<LimitAccount, "sourceKeys" | "environments" | "limits" | "asOf">;

function planSources(account: PlanAccount): PlanSource[] {
  return [...new Set(account.environments.map((e) => e.environmentId))]
    .sort()
    .flatMap((environmentId) => {
      const prefix = `${environmentId}:`;
      const ids = account.sourceKeys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .filter(Boolean);
      const instanceIds = [...new Set(ids)].sort().map((id) => ProviderInstanceId.make(id));
      return instanceIds.length ? [{ environmentId, instanceIds }] : [];
    });
}

const isoTime = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const periodStarts = new Map<string, string>();

/**
 * When a limit's current period began, for its query. Readings name a reset up to seconds apart,
 * and each would be another query that starts at "Loading…", so a period keeps its first answer.
 */
function periodStart(
  sources: readonly PlanSource[],
  window: ServerProviderUsageWindow,
  start: number,
): string {
  const key = JSON.stringify([sources, limitPeriodKey(window), window.restartedAt]);
  const since = periodStarts.get(key) ?? isoTime(start);
  periodStarts.set(key, since);
  return since;
}

/** Use the trailing week when the provider only exposes short or model-specific limits. */
export function planActivityKey(account: PlanAccount, now: number): string | null {
  const sources = planSources(account);
  if (!sources.length) return null;
  const week =
    account.asOf === undefined ? currentAccountWeek(account.limits.windows, now) : undefined;
  const since = week ? periodStart(sources, week.window, week.start) : null;
  return JSON.stringify({ since, sources } satisfies PlanQuery);
}

/** One weekly limit whose use can be split between chats. */
export interface PlanWorkScope {
  readonly key: string;
  /** The model family, when the plan counts each separately. */
  readonly label: string | null;
  /** Absent when the provider reports no weekly limit: the last seven days stand in. */
  readonly window: ServerProviderUsageWindow | null;
}

/**
 * The limits to list work for: the plan's one weekly limit, or each family's own when it has no
 * common one, most used first.
 */
export function planWorkScopes(account: PlanAccount, now: number): readonly PlanWorkScope[] {
  const sources = planSources(account);
  if (!sources.length) return [];
  const key = (query: Omit<PlanQuery, "sources">) => JSON.stringify({ ...query, sources });
  if (account.asOf === undefined) {
    const week = currentAccountWeek(account.limits.windows, now);
    if (week) {
      const since = periodStart(sources, week.window, week.start);
      return [{ key: key({ since }), label: null, window: week.window }];
    }
    const families = account.limits.windows.flatMap((window) => {
      const start = weeklyWindowStart(window);
      const { modelIds } = window;
      if (window.kind !== "weekly" || window.informational || !modelIds?.length) return [];
      if (start === undefined || start > now || Date.parse(window.resetsAt!) <= now) return [];
      if (window.usedPercent === 0) return [];
      const label = window.label.replace(/\s*[·•–-]\s*weekly$|^weekly\s*[·•–-]\s*/i, "");
      return [
        { key: key({ since: periodStart(sources, window, start), modelIds }), label, window },
      ];
    });
    if (families.length)
      return families.sort((a, b) => b.window.usedPercent - a.window.usedPercent);
  }
  return [{ key: key({ since: null }), label: null, window: null }];
}

export type PlanReport = PlanSource & {
  readonly serverConfig?: Pick<ServerConfig, "settings" | "providers">;
  readonly issue?: string;
  readonly connected: boolean;
  readonly result: UsageContributors | "loading" | "unavailable";
};

export function createPlanActivityAtom(
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "usageContributors">,
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationAtom">,
  sessions: Pick<ReturnType<typeof createEnvironmentSessionAtoms>, "sessionStateAtom">,
) {
  return Atom.family((key: string) => {
    const { sources, since, modelIds } = JSON.parse(key) as PlanQuery;
    return Atom.make((get) => ({
      since,
      readings: sources.map((source): PlanReport => {
        const { environmentId, instanceIds } = source;
        const presentation = get(presentations.presentationAtom(environmentId));
        if (presentation?.connection.phase !== "connected") {
          return { ...source, connected: false, result: "unavailable", issue: "Disconnected" };
        }
        const session = get(sessions.sessionStateAtom(environmentId));
        const grants = Option.getOrNull(AsyncResult.value(session));
        const canReadChats =
          grants !== null && sessionGrantsScope(grants, AuthOrchestrationReadScope);
        const access = resolveUsageAccess({
          connectionPhase: presentation.connection.phase,
          session: grants,
          hasSessionError: session._tag === "Failure",
        });
        if (access.isPending) return { ...source, connected: false, result: "loading" };
        if (!access.canReadDiagnostics || !canReadChats) {
          return {
            ...source,
            connected: false,
            result: "unavailable",
            issue:
              session._tag === "Failure"
                ? "Couldn’t check access"
                : "Requires chat and usage access",
          };
        }
        if (!presentation.serverConfig) return { ...source, connected: true, result: "loading" };
        if (!presentation.serverConfig.environment.capabilities.usageContributors)
          return {
            ...source,
            connected: true,
            result: "unavailable",
            issue: "Update SSHCode for plan history",
          };
        const request = get(
          server.usageContributors({
            environmentId,
            input: { instanceIds, since, ...(modelIds ? { modelIds } : {}) },
          }),
        );
        if (request._tag === "Failure")
          return {
            ...source,
            connected: true,
            result: "unavailable",
            issue: "Couldn’t load history. Retrying automatically.",
          };
        const result = Option.getOrNull(AsyncResult.value(request)) ?? "loading";
        return { ...source, connected: true, result, serverConfig: presentation.serverConfig };
      }),
    }));
  });
}

export type PlanReading = Pick<LimitAccount, "asOf" | "limits">;

export function freshPlan(account: PlanReading, now: number) {
  const age = now - Date.parse(account.limits.checkedAt);
  return (
    account.asOf === undefined &&
    !account.limits.unavailable &&
    !account.limits.refreshing &&
    Number.isFinite(age) &&
    age >= -60_000 &&
    age <= 10 * 60_000
  );
}

export interface PlanVerdict {
  readonly text: string;
  readonly priority: number;
  readonly attention: boolean;
}

const HOUR = 60 * MINUTE;
const resetClock = localDateTimeFormatter("en-US", {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const resetHour = (at: number) => hourClock.format(at).replace(/\s+/g, " ").replace(":00 ", " ");
const hourClock = localDateTimeFormatter("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const resetDate = localDateTimeFormatter("en-US", { month: "short", day: "numeric" });

function resetMoment(at: number, now: number) {
  // From six days on, a weekday could be today's.
  if (at - now >= 6 * DAY) return resetDate.format(namedReset(at));
  return resetClock
    .format(namedReset(at))
    .replace(",", "")
    .replace(/\s+/g, " ")
    .replace(":00 ", " ");
}

function beforeReset(ms: number) {
  if (ms < MINUTE) return "just before reset";
  if (ms < HOUR) return `about ${Math.round(ms / MINUTE)} min before reset`;
  if (ms >= 48 * HOUR) return `about ${Math.round(ms / DAY)} days before reset`;
  return `about ${Math.round(ms / HOUR)} h before reset`;
}

export function planPointsLabel(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "Unknown";
  if (value === 0) return "0 points";
  if (value < 0.1) return "under 0.1 points";
  const rounded = value < 3 ? Math.round(value * 10) / 10 : Math.round(value);
  return `about ${rounded} ${rounded === 1 ? "point" : "points"}`;
}

export function planPaceLabel(value: number) {
  if (value === 0) return "no measured increase";
  if (!Number.isFinite(value) || value < 0) return "Measuring pace";
  return `${planPointsLabel(value)} an hour`;
}

/** One headline per account. Scoped caps and borrowed models never stand in for the whole plan. */
export function planVerdict(
  account: PlanReading & Pick<LimitAccount, "driver">,
  now: number,
): PlanVerdict {
  const neutral = (text: string, priority = 0) => ({ text, priority, attention: false });
  if (!freshPlan(account, now)) {
    if (account.limits.refreshing) return neutral("Checking the latest limits.");
    if (account.asOf !== undefined || !account.limits.unavailable)
      return neutral("Last known limits. Refresh for a forecast.");
    return neutral("No current limits from this provider.");
  }
  const windows = headlineWindows(account.driver, account.limits.windows)
    .filter((w) => !w.informational && Number.isFinite(w.usedPercent) && w.usedPercent >= 0)
    .map((w) => untilAnnouncedReset(w, now));
  const announced = account.limits.windows.find((w) => announcedResetMillis(w, now) !== null);
  // Only the announcement can say when: its time is a day more often than an hour.
  const earlyReset = (end: number) =>
    announced?.announcedResetAt !== undefined && end === announcedResetMillis(announced, now)
      ? `early reset due ${announcedResetWhen(announced.announcedResetAt, now, resetHour)}`
      : null;
  const untilReset = (end: number) =>
    earlyReset(end) === null ? resetMoment(end, now) : `the ${earlyReset(end)}`;
  const entries = windows.flatMap((window) => {
    const end = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    if (Number.isFinite(end) && end <= now) return [];
    const scoped = !!(window.modelIds?.length || window.providerIds?.length);
    const label = window.label.replace(/^(?:weekly|daily|monthly|session)\s*[·•–-]\s*/i, "");
    const forecast = usageWindowForecast(window, now);
    return [{ window, end, scoped, label, forecast }];
  });
  const risks: PlanVerdict[] = [];
  for (const { window, end, scoped, label, forecast } of entries) {
    const subject = scoped ? label : entries.length > 1 ? window.label + " allowance" : "This plan";
    const allModels = scoped ? 0 : 100;
    if (isUsageWindowLimited(window)) {
      const until = Number.isFinite(end) ? ` until ${untilReset(end)}` : "";
      risks.push({
        text: scoped ? `${label} is out${until}.` : `${window.label} limit reached${until}.`,
        priority: 500 + allModels,
        attention: true,
      });
    } else if (isUsageWindowAlmostOut(window)) {
      const until = Number.isFinite(end) ? ` until ${untilReset(end)}` : "";
      risks.push({
        text: `${subject} has under 1% left${until}.`,
        priority: 450 + allModels,
        attention: true,
      });
    } else if (forecast?.kind === "runsOut") {
      const pace = forecast.pace === "recent" ? "the last hour’s pace" : "this pace";
      risks.push({
        text: `At ${pace}, ${subject === "This plan" ? "this plan" : subject} runs out around ${resetMoment(forecast.at, now)}, ${beforeReset(forecast.resetsAt - forecast.at)}.`,
        priority: 300 + allModels + Math.max(0, 48 - (forecast.at - now) / HOUR),
        attention: true,
      });
    }
  }
  if (risks.length) return risks.sort((a, b) => b.priority - a.priority)[0]!;
  const common = entries.filter((entry) => !entry.scoped).sort((a, b) => a.end - b.end);
  const expiring = common.find(
    ({ window, end }) =>
      (window.kind === "weekly" || window.kind === "monthly") &&
      end - now <= 12 * HOUR &&
      remainingPercent(window) >= 20,
  );
  if (expiring)
    return neutral(
      `${remainingPercentLabel(expiring.window)} unused · ${earlyReset(expiring.end) ?? `resets ${resetMoment(expiring.end, now)}`}.`,
      200 - (expiring.end - now) / HOUR,
    );
  const first = common[0];
  if (
    first &&
    common.every(({ forecast }) => forecast?.kind === "lasts" || forecast?.kind === "steady") &&
    entries.length === windows.length
  )
    return neutral(
      `On pace to last until the ${earlyReset(first.end) ?? `reset (${resetMoment(first.end, now)})`}.`,
      10,
    );
  if (first && Number.isFinite(first.end))
    return neutral(
      `${first.window.label} ${earlyReset(first.end) ?? `resets ${resetMoment(first.end, now)}`}. Still measuring pace.`,
    );
  if (windows.length > 0 && !entries.length)
    return neutral("Waiting for the next reading after reset.");
  return neutral("");
}

/** A two-point change over half an hour clears the noise of rounded quota
 * counters. Preserve the rates even when the difference is too small to call. */
export function planPace(account: PlanReading, now: number, showSteady = true): string[] {
  if (!freshPlan(account, now)) return [];
  const steady: string[] = [];
  const comparisons = account.limits.windows
    .flatMap((w) => {
      if (
        w.modelIds ||
        w.providerIds ||
        w.informational ||
        w.limited ||
        (w.resetsAt && Date.parse(w.resetsAt) <= now)
      )
        return [];
      const comparison = w.recentPaceComparison;
      if (w.recentUsageFlat) {
        if (showSteady) steady.push(w.label);
        return [];
      }
      if (!comparison) return [];
      const { previous, latest } = comparison;
      if (Math.max(previous, latest) === 0) return [];
      const changed = Math.abs(latest - previous) >= Math.max(4, Math.max(previous, latest) * 0.25);
      const trend = changed ? (latest > previous ? "Picking up" : "Slowing") : "Similar pace";
      return [`${w.label} · ${trend} · ${previous} → ${latest} percentage points/h`];
    })
    .slice(0, 2);
  if (steady.length && comparisons.length < 2)
    comparisons.push(`${steady.join(" and ")} · No rise in at least 30 min`);
  return comparisons;
}

function switchSuggestion(
  config: PlanReport["serverConfig"],
  environmentId: EnvironmentId,
  source: EnvironmentThreadShell["source"],
  plan?: { account: PlanReading; now: number },
) {
  if (
    !config ||
    !plan ||
    !freshPlan(plan.account, plan.now) ||
    source.lineage.relationshipToParent === "subagent"
  )
    return undefined;
  const banked = bankedResetTip(plan.account.limits, plan.now);
  if (banked && banked.kind !== "notNeeded") return undefined;
  const state = chatAccountTipState(
    { environmentId, id: source.id, projectId: source.projectId, source },
    config.settings,
  );
  if (state.dismissed) return undefined;
  const tip = runningChatAccountTip(config.providers, source.modelSelection, plan.now, (provider) =>
    state.accepts(provider, source.modelSelection.model),
  );
  return tip ? `${tip.message} Consider ${tip.to} for this chat.` : undefined;
}

interface ActivityLink {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly subagent: boolean;
}

interface ActivityChat extends ActivityLink {
  readonly suggestion?: string | undefined;
  /** This chat's share of the measured weekly pace; absent while unsupported. */
  readonly estimatedPointsPerHour?: number;
}

/**
 * Weekly plan points, from the account's one reading rather than once per
 * computer. Measured figures are the provider's; `estimated` ones split them
 * by each chat's token mix ({@link usagePlanWeight}) and are never measurements.
 */
export interface PlanPoints {
  /** The weekly counter since its measured reset, in percentage points. */
  readonly used: number;
  /** Measured rise of that counter per hour; 0 after 30 flat minutes; null until measured. */
  readonly perHour: number | null;
  /** Top three chats by estimated points; empty while withheld. */
  readonly leaders: readonly (ActivityLink & { readonly estimatedPoints: number })[];
  /** `used` less the leaders: other chats, helpers and use SSHCode didn’t see. */
  readonly otherEstimatedPoints: number | null;
  /** Why chat estimates are withheld. */
  readonly withheld: string | null;
  /** Why running chats have no estimated points per hour. */
  readonly paceWithheld: string | null;
  readonly estimateNote: string;
}

/** Below this a rounded counter is mostly rounding. */
const MIN_SPLIT_POINTS = 3;
/** Saved replies older than this, beside a running chat, likely trail the transcripts. */
const SAMPLE_LAG_MS = 10 * MINUTE;
const round1 = (value: number) => Math.round(value * 10) / 10;
const chatKey = (environmentId: string, threadId: string) =>
  JSON.stringify([environmentId, threadId]);
const weightOf = (amount: {
  readonly tokens: number;
  readonly cachedTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
}) =>
  usagePlanWeight({
    tokens: amount.tokens,
    cachedTokens: amount.cachedTokens ?? 0,
    outputTokens: amount.outputTokens ?? 0,
  });

type Report = { readonly environmentId: EnvironmentId; readonly result: UsageContributors };

/** A server counts rises on its own days. More rise on whole days after the
 * reset than the counter shows means it restarted mid-week, so the reading no
 * longer covers the period. A day 14 hours after the reset is after it in any zone. */
function restartedMidWeek(window: ServerProviderUsageWindow, start: number): boolean {
  let rise = 0;
  for (const entry of window.dailyRise ?? []) {
    if (Date.parse(`${entry.day}T00:00:00.000Z`) >= start + 14 * 60 * MINUTE) rise += entry.percent;
  }
  return rise > window.usedPercent + 2;
}

/** Split the measured weekly usage across the reporting computers. */
function splitWeek(
  reports: readonly Report[],
  window: ServerProviderUsageWindow,
  start: number,
  busy: ReadonlySet<EnvironmentId>,
) {
  const used = window.usedPercent;
  const total = reports.reduce(
    (sum, { result }) =>
      sum +
      weightOf({
        tokens: result.totalTokens,
        cachedTokens: result.cachedTokens,
        outputTokens: result.outputTokens,
      }),
    0,
  );
  const withheld = reports.some(
    (r) =>
      (r.result.totalTokens > 0 && r.result.outputTokens === undefined) ||
      (busy.has(r.environmentId) && !r.result.recent),
  )
    ? "Update SSHCode on every computer to estimate chats."
    : restartedMidWeek(window, start)
      ? "The weekly count restarted mid-week."
      : used < MIN_SPLIT_POINTS
        ? "Too few points used to split by chat."
        : total <= 0
          ? "No SSHCode work recorded since the reset."
          : null;
  if (withheld) return { withheld, leaders: [], otherEstimatedPoints: null };
  let listed = 0;
  const leaders = reports
    .flatMap(({ environmentId, result }) =>
      result.chats.map((chat) => ({ ...chat, environmentId, weight: weightOf(chat) })),
    )
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        b.lastAt.localeCompare(a.lastAt) ||
        a.threadId.localeCompare(b.threadId),
    )
    .slice(0, 3)
    .map(({ environmentId, threadId, title, subagent, weight }) => {
      const points = (used * weight) / total;
      listed += points;
      return { environmentId, threadId, title, subagent, estimatedPoints: round1(points) };
    });
  return { withheld, leaders, otherEstimatedPoints: round1(Math.max(0, used - listed)) };
}

/** Split the measured pace by the last hour's saved replies, finished turns included. */
function splitPace(
  reports: readonly Report[],
  busy: ReadonlySet<EnvironmentId>,
  perHour: number,
): { readonly withheld: string | null; readonly pace: ReadonlyMap<string, number> } {
  const pace = new Map<string, number>();
  const spans = reports.flatMap(({ environmentId, result: { readAt, recent } }) =>
    recent ? [{ environmentId, readAt, recent }] : [],
  );
  if (spans.length < reports.length)
    return { withheld: "Update SSHCode on every computer to estimate running chats.", pace };
  const total = spans.reduce((sum, { recent }) => sum + weightOf(recent), 0);
  // A missing sample reads as lagging too.
  const lagging = spans.some(
    ({ environmentId, readAt, recent }) =>
      busy.has(environmentId) &&
      !(Date.parse(readAt) - Date.parse(recent.lastSampleAt ?? "") <= SAMPLE_LAG_MS),
  );
  if (total <= 0 || lagging)
    return { withheld: "Waiting for saved replies from running chats.", pace };
  for (const { environmentId, recent } of spans)
    for (const chat of recent.chats)
      pace.set(chatKey(environmentId, chat.threadId), round1((perHour * weightOf(chat)) / total));
  return { withheld: null, pace };
}

/** Missing work would inflate every chat that did report, so a gap withholds every estimate. */
function planPoints(
  since: string | null,
  readings: readonly PlanReport[],
  running: readonly ActivityChat[],
  plan: { readonly account: PlanReading; readonly now: number } | undefined,
): { readonly points: PlanPoints | null; readonly pace: ReadonlyMap<string, number> } {
  const none = { points: null, pace: new Map<string, number>() };
  if (!plan || since === null || !freshPlan(plan.account, plan.now)) return none;
  const week = currentAccountWeek(plan.account.limits.windows, plan.now);
  // Provider resets wobble by seconds; a different week is a different query.
  if (!week || !(Math.abs(week.start - Date.parse(since)) <= 10 * MINUTE)) return none;
  const { window } = week;
  const perHour = window.recentUsageFlat ? 0 : (window.recentPercentPerHour ?? null);
  const reports = readings.flatMap(({ environmentId, result }) =>
    typeof result === "string" ? [] : [{ environmentId, result }],
  );
  const busy = new Set(running.map((chat) => chat.environmentId));
  const active = new Set(running.map((chat) => chatKey(chat.environmentId, chat.threadId)));
  // A recent reply on the same computer may belong to a finished chat. A
  // running turn has no final counts yet. Without any current sample there,
  // assigning the entire measured usage to the other chats inflates their share.
  const missingReplies = reports.some(
    ({ environmentId, result: { recent } }) =>
      busy.has(environmentId) &&
      recent !== undefined &&
      (!recent.lastSampleAt ||
        !recent.chats.some(
          (chat) => chat.tokens > 0 && active.has(chatKey(environmentId, chat.threadId)),
        )),
  );
  const gap = readings.some((r) => r.result === "loading")
    ? "Loading activity…"
    : reports.length < readings.length
      ? "Not every computer reported."
      : missingReplies
        ? "Waiting for saved replies from running chats."
        : null;
  const split = gap
    ? { withheld: gap, leaders: [], otherEstimatedPoints: null }
    : splitWeek(reports, window, week.start, busy);
  const withheldPace = (withheld: string | null) => ({ withheld, pace: none.pace });
  const live =
    running.length === 0
      ? withheldPace(null)
      : perHour === 0
        ? // A flat counter is measured: nothing running is spending.
          {
            withheld: null,
            pace: new Map(running.map((chat) => [chatKey(chat.environmentId, chat.threadId), 0])),
          }
        : perHour === null
          ? withheldPace("Measuring plan pace…")
          : gap
            ? withheldPace(gap)
            : splitPace(reports, busy, perHour);
  return {
    pace: live.pace,
    points: {
      used: window.usedPercent,
      perHour,
      leaders: split.leaders,
      otherEstimatedPoints: split.otherEstimatedPoints,
      withheld: split.withheld,
      paceWithheld: live.withheld,
      estimateNote:
        "Estimates split the plan’s measured points by each chat’s fresh input, cached input and output. Use outside SSHCode is spread across them.",
    },
  };
}

/** Whether a chat spends from the plan this computer reports on right now. */
export function runsOnPlan(
  reading: Pick<PlanReport, "environmentId" | "instanceIds">,
  { environmentId, source }: Pick<EnvironmentThreadShell, "environmentId" | "source">,
): boolean {
  return (
    environmentId === reading.environmentId &&
    reading.instanceIds.includes(source.providerInstanceId) &&
    !source.deletedAt &&
    !source.archivedAt &&
    !source.pendingRuntimeRequest &&
    !source.blockedOnThreadWait &&
    !isHelperThreadId(source.id) &&
    (source.activityRunStatus === "running" ||
      (source.activityRunStatus === undefined && source.status === "running"))
  );
}

/** Chat shells tell us who is running. A saved usage reading can outlast the
 * job or lag behind it, so it contributes to volume only. */
export function planActivity(
  { since, readings }: { readonly since: string | null; readonly readings: readonly PlanReport[] },
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "source">[],
  plan?: {
    account: PlanReading & Pick<LimitAccount, "environments">;
    now: number;
    privateLabel: (kind: "Computer", id: string, label: string) => string;
  },
) {
  const running: ActivityChat[] = [];
  const sources = new Map(readings.filter((r) => r.connected).map((r) => [r.environmentId, r]));
  for (const { environmentId, source } of threads) {
    const reading = sources.get(environmentId);
    if (!reading || !runsOnPlan(reading, { environmentId, source })) continue;
    running.push({
      environmentId,
      threadId: source.id,
      title: source.title,
      suggestion: switchSuggestion(reading.serverConfig, environmentId, source, plan),
      subagent: source.lineage.relationshipToParent === "subagent",
    });
  }
  const { points, pace } = planPoints(since, readings, running, plan);
  const pending = readings.some((r) => r.result === "loading");
  const unavailable = readings.filter((r) => r.result === "unavailable");
  const partial = unavailable.length > 0;
  let lastSampleAt: string | undefined;
  let total = 0,
    cached = 0,
    delegated = 0,
    incomplete = 0;
  const chats = readings
    .flatMap(({ environmentId, result }) => {
      if (typeof result === "string") return [];
      if (result.lastSampleAt && (!lastSampleAt || result.lastSampleAt > lastSampleAt))
        lastSampleAt = result.lastSampleAt;
      total += result.totalTokens;
      cached += result.cachedTokens;
      delegated += result.subagentTokens;
      incomplete += result.incompleteTurns;
      return result.chats.map((chat) => ({ ...chat, environmentId }));
    })
    .sort((a, b) => b.tokens - a.tokens || b.lastAt.localeCompare(a.lastAt));
  const period =
    since === null
      ? "Last 7 days"
      : plan
        ? `Since weekly reset · ${formatReadTime(Date.parse(since), plan.now)}`
        : "Since weekly reset";
  const leaders = chats.slice(0, 5).map((chat) => ({
    ...chat,
    amount: formatTokens(chat.tokens),
    share: formatPercent(chat.tokens / total, 0),
  }));
  const reported = leaders.reduce((sum, c) => sum + c.tokens, 0);
  const other = total > reported ? formatTokens(total - reported) : null;
  const notes: string[] = [];
  if (pending) notes.push("Loading activity…");
  for (const { environmentId, issue } of unavailable) {
    const computer = plan?.account.environments.find((e) => e.environmentId === environmentId);
    const name =
      plan?.privateLabel("Computer", environmentId, computer?.label ?? "Computer") ?? "Computer";
    notes.push(issue ? `${name} · ${issue}` : `${name} couldn’t report usage.`);
  }
  if (incomplete)
    notes.push(`${incomplete} ${incomplete === 1 ? "turn has" : "turns have"} incomplete counts.`);
  if (!notes.length && !total)
    notes.push(
      running.length
        ? "Waiting for usage from running chats."
        : "No tokens reported for this period.",
    );
  return {
    running: running.map((chat) => {
      const estimatedPointsPerHour = pace.get(chatKey(chat.environmentId, chat.threadId));
      return estimatedPointsPerHour === undefined ? chat : { ...chat, estimatedPointsPerHour };
    }),
    points,
    leaders,
    other,
    period,
    liveLabel: running.length
      ? `${running.length} running now`
      : sources.size === 0
        ? "Live activity unavailable"
        : partial
          ? "No running chats on connected computers"
          : "No chats running now",
    volume: total > 0 ? `${formatTokens(total)} tokens` : null,
    breakdown:
      [
        delegated > 0 ? `${formatPercent(delegated / total, 0)} from subagents` : null,
        cached > 0 ? `${formatPercent(cached / total, 0)} cached input` : null,
        cached > 0 && total > cached
          ? `${formatTokens(total - cached)} uncached input and output`
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || null,
    note: notes.length ? notes.join("\n") : null,
    explanation:
      lastSampleAt && plan
        ? `Includes saved replies. Latest reading at ${formatReadTime(Date.parse(lastSampleAt), plan.now)}. Token shares can lag and differ from plan usage.`
        : "Shares use token counts from finished SSHCode turns. Plan limits are measured separately.",
  };
}
