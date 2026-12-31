// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useElapsed } from "./SessionBox";

it("shares one clock between working cards and catches up immediately when shown", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: 3_599_000 });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const host = document.createElement("div");
  const root = createRoot(host);
  const labels = () => Array.from(host.children, (child) => child.textContent);
  const setHidden = (value: boolean) => {
    hidden.mockReturnValue(value);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  function Card({ since }: { since: string | null }) {
    return <span>{useElapsed(since)}</span>;
  }
  try {
    const start = new Date(0).toISOString();
    act(() =>
      root.render(
        <>
          <Card since={start} />
          <Card since={start} />
        </>,
      ),
    );
    expect(labels()).toEqual(["59m", "59m"]);
    expect(vi.getTimerCount()).toBe(1);
    setHidden(true);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(61_000);
    });
    setHidden(false);
    expect(labels()).toEqual(["1h 1m", "1h 1m"]);
    act(() => root.render(<Card since={null} />));
    expect(host.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    act(() => root.unmount());
    hidden.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
