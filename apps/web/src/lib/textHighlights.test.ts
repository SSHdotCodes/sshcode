// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { deleteTextHighlight, setTextHighlight } from "./textHighlights";

const on = () => document.documentElement.hasAttribute("data-text-highlights");

describe("text highlights", () => {
  beforeEach(() => vi.stubGlobal("CSS", { highlights: new Map() }));
  afterEach(() => vi.unstubAllGlobals());

  it("turns the highlight styles on only while something is highlighted", () => {
    const highlight = new Set() as unknown as Highlight;
    expect(on()).toBe(false);
    setTextHighlight("t3-thread-find", highlight);
    setTextHighlight("t3-assistant-citation", highlight);
    expect(on()).toBe(true);
    deleteTextHighlight("t3-thread-find");
    expect(on()).toBe(true);
    deleteTextHighlight("t3-assistant-citation");
    expect(on()).toBe(false);
    expect(CSS.highlights.size).toBe(0);
  });
});
