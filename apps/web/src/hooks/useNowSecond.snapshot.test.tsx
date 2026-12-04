// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

it("keeps getSnapshot pure across React's double-read while refreshing after an idle gap on subscribe", async () => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const start = Date.now();
  let currentNow = start;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
  const { useNowSecond } = await import("./useNowSecond");

  // Simulate an idle gap past 1s before the first consumer mounts, and advance
  // the clock across the 999 -> 1000 ms boundary if getSnapshot ever read it.
  let read = 0;
  currentNow = start + 5_000;
  clock.mockImplementation(() =>
    new Error().stack?.includes("at getSnapshot") ? start + 999 + read++ : currentNow,
  );

  const container = document.createElement("div");
  const root = createRoot(container);
  const Clock = () => <output>{useNowSecond()}</output>;
  try {
    await act(async () => root.render(<Clock />));
    expect(container.querySelector("output")?.textContent).toBe(String(start + 5_000));
    expect(errors.mock.calls.flat().join("\n")).not.toMatch(
      /result of getSnapshot should be cached/,
    );
  } finally {
    await act(async () => root.unmount());
    clock.mockRestore();
    errors.mockRestore();
    vi.unstubAllGlobals();
  }
});
