import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
} from "./assets.ts";
import {
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "./chatAttachment.ts";

const isUploadInput = Schema.is(AttachmentCreateUploadUrlInput);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 3,
} as const;

describe("AttachmentCreateUploadUrlInput", () => {
  it("accepts supported image attachments", () => {
    expect(isUploadInput(uploadInput)).toBe(true);
  });

  it("rejects image types that providers do not support", () => {
    expect(isUploadInput({ ...uploadInput, mimeType: "image/svg+xml" })).toBe(false);
  });

  it("accepts generic files without treating them as provider images", () => {
    expect(
      isUploadInput({
        type: "file",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1,
      }),
    ).toBe(true);
    expect(
      isUploadInput({
        type: "file",
        name: "diagram.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 3,
      }),
    ).toBe(true);
  });

  it("rejects empty and oversized uploads", () => {
    expect(isUploadInput({ ...uploadInput, sizeBytes: 0 })).toBe(false);
    expect(
      isUploadInput({ ...uploadInput, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }),
    ).toBe(false);
    expect(
      isUploadInput({
        type: "file",
        name: "archive.zip",
        mimeType: "application/zip",
        sizeBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES + 1,
      }),
    ).toBe(false);
  });
});

describe("AssetCreateUrlInput", () => {
  it("allows deep workspace paths and the signed URL carrying the path and root", () => {
    const isInput = Schema.is(AssetCreateUrlInput);
    const isOutput = Schema.is(AssetCreateUrlResult);
    const path = "/dir".repeat(1023) + ".png";
    const resource = { _tag: "workspace-file", threadId: "thread-1", path };
    expect(isInput({ resource })).toBe(true);
    expect(isInput({ resource: { ...resource, path: path + "a" } })).toBe(false);
    const relativeUrl = "/api/assets/" + "s".repeat(16_384 - "/api/assets/".length);
    expect(isOutput({ relativeUrl, sourcePath: path, expiresAt: 1 })).toBe(true);
    expect(isOutput({ relativeUrl: relativeUrl + "s", expiresAt: 1 })).toBe(false);
  });

  it("accepts a media file with or without a cache scope", () => {
    const isCreateUrlInput = Schema.is(AssetCreateUrlInput);
    const resource = { _tag: "media-file", threadId: "thread-1", path: "/tmp/banner.png" } as const;
    expect(isCreateUrlInput({ resource })).toBe(true);
    expect(isCreateUrlInput({ resource: { ...resource, scope: "message-1" } })).toBe(true);
    expect(isCreateUrlInput({ resource: { ...resource, scope: "" } })).toBe(false);
  });
});
