import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  save: vi.fn(),
  release: vi.fn(),
  resize: vi.fn(),
  deleteFile: vi.fn(),
}));

vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg", PNG: "png" },
  ImageManipulator: {
    manipulate(source: string | { width: number; height: number }) {
      let size = typeof source === "string" ? { width: 4000, height: 2000 } : source;
      const context = {
        resize(next: { width: number; height: number }) {
          native.resize(next);
          size = next;
          return context;
        },
        async renderAsync() {
          return { ...size, saveAsync: native.save, release: native.release };
        },
      };
      return context;
    },
  },
}));

vi.mock("expo-file-system", () => ({
  File: class {
    exists = true;
    constructor(readonly uri: string) {}
    delete() {
      native.deleteFile(this.uri);
    }
  },
}));

import { fitComposerImage, renderPhoto } from "./composerImageFit";

// Every four base64 characters encode three bytes; the contents need no decoding here.
const oversized = "AAAA".repeat(Math.ceil((PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1) / 3));

describe("renderPhoto", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    native.save.mockReset();
    native.save.mockResolvedValue({ base64: "YWJj", uri: "file:///cache/final.png" });
  });

  it("shrinks a resampled PNG again when its encoded bytes exceed the limit", async () => {
    native.save.mockResolvedValueOnce({ base64: oversized, uri: "file:///cache/too-large.png" });

    const result = await renderPhoto("file:///photos/source.png", "png");

    expect(native.resize.mock.calls).toEqual([
      [{ width: 2000, height: 1000 }],
      [{ width: 1799, height: 899 }],
    ]);
    expect(native.save).toHaveBeenCalledTimes(2);
    expect(native.save).toHaveBeenLastCalledWith({ format: "png", compress: 0.85, base64: true });
    expect(result).toEqual({
      base64: "YWJj",
      uri: "file:///cache/final.png",
      size: { width: 1799, height: 899 },
      originalSize: { width: 4000, height: 2000 },
    });
    expect(native.deleteFile).toHaveBeenCalledExactlyOnceWith("file:///cache/too-large.png");
    expect(native.release).toHaveBeenCalledTimes(3);
  });

  it("keeps a JPEG that fits without a second encode", async () => {
    const result = await renderPhoto("file:///photos/source.heic");

    expect(native.save).toHaveBeenCalledExactlyOnceWith({
      format: "jpeg",
      compress: 0.85,
      base64: true,
    });
    expect(result.size).toEqual({ width: 2000, height: 1000 });
    expect(result.originalSize).toEqual({ width: 4000, height: 2000 });
    expect(native.deleteFile).not.toHaveBeenCalled();
    expect(native.release).toHaveBeenCalledTimes(2);
  });

  it("bounds retries when the native encoder keeps returning oversized bytes", async () => {
    native.save.mockResolvedValue({ base64: oversized, uri: "file:///cache/still-too-large.png" });

    await renderPhoto("file:///photos/source.png", "png");

    expect(native.save).toHaveBeenCalledTimes(4);
    expect(native.deleteFile).toHaveBeenCalledTimes(3);
    expect(native.release).toHaveBeenCalledTimes(5);
  });

  it("releases the rendered image if encoding produces no bytes", async () => {
    native.save.mockResolvedValue({ uri: "file:///cache/empty.png" });

    await expect(renderPhoto("file:///photos/source.png", "png")).rejects.toThrow("has no bytes");
    expect(native.release).toHaveBeenCalledTimes(2);
  });
});

describe("fitComposerImage", () => {
  // JPEG with one EXIF entry (the orientation) and a 1600 by 1200 frame.
  const photo = (orientation: number) => {
    const bytes = [
      // Start of image, then the EXIF segment.
      0xff,
      0xd8,
      0xff,
      0xe1,
      0,
      34,
      0x45,
      0x78,
      0x69,
      0x66,
      0,
      0,
      0x4d,
      0x4d,
      0,
      0x2a,
      0,
      0,
      0,
      8,
      0,
      1,
      1,
      0x12,
      0,
      3,
      0,
      0,
      0,
      1,
      0,
      orientation,
      0,
      0,
      0,
      0,
      0,
      0,
      // The frame header with its height and width.
      0xff,
      0xc0,
      0,
      17,
      8,
      0x04,
      0xb0,
      0x06,
      0x40,
    ];
    return btoa(String.fromCharCode(...bytes));
  };

  it("redraws a small photo only when it is stored on its side", async () => {
    native.save.mockReset();
    native.save.mockResolvedValue({ base64: "YWJj", uri: "file:///cache/upright.jpg" });
    const fit = (orientation: number) =>
      fitComposerImage({
        uri: "file:///photo.jpg",
        mimeType: "image/jpeg",
        base64: photo(orientation),
      });
    expect(await fit(1)).toBeNull();
    expect(native.save).not.toHaveBeenCalled();
    expect(await fit(6)).toMatchObject({ base64: "YWJj", uri: "file:///cache/upright.jpg" });
  });
});
