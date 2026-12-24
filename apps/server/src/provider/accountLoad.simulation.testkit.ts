/**
 * Plays sessions over the user's accounts minute by minute, with picks by the readings alone,
 * and with what runs on each account, so they can be compared on the same day, also with the
 * best choice full knowledge allows (`idealDay`). Readings, their pace,
 * the refusal of a spent account and the pick are the real code; only the provider's counter
 * is made up.
 */
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { pickAccountForNewSession, sessionWeight } from "@t3tools/shared/accountBalance";
import * as DateTime from "effect/DateTime";

import { makeAccountLoadTracker, usualSessionPercentPerHour } from "./accountLoad.ts";
import { makeUsageLimitHistory } from "./usageLimitHistory.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-23T12:00:00.000Z");
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

export interface SimulatedAccount {
  readonly plan: string;
  readonly driver?: string;
  /** Percent left of the week and the hours until it resets. */
  readonly left: number;
  readonly resetsIn: number;
  /** Percent left of the five-hour limit, for plans that have one. */
  readonly sessionLeft?: number;
  readonly sessionResetsIn?: number;
  /** Percent left of Fable's own weekly limit, for plans that have one. It resets with the week. */
  readonly fableLeft?: number;
  /** Sessions already working when the day begins. */
  readonly busy?: number;
  /** It turns all work away for this long, in minutes, while its reading stays as it was. */
  readonly refuses?: {
    readonly at: number;
    readonly minutes: number;
    /** What already runs goes on, so the refusal is soon gone from the account again. */
    readonly newOnly?: boolean;
  };
}

export interface SimulatedStart {
  /** Minutes into the day. */
  readonly at: number;
  readonly hours: number;
  readonly model?: string;
  /** Put on this account by hand, or by the agent that starts it. */
  readonly pinned?: number;
}

export interface SimulatedDay {
  readonly accounts: ReadonlyArray<SimulatedAccount>;
  readonly starts: ReadonlyArray<SimulatedStart>;
  readonly hours: number;
  /** Minutes between readings, and how old each is when it arrives. */
  readonly readEvery?: number;
  readonly readingLate?: number;
  /** What sessions really use, next to the plan's usual figure. */
  readonly appetite?: number;
}

/** What a pick goes by: the readings alone, or also what runs on each account. */
export type SimulatedPicks = "readings" | "load";

export interface SimulatedResult {
  /** Sessions stopped by a limit, or turned away by one at the start. */
  readonly cut: number;
  /** Of those, the ones stopped with work done. */
  readonly midway: number;
  /** Hours of work the cut sessions still had to do. */
  readonly blockedHours: number;
  /** Quota that expired unused at resets, in percent of a 20x plan's week. */
  readonly wasted: number;
  /** The same as a share of all quota that came up for a reset, in percent. */
  readonly wastedShare: number;
  /** New sessions per account. */
  readonly started: ReadonlyArray<number>;
  /** The most of a plan's hourly use that ran on one account, next to an even split (1). */
  readonly crowding: number;
  /** The account each start went to, in the order they start. */
  readonly picks: ReadonlyArray<number>;
}

interface Limit {
  readonly id: string;
  readonly kind: "weekly" | "session";
  /** The one model it counts, with every model absent. */
  readonly model?: string;
  readonly length: number;
  used: number;
  resetsAt: number;
}

const DEFAULT_MODEL = "claude-opus-5-6";
const FABLE = "claude-fable-5-2";

