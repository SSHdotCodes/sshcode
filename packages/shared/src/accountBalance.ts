/**
 * Which of the user's accounts of one provider a new session starts on.
 *
 * Accounts that share their chats (two Claude plans, two ChatGPT plans) are
 * one provider with more room. A new session goes where quota would otherwise
 * expire unused: each account is scored by how fast it has to be spent to be
 * used up before its reset, weighted by the size of its plan. An account that
 * is out, nearly out, or close to its session limit is passed over while
 * another has room. Sessions that already run are never moved by this: the
 * other account would re-read the whole chat without its cache.
 *
 * A reading is minutes old and says nothing about the agents running now, so
 * where the server sends `accountLoad` what they are expected to use comes off
 * first. Without it (an older server, an account nothing is known about) the
 * reading alone decides.
 *
 * @module accountBalance
 */
import {
  type ProjectId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderAccountLoad,
  type ServerProviderModel,
  type ServerProviderUsageWindow,
  type ServerSettings,
  activeProviderFailure,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { knownPlan, planAllowance } from "./subscriptionPlans.ts";
import {
  type LimitPresentations,
  everyModel,
  isUsageWindowLimited,
  limitPool,
  olderReadingAt,
} from "./usageLimits.ts";

const HOUR = 3_600_000;
const WEEK_MINUTES = 7 * 24 * 60;
/** Under this share of a weekly or monthly limit left, a new session is likely to hit it. */
const NEARLY_OUT_PERCENT = 5;
/** Under this share of a session limit left, a new session is likely to be cut short. */
const SESSION_BUSY_PERCENT = 15;
/** A session limit with less than this left starts to count against its account. */
const SESSION_COMFORT_PERCENT = 50;
/** A session limit can stop long work that an account without one would finish. */
const SESSION_LIMIT_HANDICAP = 0.85;
/** Scores this close are a tie, and the account that was asked for keeps the session. */
const TIE = 0.1;
/** A usage limit that names no reset is tried again after this long. */
const LIMIT_RECHECK_MS = 5 * 60_000;
/** Work running now is taken to go on for up to this long. */
const WORK_GOES_ON_HOURS = 3;
/** An account that would run out sooner than this cuts long work started on it now. */
const MUST_LAST_HOURS = 1.5;
/** Ranks accounts with nothing free by how long they last, below every account with something. */
const NOTHING_FREE = 1e-6;
/** Past this age, a reading that still looks open must not outrank a fresh reading with room. */
const STALE_READING_MS = 20 * 60_000;
/** A five-hour session allowance is roughly an eighth of a weekly allowance (4%/h vs 0.5%/h). */
const SESSION_TO_WEEKLY_RATIO = 8;

export type AccountState = "open" | "unknown" | "tight" | "out";

export interface AccountLimit {
  readonly label: string;
  readonly remainingPercent: number;
  readonly resetsAt?: string;
}

/** Where one account stands for a model right now. */
export interface AccountStanding {
  readonly instanceId: string;
  /**
   * `open` has room; `unknown` reports no limits; `tight` is nearly out or
   * close to its session limit; `out` is at a limit or cannot run.
   */
  readonly state: AccountState;
  /** Plan share that must be spent per hour to use the plan up before its reset, by plan size. */
  readonly spare: number;
  /** Its weekly or monthly limit with the least left: the room the account has. */
  readonly limit: AccountLimit | null;
  /**
   * The limit that makes it `tight` or `out`: the one that crossed its threshold, which can
   * be its session limit while a longer limit has less left. Null for an account that is
   * `out` over a refusal no reading shows.
   */
  readonly blockedBy: AccountLimit | null;
  /**
   * Why it turns work away right now, when it does: a limit it ran into that its reading
   * does not show yet, or trouble with the account itself.
   */
  readonly refusal: "limit" | "sign-in" | "key" | "billing" | "plan" | null;
  /** What is left of its session limit; null when the account has none. */
  readonly sessionRemainingPercent: number | null;
  /**
   * The limit that sets `spare`: what is left of it by plan size, and the hours until it
   * resets. Tells an account picked for its sooner reset from one picked for having more.
   */
  readonly pace: { readonly left: number; readonly hours: number } | null;
  /** What the work running on it changes. Absent when its server sends no load. */
  readonly load?: AccountStandingLoad;
}

export interface AccountStandingLoad {
  /** Chats and subagents working on it now. */
  readonly running: number;
  /** Where the account would stand by its reading alone. */
  readonly atRest: { readonly state: AccountState; readonly spare: number };
  /** Hours until a limit is used up, when that is too soon for new work and before its reset. */
  readonly runsOutInHours: number | null;
  /** It turned work away moments ago. */
  readonly refused: NonNullable<ServerProviderAccountLoad["refused"]>["kind"] | null;
}

export interface AccountPick {
  /** The account the new session starts on. */
  readonly instanceId: string;
  /** The account it would have started on. */
  readonly askedInstanceId: string;
  /** Standings for eligible accounts. */
  readonly standings: ReadonlyArray<AccountStanding>;
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

const modelsBySlugCache = new WeakMap<
  ReadonlyArray<ServerProviderModel>,
  ReadonlyMap<string, ServerProviderModel>
>();

function modelsBySlug(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyMap<string, ServerProviderModel> {
  const cached = modelsBySlugCache.get(models);
  if (cached !== undefined) return cached;
  const index = new Map<string, ServerProviderModel>();
  for (const model of models) {
    const slug = model.slug;
    if (!index.has(slug)) index.set(slug, model);
  }
  modelsBySlugCache.set(models, index);
  return index;
}

interface ProvidersIndex {
  readonly byId: ReadonlyMap<string, ServerProvider>;
  readonly byDriver: ReadonlyMap<string, ReadonlyArray<ServerProvider>>;
}

const providersIndexCache = new WeakMap<ReadonlyArray<ServerProvider>, ProvidersIndex>();

function providersIndex(providers: ReadonlyArray<ServerProvider>): ProvidersIndex {
  const cached = providersIndexCache.get(providers);
  if (cached !== undefined) return cached;
  const byId = new Map<string, ServerProvider>();
  const byDriver = new Map<string, Array<ServerProvider>>();
  for (const provider of providers) {
    if (!byId.has(provider.instanceId)) byId.set(provider.instanceId, provider);
    const list = byDriver.get(provider.driver);
    if (list) list.push(provider);
    else byDriver.set(provider.driver, [provider]);
  }
  const index: ProvidersIndex = { byId, byDriver };
  providersIndexCache.set(providers, index);
  return index;
}

/** A selection can come from a saved chat or from a model-only catalog row. */
export interface AccountSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
}

const WINDOW_NAME = /^(?:weekly|daily|monthly|session|\d+-hour)$/i;
const wordTokens = (value: string) =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * The limits that count against `model` on this account: its own and the ones for every model.
 * A reading retained after a failed check still counts,
 * as it does on the rings: weekly limits barely move in an hour, and "none" would read as room.
 */
export function usageWindowsForModel(
  provider: ServerProvider,
  model: string,
): ReadonlyArray<ServerProviderUsageWindow> {
  const limits = provider.usageLimits;
  if (!limits || (limits.unavailable && olderReadingAt(limits) === null)) return [];
  const rawName = modelsBySlug(provider.models).get(model)?.name ?? "";
  const slug = normalize(model);
  const name = normalize(rawName);
  const slugTokens = wordTokens(model);
  const nameTokens = wordTokens(rawName);
  return limits.windows.filter((window) => {
    if (window.informational) return false;
    // The models a limit names come before anything its label suggests. An empty list on a
    // label without a scope is an account-wide limit that names nobody, and still counts.
    const scopeIndex = window.label.lastIndexOf(" · ");
    if (window.modelIds !== undefined && (window.modelIds.length > 0 || scopeIndex !== -1)) {
      return window.modelIds.includes(model);
    }
    if (window.providerIds !== undefined && window.providerIds.length > 0) {
      return window.providerIds.some((id) => model.startsWith(`${id}/`));
    }
    const pool = limitPool(window.id);
    if (pool !== undefined) return pool(model);
    if (scopeIndex === -1) return true;
    // "Weekly · Fable" names the models last, Google's "Gemini · Weekly" first.
    const last = window.label.slice(scopeIndex + 3);
    const scopes = WINDOW_NAME.test(last)
      ? window.label
          .slice(0, scopeIndex)
          .split("&")
          .map(normalize)
          .filter((scope) => scope.length >= 2)
      : [normalize(last)];
    return scopes.some((scope) => {
      if (scope.length === 0) return false;
      // Short two-character scopes ("Go · Weekly", "M4 · Weekly") match whole tokens so
      // "go" matches "opencode-go/..." without matching "google".
      if (scope.length === 2) {
        return slugTokens.includes(scope) || nameTokens.includes(scope);
      }
      return slug.includes(scope) || name.includes(scope);
    });
  });
}

/** A limit on some models only, such as "Weekly · Fable"; the account's other models still work. */
export function isScopedLimitWindow(window: ServerProviderUsageWindow): boolean {
  if ((window.modelIds?.length ?? 0) > 0 || (window.providerIds?.length ?? 0) > 0) return true;
  const pool = limitPool(window.id);
  return pool === undefined ? window.label.includes(" · ") : pool !== everyModel;
}

/**
 * Models covered by a rejected usage window. Without an explicit window, only
 * infer a scope when the failed model's own window is full and global ones have room.
 * Unknown windows and account-wide limits remain account-wide, except that a refusal
 * the provider pinned on the model (`modelScoped`) takes that model's own rows on the
 * panel, however full they read: the panel can lag the refusal by a reading.
 */
export function usageLimitModelIds(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
  windowIds?: ReadonlyArray<string>,
  modelScoped = false,
): ReadonlyArray<string> | undefined {
  if (!provider.usageLimits || provider.usageLimits.unavailable) return undefined;
  const windows = provider.usageLimits.windows.filter((window) => !window.informational);
  const isScoped = isScopedLimitWindow;
  const limited = (window: ServerProviderUsageWindow) =>
    isUsageWindowLimited(afterReset(window, now));
  let rejected: ReadonlyArray<ServerProviderUsageWindow>;
  if (windowIds !== undefined && windowIds.length > 0) {
    rejected = windows.filter((window) => windowIds.includes(window.id));
    if (windowIds.some((id) => !rejected.some((window) => window.id === id))) {
      if (!modelScoped || model === undefined) return undefined;
      rejected = usageWindowsForModel(provider, model).filter(isScoped);
    }
  } else {
    const global = windows.filter((window) => !isScoped(window));
    if (model === undefined || global.some(limited)) return undefined;
    rejected = usageWindowsForModel(provider, model).filter(limited);
  }
  if (rejected.length === 0 || rejected.some((window) => !isScoped(window))) return undefined;
  const models = new Set<string>(modelScoped && model !== undefined ? [model] : []);
  for (const window of rejected) {
    const covered =
      window.modelIds ??
      provider.models
        .filter((entry) =>
          usageWindowsForModel(provider, entry.slug).some((w) => w.id === window.id),
        )
        .map((entry) => entry.slug);
    if (covered.length === 0) return undefined;
    for (const id of covered) models.add(id);
  }
  return [...models];
}

const isSessionWindow = (window: ServerProviderUsageWindow) =>
  window.kind === "session" ||
  (window.windowDurationMins !== undefined && window.windowDurationMins <= 24 * 60);

const percentLeft = (window: ServerProviderUsageWindow) => {
  if (isUsageWindowLimited(window)) return 0;
  const left = 100 - Math.max(0, Math.min(100, window.usedPercent));
  // A window the provider still allows requests on is not out, whatever its rounded figure says.
  return left === 0 ? 0.5 : left;
};

/**
 * A reading from before the window's reset describes the last period: once
 * the reset time has passed the allowance is whole again, whatever the stale
 * figure says, and the next reset is one window further on.
 */
export function afterReset(
  window: ServerProviderUsageWindow,
  now: number,
): ServerProviderUsageWindow {
  const at = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  if (!Number.isFinite(at) || at > now) return window;
  const { resetsAt: _passed, limited: _stale, ...rest } = window;
  const length = (window.windowDurationMins ?? 0) * 60_000;
  // Several periods can pass on a machine that slept.
  const next = length > 0 ? at + (Math.floor((now - at) / length) + 1) * length : null;
  return {
    ...rest,
    usedPercent: 0,
    ...(next === null ? {} : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(next)) }),
  };
}

