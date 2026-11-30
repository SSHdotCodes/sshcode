import { describe, expect, it } from "vite-plus/test";
import { decodeRecord, encodeRecord } from "./records.ts";

describe("record vocabulary", () => {
  const frame = { kind: 1, flags: 0, streamId: 0, data: Uint8Array.of(42) };

  it("round-trips kind 8 and every four-bit flag value without interpreting their semantics", () => {
    for (let flags = 0; flags <= 0x0f; flags++) {
      const wsClose = { ...frame, kind: 8, flags, streamId: 1 };
      expect(decodeRecord(encodeRecord(wsClose))).toEqual(wsClose);
    }
  });

  it("rejects kind 9 and flag 0x10 while encoding and decoding", () => {
    expect(() => encodeRecord({ ...frame, kind: 9 })).toThrow();
    expect(() => encodeRecord({ ...frame, flags: 0x10 })).toThrow();
    const badKind = encodeRecord(frame);
    badKind[0] = 9;
    expect(() => decodeRecord(badKind)).toThrow();
    const badFlags = encodeRecord(frame);
    badFlags[1] = 0x10;
    expect(() => decodeRecord(badFlags)).toThrow();
  });
});
