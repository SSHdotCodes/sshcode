/**
 * Selection and pace maths for the provider limits view, shared by web and
 * mobile so both agree on which providers show, what "ahead of pace" means,
 * and how a reset is phrased.
 *
 * @module usageLimits
 */
import { localDateTimeFormatter } from "./dayTime.ts";
import {
  type AnnouncedReset,
  type EnvironmentId,
  type UsageLimitsReport,
  type ProviderInstanceId,
  type ProviderConsumeResetCreditInput,
  type ServerProviderResetCredits,
  type ServerProviderSlashCommand,
  activeProviderFailure,
  isProviderAvailable,
  rememberedAccountFailure,
  type ServerProvider,
  type ServerProviderIncident,
  type ServerProviderUsageBalance,
  type ServerProviderUsageLimits,
  type ServerSettings,
  type ServerProviderUsageWindow,
  type StorageUsageSnapshot,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";

export const unavailableGoogleLimits = (checkedAt: string): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported", message: "Google doesn't share limits with apps yet" },
});

export const isGoogleSubscription = (provider: Pick<ServerProvider, "driver" | "auth">) =>
  provider.driver === "antigravity" &&
  (provider.auth.type === "oauth-personal" || provider.auth.type === "oauth-business");

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const MISTRAL_USAGE_URL = "https://admin.mistral.ai/subscription";

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "Combined usage across both allowances, not a third quota.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok and Composer use this first. Auto can use either pool.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Claude, GPT, and Gemini use this pool. Grok and Composer fall back here.",
  },
] as const;

/** The models Cursor counts against its own pool; every other maker's use the second one. */
const CURSOR_OWN_MODEL = /(?:^|[^a-z])(?:auto|default|composer|grok)(?![a-z])/i;
const isCursorModel = (model: string) => CURSOR_OWN_MODEL.test(model);
const isOthersModel = (model: string) => model !== "" && !isCursorModel(model);
export const everyModel = () => true;

/**
 * Which models a limit counts, for the ones whose id says it and whose label misleads: Cursor's
 * two pools read like account-wide limits, and Mistral's plan ("Vibe & Studio · Weekly") like one
 * for models of that name. Undefined for every other limit.
 */
export function limitPool(windowId: string): ((model: string) => boolean) | undefined {
  switch (windowId) {
    case "autoPercentUsed":
      return isCursorModel;
    case "apiPercentUsed":
      return isOthersModel;
    case "vibe":
    case "vibe_week":
      return everyModel;
    default:
      return undefined;
  }
}

export function cursorUsageWindowDetails(id: string) {
  return CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

/**
 * Providers that belong on the Limits view: enabled, installed, and one whose
 * driver reports subscription usage at all. A driver with no notion of usage
 * never sets `usageLimits`, so it has no row rather than an empty one.
 */
export function providersWithLimits(
  providers: readonly ServerProvider[],
): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    /** While not "connected", `serverConfig` is what this device last heard from the computer. */
    readonly connection?: { readonly phase: string } | undefined;
    readonly serverConfig: {
      readonly providers?: readonly ServerProvider[] | undefined;
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
      /** Shown by Usage › Limits after the plan cards; see storageUsage. */
      readonly storage?: StorageUsageSnapshot | undefined;
      readonly settings?:
        | {
            readonly balanceAccounts?: boolean | undefined;
            readonly providerModelPreferences?:
              | ServerSettings["providerModelPreferences"]
              | undefined;
          }
        | undefined;
    } | null;
  }
>;

