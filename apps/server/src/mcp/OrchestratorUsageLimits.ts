import {
  activeProviderFailure,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  type ServerProvider,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { recentUsageRunOut } from "@t3tools/shared/usageLimitForecast";
import {
  currentResetCredits,
  formatCompactUsageBalance,
  untilAnnouncedReset,
} from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { accountUnavailable } from "../provider/accountAvailability.ts";
import {
  isUsageLimitReadingStale,
  USAGE_LIMIT_STALE_AFTER_MS,
} from "../provider/usageLimitFreshness.ts";

export const UsageLimitsInput = Schema.Struct({
  providerInstanceId: Schema.optional(ProviderInstanceId).annotate({
    description:
      "Only this provider instance; omit to include all instances and extra usage sources.",
  }),
  includeDetails: Schema.optional(Schema.Boolean).annotate({
    description: "Add check times, model ids and window lengths.",
  }),
});

// An agent choosing a provider has no use for what only the Usage page shows, such as each
// day's rise or last week at this hour.
const {
  dailyRise: _dailyRise,
  lastWeekUsedPercent: _lastWeek,
  recentUsageFlat: _flat,
  recentPaceComparison: _comparison,
  id: _id,
  includedBudget: _includedBudget,
  payAsYouGo: _payAsYouGo,
  informational: _informational,
  ...agentWindowFields
} = ServerProviderUsageWindow.fields;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Minute counts are only attached inside this horizon; a later run-out keeps its timestamp. */
const RUN_OUT_MINUTES_WITHIN_MS = 3 * HOUR_MS;
/** The limits forecast calls a reset this close "soon" rather than a later day. */
const UNUSED_EXPIRES_WITHIN_MS = 12 * HOUR_MS;

/**
 * One account's measured pace. Figures are copied from that account's own
 * reading: a stale, unavailable, or unmeasured reading keeps the note and
 * omits them.
 */
const UsageLimitPace = Schema.Struct({
  note: Schema.String,
  label: Schema.optional(Schema.String),
  pointsPerHour: Schema.optional(Schema.Number),
  runsOutAt: Schema.optional(IsoDateTime),
  unusedExpiresAt: Schema.optional(IsoDateTime),
});

const Window = Schema.Struct({
  ...agentWindowFields,
  runOutInMinutes: Schema.optional(Schema.Number),
  /** `pace` below for this window alone, in the words a chat's agent reads. */
  recentPace: Schema.optional(Schema.String),
});
const ResetCredits = Schema.Struct({
  availableCount: Schema.Number,
  nextExpiresAt: Schema.optional(IsoDateTime),
});
// Optional below: a chat's agent gets these only with includeDetails, or when they say something.
const Reading = Schema.Struct({
  checkedAt: Schema.optionalKey(IsoDateTime),
  stale: Schema.optionalKey(Schema.Boolean),
  unavailable: ServerProviderUsageLimits.fields.unavailable,
  windows: Schema.Array(Window),
  resetCredits: Schema.optional(ResetCredits),
  externalUsage: ServerProviderUsageLimits.fields.externalUsage,
  balance: Schema.optional(Schema.String),
  pace: Schema.optional(UsageLimitPace).annotate({
    description:
      "Measured account pace. Stale data or missing history yields a reason and no figures.",
  }),
});

const ProviderReading = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driver: Schema.optionalKey(ProviderDriverKind),
  displayName: Schema.String,
  ...Reading.fields,
  accountUnavailable: Schema.optional(
    Schema.Struct({ reason: Schema.String, recheckAt: Schema.optional(IsoDateTime) }),
  ),
  recentLimit: Schema.optional(
    Schema.Struct({ occurredAt: IsoDateTime, resetAt: Schema.optional(IsoDateTime) }),
  ),
  incident: Schema.optional(Schema.String),
});
const PooledAccount = Schema.Struct({
  accountId: Schema.String,
  driver: ProviderDriverKind,
  displayName: Schema.optionalKey(Schema.String),
  ...Reading.fields,
});
const Source = Schema.Struct({
  sourceId: Schema.String,
  kind: UsageLimitSourceSnapshot.fields.kind,
  credits: UsageLimitSourceSnapshot.fields.credits,
  displayName: Schema.String,
  checkedAt: Schema.optionalKey(IsoDateTime),
  stale: Schema.optionalKey(Schema.Boolean),
  unavailable: Schema.optional(Schema.String),
  accounts: Schema.Array(PooledAccount),
});

export const UsageLimitsResult = Schema.Struct({
  createdAt: IsoDateTime,
  providers: Schema.Array(ProviderReading),
  /** Instances that report no limits and have nothing else to say. */
  withoutLimits: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  sources: Schema.Array(Source),
});
export type UsageLimitsResult = typeof UsageLimitsResult.Type;

