// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useNowMinuteMs } from "./useNowMinute";

it("keeps a chat without a timed notice still and shows the current minute when one arrives", () => {
  vi.useFakeTimers({ now: 90_000 });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  function Chat({ timed }: { timed: boolean }) {
    draws++;
    const now = useNowMinuteMs(timed);
    return timed ? now : null;
  }
  try {
    act(() => root.render(<Chat timed={false} />));
    const before = draws;
    act(() => vi.advanceTimersByTime(60_000));
    expect(draws).toBe(before);
    act(() => root.render(<Chat timed />));
    expect(node.textContent).toBe("120000");
    act(() => vi.advanceTimersByTime(30_000));
    expect(node.textContent).toBe("180000");
    act(() => root.render(<Chat timed={false} />));
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
