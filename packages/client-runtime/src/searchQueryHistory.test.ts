import { describe, expect, it } from "vite-plus/test";
import { readSearchQueryHistory, rememberSearchQuery } from "./searchQueryHistory.ts";

describe("chat search history", () => {
  it("moves an existing query to the front, caps history, and ignores blank input", () => {
    const history = Array.from({ length: 10 }, (_, index) => String(index));
    expect(rememberSearchQuery(history, " \t")).toBe(history);
    expect(rememberSearchQuery(history, " 2 ")).toEqual(["2", "0", "1", ...history.slice(3)]);
    expect(rememberSearchQuery(history, "new")).toEqual(["new", ...history.slice(0, 9)]);
  });

  it("reads older or malformed saved values without exposing invalid queries", () => {
    expect(readSearchQueryHistory(null)).toEqual([]);
    expect(readSearchQueryHistory([" first ", "first", null, "  ", "second"])).toEqual([
      "first",
      "second",
    ]);
  });
});