function knownResetHours(window: ServerProviderUsageWindow, now: number): number | null {
  const at = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  return Number.isFinite(at) && at > now ? Math.max(1, (at - now) / HOUR) : null;
}

function hoursToReset(window: ServerProviderUsageWindow, now: number): number {
  const known = knownResetHours(window, now);
  if (known !== null) return known;
  // No reset to go by: take the window as half over.
  return Math.max(1, (window.windowDurationMins ?? WEEK_MINUTES) / 120);
}

/** Why the account cannot take work now: a limit it ran into, or trouble with the account itself. */
function refusalOf(
  provider: ServerProvider,
  model: string,
  now: number,
): AccountStanding["refusal"] {
  const failure = activeProviderFailure(provider, now, model);
  if (failure) {
    if (failure.kind === "usage_limit") {
      return failure.resetAt !== undefined ||
        Date.parse(failure.occurredAt) + LIMIT_RECHECK_MS > now
        ? "limit"
        : null;
    }
    if (failure.kind === "authentication_error") return failure.keyRefused ? "key" : "sign-in";
    if (failure.kind === "billing_error") return "billing";
    if (failure.kind === "subscription_error") return "plan";
  }
  return provider.auth.status === "unauthenticated" ? "sign-in" : null;
}

/**
 * Where one account stands for `model` on its own, outside any pool of the user's accounts:
 * a plan that also runs other makers' models (Google AI beside Claude Code) still shows what
 * it has left. By its reading alone: running agents spread work over accounts of one
 * provider, and are no reason to leave for another harness.
 */
