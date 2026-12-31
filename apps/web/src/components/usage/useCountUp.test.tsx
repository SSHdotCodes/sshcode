// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useCountUp } from "./useCountUp";

function Total({ tokens }: { tokens: number }) {
  return <output>{useCountUp(tokens)}</output>;
}

it("keeps a live update in range when the frame began before the total arrived", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  let frame: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(() => root.render(<Total tokens={0} />));
    await act(() => root.render(<Total tokens={1_000} />));
    await act(() => frame(95));
    expect(host.textContent).toBe("0");
    await act(() => frame(200));
    expect(Number(host.textContent)).toBeGreaterThan(0);
    expect(Number(host.textContent)).toBeLessThan(1_000);
    await act(() => frame(1_000));
    expect(host.textContent).toBe("1000");
  } finally {
    await act(() => root.unmount());
    now.mockRestore();
    vi.unstubAllGlobals();
  }
});
