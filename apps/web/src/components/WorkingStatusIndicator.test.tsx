// @vitest-environment jsdom

import {
  sampleWorkingDash,
  WORKING_DASH_TRACKS,
  WORKING_VARIATIONS,
} from "@t3tools/client-runtime/working-indicator-motion";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  WORKING_STRIP_FRAMES,
  WorkingStatusIndicator,
  workingStrip,
} from "./WorkingStatusIndicator";

const DASH = /M(-?[\d.]+) (-?[\d.]+)A10 10 0 0 1 (-?[\d.]+) (-?[\d.]+)/g;

describe("the working spinner", () => {
  it("is one moving thing, however many dashes it shows", () => {
    // The main thread goes through every running animation in every frame it draws, and a list
    // of working chats has a spinner in each row.
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(<WorkingStatusIndicator />);
    expect(page.innerHTML.match(/@keyframes/g)).toHaveLength(1);
    expect(page.querySelectorAll("[data-working-indicator] > *")).toHaveLength(1);
  });

  it("shows every dash of every picture where the choreography has it", () => {
    const drawn = Array.from({ length: WORKING_STRIP_FRAMES }, () => [] as number[][]);
    for (const { opacity, d } of workingStrip()) {
      let dashes = 0;
      for (const [, ...ends] of d.matchAll(DASH)) {
        const [x1, y1, x2, y2] = ends.map(Number) as [number, number, number, number];
        const frame = Math.floor((x1 + x2) / 2 / 24);
        const left = frame * 24 + 12;
        drawn[frame]!.push([(x1 + x2) / 2 - left, (y1 + y2) / 2 - 12, x2 - x1, y2 - y1, opacity]);
        dashes += 1;
      }
      expect(d.replace(DASH, "")).toBe("");
      expect(dashes).toBeGreaterThan(0);
    }
    for (const [frame, dashes] of drawn.entries()) {
      expect(dashes).toHaveLength(WORKING_DASH_TRACKS.length);
      for (const track of WORKING_DASH_TRACKS) {
        const pose = sampleWorkingDash(track, (frame / WORKING_STRIP_FRAMES) * WORKING_VARIATIONS);
        const angle = (pose.rotation * Math.PI) / 180;
        const wanted = [
          pose.x - 0.182 * Math.sin(angle),
          pose.y + 0.182 * Math.cos(angle),
          3.8 * Math.cos(angle),
          3.8 * Math.sin(angle),
          pose.opacity,
        ];
        expect(
          dashes.some((dash) => dash.every((value, i) => Math.abs(value - wanted[i]!) < 0.021)),
        ).toBe(true);
      }
    }
  });
});