export function accountStandingForModel(
  provider: ServerProvider,
  model: string,
  now: number,
): AccountStanding {
  return standingDetailsOf(withoutLoad(provider), model, 1, now).standing;
}

function withoutLoad(provider: ServerProvider): ServerProvider {
  if (provider.accountLoad === undefined) return provider;
  const { accountLoad: _load, ...atRest } = provider;
  return atRest;
}

const restingProvidersCache = new WeakMap<
  ReadonlyArray<ServerProvider>,
  ReadonlyArray<ServerProvider>
>();

/** The same list without any load. Kept per list, so its index is built once like any other. */
function restingProviders(providers: ReadonlyArray<ServerProvider>): ReadonlyArray<ServerProvider> {
  if (providers.every((provider) => provider.accountLoad === undefined)) return providers;
  let resting = restingProvidersCache.get(providers);
  if (resting === undefined) {
    resting = providers.map(withoutLoad);
    restingProvidersCache.set(providers, resting);
  }
  return resting;
}

/**
 * How fast a session of `model` uses a plan next to an ordinary one (Opus, Astra, Gemini
 * Pro), from the makers' list prices: Fable costs twice Opus, Haiku a fifth.
 */
export function sessionWeight(model: string): number {
  const slug = model.toLowerCase();
  if (/fable/.test(slug)) return 2;
  if (/haiku|mini|nano|flash|lite/.test(slug)) return 0.2;
  return /sonnet/.test(slug) ? 0.6 : 1;
}

/** One limit with the work running on the account taken off, or null when no load is known for it. */
function limitUnderLoad(
  provider: ServerProvider,
  window: ServerProviderUsageWindow,
  weight: number,
  now: number,
): {
  /** Percent still unused once the running work has gone on for a while. Zero or less: none. */
  readonly free: number;
  /** Hours the limit lasts with the running work and one more session. */
  readonly lasts: number;
  /** It is used up before its reset, too soon to start long work on. */
  readonly runsOut: boolean;
} | null {
  const load = provider.accountLoad?.windows.find((entry) => entry.id === window.id);
  if (load === undefined) return null;
  const at = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  const resetHours = at > now ? (at - now) / HOUR : hoursToReset(window, now);
  const left = percentLeft(window);
  const rate = load.percentPerHour + load.sessionPercentPerHour * weight;
  const lasts = rate > 0 ? left / rate : Number.POSITIVE_INFINITY;
  return {
    free: left - load.percentPerHour * Math.min(resetHours, WORK_GOES_ON_HOURS),
    lasts,
    runsOut: lasts < MUST_LAST_HOURS && lasts < resetHours,
  };
}

/**
 * Percent of a limit that is left over once the work running on the account has gone on for
 * a while, or null when its load is not known. What the router's pace score calls spare
 * must be spare here too.
 */
export function percentFreeUnderLoad(
  provider: ServerProvider,
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  return limitUnderLoad(provider, afterReset(window, now), 0, now)?.free ?? null;
}

function isStaleReading(provider: ServerProvider, now: number): boolean {
  const limits = provider.usageLimits;
  if (!limits) return false;
  if (olderReadingAt(limits) !== null) return true;
  const checkedAt = Date.parse(limits.checkedAt);
  return Number.isFinite(checkedAt) && now - checkedAt > STALE_READING_MS;
}

