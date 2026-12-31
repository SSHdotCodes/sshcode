// @effect-diagnostics globalDate:off -- Local wall-clock instants keep the phrasing the same in every zone.
import { ProviderDriverKind, type ServerProviderUsageWindow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bankedResetMomentText,
  bankedResetTip,
  borrowedPoolForecast,
  describeBankedResetTip,
  describeExpiringAllowances,
  describeLimitForecast,
  expiringAllowances,
  headlineWindows,
  limitForecast,
  limitPeriodKey,
  poolForecast,
  limitPaceWarning,
  recentUsageRunOut,
  usageWindowForecast,
} from "./usageLimitForecast.ts";
import { collectLimitPools, type LimitAccount } from "./usageLimits.ts";

describe("forecast", () => {
  // Local times, so the phrasing reads the same in every time zone.
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 9, day, hour, minute).getTime();
  // Friday Oct 16, 11 PM.
  const friday = at(16, 23);
  const clock = (ms: number) => {
    const date = new Date(ms);
    return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  };
  const claude = (windows: LimitAccount["limits"]["windows"], key = "a"): LimitAccount => ({
    key,
    sourceKeys: [],
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    primary: true,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    redeem: null,
    limits: { checkedAt: new Date(friday).toISOString(), windows },
  });
  const session = (usedPercent: number, resetsAt: number) => ({
    id: "five_hour",
    kind: "session" as const,
    label: "Session",
    usedPercent,
    windowDurationMins: 300,
    resetsAt: new Date(resetsAt).toISOString(),
  });
  const weekly = (usedPercent: number, resetsAt: number, windowDurationMins?: number) => ({
    id: "seven_day",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent,
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    resetsAt: new Date(resetsAt).toISOString(),
  });
  const pool = (accounts: readonly LimitAccount[]) => collectLimitPools(accounts, friday)[0]!;

  it("runs out Monday evening at 48% two and a half days into the week", () => {
    // Opened Wednesday 8 AM, resets the next Wednesday at 8 AM.
    const { windows } = pool([claude([session(10, at(17, 2)), weekly(48, at(21, 8), 10080)])]);
    const forecast = poolForecast(windows, friday);
    expect(forecast).toMatchObject({ kind: "runsOut", windowId: "seven_day" });
    expect(describeLimitForecast(forecast!, friday, clock)).toEqual({
      text: "At this pace you'll run out Monday evening, before Wednesday's reset.",
      warn: true,
    });
    // The session window spends 5% an hour with 90% left, so it outlasts its reset.
    expect(limitForecast(windows[0]!, friday)).toMatchObject({ kind: "lasts" });
  });

  it("speaks for the longest window when every window lasts", () => {
    const { windows } = pool([claude([session(10, at(17, 2)), weekly(20, at(21, 8), 10080)])]);
    const forecast = poolForecast(windows, friday)!;
    expect(describeLimitForecast(forecast, friday, clock)).toEqual({
      text: "On pace to make it to Wednesday's reset.",
      warn: false,
    });
  });

  it("phrases a session that empties within the hour and a spent window", () => {
    const { windows } = pool([claude([session(90, at(17, 1))])]);
    // 90% in three hours leaves 10% for 20 minutes, before the 1 AM reset.
    expect(describeLimitForecast(poolForecast(windows, friday)!, friday, clock).text).toBe(
      "At this pace you'll run out in about 20m, before the 1:00 reset.",
    );
    const spent = pool([claude([session(100, at(16, 23, 30))])]);
    expect(describeLimitForecast(poolForecast(spent.windows, friday)!, friday, clock).text).toBe(
      "Limit reached until the 23:30 reset.",
    );
  });

  it("leads a Google plan with Gemini and warns about the shared Claude & GPT pool apart", () => {
    const google: LimitAccount = {
      ...claude([
        { ...weekly(26, at(21, 8), 10080), id: "gemini-weekly", label: "Gemini · Weekly" },
        {
          ...weekly(50, at(21, 8), 10080),
          id: "3p-weekly",
          label: "Claude & GPT (shared) · Weekly",
        },
      ]),
      driver: ProviderDriverKind.make("antigravity"),
    };
    const { windows } = pool([google]);
    // Across both pools the shared one runs dry first; the headline speaks for Gemini.
    expect(poolForecast(windows, friday)).toMatchObject({ windowId: "3p-weekly" });
    const own = headlineWindows("antigravity", windows);
    expect(own.map((window) => window.id)).toEqual(["gemini-weekly"]);
    expect(poolForecast(own, friday)).toMatchObject({ kind: "lasts", windowId: "gemini-weekly" });
    const shared = windows.find((window) => window.id === "3p-weekly")!;
    expect(borrowedPoolForecast("antigravity", shared, friday)).toMatchObject({ kind: "runsOut" });
    // A pool nobody is using has nothing to warn about.
    const idle = pool([
      {
        ...google,
        limits: {
          ...google.limits,
          windows: google.limits.windows.map((window) => ({ ...window, recentUsageFlat: true })),
        },
      },
    ]).windows.find((window) => window.id === "3p-weekly")!;
    expect(poolForecast([idle], friday)).toMatchObject({ kind: "steady" });
    expect(borrowedPoolForecast("antigravity", idle, friday)).toBeNull();
    // Gemini's own limit and other providers' limits never get the shared-pool line.
    expect(borrowedPoolForecast("antigravity", own[0]!, friday)).toBeNull();
    expect(headlineWindows("claudeAgent", windows)).toHaveLength(2);
  });

  it("waits for a tenth of the window before projecting", () => {
    // Opened at 10:45 PM: a quarter hour into five hours.
    const { windows } = pool([claude([session(30, at(17, 3, 45))])]);
    expect(poolForecast(windows, friday)).toBeNull();
  });

  it("separates a confirmed pause from missing history without suppressing real limits", () => {
    const busy = weekly(85, at(21, 8));
    expect(usageWindowForecast(busy, friday)?.kind).toBe("runsOut");
    const paused = { ...busy, recentUsageFlat: true as const };
    const forecast = usageWindowForecast(paused, friday)!;
    expect(forecast.kind).toBe("steady");
    expect(describeLimitForecast(forecast, friday).warn).toBe(false);
    expect(limitPaceWarning({ ...paused, recentPercentPerHour: 30 }, friday)).toBeNull();
    expect(
      bankedResetTip({ windows: [paused], resetCredits: { availableCount: 1 } }, friday),
    ).toBeNull();
    expect(usageWindowForecast({ ...paused, limited: true }, friday)?.kind).toBe("out");
    expect(usageWindowForecast({ ...paused, usedPercent: 99.5 }, friday)?.kind).toBe("almostOut");
    const pooled = pool([claude([paused]), claude([{ ...busy, recentPercentPerHour: 15 }], "b")]);
    expect(poolForecast(pooled.windows, friday)).toMatchObject({
      kind: "runsOut",
      at: friday + 2 * 3_600_000,
    });
  });

  it("uses the recent burst when the weekly average would promise enough room", () => {
    const window = { ...weekly(87, at(17, 9)), recentPercentPerHour: 12 };
    expect(usageWindowForecast({ ...window, recentPercentPerHour: undefined }, friday)?.kind).toBe(
      "lasts",
    );
    const forecast = usageWindowForecast(window, friday)!;
    expect(forecast).toMatchObject({
      kind: "runsOut",
      pace: "recent",
      at: friday + (13 / 12) * 3_600_000,
    });
    expect(describeLimitForecast(forecast, friday, clock)).toEqual({
      text: "At the last hour's pace you'll run out around 0:05, before the 9:00 reset.",
      warn: true,
    });
    expect(poolForecast(pool([claude([window])]).windows, friday)).toEqual(forecast);
  });

  it("keeps a faster average and its existing wording", () => {
    const forecast = usageWindowForecast(
      { ...session(90, at(17, 1)), recentPercentPerHour: 12 },
      friday,
    )!;
    expect(forecast).toMatchObject({ kind: "runsOut", pace: "average" });
    expect(describeLimitForecast(forecast, friday, clock).text).toBe(
      "At this pace you'll run out in about 20m, before the 1:00 reset.",
    );
  });

  it("lets measured recent pace speak while the average is still guarded", () => {
    const window = { ...weekly(87, friday + 167 * 3_600_000), recentPercentPerHour: 12 };
    expect(usageWindowForecast({ ...window, recentPercentPerHour: undefined }, friday)).toBeNull();
    expect(usageWindowForecast(window, friday)).toMatchObject({ kind: "runsOut", pace: "recent" });
    expect(
      usageWindowForecast({ ...window, kind: "other", windowDurationMins: 0 }, friday),
    ).toMatchObject({ kind: "runsOut", pace: "recent" });
  });

  it("uses each pooled account's faster pace", () => {
    const windows = pool([
      claude([{ ...weekly(87, at(17, 9)), recentPercentPerHour: 12 }], "a"),
      claude([{ ...weekly(87, at(17, 9)), recentPercentPerHour: 24 }], "b"),
    ]).windows;
    expect(poolForecast(windows, friday)).toMatchObject({
      kind: "runsOut",
      pace: "recent",
      at: friday + (13 / 18) * 3_600_000,
    });
  });

  it.each([undefined, 0, -1, Infinity, NaN])(
    "ignores an unusable recent pace: %s",
    (recentPercentPerHour) => {
      expect(
        usageWindowForecast({ ...weekly(87, at(17, 9)), recentPercentPerHour }, friday)?.kind,
      ).toBe("lasts");
      expect(
        recentUsageRunOut({ ...weekly(87, at(17, 9)), recentPercentPerHour }, friday),
      ).toBeNull();
    },
  );

  it("warns only at 70% or more and within two hours of empty", () => {
    const window = { ...weekly(87, at(17, 9)), recentPercentPerHour: 12 };
    const warning = limitPaceWarning(window, friday);
    expect(warning?.at).toBe(friday + (13 / 12) * 3_600_000);
    // The reported reset wobbles by seconds between readings: still the same period.
    const wobbled = {
      ...window,
      resetsAt: new Date(Date.parse(window.resetsAt!) + 2_000).toISOString(),
    };
    expect(limitPaceWarning(wobbled, friday)?.resetKey).toBe(warning?.resetKey);
    expect(limitPaceWarning({ ...window, recentPercentPerHour: 6 }, friday)).toBeNull();
    expect(
      limitPaceWarning({ ...weekly(60, at(17, 9)), recentPercentPerHour: 30 }, friday),
    ).toBeNull();
    expect(limitPaceWarning(weekly(87, at(17, 9)), friday)).toBeNull();
  });

  it("keeps one period apart from the next whatever minute it resets at", () => {
    // Claude's sessions reset on ten-minute marks, a second early or late in each reading.
    const key = (ms: number) => limitPeriodKey(weekly(87, ms));
    for (let minute = 0; minute < 60; minute += 5) {
      const reset = at(17, 9, minute);
      expect([minute, key(reset - 1_000)]).toEqual([minute, key(reset + 1_000)]);
      expect(key(reset)).not.toBe(key(reset + 5 * 3_600_000));
    }
  });

  it("only projects a recent run-out before an active reset", () => {
    const window = { ...weekly(87, at(17, 9)), recentPercentPerHour: 12 };
    expect(recentUsageRunOut(window, friday)).toBe(friday + (13 / 12) * 3_600_000);
    expect(
      recentUsageRunOut({ ...window, resetsAt: new Date(friday).toISOString() }, friday),
    ).toBeNull();
    expect(
      recentUsageRunOut(
        { ...window, resetsAt: new Date(friday + 3_600_000).toISOString() },
        friday,
      ),
    ).toBeNull();
    expect(recentUsageRunOut({ ...window, limited: true }, friday)).toBeNull();
    expect(recentUsageRunOut({ ...window, usedPercent: 100 }, friday)).toBeNull();
  });

  it.each([99.1, 99.6, 100])(
    "warns instead of claiming an allowed %s%% window is spent",
    (usedPercent) => {
      const { windows } = pool([claude([{ ...weekly(usedPercent, at(17, 14)), limited: false }])]);
      const forecast = poolForecast(windows, friday)!;
      expect(forecast.kind).toBe("almostOut");
      expect(describeLimitForecast(forecast, friday, clock)).toEqual({
        text: "Almost out: under 1% left until tomorrow's reset.",
        warn: true,
      });
    },
  );

  it("uses a rejected verdict even if utilization is below 100", () => {
    const { windows } = pool([claude([{ ...weekly(99.6, at(17, 14)), limited: true }])]);
    const forecast = poolForecast(windows, friday)!;
    expect(forecast.kind).toBe("out");
    expect(describeLimitForecast(forecast, friday, clock)).toEqual({
      text: "Limit reached until tomorrow's reset.",
      warn: true,
    });
  });

  it("only calls a pool spent once every account is spent", () => {
    const { windows } = pool([
      claude([{ ...weekly(100, at(17, 14)), limited: true }], "a"),
      claude([{ ...weekly(100, at(17, 14)), limited: false }], "b"),
    ]);
    expect(poolForecast(windows, friday)?.kind).toBe("almostOut");
  });

  it("does not call a pool spent when an untimed account still allows requests", () => {
    const { windows } = pool([
      claude([{ ...weekly(100, at(17, 14)), limited: true }], "a"),
      claude(
        [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 50, limited: false }],
        "b",
      ),
    ]);
    expect(poolForecast(windows, friday)).toBeNull();
  });

  it("does not forecast the whole pool from one reading when another is older or untimed", () => {
    const live = claude([weekly(100, at(21, 8))], "a");
    const room = weekly(20, at(21, 8));
    const { resetsAt: _reset, ...untimed } = room;
    for (const account of [
      { ...claude([room], "b"), asOf: at(16, 19) },
      claude([untimed], "b"),
      claude([weekly(20, at(16, 22))], "b"),
    ]) {
      expect(poolForecast(pool([live, account]).windows, friday)).toBeNull();
    }
    const spending = claude([weekly(90, at(21, 8))], "a");
    expect(poolForecast(pool([spending, claude([untimed], "b")]).windows, friday)).toBeNull();
  });

  it("does not project more spending on an account that is already at its limit", () => {
    const { windows } = pool([
      claude([weekly(100, at(21, 8))], "a"),
      claude([weekly(25, at(21, 8))], "b"),
    ]);
    expect(poolForecast(windows, friday)).toMatchObject({ kind: "lasts", resetsAt: at(21, 8) });
  });

  it("leads with a reached window before an almost empty one", () => {
    const { windows } = pool([
      claude([
        { ...session(100, at(17, 1)), limited: false },
        { ...weekly(100, at(17, 14)), limited: true },
      ]),
    ]);
    expect(poolForecast(windows, friday)).toMatchObject({ kind: "out", windowId: "seven_day" });
  });

  it("assumes the usual length for a weekly window that reports none, but not for other kinds", () => {
    const { windows } = pool([claude([weekly(48, at(21, 8))])]);
    expect(limitForecast(windows[0]!, friday)).toMatchObject({ kind: "runsOut" });
    const other = pool([claude([{ ...weekly(48, at(21, 8)), kind: "other" as const }])]);
    expect(limitForecast(other.windows[0]!, friday)).toBeNull();
  });

  it("pools accounts and refills at the soonest reset", () => {
    // One account nearly spent, one barely used: the pool lasts to the earlier reset.
    const { windows } = pool([
      claude([weekly(90, at(21, 8), 10080)], "a"),
      claude([weekly(5, at(19, 8), 10080)], "b"),
    ]);
    expect(limitForecast(windows[0]!, friday)).toMatchObject({
      kind: "lasts",
      resetsAt: at(19, 8),
    });
  });

  it("dates a monthly reset more than a week out", () => {
    // Opened Oct 10, resets Nov 10: 10% in six and a half days lasts the month.
    const monthly = {
      id: "monthly",
      kind: "monthly" as const,
      label: "Monthly",
      usedPercent: 10,
      resetsAt: new Date(2026, 10, 10, 8).toISOString(),
    };
    const forecast = limitForecast(pool([claude([monthly])]).windows[0]!, friday)!;
    expect(forecast.kind).toBe("lasts");
    expect(describeLimitForecast(forecast, friday, clock).text).toBe(
      `On pace to make it to the ${new Date(2026, 10, 10).toLocaleDateString(undefined, { month: "short", day: "numeric" })} reset.`,
    );
  });
});

