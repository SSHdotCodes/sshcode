import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { google, weekly } from "./accountAvailability.testkit.ts";
import { heldAsBackup } from "./accountAvailability.ts";

const now = Date.parse("2026-12-21T05:00:00.000Z");

describe("heldAsBackup", () => {
  const pro = google("antigravity_pro", "Google Pro", [weekly(10)], {
    backupFor: ProviderInstanceId.make("antigravity"),
  });

  it("holds the backup while the account it backs up has weekly room", () => {
    const ultra = google("antigravity", "Google Ultra", [weekly(81)]);
    expect(heldAsBackup(pro, [ultra, pro], now, "gemini-4-neon")).toContain(
      "only after Google Ultra's weekly limit runs out",
    );
    expect(heldAsBackup(pro, [ultra, pro], now)).toBeDefined();
  });

  it("releases it once that weekly limit is used up, for the models it covers", () => {
    const ultra = google("antigravity", "Google Ultra", [weekly(100)]);
    expect(heldAsBackup(pro, [ultra, pro], now, "gemini-4-neon")).toBeUndefined();
    // Opus draws on Ultra's separate Claude & GPT window, which still has room.
    expect(heldAsBackup(pro, [ultra, pro], now, "claude-opus-5-5")).toBeDefined();
    const limited = google("antigravity", "Google Ultra", [weekly(97, { limited: true })]);
    expect(heldAsBackup(pro, [limited, pro], now, "gemini-helium")).toBeUndefined();
  });

  it("holds the backup again after the weekly reset, even with the same exhausted reading", () => {
    const ultra = google("antigravity", "Google Ultra", [
      weekly(100, { limited: true, resetsAt: "2026-12-21T05:01:00.000Z" }),
    ]);
    expect(heldAsBackup(pro, [ultra, pro], now, "gemini-4-neon")).toBeUndefined();
    expect(heldAsBackup(pro, [ultra, pro], now + 60_001, "gemini-4-neon")).toBeDefined();
  });

  it.each([weekly(99.6), weekly(99.6, { limited: false }), weekly(100, { limited: false })])(
    "keeps the backup held with room at $usedPercent% (limited=$limited)",
    (window) => {
      const ultra = google("antigravity", "Google Ultra", [window]);
      expect(heldAsBackup(pro, [ultra, pro], now, "gemini-4-neon")).toBeDefined();
    },
  );

  it.each([{ installed: false }, { availability: "unavailable" }] as const)(
    "releases the backup when the primary cannot run (%o)",
    (state) => {
      const ultra = google("antigravity", "Google Ultra", [weekly(20)], state);
      expect(heldAsBackup(pro, [ultra, pro], now, "gemini-4-neon")).toBeUndefined();
    },
  );

  it("releases it when the account it backs up is signed out, off or missing", () => {
    const signedOut = google("antigravity", "Google Ultra", [weekly(20)], {
      auth: { status: "unauthenticated" },
    });
    const off = google("antigravity", "Google Ultra", [weekly(20)], { enabled: false });
    expect(heldAsBackup(pro, [signedOut, pro], now)).toBeUndefined();
    expect(heldAsBackup(pro, [off, pro], now)).toBeUndefined();
    expect(heldAsBackup(pro, [pro], now)).toBeUndefined();
  });

  const refused = (hours: number, checkedAt: string, windows = [weekly(99)]) => {
    const ultra = google("antigravity", "Google Ultra", windows, {
      recentFailure: {
        kind: "usage_limit",
        occurredAt: "2026-12-21T04:00:00.000Z",
        resetAt: DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe("2026-12-21T04:00:00.000Z"), { hours }),
        ),
        message: "Usage limit reached.",
      },
    });
    return { ...ultra, usageLimits: { ...ultra.usageLimits!, checkedAt } };
  };

  it("believes a refusal that lasts days over an older weekly reading", () => {
    const before = "2026-12-21T03:50:00.000Z";
    for (const hours of [48, 10]) {
      expect(
        heldAsBackup(pro, [refused(hours, before), pro], now, "gemini-4-neon"),
      ).toBeUndefined();
      expect(
        heldAsBackup(pro, [refused(hours, before, []), pro], now, "gemini-4-neon"),
      ).toBeUndefined();
    }
    // Still out in its last hour, not only while the reset is far away.
    const late = Date.parse("2026-12-23T03:00:00.000Z");
    expect(heldAsBackup(pro, [refused(48, before), pro], late, "gemini-4-neon")).toBeUndefined();
    // A five-hour limit passes, and a newer reading with room wins.
    expect(heldAsBackup(pro, [refused(5, before), pro], now, "gemini-4-neon")).toBeDefined();
    const after = "2026-12-21T04:30:00.000Z";
    expect(
      heldAsBackup(pro, [refused(48, after, [weekly(40)]), pro], now, "gemini-4-neon"),
    ).toBeDefined();
  });

  it("releases it for good after a sign-in failure, also once the retry time has passed", () => {
    const ultra = google("antigravity", "Google Ultra", [weekly(20)], {
      recentFailure: {
        kind: "authentication_error",
        occurredAt: "2026-12-21T01:00:00.000Z",
        resetAt: "2026-12-21T03:00:00.000Z",
        message: "Sign in again.",
      },
    });
    expect(heldAsBackup(pro, [ultra, pro], now, "gemini-4-neon")).toBeUndefined();
  });

  it("never holds an account without backupFor", () => {
    const ultra = google("antigravity", "Google Ultra", [weekly(10)]);
    expect(heldAsBackup(ultra, [ultra, pro], now)).toBeUndefined();
  });
});
