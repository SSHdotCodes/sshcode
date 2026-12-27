// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";

import { wrappedSeason } from "./season.ts";

describe("wrappedSeason", () => {
  it.each([
    ["2026-11-30T23:59:59", 2026, false],
    ["2026-12-01T00:00:00", 2026, true],
    ["2026-12-31T23:59:59", 2026, true],
    ["2027-01-01T00:00:00", 2026, true],
    ["2027-01-31T23:59:59", 2026, true],
    ["2027-02-01T00:00:00", 2027, false],
  ])("on %s tells about %i, offered: %s", (now, year, open) => {
    expect(wrappedSeason(new Date(now))).toEqual({ year, open });
  });
});
