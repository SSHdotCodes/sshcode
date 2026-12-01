import { LINK_LIMITS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { decodeLinkFrame } from "./linkFrames.ts";

describe("decodeLinkFrame (security review failing tests)", () => {
  it("returns a verdict instead of throwing RangeError on deeply nested JSON arrays within 200 KiB", () => {
    const depth = 4_000;
    const raw = `{"t":"future","a":${"[".repeat(depth)}${"]".repeat(depth)}}`;
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(LINK_LIMITS.frameBytes);

    let verdict: ReturnType<typeof decodeLinkFrame> | undefined;
    expect(() => {
      verdict = decodeLinkFrame(raw);
    }).not.toThrow();
    // Adapted to ruling 2 (L2-L6a review 1): nesting deeper than 32 levels is malformed.
    expect(verdict).toEqual({ kind: "rejected", reason: "malformed" });
  });

  it("returns a verdict instead of throwing RangeError on deeply nested JSON objects inside a known frame", () => {
    const depth = 4_000;
    const raw = `{"t":"ping","n":1,"extra":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}}`;
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(LINK_LIMITS.frameBytes);

    let verdict: ReturnType<typeof decodeLinkFrame> | undefined;
    expect(() => {
      verdict = decodeLinkFrame(raw);
    }).not.toThrow();
    // Adapted to ruling 2 (L2-L6a review 1): nesting deeper than 32 levels is malformed.
    expect(verdict).toEqual({ kind: "rejected", reason: "malformed" });
  });
});
