import { describe, expect, it } from "vite-plus/test";

import { forkTitle, truncate } from "./String.ts";

describe("truncate", () => {
  it("leaves short text alone", () => {
    expect(truncate("hello", 50)).toBe("hello");
  });

  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("trims before measuring", () => {
    expect(truncate("  hello  ", 5)).toBe("hello");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });
});

it("names a fork after its chat, also a fork of a fork", () => {
  expect(forkTitle("Returns in three steps")).toBe("Fork of Returns in three steps");
  expect(forkTitle(forkTitle("Returns"))).toBe("Fork of Returns");
  expect(forkTitle("  Fork of Returns  ")).toBe("Fork of Returns");
  expect(forkTitle("fork of Rückgaben prüfen")).toBe("fork of Rückgaben prüfen");
  expect(forkTitle("Rückgaben prüfen")).toBe("Fork of Rückgaben prüfen");
  expect(forkTitle("   ")).toBe("Fork");
  const long = "a".repeat(300);
  expect(forkTitle(long)).toBe(`Fork of ${long}`);
});
