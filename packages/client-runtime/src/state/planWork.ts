import { localDateTimeFormatter } from "@t3tools/shared/dayTime";
import {
  type EnvironmentId,
  ThreadId,
  usagePlanWeight,
  type ServerProviderModel,
  type UsageWorkItem,
} from "@t3tools/contracts";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { type LimitAccount, weeklyWindowStart } from "@t3tools/shared/usageLimits";

import type { EnvironmentThreadShell } from "./models.ts";
import { freshPlan, type PlanReport, type PlanWorkScope, runsOnPlan } from "./usageContributors.ts";

type Amount = Pick<UsageWorkItem, "tokens" | "cachedTokens" | "outputTokens" | "costUsd">;

interface PlanWorkEntry {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  /** Its part of the limit in percent, or of the recorded work while that can't be told. */
  readonly percent: number;
  readonly value: string;
  readonly lastAt: string;
  /** Tokens and what they would cost at list prices. */
  readonly amount: string;
}

export interface PlanWorkRow extends PlanWorkEntry {
  readonly models: readonly string[];
  readonly subagentCount: number;
  readonly subagents: readonly (PlanWorkEntry & { readonly models: readonly string[] })[];
}

export interface PlanWorkDay {
  /** `YYYY-MM-DD`, the last of them for days counted together. */
  readonly day: string;
  /** "Mon", or "Thu–Sun" for the days before this computer began to count. */
  readonly label: string;
  readonly percent: number;
  readonly together: boolean;
}

export interface PlanWork {
  readonly rows: readonly PlanWorkRow[];
  /** What to say while there are no rows. */
  readonly empty: string;
  /** What the rows leave out: smaller chats, deleted ones and SSHCode's own small jobs. */
  readonly rest: { readonly label: string; readonly value: string } | null;
  /** Heaviest first; ones that round to nothing are left out. */
  readonly models: readonly { readonly name: string; readonly value: string }[];
  /** How far the limit rose on each day so far. Empty while unknown. */
  readonly days: readonly PlanWorkDay[];
  /** Whether the values add up to the limit's own reading. */
  readonly ofLimit: boolean;
  readonly status: "loading" | "ready";
  readonly note: string | null;
}

/** Below this a rounded counter is mostly rounding. */
const MIN_SPLIT_PERCENT = 3;
const DAY = 24 * 60 * 60_000;
const weekday = localDateTimeFormatter("en-US", { weekday: "short" });
const labelOf = (day: string) => weekday.format(Date.parse(`${day}T12:00:00`));
/** `YYYY-MM-DD` in the reader's zone, as servers name their days. */
const dayName = localDateTimeFormatter("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const percentText = (value: number) => {
  if (value <= 0) return "0%";
  if (value < 0.1) return "<0.1%";
  return value < 0.95 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
};

function sum(into: { -readonly [K in keyof Amount]: Amount[K] }, more: Amount) {
  into.tokens += more.tokens;
  into.cachedTokens += more.cachedTokens;
  into.outputTokens += more.outputTokens;
  into.costUsd =
    into.costUsd === undefined || more.costUsd === undefined
      ? undefined
      : into.costUsd + more.costUsd;
}

const nothing = (): { -readonly [K in keyof Amount]: Amount[K] } => ({
  tokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});

const readable = (slug: string) =>
  slug
    .replace(/\[[^\]]*\]$/, "")
    .split(/[-_/]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

/** Names from the catalogs of the computers that did the work, as the model picker shows them. */
function modelNames(readings: readonly PlanReport[]) {
  const names = new Map<string, string>();
  const note = (id: string, model: ServerProviderModel) => {
    if (!names.has(id)) names.set(id, model.shortName ?? model.name);
  };
  for (const { serverConfig, instanceIds } of readings) {
    const providers = [...(serverConfig?.providers ?? [])].sort(
      (a, b) =>
        Number(instanceIds.includes(b.instanceId)) - Number(instanceIds.includes(a.instanceId)),
    );
    for (const provider of providers)
      for (const model of provider.models) {
        note(model.slug, model);
        for (const alias of model.aliases ?? []) note(alias, model);
      }
  }
  return (slug: string) =>
    names.get(slug) ?? names.get(slug.replace(/\[[^\]]*\]$/, "")) ?? readable(slug);
}

/**
 * Which chats a weekly limit went to, each with the work its subagents did anywhere. The provider
 * only reports the limit's total, so chats share it by the list price of their tokens, or by their
 * token mix when a model has no price.
 */