/** One destination per service, even when several accounts or environments use it. */
export function collectExternalUsageLinks(presentations: LimitPresentations) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      const isMistral = external?.url === MISTRAL_USAGE_URL;
      if (external && (provider.auth.status === "authenticated" || isMistral)) {
        const account = `${provider.displayName ?? provider.instanceId} on ${presentation.entry.target.label}`;
        links.set(external.url, {
          ...external,
          message: isMistral ? undefined : provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(links.get(external.url)?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

const normalized = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const normalizedLower = (value: string | undefined): string | undefined =>
  normalized(value)?.toLowerCase();

const knownValuesDiffer = (left: string | undefined, right: string | undefined): boolean =>
  left !== undefined && right !== undefined && left !== right;

interface ProviderIdentity {
  readonly email: string | undefined;
  readonly workspaceId: string | undefined;
  readonly profileId: string | undefined;
  readonly externalUsageUrl: string | undefined;
  readonly authType: string | undefined;
  readonly plan: string | undefined;
}

function providerIdentity(provider: ServerProvider): ProviderIdentity {
  return {
    email: normalizedLower(provider.auth.email),
    workspaceId: normalized(provider.auth.workspaceId),
    profileId: normalized(provider.auth.profileId),
    externalUsageUrl: normalized(provider.usageLimits?.externalUsage?.url),
    authType: normalizedLower(provider.auth.type),
    plan: normalizedLower(provider.auth.label),
  };
}

function hasExplicitAccountIdentity(identity: ProviderIdentity): boolean {
  return (
    identity.email !== undefined ||
    identity.workspaceId !== undefined ||
    identity.profileId !== undefined
  );
}

function identitiesCompatible(left: ProviderIdentity, right: ProviderIdentity): boolean {
  return (
    !knownValuesDiffer(left.email, right.email) &&
    !knownValuesDiffer(left.workspaceId, right.workspaceId) &&
    !knownValuesDiffer(left.profileId, right.profileId) &&
    !knownValuesDiffer(left.externalUsageUrl, right.externalUsageUrl) &&
    !knownValuesDiffer(left.authType, right.authType) &&
    !knownValuesDiffer(left.plan, right.plan)
  );
}

/** What a signed-out plan says: its last numbers no longer stand for anything it can run. */
function signInNotice(provider: ServerProvider): string | null {
  const failure = rememberedAccountFailure(provider);
  if (failure?.kind === "authentication_error") return failure.message;
  return provider.auth.status === "unauthenticated" ? "Sign in again to read limits." : null;
}

const isSignedOutProvider = (provider: ServerProvider): boolean => signInNotice(provider) !== null;

function liveReadingWindows(provider: ServerProvider): readonly ServerProviderUsageWindow[] {
  if (isSignedOutProvider(provider)) return [];
  return provider.usageLimits?.windows ?? [];
}

/** Prefer the reported email; use an identical credential when no email is available. */
function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  const normalizedEmail = normalizedLower(email);
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

/**
 * A login that reports neither an email nor a credential (Muse, a Google plan) cannot say
 * which account it is. A person's computers carry the same instances, so the same instance
 * on the same plan is counted as one account across them rather than shown once per
 * computer with the same numbers. Without a plan name it stays local to its computer.
 */
function unnamedAccountKey(provider: ServerProvider): string | null {
  const identity = providerIdentity(provider);
  if (
    hasExplicitAccountIdentity(identity) ||
    provider.usageLimits?.credentialFingerprint !== undefined ||
    // Compare external destinations in memory. Keep them out of identity keys.
    identity.externalUsageUrl !== undefined
  ) {
    return null;
  }
  if (!identity.plan) return null;
  return `${provider.driver}:unnamed:${provider.instanceId}:${identity.plan}`;
}

/** Two readings of one plan taken minutes apart: the same windows, close percents and resets. */
function readingsAgree(
  first: readonly ServerProviderUsageWindow[],
  second: readonly ServerProviderUsageWindow[],
  options?: { readonly requireOverlap?: boolean },
): boolean {
  let shared = 0;
  for (const window of first) {
    const other = second.find((candidate) => candidate.id === window.id);
    if (other === undefined) continue;
    shared++;
    if (window.kind !== other.kind) return false;
    if (Math.abs(window.usedPercent - other.usedPercent) > 10) return false;
    const firstReset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const secondReset = other.resetsAt ? Date.parse(other.resetsAt) : NaN;
    if (
      Number.isFinite(firstReset) &&
      Number.isFinite(secondReset) &&
      Math.abs(firstReset - secondReset) > 60 * 60_000
    ) {
      return false;
    }
  }
  if (options?.requireOverlap) return shared > 0;
  return first.length === 0 || second.length === 0 || shared > 0;
}

/**
 * Keys for logins that name no account at all (Devin, Mistral before its key is set), by
 * `${environmentId}:${instanceId}`. A person's computers carry the same instances, so the same
 * instance elsewhere is the same plan: it joins that instance's account on another computer,
 * named or not, when the two readings agree. A computer that reads nothing joins too. Readings
 * far apart, explicit user/workspace identities, a workstation's copied or chosen login, and
 * different external usage destinations stay separate cards.
 */
function sameInstanceKeys(
  presentations: LimitPresentations,
  keyOf: (provider: ServerProvider) => string | null,
): ReadonlyMap<string, string> {
  const byInstance = new Map<
    string,
    Array<{
      readonly source: string;
      readonly key: string | null;
      readonly identity: ProviderIdentity;
      readonly credentialFingerprint: string | undefined;
      readonly signedOut: boolean;
      readonly windows: readonly ServerProviderUsageWindow[];
    }>
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const instance = `${provider.driver}:instance:${provider.instanceId}`;
      const entries = byInstance.get(instance) ?? [];
      entries.push({
        source: `${environmentId}:${provider.instanceId}`,
        key: keyOf(provider),
        identity: providerIdentity(provider),
        credentialFingerprint: provider.usageLimits?.credentialFingerprint,
        signedOut: isSignedOutProvider(provider),
        windows: liveReadingWindows(provider),
      });
      byInstance.set(instance, entries);
    }
  }
  const keys = new Map<string, string>();
  for (const [instance, entries] of byInstance) {
    const groups = entries.flatMap((entry) =>
      entry.key === null || entry.signedOut || hasExplicitAccountIdentity(entry.identity)
        ? []
        : [{ key: entry.key, identity: entry.identity, windows: entry.windows }],
    );
    for (const entry of entries) {
      if (
        entry.key !== null ||
        entry.signedOut ||
        hasExplicitAccountIdentity(entry.identity) ||
        entry.credentialFingerprint !== undefined
      ) {
        continue;
      }
      const matches = groups.filter(
        (candidate) =>
          identitiesCompatible(candidate.identity, entry.identity) &&
          candidate.identity.externalUsageUrl === entry.identity.externalUsageUrl &&
          readingsAgree(candidate.windows, entry.windows),
      );
      // Two direct accounts with identical numbers cannot identify a third reading.
      const group = matches[0];
      if (group !== undefined && matches.every((match) => match.key === group.key)) {
        if (group.windows.length === 0) group.windows = entry.windows;
        keys.set(entry.source, group.key);
        continue;
      }
      // The first card keeps one stable key; a reading far from every other one is its own.
      const key = groups.some((candidate) => candidate.key === instance) ? entry.source : instance;
      groups.push({ key, identity: entry.identity, windows: entry.windows });
      keys.set(entry.source, key);
    }
  }
  return keys;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

/**
 * Keys each report by the account it draws on. One email can belong to
 * several workspaces, each with its own quota, so a report that names its
 * workspace is keyed by it too. One that does not (a hub, an older server)
 * joins the only workspace known for its email, and gets no key when there
 * are several, since it cannot say which one it read. Pass every enabled
 * login, read or not, so an unreadable workspace still counts as one.
 */
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

/** Subscription identities across snapshots; unknown identities stay local to their source. */
export function providerAccountKeyResolver(providers: readonly ServerProvider[]) {
  const resolve = accountKeyResolver(providers.map(nativeReport));
  return (provider: ServerProvider) => resolve(nativeReport(provider));
}

/**
 * One subscription account as the pooled views see it, whichever way it was
 * reported. Matching emails or credentials across environments name one
 * account, unless they name different workspaces, and a workstation's copy of
 * the owner's login names the owner's account. Its quota is one bucket, so
 * counting it twice would misstate what is left.
 */
export interface LimitAccount {
  readonly key: string;
  /** Every native environment:instance key that reports this subscription. */
  readonly sourceKeys: readonly string[];
  readonly driver: ServerProvider["driver"];
  /** The instance's configured name, which is not sensitive; null for hub accounts. */
  readonly displayName: string | null;
  /** The provider's own instance, as opposed to one the user added beside it. */
  readonly primary: boolean;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  /** The instance's own mark, so a registry agent (Devin, Mistral Vibe) is not drawn as the generic one. */
  readonly iconUrl?: string;
  /** Set on the instance to stay out of compact rows; unset where only a hub reports it. */
  readonly hideRing?: boolean;
  /** Environments the account is signed in on; empty when only a hub reports it. */
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** The hub that reported it, when no environment has it natively. */
  readonly sourceLabel: string | null;
  /** Where the displayed reset credit can be redeemed. */
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly incident?: ServerProviderIncident;
  readonly limits: ServerProviderUsageLimits;
  /** Set when the server serves a saved reading during or after a probe. */
  readonly asOf?: number;
  /**
   * Set on a plan with no numbers at all: its one-line notice. Only with `withNotices`; such
   * a plan sits in its pool's `unread`, never in its windows.
   */
  readonly notice?: string;
}

export function hasUsageReading(
  limits: Pick<ServerProviderUsageLimits, "windows" | "balance">,
): boolean {
  return limits.windows.length > 0 || limits.balance !== undefined;
}

const BALANCE_NUMBER_FORMAT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

/** Formats a remaining unit balance without estimating calls left or per-model prices. */
export function formatUsageBalance(balance: ServerProviderUsageBalance): string {
  const unit =
    balance.available === 1 && balance.unit.endsWith("s")
      ? balance.unit.slice(0, -1)
      : balance.unit;
  return `${BALANCE_NUMBER_FORMAT.format(balance.available)} ${unit} left`;
}

/** Compact single-field balance for agent tool payloads, e.g. `"6200 magicubes"`. */
export function formatCompactUsageBalance(balance: ServerProviderUsageBalance): string {
  const amount = String(Number(balance.available.toFixed(2)));
  const unit =
    balance.available === 1 && balance.unit.endsWith("s")
      ? balance.unit.slice(0, -1)
      : balance.unit;
  return `${amount} ${unit}`;
}

/**
 * Saved windows or balances keep the date they were read, including while a new probe is pending.
 */
export function olderReadingAt(limits: ServerProviderUsageLimits): number | null {
  if (
    (!limits.refreshing && limits.unavailable?.reason !== "probeFailed") ||
    !hasUsageReading(limits)
  )
    return null;
  const at = Date.parse(limits.checkedAt);
  return Number.isFinite(at) ? at : null;
}

/** Past this age, numbers last heard from a computer that is away no longer count as live. */
const AWAY_READING_LIVE_MS = 10 * MINUTE;

/** When a computer that is away read these limits, once that is too long ago to call live. */
function awayReadingAt(limits: ServerProviderUsageLimits, now: number): number | null {
  if (!hasUsageReading(limits)) return null;
  const at = Date.parse(limits.checkedAt);
  return now - at > AWAY_READING_LIVE_MS ? at : null;
}

const asOfClock = localDateTimeFormatter(undefined, {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const asOfDay = localDateTimeFormatter(undefined, {
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const asOfDate = localDateTimeFormatter(undefined, { month: "short", day: "numeric" });

/**
 * `5:23 PM`, or `Nov 19, 5:23 PM` from another day, in the device's time zone and on a 12-hour
 * clock. `clock` lets a client use its own time setting.
 */
export function formatReadTime(
  at: number,
  now: number,
  clock: (ms: number) => string = (ms) => asOfClock.format(ms),
): string {
  const day = asOfDay.format(at) === asOfDay.format(now) ? "" : `${asOfDate.format(at)}, `;
  return `${day}${clock(at)}`;
}

/** `as of 5:23 PM`: the quiet note beside an older reading. */
export function formatAsOf(at: number, now: number, clock?: (ms: number) => string): string {
  return `as of ${formatReadTime(at, now, clock)}`;
}

const RESET_PERIOD_TOLERANCE_MS = 10 * MINUTE;

function sameResetPeriod(
  left: ServerProviderUsageWindow,
  right: ServerProviderUsageWindow,
): boolean {
  const leftAt = resetMillis(left);
  const rightAt = resetMillis(right);
  if (leftAt === null && rightAt === null) return true;
  if (leftAt === null || rightAt === null) return false;
  return Math.abs(leftAt - rightAt) <= RESET_PERIOD_TOLERANCE_MS;
}

function sameIncludedBudget(
  left: ServerProviderUsageWindow["includedBudget"],
  right: ServerProviderUsageWindow["includedBudget"],
): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return left.amount === right.amount && left.currency === right.currency;
}

/**
 * Two live computers reading one account can see different history depth (e.g.
 * one restarted recently). Keep pace history, last-week comparison, and mid-period
 * restarts from the runner-up when the fresher live read is from the same period
 * and lacks them.
 */
function mergeLiveWindowHistory(
  winner: LimitAccount,
  loser: LimitAccount,
): readonly ServerProviderUsageWindow[] {
  if (winner.asOf !== undefined || loser.asOf !== undefined) return winner.limits.windows;
  const winnerAt = Date.parse(winner.limits.checkedAt);
  const loserAt = Date.parse(loser.limits.checkedAt);
  if (
    !Number.isFinite(winnerAt) ||
    !Number.isFinite(loserAt) ||
    Math.abs(winnerAt - loserAt) > AWAY_READING_LIVE_MS
  ) {
    return winner.limits.windows;
  }
  return winner.limits.windows.map((window) => {
    const fallback = loser.limits.windows.find(
      (candidate) =>
        candidate.id === window.id &&
        candidate.kind === window.kind &&
        sameResetPeriod(candidate, window),
    );
    if (!fallback) return window;
    const hasPace =
      window.recentPercentPerHour !== undefined ||
      window.recentUsageFlat !== undefined ||
      window.recentPaceComparison !== undefined;
    const copyFlat =
      !hasPace && fallback.recentUsageFlat === true && window.usedPercent <= fallback.usedPercent;
    const copyRate = !hasPace && fallback.recentPercentPerHour !== undefined;
    const copyComparison = !hasPace && fallback.recentPaceComparison !== undefined;
    const copyDailyRise = window.dailyRise === undefined && fallback.dailyRise !== undefined;
    const copyRestarted = window.restartedAt === undefined && fallback.restartedAt !== undefined;
    const restarted = copyRestarted || window.restartedAt !== undefined;
    const clearLastWeek = restarted && window.lastWeekUsedPercent !== undefined;
    const copyLastWeek =
      !restarted &&
      window.lastWeekUsedPercent === undefined &&
      fallback.lastWeekUsedPercent !== undefined &&
      !winner.limits.refreshing &&
      !loser.limits.refreshing &&
      !winner.limits.unavailable &&
      !loser.limits.unavailable &&
      window.windowDurationMins === fallback.windowDurationMins &&
      sameIncludedBudget(window.includedBudget, fallback.includedBudget) &&
      (winner.plan === undefined || loser.plan === undefined || winner.plan === loser.plan) &&
      window.usedPercent >= fallback.usedPercent - 5;
    if (
      !copyFlat &&
      !copyRate &&
      !copyComparison &&
      !copyDailyRise &&
      !copyRestarted &&
      !clearLastWeek &&
      !copyLastWeek
    ) {
      return window;
    }
    const { lastWeekUsedPercent: existingLastWeek, ...rest } = window;
    return {
      ...rest,
      ...(!clearLastWeek && existingLastWeek !== undefined
        ? { lastWeekUsedPercent: existingLastWeek }
        : {}),
      ...(copyLastWeek ? { lastWeekUsedPercent: fallback.lastWeekUsedPercent } : {}),
      ...(copyRate ? { recentPercentPerHour: fallback.recentPercentPerHour } : {}),
      ...(copyFlat ? { recentUsageFlat: true as const } : {}),
      ...(copyComparison ? { recentPaceComparison: fallback.recentPaceComparison } : {}),
      ...(copyDailyRise ? { dailyRise: fallback.dailyRise } : {}),
      ...(copyRestarted ? { restartedAt: fallback.restartedAt } : {}),
    };
  });
}

/** Live, then older, then none: a plan's best reading wins wherever else it is reported. */
function readingRank(account: LimitAccount): number {
  return account.notice !== undefined ? 0 : account.asOf !== undefined ? 1 : 2;
}

/**
 * Every account with usable windows across the connected environments, one
 * entry per distinct account. The freshest reads supply windows and credits,
 * a live read before an older one; native instances supply names and
 * environment labels. `withNotices` adds the instances with no numbers at
 * all, each with its `notice`, so a view can still list every plan. With
 * `now`, the last numbers from a computer that is away become older reads.
 */
export function collectLimitAccounts(
  presentations: LimitPresentations,
  options?: { readonly withNotices?: boolean; readonly now?: number },
): readonly LimitAccount[] {
  const awayAsOf = (
    presentation: { readonly connection?: { readonly phase: string } | undefined },
    limits: ServerProviderUsageLimits,
  ) =>
    options?.now === undefined ||
    presentation.connection === undefined ||
    presentation.connection.phase === "connected"
      ? null
      : awayReadingAt(limits, options.now);
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  /** An outage is over once a connected computer stops reporting it, whatever one away last saw. */
  const incidents = new Map<
    string,
    { readonly incident: ServerProviderIncident | undefined; readonly live: boolean }
  >();
  const merge = (key: string, next: LimitAccount) => {
    // Redeeming through a hub also clears the routing cooldown that hub holds
    // for the account. Redeeming natively against the same subscription resets
    // it upstream but leaves the hub refusing to route to the account until
    // its own cooldown expires, so a hub target wins the redemption outright
    // while the displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher =
      readingRank(next) > readingRank(previous) ||
      (readingRank(next) === readingRank(previous) &&
        Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt));
    // Two instances on one machine sharing an account still name it once.
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const loser = fresher ? previous : next;
    // Credits and their redemption target travel together. A failed credit
    // probe must not erase a successful read from another environment.
    const creditSource = creditSources.get(key);
    const { asOf: _asOf, notice: _notice, incident: _incident, ...known } = previous;
    const incident = incidents.get(key)?.incident;
    accounts.set(key, {
      ...known,
      ...(winner.asOf === undefined ? {} : { asOf: winner.asOf }),
      ...(winner.notice === undefined ? {} : { notice: winner.notice }),
      sourceKeys: [...new Set([...previous.sourceKeys, ...next.sourceKeys])],
      displayName: previous.displayName ?? next.displayName,
      primary: previous.primary || next.primary,
      plan: previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      ...((previous.iconUrl ?? next.iconUrl) === undefined
        ? {}
        : { iconUrl: previous.iconUrl ?? next.iconUrl }),
      // Hidden only when every instance that has a say hides it.
      ...((previous.hideRing ?? next.hideRing) === undefined
        ? {}
        : { hideRing: (previous.hideRing ?? true) && (next.hideRing ?? true) }),
      ...(incident === undefined ? {} : { incident }),
      environments,
      // A hub only names the account when no environment has it natively.
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        windows: mergeLiveWindowHistory(winner, loser),
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
  const instanceKeys = sameInstanceKeys(
    presentations,
    (provider) => resolveKey(nativeReport(provider)) ?? unnamedAccountKey(provider),
  );
  const keyOf = (source: string, provider: ServerProvider) =>
    resolveKey(nativeReport(provider)) ??
    unnamedAccountKey(provider) ??
    instanceKeys.get(source) ??
    source;
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    const providers = presentation.serverConfig?.providers ?? [];
    const primaryByDriver = new Map<ServerProvider["driver"], ProviderInstanceId>();
    for (const provider of providers) {
      if (
        !primaryByDriver.has(provider.driver) ||
        String(provider.instanceId) === String(provider.driver)
      ) {
        primaryByDriver.set(provider.driver, provider.instanceId);
      }
    }
    for (const provider of providersWithLimits(providers)) {
      if (!provider.usageLimits) continue;
      const signedOut = signInNotice(provider);
      const asOf =
        signedOut === null
          ? (olderReadingAt(provider.usageLimits) ?? awayAsOf(presentation, provider.usageLimits))
          : null;
      const notice = signedOut ?? (asOf === null ? limitsNotice(provider.usageLimits) : null);
      // Google subscriptions keep a plan row explaining why they have no windows.
      if (
        notice !== null &&
        (options?.withNotices !== true ||
          (provider.driver !== "antigravity" &&
            provider.usageLimits.requiredApiKey === undefined &&
            provider.usageLimits.unavailable?.reason === "unsupported"))
      ) {
        continue;
      }
      const source = `${environmentId}:${provider.instanceId}`;
      const mergeKey =
        signedOut !== null
          ? `${resolveKey(nativeReport(provider)) ?? source}:signed-out`
          : keyOf(source, provider);
      const live = (presentation.connection?.phase ?? "connected") === "connected";
      const reported = incidents.get(mergeKey);
      if (
        reported === undefined ||
        (live && !reported.live) ||
        (live === reported.live && reported.incident === undefined)
      )
        incidents.set(mergeKey, { incident: provider.incident, live });
      merge(mergeKey, {
        key: source,
        sourceKeys: [source],
        driver: provider.driver,
        displayName: provider.displayName?.trim() || null,
        primary: provider.instanceId === primaryByDriver.get(provider.driver),
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        ...(provider.iconUrl ? { iconUrl: provider.iconUrl } : {}),
        hideRing: provider.hideLimitRing === true,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        ...(provider.incident === undefined ? {} : { incident: provider.incident }),
        limits: provider.usageLimits,
        ...(asOf === null ? {} : { asOf }),
        ...(notice === null ? {} : { notice }),
      });
    }
  }
  // Every hub account, including those a native instance also knows: the hub
  // may hold a fresher read of the same subscription, and the merge above
  // keeps the redeem target consistent with whichever snapshot wins.
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        const asOf =
          olderReadingAt(account.usageLimits) ?? awayAsOf(presentation, account.usageLimits);
        const notice = asOf === null ? limitsNotice(account.usageLimits) : null;
        if (
          notice !== null &&
          !(
            options?.withNotices &&
            account.driver === "antigravity" &&
            account.usageLimits.unavailable?.reason === "unsupported"
          )
        )
          continue;
        const key = `${source.id}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(resolveKey(account) ?? key, {
          key,
          sourceKeys: [],
          driver: account.driver,
          displayName: account.email ? null : account.id.replace(/\.json$/i, ""),
          primary: false,
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
          ...(asOf === null ? {} : { asOf }),
          ...(notice === null ? {} : { notice }),
        });
      }
    }
  }
  return [...accounts.values()];
}

/**
 * What the pooled views cannot draw as a bar or a plan row: a hub that failed
 * to read, a run that just hit a limit. A plan whose probe read nothing is a
 * row of its own (`collectLimitAccounts` with `withNotices`). The environment
 * is named only when more than one is connected.
 */
export function collectLimitNotices(
  presentations: LimitPresentations,
  /** With the time, a run that just hit a provider's limit is named too. */
  now?: number,
): readonly string[] {
  // "OpenCode on Workstation", not "Workstation · OpenCode": that could also name an instance.
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${subject} on ${environmentLabel}` : subject;
  const notices: string[] = [];
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    // A run's limit error is fresher than the last probe, and API-key providers have no bars.
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (now === undefined || !provider.enabled) continue;
      const limitHit = activeProviderFailure(provider, now);
      if (limitHit?.kind !== "usage_limit") continue;
      const name = provider.displayName?.trim() || String(provider.driver);
      const left = limitHit.resetAt ? Date.parse(limitHit.resetAt) - now : Number.NaN;
      const reset = !Number.isFinite(left)
        ? ""
        : left < MINUTE
          ? "; resets momentarily"
          : `; resets in ${formatDuration(left)}`;
      notices.push(`${label(environmentLabel, name)}: A run hit the usage limit${reset}.`);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        notices.push(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.credits) {
        const credits = source.credits;
        notices.push(
          `${label(environmentLabel, source.label)}: $${credits.dollars.toFixed(2)} left · ${credits.defaultHours.toFixed(1)} default-hours / ${credits.largeHours.toFixed(1)} large-hours${credits.low ? " · Low credits" : ""}`,
        );
      } else if (source.accounts.length === 0) {
        notices.push(`${label(environmentLabel, source.label)}: No accounts reported.`);
      }
    }
  }
  return notices;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
}

/**
 * One window id across every account that reports it: the pooled share left,
 * pace against the clock, and the resets in the order they will land, each
 * with the share of the pool it hands back.
 */
export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  /** Fixed account positions across rows; a null window leaves a gap. */
  readonly columns: ReadonlyArray<{
    readonly account: LimitAccount;
    readonly window: ServerProviderUsageWindow | null;
  }>;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly limited?: boolean;
  readonly pace: LimitPace | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    /** Points of the pool the reset restores: the member's used share over the member count. */
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  /** One per section: the driver, or the driver with the added instance's account. */
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  /** The added instance's name; null where the provider's own name says it. */
  readonly label: string | null;
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
  /** Plans in this section with no numbers to show, each with its `notice`. */
  readonly unread: readonly LimitAccount[];
}

/** The mark for a limits section or ring: the first plan in it that has its own. */
export function limitPoolIconUrl(pool: Pick<LimitPool, "accounts" | "unread">): string | undefined {
  for (const account of pool.accounts) if (account.iconUrl) return account.iconUrl;
  for (const account of pool.unread) if (account.iconUrl) return account.iconUrl;
  return undefined;
}

/** Order provider limit windows for display (pairing Antigravity buckets, showing Cursor's two pools). */
export function displayProviderUsageWindows<
  W extends Pick<ServerProviderUsageWindow, "id" | "kind">,
>(driver: ServerProvider["driver"], windows: readonly W[]): readonly W[] {
  if (driver === "antigravity") {
    // Keep each model group's five-hour and weekly buckets next to one another.
    return [...windows].sort(
      (left, right) =>
        Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
        left.id
          .replace(/-(5h|weekly|quota)$/, "")
          .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
        WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
    );
  }
  if (driver !== "cursor") return windows;
  const hasAuto = windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = windows.some((window) => window.id === "apiPercentUsed");
  const hasBothPools = hasAuto && hasApi;
  return windows
    .filter((window) => !hasBothPools || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

/** Show Cursor's two usable pools instead of a combined percentage when both are available. */
export function displayLimitWindows(pool: LimitPool) {
  return displayProviderUsageWindows(pool.driver, pool.windows);
}

export function monthlyBudgetDetail(window: LimitPoolWindow): string | undefined {
  const budget = window.members[0]?.window.includedBudget;
  if (
    !budget ||
    !window.members.every(
      ({ window }) =>
        window.includedBudget?.amount === budget.amount &&
        window.includedBudget.currency === budget.currency,
    )
  ) {
    return undefined;
  }
  const amount = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: budget.currency,
    minimumFractionDigits: 0,
  }).format(budget.amount);
  return `of ${amount} a month`;
}

export function mistralPayAsYouGoNotices(windows: readonly LimitPoolWindow[]): string[] {
  return windows.flatMap((window) =>
    window.members.some(({ window }) => window.payAsYouGo === true)
      ? [
          `${window.label} pay-as-you-go is on at Mistral: ${window.label} use past the included amount is billed.`,
        ]
      : [],
  );
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

/**
 * Accounts grouped by driver, each with its windows pooled by kind and id.
 * Window ids are stable per provider, so a hub row and a native row for the
 * same window land in the same pool; the kind is part of the key because
 * Codex's `primary` is a position, not a duration (five hours on paid plans,
 * a month on Free/Go), and a monthly allowance must not average into a
 * five-hour pool. Pools order by kind, then first appearance.
 *
 * Accounts and columns share the session reset order, soonest first. When
 * no account reports a session window, use the first window by kind instead.
 * Missing reset times sort last, with account names and keys breaking ties.
 * Each window's reset list still follows its own clock.
 */
/**
 * The clock to read limits against: the caller's `now`, or the freshest
 * reading if that is newer. A view that holds `now` still between refreshes
 * still receives live readings during turns, and measuring those against an
 * older clock overstates the time left before each reset.
 */
export function limitsClock(accounts: readonly LimitAccount[], now: number): number {
  let clock = now;
  for (const account of accounts) {
    const checkedAt = Date.parse(account.limits.checkedAt);
    if (checkedAt > clock) clock = checkedAt;
  }
  return clock;
}

/**
 * How much each plan ran lately, keyed like an account's `sourceKeys`
 * (`environment:instance`): the `recentUse` hours its server reports.
 */
export function recentUseBySource(presentations: LimitPresentations): Map<string, number> {
  const use = new Map<string, number>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (provider.recentUse !== undefined && provider.recentUse > 0) {
        use.set(`${environmentId}:${provider.instanceId}`, provider.recentUse);
      }
    }
  }
  return use;
}

/** Each plan by its own recent use, most used first, whatever its provider. Ties keep their order. */
export function limitPoolsByUse<T extends Pick<LimitPool, "accounts" | "unread">>(
  pools: readonly T[],
  use: ReadonlyMap<string, number>,
): T[] {
  const useOf = (pool: T) => {
    const keys = new Set([...pool.accounts, ...pool.unread].flatMap((item) => item.sourceKeys));
    let total = 0;
    for (const key of keys) total += use.get(key) ?? 0;
    return total;
  };
  return pools
    .map((pool) => ({ pool, use: useOf(pool) }))
    .sort((left, right) => right.use - left.use)
    .map(({ pool }) => pool);
}

/**
 * With `use` (hours per source key, from {@link recentUseBySource}), providers
 * order by their plans' combined use and each provider's plans by their own,
 * most used first. Without it, or on a tie, providers keep the order they are
 * listed in and a provider's own plan leads its added ones.
 */
export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
  use?: ReadonlyMap<string, number>,
): readonly LimitPool[] {
  // Native accounts are independent choices. At most one shares the driver's
  // section with hub accounts; several machines can each call a different
  // account primary without making those subscriptions one allowance.
  const primaryByDriver = new Map<ServerProvider["driver"], LimitAccount>();
  for (const account of accounts) {
    if (account.environments.length === 0) continue;
    const previous = primaryByDriver.get(account.driver);
    if (!previous || (!previous.primary && account.primary)) {
      primaryByDriver.set(account.driver, account);
    }
  }
  const byDriver = new Map<ServerProvider["driver"], Map<string, LimitAccount[]>>();
  for (const account of accounts) {
    const added =
      account.environments.length > 0 && primaryByDriver.get(account.driver) !== account;
    const key = added ? `${account.driver}:${account.key}` : String(account.driver);
    const groups = byDriver.get(account.driver) ?? new Map<string, LimitAccount[]>();
    byDriver.set(account.driver, groups.set(key, [...(groups.get(key) ?? []), account]));
  }
  const useOf = (members: readonly LimitAccount[]): number => {
    if (use === undefined || use.size === 0) return 0;
    let total = 0;
    for (const key of new Set(members.flatMap((member) => member.sourceKeys))) {
      total += use.get(key) ?? 0;
    }
    return total;
  };
  // Sorting is stable: providers with equal use keep the order they are listed in.
  const drivers = [...byDriver]
    .map(([driver, groups]) => ({ driver, groups, use: useOf([...groups.values()].flat()) }))
    .sort((left, right) => right.use - left.use);
  return drivers.flatMap(({ driver, groups }) =>
    [...groups]
      // Most single sections use the driver's name. A registry agent or a Google plan
      // with only a notice needs its own name in the heading. Sibling plans always use theirs.
      .map(([key, members]) =>
        groups.size === 1
          ? {
              key: String(driver),
              members,
              label:
                driver === "acpRegistry" ||
                (driver === "antigravity" &&
                  members.length === 1 &&
                  members[0]?.notice !== undefined)
                  ? ((members.find((member) => member.primary) ?? members[0])?.displayName ?? null)
                  : null,
            }
          : key === String(driver)
            ? {
                key,
                members,
                label:
                  (members.find((member) => member.primary) ?? members[0])?.displayName ?? null,
              }
            : { key, members, label: accountLabel(members[0]!) },
      )
      .sort(
        (left, right) =>
          useOf(right.members) - useOf(left.members) ||
          // The provider's own section leads, named or not.
          Number(left.key !== String(driver)) - Number(right.key !== String(driver)) ||
          (left.label ?? "").localeCompare(right.label ?? "") ||
          left.key.localeCompare(right.key),
      )
      .map(({ key, label, members }): LimitPool => {
        const orderWindow = members
          .flatMap((account) => account.limits.windows)
          .sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind])[0];
        const orderReset = (account: LimitAccount) => {
          const window = account.limits.windows.find(
            (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
          );
          return (window ? resetMillis(window) : null) ?? Number.POSITIVE_INFINITY;
        };
        const sorted = [...members].sort(
          (left, right) =>
            Number(right.primary) - Number(left.primary) ||
            orderReset(left) - orderReset(right) ||
            accountSortName(left).localeCompare(accountSortName(right)) ||
            left.key.localeCompare(right.key),
        );
        const read = sorted.filter((account) => account.notice === undefined);
        return {
          key,
          driver,
          label,
          accounts: read,
          windows: poolWindows(read, now),
          unread: sorted.filter((account) => account.notice !== undefined),
        };
      }),
  );
}

/** What an added instance is called: the name the user gave it, else its email. */
function accountLabel(account: LimitAccount): string {
  return account.displayName ?? account.email ?? "Added account";
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

/**
 * Codex ids are slots, not allowances: a weekly-only plan reports its weekly
 * window as `primary`, other plans as `secondary`. Its windows pool by kind;
 * other drivers' ids name distinct allowances.
 */
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" ? window.kind : `${window.kind}:${window.id}`;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const window of account.limits.windows) {
      const pooled = poolKey(account.driver, window);
      // An account with two windows of one kind keeps the second apart.
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push({ account, window });
      else byKey.set(key, [{ account, window }]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    // Pooled Codex slots take the pool's own key, so the id stays the same
    // whichever account sorts first.
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    const usedPercent =
      members.reduce(
        (sum, m) => sum + (isUsageWindowLimited(m.window) ? 100 : m.window.usedPercent),
        0,
      ) / members.length;
    const limited = members.every((member) => isUsageWindowLimited(member.window));
    // Pace compares spend against the clock, so it is judged only over the
    // members that have a clock; a window with no reset would otherwise
    // count as spend with no time elapsed and skew the verdict. An older
    // reading's spend stopped at the time it was read, so it has no say.
    const timed = members.flatMap((m) => {
      if (m.account.asOf !== undefined) return [];
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: isUsageWindowLimited(m.window) ? 100 : m.window.usedPercent, elapsed: share }];
    });
    const timedUsed = timed.reduce((sum, t) => sum + t.used, 0) / timed.length;
    const meanElapsed =
      timed.length > 0 ? timed.reduce((sum, t) => sum + t.elapsed, 0) / timed.length : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        const used = isUsageWindowLimited(member.window) ? 100 : member.window.usedPercent;
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(used / members.length),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent,
      limited,
      remainingPercent: remainingPercent({ usedPercent, limited }),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      resets,
    };
  });
  return pools.sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind]);
}

