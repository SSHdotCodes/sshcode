import { describe, expect, it } from "vite-plus/test";
import { createOpeningLayout, openingRows } from "./thread-opening-layout";
import type { PendingThreadFeedEntry } from "../../state/pending-thread-feed";

const message = (id: string, text = id) =>
  ({ id, type: "message", message: { text } }) as PendingThreadFeedEntry;
const box = (top: number, height: number, width: number) => ({
  getBoundingClientRect: () => ({ top, height, width }),
});

describe("opening a cached chat", () => {
  it.each([344, 755])(
    "waits through an estimated overlap and a second jump at width %s",
    (width) => {
      const layout = createOpeningLayout();
      const rows = [message("poll"), message("subscriber"), message("reply")];
      const ready = () => layout.aligned(rows, 678, 168);
      layout.preview.set("poll", box(-670, 900, width));
      layout.preview.set("subscriber", box(230, 96, width));
      layout.preview.set("reply", box(326, 244, width));
      layout.list.set("poll", box(-594, 900, width));
      layout.list.set("subscriber", box(230, 96, width));
      layout.list.set("reply", box(326, 244, width));
      expect(ready()).toBe(false);
      expect(ready()).toBe(false);
      layout.list.set("poll", box(-670, 900, width));
      expect(ready()).toBe(false);
      layout.list.set("reply", box(320, 244, width));
      expect(ready()).toBe(false);
      layout.list.set("reply", box(326, 244, width));
      expect(ready()).toBe(false);
      expect(ready()).toBe(true);
      layout.list.delete("subscriber");
      expect(ready()).toBe(false);
    },
  );

  it("won't switch copies while both are rewrapping or sliding vertically together", () => {
    const layout = createOpeningLayout();
    const rows = [message("video")];
    const frame = (top: number, width: number) => {
      for (const copy of [layout.preview, layout.list]) copy.set("video", box(top, 650, width));
      return layout.aligned(rows, 678, 160);
    };
    expect(frame(-75, 348)).toBe(false);
    expect(frame(-75, 264)).toBe(false);
    expect(frame(-197, 348)).toBe(false);
    expect(frame(-185, 348)).toBe(false);
    expect(frame(-185, 348)).toBe(true);
  });

  it("ignores recycled rows above a screen-sized reply but requires its real width", () => {
    const layout = createOpeningLayout();
    const rows = [message("tool"), message("last")];
    layout.preview.set("last", box(-100, 900, 370));
    layout.list.set("last", box(-100, 900, 317));
    const ready = () => layout.aligned(rows, 678, 100);
    expect(ready()).toBe(false);
    expect(ready()).toBe(false);
    layout.list.set("last", box(-100, 900, 370));
    expect(ready()).toBe(false);
    expect(ready()).toBe(true);
  });

  it("keeps the latest message and bounds work on very long threads", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => message(String(i)));
    expect(openingRows(rows, 354)).toEqual(rows.slice(-12));
    const answer = message("answer", "long code block ".repeat(9000));
    expect(openingRows([...rows, answer], 380)).toEqual([answer]);
  });
  it.each(["agent-card", "html-render", "mcp-app"])("never mounts a second %s", (type) => {
    const rows = [
      message("earlier"),
      { id: "interactive", type } as PendingThreadFeedEntry,
      message("end"),
    ];
    expect(openingRows(rows, 354)).toEqual(rows.slice(-1));
    expect(openingRows(rows.slice(0, 2), 354)).toEqual([]);
  });
});
