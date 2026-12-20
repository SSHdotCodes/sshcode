import { describe, expect, it } from "vite-plus/test";

import type { WorkspaceConnectionState } from "../../state/workspaceModel";
import {
  moveStatusAccessoryItem,
  resolveStatusAccessoryItems,
  sanitizeStatusAccessoryItems,
  statusAccessoryItemsNeedClock,
} from "../../lib/statusAccessoryItems";
import {
  fitStatusAccessoryItems,
  summarizeConnection,
  statusRingLayout,
  statusAccessoryPages,
  statusStripLayout,
  statusStripFrame,
  statusStripReveal,
  STRIP_MORE_HEIGHT,
  STRIP_PADDING,
} from "./statusAccessory";

describe("folded Duo side strip", () => {
  it("fits six rings and All below New Chat with a tall Live Activity", () => {
    // IMG_0118 at 1383 × 2034. The lower edge of New Chat reaches 306 pt.
    const layout = statusStripLayout(678)!;
    expect(layout.limit).toEqual(6);
    const frame = statusStripFrame(678, layout.limit, layout.ringHeight, 0, 0);
    expect(678 - frame.bottom - frame.height).toBeGreaterThanOrEqual(306 + 14);
    expect(frame.bottom).toEqual(148);
    expect(frame.height).toEqual(
      2 * STRIP_PADDING + layout.limit * layout.ringHeight + STRIP_MORE_HEIGHT,
    );
    expect(statusStripReveal(frame.height, layout.limit, layout.ringHeight)).toEqual(1);
  });

  it("expands from the first ring as soon as the keyboard moves and reverses mid-drag", () => {
    const { limit, ringHeight } = statusStripLayout(678)!;
    const frame = (p: number) => statusStripFrame(678, limit, ringHeight, 304 * p, p);
    expect(frame(1).height).toBeGreaterThanOrEqual(40);
    expect(frame(0.95).height).toBeGreaterThan(frame(1).height);
    expect(frame(0.05).height).toBeLessThan(frame(0).height);
    expect(statusStripReveal(frame(1).height, 0, ringHeight)).toBe(1);
    expect(statusStripReveal(frame(1).height, 1, ringHeight)).toBe(0);
    const forward = Array.from({ length: 61 }, (_, i) => frame(i / 60));
    const backward = Array.from({ length: 61 }, (_, i) => frame((60 - i) / 60));
    expect(backward.toReversed()).toEqual(forward);
    for (const [i, step] of forward.entries()) {
      expect(678 - step.bottom - step.height).toBeGreaterThanOrEqual(320);
      expect(step.bottom).toBeGreaterThanOrEqual((304 * i) / 60 + 12 - 0.001);
      if (i > 0) expect(Math.abs(step.height - forward[i - 1]!.height)).toBeLessThan(4);
    }
  });

  it("keeps the link until even that would overlap the clock, tab switch or keyboard", () => {
    expect(statusStripLayout(516)).toMatchObject({ limit: 0 });
    expect(statusStripLayout(500)).toBeNull();
    expect(statusStripLayout(0)).toBeNull();
    expect(statusStripLayout(NaN)).toBeNull();
  });

  it("keeps every ring clear of the controls above and below", () => {
    for (const height of [360, 461, 600, 678, 740, 900]) {
      for (let keyboard = 0; keyboard < height; keyboard++) {
        const strip = statusStripLayout(height);
        if (!strip) continue;
        const frame = statusStripFrame(
          height,
          strip.limit,
          strip.ringHeight,
          keyboard,
          Math.min(1, keyboard / 304),
        );
        const top = height - frame.bottom - frame.height;
        if (!frame.height) continue;
        if (
          frame.bottom < Math.max(148, keyboard + 12) ||
          top < 319.999 ||
          strip.ringHeight < 28 ||
          strip.ringHeight > 38 ||
          strip.limit < 0 ||
          strip.limit > 6
        ) {
          throw new Error(`Invalid strip at ${height} with keyboard ${keyboard}`);
        }
      }
    }
  });
});

const connected: WorkspaceConnectionState = {
  isLoadingConnections: false,
  hasConnections: true,
  hasReadyEnvironment: true,
  hasConnectingEnvironment: false,
  connectingEnvironments: [],
  connectionState: "connected",
  connectionError: null,
  networkStatus: "online",
};