/** A chat's agent reads each limit as one line: `Weekly 63.4% used, +1.2/h, resets 03-06 22:10Z`. */
const inLines = {
  windows: Schema.Array(Schema.Union([Schema.String, Window])),
  resetCredits: Schema.optional(Schema.Union([Schema.String, ResetCredits])),
};
/** `usage_limits` as a tool answers it: whole, or in the short form above. */
export const UsageLimitsAnswer = Schema.Struct({
  ...UsageLimitsResult.fields,
  providers: Schema.Array(
    Schema.Struct({
      ...ProviderReading.fields,
      ...inLines,
      displayName: Schema.optionalKey(Schema.String),
    }),
  ),
  sources: Schema.Array(
    Schema.Struct({
      ...Source.fields,
      accounts: Schema.Array(Schema.Struct({ ...PooledAccount.fields, ...inLines })),
    }),
  ),
});
export type UsageLimitsAnswer = typeof UsageLimitsAnswer.Type;

function isStale(checkedAt: string, now: number): boolean {
  return now - Date.parse(checkedAt) > USAGE_LIMIT_STALE_AFTER_MS;
}

function iso(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

/** Same minute rounding as `runOutInMinutes`, and only while that field is present. */
function runOutMinutes(runOutAt: number, now: number): number | undefined {
  if (runOutAt - now > RUN_OUT_MINUTES_WITHIN_MS) return undefined;
  return Math.max(1, Math.round((runOutAt - now) / MINUTE_MS));
}

function formatPoints(rate: number): string {
  return String(Math.round(rate * 1000) / 1000);
}

/** Same change planPace calls on the Limits page: 4 points, or a quarter of the faster half hour. */
function paceTrend(comparison: { readonly previous: number; readonly latest: number }): string {
  const { previous, latest } = comparison;
  const changed = Math.abs(latest - previous) >= Math.max(4, Math.max(previous, latest) * 0.25);
  const trend = changed ? (latest > previous ? "Picking up" : "Slowing") : "Similar pace";
  return `${trend}, ${formatPoints(previous)} → ${formatPoints(latest)} percentage points/h`;
}

/** `03-06 22:10Z`. The answer's `createdAt` says which year. */
export const shortTime = (at: string): string =>
  at.replace(/^\d{4}-(\d\d-\d\d)T(\d\d:\d\d)(?::[\d.]+)?Z$/u, "$1 $2Z");

/** Percentage points an hour, to two digits. */
export const shortRate = (perHour: number): string => `+${Number(perHour.toPrecision(2))}/h`;

function resetMillis(resetsAt: string | undefined): number | null {
  if (resetsAt === undefined) return null;
  const at = Date.parse(resetsAt);
  return Number.isFinite(at) ? at : null;
}

interface MeasuredPace {
  readonly label: string;
  readonly pointsPerHour?: number;
  readonly runsOutAt?: number;
  readonly unusedExpiresAt?: number;
  readonly sentence: string;
  /** The same figures for a line that already names the window, its use and its reset. */
  readonly short: string;
}

/** Pace for one window, from the rates already stored on it. */
function measuredPace(reported: ServerProviderUsageWindow, now: number): MeasuredPace | undefined {
  const window = untilAnnouncedReset(reported, now);
  if (window.informational || window.limited || window.usedPercent >= 100) return undefined;
  const reset = resetMillis(window.resetsAt);
  if (reset !== null && reset <= now) return undefined;
  const rate = window.recentPercentPerHour;
  const flat = window.recentUsageFlat === true;
  const comparison = window.recentPaceComparison;
  const comparable =
    comparison !== undefined && Math.max(comparison.previous, comparison.latest) > 0;
  const runOutAt = recentUsageRunOut(window, now);
  if (rate === undefined && !flat && !comparable && runOutAt === null) return undefined;

  const parts: string[] = [];
  const short: string[] = [];
  if (rate !== undefined) {
    parts.push(`${formatPoints(rate)} percentage points/h`);
    short.push(shortRate(rate));
  }
  if (comparable && comparison) {
    const { previous, latest } = comparison;
    const changed = Math.abs(latest - previous) >= Math.max(4, Math.max(previous, latest) * 0.25);
    if (changed || rate === undefined) {
      parts.push(paceTrend(comparison));
      short.push(`last hour ${shortRate(previous)} then ${shortRate(latest)}`);
    }
  } else if (rate === undefined && flat) {
    parts.push("no rise in at least 30 min");
    short.push("no rise in 30 min");
  }
  let unusedExpiresAt: number | undefined;
  if (runOutAt !== null) {
    const minutes = runOutMinutes(runOutAt, now);
    parts.push(
      minutes === undefined
        ? "runs out before its reset"
        : `runs out in ${minutes} min, before its reset`,
    );
    short.push(`runs out ${shortTime(iso(runOutAt))}`);
  } else if (
    reset !== null &&
    reset - now <= UNUSED_EXPIRES_WITHIN_MS &&
    100 - window.usedPercent >= 1 &&
    (flat || rate !== undefined)
  ) {
    unusedExpiresAt = reset;
    parts.push("unused allowance expires at the reset");
  }
  // Agents read this often: a window that stands still is only worth a word when it expires.
  const still = rate === undefined && !comparable && flat;
  if (parts.length === (still ? 1 : 0)) return undefined;
  return {
    label: window.label,
    ...(rate === undefined ? {} : { pointsPerHour: rate }),
    ...(runOutAt === null ? {} : { runsOutAt: runOutAt }),
    ...(unusedExpiresAt === undefined ? {} : { unusedExpiresAt }),
    sentence: `${window.label}: ${parts.join(", ")}.`,
    short: short.join(", "),
  };
}

function bankedResetExpiry(
  limits: ServerProviderUsageLimits,
  now: number,
): { readonly expiresAt: number; readonly sentence: string } | undefined {
  const credits = limits.resetCredits;
  if (credits === undefined || credits.availableCount <= 0 || credits.nextExpiresAt === undefined) {
    return undefined;
  }
  const expiresAt = Date.parse(credits.nextExpiresAt);
  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= now ||
    expiresAt - now > UNUSED_EXPIRES_WITHIN_MS
  ) {
    return undefined;
  }
  const count = credits.availableCount;
  return {
    expiresAt,
    sentence:
      count === 1
        ? "1 unused banked reset expires soon."
        : `${count} unused banked resets expire soon.`,
  };
}