/** The one-line status under a provider heading when there are no bars to draw. */
export function limitsNotice(limits: ServerProviderUsageLimits): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? "Could not read limits.";
  }
  return hasUsageReading(limits) ? null : "No limits reported.";
}

type UsageWindowAmount = Pick<ServerProviderUsageWindow, "usedPercent" | "limited">;

/** An explicit provider verdict takes precedence over its rounded percentage. */
export function isUsageWindowLimited(window: UsageWindowAmount): boolean {
  return window.limited ?? window.usedPercent >= 100;
}

export function isUsageWindowAlmostOut(window: UsageWindowAmount): boolean {
  return !isUsageWindowLimited(window) && window.usedPercent > 99;
}

/** Quota left, keeping fractional headroom rather than rounding it to zero. */
export function remainingPercent(window: UsageWindowAmount): number {
  if (isUsageWindowLimited(window)) return 0;
  const remaining = 100 - Math.max(0, Math.min(100, window.usedPercent));
  return remaining < 1 ? remaining : Math.round(remaining);
}

/** Rounded labels, without claiming an allowed window has no quota left. */
export function remainingPercentLabel(window: UsageWindowAmount): string {
  return isUsageWindowAlmostOut(window) ? "<1%" : `${remainingPercent(window)}%`;
}

