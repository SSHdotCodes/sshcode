import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  formatDayAwareTimestamp,
  formatElapsedDurationLabel,
  formatExpiresInLabel,
  formatRelativeTime,
  formatRelativeTimeLabel,
  formatRelativeTimeUntil,
  formatRelativeTimeUntilLabel,
  formatShortTimestamp,
  formatTimestamp,
  formatUpcomingTimestamp,
  getRelativeTimeState,
  resolveTimestampLocale,
} from "./timestampFormat";

describe("resolveTimestampLocale", () => {
  it("defers to the runtime default when the host reports no locale", () => {
    expect(resolveTimestampLocale(null)).toBeUndefined();
    expect(resolveTimestampLocale(undefined)).toBeUndefined();
    expect(resolveTimestampLocale("   ")).toBeUndefined();
  });

  it("uses a BCP-47 tag reported by the host", () => {
    expect(resolveTimestampLocale("en-GB")).toBe("en-GB");
  });

  it("defers to the runtime default rather than throwing on an unusable tag", () => {
    // The desktop bridge normalizes POSIX identifiers before reporting them, so
    // anything Intl still rejects here falls back instead of breaking every
    // timestamp in the UI.
    expect(resolveTimestampLocale("not a locale")).toBeUndefined();
    expect(resolveTimestampLocale("en_GB")).toBeUndefined();
  });
});

describe("formatShortTimestamp", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([
    ["en-GB", "15:44"],
    ["en-US", "3:44 PM"],
  ])("honors %s and the explicit hour-cycle settings", async (locale, localTime) => {
    vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => locale } });
    vi.resetModules();
    const { formatShortTimestamp: format } = await import("./timestampFormat");
    const date = new Date(2026, 3, 7, 15, 44).toISOString();
    // ICU can separate the day period with a narrow no-break space.
    expect(format(date, "locale").replace(/[  ]/g, " ")).toBe(localTime);
    expect(format(date, "12-hour").replace(/[  ]/g, " ")).toMatch(/^3:44 [ap]m$/i);
    expect(format(date, "24-hour")).toBe("15:44");
  });
});

describe("formatResetMoment", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const at = (day: number, hour: number, minute = 0, second = 0) =>
    new Date(2026, 11, day, hour, minute, second).getTime();
  // A Thursday.
  const now = at(24, 12, 30);

  async function formatterFor(locale: string) {
    vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => locale } });
    vi.resetModules();
    const { formatResetMoment } = await import("./timestampFormat");
    return (when: number, format: "locale" | "12-hour" | "24-hour" = "locale") =>
      // ICU can separate the day period with a narrow no-break space.
      formatResetMoment(when, format, now).replace(/[\u00a0\u202f]/g, " ");
  }

  it("says the time today, the weekday this week and the date after that", async () => {
    const format = await formatterFor("en-US");
    expect(format(at(24, 18, 7))).toBe("6:07 PM");
    expect(format(at(24, 18))).toBe("6 PM");
    expect(format(at(25, 9))).toBe("Fri 9 AM");
    expect(format(at(30, 23, 59))).toBe("Wed 11:59 PM");
    // The same weekday a week on would read as today's.
    expect(format(at(31, 9))).toBe("Dec 31");
    expect(format(at(38, 9))).toBe("Jan 7");
  });

  it("takes a reset reported a second early as its minute", async () => {
    const format = await formatterFor("en-US");
    expect(format(at(25, 8, 59, 59))).toBe("Fri 9 AM");
  });

  it("follows the clock setting and the locale", async () => {
    const us = await formatterFor("en-US");
    expect(us(at(25, 9), "24-hour")).toBe("Fri 09:00");
    const german = await formatterFor("de-DE");
    expect(german(at(24, 18, 7))).toBe("18:07");
    expect(german(at(25, 9))).toBe("Fr., 09:00");
    expect(german(at(38, 9))).toBe("7. Jan.");
    expect(german(at(24, 18, 7), "12-hour")).toBe("6:07 PM");
  });
});

describe("resolveWeekStartsOn", () => {
  it.each([
    ["en-US", 0],
    ["en-GB", 1],
    ["pl-PL", 1],
    ["ar-EG", 6],
  ])("starts the %s week on weekday %i", async (locale, weekday) => {
    const { resolveWeekStartsOn } = await import("./timestampFormat");
    expect(resolveWeekStartsOn(locale)).toBe(weekday);
  });

  it("leaves the default to the caller for a malformed locale", async () => {
    const { resolveWeekStartsOn } = await import("./timestampFormat");
    expect(resolveWeekStartsOn("not a locale")).toBeUndefined();
  });

  it("follows the locale the desktop host reports", async () => {
    vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => "en-GB" } });
    vi.resetModules();
    const { weekStartsOn } = await import("./timestampFormat");
    expect(weekStartsOn).toBe(1);
    vi.unstubAllGlobals();
    vi.resetModules();
  });
});

describe("formatChatTimestampTooltip", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each(["de-DE", "it-IT"])("keeps the English date label in a %s runtime", async (locale) => {
    const DateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      return new DateTimeFormat(locales ?? locale, options);
    });
    vi.resetModules();
    const { formatChatTimestampTooltip: format } = await import("./timestampFormat");
    const date = new Date(2026, 5, 4, 14, 4, 23).toISOString();

    expect(format(date, "24-hour")).toBe("14:04, 4th June 2026");
    expect(format(date, "24-hour", true)).toBe("14:04:23, 4th June 2026");
    expect(format("invalid", "24-hour", true)).toBe("");
  });
});

