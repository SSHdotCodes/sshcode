// @vitest-environment jsdom
import { RunId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const describe = (resetAt: string | null) =>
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

it("treats a reset already past when the provider refused as unknown", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 8, 5) });
  expect(describe(new Date(2026, 11, 24, 7, 59).toISOString())).toBe(describe(null));
});

it("switches to Limit has reset with Resume now and no Snooze button once resetAt has passed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 12, 15) });
  const onResumeNow = vi.fn(async () => {});
  const onChange = vi.fn(async () => {});
  const item = usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    resetAt: new Date(2026, 11, 24, 11, 30).toISOString(),
    stoppedAt: new Date(2026, 11, 24, 6, 36).toISOString(),
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "12-hour",
    onChange,
    onResumeNow,
  });

  expect(item.title).toBe("Limit has reset");
  expect(item.description).toBe("You can resume this chat now.");

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<>{item.actions}</>));

  const labels = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
  expect(labels).toEqual(["Resume now"]);

  await act(async () => host!.querySelector("button")!.click());
  expect(onResumeNow).toHaveBeenCalledTimes(1);
  expect(onChange).not.toHaveBeenCalled();
});

it("offers Try again when reset time is unknown and onResumeNow is provided", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 12, 15) });
  const onResumeNow = vi.fn(async () => {});
  const item = usageLimitRecoveryBannerItem({
    runId: RunId.make("run-2"),
    resetAt: null,
    stoppedAt: new Date(2026, 11, 24, 7, 54).toISOString(),
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "12-hour",
    onChange: async () => {},
    onResumeNow,
  });

  expect(item.title).toBe("Usage limit reached");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<>{item.actions}</>));

  const labels = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
  expect(labels).toEqual(["Try again"]);
  await act(async () => host!.querySelector("button")!.click());
  expect(onResumeNow).toHaveBeenCalledTimes(1);
});

it("offers Resume now after a sleep over the reset, before its timer is due", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 8, 0) });
  const item = usageLimitRecoveryBannerItem({
    runId: RunId.make("run-3"),
    resetAt: new Date(2026, 11, 24, 11, 30, 15).toISOString(),
    stoppedAt: new Date(2026, 11, 24, 7, 54).toISOString(),
    snoozedUntil: null,
    recovery: null,
    timestampFormat: "12-hour",
    onChange: async () => {},
    onResumeNow: () => {},
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<>{item.actions}</>));
  expect(host.textContent).toContain("Resume at reset");
  // The clock went on while the computer slept, its timers did not.
  vi.setSystemTime(new Date(2026, 11, 24, 12, 0));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.textContent).toBe("Resume now");
});