export function planWork(
  scope: Pick<PlanWorkScope, "window">,
  { readings }: { readonly readings: readonly PlanReport[] },
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "source">[],
  {
    account,
    now,
  }: { readonly account: Pick<LimitAccount, "asOf" | "limits">; readonly now: number },
): PlanWork {
  const reports = readings.flatMap(({ environmentId, result }) =>
    typeof result === "string" || !result.work ? [] : [{ environmentId, work: result.work }],
  );
  const loading = readings.some(({ result }) => result === "loading");
  const outdated = readings.some(
    ({ result }) => typeof result !== "string" && result.work === undefined,
  );
  const missing = reports.length < readings.length;
  const running = threads.some((thread) => readings.some((reading) => runsOnPlan(reading, thread)));

  const total = nothing();
  for (const { work } of reports) sum(total, work.total);
  const priced = total.costUsd !== undefined && total.costUsd > 0;
  const weigh = (amount: Amount) => (priced ? (amount.costUsd ?? 0) : usagePlanWeight(amount));
  const whole = weigh(total);
  const { window } = scope;
  const ofLimit =
    window !== null &&
    !missing &&
    whole > 0 &&
    window.usedPercent >= MIN_SPLIT_PERCENT &&
    freshPlan(account, now);
  const scale = whole > 0 ? (ofLimit ? window.usedPercent : 100) / whole : 0;
  const nameOf = modelNames(readings);
  const amountText = (amount: Amount) =>
    `${formatTokens(amount.tokens)} tokens${
      amount.costUsd === undefined ? "" : ` · ${formatUsd(amount.costUsd)} at API prices`
    }`;

  // A chat's subagents can run on another computer, which only knows the id of the chat that sent
  // them. That chat may be a subagent itself, so follow it to the one the user sees. The reports
  // also name finished subagents, which the chat list no longer has.
  const shells = new Map(threads.map((thread) => [thread.source.id, thread]));
  const leads = new Map<ThreadId, ThreadId>();
  for (const { work } of reports)
    for (const item of work.items)
      for (const subagent of item.subagents) leads.set(subagent.threadId, item.threadId);
  const leadOf = (threadId: ThreadId): ThreadId | null => {
    const lineage = shells.get(threadId)?.source.lineage;
    if (lineage?.relationshipToParent !== "subagent") return leads.get(threadId) ?? null;
    // Sent from another computer, it is the root of its own subagents.
    return lineage.parentEnvironmentId === undefined
      ? lineage.rootThreadId
      : lineage.parentThreadId;
  };
  const chatOf = (threadId: ThreadId): ThreadId => {
    const passed = new Set([threadId]);
    let chat = threadId;
    for (let lead = leadOf(chat); lead !== null && !passed.has(lead); lead = leadOf(chat)) {
      passed.add(lead);
      chat = lead;
    }
    return chat;
  };
  interface Chat {
    environmentId: EnvironmentId;
    title: string;
    readonly amount: ReturnType<typeof nothing>;
    readonly models: Map<string, ReturnType<typeof nothing>>;
    readonly subagents: (UsageWorkItem["subagents"][number] & { environmentId: EnvironmentId })[];
    subagentCount: number;
    lastAt: string;
  }
  const chats = new Map<ThreadId, Chat>();
  for (const { environmentId, work } of reports)
    for (const item of work.items) {
      const threadId = item.away ? chatOf(item.threadId) : item.threadId;
      const shell = shells.get(threadId);
      const chat: Chat = chats.get(threadId) ?? {
        environmentId: shell?.environmentId ?? environmentId,
        title: shell?.source.title ?? "",
        amount: nothing(),
        models: new Map(),
        subagents: [],
        subagentCount: 0,
        lastAt: "",
      };
      if (!item.away) {
        chat.environmentId = environmentId;
        chat.title ||= item.title;
      }
      sum(chat.amount, item);
      for (const { model, ...used } of item.models) {
        const name = nameOf(model);
        const amount = chat.models.get(name) ?? nothing();
        sum(amount, used);
        chat.models.set(name, amount);
      }
      chat.subagentCount += item.subagentCount;
      for (const subagent of item.subagents) chat.subagents.push({ ...subagent, environmentId });
      if (item.lastAt > chat.lastAt) chat.lastAt = item.lastAt;
      chats.set(threadId, chat);
    }

  const entry = (amount: Amount) => {
    const percent = weigh(amount) * scale;
    return { percent, value: percentText(percent), amount: amountText(amount) };
  };
  const heaviestModels = (models: Chat["models"]) =>
    [...models].sort(([, a], [, b]) => weigh(b) - weigh(a));
  let listed = 0;
  const byModel: Chat["models"] = new Map();
  const rows = [...chats]
    .map(([threadId, chat]): PlanWorkRow => {
      listed += weigh(chat.amount);
      for (const [name, amount] of chat.models) {
        const all = byModel.get(name) ?? nothing();
        sum(all, amount);
        byModel.set(name, all);
      }
      return {
        environmentId: chat.environmentId,
        threadId,
        title: chat.title || "A chat on another computer",
        ...entry(chat.amount),
        lastAt: chat.lastAt,
        models: heaviestModels(chat.models).map(([name]) => name),
        subagentCount: chat.subagentCount,
        subagents: chat.subagents
          .sort((a, b) => weigh(b) - weigh(a))
          .map((subagent) => ({
            environmentId: subagent.environmentId,
            threadId: subagent.threadId,
            title: subagent.title,
            ...entry(subagent),
            lastAt: subagent.lastAt,
            models: subagent.models.map(nameOf),
          })),
      };
    })
    .sort((a, b) => b.percent - a.percent || b.lastAt.localeCompare(a.lastAt));

  const unlisted = reports.reduce(
    (count, { work }) => count + Math.max(0, work.count - work.items.length),
    0,
  );
  const restPercent = (whole - listed) * scale;
  const modelTotal = [...byModel.values()].reduce((all, amount) => all + weigh(amount), 0);
  return {
    rows,
    empty: running
      ? "The running chat shows here once its replies are counted."
      : `No SSHCode work recorded ${window ? "since the reset" : "in the last 7 days"}.`,
    rest:
      rows.length > 0 && restPercent >= 0.5
        ? {
            label: unlisted
              ? `${unlisted} smaller ${unlisted === 1 ? "chat" : "chats"} and deleted ones`
              : "Deleted chats and SSHCode’s own small jobs",
            value: percentText(restPercent),
          }
        : null,
    models: heaviestModels(byModel).flatMap(([name, amount]) => {
      const share = modelTotal > 0 ? weigh(amount) / modelTotal : 0;
      return share < 0.005 ? [] : [{ name, value: formatPercent(share, 0) }];
    }),
    days: window ? risesSinceReset(window, now) : [],
    ofLimit,
    status: loading && rows.length === 0 ? "loading" : "ready",
    note: outdated
      ? "Update SSHCode on every computer to see all of it."
      : missing && !loading
        ? "Not every computer reported, so these are shares of the work it could see."
        : null,
  };
}