describe("formatDayAwareTimestamp", () => {
  // Instants are built with the local-time Date constructor so the
  // calendar-day boundaries hold in any test timezone or locale.
  const iso = (y: number, monthIndex: number, d: number, h: number, mi: number) =>
    new Date(y, monthIndex, d, h, mi).toISOString();
  const now = new Date(2026, 7, 14, 12, 0).getTime();
  const time = (isoDate: string) => formatShortTimestamp(isoDate, "12-hour");

  it("shows time only for today", () => {
    const messageAt = iso(2026, 7, 14, 9, 30);
    expect(formatDayAwareTimestamp(messageAt, "12-hour", now)).toBe(time(messageAt));
  });

  it("labels the previous calendar day as yesterday even when under 24h old", () => {
    const messageAt = iso(2026, 7, 13, 23, 30);
    const justPastMidnight = new Date(2026, 7, 14, 0, 30).getTime();
    expect(formatDayAwareTimestamp(messageAt, "12-hour", justPastMidnight)).toBe(
      `yesterday at ${time(messageAt)}`,
    );
  });

  it("prefixes older same-year messages with the numeric date", () => {
    const messageAt = iso(2026, 7, 12, 12, 34);
    const datePart = new Intl.DateTimeFormat(undefined, {
      month: "numeric",
      day: "numeric",
    }).format(new Date(messageAt));
    expect(formatDayAwareTimestamp(messageAt, "12-hour", now)).toBe(
      `${datePart} ${time(messageAt)}`,
    );
  });

  it("includes the year once the calendar year differs", () => {
    const messageAt = iso(2025, 11, 31, 18, 0);
    const datePart = new Intl.DateTimeFormat(undefined, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
    }).format(new Date(messageAt));
    expect(formatDayAwareTimestamp(messageAt, "12-hour", now)).toBe(
      `${datePart} ${time(messageAt)}`,
    );
  });

  it("uses the host locale for both the numeric date and wall-clock time", async () => {
    vi.stubGlobal("window", {
      desktopBridge: { getSystemLocale: () => "en-GB" },
    });
    vi.resetModules();

    const { formatDayAwareTimestamp: formatWithHostLocale } = await import("./timestampFormat");
    const messageAt = iso(2026, 7, 12, 15, 44);

    expect(formatWithHostLocale(messageAt, "locale", now)).toBe("12/08 15:44");

    vi.unstubAllGlobals();
  });

  it("returns an empty string for invalid input", () => {
    expect(formatDayAwareTimestamp("not-a-date", "12-hour", now)).toBe("");
  });
});

describe("formatUpcomingTimestamp", () => {
  const now = new Date(2026, 7, 14, 12, 0).getTime();

  it.each([
    [14, ""],
    [15, "tomorrow at "],
    [13, "yesterday at "],
  ])("keeps the reset day visible for day %i", (day, prefix) => {
    const resetAt = new Date(2026, 7, day, 14, 30).toISOString();
    expect(formatUpcomingTimestamp(resetAt, "12-hour", now)).toBe(
      `${prefix}${formatShortTimestamp(resetAt, "12-hour")}`,
    );
  });

  it("preserves the date of an older reset in the transcript", () => {
    const resetAt = new Date(2026, 7, 12, 14, 30).toISOString();
    expect(formatUpcomingTimestamp(resetAt, "12-hour", now)).toBe(
      formatDayAwareTimestamp(resetAt, "12-hour", now),
    );
  });
});

describe("invalid timestamp inputs", () => {
  it("returns an empty timestamp instead of throwing", () => {
    expect(formatTimestamp("not-a-date", "12-hour")).toBe("");
  });

  it("returns an empty short timestamp instead of throwing", () => {
    expect(formatShortTimestamp("not-a-date", "12-hour")).toBe("");
  });

  it("returns an empty relative time label instead of a NaN label", () => {
    expect(formatRelativeTime("not-a-date")).toBeNull();
    expect(formatRelativeTimeLabel("not-a-date")).toBe("");
  });

  it("distinguishes missing and invalid relative time state", () => {
    expect(getRelativeTimeState(null)).toEqual({ status: "missing" });
    expect(getRelativeTimeState("not-a-date")).toEqual({ status: "invalid" });
  });

  it("returns an empty elapsed duration instead of a NaN label", () => {
    expect(formatElapsedDurationLabel("not-a-date")).toBe("");
  });

  it("returns an empty relative time until label instead of a NaN label", () => {
    expect(formatRelativeTimeUntil("not-a-date")).toBeNull();
    expect(formatRelativeTimeUntilLabel("not-a-date")).toBe("");
  });

  it("returns an empty expires-in label instead of a NaN label", () => {
    expect(formatExpiresInLabel("not-a-date")).toBe("");
  });
});

it("refreshes the time, date and reset label together when a window changes time zones", async () => {
  vi.stubEnv("TZ", "America/New_York");
  vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => "en-US" } });
  vi.resetModules();
  try {
    const formats = await import("./timestampFormat");
    const sent = "2027-03-01T05:30:00Z";
    const now = Date.parse("2027-03-01T12:30:00Z");
    const labels = () => [
      formats.formatChatTimestampTooltip(sent, "24-hour"),
      formats.formatDayAwareTimestamp(sent, "24-hour", now),
      formats.formatUpcomingTimestamp(sent, "24-hour", now + 3 * 86_400_000),
      formats.formatResetMoment(Date.parse(sent), "24-hour", Date.parse(sent) - 60_000),
    ];
    expect(labels()).toEqual(["00:30, 1st March 2027", "00:30", "3/1 00:30", "00:30"]);
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(labels()).toEqual([
      "21:30, 28th February 2027",
      "yesterday at 21:30",
      "2/28 21:30",
      "21:30",
    ]);
    vi.stubEnv("TZ", "Asia/Kathmandu");
    expect(formats.formatClockTime(Date.parse(sent), "24-hour")).toBe("11:15");
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
