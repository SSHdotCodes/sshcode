import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
  parseTimeOfDay,
  runAtAfterClockSetBack,
  runAtAfterZoneChange,
} from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("parses 24-hour times", () => {
    expect(parseTimeOfDay("09:30")).toEqual({ hour: 9, minute: 30 });
    expect(parseTimeOfDay("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(parseTimeOfDay("25:00")).toBeNull();
  });

  it("calculates interval schedules from the supplied instant", () => {
    const next = nextScheduledRunAt(
      { type: "interval", everyMs: 5 * 60_000 },
      DateTime.makeUnsafe("2026-07-01T16:00:00.000Z"),
    );
    expect(next ? DateTime.formatIso(DateTime.toUtc(next)) : null).toBe("2026-07-01T16:05:00.000Z");
  });

  it("clamps legacy sub-minute intervals to the one-minute execution floor", () => {
    const next = nextScheduledRunAt(
      { type: "interval", everyMs: 1_000 },
      DateTime.makeUnsafe("2026-07-01T16:00:00.000Z"),
    );
    expect(next ? DateTime.formatIso(DateTime.toUtc(next)) : null).toBe("2026-07-01T16:01:00.000Z");
  });

  it("moves only runs that a clock set back left out of reach", () => {
    const at = (value: string) =>
      DateTime.setZone(DateTime.makeUnsafe(value), DateTime.zoneMakeOffset(0));
    const moved = (
      schedule: Parameters<typeof runAtAfterClockSetBack>[0],
      dueAt: string,
      now: string,
    ) => {
      const next = runAtAfterClockSetBack(schedule, at(dueAt), at(now));
      return next && DateTime.formatIso(DateTime.toUtc(next));
    };
    const hourly = { type: "interval", everyMs: 3_600_000 } as const;
    expect(moved(hourly, "2026-07-01T10:00:00.000Z", "2026-07-01T09:00:00.000Z")).toBeNull();
    expect(moved(hourly, "2026-07-03T10:00:00.000Z", "2026-07-01T09:00:00.000Z")).toBe(
      "2026-07-01T10:00:00.000Z",
    );
    const daily = { type: "fixed_time", timeOfDay: "09:00" } as const;
    expect(moved(daily, "2026-07-02T09:00:00.000Z", "2026-07-01T10:00:00.000Z")).toBeNull();
    // Its 9:00 already ran: a second of correction must not run it again.
    expect(moved(daily, "2026-07-02T09:00:00.000Z", "2026-07-01T08:59:59.000Z")).toBeNull();
    expect(moved(daily, "2026-07-09T09:00:00.000Z", "2026-07-01T08:00:00.000Z")).toBe(
      "2026-07-01T09:00:00.000Z",
    );
    const once = { type: "once", runAt: "2026-07-09T09:00:00.000Z" } as const;
    expect(moved(once, "2026-07-09T09:00:00.000Z", "2026-07-01T08:00:00.000Z")).toBeNull();
  });

  it("keeps a fixed time on the clock of the zone the computer is in now", () => {
    const moved = (
      schedule: Parameters<typeof runAtAfterZoneChange>[0],
      dueAt: string,
      now: string,
      timeZone: string,
    ) => {
      const next = runAtAfterZoneChange(
        schedule,
        DateTime.makeUnsafe(dueAt),
        DateTime.makeZonedUnsafe(now, { timeZone }),
      );
      return next && DateTime.formatIso(DateTime.toUtc(next));
    };
    const daily = { type: "fixed_time", timeOfDay: "09:00" } as const;
    const tomorrowInNewYork = "2026-07-02T13:00:00.000Z";
    const noon = "2026-07-01T16:00:00.000Z";
    expect(moved(daily, tomorrowInNewYork, noon, "America/New_York")).toBeNull();
    // It ran at 9:00 in New York today: Los Angeles gets it tomorrow, not again today.
    expect(moved(daily, tomorrowInNewYork, noon, "America/Los_Angeles")).toBe(
      "2026-07-02T16:00:00.000Z",
    );
    expect(moved(daily, tomorrowInNewYork, noon, "Europe/London")).toBe("2026-07-02T08:00:00.000Z");
    // Flown east past 9:00: today's run still comes, at the time it had.
    expect(
      moved(daily, "2026-07-01T16:00:00.000Z", "2026-07-01T14:00:00.000Z", "America/New_York"),
    ).toBeNull();
    // A Monday run stays on Monday.
    const monday = { type: "fixed_time", timeOfDay: "00:30", weekdays: [1] } as const;
    expect(moved(monday, "2026-07-06T04:30:00.000Z", noon, "America/Los_Angeles")).toBe(
      "2026-07-06T07:30:00.000Z",
    );
    // Tokyo is 17 hours ahead of Los Angeles: its Monday comes first, not a week later.
    const mondays = { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] } as const;
    const mondayInLosAngeles = "2026-07-06T16:00:00.000Z";
    expect(moved(mondays, mondayInLosAngeles, "2026-07-05T03:00:00.000Z", "Asia/Tokyo")).toBe(
      "2026-07-06T00:00:00.000Z",
    );
    // Landed after Monday 9:00 there: this week's run still comes, at the time it had.
    expect(moved(mondays, mondayInLosAngeles, "2026-07-06T03:00:00.000Z", "Asia/Tokyo")).toBeNull();
    // Clocks change between now and the run; its time was already right.
    expect(
      moved(daily, "2026-11-01T14:00:00.000Z", "2026-10-31T14:00:00.000Z", "America/New_York"),
    ).toBeNull();
    const hourly = { type: "interval", everyMs: 3_600_000 } as const;
    expect(moved(hourly, tomorrowInNewYork, noon, "Europe/London")).toBeNull();
  });

  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it("skips fixed-time runs missed by more than the grace window", () => {
    const fixedTime = { type: "fixed_time", timeOfDay: "09:00" } as const;
    const dueAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
    const withinGrace = DateTime.makeUnsafe("2026-07-01T09:05:00.000Z");
    const pastGrace = DateTime.makeUnsafe("2026-07-01T15:00:00.000Z");
    // A run only slightly late (poll jitter, short sleep) still fires.
    expect(isMissedFixedTimeRun(fixedTime, dueAt, withinGrace)).toBe(false);
    // A run hours past its slot is skipped and rescheduled instead.
    expect(isMissedFixedTimeRun(fixedTime, dueAt, pastGrace)).toBe(true);
    // Interval schedules always catch up with a single run, never skip.
    expect(isMissedFixedTimeRun({ type: "interval", everyMs: 60_000 }, dueAt, pastGrace)).toBe(
      false,
    );
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    // Weekday masks are sets: order and duplicates do not change firing.
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    // Omitted, empty, and all-seven masks all mean daily.
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });

  it.each([
    ["9:00", "09:00"],
    ["09:00", "9:00"],
    ["0:30", "00:30"],
  ])("treats %s and %s as the same fixed-time schedule", (before, after) => {
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: before },
        { type: "fixed_time", timeOfDay: after },
      ),
    ).toBe(true);
  });
});

