// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";

import { dayName, dayNumber, dayOfName, peakOf, zoneYear } from "./wrappedSpans.ts";

const at = (iso: string) => Date.parse(iso);

describe("zoneYear", () => {
  it("splits a year where the clocks change", () => {
    const year = zoneYear("America/New_York", 2026)!;
    expect(year.map(({ from, minutes }) => [new Date(from).toISOString(), minutes])).toEqual([
      ["2026-01-01T05:00:00.000Z", -300],
      ["2026-03-08T07:00:00.000Z", -240],
      ["2026-11-01T06:00:00.000Z", -300],
    ]);
    expect(year.at(-1)!.until).toBe(at("2027-01-01T05:00:00Z"));
    for (let index = 1; index < year.length; index++)
      expect(year[index]!.from).toBe(year[index - 1]!.until);
  });

  it("knows zones without summer time, half hours and the south", () => {
    expect(zoneYear("UTC", 2026)).toHaveLength(1);
    expect(zoneYear("Asia/Kolkata", 2026)!.map(({ minutes }) => minutes)).toEqual([330]);
    expect(zoneYear("Australia/Lord_Howe", 2026)!.map(({ minutes }) => minutes)).toEqual([
      660, 630, 660,
    ]);
    expect(zoneYear("Mars/Olympus", 2026)).toBeNull();
  });

  it("splits on the exact millisecond when clocks change at midnight", () => {
    // Santiago falls back from 00:00 (-03) to 23:00 (-04) the day before.
    const santiago = zoneYear("America/Santiago", 2026)!;
    const fallBack = at("2026-04-05T03:00:00.000Z");
    expect(santiago[0]!.until).toBe(fallBack);
    expect(santiago[1]!.from).toBe(fallBack);
    expect(dayName(dayNumber(santiago, fallBack))).toBe("2026-04-04");

    // Havana springs forward and falls back at midnight.
    const havana = zoneYear("America/Havana", 2026)!;
    expect(havana.map(({ from, minutes }) => [new Date(from).toISOString(), minutes])).toEqual([
      ["2026-01-01T05:00:00.000Z", -300],
      ["2026-03-08T05:00:00.000Z", -240],
      ["2026-11-01T05:00:00.000Z", -300],
    ]);
  });

  it("puts every hour of a year on the day a calendar shows", () => {
    for (const zone of ["America/New_York", "Australia/Lord_Howe", "Pacific/Auckland"]) {
      const year = zoneYear(zone, 2028)!;
      const calendar = new Intl.DateTimeFormat("en-CA", { timeZone: zone, dateStyle: "short" });
      const days = new Set<number>();
      for (let time = year[0]!.from; time < year.at(-1)!.until; time += 60 * 60_000) {
        const day = dayNumber(year, time);
        days.add(day);
        if (dayName(day) !== calendar.format(time))
          expect(dayName(day)).toBe(calendar.format(time));
      }
      expect(days.size).toBe(366);
    }
    expect(dayName(dayOfName("2028-02-29"))).toBe("2028-02-29");
  });
});

describe("peakOf", () => {
  const utc = zoneYear("UTC", 2026)!;
  const from = at("2026-07-01T23:00:00Z") / 1000;

  it("finds the most agents in the same moment, and who stops makes room", () => {
    // Two begin, one stops in the second another begins, all stop after midnight.
    const spans = { from, steps: "0UU600DU600U3600DDD" };
    const { peak, days } = peakOf([spans], utc);
    expect(peak).toEqual({ agents: 3, at: at("2026-07-01T23:20:00Z") });
    expect([...days].map(([day, agents]) => [dayName(day), agents])).toEqual([
      ["2026-07-01", 3],
      ["2026-07-02", 3],
    ]);
  });

  it("lays two computers over each other instead of adding their peaks up", () => {
    const first = { from, steps: "0UUU60DDD600U60D" };
    const second = { from: from + 660, steps: "0UU30DD" };
    expect(peakOf([first], utc).peak?.agents).toBe(3);
    expect(peakOf([second], utc).peak?.agents).toBe(2);
    expect(peakOf([first, second], utc).peak?.agents).toBe(3);
    const together = { from: from + 30, steps: "0UU30DD" };
    expect(peakOf([first, together], utc).peak).toEqual({ agents: 5, at: (from + 30) * 1000 });
  });

  it("has no peak without work", () => {
    expect(peakOf([], utc).peak).toBeNull();
  });

  it("caps days and peaks to the year when a span runs far into the future", () => {
    const start = at("2026-12-30T00:00:00Z") / 1000;
    const farFuture = at("9999-12-31T23:59:59Z") / 1000;
    const { peak, days } = peakOf([{ from: start, steps: `0U${farFuture - start}D` }], utc);
    expect(peak).toEqual({ agents: 1, at: start * 1000 });
    expect([...days].map(([day, agents]) => [dayName(day), agents])).toEqual([
      ["2026-12-30", 1],
      ["2026-12-31", 1],
    ]);
  });
});