/**
 * A short reading of pace already measured for this account. Accounts are
 * never matched against each other, and a stale reading contributes no rate.
 */
function paceGuidance(
  limits: ServerProviderUsageLimits,
  stale: boolean,
  now: number,
): typeof UsageLimitPace.Type | undefined {
  if (limits.unavailable?.reason === "unsupported") return undefined;
  if (stale) {
    return { note: "Stale reading; pace is not current." };
  }
  if (limits.unavailable !== undefined) {
    return { note: "Limits unavailable; pace is not current." };
  }
  const measured = limits.windows
    .flatMap((window) => {
      const pace = measuredPace(window, now);
      return pace === undefined ? [] : [pace];
    })
    .sort(
      (left, right) =>
        (left.runsOutAt ?? Number.POSITIVE_INFINITY) -
          (right.runsOutAt ?? Number.POSITIVE_INFINITY) ||
        (left.unusedExpiresAt ?? Number.POSITIVE_INFINITY) -
          (right.unusedExpiresAt ?? Number.POSITIVE_INFINITY) ||
        (right.pointsPerHour ?? 0) - (left.pointsPerHour ?? 0),
    );
  const credit = bankedResetExpiry(limits, now);
  // Most accounts most of the time: standing still, or nothing measured yet.
  if (measured.length === 0 && credit === undefined) return undefined;
  const shown = measured.slice(0, 2);
  const extra = measured.length - shown.length;
  const note = [
    ...shown.map((window) => window.sentence),
    ...(extra > 0
      ? [`${extra} more ${extra === 1 ? "window has" : "windows have"} measured pace.`]
      : []),
    ...(credit === undefined ? [] : [credit.sentence]),
  ].join(" ");
  const primary = shown[0];
  const expiries = [primary?.unusedExpiresAt, credit?.expiresAt].filter(
    (at): at is number => at !== undefined,
  );
  const unusedExpiresAt = expiries.length === 1 ? expiries[0] : undefined;
  return {
    note,
    ...(primary === undefined ? {} : { label: primary.label }),
    ...(primary?.pointsPerHour === undefined ? {} : { pointsPerHour: primary.pointsPerHour }),
    ...(primary?.runsOutAt === undefined ? {} : { runsOutAt: iso(primary.runsOutAt) }),
    ...(unusedExpiresAt === undefined ? {} : { unusedExpiresAt: iso(unusedExpiresAt) }),
  };
}