function standingDetailsOf(
  provider: ServerProvider,
  model: string,
  planSize: number,
  now: number,
  poolHasSession = false,
): {
  readonly standing: AccountStanding;
  readonly resetHours: number | null;
} {
  const windows = usageWindowsForModel(provider, model).map((window) => afterReset(window, now));
  const weight = sessionWeight(model);
  const loads = new Map(
    windows.map((window) => [window, limitUnderLoad(provider, window, weight, now)]),
  );
  const sessions = windows.filter(isSessionWindow);
  const long = windows.filter((window) => !isSessionWindow(window));
  // When a stale/failed reading dropped its expired session window while peers still have one,
  // estimate session pressure from weekly load so a burst cannot pile onto the stale account.
  let syntheticSessionLasts: number | null = null;
  if (
    poolHasSession &&
    sessions.length === 0 &&
    isStaleReading(provider, now) &&
    provider.accountLoad !== undefined
  ) {
    for (const window of long) {
      const entry = provider.accountLoad.windows.find((candidate) => candidate.id === window.id);
      if (entry === undefined) continue;
      const sessionRate =
        (entry.percentPerHour + entry.sessionPercentPerHour * weight) * SESSION_TO_WEEKLY_RATIO;
      if (sessionRate <= 0) continue;
      const lasts = 100 / sessionRate;
      if (syntheticSessionLasts === null || lasts < syntheticSessionLasts) {
        syntheticSessionLasts = lasts;
      }
    }
  }
  // An account with nothing but a session limit is paced by that one.
  const paced = long.length > 0 ? long : sessions;
  let tightest: ServerProviderUsageWindow | null = null;
  let shortSession: ServerProviderUsageWindow | null = null;
  for (const window of windows) {
    if (tightest === null || percentLeft(window) < percentLeft(tightest)) tightest = window;
    if (
      isSessionWindow(window) &&
      (shortSession === null || percentLeft(window) < percentLeft(shortSession))
    )
      shortSession = window;
  }
  const session = shortSession === null ? null : percentLeft(shortSession);
  let spare = paced.length === 0 ? 0 : Number.POSITIVE_INFINITY;
  let pace: AccountStanding["pace"] = null;
  let pacedWindow: ServerProviderUsageWindow | null = null;
  let leastPaced: ServerProviderUsageWindow | null = null;
  for (const window of windows) {
    const load = loads.get(window) ?? null;
    const isPaced = paced.includes(window);
    // Beside a longer limit, a session limit sets the pace only where its own load is known.
    if (!isPaced && load === null) continue;
    const left = (load?.free ?? percentLeft(window)) * planSize;
    const hours = hoursToReset(window, now);
    const share = left > 0 || load === null ? left / hours : NOTHING_FREE * load.lasts;
    if (share < spare) {
      spare = share;
      pace = { left: Math.max(0, left), hours };
      pacedWindow = window;
    }
    if (isPaced && (leastPaced === null || percentLeft(window) < percentLeft(leastPaced)))
      leastPaced = window;
  }
  if (syntheticSessionLasts !== null && syntheticSessionLasts < MUST_LAST_HOURS) {
    spare = Math.min(spare, NOTHING_FREE * syntheticSessionLasts);
  }
  // Beside a longer limit the session limit only holds the account back; alone it is the pace.
  if (session !== null && long.length > 0 && !loads.get(shortSession!)) {
    spare *= SESSION_LIMIT_HANDICAP * Math.min(1, session / SESSION_COMFORT_PERCENT);
  }

  const refusal = refusalOf(provider, model, now);
  const empty = tightest !== null && percentLeft(tightest) === 0;
  const nearlyOut = leastPaced !== null && percentLeft(leastPaced) < NEARLY_OUT_PERCENT;
  const byReading: AccountState =
    refusal !== null || empty
      ? "out"
      : leastPaced === null
        ? "unknown"
        : nearlyOut || (session !== null && session < SESSION_BUSY_PERCENT)
          ? "tight"
          : "open";
  const load = standingLoadOf(provider, model, planSize, now, loads, syntheticSessionLasts);
  const strained = load !== undefined && (load.runsOutInHours !== null || load.refused !== null);
  const state = strained && (byReading === "open" || byReading === "unknown") ? "tight" : byReading;
  // The limit that set the state, not the one with the least left: 12% of a session limit
  // holds an account back while 9% of its weekly limit would not.
  const blocking =
    state === "out"
      ? empty
        ? tightest
        : null
      : byReading === "tight"
        ? nearlyOut
          ? leastPaced
          : shortSession
        : null;
  return {
    standing: {
      instanceId: provider.instanceId,
      state,
      spare,
      limit: limitOf(leastPaced),
      blockedBy: limitOf(blocking),
      refusal,
      sessionRemainingPercent: session,
      pace,
      ...(load === undefined ? {} : { load }),
    },
    resetHours: pacedWindow === null ? null : knownResetHours(pacedWindow, now),
  };
}

function standingLoadOf(
  provider: ServerProvider,
  model: string,
  planSize: number,
  now: number,
  loads: ReadonlyMap<ServerProviderUsageWindow, ReturnType<typeof limitUnderLoad>>,
  syntheticSessionLasts: number | null = null,
): AccountStandingLoad | undefined {
  const load = provider.accountLoad;
  if (load === undefined) return undefined;
  let runsOutInHours: number | null =
    syntheticSessionLasts !== null && syntheticSessionLasts < MUST_LAST_HOURS
      ? syntheticSessionLasts
      : null;
  for (const window of loads.values()) {
    if (window?.runsOut && (runsOutInHours === null || window.lasts < runsOutInHours))
      runsOutInHours = window.lasts;
  }
  const { refused } = load;
  const { state, spare } = standingDetailsOf(withoutLoad(provider), model, planSize, now).standing;
  return {
    running: load.running,
    atRest: { state, spare },
    runsOutInHours,
    refused:
      refused !== undefined &&
      Date.parse(refused.until) > now &&
      refused.modelIds?.includes(model) !== false
        ? refused.kind
        : null,
  };
}