describe("bankedResetTip", () => {
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 11, day, hour, minute).getTime();
  // Sunday Dec 13, 9 AM; the week opened Friday Dec 11 at 11 PM and resets Friday Dec 18 at 11 PM.
  const now = at(13, 9);
  const resetsAt = at(18, 23);
  const clock = (ms: number) => {
    const date = new Date(ms);
    return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  };
  const weekly = (usedPercent: number, extra: { recentPercentPerHour?: number } = {}) => ({
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent,
    windowDurationMins: 7 * 24 * 60,
    resetsAt: new Date(resetsAt).toISOString(),
    ...extra,
  });
  const banked = (nextExpiresAt?: number) => ({
    availableCount: 1,
    ...(nextExpiresAt === undefined
      ? {}
      : { nextExpiresAt: new Date(nextExpiresAt).toISOString() }),
  });

  it("says nothing without a banked reset", () => {
    expect(bankedResetTip({ windows: [weekly(64)] }, now)).toBeNull();
    expect(
      bankedResetTip({ windows: [weekly(64)], resetCredits: { availableCount: 0 } }, now),
    ).toBeNull();
  });

  it("never recommends a reset after its reported expiry, even with a stale balance", () => {
    for (const expiry of [now - 1, now]) {
      for (const availableCount of [1, 2]) {
        const resetCredits = { ...banked(expiry), availableCount };
        expect(bankedResetTip({ windows: [weekly(100)], resetCredits }, now)).toBeNull();
        expect(bankedResetTip({ windows: [weekly(64)], resetCredits }, now)).toBeNull();
      }
    }
  });

  it("points at the run-out when the week empties days before its reset", () => {
    // 64% in 34 hours: empty about 19 hours from now, five days before the reset.
    const tip = bankedResetTip({ windows: [weekly(64)], resetCredits: banked() }, now);
    expect(tip).toMatchObject({ kind: "atRunOut", resetsAt, pace: "average" });
    expect(describeBankedResetTip(tip!, "Max 1", now, clock)).toBe(
      "At this pace Max 1 runs out tomorrow around 4:07, 5 days before Friday's reset. Use the banked reset then to keep work running.",
    );
    expect(bankedResetMomentText(tip)).toBe(
      "Use your banked reset when it runs out to keep work running.",
    );
  });

  it("says now once the limit is spent with days to go", () => {
    const tip = bankedResetTip({ windows: [weekly(100)], resetCredits: banked() }, now);
    expect(tip).toEqual({ kind: "now", out: true, resetsAt });
    expect(describeBankedResetTip(tip!, "Max 1", now, clock)).toBe(
      "Max 1 is out until Friday's reset. Use the banked reset now to keep work running.",
    );
    expect(bankedResetMomentText(tip)).toBe("Use your banked reset now to keep work running.");
  });

  it("keeps the reset when the limit's own reset is close", () => {
    const late = at(18, 15);
    const tip = bankedResetTip({ windows: [weekly(100)], resetCredits: banked() }, late);
    expect(tip).toEqual({ kind: "notNeeded", resetsAt, out: true });
    expect(bankedResetMomentText(tip)).toBeNull();
    expect(describeBankedResetTip(tip!, "Max 1", late, clock)).toBe(
      "Max 1 is out, but the 23:00 reset is close. Keep the banked reset.",
    );
  });

  it("says nearly out while capacity remains close to the reset", () => {
    const late = at(18, 15);
    const tip = bankedResetTip({ windows: [weekly(99.5)], resetCredits: banked() }, late);
    expect(tip?.kind).toBe("notNeeded");
    expect(bankedResetMomentText(tip)).toBeNull();
    expect(describeBankedResetTip(tip!, "Max 1", late, clock)).toBe(
      "Max 1 is nearly out, but the 23:00 reset is close. Keep the banked reset.",
    );
  });

  it("does not turn a projected run-out into a confirmed outage as time passes", () => {
    const late = at(18, 15);
    const tip = bankedResetTip({ windows: [weekly(98)], resetCredits: banked() }, late);
    expect(tip?.kind).toBe("notNeeded");
    expect(describeBankedResetTip(tip!, "Max 1", at(18, 20), clock)).not.toContain("is out");
  });

  it("says it is not needed when the week lasts", () => {
    const tip = bankedResetTip({ windows: [weekly(3)], resetCredits: banked(at(26, 1)) }, now);
    expect(tip).toEqual({ kind: "notNeeded", resetsAt });
    expect(describeBankedResetTip(tip!, "Max 2", now, clock)).toBe(
      "No need for the banked reset yet: at this pace Max 2 lasts to Friday's reset.",
    );
  });

  it("warns when the credit expires before the week resets", () => {
    const expires = at(15, 18);
    const tip = bankedResetTip({ windows: [weekly(3)], resetCredits: banked(expires) }, now);
    expect(tip).toEqual({ kind: "beforeExpiry", expiresAt: expires, resetsAt });
    expect(describeBankedResetTip(tip!, "Max 2", now, clock)).toBe(
      "The banked reset expires Tuesday evening, before Friday's reset. Use it before then, best once Max 2 is nearly out.",
    );
    // Running out after the credit is gone does not make the run-out the moment to use it.
    expect(
      bankedResetTip({ windows: [weekly(30)], resetCredits: banked(at(13, 12)) }, now),
    ).toMatchObject({ kind: "beforeExpiry" });
  });

  it("ignores a session limit that refills within hours", () => {
    const session = {
      id: "five_hour",
      kind: "session" as const,
      label: "Session",
      usedPercent: 100,
      windowDurationMins: 300,
      resetsAt: new Date(at(13, 11)).toISOString(),
    };
    const tip = bankedResetTip({ windows: [session, weekly(5)], resetCredits: banked() }, now);
    expect(tip?.kind).toBe("notNeeded");
    expect(bankedResetMomentText(tip)).toBeNull();
  });

  it("measures average pace from restartedAt after a mid-period banked reset", () => {
    // Week opened Fri Dec 11 11 PM, resets Fri Dec 18 11 PM.
    // Banked reset redeemed Mon Dec 14 11 PM (4 days / 96h left).
    const restartedAt = new Date(at(14, 23)).toISOString();
    // 2 hours after banked reset (under 10% of the 4-day restarted span): holds back average forecast.
    const earlyNow = at(15, 1);
    expect(usageWindowForecast({ ...weekly(15), restartedAt }, earlyNow)).toBeNull();
    // 12 hours after banked reset (12.5% of 4-day span), 40% already spent: runs out before Friday's reset
    // (without restartedAt, 40% over 84h since Friday would falsely claim "lasts").
    const laterNow = at(15, 11);
    expect(usageWindowForecast({ ...weekly(40), restartedAt }, laterNow)).toMatchObject({
      kind: "runsOut",
      pace: "average",
    });
  });

  it("handles month-end monthly resets without overflow and formats default clock in 12-hour time", () => {
    // Resets March 31 (previous calendar month is Feb 28: 31 days long, not March 3).
    const mar31 = Date.parse("2026-03-31T15:00:00.000Z");
    const mar20 = Date.parse("2026-03-20T15:00:00.000Z");
    const forecast = usageWindowForecast(
      {
        id: "monthly",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 80,
        resetsAt: new Date(mar31).toISOString(),
      },
      mar20,
    );
    expect(forecast?.kind).toBe("runsOut");
    const soon = usageWindowForecast(
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: 100,
        windowDurationMins: 300,
        resetsAt: new Date(at(13, 14)).toISOString(),
      },
      at(13, 10),
    )!;
    expect(describeLimitForecast(soon, at(13, 10)).text).toMatch(/\b(AM|PM)\b/i);
  });
});

