import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  formatProviderResetTime,
  providerHealthNotice,
  providerProblem,
} from "./providerHealth.ts";

const now = Date.parse("2026-11-03T20:00:00.000Z");

describe("providerHealthNotice", () => {
  it("names a usage limit and when it ends", () => {
    const notice = providerHealthNotice(
      {
        recentFailure: {
          kind: "usage_limit",
          message: "You've hit your limit.",
          occurredAt: "2026-11-03T19:50:00.000Z",
          resetAt: "2026-11-03T22:40:00.000Z",
        },
      },
      now,
    );
    expect(notice?.kind).toBe("usage_limit");
    expect(notice?.title).toMatch(/^At its usage limit until \S/);
    expect(notice?.message).toBe("You've hit your limit.");
  });

  it("says when the last run failed for a provider error", () => {
    expect(
      providerHealthNotice(
        {
          recentFailure: {
            kind: "provider_error",
            message: "Billing required.",
            occurredAt: "2026-11-03T19:50:00.000Z",
          },
        },
        now,
      )?.title,
    ).toMatch(/^Last run failed at \S/);
  });

  it("keeps a run that ended signed out past the time another try is fair", () => {
    // Nothing has worked since, so the picker and Settings still say so.
    const notice = providerHealthNotice(
      {
        recentFailure: {
          kind: "authentication_error",
          message: "Signed out. Sign in again.",
          occurredAt: "2026-11-03T12:00:00.000Z",
          resetAt: "2026-11-03T13:00:00.000Z",
        },
      },
      now,
    );
    expect(notice?.title).toMatch(/^Signed out since \S/);
    expect(notice?.message).toBe("Signed out. Sign in again.");
  });

  it("does not call a refused key a sign-out", () => {
    const notice = providerHealthNotice(
      {
        recentFailure: {
          kind: "authentication_error",
          keyRefused: true,
          message: "API key refused. Replace it.",
          occurredAt: "2026-11-03T12:00:00.000Z",
        },
      },
      now,
    );
    expect(notice?.title).toMatch(/^API key refused since \S/);
  });

  it("is quiet for a healthy provider and once a limit has reset", () => {
    expect(providerHealthNotice({}, now)).toBeNull();
    expect(
      providerHealthNotice(
        {
          recentFailure: {
            kind: "usage_limit",
            message: "You've hit your limit.",
            occurredAt: "2026-11-03T17:00:00.000Z",
            resetAt: "2026-11-03T19:00:00.000Z",
          },
        },
        now,
      ),
    ).toBeNull();
  });
});

it("uses the same advisory credit sentence for picker, composer and usage rows", () => {
  const occurredAt = "2026-11-03T19:50:00.000Z";
  const message = "Budget exhausted. Add credits or raise the spending limit.";
  const notice = providerHealthNotice(
    { recentFailure: { kind: "billing_error", outOfCredit: true, occurredAt, message } },
    Date.parse("2030-01-01"),
  );
  expect(notice?.title).toBe("Out of credit");
  expect(notice?.message).toBe(
    `Out of credit since ${formatProviderResetTime(occurredAt, Date.parse("2030-01-01"))}: ${message}`,
  );
});

it("says which day it means: a weekday within the week, the date beyond it", () => {
  const at = (days: number) =>
    formatProviderResetTime(
      DateTime.formatIso(DateTime.makeUnsafe(now + days * 24 * 60 * 60_000)),
      now,
    );
  expect(at(0)).toMatch(/^\d{1,2}:\d{2}/);
  expect(at(-2)).toMatch(/^Sun/);
  expect(at(3)).toMatch(/^Fri/);
  // Claude's own check names a reset a moment early.
  const early = DateTime.formatIso(DateTime.makeUnsafe(now + 3 * 24 * 60 * 60_000 - 57));
  expect(formatProviderResetTime(early, now)).toBe(at(3));
  // Both would read as a day of this week.
  expect(at(-9)).toMatch(/^Oct 25/);
  expect(at(20)).toMatch(/^Nov 23/);
});

it("limits notices to the affected model and keeps provider rows quiet", () => {
  const provider = {
    recentFailure: {
      kind: "usage_limit" as const,
      message: "Fable limit reached.",
      occurredAt: "2026-11-03T19:50:00.000Z",
      resetAt: "2026-11-03T22:40:00.000Z",
      modelIds: ["fable"],
    },
  };
  expect(providerHealthNotice(provider, now)).toBeNull();
  expect(providerHealthNotice(provider, now, "opus")).toBeNull();
  expect(providerHealthNotice(provider, now, "fable")?.kind).toBe("usage_limit");
});

describe("providerProblem", () => {
  const ready = {
    status: "ready",
    installed: true,
    auth: { status: "authenticated" },
    setup: { canAuthenticate: true, canInstall: true },
  } as const;

  it("knows a sign-out that only a run noticed, and that a refused key is none", () => {
    const recentFailure = {
      kind: "authentication_error" as const,
      message: "Signed out. Sign in again with `claude auth login`.",
      occurredAt: "2026-11-03T12:00:00.000Z",
    };
    expect(providerProblem({ ...ready, recentFailure }, "Claude")).toEqual({
      text: "Claude is signed out.",
      signIn: true,
    });
    const elsewhere = { ...ready, setup: { canAuthenticate: false, canInstall: false } };
    expect(providerProblem({ ...elsewhere, recentFailure }, "Claude")).toEqual({
      text: recentFailure.message,
      signIn: false,
    });
    const refused = { ...recentFailure, keyRefused: true };
    expect(providerProblem({ ...ready, recentFailure: refused }, "Claude")).toBeNull();
  });

  it("offers to sign in only where an app can do it", () => {
    const signedOut = {
      ...ready,
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Run `claude auth login`.",
    } as const;
    expect(providerProblem(signedOut, "Claude")).toEqual({
      text: "Claude is signed out.",
      signIn: true,
    });
    expect(providerProblem({ ...signedOut, setup: undefined }, "Claude")).toEqual({
      text: "Run `claude auth login`.",
      signIn: false,
    });
  });

  it("names what stops a provider and stays quiet about one that works", () => {
    expect(providerProblem(ready, "Codex")).toBeNull();
    expect(providerProblem({ ...ready, status: "warning", message: "Slow" }, "Codex")).toBeNull();
    expect(providerProblem({ ...ready, status: "error", installed: false }, "Codex")?.text).toBe(
      "Codex is not installed.",
    );
  });
});

it("names a reset on the clock of the zone the device is in now", () => {
  const reset = () =>
    formatProviderResetTime("2026-11-04T04:30:00.000Z", now).replace(/\u202f/g, " ");
  try {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(reset()).toBe("8:30 PM");
    // Kiritimati is 14 hours ahead of UTC, so no zone these tests start in has its times.
    vi.stubEnv("TZ", "Pacific/Kiritimati");
    expect(reset()).toBe("6:30 PM");
  } finally {
    vi.unstubAllEnvs();
  }
});
