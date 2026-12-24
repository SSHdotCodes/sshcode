import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { runWhileIdle } from "./idleWork.ts";

afterEach(() => vi.unstubAllGlobals());

function* busyFor(steps: number, stepMs: number): Generator<void, string> {
  for (let i = 0; i < steps; i++) {
    const end = performance.now() + stepMs;
    while (performance.now() < end);
    yield;
  }
  return "done";
}

describe("runWhileIdle", () => {
  it("splits long work over idle slices and returns its result", async () => {
    let slices = 0;
    vi.stubGlobal("requestIdleCallback", (run: () => void) => {
      slices++;
      return setTimeout(run, 0);
    });
    await expect(runWhileIdle(busyFor(20, 2))).resolves.toBe("done");
    expect(slices).toBeGreaterThan(3);
  });

  it("works where the page has no idle callback, and passes errors on", async () => {
    vi.stubGlobal("requestIdleCallback", undefined);
    await expect(runWhileIdle(busyFor(2, 0))).resolves.toBe("done");
    await expect(
      runWhileIdle(
        (function* () {
          yield;
          throw new Error("bad dictionary");
        })(),
      ),
    ).rejects.toThrow("bad dictionary");
  });
});
