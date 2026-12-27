import type { EnvironmentId, WrappedDay, WrappedYear } from "@t3tools/contracts";
import {
  dayName,
  dayNumber,
  dayOfName,
  peakOf,
  zoneYear,
  type ZoneStretch,
} from "@t3tools/shared/wrappedSpans";
import * as DateTime from "effect/DateTime";

import { goneModelName, modelDisplayLabel } from "../composerModelDisplay.ts";

/** One computer's answer, with what the app calls it. */
export interface WrappedPart {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** `darwin`, `linux`, `windows` or `unknown`. */
  readonly os: string;
  readonly year: WrappedYear;
}

export interface WrappedReportModel {
  /** The id used most of all that go by this name. */
  readonly model: string;
  /** The app's own display name. */
  readonly name: string;
  /** The program that ran it most: a driver, or `acpRegistry:<agent>`. */
  readonly provider: string;
  readonly turns: number;
  readonly subagents: number;
  readonly tokens: number;
  /** Of all turns, or of all subagents in `subagentModels`: 0 to 1. */
  readonly share: number;
}

export interface WrappedReport {
  readonly year: number;
  /** First local day with something, `2026-10-15`. */
  readonly from: string;
  /** Today, or December 31 once the year is over. */
  readonly to: string;
  /** Days from `from` to `to`, both counted. 0 for an empty year. */
  readonly spanDays: number;
  readonly activeDays: number;
  readonly prompts: number;
  readonly fromPhone: number;
  readonly turns: number;
  readonly chats: number;
  readonly subagents: number;
  readonly tokens: number;
  readonly outputTokens: number;
  readonly agentHours: number;
  /** Every day from `from` to `to`, zeros included. */
  readonly daily: readonly WrappedDay[];
  readonly busiest: {
    readonly date: string;
    readonly turns: number;
    readonly subagents: number;
    readonly prompts: number;
  } | null;
  /** `at` is an ISO time. */
  readonly peak: { readonly agents: number; readonly at: string } | null;
  readonly longest: {
    readonly hours: number;
    /** When it began, an ISO time. */
    readonly at: string;
    readonly model: string;
    readonly name: string;
  } | null;
  /** 24, the person's messages by local hour. */
  readonly hours: readonly number[];
  /** Share of the messages sent from 10 PM to 5 AM, 0 to 1. */
  readonly nightShare: number;
  readonly topHour: number;
  /** Most turns first. */
  readonly models: readonly WrappedReportModel[];
  /** Most subagents first. */
  readonly subagentModels: readonly WrappedReportModel[];
  /** Most turns first. */
  readonly computers: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly os: string;
    readonly turns: number;
    readonly subagents: number;
    readonly share: number;
  }[];
  /** Longest run of days in a row with a message. */
  readonly streak: { readonly days: number; readonly from: string; readonly to: string } | null;
}

/** What the app calls a model, or undefined to read the name from its id. */
export type WrappedModelNames = (provider: string, model: string) => string | undefined;

const NIGHT_HOURS = [22, 23, 0, 1, 2, 3, 4];
const sum = (values: Iterable<number>) => {
  let total = 0;
  for (const value of values) total += value;
  return total;
};
const shareOf = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

function joinModels(
  parts: readonly WrappedPart[],
  nameOf: (provider: string, model: string) => string,
) {
  const byName = new Map<
    string,
    {
      model: string;
      name: string;
      provider: string;
      turns: number;
      subagents: number;
      tokens: number;
    }
  >();
  const uses = parts
    .flatMap(({ year }) => year.models)
    .sort((a, b) => b.turns + b.subagents - (a.turns + a.subagents));
  for (const use of uses) {
    const name = nameOf(use.provider, use.model);
    // One program writes GPT-6.1-Sol where another writes GPT-6.1 Sol.
    const key = name.toLowerCase().replace(/[\s_-]+/g, " ");
    const known = byName.get(key);
    if (known === undefined) byName.set(key, { ...use, name });
    else {
      known.turns += use.turns;
      known.subagents += use.subagents;
      known.tokens += use.tokens;
    }
  }
  const ranked = (by: "turns" | "subagents"): WrappedReportModel[] => {
    const total = sum([...byName.values()].map((model) => model[by]));
    return [...byName.values()]
      .filter((model) => model[by] > 0)
      .map((model) => ({ ...model, share: shareOf(model[by], total) }))
      .sort((a, b) => b[by] - a[by] || b.tokens - a.tokens || a.name.localeCompare(b.name));
  };
  return { models: ranked("turns"), subagentModels: ranked("subagents") };
}

/**
 * The most agents at once over all computers, ever and by day. Numbers of two computers cannot be
 * added up: their busiest moments differ, so the times of all turns are laid over each other.
 */
