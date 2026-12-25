import { describe, expect, it } from "vite-plus/test";

import {
  downscalableImageMimeType,
  fitImageAttachmentSize,
  imageAttachmentOriginalCaption,
  imageAttachmentOriginalResource,
  IMAGE_ATTACHMENT_MAX_EDGE,
  originalImageMimeType,
} from "./imageAttachmentSize.ts";

describe("downscalableImageMimeType", () => {
  it("accepts png and jpeg, including the jpg alias, case-insensitively", () => {
    expect(downscalableImageMimeType("image/png")).toBe("image/png");
    expect(downscalableImageMimeType("image/PNG")).toBe("image/png");
    expect(downscalableImageMimeType("image/jpeg")).toBe("image/jpeg");
    expect(downscalableImageMimeType("image/JPEG")).toBe("image/jpeg");
    expect(downscalableImageMimeType("image/jpg")).toBe("image/jpeg");
    expect(downscalableImageMimeType("image/JPG")).toBe("image/jpeg");
  });

  it("rejects formats the client does not re-encode", () => {
    expect(downscalableImageMimeType("image/gif")).toBeNull();
    expect(downscalableImageMimeType("image/webp")).toBeNull();
    expect(downscalableImageMimeType("image/heic")).toBeNull();
    expect(downscalableImageMimeType("")).toBeNull();
    expect(downscalableImageMimeType("text/plain")).toBeNull();
  });
});

describe("originalImageMimeType", () => {
  it("keeps phone-camera HEIC originals", () => {
    expect(originalImageMimeType("image/heic")).toBe("image/heic");
    expect(originalImageMimeType("image/HEIC")).toBe("image/heic");
    expect(originalImageMimeType("image/heif")).toBe("image/heif");
  });

  it("falls back to the downscalable formats", () => {
    expect(originalImageMimeType("image/png")).toBe("image/png");
    expect(originalImageMimeType("image/jpg")).toBe("image/jpeg");
    expect(originalImageMimeType("image/gif")).toBeNull();
    expect(originalImageMimeType("image/webp")).toBeNull();
  });
});

describe("fitImageAttachmentSize", () => {
  it("returns null when the longest edge already fits", () => {
    expect(fitImageAttachmentSize({ width: 2000, height: 2000 })).toBeNull();
    expect(fitImageAttachmentSize({ width: 1999, height: 1000 })).toBeNull();
    expect(fitImageAttachmentSize({ width: 1, height: 1 })).toBeNull();
    expect(IMAGE_ATTACHMENT_MAX_EDGE).toBe(2000);
  });

  it("scales the longest edge down to the maximum", () => {
    expect(fitImageAttachmentSize({ width: 2001, height: 1000 })).toEqual({
      width: 2000,
      height: 1000,
    });
    expect(fitImageAttachmentSize({ width: 4000, height: 1000 })).toEqual({
      width: 2000,
      height: 500,
    });
    expect(fitImageAttachmentSize({ width: 1000, height: 4000 })).toEqual({
      width: 500,
      height: 2000,
    });
    expect(fitImageAttachmentSize({ width: 4000, height: 4000 })).toEqual({
      width: 2000,
      height: 2000,
    });
  });

  it("keeps at least one pixel on the short edge", () => {
    expect(fitImageAttachmentSize({ width: 20000, height: 1 })).toEqual({
      width: 2000,
      height: 1,
    });
    expect(fitImageAttachmentSize({ width: 1, height: 20000 })).toEqual({
      width: 1,
      height: 2000,
    });
    expect(fitImageAttachmentSize({ width: 3000, height: 1 })).toEqual({
      width: 2000,
      height: 1,
    });
    expect(fitImageAttachmentSize({ width: 0, height: 5000 })).toEqual({
      width: 1,
      height: 2000,
    });
    expect(fitImageAttachmentSize({ width: 5000, height: 0 })).toEqual({
      width: 2000,
      height: 1,
    });
  });
});

describe("imageAttachmentOriginalResource", () => {
  it("returns null without a full-size original", () => {
    expect(imageAttachmentOriginalResource({ id: "att-1", original: undefined })).toBeNull();
  });

  it("builds an attachment resource from the original", () => {
    expect(
      imageAttachmentOriginalResource({
        id: "att-1",
        original: {
          name: "full.png",
          mimeType: "image/png",
          sizeBytes: 100,
          width: 4000,
          height: 3000,
        },
      }),
    ).toEqual({
      _tag: "attachment",
      attachmentId: "att-1",
      fileName: "full.png",
      mimeType: "image/png",
      original: true,
    });
  });
});

describe("imageAttachmentOriginalCaption", () => {
  it("returns null without a full-size original", () => {
    expect(imageAttachmentOriginalCaption({})).toBeNull();
    // Turned upright or converted at its full size: nothing was lost, so nothing is said.
    expect(
      imageAttachmentOriginalCaption({
        original: { width: 1200, height: 1600 },
        sentSize: { width: 1200, height: 1600 },
      }),
    ).toBeNull();
  });

  it("describes the sent size and the saved full size", () => {
    expect(imageAttachmentOriginalCaption({ original: { width: 4000, height: 3000 } })).toBe(
      "Sent to the model as a smaller copy · saving full size (4000 × 3000)",
    );
    expect(
      imageAttachmentOriginalCaption({
        original: { width: 4000, height: 3000 },
        sentSize: { width: 2000, height: 1500 },
      }),
    ).toBe("Sent to the model at 2000 px · saving full size (4000 × 3000)");
  });

  it("uses the sent size's longest edge", () => {
    expect(
      imageAttachmentOriginalCaption({
        original: { width: 100, height: 200 },
        sentSize: { width: 50, height: 900 },
      }),
    ).toBe("Sent to the model at 900 px · saving full size (100 × 200)");
  });
});
