import { expect, it } from "vite-plus/test";
import { formatDiffCount, formatDiffSummary } from "./diffCount.ts";

it("keeps full change counts until one side exceeds 99,999", () => {
  expect(formatDiffSummary({ insertions: 99_999, deletions: 64_479 })).toEqual({
    insertions: `+${formatDiffCount(99_999)}`,
    deletions: `−${formatDiffCount(64_479)}`,
    full: undefined,
  });
  expect(formatDiffSummary({ insertions: 100_000, deletions: 0 }).insertions).toBe("+100K");
});

it("compacts both change counts and keeps their exact values for the tooltip", () => {
  expect(formatDiffSummary({ insertions: 1_021_513, deletions: 64_479 })).toEqual({
    insertions: "+1.0M",
    deletions: "−64K",
    full: `+${formatDiffCount(1_021_513)} −${formatDiffCount(64_479)}`,
  });
});
