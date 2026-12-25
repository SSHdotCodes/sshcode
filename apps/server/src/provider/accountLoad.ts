/**
 * What is running on each of the user's accounts and what that costs its limits
 * (`ServerProvider.accountLoad`), so a new session is not sent by a reading that is minutes
 * old to the account thirty others just started on.
 *
 * The measured pace (`recentPercentPerHour`, the one `usage_limits` reports) is the base: it
 * covers every computer on the account. It looks back about an hour, so work that started or
 * stopped since is added or taken off, at what one session on that account usually uses.
 *
 * @module accountLoad
 */
import {
  failureModels,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountLoad,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { sessionWeight, usageWindowsForModel } from "@t3tools/shared/accountBalance";
import { knownPlan, planAllowance } from "@t3tools/shared/subscriptionPlans";
import { isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How far back the measured pace looks (`usageLimitHistory` prefers a span near an hour). */
const PACE_LOOKS_BACK_MS = HOUR;
const KEPT_MS = 2 * HOUR;
/** A pick whose run has not shown up by now never started. */
const STARTING_FOR_MS = 2 * MINUTE;
/** An overload or a failing provider usually passes in minutes. */
const FAILING_FOR_MS = 3 * MINUTE;
/** A refusal over a limit that names no reset. Each one that follows holds twice as long. */
const LIMIT_FOR_MS = 5 * MINUTE;
const LIMIT_FOR_AT_MOST_MS = HOUR;
/** A new session an account over its limit has not turned away by now shows it works again. */
const TRIAL_MS = 3 * MINUTE;
/** What an account's sessions used counts half as much after this long. */
const LEARNED_HALF_LIFE_HOURS = 6;
/** How much measuring (sessions squared, times hours) outweighs the plan's usual figure. */
const USUAL_COUNTS_AS = 5;

export interface AccountRun {
  readonly runId: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}

/** What the sessions of an account were seen to use of one of its limits. */
export interface LearnedCost {
  readonly readAt: number;
  readonly points: number;
  readonly units: number;
}
/** By account, then by limit. */
export type LearnedCosts = Readonly<Record<string, Readonly<Record<string, LearnedCost>>>>;

/** Sessions by model. */
type Counts = ReadonlyMap<string, number>;
const NONE: Counts = new Map();
/** The counts from each moment they changed, oldest first. */
type History = ReadonlyArray<{ readonly at: number; readonly counts: Counts }>;

interface Account {
  /** Working or about to. */
  history: History;
  readonly learned: Map<string, LearnedCost>;
  /** When the last failure looked at happened: the snapshot shows it until something works. */
  failedAt: number;
  refused:
    | (NonNullable<ServerProviderAccountLoad["refused"]> & {
        readonly at: number;
        /** The provider named the end: the limit's reset. */
        readonly named: boolean;
      })
    | null;
  /**
   * It refused over a limit and nothing new has worked since. Its reading can show room all
   * along, so once the hold ends one session goes first, and others only when that one works.
   */
  doubt: {
    readonly refusals: number;
    readonly modelIds: ReadonlyArray<string> | undefined;
    readonly triedAt: number | null;
  } | null;
}

/** Points an hour one ordinary session uses of a limit until this account's own are known. */
export function usualSessionPercentPerHour(
  provider: ServerProvider,
  window: Pick<ServerProviderUsageWindow, "kind" | "windowDurationMins">,
): number {
  const minutes =
    window.windowDurationMins ??
    { session: 300, weekly: 10_080, monthly: 43_200, other: 10_080 }[window.kind];
  // On a 20x plan. A five-hour allowance is about an eighth of a week's.
  const onLargest = minutes <= 360 ? 4 : minutes <= 1_440 ? 1.5 : minutes <= 10_080 ? 0.5 : 0.12;
  const clues = {
    driver: provider.driver,
    ...(provider.auth.label === undefined ? {} : { planLabel: provider.auth.label }),
    ...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
    windowIds: provider.usageLimits?.windows.map(({ id }) => id) ?? [],
  };
  const price = knownPlan(clues)?.monthlyUsd;
  const allowance = planAllowance(clues) ?? (price === undefined ? 10 : price / 10);
  return (onLargest * 20) / allowance;
}

const measuredPace = (window: ServerProviderUsageWindow): number | undefined =>
  window.recentUsageFlat === true ? 0 : window.recentPercentPerHour;

/** Sessions that use this limit, each by the weight of its model. */
function unitsOn(provider: ServerProvider, windowId: string): (counts: Counts) => number {
  const uses = new Map<string, boolean>();
  return (counts) => {
    let units = 0;
    for (const [model, sessions] of counts) {
      let counted = uses.get(model);
      if (counted === undefined) {
        counted = usageWindowsForModel(provider, model).some(({ id }) => id === windowId);
        uses.set(model, counted);
      }
      if (counted) units += sessions * sessionWeight(model);
    }
    return units;
  };
}

const sameCounts = (left: Counts, right: Counts) =>
  left === right ||
  (left.size === right.size &&
    [...left].every(([model, sessions]) => right.get(model) === sessions));

function withCounts(history: History, counts: Counts, now: number): History {
  if (sameCounts(history.at(-1)!.counts, counts)) return history;
  const kept = history.findLastIndex((entry) => entry.at <= now - KEPT_MS);
  return [...history.slice(Math.max(0, kept)), { at: now, counts }];
}

/** Units working on average over the hour the pace of a reading covers; null when not seen. */
function averageUnits(
  history: History,
  units: (counts: Counts) => number,
  readAt: number,
): number | null {
  let sum = 0;
  let seen = 0;
  history.forEach(({ at, counts }, index) => {
    const start = Math.max(readAt - PACE_LOOKS_BACK_MS, at);
    const end = Math.min(readAt, history[index + 1]?.at ?? readAt);
    if (!(end > start)) return;
    sum += units(counts) * (end - start);
    seen += end - start;
  });
  return seen > 0 ? sum / seen : null;
}

/** `learned` is what an earlier start of the server kept of `learnedCosts`. */
export function makeAccountLoadTracker(startedAt: number, learned: LearnedCosts = {}) {
  const accounts = new Map<ProviderInstanceId, Account>();
  let live: ReadonlyMap<string, AccountRun> = new Map();
  let starting: ReadonlyArray<Omit<AccountRun, "runId"> & { readonly at: number }> = [];

  const accountOf = (instanceId: ProviderInstanceId): Account => {
    let account = accounts.get(instanceId);
    if (account === undefined) {
      account = {
        history: [{ at: startedAt, counts: NONE }],
        learned: new Map(Object.entries(learned[instanceId] ?? {})),
        failedAt: 0,
        refused: null,
        doubt: null,
      };
      accounts.set(instanceId, account);
    }
    return account;
  };

  const recount = (now: number) => {
    starting = starting.filter((start) => now - start.at < STARTING_FOR_MS);
    const working = new Map<ProviderInstanceId, Map<string, number>>();
    for (const { instanceId, model } of [...live.values(), ...starting]) {
      const counts = working.get(instanceId) ?? new Map<string, number>();
      counts.set(model, (counts.get(model) ?? 0) + 1);
      working.set(instanceId, counts);
    }
    for (const instanceId of new Set([...accounts.keys(), ...working.keys()])) {
      const account = accountOf(instanceId);
      account.history = withCounts(account.history, working.get(instanceId) ?? NONE, now);
    }
  };

  /** Points an hour one ordinary session uses of this limit, by what this account's did. */
  const sessionPercentPerHour = (
    provider: ServerProvider,
    window: ServerProviderUsageWindow,
  ): number => {
    const usual = usualSessionPercentPerHour(provider, window);
    const seen = accountOf(provider.instanceId).learned.get(window.id);
    const measured =
      ((seen?.points ?? 0) + usual * USUAL_COUNTS_AS) / ((seen?.units ?? 0) + USUAL_COUNTS_AS);
    // Use nobody counted (another computer, the provider's own app) is in the pace too and would
    // make few sessions here look huge.
    return Math.min(usual * 4, Math.max(usual / 5, measured));
  };

  const learn = (provider: ServerProvider) => {
    const limits = provider.usageLimits;
    const readAt = Date.parse(limits?.checkedAt ?? "");
    if (!limits || limits.unavailable || limits.refreshing || !Number.isFinite(readAt)) return;
    const account = accountOf(provider.instanceId);
    for (const window of limits.windows) {
      const before = account.learned.get(window.id);
      if (before !== undefined && readAt <= before.readAt) continue;
      const pace = measuredPace(window);
      const unitsOf = unitsOn(provider, window.id);
      const units = averageUnits(account.history, unitsOf, readAt) ?? 0;
      const hours = Math.min(1, (readAt - (before?.readAt ?? readAt - 5 * MINUTE)) / HOUR);
      const kept = 0.5 ** (hours / LEARNED_HALF_LIFE_HOURS);
      const measured = pace === undefined ? 0 : hours;
      // Least squares through zero: an hour with twenty agents says far more than one with one.
      account.learned.set(window.id, {
        readAt,
        points: (before?.points ?? 0) * kept + (pace ?? 0) * units * measured,
        units: (before?.units ?? 0) * kept + units * units * measured,
      });
    }
  };

  const holdOf = (refusals: number) =>
    Math.min(LIMIT_FOR_AT_MOST_MS, LIMIT_FOR_MS * 2 ** (refusals - 1));

  /** The refusal new sessions should know of: one that holds, or a first try still under way. */
  const refusalNow = (account: Account, now: number): ServerProviderAccountLoad["refused"] => {
    const { refused, doubt } = account;
    if (refused !== null && Date.parse(refused.until) > now)
      return {
        kind: refused.kind,
        until: refused.until,
        ...(refused.modelIds === undefined ? {} : { modelIds: refused.modelIds }),
      };
    if (doubt === null || doubt.triedAt === null || now >= doubt.triedAt + TRIAL_MS)
      return undefined;
    return {
      kind: "limit",
      until: DateTime.formatIso(DateTime.makeUnsafe(doubt.triedAt + TRIAL_MS)),
      ...(doubt.modelIds === undefined ? {} : { modelIds: doubt.modelIds }),
    };
  };

  const noteRefusal = (provider: ServerProvider, now: number): boolean => {
    const account = accountOf(provider.instanceId);
    const failure = provider.recentFailure;
    const at = Date.parse(failure?.occurredAt ?? "");
    if (failure !== undefined && at > account.failedAt) {
      account.failedAt = at;
      const kind =
        failure.kind === "usage_limit"
          ? "limit"
          : failure.kind === "authentication_error"
            ? "sign-in"
            : failure.kind === "provider_error"
              ? "failing"
              : null;
      const models = failureModels(failure);
      const before = account.refused;
      const held = before?.kind === "limit" && Date.parse(before.until) > at;
      const refusals =
        kind === "limit" && !held
          ? (account.doubt?.refusals ?? 0) + 1
          : (account.doubt?.refusals ?? 1);
      const reset = Date.parse(failure.resetAt ?? "");
      const named = kind === "limit" && reset > at;
      const until = named ? reset : at + (kind === "limit" ? holdOf(refusals) : FAILING_FOR_MS);
      // Trouble that passes in minutes must not end a limit that lasts for hours.
      const lasts = until > now && !(until < Date.parse(before?.until ?? ""));
      if (kind !== null && lasts) {
        account.refused = {
          kind,
          at,
          named,
          until: DateTime.formatIso(DateTime.makeUnsafe(until)),
          ...(models === undefined ? {} : { modelIds: models }),
        };
        if (kind === "limit")
          account.doubt = { refusals, modelIds: failure.modelIds, triedAt: null };
        // A burst of the same refusal says nothing new.
        return before?.kind !== kind || until - Date.parse(before.until) >= MINUTE;
      }
    }
    if (account.refused === null) {
      if (account.doubt?.triedAt == null || now < account.doubt.triedAt + TRIAL_MS) return false;
      account.doubt = null;
      return true;
    }
    const { kind, named, until, at: refusedAt } = account.refused;
    const ended = Date.parse(until) <= now;
    const refusals = account.doubt?.refusals ?? 1;
    // A reading taken after a limit refused work knows better than the refusal, unless the
    // account refused again after such a reading: then it has to wait that out first.
    const readAt = Date.parse(provider.usageLimits?.checkedAt ?? "");
    const readSince =
      kind === "limit" &&
      failure === undefined &&
      provider.usageLimits?.unavailable === undefined &&
      readAt > refusedAt &&
      (refusals === 1 || now >= refusedAt + holdOf(refusals));
    if (!readSince && !ended) return false;
    // Past the reset the allowance is new. A reading that shows the limit used up explains the
    // refusal, and will show the reset too. Neither leaves anything in doubt.
    if ((ended && named) || (readSince && provider.usageLimits?.windows.some(isUsageWindowLimited)))
      account.doubt = null;
    account.refused = null;
    return true;
  };

  /** A session just went to this account: the one an account that refused gets as a try. */
  const tried = (instanceId: ProviderInstanceId, model: string, now: number) => {
    const account = accountOf(instanceId);
    const { doubt } = account;
    if (
      doubt?.triedAt === null &&
      refusalNow(account, now) === undefined &&
      doubt.modelIds?.includes(model) !== false
    )
      account.doubt = { ...doubt, triedAt: now };
  };

  const loadOf = (provider: ServerProvider, now: number): ServerProviderAccountLoad | undefined => {
    const account = accountOf(provider.instanceId);
    const { history } = account;
    const { counts } = history.at(-1)!;
    const readAt = Date.parse(provider.usageLimits?.checkedAt ?? "");
    const windows = (provider.usageLimits?.windows ?? []).flatMap((window) => {
      if (window.informational) return [];
      const unitsOf = unitsOn(provider, window.id);
      const units = unitsOf(counts);
      const pace = measuredPace(window);
      // Nothing measured and nothing running: the reading alone decides.
      if (pace === undefined && units === 0) return [];
      const session = sessionPercentPerHour(provider, window);
      const inPace = pace === undefined ? 0 : (averageUnits(history, unitsOf, readAt) ?? units);
      return [
        {
          id: window.id,
          percentPerHour: Math.max(0, (pace ?? 0) + session * (units - inPace)),
          sessionPercentPerHour: session,
        },
      ];
    });
    let running = 0;
    for (const sessions of counts.values()) running += sessions;
    const refused = refusalNow(account, now);
    if (windows.length === 0 && running === 0 && refused === undefined) return undefined;
    return { running, windows, ...(refused === undefined ? {} : { refused }) };
  };

  return {
    /** Every run working now, as the database has them. */
    running(runs: ReadonlyArray<AccountRun>, now: number) {
      const next = new Map(runs.map((run) => [run.runId, run] as const));
      // A pick is counted from the moment it is made. Its run takes its place here.
      const left = [...starting];
      for (const run of next.values()) {
        if (live.has(run.runId)) continue;
        const picked = left.findIndex(({ instanceId }) => instanceId === run.instanceId);
        if (picked !== -1) left.splice(picked, 1);
      }
      starting = left;
      live = next;
      recount(now);
    },
    /** A session was just sent to this account; its run is not in the database yet. */
    starting(instanceId: ProviderInstanceId, model: string, now: number) {
      starting = [...starting, { instanceId, model, at: now }];
      tried(instanceId, model, now);
      recount(now);
    },
    /** What was measured of each account's sessions, without what is too little to matter. */
    learnedCosts: (): LearnedCosts =>
      Object.fromEntries(
        [...accounts].flatMap(([instanceId, account]) => {
          const costs = [...account.learned].filter(
            ([, { units }]) => units > USUAL_COUNTS_AS / 50,
          );
          return costs.length === 0 ? [] : [[instanceId, Object.fromEntries(costs)]];
        }),
      ),
    /** Learns from new readings and keeps refusals. True when a refusal came or went. */
    observe(providers: ReadonlyArray<ServerProvider>, now: number): boolean {
      let changed = false;
      for (const provider of providers) {
        learn(provider);
        changed = noteRefusal(provider, now) || changed;
      }
      return changed;
    },
    loadOf,
    /** `provider` with what runs on it this moment in place of what was last published. */
    withLoad(provider: ServerProvider, now: number): ServerProvider {
      const accountLoad = loadOf(provider, now);
      const { accountLoad: _published, ...rest } = provider;
      return accountLoad === undefined ? rest : { ...rest, accountLoad };
    },
  };
}

const twoDigits = (value: number) => (value === 0 ? 0 : Number(value.toPrecision(2)));

/** Short enough to read on the wire; nothing decides on more. */
export function roundedAccountLoad(load: ServerProviderAccountLoad): ServerProviderAccountLoad {
  return {
    ...load,
    windows: load.windows.map((window) => ({
      id: window.id,
      percentPerHour: twoDigits(window.percentPerHour),
      sessionPercentPerHour: twoDigits(window.sessionPercentPerHour),
    })),
  };
}

const moved = (before: number, after: number, least: number, share: number) =>
  (before === 0) !== (after === 0) ||
  Math.abs(after - before) >= Math.max(least, share * Math.max(before, after));

/**
 * Whether a client could pick or say something else with `next`. Every change goes to every
 * client with the whole provider list, and with sixty agents some run starts or ends each
 * second.
 */
export function accountLoadMoved(
  published: ServerProviderAccountLoad | undefined,
  next: ServerProviderAccountLoad | undefined,
): boolean {
  if (published === undefined || next === undefined) return published !== next;
  return (
    published.refused?.kind !== next.refused?.kind ||
    published.refused?.until !== next.refused?.until ||
    moved(published.running, next.running, 2, 0.15) ||
    published.windows.length !== next.windows.length ||
    next.windows.some((window) => {
      const before = published.windows.find(({ id }) => id === window.id);
      return (
        before === undefined ||
        moved(before.percentPerHour, window.percentPerHour, 0.3, 0.2) ||
        moved(before.sessionPercentPerHour, window.sessionPercentPerHour, 0.05, 0.25)
      );
    })
  );
}
