import { DESKTOP_MEDIA_MAX_BYTES } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { readBoundedDesktopMedia } from "./useDesktopMedia";

afterEach(() => vi.unstubAllGlobals());

describe("desktop media download", () => {
  it("reads the original bytes in order", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
      ),
    );
    expect([
      ...(await readBoundedDesktopMedia(
        "https://example.test/a.png",
        new AbortController().signal,
      )),
    ]).toEqual([1, 2, 3]);
  });
  it("rejects a declared oversized response and an html page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("x", { headers: { "content-length": String(DESKTOP_MEDIA_MAX_BYTES + 1) } }),
      ),
    );
    await expect(
      readBoundedDesktopMedia("https://example.test/a", new AbortController().signal),
    ).rejects.toThrow("too large");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>", { headers: { "content-type": "text/html" } })),
    );
    await expect(
      readBoundedDesktopMedia("https://example.test/a", new AbortController().signal),
    ).rejects.toThrow("could not be loaded");
  });
  it("cancels an oversized stream even without a length header", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(DESKTOP_MEDIA_MAX_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );
    await expect(
      readBoundedDesktopMedia("https://example.test/a", new AbortController().signal),
    ).rejects.toThrow("too large");
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([
    { status: 200, type: "video/mp4", length: 2 ** 31 },
    { status: 200, type: "text/html", length: 1024 },
    { status: 503, type: "text/plain", length: 1024 },
  ])(
    "stops a rejected $type download as soon as the headers arrive",
    async ({ status, type, length }) => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ cancel });
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(body, {
            status,
            headers: { "content-type": type, "content-length": String(length) },
          }),
      );
      await expect(
        readBoundedDesktopMedia("https://example.test/clip.mp4", new AbortController().signal),
      ).rejects.toThrow();
      expect(cancel).toHaveBeenCalledOnce();
    },
  );
  it("cancels the body reader when aborted after headers arrive", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
      },
      cancel,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-type": "video/mp4" } })),
    );
    const abort = new AbortController();
    const reading = readBoundedDesktopMedia("https://example.test/clip.mp4", abort.signal);
    await Promise.resolve();
    abort.abort();
    await expect(reading).rejects.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
