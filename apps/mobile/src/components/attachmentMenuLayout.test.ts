import { describe, expect, it } from "vite-plus/test";
import { attachmentMenuLayout } from "./attachmentMenuLayout";

const screen = { width: 461, height: 678, top: 12, bottom: 18, left: 0, right: 84 };
describe("attachment choices on Duo", () => {
  it("tracks the + button at every point of keyboard dismissal in either direction", () => {
    for (let i = 0; i <= 304; i++) {
      const y = 591 - i;
      const layout = attachmentMenuLayout({ pageX: 12, pageY: y, height: 44 }, screen, i);
      expect(screen.height - layout.bottom!).toBe(y - 8);
      expect(layout.maxHeight).toBeGreaterThanOrEqual(250);
      expect(layout.left + layout.width).toBeLessThanOrEqual(377 - 12);
    }
  });
  it("stays clear of a left rail, including in a narrow floating pane", () => {
    const layout = attachmentMenuLayout(
      { pageX: 0, pageY: 272, height: 44 },
      { ...screen, left: 84, right: 0, width: 320 },
      304,
    );
    expect(layout.left).toBe(96);
    expect(layout.left + layout.width).toBe(308);
  });
  it("opens below a high question attachment, and scrolls before it reaches the keyboard", () => {
    const layout = attachmentMenuLayout({ pageX: 310, pageY: 91, height: 44 }, screen, 304);
    expect(layout.top).toBe(143);
    expect(layout.top! + layout.maxHeight).toBe(366);
    expect(layout.left + layout.width).toBe(365);
  });
});
