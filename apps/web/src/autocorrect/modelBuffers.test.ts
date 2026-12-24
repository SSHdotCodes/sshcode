import { describe, expect, it } from "vite-plus/test";

import { releasingLargeReads } from "./modelBuffers.ts";

const read = (bytes: number) => new Response(new Uint8Array(bytes)).arrayBuffer();

describe("releasingLargeReads", () => {
  it("frees the large files once the load is done and keeps the small ones", async () => {
    const original = Response.prototype.arrayBuffer;
    const { large, small, during } = await releasingLargeReads(async () => {
      const large = await read(100);
      const small = await read(10);
      return { large, small, during: large.byteLength };
    }, 50);
    expect(during).toBe(100);
    expect(large.byteLength).toBe(0);
    expect(small.byteLength).toBe(10);
    expect(Response.prototype.arrayBuffer).toBe(original);
  });

  it("frees them when the load fails, and passes the failure on", async () => {
    let large: ArrayBuffer | undefined;
    await expect(
      releasingLargeReads(async () => {
        large = await read(100);
        throw new Error("no adapter");
      }, 50),
    ).rejects.toThrow("no adapter");
    expect(large?.byteLength).toBe(0);
  });
});
