import { describe, expect, it } from "vite-plus/test";
import {
  statusStripFrame,
  statusStripLayout,
  statusStripReveal,
} from "../features/workspace/statusAccessory";
import { splitBarPlacement, verticalBarClearance, verticalBarPlacement } from "./verticalBar";

describe("Duo toolbar", () => {
  it("keeps the media group clear of Chats on the 2853 × 2007 inner display", () => {
    const actions = [
      "thread-left-sidebar",
      "thread-right-new-task",
      "thread-right-search",
      "thread-right-side-chat",
      "thread-right-more",
      "thread-media",
      "thread-find",
      "thread-right-pinned",
      "thread-right-terminal",
      "thread-right-files",
      "other",
    ];
    const vertical = (height: number) =>
      actions.filter((id) => splitBarPlacement(id, height) === "verticalPreferred");
    expect(vertical(2007 / 3)).toEqual([
      "thread-left-sidebar",
      "thread-right-new-task",
      "thread-right-side-chat",
    ]);
    // Measured first button at 224 pt. Allow 85 pt more for a Live Activity,
    // 54 pt per action and 12 pt per break. Keep the lower 148 pt for tabs.
    for (const height of [660, 669, 678, 760, 780, 891, 951]) {
      const count = vertical(height).length;
      expect(309 + count * 54 + 24).toBeLessThanOrEqual(height - 148);
    }
    expect(vertical(2853 / 3)).toContain("thread-media");
    expect(splitBarPlacement("thread-right-pinned", 951)).toBe("horizontalOnly");
  });
  it("leaves search, overflow, and unrecognized controls at the title", () => {
    for (const id of [
      "workspace-recent",
      "workspace-compose",
      "workspace-settings",
      "thread-right-side-chat",
    ]) {
      expect(verticalBarPlacement(id)).toBe("verticalPreferred");
    }
    for (const id of ["home-search", "filter-menu", "thread-right-options", "custom-right"]) {
      expect(verticalBarPlacement(id)).toBe("horizontalOnly");
    }
  });
  it("uses current button frames and reserves space across screen changes", () => {
    expect(verticalBarClearance("list", { kind: "list", bottom: 332 })).toBe(346);
    expect(verticalBarClearance("chat", { kind: "chat", bottom: 278 })).toBe(292);
    for (const old of [
      null,
      { kind: "chat", bottom: 270 },
      { kind: "list", bottom: 0 },
      { kind: "list", bottom: Number.NaN },
    ]) {
      expect(verticalBarClearance("list", old)).toBe(440);
    }
    expect(verticalBarClearance("chat", { kind: "list", bottom: 222 })).toBe(380);
  });
  it("reclaims space below Back as the clock shrinks without crossing the keyboard", () => {
    for (const kind of ["chat", "list"] as const) {
      for (const bottom of [222, 274, 306, 334, 367, 424, 513]) {
        const top = verticalBarClearance(kind, { kind, bottom });
        const layout = statusStripLayout(678, top);
        if (!layout) {
          expect(bottom).toBeGreaterThan(475);
          continue;
        }
        for (const step of [0, 0.25, 0.5, 0.75, 1, 0.5, 0]) {
          const frame = statusStripFrame(
            678,
            layout.limit,
            layout.ringHeight,
            step * 304,
            step,
            top,
          );
          if (frame.height > 0)
            expect(678 - frame.bottom - frame.height).toBeGreaterThanOrEqual(bottom + 14);
          expect(frame.bottom).toBeGreaterThanOrEqual(Math.max(148, step * 304 + 12));
          if (bottom === 274 && step === 1) expect(frame.height).toBeGreaterThanOrEqual(68);
        }
      }
    }
  });
  it("shows only complete rings when the keyboard has settled", () => {
    for (let top = 228; top <= 442; top++) {
      const layout = statusStripLayout(678, top)!;
      const frame = statusStripFrame(678, layout.limit, layout.ringHeight, 304, 1, top);
      if (frame.height < 40) continue;
      const reveals = Array.from({ length: layout.limit }, (_, i) =>
        statusStripReveal(frame.height - frame.inset * 2, i, frame.cell),
      );
      expect(reveals.some((value) => value > 0.001 && value < 0.999)).toBe(false);
      expect(reveals.filter((x) => x > 0.999)).toHaveLength(
        Math.min(layout.limit, Math.floor((frame.height - 8) / 28)),
      );
    }
  });
});
