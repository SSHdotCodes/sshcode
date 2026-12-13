import { expect, it } from "vite-plus/test";
import { createInteractionTimings } from "./interaction-timings";

it("keeps only completed intervals and excludes time spent suspended", () => {
  const samples = createInteractionTimings();
  samples.edit(2, 7.4);
  samples.scroll(undefined, 10);
  samples.scroll(10, 26.6);
  expect(samples.take(30)).toEqual({ editCommitMs: "5", scrollGapMs: "17" });
  samples.edit(29, 500);
  samples.scroll(26.6, 501);
  samples.scroll(502, 501);
  expect(samples.take(510)).toBeUndefined();
  samples.edit(515, 515.2);
  expect(samples.take(520)).toEqual({ editCommitMs: "0", scrollGapMs: "" });
});

it("bounds both streams even during a very long session, then accepts new samples", () => {
  const samples = createInteractionTimings();
  for (let i = 0; i < 1000; i++) {
    samples.edit(i, i + 2);
    samples.scroll(i, i + 16);
  }
  const batch = samples.take(1100);
  expect(batch?.editCommitMs.split(",")).toHaveLength(96);
  expect(batch?.scrollGapMs.split(",")).toHaveLength(180);
  samples.scroll(1101, 1130);
  expect(samples.take(1200)).toEqual({ editCommitMs: "", scrollGapMs: "29" });
});
