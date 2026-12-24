import { RunId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

afterEach(() => vi.useRealTimers());

const describe = (resetAt: string) =>
  usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    resetAt,
    stoppedAt: new Date(2026, 11, 24, 8, 0).toISOString(),
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "12-hour",
    onChange: async () => {},
  }).description;

it("names the reset the way the limit row above it does, without a date or seconds", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 8, 0) });
  expect(describe(new Date(2026, 11, 24, 10, 55, 20).toISOString())).toBe("Resets 10:55 AM");
  expect(describe(new Date(2026, 11, 25, 9, 30, 5).toISOString())).toBe(
    "Resets tomorrow at 9:30 AM",
  );
});
