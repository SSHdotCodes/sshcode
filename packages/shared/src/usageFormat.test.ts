// @effect-diagnostics globalDate:off -- A fixed instant keeps calendar-window assertions deterministic.
import { ThreadId, type ThreadUsage } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  enumerateHourStarts,
  formatDateTimeShort,
  formatHourShort,
  formatPercent,
  formatRelativeHourShort,
  formatTokens,
  makeWindow,
  threadUsageRows,
} from "./usageFormat.ts";

describe("formatPercent", () => {
  it("distinguishes a small positive share from zero", () => {
    expect(formatPercent(0)).toBe("0.0%");
    expect(formatPercent(0.0004)).toBe("<0.1%");
    expect(formatPercent(0.0009)).toBe("<0.1%");
    expect(formatPercent(0.001)).toBe("0.1%");
    expect(formatPercent(0.023)).toBe("2.3%");
    expect(formatPercent(0.00004, 2)).toBe("<0.01%");
  });
});

describe("formatTokens", () => {
  it("moves to the next unit instead of writing 1000 of the smaller one", () => {
    expect(
      [999, 999_499, 999_500, 1_000_000, 999_600_000, 999_700_000_000].map(formatTokens),
    ).toEqual(["999", "999K", "1M", "1M", "1B", "1T"]);
  });
});