it("keeps a one-shot absolute instant across time zones and late restarts", () => {
  const schedule = { type: "once" as const, runAt: "2027-01-15T14:30:00.000Z" };
  const next = nextScheduledRunAt(schedule, DateTime.makeUnsafe("2027-01-18T20:00:00Z"));
  expect(next && DateTime.formatIso(DateTime.toUtc(next))).toBe(schedule.runAt);
  expect(
    isMissedFixedTimeRun(
      schedule,
      DateTime.makeUnsafe(schedule.runAt),
      DateTime.makeUnsafe("2027-01-18T20:00:00Z"),
    ),
  ).toBe(false);
  expect(isSameSchedule(schedule, { type: "once", runAt: "2027-01-15T14:30:00Z" })).toBe(true);
  expect(isSameSchedule(schedule, { type: "once", runAt: "2027-01-15T14:31:00Z" })).toBe(false);
});

it.each([
  ["2026-03-08T06:30:00Z", 7_200_000, "2026-03-08T08:30:00.000Z"],
  ["2026-11-01T05:30:00Z", 3_600_000, "2026-11-01T06:30:00.000Z"],
  ["2026-11-01T05:30:00Z", 7_200_000, "2026-11-01T07:30:00.000Z"],
  ["2026-11-01T06:30:00Z", 60_000, "2026-11-01T06:31:00.000Z"],
])("keeps intervals on elapsed time across Eastern DST from %s", (from, everyMs, expected) => {
  const next = nextScheduledRunAt(
    { type: "interval", everyMs },
    DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
  );
  expect(next && DateTime.formatIso(DateTime.toUtc(next))).toBe(expected);
});

it.each([
  ["2026-03-07T23:30:00Z", "2026-03-08T13:00:00.000Z"],
  ["2026-10-31T23:30:00Z", "2026-11-01T14:00:00.000Z"],
])("keeps fixed-time schedules on the Eastern calendar from %s", (from, expected) => {
  const next = nextScheduledRunAt(
    { type: "fixed_time", timeOfDay: "09:00" },
    DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
  );
  expect(next && DateTime.formatIso(DateTime.toUtc(next))).toBe(expected);
});

