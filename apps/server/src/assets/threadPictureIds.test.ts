import { describe, expect, it } from "vite-plus/test";

import { threadPictureAssetIds } from "./threadPictureIds.ts";

describe("threadPictureAssetIds", () => {
  it("returns empty array when thread has no appearance or detectedPicture", () => {
    expect(threadPictureAssetIds({})).toEqual([]);
  });

  it("returns empty array when appearance has no picture", () => {
    expect(threadPictureAssetIds({ appearance: {} })).toEqual([]);
  });

  it("returns empty array when picture kind is not image", () => {
    expect(threadPictureAssetIds({ appearance: { picture: { kind: "auto" } } })).toEqual([]);
    expect(threadPictureAssetIds({ appearance: { picture: { kind: "topic" } } })).toEqual([]);
    expect(threadPictureAssetIds({ appearance: { picture: { kind: "none" } } })).toEqual([]);
  });

  it("returns assetId when picture kind is image", () => {
    const result = threadPictureAssetIds({
      appearance: {
        picture: { kind: "image", assetId: "asset-123", mimeType: "image/png" },
      },
    });
    expect(result).toEqual(["asset-123"]);
  });

  it("returns assetId when detectedPicture is present", () => {
    const result = threadPictureAssetIds({
      detectedPicture: {
        assetId: "detected-456",
        mimeType: "image/jpeg",
        color: "#ff0000",
      },
    });
    expect(result).toEqual(["detected-456"]);
  });

  it("returns both assetIds when both picture and detectedPicture are present", () => {
    const result = threadPictureAssetIds({
      appearance: {
        picture: { kind: "image", assetId: "asset-123", mimeType: "image/png" },
      },
      detectedPicture: {
        assetId: "detected-456",
        mimeType: "image/jpeg",
        color: null,
      },
    });
    expect(result).toEqual(["asset-123", "detected-456"]);
  });

  it("returns empty array when detectedPicture is null", () => {
    const result = threadPictureAssetIds({ detectedPicture: null });
    expect(result).toEqual([]);
  });

  it("returns only picture assetId when detectedPicture is null", () => {
    const result = threadPictureAssetIds({
      appearance: {
        picture: { kind: "image", assetId: "asset-123", mimeType: "image/png" },
      },
      detectedPicture: null,
    });
    expect(result).toEqual(["asset-123"]);
  });

  it("handles unicode asset ids", () => {
    const result = threadPictureAssetIds({
      appearance: {
        picture: { kind: "image", assetId: "アセット-123", mimeType: "image/png" },
      },
    });
    expect(result).toEqual(["アセット-123"]);
  });

  it("handles very long asset ids", () => {
    const longId = "a".repeat(200);
    const result = threadPictureAssetIds({
      appearance: {
        picture: { kind: "image", assetId: longId, mimeType: "image/png" },
      },
    });
    expect(result).toEqual([longId]);
  });
});