describe("status accessory items", () => {
  it("keeps known items once, in the stored order", () => {
    expect(sanitizeStatusAccessoryItems(["working", "nope", "limits", "working"])).toEqual([
      "working",
      "limits",
    ]);
    expect(sanitizeStatusAccessoryItems("limits")).toBeUndefined();
  });

  it("defaults to limits and connection until the user chooses, even to show nothing", () => {
    expect(resolveStatusAccessoryItems(undefined)).toEqual(["limits", "connection"]);
    expect(resolveStatusAccessoryItems([])).toEqual([]);
  });

  it("moves items within bounds", () => {
    expect(moveStatusAccessoryItem(["limits", "connection", "working"], "working", -5)).toEqual([
      "working",
      "limits",
      "connection",
    ]);
  });

  it("needs the minute clock for every time-derived item, not just the countdown", () => {
    // The default items: the rings pool usage windows, so they tick too.
    expect(statusAccessoryItemsNeedClock(resolveStatusAccessoryItems(undefined))).toBe(true);
    expect(statusAccessoryItemsNeedClock(["limits", "nextReset"])).toBe(true);
    expect(statusAccessoryItemsNeedClock(["connection", "working", "needsYou"])).toBe(false);
    expect(statusAccessoryItemsNeedClock([])).toBe(false);
  });

  it("drops trailing items that do not fit", () => {
    const widths = { a: 30, b: 40, c: 20 } as const;
    expect(
      fitStatusAccessoryItems(["a", "b", "c"] as const, (item) => widths[item], 80, 6),
    ).toEqual(["a", "b"]);
  });

  it("summarizes the connection", () => {
    expect(summarizeConnection(connected)).toBe("connected");
    expect(summarizeConnection({ ...connected, networkStatus: "offline" })).toBe("offline");
    expect(
      summarizeConnection({
        ...connected,
        connectionState: "reconnecting",
        hasConnectingEnvironment: true,
      }),
    ).toBe("connecting");
    expect(summarizeConnection({ ...connected, hasConnections: false })).toBe("none");
  });
});

describe("usage rings in the status capsule", () => {
  it("fits the Duo's minimized bar after scrolling, including the overflow link", () => {
    // The inline capsule is about 592 physical pixels across at 3x.
    const layout = statusRingLayout(592 / 3, 11, true);
    expect(layout.limit).toBe(5);
    expect(layout.cell).toBeGreaterThanOrEqual(28);
    expect(layout.moreWidth).toBe(32);
    expect(layout.used).toBeLessThanOrEqual(592 / 3 - 20);
    expect(statusRingLayout(592 / 3, 6, true).limit).toBe(6);
    expect(statusRingLayout(592 / 3, 6, true).moreWidth).toBe(0);
  });
  it("restores all six slots and all-limits when expanding or unfolding", () => {
    const layouts = [340, 197, 156, 340, 270].map((width) =>
      statusRingLayout(width, 11, width < 240),
    );
    expect(layouts.map((layout) => layout.limit)).toEqual([6, 5, 3, 6, 6]);
    expect(layouts[0]).toEqual(layouts[3]);
    expect(layouts[0]?.cell).toBe(32);
  });
  it("reserves a full cell for every visible ring and counts every remaining plan", () => {
    for (let width = 0; width <= 380; width++) {
      for (const count of [0, 1, 2, 4, 5, 6, 7, 11, 15, 122]) {
        const layout = statusRingLayout(width + 0.33, count);
        if (layout.limit > 0 && layout.cell < 28) throw Error("narrow ring at " + width);
        if (layout.limit > count || layout.limit > 6 || layout.limit < 0)
          throw Error("wrong count at " + width);
        if (
          layout.used > width ||
          layout.used > layout.available ||
          layout.used !== layout.limit * layout.cell + layout.moreWidth
        )
          throw Error("clipped at " + width);
        if (count > layout.limit && width >= 60 && layout.moreWidth < 32)
          throw Error("hidden overflow at " + width);
        if (count === layout.limit && layout.moreWidth) throw Error("phantom overflow at " + width);
      }
    }
    expect(statusRingLayout(0, 11).used).toBe(0);
  });
  it("leaves a visible connection alert next to complete controls when possible", () => {
    const other = 70 + 16;
    const compact = statusRingLayout(197, 11, true, other);
    expect(compact.limit).toBe(2);
    expect(compact.used + other).toBeLessThanOrEqual(compact.available);
    expect(statusRingLayout(197, 11, true, 140).moreWidth).toBe(32);
    expect(statusRingLayout(197, 11, true, 140).limit).toBe(0);
    expect(statusRingLayout(197, 11, true, 170).limit).toBe(5);
  });
  it("paginates optional items in the user's order without splitting a ring", () => {
    const layout = statusRingLayout(197, 11, true);
    const size = { needsYou: 38, working: 33, limits: layout.used, connection: 94 };
    const order = ["needsYou", "working", "limits", "connection"] as const;
    expect(statusAccessoryPages(order, (k) => size[k], layout.available, 16)).toEqual([
      ["needsYou", "working"],
      ["limits"],
      ["connection"],
    ]);
    expect(statusAccessoryPages(order, (k) => size[k], 420, 16)).toEqual([order]);
    expect(statusAccessoryPages(order, (k) => size[k], 0, 16)).toEqual([]);
  });
});