describe("interval hours and days", () => {
  const weekdays = {
    type: "interval",
    everyMs: 900_000,
    weekdays: [1, 2, 3, 4, 5],
    hours: "09:00-17:00",
  } as const;
  const next = (
    schedule: Parameters<typeof nextScheduledRunAt>[0],
    from: string,
    zone = "UTC",
    due?: string,
  ) => {
    const result = nextScheduledRunAt(
      schedule,
      DateTime.makeZonedUnsafe(from, { timeZone: zone }),
      due ? DateTime.makeUnsafe(due) : undefined,
    );
    return result && DateTime.formatIso(DateTime.toUtc(result));
  };

  it("uses the next opening, keeps the cadence inside it, and excludes the end", () => {
    expect(next(weekdays, "2027-01-15T08:30:00Z")).toBe("2027-01-15T09:00:00.000Z");
    expect(next(weekdays, "2027-01-15T09:01:00Z", "UTC", "2027-01-15T09:00:00Z")).toBe(
      "2027-01-15T09:15:00.000Z",
    );
    expect(next(weekdays, "2027-01-15T16:45:00Z")).toBe("2027-01-18T09:00:00.000Z");
    expect(next({ ...weekdays, hours: null }, "2027-01-15T23:46:00Z")).toBe(
      "2027-01-18T00:00:00.000Z",
    );
  });

  it("counts the early hours of an overnight shift with the day it started", () => {
    const night = { ...weekdays, weekdays: [5], hours: "22:00-02:00" };
    expect(next(night, "2027-01-15T00:15:00Z")).toBe("2027-01-15T22:00:00.000Z");
    expect(next(night, "2027-01-15T23:50:00Z")).toBe("2027-01-16T00:05:00.000Z");
    expect(next(night, "2027-01-16T01:45:00Z")).toBe("2027-01-22T22:00:00.000Z");
  });

  it("follows local hours over both clock changes, even when a window does not exist", () => {
    const zone = "America/New_York";
    expect(next(weekdays, "2027-03-12T21:50:00Z", zone)).toBe("2027-03-15T13:00:00.000Z");
    expect(next(weekdays, "2027-11-05T20:50:00Z", zone)).toBe("2027-11-08T14:00:00.000Z");
    expect(
      next({ ...weekdays, weekdays: [0], hours: "02:00-02:45" }, "2027-03-08T12:00:00Z", zone),
    ).toBe("2027-03-21T06:00:00.000Z");
    const now = DateTime.makeZonedUnsafe("2027-01-15T13:30:00Z", { timeZone: zone });
    const moved = runAtAfterZoneChange(weekdays, DateTime.makeUnsafe("2027-01-15T13:45:00Z"), now);
    expect(moved && DateTime.formatIso(DateTime.toUtc(moved))).toBe("2027-01-15T14:00:00.000Z");
  });

  it.each([
    // Only the end of the window exists on this day.
    ["2027-03-14T06:00:00Z", "02:30-03:15", "2027-03-14T07:00:00.000Z", "America/New_York"],
    ["2027-10-02T15:00:00Z", "02:15-02:40", "2027-10-02T15:30:00.000Z", "Australia/Lord_Howe"],
    // The clock returns to an open window, or to a few minutes before it opens again.
    ["2027-11-07T05:50:00Z", "00:30-01:40", "2027-11-07T06:00:00.000Z", "America/New_York"],
    ["2027-11-07T05:50:00Z", "01:15-01:40", "2027-11-07T06:15:00.000Z", "America/New_York"],
    ["2027-11-07T06:05:00Z", "01:15-01:40", "2027-11-07T06:15:00.000Z", "America/New_York"],
  ])("uses the first open minute after %s for Sunday hours %s", (from, hours, expected, zone) => {
    const schedule = { type: "interval", everyMs: 300_000, weekdays: [0], hours } as const;
    expect(next(schedule, from, zone)).toBe(expected);
  });

  it("distinguishes a changed window from reordering the same days", () => {
    expect(isSameSchedule(weekdays, { ...weekdays, weekdays: [5, 4, 3, 2, 1] })).toBe(true);
    expect(isSameSchedule(weekdays, { ...weekdays, weekdays: [0] })).toBe(false);
    expect(isSameSchedule(weekdays, { ...weekdays, hours: "10:00-11:00" })).toBe(false);
  });
});