describe("hourly usage formatting", () => {
  it("keeps requested zones separate when formatting repeated calls", () => {
    const instant = "2026-08-11T12:37:00.000Z";
    for (const zone of ["UTC", "America/New_York", "Asia/Kathmandu", "UTC"]) {
      expect(formatHourShort(instant, zone)).toBe(
        new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric" }).format(
          new Date(instant),
        ),
      );
    }
    expect(() => formatHourShort(instant, "Etc/Unknown")).toThrow(RangeError);
    expect(formatHourShort("invalid", "UTC")).toBe("invalid");
  });

  it("uses the current system zone when no zone is supplied", () => {
    try {
      vi.stubEnv("TZ", "UTC");
      expect(formatHourShort("2026-08-11T12:37:00.000Z")).toBe("12 PM");
      vi.stubEnv("TZ", "America/New_York");
      expect(formatHourShort("2026-08-11T12:37:00.000Z")).toBe("8 AM");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("enumerates 24 fixed buckets across a rolling window", () => {
    const hours = enumerateHourStarts("2026-08-10T12:37:00.000Z", "2026-08-11T12:37:00.000Z");

    expect(hours).toHaveLength(24);
    expect(hours[0]).toBe("2026-08-10T12:37:00.000Z");
    expect(hours[23]).toBe("2026-08-11T11:37:00.000Z");
  });

  it("formats rolling instants in the requested time zone", () => {
    expect(formatHourShort("2026-08-11T00:37:00.000Z", "UTC")).toBe("12 AM");
    expect(formatHourShort("2026-08-11T12:37:00.000Z", "UTC")).toBe("12 PM");
    expect(formatDateTimeShort("2026-08-11T17:37:00.000Z", "UTC")).toBe("Aug 11, 5 PM");
  });

  it("disambiguates repeated hours during a fall-back transition", () => {
    expect(formatHourShort("2026-11-01T05:37:00.000Z", "America/New_York")).toBe("1 AM EDT");
    expect(formatHourShort("2026-11-01T06:37:00.000Z", "America/New_York")).toBe("1 AM EST");
  });

  it("makes hourly tooltip dates relative to the window in its requested time zone", () => {
    const windowEnd = "2026-08-11T14:37:00.000Z";

    expect(formatRelativeHourShort("2026-08-10T17:37:00.000Z", windowEnd, "UTC")).toBe(
      "5 PM yesterday",
    );
    expect(formatRelativeHourShort("2026-08-11T14:37:00.000Z", windowEnd, "UTC")).toBe(
      "2 PM today",
    );
    expect(
      formatRelativeHourShort(
        "2026-08-11T01:37:00.000Z",
        "2026-08-11T10:37:00.000Z",
        "America/Los_Angeles",
      ),
    ).toBe("6 PM yesterday");
  });

  it("starts hourly buckets on the viewer's clock hours within the last 24 hours", () => {
    try {
      vi.stubEnv("TZ", "UTC");
      const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");
      expect(window.resolution).toBe("hour");
      expect(window.sinceTime).toBe("2026-08-10T13:00:00.000Z");
      expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
      // A request at 12:10 belongs to the bucket labelled 12 PM, not 11 AM.
      const hours = enumerateHourStarts(window.sinceTime!, window.untilTime!);
      expect(hours).toHaveLength(24);
      expect(formatHourShort(hours.at(-1)!, "UTC")).toBe("12 PM");

      // On the hour, the window is the full 24 hours.
      expect(makeWindow(1, new Date("2026-08-11T12:00:30.000Z"), "hour").sinceTime).toBe(
        "2026-08-10T12:00:00.000Z",
      );

      // Kathmandu is UTC+5:45, so its clock hours fall at :15 past in UTC.
      vi.stubEnv("TZ", "Asia/Kathmandu");
      expect(makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour").sinceTime).toBe(
        "2026-08-10T13:15:00.000Z",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("degrades an unknown resolved zone to UTC instead of crashing", () => {
    const resolved = new Intl.DateTimeFormat().resolvedOptions();
    const resolvedOptions = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockReturnValue({ ...resolved, timeZone: "Etc/Unknown" });

    try {
      const now = new Date("2026-08-11T12:37:42.123Z");

      expect(makeWindow(1, now, "hour").timeZone).toBe("UTC");
      expect(makeWindow(30, now).timeZone).toBe("UTC");
    } finally {
      resolvedOptions.mockRestore();
    }
  });
});

describe("threadUsageRows", () => {
  const emptyTotals = {
    tokens: {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: 0,
    unpricedTokens: 0,
  };

  it("labels Subagents telemetry values with run and token units", () => {
    const singleRun: ThreadUsage = {
      readAt: "2026-11-29T12:00:00.000Z",
      allTime: emptyTotals,
      today: emptyTotals,
      weeklyShare: null,
      compactions: { count: 0, summarizedTokens: 0, unknownSizes: 0, last: null },
      subagentRuns: 1,
      subagents: [{ model: "qa-balanced", runs: 1, tokens: 0 }],
      notes: [],
    };
    const multiRun: ThreadUsage = {
      ...singleRun,
      subagentRuns: 2,
      subagents: [{ model: "qa-balanced", runs: 2, tokens: 12_500 }],
    };

    const [singleRow] = threadUsageRows(singleRun, ThreadId.make("t-1"), () => "12:00 PM");
    expect(singleRow).toMatchObject({
      label: "Subagents",
      value: "1 run · 0 tokens",
      details: ["qa-balanced 1 run · 0 tokens"],
    });

    const [multiRow] = threadUsageRows(multiRun, ThreadId.make("t-1"), () => "12:00 PM");
    expect(multiRow).toMatchObject({
      label: "Subagents",
      value: "2 runs · 12.5K tokens",
      details: ["qa-balanced 2 runs · 12.5K tokens"],
    });

    // Subagents on another computer have their transcripts there: no total may look complete.
    const twoComputers = threadUsageRows(
      {
        ...multiRun,
        allTime: {
          ...emptyTotals,
          tokens: { ...emptyTotals.tokens, outputTokens: 20_000 },
          costUsd: 4.2,
        },
        subagentsElsewhere: 5,
      },
      ThreadId.make("t-1"),
      () => "12:00 PM",
    );
    expect(twoComputers.map((row) => `${row.label} ${row.value}`)).toEqual([
      "Tokens 20K +",
      "Cost $4.20 +",
      "Subagents 2 runs · 12.5K tokens +",
    ]);
    for (const row of twoComputers)
      expect(row.details).toContain("5 subagents ran on another computer and are not counted.");
    const [onlyElsewhere] = threadUsageRows(
      { ...singleRun, subagentRuns: 0, subagents: [], subagentsElsewhere: 1 },
      ThreadId.make("t-1"),
      () => "12:00 PM",
    );
    expect(onlyElsewhere).toMatchObject({
      label: "Subagents",
      value: "1 elsewhere",
      details: ["1 subagent ran on another computer and is not counted."],
    });

    const [compactRow] = threadUsageRows(
      {
        ...singleRun,
        compactions: { count: 1, summarizedTokens: 0, unknownSizes: 1, last: null },
      },
      ThreadId.make("t-1"),
      () => "12:00 PM",
    );
    expect(compactRow?.details).toEqual([
      "1 compaction · input sizes unavailable",
      "1 compaction has no reported input size.",
    ]);

    const [updatingRow] = threadUsageRows(
      { ...multiRun, refreshing: true },
      ThreadId.make("t-1"),
      () => "12:00 PM",
    );
    expect(updatingRow?.details[0]).toBe("Updating usage…");
  });
});