export function usedPercentLabel(window: UsageWindowAmount): string {
  if (isUsageWindowLimited(window)) return "100% used";
  return isUsageWindowAlmostOut(window)
    ? "<1% left"
    : `${Math.round(Math.max(0, Math.min(100, window.usedPercent)))}% used`;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

function effectiveWindowStart(
  window: ServerProviderUsageWindow,
  resetsAt: number,
  lengthMs: number,
): number {
  const openedAt = resetsAt - lengthMs;
  const restarted = window.restartedAt === undefined ? Number.NaN : Date.parse(window.restartedAt);
  return Number.isFinite(restarted) && restarted > openedAt && restarted < resetsAt
    ? restarted
    : openedAt;
}

/** A reset that is this late may still come: these posts name a time of day at best. */
const RESET_GRACE_MS = 3 * 60 * MINUTE;

/**
 * When the early reset a provider announced should reach this limit, or null: none was, it has
 * come, it never came, or the limit's own reset is sooner. A late one is due any minute.
 */
export function announcedResetMillis(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  if (window.announcedResetAt === undefined) return null;
  const by = Date.parse(window.announcedResetAt);
  if (!Number.isFinite(by) || now >= by + RESET_GRACE_MS) return null;
  const at = Math.max(by, now + 15 * MINUTE);
  const own = resetMillis(window);
  return own !== null && own <= at ? null : at;
}

/** Puts a driver's announced early reset on the weekly and monthly limits it is still to reach. */
export function withAnnouncedReset<T extends Pick<ServerProviderUsageLimits, "windows">>(
  limits: T,
  announced: AnnouncedReset | undefined,
  now: number,
): T {
  if (announced === undefined && !limits.windows.some((window) => window.announcedResetAt))
    return limits;
  const saidAt = Date.parse(announced?.saidAt ?? "");
  return {
    ...limits,
    windows: limits.windows.map(({ announcedResetAt: _before, ...window }) => {
      if (
        announced === undefined ||
        !(Date.parse(announced.by) > saidAt) ||
        (window.kind !== "weekly" && window.kind !== "monthly") ||
        window.informational === true ||
        // The counter has started again since.
        (window.restartedAt !== undefined && Date.parse(window.restartedAt) > saidAt)
      )
        return window;
      const reset = { ...window, announcedResetAt: announced.by };
      return announcedResetMillis(reset, now) === null ? window : reset;
    }),
  };
}

/**
 * Use the earlier deadline for forecasts without changing the provider's reported reset.
 */
export function untilAnnouncedReset(
  window: ServerProviderUsageWindow,
  now: number,
): ServerProviderUsageWindow {
  const at = announcedResetMillis(window, now);
  if (at === null) return window;
  const { announcedResetAt: _said, resetsAt: _own, windowDurationMins: _whole, ...rest } = window;
  const own = resetMillis(window);
  const minutes = window.windowDurationMins ?? (window.kind === "weekly" ? 7 * 24 * 60 : 0);
  const start = own === null || minutes <= 0 ? null : own - minutes * MINUTE;
  return {
    ...rest,
    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
    ...(start === null || start >= at
      ? {}
      : { windowDurationMins: Math.max(1, Math.round((at - start) / MINUTE)) }),
  };
}

/** When a weekly counter last started from zero: its reset, or a restart since. */
export function weeklyWindowStart(window: ServerProviderUsageWindow): number | undefined {
  const reset = resetMillis(window);
  return reset === null
    ? undefined
    : effectiveWindowStart(window, reset, (window.windowDurationMins ?? 7 * 24 * 60) * MINUTE);
}

/**
 * The account-wide weekly window running now, with its start and end. The reset of a limit
 * for one model family is not an account-wide period.
 */
export function currentAccountWeek(
  windows: readonly ServerProviderUsageWindow[],
  now: number,
):
  | { readonly window: ServerProviderUsageWindow; readonly start: number; readonly end: number }
  | undefined {
  for (const window of windows) {
    if (window.kind !== "weekly" || window.modelIds || window.providerIds || window.informational)
      continue;
    const end = resetMillis(window);
    const start = weeklyWindowStart(window);
    if (end !== null && start !== undefined && start <= now && end > now && now - start < 32 * DAY)
      return { window, start, end };
  }
  return undefined;
}

/** Elapsed share of the window, 0..1, or null when its length or reset is unknown or passed. */
export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || resetsAt <= now || window.windowDurationMins === undefined) return null;
  const fullLength = window.windowDurationMins * MINUTE;
  if (fullLength <= 0) return null;
  const start = effectiveWindowStart(window, resetsAt, fullLength);
  const length = resetsAt - start;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (now - start) / length));
}

