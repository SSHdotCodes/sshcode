import type {
  ProviderDriverKind,
  ServerProvider,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { USAGE_CLOCK_SKEW_MS } from "@t3tools/provider-core/server/usageLimits";
import { isUsageWindowLimited } from "@t3tools/shared/usageLimits";

// Two default health checks leave room for an in-flight probe.
export const USAGE_LIMIT_STALE_AFTER_MS = 10 * 60_000;
// Short-term unit balances (such as daily magicubes) expire after one day.
export const USAGE_BALANCE_MAX_AGE_MS = 24 * 60 * 60_000;

export function isUsageLimitReadingStale(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits,
  now: number,
): boolean {
  if (driver === "antigravity" && limits.unavailable?.reason === "unsupported") return false;
  const checkedAt = Date.parse(limits.checkedAt);
  return (
    !Number.isFinite(checkedAt) ||
    checkedAt > now + USAGE_CLOCK_SKEW_MS ||
    now - checkedAt > USAGE_LIMIT_STALE_AFTER_MS ||
    limits.windows.some(
      (window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now,
    )
  );
}

/** A plan can be reset early, renewed or upgraded, which a reading this old does not know. */
const USED_UP_HOLDS_MS = 60 * 60_000;

/**
 * For a choice between plans: a limit an old reading calls used up counts as nearly used up, so
 * the plan comes last instead of not at all.
 */
export function withoutOldVerdicts(provider: ServerProvider, now: number): ServerProvider {
  const limits = provider.usageLimits;
  if (
    limits === undefined ||
    now - Date.parse(limits.checkedAt) <= USED_UP_HOLDS_MS ||
    !limits.windows.some(isUsageWindowLimited)
  )
    return provider;
  return {
    ...provider,
    usageLimits: {
      ...limits,
      windows: limits.windows.map((window) =>
        isUsageWindowLimited(window) ? { ...window, limited: false, usedPercent: 99 } : window,
      ),
    },
  };
}

function usableWindows(limits: ServerProviderUsageLimits, readAt: number, now: number) {
  return limits.windows.filter((window) => {
    if (window.resetsAt !== undefined) return Date.parse(window.resetsAt) > now;
    const length = (window.windowDurationMins ?? 0) * 60_000;
    return length === 0 || readAt + length > now;
  });
}

function usableBalance(limits: ServerProviderUsageLimits, readAt: number, now: number) {
  return limits.balance !== undefined && now - readAt < USAGE_BALANCE_MAX_AGE_MS
    ? limits.balance
    : undefined;
}

/** A saved reading can paint the rings during startup, using its original timestamps. */
export function usageReadingWhileRefreshing(
  last: ServerProviderUsageLimits | undefined,
  now: number,
): ServerProviderUsageLimits | undefined {
  if (!last || last.unavailable?.reason === "unsupported") return undefined;
  const readAt = Date.parse(last.checkedAt);
  if (!Number.isFinite(readAt) || readAt > now) return undefined;
  const windows = usableWindows(last, readAt, now).map(
    ({
      recentPercentPerHour: _pace,
      recentUsageFlat: _flat,
      recentPaceComparison: _comparison,
      ...window
    }) => window,
  );
  const balance = usableBalance(last, readAt, now);
  if (windows.length === 0 && balance === undefined) return undefined;
  const {
    unavailable: _unavailable,
    resetCredits: _resetCredits,
    balance: _balance,
    ...reading
  } = last;
  return {
    ...reading,
    windows,
    ...(balance === undefined ? {} : { balance }),
    refreshing: true,
  };
}

/**
 * What an instance publishes when its probe could not read any limits: the windows of its last
 * reading, still dated `checkedAt` when they were read, beside the failure's notice. Clients tell
 * this older reading from a live one by `unavailable.reason === "probeFailed"` with windows.
 *
 * A window whose reset has passed no longer means anything and is dropped, as is an undated one
 * a whole window length older than now. Unit balances expire after one day. With nothing left,
 * the failure is published as it is. Live readings and `unsupported` never come through here,
 * and `last` may itself be such an older reading, which then only loses windows.
 *
 * A live reading younger than the stale limit still stands as it was: the probe runs every few
 * minutes, and one slow answer is no reason to grey out numbers read moments ago.
 */
export function withLastUsageReading(
  failed: ServerProviderUsageLimits,
  last: ServerProviderUsageLimits | undefined,
  now: number,
): ServerProviderUsageLimits {
  if (
    failed.unavailable?.reason !== "probeFailed" ||
    failed.windows.length > 0 ||
    failed.balance !== undefined
  )
    return failed;
  if (last === undefined || last.unavailable?.reason === "unsupported") return failed;
  const readAt = Date.parse(last.checkedAt);
  if (!Number.isFinite(readAt) || readAt > now) return failed;
  if (last.unavailable === undefined && now - readAt <= USAGE_LIMIT_STALE_AFTER_MS) {
    const current = last.windows.filter(
      (window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
    );
    if (current.length > 0 || last.balance !== undefined)
      return current.length === last.windows.length ? last : { ...last, windows: current };
  }
  // The measured pace belonged to that moment; pace warnings must not fire from it.
  const windows = usableWindows(last, readAt, now).map(
    ({
      recentPercentPerHour: _pace,
      recentUsageFlat: _flat,
      recentPaceComparison: _comparison,
      ...window
    }) => window,
  );
  const balance = usableBalance(last, readAt, now);
  if (windows.length === 0 && balance === undefined) return failed;
  return {
    ...failed,
    checkedAt: last.checkedAt,
    windows,
    ...(balance === undefined ? {} : { balance }),
    ...(last.credentialFingerprint ? { credentialFingerprint: last.credentialFingerprint } : {}),
  };
}
