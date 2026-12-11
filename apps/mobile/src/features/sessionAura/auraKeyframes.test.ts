import { describe, expect, it } from "vite-plus/test";

import {
  EASE_STEP,
  sampleStops,
  sampleTracks,
  trackProgress,
  type AuraTrack,
} from "./auraKeyframes";

describe("aura keyframes", () => {
  it("interpolates between keyframes and holds steps", () => {
    const stops = [0, 0, 0.5, 1, 1, 0];
    expect(sampleStops(stops, 0.25, 0)).toBeCloseTo(0.5);
    expect(sampleStops(stops, 0.75, 0)).toBeCloseTo(0.5);
    expect(sampleStops(stops, 0.25, EASE_STEP)).toBe(0);
    expect(sampleStops(stops, 0.5, EASE_STEP)).toBe(1);
  });

  it("starts mid-cycle for a negative delay and waits for a positive one", () => {
    const track: AuraTrack = { period: 4, delay: -1, opacity: [0, 0, 1, 1] };
    expect(trackProgress(track, 0)).toBeCloseTo(0.25);
    expect(trackProgress({ ...track, delay: 2 }, 1)).toBe(-1);
    // A flash waiting out its delay stays hidden.
    expect(sampleTracks([{ ...track, delay: 2 }], 1, 100, 50).opacity).toBe(0);
  });

  it("plays alternate cycles backward", () => {
    const track: AuraTrack = { period: 2, alternate: true, opacity: [0, 0, 1, 1] };
    expect(trackProgress(track, 0.5)).toBeCloseTo(0.25);
    expect(trackProgress(track, 2.5)).toBeCloseTo(0.75);
  });

  it("scales CSS percentages by the aura's size and keeps transform order", () => {
    const frame = sampleTracks(
      [{ period: 1, tx: [0, 0, 1, 1], txOfWidth: 0.5, rotate: [0, 16, 1, 16], rotateFirst: true }],
      0.5,
      200,
      60,
    );
    expect(frame.transform).toEqual([{ rotate: "16deg" }, { translateX: 50 }]);
  });
});
