import { describe, expect, it, vi } from "vite-plus/test";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import { createSwipeableHandle } from "./swipeable-handle";

function methods(): SwipeableMethods {
  return { close: vi.fn(), openLeft: vi.fn(), openRight: vi.fn(), reset: vi.fn() };
}

/** Home's open-row bookkeeping: opening another row closes the previous one. */
function openRowTracker() {
  let open: SwipeableMethods | null = null;
  return {
    willOpen(next: SwipeableMethods) {
      if (open !== next) {
        open?.close();
        open = next;
      }
    },
  };
}

describe("createSwipeableHandle", () => {
  it("keeps a row open when it re-renders between drag start and opening", () => {
    const row = createSwipeableHandle();
    const first = methods();
    const second = methods();
    const list = openRowTracker();

    row.attach(first);
    list.willOpen(row.handle); // drag start
    row.attach(null); // the row re-renders; the swipeable hands out new methods
    row.attach(second);
    list.willOpen(row.handle); // the row opens

    expect(first.close).not.toHaveBeenCalled();
    expect(second.close).not.toHaveBeenCalled();

    // Raw methods (the old wiring) close the row they just opened.
    const raw = openRowTracker();
    raw.willOpen(first);
    raw.willOpen(second);
    expect(first.close).toHaveBeenCalledTimes(1);
  });

  it("drives the latest methods and still closes another open row", () => {
    const row = createSwipeableHandle();
    const current = methods();
    row.attach(methods());
    row.attach(current);
    row.handle.close();
    row.handle.reset();
    expect(current.close).toHaveBeenCalledTimes(1);
    expect(current.reset).toHaveBeenCalledTimes(1);

    const other = createSwipeableHandle();
    other.attach(methods());
    const list = openRowTracker();
    list.willOpen(row.handle);
    list.willOpen(other.handle);
    expect(current.close).toHaveBeenCalledTimes(2);

    row.attach(null);
    expect(() => row.handle.close()).not.toThrow();
  });
});