export type LimitPace = "ahead" | "on" | "under";

/**
 * Usage against the clock. Spending evenly leaves the same share of quota as
 * there is time left in the window; within five points of that counts as on
 * pace, further ahead means the window may run dry first.
 */
export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

/** Average consumption since this window opened, without rounding the remaining quota. */
export function projectUsageWindow(
  window: ServerProviderUsageWindow,
  now: number,
): { readonly kind: "runsOut"; readonly at: number } | { readonly kind: "lasts" } | null {
  const reset = resetMillis(window);
  const duration =
    window.windowDurationMins ??
    (window.kind === "weekly"
      ? 7 * 24 * 60
      : window.kind === "session"
        ? 5 * 60
        : window.kind === "monthly" && reset !== null
          ? (reset -
              DateTime.toEpochMillis(
                DateTime.subtract(DateTime.makeUnsafe(reset), { months: 1 }),
              )) /
            MINUTE
          : 0);
  if (
    reset === null ||
    reset <= now ||
    duration <= 0 ||
    !Number.isFinite(duration) ||
    !Number.isFinite(now) ||
    !Number.isFinite(window.usedPercent)
  )
    return null;
  const start = effectiveWindowStart(window, reset, duration * MINUTE);
  const elapsed = now - start;
  if (elapsed <= 0) return null;
  if (isUsageWindowLimited(window)) return { kind: "runsOut", at: now };
  const used = Math.max(0, Math.min(100, window.usedPercent));
  if (used === 0) return { kind: "lasts" };
  const at = now + ((100 - used) * elapsed) / used;
  return at < reset ? { kind: "runsOut", at } : { kind: "lasts" };
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** `2h 13m`, `3d 4h`, `12m`. */
export function formatDuration(ms: number): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** A countdown or the status of the reported reset time. */
export function formatResetsIn(window: ServerProviderUsageWindow, now: number): string | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return "reset time passed";
  if (resetsAt - now < MINUTE) return "Resets momentarily";
  return `resets in ${formatDuration(resetsAt - now)}`;
}