function limitOf(window: ServerProviderUsageWindow | null): AccountLimit | null {
  if (window === null) return null;
  const left = percentLeft(window);
  return {
    label: window.label,
    remainingPercent: left < 1 ? left : Math.round(left),
    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
  };
}

/** Two accounts with resets this close are treated as resetting together on a near-tie. */
const RESET_TIE_HOURS = 6;
const naturalCollator = new Intl.Collator("en-US", { numeric: true, sensitivity: "base" });

const isPerInstanceContinuation = (provider: ServerProvider) =>
  provider.continuation?.groupKey === `${provider.driver}:instance:${provider.instanceId}`;

/**
 * Whether `candidate` can share new sessions with `asked`. Drivers that share a home
 * folder (Claude, Codex, Grok) pool only within the same continuation group so separate
 * homes stay isolated; drivers whose continuation is strictly per-instance (Antigravity:
 * Google Ultra and Google Pro) still pool for new sessions while keeping continuation
 * separate for running chats. ACP registry agents stay apart.
 */
function sharesAccountPool(
  asked: ServerProvider,
  candidate: ServerProvider,
  requireContinuation: boolean,
): boolean {
  if (candidate.driver !== asked.driver) return false;
  const askedGroup = asked.continuation?.groupKey;
  const candidateGroup = candidate.continuation?.groupKey;
  if (askedGroup === undefined || candidateGroup === undefined) return false;
  if (askedGroup === candidateGroup) return true;
  if (requireContinuation) return false;
  return (
    asked.driver !== "acpRegistry" &&
    isPerInstanceContinuation(asked) &&
    isPerInstanceContinuation(candidate)
  );
}

/**
 * The user's accounts of one provider that can run `model` in place of the
 * one asked for. The requested account leads when eligible. Empty without an eligible sibling.
 */
export function accountPool(
  providers: ReadonlyArray<ServerProvider>,
  selection: AccountSelection,
  accepts?: (provider: ServerProvider) => boolean,
  options?: { readonly requireContinuation?: boolean | undefined },
): ReadonlyArray<ServerProvider> {
  const index = providersIndex(providers);
  const asked = index.byId.get(selection.instanceId);
  const group = asked?.continuation?.groupKey;
  if (!asked || group === undefined) return [];
  const driverProviders = index.byDriver.get(asked.driver);
  if (!driverProviders || driverProviders.length < 2) return [];
  const requireContinuation = options?.requireContinuation === true;
  const askedDescriptors = modelsBySlug(asked.models).get(selection.model)?.capabilities
    ?.optionDescriptors;
  const canStart = (provider: ServerProvider) => {
    if (
      !provider.enabled ||
      !provider.installed ||
      !isProviderAvailable(provider) ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.auth.status === "unauthenticated" ||
      accepts?.(provider) === false
    )
      return false;
    const model = modelsBySlug(provider.models).get(selection.model);
    if (!model || model.unavailableReason !== undefined) return false;
    const descriptors = model.capabilities?.optionDescriptors;
    // Whether a catalog offers the choice; undefined when it does not describe the option.
    const offered = (
      catalog: typeof descriptors,
      option: ProviderOptionSelection,
    ): boolean | undefined => {
      const control = catalog?.find((entry) => entry.id === option.id);
      if (control === undefined) return undefined;
      return control.type === "boolean"
        ? typeof option.value === "boolean"
        : control.options.some((choice) => choice.id === option.value);
    };
    return (
      selection.options?.every(
        (option) =>
          // Only a choice an account is known not to offer rules it out. An option neither
          // account describes (an older harness, a setting left from another model) is passed
          // through as before: it must not switch balancing off.
          offered(descriptors, option) ?? offered(askedDescriptors, option) === undefined,
      ) ?? true
    );
  };
  const others = driverProviders.filter(
    (provider) =>
      provider.instanceId !== asked.instanceId &&
      sharesAccountPool(asked, provider, requireContinuation) &&
      canStart(provider),
  );
  if (others.length === 0) return [];
  return canStart(asked) ? [asked, ...others] : others;
}

const STATE_RANK: Record<AccountState, number> = { open: 3, unknown: 2, tight: 1, out: 0 };

/**
 * Each plan's size next to the smallest in the pool: by the allowance its
 * name states ("20x" against "5x"), else by list price, and all alike unless
 * every plan in the pool is known the same way.
 */
function planSizes(pool: ReadonlyArray<ServerProvider>): ReadonlyArray<number> {
  const clues = pool.map((provider) => ({
    driver: provider.driver,
    ...(provider.auth.label === undefined ? {} : { planLabel: provider.auth.label }),
    ...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
    windowIds: provider.usageLimits?.windows.map((window) => window.id) ?? [],
  }));
  for (const measure of [
    planAllowance,
    (plan: (typeof clues)[number]) => knownPlan(plan)?.monthlyUsd,
  ]) {
    const sizes = clues.map(measure);
    const smallest = Math.min(...sizes.map((size) => size ?? Number.NaN));
    if (Number.isFinite(smallest) && smallest > 0) return sizes.map((size) => size! / smallest);
  }
  return pool.map(() => 1);
}

interface PoolEntry {
  readonly provider: ServerProvider;
  readonly standing: AccountStanding;
  readonly resetHours: number | null;
  readonly planSize: number;
}

const compareExact = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** Whether a plan's sign-in and availability are confirmed before an unpinned/scheduled move. */
export function isConfirmedReadyProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.status === "ready" &&
    provider.auth.status === "authenticated"
  );
}

