import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { withLastUsageReading } from "./usageLimitFreshness.ts";

// Review reproducer (modelscope-review-1): windows age out (reset passed, or a whole window
// length old) but a balance never does. Short-term magicubes expire every 24 hours, so a
// balance read two days ago is republished beside every failed probe indefinitely.
describe("balance-only reading after failed probes", () => {
  const HOUR = 3_600_000;
  const base = Date.parse("2026-11-20T12:00:00.000Z");
  const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(base + hours * HOUR));
  const last: ServerProviderUsageLimits = {
    checkedAt: at(0),
    windows: [],
    balance: { available: 250, unit: "magicubes", label: "Magicubes" },
  };

  it("does not republish a balance read more than a day ago", () => {
    const now = base + 48 * HOUR;
    const failed = makeUnavailableUsageLimits({
      checkedAt: at(48),
      reason: "probeFailed",
      message: "ModelScope could not report remaining magicubes.",
    });
    expect(withLastUsageReading(failed, last, now).balance).toBeUndefined();
  });
});
