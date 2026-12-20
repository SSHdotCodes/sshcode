import { describe, expect, it } from "vite-plus/test";

import { sidebarHasWorkspaceStatus, workspaceTitleMaxWidth } from "./workspaceHeaderLayout";

describe("Duo usage rings", () => {
  it("leaves the tab bar clear when the unfolded sidebar owns the rings", () => {
    expect(sidebarHasWorkspaceStatus(false, true, true)).toBe(true);
  });
  it("keeps status reachable when folded, in a native primary list or with the sidebar hidden", () => {
    expect(sidebarHasWorkspaceStatus(false, false, true)).toBe(false);
    expect(sidebarHasWorkspaceStatus(true, true, true)).toBe(false);
    expect(sidebarHasWorkspaceStatus(false, true, false)).toBe(false);
  });
});

describe("workspaceTitleMaxWidth", () => {
  it("leaves room for Settings and Search", () => {
    expect(workspaceTitleMaxWidth(402, 0)).toBe(242);
  });

  it("ends before the Recent searches button", () => {
    // iPhone 17 Pro: the title starts at 16 pt and Recent searches at 229 pt. At 242 pt wide
    // the title reached 258 pt and took the taps meant for the leftmost button.
    expect(16 + workspaceTitleMaxWidth(402, 1)).toBeLessThanOrEqual(229);
  });

  it("never goes negative in a narrow window", () => {
    expect(workspaceTitleMaxWidth(120, 1)).toBe(0);
  });

  it("subtracts the folded Duo's 84 pt right strip from the usable bar width", () => {
    // Folded iPhone Duo: 466 pt window with an 84 pt vertical bar on the right leaves 382 pt.
    expect(workspaceTitleMaxWidth(466, 0, 84)).toBe(222);
    expect(workspaceTitleMaxWidth(466, 1, 84)).toBe(166);
    // With Compose promoted into the top-right bar AND Recent searches visible (2 extra buttons),
    // the title must stay clear of Compose (which starts around 149 pt on folded Duo, 123 pt on 356 pt).
    expect(workspaceTitleMaxWidth(466, 2, 84)).toBe(110);
    expect(20 + workspaceTitleMaxWidth(466, 2, 84)).toBeLessThanOrEqual(149);
    expect(20 + workspaceTitleMaxWidth(440, 2, 84)).toBeLessThanOrEqual(123);
  });
});