/** Limit commands are served by T3 from the same snapshots as Usage → Limits. */
export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

/** Handled by the client without sending a turn; anything with arguments stays an ordinary prompt. */
export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

/**
 * Whether Limits has anything to say about this driver. A source that failed to
 * read keeps no accounts, so its error counts for every driver rather than
 * disappearing until the next successful refresh.
 */
export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) ||
        (source.error !== undefined && source.accounts.length === 0),
    )
  );
}

/**
 * The drivers a set of sources would offer the command to, where a source that
 * failed to read counts for every driver. Two snapshots with the same coverage
 * need no catalog republish, however much their quotas moved.
 */
export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        source.error !== undefined && source.accounts.length === 0
          ? ["*"]
          : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  return providers.map((provider) => {
    if (!hasProviderUsageLimits(provider.driver, providers, sources)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/**
 * Only the next credit has a reported expiry. Once it passes, even a larger
 * cached balance cannot establish that another credit is still redeemable.
 */
export function currentResetCredits(credits: ServerProviderResetCredits | undefined, now: number) {
  if (credits?.nextExpiresAt && Date.parse(credits.nextExpiresAt) <= now) return undefined;
  return credits;
}

/** A point-in-time report; never refreshes or guesses which pooled account serves a turn. */
export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected || !hasProviderUsageLimits(selected.driver, providers, sources)) return null;
  const native = providersWithLimits(providers).filter(
    (provider) => provider.driver === selected.driver,
  );
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  const nativeAccounts = new Set(
    native.flatMap((provider) => {
      const key = resolveKey(nativeReport(provider));
      return key &&
        !isSignedOutProvider(provider) &&
        provider.usageLimits &&
        hasUsageReading(provider.usageLimits) &&
        !provider.usageLimits.unavailable
        ? [key]
        : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const provider of native) {
    if (!provider.usageLimits) continue;
    const signedOut = signInNotice(provider);
    const key = resolveKey(nativeReport(provider));
    const hubCredits = sources
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    // Two independent decisions. Which balance to *display* follows whichever
    // snapshot is fresher. Which path to *redeem through* always prefers the
    // hub, because only the hub path clears the routing cooldown it holds for
    // that account; redeeming natively against the same account resets the
    // subscription upstream but leaves the hub refusing to route to it until
    // its own cooldown expires. A hub credit id that a fresher native redeem
    // already spent comes back as `alreadyRedeemed`, which still clears the
    // cooldown, so preferring it is safe even when the hub snapshot is stale.
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!provider.usageLimits.resetCredits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(provider.usageLimits.checkedAt));
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: {
        ...provider.usageLimits,
        resetCredits: showHubCredits
          ? hubCredits.account.usageLimits.resetCredits
          : signedOut === null
            ? provider.usageLimits.resetCredits
            : undefined,
        ...(signedOut === null
          ? {}
          : { unavailable: { reason: "probeFailed" as const, message: signedOut } }),
      },
    });
  }
  for (const source of sources) {
    const matching = source.accounts.filter((account) => account.driver === selected.driver);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccounts.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${account.id}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: account.usageLimits,
      });
    }
    // A source that failed to read has no accounts left to match on, so its
    // error is reported to every provider rather than silently dropped.
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return {
    createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    accounts: accounts.map((account) => ({
      ...account,
      limits: {
        ...account.limits,
        resetCredits: currentResetCredits(account.limits.resetCredits, now),
      },
    })),
    notices,
  };
}
