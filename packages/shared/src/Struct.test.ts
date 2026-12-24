import { describe, expect, it } from "vite-plus/test";

import { deepMerge } from "./Struct.ts";

describe("deepMerge", () => {
  it("overwrites scalar fields and keeps the rest", () => {
    expect(deepMerge({ a: 1, b: 2 }, { b: 3 })).toEqual({ a: 1, b: 3 });
  });

  it("merges nested objects instead of replacing them", () => {
    expect(deepMerge({ a: { x: 1, y: 2 } }, { a: { y: 3 } })).toEqual({ a: { x: 1, y: 3 } });
    expect(deepMerge({ a: { b: { c: 1, d: 2 } } }, { a: { b: { d: 3 } } })).toEqual({
      a: { b: { c: 1, d: 3 } },
    });
  });

  it("skips undefined patch values", () => {
    expect(deepMerge<Record<string, unknown>>({ a: 1 }, { a: undefined })).toEqual({ a: 1 });
    expect(deepMerge<Record<string, unknown>>({ a: { b: 1 } }, { a: undefined })).toEqual({
      a: { b: 1 },
    });
  });

  it("lets null and scalars replace objects, and objects replace scalars", () => {
    expect(deepMerge<Record<string, unknown>>({ a: 1 }, { a: null })).toEqual({ a: null });
    expect(deepMerge<Record<string, unknown>>({ a: { b: 1 } }, { a: 5 })).toEqual({ a: 5 });
    expect(deepMerge<Record<string, unknown>>({ a: 5 }, { a: { b: 1 } })).toEqual({
      a: { b: 1 },
    });
  });

  it("replaces arrays rather than merging their indices", () => {
    expect(deepMerge<Record<string, unknown>>({ a: [1, 2] }, { a: [3] })).toEqual({ a: [3] });
    expect(deepMerge<Record<string, unknown>>({ a: [{ x: 1 }] }, { a: [{ y: 2 }] })).toEqual({
      a: [{ y: 2 }],
    });
    expect(deepMerge<Record<string, unknown>>({ a: [1, 2] }, { a: [] })).toEqual({ a: [] });
  });

  it("returns an equal copy for an empty patch", () => {
    const current = { a: 1, b: { c: 2 } };
    const merged = deepMerge(current, {});
    expect(merged).toEqual(current);
    expect(merged).not.toBe(current);
  });

  it("does not mutate the current object or the patch", () => {
    const current = { a: 1, b: { c: 2 } };
    const patch = { b: { c: 3 } };
    deepMerge(current, patch);
    expect(current).toEqual({ a: 1, b: { c: 2 } });
    expect(patch).toEqual({ b: { c: 3 } });
  });

  it("returns the patch when either side is not an object at runtime", () => {
    expect(deepMerge<Record<string, unknown>>(null as never, { a: 1 })).toEqual({ a: 1 });
    expect(deepMerge({ a: 1 }, null as never)).toBeNull();
    expect(deepMerge<Record<string, unknown>>("nope" as never, { a: 1 })).toEqual({ a: 1 });
  });
});
