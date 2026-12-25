// @effect-diagnostics globalDate:off -- Fixed instants for quota sampling.
import { ProviderInstanceId, type ServerProviderUsageWindow } from "@t3tools/contracts";
import { usageWindowForecast } from "@t3tools/shared/usageLimitForecast";
import { describe, expect, it } from "vite-plus/test";

import { makeUsageLimitHistory, recordUsageSample } from "./usageLimitHistory.ts";

const MINUTE = 60_000;
const instanceId = ProviderInstanceId.make("claude_personal");
const window: ServerProviderUsageWindow = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 75,
  resetsAt: "2026-11-11T12:00:00.000Z",
};
const reading = (
  minute: number,
  usedPercent = 75,
  overrides: Partial<ServerProviderUsageWindow> = {},
) => ({
  checkedAt: new Date(Date.parse("2026-11-10T12:00:00.000Z") + minute * MINUTE).toISOString(),
  windows: [{ ...window, usedPercent, ...overrides }],
});

describe("usage limit history", () => {
  it("compares adjacent half hours and requires fresh anchors after a reset or a gap", () => {
    const history = makeUsageLimitHistory();
    const pace = (minute: number, percent: number) =>
      history.record(instanceId, reading(minute, percent)).windows[0]?.recentPaceComparison;
    expect(pace(0, 12)).toBeUndefined();
    expect(pace(30, 14)).toBeUndefined();
    expect(pace(60, 22)).toEqual({ previous: 4, latest: 16 });
    expect(pace(90, 22)).toEqual({ previous: 16, latest: 0 });
    expect(pace(102, 22)).toBeUndefined();
    expect(pace(120, 1)).toBeUndefined();
    expect(pace(150, 7)).toBeUndefined();
    expect(pace(175, 12)).toEqual({ previous: 12, latest: 12 });
    expect(pace(240, 30)).toBeUndefined();
  });

  it("remembers a counter that started over early until its window ends", () => {
    const early = (value: ReturnType<ReturnType<typeof makeUsageLimitHistory>["record"]>) =>
      value.windows[0]?.restartedAt;
    const history = makeUsageLimitHistory();
    expect(early(history.record(instanceId, reading(0, 60)))).toBeUndefined();
    const restarted = history.record(instanceId, reading(30, 1));
    expect(early(restarted)).toBe(reading(30).checkedAt);
    expect(early(history.record(instanceId, reading(60, 9)))).toBe(reading(30).checkedAt);
    // A new process reads it back from the saved snapshot.
    const later = makeUsageLimitHistory();
    expect(early(later.record(instanceId, reading(90, 12), restarted))).toBe(reading(30).checkedAt);
    const next = reading(24 * 60 + 5, 2, { resetsAt: "2026-11-18T12:00:00.000Z" });
    expect(early(later.record(instanceId, next))).toBeUndefined();
  });

  it("does not take a bigger plan for a counter that started over", () => {
    // Day three of the week, four times the plan: 60% used reads 15% five minutes later.
    const opened = Date.parse(window.resetsAt!) - 7 * 24 * 60 * MINUTE;
    const at = (minute: number, usedPercent: number) => ({
      checkedAt: new Date(opened + 3 * 24 * 60 * MINUTE + minute * MINUTE).toISOString(),
      windows: [{ ...window, usedPercent }],
    });
    const history = makeUsageLimitHistory();
    history.record(instanceId, at(0, 60));
    const bigger = history.record(instanceId, at(5, 15)).windows[0];
    expect(bigger?.restartedAt).toBeUndefined();
    expect(bigger?.dailyRise).toEqual([]);
    // Ten hours on, at the same calm pace as before the change.
    const later = history.record(instanceId, at(600, 17));
    expect(usageWindowForecast(later.windows[0]!, Date.parse(later.checkedAt))?.kind).toBe("lasts");
  });

  it("keeps counting a monthly limit into a month of another length", () => {
    const history = makeUsageLimitHistory();
    const month = (minute: number, usedPercent: number, days: number, resetsAt: string) =>
      reading(minute, usedPercent, {
        kind: "monthly",
        windowDurationMins: days * 24 * 60,
        resetsAt,
      });
    history.record(instanceId, month(0, 40, 31, "2026-11-10T14:00:00.000Z"));
    history.record(instanceId, month(60, 46, 31, "2026-11-10T14:00:00.000Z"));
    const next = history.record(instanceId, month(180, 2, 30, "2026-12-10T14:00:00.000Z"));
    expect(next.windows[0]?.dailyRise?.reduce((sum, { percent }) => sum + percent, 0)).toBe(8);
  });

  it("starts a window fresh when another limit takes its name, as after a plan change", () => {
    const history = makeUsageLimitHistory();
    const session = { kind: "session" as const, windowDurationMins: 300 };
    const weekly = { windowDurationMins: 10_080, resetsAt: "2026-11-14T12:00:00.000Z" };
    const saved = history.record(instanceId, reading(0, 60, session));
    for (const after of [history, makeUsageLimitHistory()]) {
      const swapped = after.record(instanceId, reading(5, 3, weekly), saved).windows[0];
      expect(swapped?.restartedAt).toBeUndefined();
      expect(swapped?.dailyRise).toEqual([]);
    }
  });

  it("measures the recent rise using the span nearest an hour", () => {
    const history = makeUsageLimitHistory();
    history.record(instanceId, reading(0, 60));
    history.record(instanceId, reading(30, 70));
    history.record(instanceId, reading(60, 75));
    expect(history.record(instanceId, reading(90, 87)).windows[0]?.recentPercentPerHour).toBe(17);
  });

  it("keeps measuring when the reported reset wobbles by seconds, and starts over on a real reset", () => {
    const history = makeUsageLimitHistory();
    history.record(instanceId, reading(0, 76, { resetsAt: "2026-11-11T11:59:58.412Z" }));
    expect(
      history.record(instanceId, reading(60, 87, { resetsAt: "2026-11-11T12:00:00.185Z" }))
        .windows[0]?.recentPercentPerHour,
    ).toBe(11);
    expect(
      history.record(instanceId, reading(120, 99, { resetsAt: "2026-11-18T12:00:00.000Z" }))
        .windows[0]?.recentPercentPerHour,
    ).toBeUndefined();
  });

  it.each([
    [14, 12, undefined],
    [29, 12, undefined],
    [30, 12, 24],
    [60, 0.9, undefined],
    [60, 1, 1],
    [90, 12, 8],
    [91, 12, undefined],
  ])("guards a %s minute span with a %s point rise", (minutes, rise, expected) => {
    const history = makeUsageLimitHistory();
    expect(history.record(instanceId, reading(0)).windows[0]?.recentPercentPerHour).toBeUndefined();
    expect(
      history.record(instanceId, reading(minutes, 75 + rise)).windows[0]?.recentPercentPerHour,
    ).toBe(expected);
  });

  it.each([{ usedPercent: 10 }, { resetsAt: "2026-11-18T12:00:00.000Z" }])(
    "starts fresh when a window resets: %j",
    (reset) => {
      const history = makeUsageLimitHistory();
      history.record(instanceId, reading(0));
      expect(history.record(instanceId, reading(60, 87)).windows[0]?.recentPercentPerHour).toBe(12);
      expect(
        history.record(instanceId, reading(65, 87, reset)).windows[0]?.recentPercentPerHour,
      ).toBeUndefined();
      const used = reset.usedPercent ?? 87;
      expect(
        history.record(instanceId, reading(125, used + 1, { ...reset, usedPercent: used + 1 }))
          .windows[0]?.recentPercentPerHour,
      ).toBe(1);
    },
  );

  describe("how far the limit rose each day", () => {
    const utcDay = (instant: number) => new Date(instant).toISOString().slice(0, 10);
    const thisWeek = "2026-11-11T12:00:00.000Z";
    const nextWeek = "2026-11-18T12:00:00.000Z";
    const at = (iso: string, usedPercent: number, resetsAt: string | undefined = thisWeek) => ({
      checkedAt: iso,
      windows: [{ ...window, usedPercent, resetsAt }],
    });
    const riseOf = (limits: { windows: ReadonlyArray<ServerProviderUsageWindow> }) =>
      limits.windows[0]?.dailyRise;

    it("counts across the resets a provider makes mid-week and at the week's end", () => {
      const history = makeUsageLimitHistory(utcDay);
      // The first reading is only a starting point: nobody saw that 1% accrue.
      expect(riseOf(history.record(instanceId, at("2026-11-08T12:00:00.000Z", 1)))).toEqual([]);
      history.record(instanceId, at("2026-11-08T20:00:00.000Z", 20));
      history.record(instanceId, at("2026-11-09T12:00:00.000Z", 60));
      history.record(instanceId, at("2026-11-09T23:30:00.000Z", 95));
      // Reset mid-week: the same week, the counter back at zero. Then again a day later.
      history.record(instanceId, at("2026-11-10T00:40:00.000Z", 0));
      history.record(instanceId, at("2026-11-10T22:30:00.000Z", 53));
      history.record(instanceId, at("2026-11-10T23:00:00.000Z", 5));
      history.record(instanceId, at("2026-11-11T10:00:00.000Z", 22));
      // The week ends at noon and the new one opens.
      history.record(instanceId, at("2026-11-11T13:00:00.000Z", 1, nextWeek));
      const rise = riseOf(history.record(instanceId, at("2026-11-11T17:00:00.000Z", 3, nextWeek)));
      expect(rise).toEqual([
        { day: "2026-11-08", percent: 19 },
        { day: "2026-11-09", percent: 75 },
        { day: "2026-11-10", percent: 58 },
        { day: "2026-11-11", percent: 20 },
      ]);
      // 172 points in a week that "used 22%": what a guess from the window's start gets wrong.
      expect(rise?.reduce((sum, entry) => sum + entry.percent, 0)).toBe(172);
    });

    it("ignores rounding flicker and a sliding window easing off", () => {
      const history = makeUsageLimitHistory(utcDay);
      history.record(instanceId, at("2026-11-10T12:00:00.000Z", 60));
      history.record(instanceId, at("2026-11-10T12:10:00.000Z", 59));
      history.record(instanceId, at("2026-11-10T12:20:00.000Z", 60));
      expect(riseOf(history.record(instanceId, at("2026-11-10T12:30:00.000Z", 61)))).toEqual([
        { day: "2026-11-10", percent: 1 },
      ]);
      // Three points down is not a restart; the next rise counts from there.
      history.record(instanceId, at("2026-11-10T13:00:00.000Z", 58));
      expect(riseOf(history.record(instanceId, at("2026-11-10T13:30:00.000Z", 60)))).toEqual([
        { day: "2026-11-10", percent: 3 },
      ]);
    });

    it("does not take a rolling window's moving reset for a restart", () => {
      const history = makeUsageLimitHistory(utcDay);
      // The reset is always five hours after the reading.
      history.record(instanceId, at("2026-11-10T12:00:00.000Z", 10, "2026-11-10T17:00:00.000Z"));
      history.record(instanceId, at("2026-11-10T12:30:00.000Z", 14, "2026-11-10T17:30:00.000Z"));
      expect(
        riseOf(
          history.record(
            instanceId,
            at("2026-11-10T13:00:00.000Z", 14, "2026-11-10T18:00:00.000Z"),
          ),
        ),
      ).toEqual([{ day: "2026-11-10", percent: 4 }]);
    });

    it("carries on from the saved snapshot after a restart, without measuring a pace from it", () => {
      const before = makeUsageLimitHistory(utcDay);
      before.record(instanceId, at("2026-11-10T12:00:00.000Z", 40));
      const saved = before.record(instanceId, at("2026-11-10T13:00:00.000Z", 46));
      expect(riseOf(saved)).toEqual([{ day: "2026-11-10", percent: 6 }]);

      const after = makeUsageLimitHistory(utcDay);
      const first = after.record(instanceId, at("2026-11-10T13:40:00.000Z", 49), saved);
      expect(riseOf(first)).toEqual([{ day: "2026-11-10", percent: 9 }]);
      expect(first.windows[0]?.recentPercentPerHour).toBeUndefined();
    });

    it("does not count a rise nobody watched", () => {
      // Two days closed: the work may have happened on another machine.
      const saved = makeUsageLimitHistory(utcDay).record(
        instanceId,
        at("2026-11-08T12:00:00.000Z", 10),
      );
      const first = makeUsageLimitHistory(utcDay).record(
        instanceId,
        at("2026-11-10T13:00:00.000Z", 70),
        saved,
      );
      expect(riseOf(first)).toEqual([]);
      // Nor one on another account's counter.
      const other = { ...saved, credentialFingerprint: "someone-else" };
      expect(
        riseOf(
          makeUsageLimitHistory(utcDay).record(
            instanceId,
            at("2026-11-08T13:00:00.000Z", 70),
            other,
          ),
        ),
      ).toEqual([]);
    });

    it("does not double-count a stale pre-reset reading that arrives just after a reset", () => {
      const history = makeUsageLimitHistory(utcDay);
      history.record(instanceId, at("2026-11-10T07:37:36.000Z", 98));
      // Counter resets mid-week (e.g. from a live rate-limit event).
      history.record(instanceId, at("2026-11-10T07:37:55.000Z", 0));
      // Ten seconds later, an in-flight probe answers with the pre-reset 98%.
      const bounced = history.record(instanceId, at("2026-11-10T07:38:05.000Z", 98));
      expect(riseOf(bounced)).toEqual([]);
      expect(bounced.windows[0]?.recentPercentPerHour).toBeUndefined();
      // Subsequent post-reset probes continue normally from 1% to 13%.
      const settled = history.record(instanceId, at("2026-11-10T07:48:32.000Z", 1));
      expect(settled.windows[0]?.restartedAt).toBe("2026-11-10T07:48:32.000Z");
      const final = history.record(instanceId, at("2026-11-10T09:58:07.000Z", 13));
      expect(riseOf(final)).toEqual([{ day: "2026-11-10", percent: 13 }]);
    });

    it("does not double-count post-reset usage accrued before a stale bounce", () => {
      const history = makeUsageLimitHistory(utcDay);
      history.record(instanceId, at("2026-11-10T07:37:36.000Z", 98));
      history.record(instanceId, at("2026-11-10T07:38:00.000Z", 2));
      history.record(instanceId, at("2026-11-10T07:38:10.000Z", 98));
      history.record(instanceId, at("2026-11-10T07:48:32.000Z", 3));
      const final = history.record(instanceId, at("2026-11-10T09:58:07.000Z", 13));
      expect(riseOf(final)).toEqual([{ day: "2026-11-10", percent: 13 }]);
    });

    it("ignores a transient zero glitch that immediately returns to the prior reading", () => {
      const history = makeUsageLimitHistory(utcDay);
      history.record(instanceId, at("2026-11-10T07:37:36.000Z", 98));
      history.record(instanceId, at("2026-11-10T07:37:55.000Z", 0));
      const recovered = history.record(instanceId, at("2026-11-10T07:38:05.000Z", 98));
      expect(recovered.windows[0]?.restartedAt).toBeUndefined();
      const next = history.record(instanceId, at("2026-11-10T07:48:32.000Z", 99));
      expect(riseOf(next)).toEqual([{ day: "2026-11-10", percent: 1 }]);
      expect(next.windows[0]?.restartedAt).toBeUndefined();
    });

    it("ignores a stale pre-rollover reading that arrives just after a window rolls over", () => {
      const history = makeUsageLimitHistory(utcDay);
      history.record(instanceId, at("2026-11-11T11:59:00.000Z", 95, thisWeek));
      history.record(instanceId, at("2026-11-11T12:00:10.000Z", 0, nextWeek));
      // Stale probe still carrying the old week's 95%.
      history.record(instanceId, at("2026-11-11T12:00:20.000Z", 95, thisWeek));
      const next = history.record(instanceId, at("2026-11-11T12:10:00.000Z", 1, nextWeek));
      expect(riseOf(next)).toEqual([{ day: "2026-11-11", percent: 1 }]);
    });

    it("keeps four weeks", () => {
      const history = makeUsageLimitHistory(utcDay);
      history.record(instanceId, at("2026-10-01T12:00:00.000Z", 10, undefined));
      history.record(instanceId, at("2026-10-01T18:00:00.000Z", 20, undefined));
      history.record(instanceId, at("2026-10-02T12:00:00.000Z", 30, undefined));
      // Readings a day apart for five more weeks.
      let latest = history.record(instanceId, at("2026-10-03T12:00:00.000Z", 31, undefined));
      for (let day = 4; day <= 38; day++) {
        const instant = Date.parse("2026-10-01T12:00:00.000Z") + (day - 1) * 24 * 60 * MINUTE;
        latest = history.record(instanceId, {
          checkedAt: new Date(instant).toISOString(),
          windows: [{ ...window, usedPercent: 31 + day, resetsAt: undefined }],
        });
      }
      const days = riseOf(latest)?.map((entry) => entry.day) ?? [];
      expect(days.length).toBeLessThanOrEqual(29);
      expect(days[0]! >= "2026-10-10").toBe(true);
      expect(days.at(-1)).toBe("2026-11-07");
    });
  });

  it("isolates instances, window ids, and changed credentials", () => {
    const history = makeUsageLimitHistory();
    history.record(instanceId, reading(0));
    expect(
      history.record(ProviderInstanceId.make("claude_work"), reading(60, 87)).windows[0]
        ?.recentPercentPerHour,
    ).toBeUndefined();
    expect(
      history.record(instanceId, reading(60, 87, { id: "five_hour" })).windows[0]
        ?.recentPercentPerHour,
    ).toBeUndefined();
    expect(
      history.record(instanceId, reading(65, 88)).windows[0]?.recentPercentPerHour,
    ).toBeUndefined();
    expect(
      history.record(instanceId, { ...reading(125, 90), credentialFingerprint: "other-account" })
        .windows[0]?.recentPercentPerHour,
    ).toBeUndefined();
    history.clear(instanceId);
    expect(
      history.record(instanceId, reading(185, 95)).windows[0]?.recentPercentPerHour,
    ).toBeUndefined();
  });

  it("does not count repeated or out-of-order snapshots as new samples", () => {
    const first = recordUsageSample(undefined, window, 0);
    const repeated = recordUsageSample(first, window, 0);
    expect(repeated.samples).toHaveLength(1);
    expect(recordUsageSample(repeated, { ...window, usedPercent: 1 }, -1)).toBe(repeated);
  });

  it("keeps at most 64 samples and three hours per window", () => {
    let history = recordUsageSample(undefined, window, 0);
    for (let minute = 1; minute <= 64; minute++) {
      history = recordUsageSample(history, window, minute * MINUTE);
    }
    expect(history.samples).toHaveLength(64);
    expect(history.samples[0]?.checkedAt).toBe(MINUTE);
    history = recordUsageSample(history, window, 244 * MINUTE);
    expect(history.samples.map((sample) => sample.checkedAt)).toEqual([64 * MINUTE, 244 * MINUTE]);
  });

  it("retires a finished burst after 30 flat minutes and does not revive it on the next tick", () => {
    const history = makeUsageLimitHistory();
    const sample = (minute: number, used: number) =>
      history.record(instanceId, reading(minute, used)).windows[0]!;
    sample(0, 60);
    sample(30, 87);
    expect(sample(59, 87).recentPercentPerHour).toBeGreaterThan(0);
    const stopped = sample(60, 87);
    expect(stopped.recentPercentPerHour).toBeUndefined();
    expect(stopped.recentUsageFlat).toBe(true);
    const resumed = sample(61, 88);
    expect(resumed.recentUsageFlat).toBeUndefined();
    expect(resumed.recentPercentPerHour ?? 0).toBeLessThan(3);
    expect(sample(91, 90).recentPercentPerHour).toBeCloseTo((3 * 60) / 61);
    expect(sample(100, 1).recentUsageFlat).toBeUndefined();
  });

  it("does not infer an idle account from a long sampling gap or a saved reading", () => {
    const history = makeUsageLimitHistory();
    expect(
      history.record(instanceId, reading(0, 87, { recentUsageFlat: true })).windows[0]
        ?.recentUsageFlat,
    ).toBeUndefined();
    expect(
      history.record(instanceId, reading(120, 87)).windows[0]?.recentUsageFlat,
    ).toBeUndefined();
    expect(history.record(instanceId, reading(150, 87)).windows[0]?.recentUsageFlat).toBe(true);
    expect(
      history.record(instanceId, { ...reading(151, 87), credentialFingerprint: "changed" })
        .windows[0]?.recentUsageFlat,
    ).toBeUndefined();
  });

  it("does not restore a supplied pace without measured history", () => {
    const history = makeUsageLimitHistory();
    expect(
      history.record(instanceId, reading(0, 87, { recentPercentPerHour: 12 })).windows[0]
        ?.recentPercentPerHour,
    ).toBeUndefined();
  });

  it("retains an hour's span even with updates every second", () => {
    const history = makeUsageLimitHistory();
    let latest = history.record(instanceId, reading(0));
    for (let second = 1; second <= 3600; second++) {
      latest = history.record(instanceId, reading(second / 60, 75 + second / 300));
    }
    expect(latest.windows[0]?.recentPercentPerHour).toBe(12);
  });
});
