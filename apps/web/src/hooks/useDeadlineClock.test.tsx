// @vitest-environment jsdom
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useChatAttentionNow } from "./useChatAttentionNow";
import { useTodayStartMs } from "./useNowMinute";
import { useDeadlineClock } from "./useDeadlineClock";

it("wakes an unchanged thread at its deadline and leaves no timer running", () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const deadlines = [2_147_483_647 + 350];
  const shell = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    snoozedUntil: new Date(deadlines[0]!).toISOString(),
  };
  const node = document.createElement("div");
  const root = createRoot(node);
  function Status() {
    const now = new Date(useDeadlineClock(deadlines)).toISOString();
    return effectiveSnoozed(shell, { now }) ? "Snoozed" : threadWokeAt(shell, { now });
  }
  try {
    act(() => root.render(<Status />));
    expect(node.textContent).toBe("Snoozed");
    act(() => vi.advanceTimersByTime(deadlines[0]! - 1));
    expect(node.textContent).toBe("Snoozed");
    act(() => vi.advanceTimersByTime(1));
    expect(node.textContent).toBe(shell.snoozedUntil);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["focus", "visibilitychange"])(
  "refreshes the open chat, filter counts and day together on %s after sleep",
  (event) => {
    const before = new Date(2026, 0, 2, 23, 30).getTime();
    const deadlines = [before + 3_600_000];
    const threads = [{ snoozedUntil: new Date(deadlines[0]!).toISOString() }];
    vi.useFakeTimers({ now: before });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const node = document.createElement("div");
    const root = createRoot(node);
    function Window() {
      const chat = useDeadlineClock(deadlines);
      const sidebar = useChatAttentionNow(threads);
      const today = useTodayStartMs();
      return [chat >= deadlines[0]!, sidebar >= deadlines[0]!, today > before].join(",");
    }
    try {
      act(() => root.render(<Window />));
      expect(node.textContent).toBe("false,false,false");
      // The wall clock advanced while the browser's timers were suspended.
      vi.setSystemTime(deadlines[0]! + 1);
      act(() => {
        (event === "focus" ? window : document).dispatchEvent(new Event(event));
      });
      expect(node.textContent).toBe("true,true,true");
    } finally {
      act(() => root.unmount());
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);
