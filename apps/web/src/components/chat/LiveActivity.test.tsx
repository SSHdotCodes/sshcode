// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { LiveStatusRow, ToolElapsed, useLiveStatusClock } from "./LiveActivity";

function Timeline({ mounted }: { mounted: boolean }) {
  const elapsedMs = useLiveStatusClock("one phase");
  return mounted ? <LiveStatusRow label="Thinking" elapsedMs={elapsedMs} /> : null;
}

it("pauses out of view and catches up at the original second boundaries even with reduced motion", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let intersect: (visible: boolean) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        intersect = (isIntersecting) =>
          this.callback(
            [{ target, isIntersecting } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
      }
      unobserve() {}
      disconnect() {}
    },
  );

  const host = document.createElement("div");
  const root = createRoot(host);
  const motionState = () =>
    (host.firstElementChild as HTMLElement).style.getPropertyValue("--visible-animation-state");
  const setVisibility = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  try {
    await act(() => root.render(<Timeline mounted={false} />));
    vi.advanceTimersByTime(4_250);
    await act(() => root.render(<Timeline mounted />));
    expect(vi.getTimerCount()).toBe(0);
    await act(() => intersect(true));
    expect(host.textContent).toBe("Thinking· 4s");
    expect(motionState()).toBe("running");

    await act(() => intersect(false));
    expect(motionState()).toBe("paused");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2_500);
    await act(() => intersect(true));
    expect(host.textContent).toBe("Thinking· 6s");
    const mark = host.querySelector("svg");
    expect(mark).not.toBeNull();
    // A transform directly on the SVG wakes the main thread at every refresh.
    expect(mark?.closest(".live-status-mark")).toBeInstanceOf(HTMLElement);
    await act(() => {
      motion.matches = true;
      motion.dispatchEvent(new Event("change"));
    });
    expect(motionState()).toBe("paused");
    vi.advanceTimersByTime(250);
    expect(host.textContent).toBe("Thinking· 7s");
    expect(host.querySelector("svg")).toBe(mark);

    await act(() => setVisibility("hidden"));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    await act(() => setVisibility("visible"));
    expect(host.textContent).toBe("Thinking· 1m 07s");
    expect(motionState()).toBe("paused");
    await act(() => root.render(<Timeline mounted={false} />));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    await act(() => root.render(<Timeline mounted />));
    await act(() => intersect(true));
    expect(host.textContent).toBe("Thinking· 1m 08s");
  } finally {
    await act(() => root.unmount());
    visibility.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each([-300_000, 180_000])("times a tool on a computer %i ms off this clock", async (offset) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const startedAtMs = Date.now() + offset - 8_000;
    await act(() =>
      root.render(<ToolElapsed startedAtMs={startedAtMs} serverClockOffsetMs={offset} />),
    );
    expect(host.textContent).toBe("");
    vi.advanceTimersByTime(4_000);
    expect(host.textContent).toMatch(/^· 1[12]s$/);
    vi.advanceTimersByTime(60_000);
    expect(host.textContent).toMatch(/^· 1m 1[12]s$/);
  } finally {
    await act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("says how long a tool has been running once it takes ten seconds", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const startedAtMs = Date.now();
    vi.advanceTimersByTime(4_000);
    await act(() => root.render(<ToolElapsed startedAtMs={startedAtMs} />));
    expect(host.textContent).toBe("");
    vi.advanceTimersByTime(5_000);
    expect(host.textContent).toBe("");
    vi.advanceTimersByTime(2_000);
    expect(host.textContent).toMatch(/^· 1[01]s$/);
    vi.advanceTimersByTime(60_000);
    expect(host.textContent).toMatch(/^· 1m 1[01]s$/);
  } finally {
    await act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
