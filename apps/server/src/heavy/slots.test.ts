import { expect, it } from "vite-plus/test";
import { machineHeavySlots } from "./slots.ts";

it.each([
  ["linux", 24, 96, 6],
  ["linux", 7, 96, 1],
  ["linux", 32, 47, 2],
  ["linux", 2, 4, 1],
  ["linux", 64, 256, 8],
  ["darwin", 32, 128, 2],
  ["win32", 32, 128, 2],
] as const)("sizes the queue on %s with %i CPUs and %i GiB", (platform, cpus, gib, slots) => {
  expect(machineHeavySlots(platform, cpus, gib * 1024 ** 3)).toBe(slots);
});