function reading(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits,
  now: number,
): typeof Reading.Type {
  // The compact answer omits the pace note, so flag a cached reading there too.
  const stale = limits.refreshing === true || isUsageLimitReadingStale(driver, limits, now);
  const current = !stale && limits.unavailable === undefined;
  const windows = limits.windows.map((window) => {
    const {
      dailyRise: _rise,
      lastWeekUsedPercent: _lastWeek,
      recentUsageFlat: _flat,
      recentPaceComparison: _comparison,
      id: _id,
      includedBudget: _budget,
      payAsYouGo: _overage,
      informational: _informational,
      ...fields
    } = window;
    const runOutAt = current ? recentUsageRunOut(window, now) : null;
    const runOutInMinutes = runOutAt === null ? undefined : runOutMinutes(runOutAt, now);
    const recentPace = current ? measuredPace(window, now)?.short : undefined;
    return {
      ...fields,
      ...(runOutInMinutes === undefined ? {} : { runOutInMinutes }),
      ...(recentPace === undefined ? {} : { recentPace }),
    };
  });
  const credits = currentResetCredits(limits.resetCredits, now);
  const pace = paceGuidance(limits, stale, now);
  return {
    checkedAt: limits.checkedAt,
    stale,
    ...(limits.unavailable === undefined ? {} : { unavailable: limits.unavailable }),
    windows,
    ...(credits
      ? {
          resetCredits: {
            availableCount: credits.availableCount,
            ...(credits.nextExpiresAt ? { nextExpiresAt: credits.nextExpiresAt } : {}),
          },
        }
      : {}),
    ...(limits.externalUsage ? { externalUsage: limits.externalUsage } : {}),
    ...(limits.balance === undefined ? {} : { balance: formatCompactUsageBalance(limits.balance) }),
    ...(pace === undefined ? {} : { pace }),
  };
}

export const incidentNote = (incident: ServerProvider["incident"]): string | undefined => {
  if (!incident) return undefined;
  const parts = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "UTC",
  }).formatToParts(DateTime.toDate(DateTime.makeUnsafe(incident.since)));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  const at = `${part("month")} ${part("day")}, ${part("hour")}:${part("minute")} ${part("dayPeriod").toUpperCase()} UTC`;
  return `${incident.impact} incident since ${at}`;
};

/** Reads only materialized snapshots, without probing providers or exposing credential identities. */
export function collectUsageLimits(
  providers: readonly ServerProvider[],
  sources: readonly UsageLimitSourceSnapshot[],
  now: number,
  input: typeof UsageLimitsInput.Type,
): UsageLimitsResult {
  return {
    createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    providers: providers.flatMap((provider) => {
      const account = accountUnavailable(provider, now);
      if (
        !provider.enabled ||
        (!provider.usageLimits && !account) ||
        (input.providerInstanceId !== undefined && input.providerInstanceId !== provider.instanceId)
      ) {
        return [];
      }
      const signedOut = provider.auth?.status === "unauthenticated";
      const unavailableAccount =
        account ?? (signedOut ? { reason: "Provider is not authenticated." } : undefined);
      const displayName = provider.displayName?.trim() || String(provider.driver);
      const limits =
        provider.usageLimits && !signedOut
          ? reading(provider.driver, provider.usageLimits, now)
          : {
              checkedAt: provider.usageLimits?.checkedAt ?? provider.checkedAt,
              stale: signedOut ? true : isStale(provider.checkedAt, now),
              windows: [],
            };
      // A run that just hit the limit is fresher than the last quota probe.
      const limitedRun = activeProviderFailure(provider, now);
      const incident = incidentNote(provider.incident);
      return [
        {
          providerInstanceId: provider.instanceId,
          driver: provider.driver,
          displayName,
          ...limits,
          ...(unavailableAccount
            ? { accountUnavailable: unavailableAccount }
            : limitedRun?.kind === "usage_limit"
              ? {
                  recentLimit: {
                    occurredAt: limitedRun.occurredAt,
                    ...(limitedRun.resetAt ? { resetAt: limitedRun.resetAt } : {}),
                  },
                }
              : {}),
          ...(incident === undefined ? {} : { incident }),
        },
      ];
    }),
    // A pooled source account is not a runnable provider instance. Do not
    // imply a routing relationship when an instance filter is supplied.
    sources:
      input.providerInstanceId === undefined
        ? sources.map((source) => ({
            sourceId: source.id,
            kind: source.kind,
            displayName: source.label,
            ...(source.credits ? { credits: source.credits } : {}),
            checkedAt: source.checkedAt,
            stale: isStale(source.checkedAt, now),
            ...(source.error === undefined ? {} : { unavailable: source.error }),
            accounts: source.accounts.map((account, index) => {
              const hasEmail = account.id.includes("@");
              const accountId = hasEmail ? `account-${index + 1}` : account.id;
              const accountLabel = hasEmail ? `Account ${index + 1}` : account.id;
              return {
                accountId,
                driver: account.driver,
                displayName: `${source.label} / ${accountLabel}`,
                ...reading(account.driver, account.usageLimits, now),
              };
            }),
          }))
        : [],
  };
}
