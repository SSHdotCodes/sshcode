import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  usageReadingWhileRefreshing,
  withLastUsageReading,
  withoutOldVerdicts,
} from "./usageLimitFreshness.ts";

const HOUR = 3_600_000;
const BASE = Date.parse("2026-11-20T22:23:25.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(BASE + hours * HOUR));
const NOW = Date.parse(at(2));

const failed = makeUnavailableUsageLimits({
  checkedAt: at(2),
  reason: "probeFailed",
  message: "Antigravity's limits show again the next time it runs.",
});

const last: ServerProviderUsageLimits = {
  checkedAt: at(0),
  credentialFingerprint: "google-account",
  resetCredits: { availableCount: 1 },
  windows: [
    {
      id: "gemini-5h",
      kind: "session",
      label: "Gemini · 5-hour",
      usedPercent: 40,
      resetsAt: at(1),
      windowDurationMins: 300,
    },
    {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini · Weekly",
      usedPercent: 52,
      resetsAt: at(100),
      windowDurationMins: 7 * 24 * 60,
      recentPercentPerHour: 3,
    },
    // Untouched buckets report no reset: one window length after the reading it says nothing.
    {
      id: "3p-5h",
      kind: "session",
      label: "Claude & GPT (shared) · 5-hour",
      usedPercent: 0,
      windowDurationMins: 60,
    },
    {
      id: "3p-weekly",
      kind: "weekly",
      label: "Claude & GPT (shared) · Weekly",
      recentUsageFlat: true,
      recentPaceComparison: { previous: 6, latest: 0 },
      usedPercent: 0,
      windowDurationMins: 7 * 24 * 60,
    },
  ],
};

describe("withLastUsageReading", () => {
  it("serves the last reading, dated when it was read, without windows whose reset passed", () => {
    const served = withLastUsageReading(failed, last, NOW);

    expect(served.checkedAt).toBe(last.checkedAt);
    expect(served.unavailable).toEqual(failed.unavailable);
    expect(served.windows.map((window) => window.id)).toEqual(["gemini-weekly", "3p-weekly"]);
    expect(served.windows[0]?.usedPercent).toBe(52);
    // A pace from hours ago must not raise run-out warnings, nor an old credit offer a redeem.
    expect(served.windows[0]?.recentPercentPerHour).toBeUndefined();
    expect(served.windows[1]?.recentUsageFlat).toBeUndefined();
    expect(served.windows[1]?.recentPaceComparison).toBeUndefined();
    expect(served.resetCredits).toBeUndefined();
    expect(served.credentialFingerprint).toBe("google-account");
  });

  it("keeps the failure's notice when nothing is left to show", () => {
    expect(withLastUsageReading(failed, undefined, NOW)).toBe(failed);
    const allReset = { ...last, windows: last.windows.slice(0, 1) };
    expect(withLastUsageReading(failed, allReset, NOW)).toBe(failed);
    const unsupported = makeUnavailableUsageLimits({ checkedAt: at(0), reason: "unsupported" });
    expect(withLastUsageReading(failed, unsupported, NOW)).toBe(failed);
  });

  it("never replaces a probe that read something", () => {
    const live: ServerProviderUsageLimits = { checkedAt: at(2), windows: [last.windows[1]!] };
    expect(withLastUsageReading(live, last, NOW)).toBe(live);
    const unsupported = makeUnavailableUsageLimits({ checkedAt: at(2), reason: "unsupported" });
    expect(withLastUsageReading(unsupported, last, NOW)).toBe(unsupported);
  });

  it("only loses windows when it falls back to an older reading again", () => {
    const first = withLastUsageReading(failed, last, NOW);
    const later = withLastUsageReading(failed, first, Date.parse(at(200)));

    expect(later).toBe(failed);
    expect(withLastUsageReading(failed, first, NOW + HOUR).windows).toEqual(first.windows);
  });

  it("keeps a reading from the last few minutes as it was", () => {
    const recent = { ...last, checkedAt: at(1.9) };
    const served = withLastUsageReading(failed, recent, NOW);
    // Six minutes old: still the current numbers, with no failure notice to grey them out.
    expect(served.unavailable).toBeUndefined();
    expect(served.checkedAt).toBe(recent.checkedAt);
    expect(served.windows.map((window) => window.id)).toEqual([
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
    expect(served.windows[0]?.recentPercentPerHour).toBe(3);
    expect(served.resetCredits).toEqual({ availableCount: 1 });
  });

  it("preserves a balance-only reading across startup refresh and transient probe failure", () => {
    const balanceReading: ServerProviderUsageLimits = {
      checkedAt: at(0),
      windows: [],
      balance: { available: 2999.5, unit: "magicubes", label: "Magicubes" },
      credentialFingerprint: "modelscope-account",
    };

    const refreshing = usageReadingWhileRefreshing(balanceReading, NOW);
    expect(refreshing).toEqual({ ...balanceReading, refreshing: true });

    const served = withLastUsageReading(failed, balanceReading, NOW);
    expect(served.checkedAt).toBe(balanceReading.checkedAt);
    expect(served.balance).toEqual(balanceReading.balance);
    expect(served.unavailable).toEqual(failed.unavailable);
    expect(served.credentialFingerprint).toBe("modelscope-account");

    const recent = { ...balanceReading, checkedAt: at(1.9) };
    expect(withLastUsageReading(failed, recent, NOW)).toBe(recent);

    // Balances older than 24 hours expire instead of being republished forever.
    const expiredNow = Date.parse(at(25));
    expect(usageReadingWhileRefreshing(balanceReading, expiredNow)).toBeUndefined();
    expect(withLastUsageReading(failed, balanceReading, expiredNow)).toBe(failed);
  });
});

describe("withoutOldVerdicts", () => {
  const google = (usageLimits: ServerProviderUsageLimits): ServerProvider => ({
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: at(0),
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  });
  const usedUp: ServerProviderUsageLimits = {
    ...last,
    windows: [last.windows[0]!, { ...last.windows[1]!, usedPercent: 100, limited: true }],
  };

  it("counts a limit an old reading calls used up as nearly used up", () => {
    const windows = withoutOldVerdicts(google(usedUp), NOW).usageLimits?.windows;
    expect(windows).toEqual([
      last.windows[0],
      { ...last.windows[1], usedPercent: 99, limited: false },
    ]);
  });

  it("changes nothing in a reading of the last hour, or with room left", () => {
    const recent = google(usedUp);
    expect(withoutOldVerdicts(recent, BASE + HOUR)).toBe(recent);
    const roomy = google(last);
    expect(withoutOldVerdicts(roomy, NOW)).toBe(roomy);
  });
});