/** Strict total order across accounts — exact ID last so numeric-equal IDs like claude-01/claude-001 never tie. */
function compareProvidersCanonically(left: ServerProvider, right: ServerProvider): number {
  const leftMain = String(left.instanceId) === String(left.driver) ? 0 : 1;
  const rightMain = String(right.instanceId) === String(right.driver) ? 0 : 1;
  return (
    leftMain - rightMain ||
    naturalCollator.compare(
      left.displayName ?? left.instanceId,
      right.displayName ?? right.instanceId,
    ) ||
    naturalCollator.compare(left.instanceId, right.instanceId) ||
    compareExact(left.instanceId, right.instanceId)
  );
}

function compareCanonicalTotalOrder(left: PoolEntry, right: PoolEntry): number {
  return (
    right.planSize - left.planSize || compareProvidersCanonically(left.provider, right.provider)
  );
}

/**
 * Deterministic, permutation-invariant tie-breaker among near-tied accounts in the same state.
 * Applies the 6h reset tolerance once against the earliest known reset (ignoring guessed midpoints
 * without resetsAt), then sorts by a strict total order.
 */
function pickCanonicalEntry(entries: ReadonlyArray<PoolEntry>): PoolEntry {
  let pool = entries;
  let earliestReset = Number.POSITIVE_INFINITY;
  for (const entry of pool) {
    if (entry.resetHours !== null && entry.resetHours < earliestReset) {
      earliestReset = entry.resetHours;
    }
  }
  if (Number.isFinite(earliestReset)) {
    const sooner = pool.filter(
      (entry) => entry.resetHours === null || entry.resetHours <= earliestReset + RESET_TIE_HOURS,
    );
    if (sooner.length > 0) pool = sooner;
  }
  return pool.slice().sort(compareCanonicalTotalOrder)[0]!;
}

/**
 * Unknown-quota fallback rank: a plan with unknown limits and confirmed sign-in ranks above
 * `tight` (under 5% weekly / 15% session), while a plan with unknown limits AND unconfirmed
 * sign-in (`auth.status !== "authenticated"`) never displaces a still-working `tight` plan.
 */
function pickStateRank(entry: Pick<PoolEntry, "provider" | "standing">, now: number): number {
  const { state } = entry.standing;
  // An account that only looks empty because its reading is old must not outrank a fresh open one.
  if (state === "open") return isStaleReading(entry.provider, now) ? 4 : 5;
  if (state === "unknown") return isConfirmedReadyProvider(entry.provider) ? 3 : 1;
  // Nearly out still works; an account over a limit its reading does not show may not.
  if (state === "tight") return entry.standing.load?.refused === "limit" ? 1 : 2;
  return 0;
}

/**
 * The account a new session for `selection.model` should start on, or null
 * when the account asked for has no other to share the work with.
 */
export function pickAccountForNewSession(
  providers: ReadonlyArray<ServerProvider>,
  selection: AccountSelection,
  options: {
    readonly now: number;
    /** Leaves out accounts the caller could not start on. */
    readonly accepts?: ((provider: ServerProvider) => boolean) | undefined;
    /**
     * Keep `selection.instanceId` on a near-tie (default true: avoids moving a draft or
     * caller unnecessarily). Pass false for order-independent picks (picker rows,
     * standings, usage-page badges).
     */
    readonly preferAsked?: boolean | undefined;
    /** Only consider accounts that can continue a running chat (same continuation group). */
    readonly requireContinuation?: boolean | undefined;
    /** The asked-for account refuses work although its reading shows room, so its backup may step in. */
    readonly askedRefuses?: boolean | undefined;
  },
): AccountPick | null {
  const eligiblePool = accountPool(providers, selection, options.accepts, {
    requireContinuation: options.requireContinuation,
  });
  if (eligiblePool.length === 0) return null;
  const { now } = options;
  const isBackupInPool = (provider: ServerProvider) =>
    provider.backupFor !== undefined &&
    eligiblePool.some((other) => other.instanceId === provider.backupFor);
  const nonBackups = eligiblePool.filter((provider) => !isBackupInPool(provider));
  // A backup waits for the account it backs up to run out. Two primaries still share the load; one
  // alone has nobody to share it with, so its resting reading decides.
  const waits = (provider: ServerProvider) => {
    if (provider.backupFor === undefined) return false;
    if (options.preferAsked !== false && provider.instanceId === selection.instanceId) return false;
    if (options.askedRefuses && provider.backupFor === selection.instanceId) return false;
    const primary = nonBackups.find((other) => other.instanceId === provider.backupFor);
    return (
      primary !== undefined &&
      standingDetailsOf(withoutLoad(primary), selection.model, 1, now).standing.state === "open"
    );
  };
  const rested = nonBackups.length < eligiblePool.length && nonBackups.length <= 1;
  const pool = eligiblePool
    .filter((provider) => !waits(provider))
    .map((provider) => (rested ? withoutLoad(provider) : provider));
  const poolHasSession = pool.some((provider) =>
    usageWindowsForModel(provider, selection.model).some(isSessionWindow),
  );
  const sizes = planSizes(pool);
  const allEntries: ReadonlyArray<PoolEntry> = pool.map((provider, index) => {
    const details = standingDetailsOf(
      provider,
      selection.model,
      sizes[index]!,
      now,
      poolHasSession,
    );
    return {
      provider,
      planSize: sizes[index]!,
      standing: details.standing,
      resetHours: details.resetHours,
    };
  });
  const standings = allEntries.map((entry) => entry.standing);
  // Automatic moves and new-chat picker recommendations require confirmed sign-in and
  // availability:
  // - For seeded launches (`preferAsked !== false`), only `asked` itself or confirmed-ready
  //   siblings are eligible; if `asked` cannot start and no sibling is confirmed-ready, return
  //   null rather than moving onto an unconfirmed account.
  // - For order-independent picker/standings (`preferAsked === false`), prefer confirmed-ready
  //   accounts whenever at least one exists so an unconfirmed sibling with cached quota is never
  //   recommended over a confirmed plan; if none report confirmed auth, fold canonically.
  let entries: ReadonlyArray<PoolEntry>;
  if (options.preferAsked === false) {
    const confirmed = allEntries.filter((entry) => isConfirmedReadyProvider(entry.provider));
    entries = confirmed.length > 0 ? confirmed : allEntries;
  } else {
    const eligible = allEntries.filter(
      (entry) =>
        entry.standing.instanceId === selection.instanceId ||
        isConfirmedReadyProvider(entry.provider),
    );
    if (eligible.length === 0) return null;
    entries = eligible;
  }
  let best = entries[0]!;
  for (const candidate of entries.slice(1)) {
    const rank = pickStateRank(candidate, now) - pickStateRank(best, now);
    if (rank > 0 || (rank === 0 && candidate.standing.spare > best.standing.spare)) {
      best = candidate;
    }
  }
  const bestRank = pickStateRank(best, now);
  const nearTied = entries.filter(
    (entry) =>
      pickStateRank(entry, now) === bestRank &&
      (best.standing.spare === 0 || entry.standing.spare * (1 + TIE) >= best.standing.spare),
  );
  const canonical = pickCanonicalEntry(nearTied);
  // Apply the tie margin once, against the requested account if it can take the work.
  const asked = entries.find((entry) => entry.standing.instanceId === selection.instanceId);
  if (!asked && best.standing.state === "out") return null;
  const keepAsked =
    options.preferAsked !== false &&
    (best.standing.state === "out" ||
      (asked !== undefined &&
        pickStateRank(asked, now) === bestRank &&
        best.standing.spare <= asked.standing.spare * (1 + TIE)));
  return {
    instanceId: keepAsked ? selection.instanceId : canonical.standing.instanceId,
    askedInstanceId: selection.instanceId,
    standings,
  };
}

