import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { AgentElapsed, formatCompactElapsedSeconds } from "./AgentElapsed";

afterEach(() => {
  vi.restoreAllMocks();
});

it("renders the measured elapsed time on the first paint", () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T12:01:30.000Z"));

  const html = renderToStaticMarkup(
    createElement(AgentElapsed, {
      agent: {
        status: "running",
        startedAt: "2026-11-30T12:00:00.000Z",
        completedAt: null,
      },
    }),
  );

  expect(html).toContain("1m 30s");
});

it.each([
  [45, "45s"],
  [90, "1m"],
  [59 * 60 + 59, "59m"],
  [60 * 60, "1h"],
  [90 * 60, "1.5h"],
  [119 * 60, "1.9h"],
  [14 * 60 * 60 + 40 * 60, "14h"],
])("formats %ss as %s", (seconds, label) => {
  expect(formatCompactElapsedSeconds(seconds)).toBe(label);
});
