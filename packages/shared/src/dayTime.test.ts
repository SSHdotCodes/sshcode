// @effect-diagnostics globalDate:off -- Local calendar days are what is under test.
import { describe, expect, it } from "vite-plus/test";

import { formatDayTime } from "./dayTime.ts";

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