describe("allowance about to go unused", () => {
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 11, day, hour, minute).getTime();
  const now = at(18, 18);
  const clock = (ms: number) => {
    const date = new Date(ms);
    return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  };
  const window = (
    usedPercent: number,
    resetsAt: number,
    extra: Partial<ServerProviderUsageWindow> = {},
  ): ServerProviderUsageWindow => ({
    id: "weekly",
    kind: "weekly",
    label: "Weekly",
    usedPercent,
    windowDurationMins: 7 * 24 * 60,
    resetsAt: new Date(resetsAt).toISOString(),
    ...extra,
  });
  const night = at(19, 3);
  const find = (...windows: ServerProviderUsageWindow[]) =>
    expiringAllowances("claudeAgent", { windows }, now);

  it.each<[string, ServerProviderUsageWindow[], number | null]>([
    ["much left a night before the reset", [window(38, night)], 62],
    ["the same two days before it", [window(38, at(20, 18))], null],
    ["after the reset", [window(38, now)], null],
    ["little left", [window(80, night)], null],
    [
      "what is left goes at the last hour's pace",
      [window(38, night, { recentPercentPerHour: 6 })],
      null,
    ],
    ["a busy week that stands still now", [window(70, night, { recentUsageFlat: true })], 30],
    ["a session limit", [window(0, night, { kind: "session" })], null],
    ["a display-only allowance", [window(0, night, { informational: true })], null],
    [
      "a week with room in a month that is spent",
      [
        window(38, night),
        window(100, at(28, 0), { id: "monthly", kind: "monthly", limited: true }),
      ],
      null,
    ],
    [
      "one model's room beside the whole account's",
      [window(5, night, { id: "opus", label: "Opus", modelIds: ["opus"] }), window(90, night)],
      null,
    ],
    [
      "limits that only exist per model",
      [window(5, night, { id: "opus", label: "Opus", modelIds: ["opus"] })],
      95,
    ],
  ])("knows %s", (_, windows, left) => {
    expect(find(...windows).map(({ what }) => what)).toEqual(
      left === null ? [] : [expect.objectContaining({ kind: "limit", leftPercent: left })],
    );
  });

  it("names a period by its reset, so readings that wobble do not repeat the notice", () => {
    const [first] = find(window(38, night));
    const [again] = find(window(41, night + 20_000));
    const [nextWeek] = expiringAllowances(
      "claudeAgent",
      { windows: [window(38, night + 7 * 24 * 60 * 60_000)] },
      now + 7 * 24 * 60 * 60_000,
    );
    expect(again?.key).toBe(first?.key);
    expect(nextWeek?.key).not.toBe(first?.key);
  });

  it("mentions a banked reset in its last day", () => {
    const limits = (expiresAt: number) => ({
      windows: [window(30, at(21, 3))],
      resetCredits: { availableCount: 1, nextExpiresAt: new Date(expiresAt).toISOString() },
    });
    const [banked] = expiringAllowances("codex", limits(at(19, 14)), now);
    expect(banked).toMatchObject({ at: at(19, 14), what: { kind: "bankedReset" } });
    expect(expiringAllowances("codex", limits(at(20, 14)), now)).toEqual([]);
    expect(
      describeExpiringAllowances([{ account: "Codex", allowance: banked! }], now, clock),
    ).toEqual({
      title: "Codex: banked reset expires soon",
      description:
        "The banked reset expires tomorrow afternoon, before Monday's reset. Use it before then, best once Codex is nearly out.",
    });
    // A banked reset expiring on a half-hour mark keeps the same key across seconds of wobble.
    const halfHour = at(19, 14, 30);
    const [early] = expiringAllowances("codex", limits(halfHour - 2_000), now);
    const [late] = expiringAllowances("codex", limits(halfHour + 2_000), now);
    expect(early?.key).toBe(late?.key);
  });

  it("says one account in full and several in a line each, soonest first", () => {
    const [work] = find(window(38, night));
    const [home] = find(window(60, at(18, 23)));
    const [banked] = expiringAllowances(
      "codex",
      {
        windows: [window(30, at(21, 3))],
        resetCredits: { availableCount: 1, nextExpiresAt: new Date(at(19, 14)).toISOString() },
      },
      now,
    );
    expect(describeExpiringAllowances([], now, clock)).toBeNull();
    expect(describeExpiringAllowances([{ account: "Work", allowance: work! }], now, clock)).toEqual(
      {
        title: "Work \u00b7 Weekly: 62% left",
        description: "It resets around 3:00. What is left then is lost.",
      },
    );
    expect(
      describeExpiringAllowances(
        [
          { account: "Codex", allowance: banked! },
          { account: "Work", allowance: work! },
          { account: "Home", allowance: home! },
        ],
        now,
        clock,
      ),
    ).toEqual({
      title: "3 allowances expire soon",
      description: [
        "Home: 40% left until 23:00",
        "Work: 62% left until 3:00",
        "Codex: banked reset until tomorrow 14:00",
      ].join("\n"),
    });
  });
});