/**
 * Orders accounts the way new sessions prefer them: one that can take work before one that
 * is tight or out, then the most to spare. Unlike the pick itself it has no asked-for
 * account that keeps a tie, so a list in this order holds still whichever account a chat is on.
 */
export function byRoomForNewSessions(left: AccountStanding, right: AccountStanding): number {
  return STATE_RANK[right.state] - STATE_RANK[left.state] || right.spare - left.spare;
}

const percentText = (percent: number) => (percent > 0 && percent < 1 ? "<1%" : `${percent}%`);

const agentsText = (running: number) => `${running} agent${running === 1 ? "" : "s"} running`;

/** "10 minutes", "an hour": a forecast from minutes-old readings is no more exact than this. */
function soonText(hours: number): string {
  const minutes = Math.round((hours * 60) / 10) * 10;
  return minutes <= 10
    ? "10 minutes"
    : minutes < 60
      ? `${minutes} minutes`
      : minutes < 80
        ? "an hour"
        : "an hour and a half";
}

/** Why an account is passed over although its reading shows room. */
function describeLoad(load: AccountStandingLoad, name: string): string {
  if (load.refused === "limit") return `${name} recently reached a usage limit`;
  if (load.refused === "sign-in") return `${name} had a sign-in problem moments ago`;
  if (load.refused === "failing") return `${name} is failing right now`;
  const soon = `${name} would run out in about ${soonText(load.runsOutInHours ?? 0)}`;
  return load.running === 0
    ? `${soon} at its current pace`
    : `${soon} with ${agentsText(load.running)}`;
}

/** Why `picked` takes a new session rather than `other`, without a closing period. */
function describePick(
  picked: AccountStanding,
  other: AccountStanding,
  nameOf: (instanceId: string) => string,
): string {
  const name = nameOf(other.instanceId);
  if (STATE_RANK[picked.state] > STATE_RANK[other.state]) {
    if (other.state === "out") {
      if (other.blockedBy !== null) return `${name} reached its ${other.blockedBy.label} limit`;
      // Trouble with the account is not a limit, and waiting for a reset does not end it.
      return other.refusal === "sign-in"
        ? `${name} is signed out`
        : other.refusal === "key"
          ? `${name}'s API key was refused`
          : other.refusal === "billing"
            ? `${name} has a billing problem`
            : other.refusal === "plan"
              ? `${name}'s plan was turned down by the provider`
              : `${name} reached its usage limit`;
    }
    if (other.state === "tight" && other.blockedBy === null && other.load)
      return describeLoad(other.load, name);
    if (other.state === "tight" && other.blockedBy) {
      return `${name} has ${percentText(other.blockedBy.remainingPercent)} of its ${other.blockedBy.label} limit left`;
    }
    return "it has room";
  }
  // Spare is per hour until each reset, so 16% left today can tie 100% left for the week.
  if (picked.spare <= other.spare * (1 + TIE))
    return "both have about the same to use per hour until their resets";
  // By the readings alone the other account would have taken it: what runs there decided.
  const restSpare = (standing: AccountStanding) => standing.load?.atRest.spare ?? standing.spare;
  if (other.load && restSpare(picked) <= restSpare(other) * (1 + TIE))
    return other.load.running > (picked.load?.running ?? 0)
      ? `${name} already has ${agentsText(other.load.running)}`
      : `${name} is being used up faster right now`;
  // With no more left than the other, it is ahead only because its unused share expires first.
  return picked.pace !== null &&
    other.pace !== null &&
    picked.pace.hours < other.pace.hours &&
    picked.pace.left <= other.pace.left * (1 + TIE)
    ? "its limit resets sooner, so what is left on it is used first"
    : "it has the most left to use before its reset";
}

/**
 * Why a new session left the account that was asked for, without a closing
 * period; null when it stayed. `nameOf` gives each account the name the user
 * knows it by. Reads after the picked account's name: "Started on Personal: it
 * has the most left to use before its reset."
 */