function joinPeaks(parts: readonly WrappedPart[], stretches: readonly ZoneStretch[] | null) {
  const days = new Map<string, number>();
  let peak: WrappedYear["peak"] = null;
  for (const { year } of parts) {
    if (year.peak !== null && year.peak.agents > (peak?.agents ?? 0)) peak = year.peak;
    for (const { date, peak: agents } of year.days)
      days.set(date, Math.max(agents, days.get(date) ?? 0));
  }
  const spans = parts.flatMap(({ year }) => (year.spans === undefined ? [] : [year.spans]));
  if (spans.length > 1 && stretches !== null) {
    const together = peakOf(spans, stretches);
    if (together.peak !== null && together.peak.agents > (peak?.agents ?? 0))
      peak = {
        agents: together.peak.agents,
        at: DateTime.formatIso(DateTime.makeUnsafe(together.peak.at)),
      };
    for (const [day, agents] of together.days) {
      const date = dayName(day);
      days.set(date, Math.max(agents, days.get(date) ?? 0));
    }
  }
  return { peak, days };
}

/** All computers' years as one. `now` is in milliseconds. */
export function wrappedReport(
  parts: readonly WrappedPart[],
  now: number,
  names: WrappedModelNames = () => undefined,
): WrappedReport {
  const nameOf = (provider: string, model: string) =>
    // Some programs add how they reach a model to its id: `qwen4-max(openai)`.
    modelDisplayLabel(names(provider, model) ?? goneModelName(model.replace(/\([^()]*\)$/, "")));
  const year = parts[0]?.year.year ?? DateTime.toPartsUtc(DateTime.makeUnsafe(now)).year;
  const stretches = zoneYear(parts[0]?.year.timeZone ?? "UTC", year);
  const lastDay = dayOfName(`${year}-12-31`);
  const today = stretches === null ? lastDay : dayNumber(stretches, now);
  const { peak, days: peaks } = joinPeaks(parts, stretches);

  const byDay = new Map<number, { -readonly [Key in keyof WrappedDay]: WrappedDay[Key] }>();
  for (const { date, prompts, turns, subagents, tokens } of parts.flatMap(
    (part) => part.year.days,
  )) {
    const day = dayOfName(date);
    const known = byDay.get(day);
    if (known === undefined)
      byDay.set(day, { date, prompts, turns, subagents, tokens, peak: peaks.get(date) ?? 0 });
    else {
      known.prompts += prompts;
      known.turns += turns;
      known.subagents += subagents;
      known.tokens += tokens;
    }
  }
  const used = [...byDay.keys()].sort((a, b) => a - b);
  const last = Math.max(Math.min(today, lastDay), used.at(-1) ?? 0);
  const first = used[0] ?? last;
  const daily: WrappedDay[] = [];
  if (used.length > 0)
    for (let day = first; day <= last; day++) {
      const date = dayName(day);
      daily.push(
        byDay.get(day) ?? {
          date,
          prompts: 0,
          turns: 0,
          subagents: 0,
          tokens: 0,
          // Work that ran on over midnight.
          peak: peaks.get(date) ?? 0,
        },
      );
    }

  let busiest: WrappedDay | null = null;
  let streak: WrappedReport["streak"] = null;
  let row: WrappedDay[] = [];
  for (const day of daily) {
    if (
      day.turns + day.subagents + day.prompts > 0 &&
      (busiest === null ||
        day.turns > busiest.turns ||
        (day.turns === busiest.turns && day.prompts > busiest.prompts))
    )
      busiest = day;
    row = day.prompts > 0 ? [...row, day] : [];
    if (row.length > (streak?.days ?? 0))
      streak = { days: row.length, from: row[0]!.date, to: day.date };
  }

  const hours = Array.from({ length: 24 }, (_, hour) =>
    sum(parts.map((part) => part.year.hours[hour] ?? 0)),
  );
  const turns = sum(daily.map((day) => day.turns));
  let longest: WrappedYear["longest"] = null;
  let longestBy = "";
  for (const { year: one } of parts)
    if (one.longest !== null && one.longest.hours > (longest?.hours ?? 0)) {
      longest = one.longest;
      longestBy = one.models.find(({ model }) => model === one.longest?.model)?.provider ?? "";
    }

  return {
    year,
    from: dayName(first),
    to: dayName(last),
    spanDays: daily.length,
    activeDays: used.length,
    prompts: sum(daily.map((day) => day.prompts)),
    fromPhone: sum(parts.map((part) => part.year.fromPhone)),
    turns,
    chats: sum(parts.map((part) => part.year.chats)),
    subagents: sum(daily.map((day) => day.subagents)),
    tokens: sum(daily.map((day) => day.tokens)),
    outputTokens: sum(parts.map((part) => part.year.outputTokens)),
    agentHours: sum(parts.map((part) => part.year.agentHours)),
    daily,
    busiest: busiest && {
      date: busiest.date,
      turns: busiest.turns,
      subagents: busiest.subagents,
      prompts: busiest.prompts,
    },
    peak,
    longest: longest && { ...longest, name: nameOf(longestBy, longest.model) },
    hours,
    nightShare: shareOf(sum(NIGHT_HOURS.map((hour) => hours[hour]!)), sum(hours)),
    topHour: hours.indexOf(Math.max(...hours)),
    ...joinModels(parts, nameOf),
    computers: parts
      .map(({ environmentId, label, os, year: { days } }) => {
        const own = sum(days.map((day) => day.turns));
        return {
          environmentId,
          label,
          os,
          turns: own,
          subagents: sum(days.map((day) => day.subagents)),
          share: shareOf(own, turns),
        };
      })
      .sort((a, b) => b.turns - a.turns),
    streak,
  };
}
