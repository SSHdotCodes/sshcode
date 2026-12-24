import { describe, expect, it, vi } from "vite-plus/test";

import { memoizeText } from "./memoizeText.ts";

describe("memoizeText", () => {
  it("computes each text once, an undefined result included", () => {
    const compute = vi.fn((text: string) => (text === "none" ? undefined : text.length));
    const remembered = memoizeText(compute);
    expect([
      remembered("four"),
      remembered("four"),
      remembered("none"),
      remembered("none"),
    ]).toEqual([4, 4, undefined, undefined]);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("starts over when full", () => {
    const compute = vi.fn((text: string) => text);
    const remembered = memoizeText(compute, 2);
    for (const text of ["a", "b", "c", "c", "a"]) remembered(text);
    expect(compute.mock.calls.flat()).toEqual(["a", "b", "c", "a"]);
  });
});
