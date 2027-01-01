// @effect-diagnostics globalDate:off -- Local calendar days are what is under test.
import { describe, expect, it } from "vite-plus/test";

import { formatComingTime, formatDayTime } from "./dayTime.ts";

const formats = {
  time: (at: Date) => `${at.getHours()}:00`,
  date: (at: Date) => `${at.getMonth() + 1}/${at.getDate()}`,
  dateWithYear: (at: Date) => `${at.getMonth() + 1}/${at.getDate()}/${at.getFullYear()}`,
};

describe("formatDayTime", () => {
  // Late in the evening, so "tomorrow" is a calendar day and not 24 hours away.
  const now = new Date(2026, 11, 22, 23, 30);

  it.each([
    [new Date(2026, 11, 22, 1), "1:00"],
    [new Date(2026, 11, 23, 0), "tomorrow at 0:00"],
    [new Date(2026, 11, 23, 23), "tomorrow at 23:00"],
    [new Date(2026, 11, 21, 15), "yesterday at 15:00"],
    [new Date(2026, 11, 24, 15), "12/24 15:00"],
    [new Date(2027, 0, 2, 15), "1/2/2027 15:00"],
  ])("%s reads %s", (at, label) => {
    expect(formatDayTime(at, now, formats)).toBe(label);
  });
});

describe("formatComingTime", () => {
  // Tuesday, late in the evening.
  const now = new Date(2026, 11, 22, 23, 30).getTime();
  const clock = (at: number) => `${new Date(at).getHours()}:00`;

  it.each([
    ["later today", new Date(2026, 11, 22, 23, 45), "23:00"],
    ["just after midnight", new Date(2026, 11, 23, 0, 15), "Wed 0:00"],
    ["in five days", new Date(2026, 11, 27, 15), "Sun 15:00"],
    ["in a week, the same weekday", new Date(2026, 11, 29, 15), "Dec 29, 15:00"],
    ["already over", new Date(2026, 11, 20, 15), "15:00"],
  ])("names the day of a moment %s", (_, at, label) => {
    expect(formatComingTime(at.getTime(), now, clock, undefined, "en-US")).toBe(label);
  });

  it("takes the day from the time zone of the clock", () => {
    const at = Date.parse("2026-12-23T04:30:00Z");
    const soon = at - 60 * 60_000;
    expect(formatComingTime(at, soon, () => "x", "America/New_York", "en-US")).toBe("x");
    expect(
      formatComingTime(at, at - 24 * 60 * 60_000, () => "x", "America/New_York", "en-US"),
    ).toBe("Tue x");
    expect(formatComingTime(at, at - 5 * 60 * 60_000, () => "x", "UTC", "en-US")).toBe("Wed x");
  });
});