export function accountPickReason(
  pick: AccountPick,
  nameOf: (instanceId: string) => string,
): string | null {
  if (pick.instanceId === pick.askedInstanceId) return null;
  const picked = pick.standings.find((entry) => entry.instanceId === pick.instanceId);
  const asked = pick.standings.find((entry) => entry.instanceId === pick.askedInstanceId);
  return picked && asked ? describePick(picked, asked, nameOf) : null;
}

/** A suggestion to move a chat that already runs to another of the user's accounts. */
export interface AccountSwitchTip {
  readonly fromInstanceId: string;
  readonly toInstanceId: string;
  /** Why, as a sentence without its period: "Work has 4% of its Weekly limit left". */
  readonly reason: string;
}

/** A running chat is offered its other account once this little of a long limit is left. */
const SWITCH_BELOW_PERCENT = 10;
/** And only for an account with this much more left: a move must be worth its re-read. */
const SWITCH_MARGIN_PERCENT = 30;

/**
 * For a chat that already runs on `selection`: its account is nearly out, or out, for the
 * model while another of the user's accounts has clearly more room and would take a new
 * session. The app never moves a running chat (the other account reads the whole chat
 * again), so this is only ever offered, and only when staying is about to stop the chat.
 */
export function accountSwitchTip(
  providers: ReadonlyArray<ServerProvider>,
  selection: AccountSelection,
  options: {
    readonly now: number;
    readonly nameOf: (instanceId: string) => string;
    readonly accepts?: ((provider: ServerProvider) => boolean) | undefined;
  },
): AccountSwitchTip | null {
  // Agents running elsewhere on the account do not stop this chat, so its reading decides.
  const pick = pickAccountForNewSession(restingProviders(providers), selection, {
    ...options,
    requireContinuation: true,
  });
  if (pick === null || pick.instanceId === pick.askedInstanceId) return null;
  const current = pick.standings.find((entry) => entry.instanceId === pick.askedInstanceId);
  const best = pick.standings.find((entry) => entry.instanceId === pick.instanceId);
  if (!current || !best || best.state !== "open") return null;
  const stopping = current.state === "tight" || current.state === "out";
  if (!stopping && (current.limit?.remainingPercent ?? 100) > SWITCH_BELOW_PERCENT) return null;
  const short = current.blockedBy ?? current.limit;
  // An account that is out has nothing left for this chat, whatever its last reading says.
  const left = current.state === "out" ? 0 : (short?.remainingPercent ?? 0);
  if (best.limit !== null && best.limit.remainingPercent < left + SWITCH_MARGIN_PERCENT) {
    return null;
  }
  const name = options.nameOf(current.instanceId);
  return {
    fromInstanceId: current.instanceId,
    toInstanceId: best.instanceId,
    reason: stopping
      ? describePick(best, current, options.nameOf)
      : `${name} has ${percentText(short?.remainingPercent ?? 0)} of its ${short?.label ?? "usage"} limit left`,
  };
}

/**
 * Why new sessions start on the picked account, whichever one was asked for:
 * it is set against the best of the others. Reads the same way as
 * `accountPickReason`.
 */
export function accountPickSummary(
  pick: AccountPick,
  nameOf: (instanceId: string) => string,
): string | null {
  const picked = pick.standings.find((entry) => entry.instanceId === pick.instanceId);
  let other: AccountStanding | undefined;
  for (const candidate of pick.standings) {
    if (candidate.instanceId === pick.instanceId) continue;
    const rank = other === undefined ? 1 : STATE_RANK[candidate.state] - STATE_RANK[other.state];
    if (rank > 0 || (rank === 0 && candidate.spare > other!.spare)) other = candidate;
  }
  return picked && other ? describePick(picked, other, nameOf) : null;
}

/**
 * The accounts new sessions start on right now, as `environmentId:instanceId`
 * keys, for marking them where a provider's accounts are listed side by side.
 * Only providers with more than one account have one, judged by the
 * provider's default model, and only on machines where balancing is on.
 */
export function newSessionAccountKeys(
  presentations: LimitPresentations,
  now: number,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    const config = presentation.serverConfig;
    if (!config || config.settings?.balanceAccounts !== true) continue;
    const providers = config.providers ?? [];
    const orderedProviders = providers.slice().sort(compareProvidersCanonically);
    const seen = new Set<string>();
    for (const provider of orderedProviders) {
      if (provider.continuation?.groupKey === undefined || !provider.enabled) continue;
      if (seen.has(provider.instanceId)) continue;
      const model = (
        provider.models.find((entry) => entry.isDefault) ??
        provider.models.find((entry) => entry.isLegacy !== true) ??
        provider.models[0]
      )?.slug;
      if (model === undefined) continue;
      const pick = pickAccountForNewSession(
        providers,
        { instanceId: provider.instanceId, model },
        {
          now,
          preferAsked: false,
          accepts: (candidate) =>
            config.settings?.providerModelPreferences?.[
              candidate.instanceId
            ]?.hiddenModels?.includes(model) !== true,
        },
      );
      if (pick === null) continue;
      for (const standing of pick.standings) seen.add(standing.instanceId);
      keys.add(`${environmentId}:${pick.instanceId}`);
    }
  }
  return keys;
}

/**
 * Whether a new chat in a project may start `model` on an account: the
 * account is enabled for that project and the user has not hidden the model
 * on it. Balancing must not send a chat where the composer would then refuse
 * the model or swap it for another.
 */
export function accountAcceptsModel(
  settings:
    | (Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> & {
        readonly providerModelPreferences?:
          | Readonly<Record<string, { readonly hiddenModels?: ReadonlyArray<string> } | undefined>>
          | null
          | undefined;
      })
    | null
    | undefined,
  projectId: ProjectId | null,
): (provider: ServerProvider, model: string) => boolean {
  return (provider, model) =>
    settings === null ||
    settings === undefined ||
    (resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
      settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels?.includes(model) !==
        true);
}
