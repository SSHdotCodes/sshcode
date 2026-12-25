// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AgentElapsed } from "./AgentElapsed";

const AGENTS = 20;
let hidden = false;
const show = (visible: boolean) => {
  hidden = !visible;
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T12:00:00.000Z"));
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("counts for a whole team on one timer, and rests while the window is hidden", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const startedAt = new Date().toISOString();
  await act(async () =>
    root.render(
      Array.from({ length: AGENTS }, (_, index) => (
        <AgentElapsed key={index} agent={{ status: "running", startedAt, completedAt: null }} />
      )),
    ),
  );
  const labels = () => [...container.querySelectorAll("span")].map((node) => node.textContent);
  const written: Array<Node> = [];
  const observer = new MutationObserver((records) => {
    for (const { target } of records) written.push(target);
  });
  observer.observe(container, { subtree: true, childList: true, characterData: true });

  // One wake-up a second, not one per agent.
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(new Set(labels())).toEqual(new Set(["5s"]));

  show(false);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(0);
  written.length = 0;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(written).toHaveLength(0);

  // Right at once, before the next second.
  show(true);
  expect(new Set(labels())).toEqual(new Set(["10m 05s"]));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(new Set(labels())).toEqual(new Set(["10m 06s"]));

  await act(async () => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  observer.disconnect();
});
