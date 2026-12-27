// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useChatAttentionNow } from "./useChatAttentionNow";

it.each([
  ["the window comes to the front", () => window.dispatchEvent(new Event("focus"))],
  ["the page shows again", () => document.dispatchEvent(new Event("visibilitychange"))],
  ["fifteen seconds pass", () => vi.advanceTimersByTime(15_000)],
])("notices a snooze that ended while the computer slept once %s", (_when, wake) => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-25T12:00:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const until = Date.parse("2026-10-25T12:10:30Z");
  const threads = [{ snoozedUntil: new Date(until).toISOString() }];
  const root = createRoot(document.createElement("div"));
  let now = 0;
  function Clock() {
    now = useChatAttentionNow(threads);
    return null;
  }
  try {
    act(() => root.render(<Clock />));
    expect(now).toBeLessThan(until);
    // Asleep the clock goes on and timers don't.
    vi.setSystemTime(until + 15_000);
    act(() => void wake());
    expect(now).toBeGreaterThanOrEqual(until);
  } finally {
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