/**
 * The limit's rise per day of its week, today last, with quiet days in between as zero. Counting
 * starts over when an account signs in again, so the days before it share what no day has.
 */
function risesSinceReset(window: NonNullable<PlanWorkScope["window"]>, now: number): PlanWorkDay[] {
  const rises = new Map((window.dailyRise ?? []).map(({ day, percent }) => [day, percent]));
  if (rises.size === 0) return [];
  const start = weeklyWindowStart(window);
  if (start === undefined || now - start > 32 * DAY) return [];
  const days: { day: string; percent: number }[] = [];
  const last = dayName.format(now);
  // Half days, as the day clocks go forward has only 23 hours and a full step could jump over it.
  for (let at = start; days.at(-1)?.day !== last && days.length < 33; at += DAY / 2) {
    const day = dayName.format(Math.min(at, now));
    if (days.at(-1)?.day !== day) days.push({ day, percent: rises.get(day) ?? 0 });
  }
  // The day of the reset also counted use before it, which this limit no longer includes.
  const first = days[0];
  if (first) {
    const later = days.slice(1).reduce((all, { percent }) => all + percent, 0);
    first.percent = Math.min(first.percent, Math.max(0, window.usedPercent - later));
  }
  const counted = days.reduce((all, { percent }) => all + percent, 0);
  const unseen = window.usedPercent - counted;
  const begin = days.findIndex(({ percent }) => percent > 0);
  const single = ({ day, percent }: (typeof days)[number]) => ({
    day,
    label: labelOf(day),
    percent,
    together: false,
  });
  if (unseen < MIN_SPLIT_PERCENT) return days.map(single);
  // Nothing counted yet: a row of zeros under a used limit would be wrong.
  if (begin < 0) return [];
  // Counting that began earlier missed a gap in the middle, which has no known day.
  const began = [...rises.keys()].every((day) => day >= days[begin]!.day);
  if (begin === 0 || !began) return days.map(single);
  const end = days[begin - 1]!.day;
  const label = begin === 1 ? labelOf(end) : `${labelOf(days[0]!.day)}–${labelOf(end)}`;
  return [
    { day: end, label, percent: unseen, together: begin > 1 },
    ...days.slice(begin).map(single),
  ];
}