/** Plays the day with real picks, or with each start on the account `picks` gives it. */
export function simulateDay(
  day: SimulatedDay,
  picks: SimulatedPicks | ReadonlyArray<number>,
): SimulatedResult {
  const given = typeof picks === "string" ? undefined : picks;
  const history = makeUsageLimitHistory();
  const readEvery = day.readEvery ?? 5;
  // Two hours of the day before, so the pace of the work already running is known.
  const warmUp = 120;
  const begin = START - warmUp * MINUTE;
  const tracker = makeAccountLoadTracker(begin);
  const accounts = day.accounts.map((account, index) => {
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make(`account-${index}`),
      driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
      displayName: `Account ${index}`,
      continuation: { groupKey: "shared" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", label: `${account.plan} Subscription` },
      checkedAt: iso(begin),
      models: [DEFAULT_MODEL, FABLE, "claude-haiku-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    };
    const limits: Limit[] = [
      {
        id: "weekly",
        kind: "weekly",
        length: 168 * HOUR,
        used: 100 - account.left,
        resetsAt: START + account.resetsIn * HOUR,
      },
      ...(account.fableLeft === undefined
        ? []
        : [
            {
              id: "weekly-fable",
              kind: "weekly" as const,
              model: FABLE,
              length: 168 * HOUR,
              used: 100 - account.fableLeft,
              resetsAt: START + account.resetsIn * HOUR,
            },
          ]),
      ...(account.sessionLeft === undefined
        ? []
        : [
            {
              id: "session",
              kind: "session" as const,
              length: 5 * HOUR,
              used: 100 - account.sessionLeft,
              resetsAt: START + (account.sessionResetsIn ?? 5) * HOUR,
            },
          ]),
    ];
    return {
      seen: provider,
      limits,
      usual: new Map<string, number>(),
      refuses: account.refuses,
      started: 0,
    };
  });
  for (const account of accounts)
    for (const limit of account.limits)
      account.usual.set(
        limit.id,
        usualSessionPercentPerHour(account.seen, {
          kind: limit.kind,
          windowDurationMins: limit.length / MINUTE,
        }),
      );
  const rateOf = (account: (typeof accounts)[number], limit: Limit) =>
    account.usual.get(limit.id)! * (day.appetite ?? 1);
  /** Plan size: how little one session takes of it. */
  const sizeOf = (account: (typeof accounts)[number]) => 0.5 / account.usual.get("weekly")!;

  type Session = {
    id: string;
    account: number;
    since: number;
    until: number;
    model: string;
  };
  let sessions: Session[] = [];
  let ids = 0;
  let cut = 0;
  let midway = 0;
  let blocked = 0;
  let wasted = 0;
  let expired = 0;
  let crowding = 0;
  const went: number[] = [];
  day.accounts.forEach((account, index) => {
    const busy = account.busy ?? 0;
    for (let n = 0; n < busy; n++)
      sessions.push({
        id: `busy-${ids++}`,
        account: index,
        since: begin,
        // Work under way goes on for one to three hours more.
        until: START + (1 + (2 * n) / busy) * HOUR,
        model: DEFAULT_MODEL,
      });
  });
  const uses = (limit: Limit, model: string) =>
    limit.model === undefined || limit.model === model ? sessionWeight(model) : 0;
  const unitsOn = (limit: Limit, mine: ReadonlyArray<Session>) =>
    mine.reduce((sum, { model }) => sum + uses(limit, model), 0);
  // What the warm-up uses comes on top, so the day begins at the figures it names.
  for (const session of sessions) {
    const account = accounts[session.account]!;
    for (const limit of account.limits)
      limit.used -= rateOf(account, limit) * uses(limit, session.model) * (warmUp / 60);
  }
  const pending: Array<{ at: number; account: number; limits: ServerProviderUsageLimits }> = [];
  const starts = [...day.starts].sort((a, b) => a.at - b.at);

  for (let now = begin; now <= START + day.hours * HOUR; now += MINUTE) {
    for (const account of accounts) {
      for (const limit of account.limits) {
        if (limit.resetsAt > now) continue;
        if (limit.kind === "weekly" && limit.model === undefined) {
          wasted += Math.max(0, 100 - limit.used) * sizeOf(account);
          expired += 100 * sizeOf(account);
        }
        limit.used = 0;
        limit.resetsAt += limit.length;
      }
      const { recentFailure: failure, ...healthy } = account.seen;
      if (failure?.resetAt !== undefined && Date.parse(failure.resetAt) <= now)
        account.seen = healthy;
    }
    const minute = Math.round((now - begin) / MINUTE);
    if (given === undefined && minute % readEvery === 0)
      accounts.forEach((account, index) =>
        pending.push({
          at: now + (day.readingLate ?? 0) * MINUTE,
          account: index,
          limits: {
            checkedAt: iso(now),
            windows: account.limits.map((limit) => ({
              id: limit.id,
              kind: limit.kind,
              label:
                limit.kind === "session" ? "Session" : limit.model ? "Weekly · Fable" : "Weekly",
              // Providers report whole percents.
              usedPercent: Math.min(100, Math.max(0, Math.round(limit.used))),
              limited: limit.used >= 100,
              resetsAt: iso(limit.resetsAt),
              windowDurationMins: limit.length / MINUTE,
            })),
          },
        }),
      );
    while (pending[0] !== undefined && pending[0].at <= now) {
      const { account: index, limits } = pending.shift()!;
      const account = accounts[index]!;
      const usageLimits = history.record(account.seen.instanceId, limits);
      account.seen = { ...account.seen, usageLimits };
    }
    sessions = sessions.filter((session) => session.until > now);
    if (given === undefined) {
      tracker.running(
        sessions.map(({ id, account, model }) => ({
          runId: id,
          instanceId: accounts[account]!.seen.instanceId,
          model,
        })),
        now,
      );
      tracker.observe(
        accounts.map(({ seen }) => seen),
        now,
      );
    }
    while (starts[0] !== undefined && START + starts[0].at * MINUTE <= now) {
      const start = starts.shift()!;
      const model = start.model ?? DEFAULT_MODEL;
      const pickNow = () => {
        if (start.pinned !== undefined) {
          tracker.starting(accounts[start.pinned]!.seen.instanceId, model, now);
          return start.pinned;
        }
        const providers = accounts.map(({ seen }) =>
          picks === "readings" ? seen : tracker.withLoad(seen, now),
        );
        // Agents start their subagents from the account they run on themselves.
        const picked =
          pickAccountForNewSession(
            providers,
            { instanceId: providers[0]!.instanceId, model },
            { now },
          )?.instanceId ?? providers[0]!.instanceId;
        tracker.starting(ProviderInstanceId.make(picked), model, now);
        return accounts.findIndex(({ seen }) => seen.instanceId === picked);
      };
      const index = given?.[went.length] ?? pickNow();
      went.push(index);
      accounts[index]!.started++;
      sessions.push({
        id: `session-${ids++}`,
        account: index,
        since: now,
        until: now + start.hours * HOUR,
        model,
      });
    }
    accounts.forEach((account, index) => {
      const mine = sessions.filter((session) => session.account === index);
      if (mine.length === 0) return;
      const refusing =
        account.refuses !== undefined &&
        now >= START + account.refuses.at * MINUTE &&
        now < START + (account.refuses.at + account.refuses.minutes) * MINUTE;
      const stop = (stopped: ReadonlyArray<Session>, failure: { resetAt?: string } & object) => {
        cut += stopped.length;
        for (const session of stopped) {
          if (session.since < now) midway++;
          blocked += (session.until - now) / HOUR;
          account.seen = {
            ...account.seen,
            recentFailure: {
              kind: "usage_limit",
              message: "Limit reached.",
              occurredAt: iso(now),
              ...failure,
            },
          };
        }
        sessions = sessions.filter((session) => !stopped.includes(session));
      };
      for (const limit of account.limits) {
        limit.used += (rateOf(account, limit) * unitsOn(limit, mine)) / 60;
        if (limit.used < 100) continue;
        const stopped = sessions.filter(
          (session) => session.account === index && uses(limit, session.model) > 0,
        );
        if (stopped.length > 0)
          stop(stopped, {
            resetAt: iso(limit.resetsAt),
            ...(limit.model === undefined ? {} : { modelIds: [limit.model] }),
          });
      }
      if (!refusing) return;
      const { newOnly } = account.refuses!;
      const answering = sessions.filter(
        (session) => session.account === index && newOnly && session.since < now,
      );
      stop(
        sessions.filter((session) => session.account === index && !answering.includes(session)),
        {},
      );
      // Work that still answers takes the refusal off its account again.
      for (const { since } of answering) {
        const { recentFailure, ...healthy } = account.seen;
        if (
          recentFailure !== undefined &&
          since < now &&
          Date.parse(recentFailure.occurredAt) < now
        )
          account.seen = healthy;
      }
    });
    const hourly = accounts.map(
      (account, index) =>
        sessions
          .filter((session) => session.account === index)
          .reduce((sum, { model }) => sum + sessionWeight(model), 0) / sizeOf(account),
    );
    const total = sessions.reduce((sum, { model }) => sum + sessionWeight(model), 0);
    const size = accounts.reduce((sum, account) => sum + sizeOf(account), 0);
    if (now >= START && total >= 10)
      crowding = Math.max(crowding, Math.max(...hourly) / (total / size));
  }
  return {
    cut,
    midway,
    blockedHours: blocked,
    wasted,
    wastedShare: expired === 0 ? 0 : (100 * wasted) / expired,
    started: accounts.map(({ started }) => started),
    crowding,
    picks: went,
  };
}

/** Lower is better: work not done first, then sessions stopped, then quota left to expire. */
const cost = ({ blockedHours, cut, wasted }: SimulatedResult) => blockedHours + cut + wasted / 20;

/**
 * About the best the day allows to someone who knows every session's length and use, every
 * start still to come and every reset: the best of the real picks, improved by moving
 * sessions between accounts until nothing helps for a while.
 */
export function idealDay(day: SimulatedDay, tries = 400): SimulatedResult {
  const pinned = [...day.starts].sort((a, b) => a.at - b.at).map((start) => start.pinned);
  const known = [
    ...(["readings", "load"] as const).map((picks) => simulateDay(day, picks)),
    ...day.accounts.map((_, account) =>
      simulateDay(
        day,
        pinned.map((pin) => pin ?? account),
      ),
    ),
    simulateDay(
      day,
      pinned.map((pin, index) => pin ?? index % day.accounts.length),
    ),
  ];
  let best = known.reduce((left, right) => (cost(right) < cost(left) ? right : left));
  let state = 11;
  const roll = (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
  for (let attempt = 0; attempt < tries && cost(best) > 0 && best.picks.length > 0; attempt++) {
    const next = [...best.picks];
    // A run of sessions at a time, down to one: storms start in a row.
    for (let left = 1 + roll(roll(2) === 0 ? 3 : 12); left > 0; left--) {
      const moved = roll(next.length);
      next[moved] = pinned[moved] ?? roll(day.accounts.length);
    }
    const played = simulateDay(day, next);
    if (cost(played) <= cost(best)) best = played;
  }
  return best;
}
