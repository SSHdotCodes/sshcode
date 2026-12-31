import { audioInputLabel } from "@t3tools/shared/audioInput";
import {
  EnvironmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { isVideoAttachment, videoMimeType } from "../../types";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  classifyComposerAttachmentFile,
  composerFileMimeType,
  composerOtherFilesForPresentation,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  inferImageMimeTypeFromName,
  isPreviewableComposerVideo,
  normalizeComposerImageFileMimeType,
  resolvePastedComposerFiles,
  shouldHandleComposerAttachmentPaste,
  shouldPreserveTextWithPastedFiles,
} from "./composerAttachmentFiles";

describe("composer attachment files", () => {
  it("keeps all inline recordings as files and only labels them for a listening model", () => {
    const files = [
      ["voice.WAV", "application/octet-stream"],
      ["dictation.ogg", "audio/ogg"],
      ["memo.m4a", "audio/mp4"],
      ["clip.mp3", "audio/mpeg"],
      ["mic.webm", "audio/webm;codecs=opus"],
    ].map(([name, type]) => {
      expect(classifyComposerAttachmentFile({ name: name!, type: type! })).toBe("file");
      return { type: "file", name: name!, mimeType: type!, sizeBytes: 42 };
    });
    expect(audioInputLabel(files, true)).toBe("Audio input · 5 clips");
    expect(audioInputLabel(files, false)).toBeNull();
    expect(
      audioInputLabel(
        [
          { ...files[0]!, mimeType: "text/plain" },
          { ...files[0]!, name: "video.webm", mimeType: "video/webm" },
        ],
        true,
      ),
    ).toBeNull();
  });

  it("keeps inline non-media files out of the legacy attachment row", () => {
    const environmentId = EnvironmentId.make("env-1");
    const files = [
      {
        type: "file" as const,
        id: "inline-file",
        name: "inline.txt",
        mimeType: "text/plain",
        sizeBytes: 12,
        file: new File(["inline"], "inline.txt", { type: "text/plain" }),
      },
      {
        type: "file" as const,
        id: "legacy-file",
        name: "legacy.zip",
        mimeType: "application/zip",
        sizeBytes: 24,
        file: new File(["legacy"], "legacy.zip", { type: "application/zip" }),
      },
    ];

    expect(
      composerOtherFilesForPresentation(files, environmentId, new Set(["inline-file"])),
    ).toEqual([files[1]]);
  });

  it("keeps supported images and HEIC photos on the image path", () => {
    expect(classifyComposerAttachmentFile({ name: "photo.png", type: "image/png" })).toBe("image");
    expect(classifyComposerAttachmentFile({ name: "photo.heic", type: "" })).toBe("image");
  });

  it("attaches a JPEG labelled image/jpg as a picture with the type models know", () => {
    const file = new File(["x"], "photo", { type: "image/jpg" });
    expect(classifyComposerAttachmentFile(file)).toBe("image");
    expect(normalizeComposerImageFileMimeType(file).type).toBe("image/jpeg");
  });

  it("attaches a picture no model takes as a plain file instead of refusing it", () => {
    expect(classifyComposerAttachmentFile({ name: "diagram.svg", type: "image/svg+xml" })).toBe(
      "file",
    );
    expect(classifyComposerAttachmentFile({ name: "photo.tiff", type: "image/tiff" })).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "photo.avif", type: "image/avif" })).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "report.pdf", type: "application/pdf" })).toBe(
      "file",
    );
  });

  it("attaches a pasted PDF when its filename is the only text", () => {
    const file = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    const input = { files: [file], plainText: file.name };

    expect(shouldHandleComposerAttachmentPaste(input)).toBe(true);
    expect(shouldHandleComposerAttachmentPaste({ ...input, bypassAutoAttachment: true })).toBe(
      false,
    );
    expect(shouldHandleComposerAttachmentPaste({ ...input, plainText: "\r\n" })).toBe(false);
  });

  it.each([
    ["parted by a bare CR", "Photos\rnote.txt"],
    ["without their endings", "Photos\rnote"],
    ["in decomposed letters", "Photos\rnote.txt\rre\u0301sume\u0301.pdf"],
  ])("attaches what Finder copied, its names %s", (_how, plainText) => {
    const files = ["Photos", "note.txt", "résumé.pdf"].map((name) => new File(["x"], name));
    expect(shouldHandleComposerAttachmentPaste({ files, plainText })).toBe(true);
    expect(
      shouldHandleComposerAttachmentPaste({ files, plainText: `${plainText}\rand words` }),
    ).toBe(false);
  });

  it("preserves text paste when an application adds a synthetic generic file", () => {
    const file = new File(["clipboard"], "clipboard.rtf", { type: "application/rtf" });

    expect(
      shouldHandleComposerAttachmentPaste({
        files: [file],
        plainText: "Copied text",
      }),
    ).toBe(false);
  });

  it("claims pasted pictures no model takes so they are attached", () => {
    const images = [
      new File(["svg"], "diagram.svg", { type: "image/svg+xml" }),
      new File(["tiff"], "photo.tiff", { type: "image/tiff" }),
    ];

    for (const image of images) {
      expect(
        shouldHandleComposerAttachmentPaste({
          files: [image],
          plainText: "Image caption",
        }),
      ).toBe(true);
    }
  });

  it("claims generic file-only pastes so the composer can report validation errors", () => {
    const file = new File(["report"], "report.pdf", { type: "application/pdf" });

    expect(shouldHandleComposerAttachmentPaste({ files: [file], plainText: "" })).toBe(true);
  });

  it("routes empty and oversized generic files to composer feedback", () => {
    const empty = new File([], "empty.txt", { type: "text/plain" });
    const oversized = new File([new Uint8Array(1024)], "large.zip", {
      type: "application/zip",
    });

    expect(shouldHandleComposerAttachmentPaste({ files: [empty], plainText: "" })).toBe(true);
    expect(shouldHandleComposerAttachmentPaste({ files: [oversized], plainText: "" })).toBe(true);
  });

  it("ignores an empty clipboard", () => {
    expect(shouldHandleComposerAttachmentPaste({ files: [], plainText: "" })).toBe(false);
  });

  it("falls back to the extension when an image arrives without a MIME type", () => {
    expect(classifyComposerAttachmentFile({ name: "photo.jpg", type: "" })).toBe("image");
    expect(classifyComposerAttachmentFile({ name: "shot.PNG", type: "" })).toBe("image");
    expect(classifyComposerAttachmentFile({ name: "archive.zip", type: "" })).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "no-extension", type: "" })).toBe("file");
    expect(inferImageMimeTypeFromName("photo.jpg")).toBe("image/jpeg");
    expect(inferImageMimeTypeFromName("archive.zip")).toBeNull();
  });

  it("infers supported image types from octet-stream files", () => {
    const jpeg = new File(["jpeg"], "photo.jpg", { type: "application/octet-stream" });
    const png = new File(["png"], "shot.PNG", { type: "application/octet-stream" });

    expect(classifyComposerAttachmentFile(jpeg)).toBe("image");
    expect(classifyComposerAttachmentFile(png)).toBe("image");
    expect(normalizeComposerImageFileMimeType(jpeg).type).toBe("image/jpeg");
    expect(normalizeComposerImageFileMimeType(png).type).toBe("image/png");
  });

  it("treats untyped JFIF photos as JPEG before compression", () => {
    const file = new File(["jpeg"], "photo.JFIF", { type: "application/octet-stream" });
    expect(classifyComposerAttachmentFile(file)).toBe("image");
    expect(normalizeComposerImageFileMimeType(file).type).toBe("image/jpeg");
    expect(classifyComposerAttachmentFile({ name: file.name, type: "application/pdf" })).toBe(
      "file",
    );
  });

  it("takes a picture too big to be made smaller as a plain file that counts for no picture limit", () => {
    for (const [name, type] of [
      ["scan.png", "image/png"],
      ["photo.heic", ""],
    ] as const) {
      const file = { name, type, size: 82 * 1024 * 1024 };
      expect(classifyComposerAttachmentFile(file)).toBe("file");
      expect(classifyComposerAttachmentFile({ ...file, size: 40 * 1024 * 1024 })).toBe("image");
      expect(
        getProviderAttachmentLimitError([
          { type: "file", mimeType: composerFileMimeType(file), sizeBytes: file.size },
        ]),
      ).toBeUndefined();
    }
    expect(composerFileMimeType({ name: "plan.svg", type: "image/svg+xml" })).toBe("image/svg+xml");
    expect(composerFileMimeType({ name: "clip.mov", type: "" })).toBe("video/quicktime");
    expect(composerFileMimeType({ name: "notes", type: "" })).toBe("application/octet-stream");
  });

  it("does not infer images for unknown extensions or specific conflicting MIME types", () => {
    const binary = new File(["binary"], "archive.bin", { type: "application/octet-stream" });
    const unknownDocument = new File(["pdf"], "report.pdf", {
      type: "application/octet-stream",
    });
    const document = new File(["pdf"], "photo.jpg", { type: "application/pdf" });
    const explicitImage = new File(["png"], "photo.jpg", { type: "image/png" });

    expect(classifyComposerAttachmentFile(binary)).toBe("file");
    expect(classifyComposerAttachmentFile(unknownDocument)).toBe("file");
    expect(classifyComposerAttachmentFile(document)).toBe("file");
    expect(classifyComposerAttachmentFile(explicitImage)).toBe("image");
    expect(normalizeComposerImageFileMimeType(binary)).toBe(binary);
    expect(normalizeComposerImageFileMimeType(document)).toBe(document);
    expect(normalizeComposerImageFileMimeType(explicitImage)).toBe(explicitImage);
  });

  it("uses the hard local limit while server config is unknown", () => {
    expect(
      fileAttachmentStagingLimit({
        attachmentUploadsCapabilityKnown: false,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: null,
      }),
    ).toBe(PROVIDER_SEND_TURN_MAX_FILE_BYTES);
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "pending.zip", sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES }],
        attachmentUploadsCapabilityKnown: false,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: null,
      }),
    ).toBe("Waiting for the server before file attachments can send");
  });

  it("rejects local staging and send when known config has no file support", () => {
    const unsupportedReason =
      "This server does not accept file attachments right now. Remove the files to send.";
    expect(
      fileAttachmentStagingLimit({
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: null,
      }),
    ).toBeNull();
    expect(
      fileAttachmentStagingLimit({
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: 50 * 1024 * 1024,
      }),
    ).toBeNull();
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "report.pdf", sizeBytes: 1024 }],
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: null,
      }),
    ).toBe(unsupportedReason);
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "report.pdf", sizeBytes: 1024 }],
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: 50 * 1024 * 1024,
      }),
    ).toBe(unsupportedReason);
  });

  it("blocks retained files that exceed a newly lower server limit", () => {
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "large.zip", sizeBytes: 2 * 1024 * 1024 }],
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: 1024 * 1024,
      }),
    ).toBe("'large.zip' exceeds the 1 MB attachment limit.");
  });

  it("uses the confirmed server limit without exceeding the hard cap", () => {
    expect(
      fileAttachmentStagingLimit({
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: 1024 * 1024,
      }),
    ).toBe(1024 * 1024);
    expect(
      fileAttachmentStagingLimit({
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES * 2,
      }),
    ).toBe(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES);
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "report.pdf", sizeBytes: 1024 }],
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: 50 * 1024 * 1024,
      }),
    ).toBeNull();
  });

  it("does not block empty or image-only composers on legacy servers", () => {
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [],
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: null,
      }),
    ).toBeNull();
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [],
        attachmentUploadsCapabilityKnown: false,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: null,
      }),
    ).toBeNull();
  });

  it("keeps draft-persisted file uploads when the upload capability flips off", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const image: ComposerImageAttachment = {
      type: "image",
      id: "image-1",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      previewUrl: "blob:photo",
      file: new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" }),
    };
    const uploadingFile: ComposerFileAttachment = {
      type: "file",
      id: "file-uploading",
      name: "fresh.pdf",
      mimeType: "application/pdf",
      sizeBytes: 3,
      file: new File([new Uint8Array([1, 2, 3])], "fresh.pdf", { type: "application/pdf" }),
    };
    const hydratedFile: ComposerFileAttachment = {
      type: "file",
      id: "file-hydrated",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 3,
      file: null,
      uploadedAttachmentId: "pending-report-pdf",
      uploadEnvironmentId: environmentId,
    };
    const uploadedLocalFile: ComposerFileAttachment = {
      ...uploadingFile,
      id: "file-uploaded-local",
      uploadedAttachmentId: "pending-fresh-pdf",
      uploadEnvironmentId: environmentId,
    };

    const released = attachmentsToReleaseOnUploadCapabilityLoss([
      image,
      uploadingFile,
      hydratedFile,
      uploadedLocalFile,
    ]);

    expect(released.map((attachment) => attachment.id)).toEqual(["image-1", "file-uploading"]);
  });

  it("keeps restored videos on the preview path in their upload environment", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const video: ComposerFileAttachment = {
      type: "file",
      id: "video-1",
      name: "clip.mp4",
      mimeType: "video/mp4",
      sizeBytes: 3,
      file: null,
      uploadedAttachmentId: "uploaded-video-1",
      uploadEnvironmentId: environmentId,
    };

    expect(isPreviewableComposerVideo(video, environmentId)).toBe(true);
    expect(isPreviewableComposerVideo(video, EnvironmentId.make("environment-2"))).toBe(false);
  });

  it("recognizes common video extensions when the browser omits the MIME type", () => {
    const formats = [
      ["clip.mp4", "video/mp4"],
      ["clip.mov", "video/quicktime"],
      ["clip.webm", "video/webm"],
      ["clip.m4v", "video/mp4"],
      ["clip.mkv", "video/x-matroska"],
      ["clip.avi", "video/x-msvideo"],
      ["clip.ogv", "video/ogg"],
    ] as const;

    for (const [name, expectedMimeType] of formats) {
      expect(
        isVideoAttachment({
          type: "file",
          id: name,
          name,
          mimeType: "application/octet-stream",
          sizeBytes: 1,
        }),
      ).toBe(true);
      expect(videoMimeType({ name, mimeType: "application/octet-stream" })).toBe(expectedMimeType);
    }
  });

  it("leaves an image-and-text clipboard to the text path under Paste as Text", () => {
    const image = new File(["png"], "image.png", { type: "image/png" });
    const input = { files: [image], plainText: "Hello from Word", bypassAutoAttachment: true };
    expect(shouldHandleComposerAttachmentPaste(input)).toBe(false);
    expect(shouldHandleComposerAttachmentPaste({ ...input, plainText: "" })).toBe(true);
  });

  it("claims image pastes even when clipboard text is present", () => {
    const image = new File(["image"], "photo.heic", { type: "image/heic" });

    expect(
      shouldHandleComposerAttachmentPaste({
        files: [image],
        plainText: "Image caption",
      }),
    ).toBe(true);
  });

  it("leaves spreadsheet tables to the text path even when Excel also adds a bitmap", () => {
    const bitmap = new File(["png"], "image.png", { type: "image/png" });
    expect(
      shouldHandleComposerAttachmentPaste({
        files: [bitmap],
        plainText: "Name\tScore\r\nAlice\t42",
        html: "<table><tr><th>Name</th><th>Score</th></tr><tr><td>Alice</td><td>42</td></tr></table>",
      }),
    ).toBe(false);
    // One column has no tabs.
    expect(
      shouldHandleComposerAttachmentPaste({
        files: [bitmap],
        plainText: "Alice\r\nBob",
        html: "<table><tr><td>Alice</td></tr><tr><td>Bob</td></tr></table>",
      }),
    ).toBe(false);
    // A picture copied out of a table brings no words.
    expect(
      shouldHandleComposerAttachmentPaste({
        files: [bitmap],
        plainText: "",
        html: "<table><tr><td><img></td></tr></table>",
      }),
    ).toBe(true);
  });

  it.each([
    [
      "Excel, one column",
      "A\r\nB\r\n",
      `<html xmlns:v="urn:schemas-microsoft-com:vml"><head><style>v\\:* {behavior:url(#default#VML);} td {color:black}</style></head><body><!--StartFragment--><table><col width=64><tr><td>A</td></tr><tr><td>B</td></tr></table><!--EndFragment--></body></html>`,
      false,
    ],
    [
      "Google Sheets",
      "A\tB",
      `<meta charset='utf-8'><google-sheets-html-origin><style type="text/css"><!--td {border: 1px}--></style><table><tbody><tr><td>A</td><td>B</td></tr></tbody></table></google-sheets-html-origin>`,
      false,
    ],
    ["Numbers, without HTML", "A\tB\n1\t2\n", "", false],
    ["one cell", "42", "<table><tr><td>42</td></tr></table>&nbsp;\n", false],
    [
      "a page with a table and a picture",
      "Item\tTotal\nchart",
      "<table><tr><td>Item</td><td>Total</td></tr></table><p>chart<img src='chart.png'></p>",
      true,
    ],
    [
      "a table with a picture in a cell",
      "Item\tTotal",
      "<table><tr><td>Item</td><td><img src='a.png'></td></tr></table>",
      true,
    ],
    [
      "Word, with a picture only its own markup names",
      "Item\tTotal",
      "<table><tr><td>Item</td><td><!--[if gte vml 1]><v:shape><v:imagedata src='a.png'/></v:shape><![endif]--></td></tr></table>",
      true,
    ],
    ["words around a table", "Intro\nA\tB", "<p>Intro</p><table><tr><td>A</td></tr></table>", true],
    ["a caption with a tab", "see\tthis\npicture", "", true],
  ])("tells a picture of copied cells from a real one: %s", (_name, plainText, html, claimed) => {
    const files = [new File(["png"], "image.png", { type: "image/png" })];
    expect(shouldHandleComposerAttachmentPaste({ files, plainText, html })).toBe(claimed);
  });

  it("preserves real accompanying prose with pasted images but drops filenames and lone URLs", () => {
    const image = new File(["png"], "photo.png", { type: "image/png" });
    expect(shouldPreserveTextWithPastedFiles([image.name], "Caption alongside image")).toBe(true);
    expect(shouldPreserveTextWithPastedFiles([image.name], "photo.png")).toBe(false);
    expect(shouldPreserveTextWithPastedFiles([image.name], "https://example.com/photo.png")).toBe(
      false,
    );
    expect(shouldPreserveTextWithPastedFiles([image.name], "   \n")).toBe(false);
  });
});

describe("resolvePastedComposerFiles", () => {
  const icon = new File([new Uint8Array(8)], "image.png", { type: "image/png" });

  it("attaches the files copied in Finder instead of their icon", async () => {
    const pasted = await resolvePastedComposerFiles([icon], async () => [
      { name: "Screenshot.png", size: 3, data: new Uint8Array([1, 2, 3]) },
      { name: "notes.pdf", size: 2, data: new Uint8Array([4, 5]) },
    ]);
    expect(pasted.error).toBeNull();
    expect(pasted.files.map((file) => file instanceof File && [file.name, file.size])).toEqual([
      ["Screenshot.png", 3],
      ["notes.pdf", 2],
    ]);
    expect(classifyComposerAttachmentFile(pasted.files[0] as File)).toBe("image");
  });

  it("keeps the pasted files when the clipboard holds no copied files", async () => {
    expect((await resolvePastedComposerFiles([icon], async () => [])).files).toEqual([icon]);
    expect((await resolvePastedComposerFiles([icon], undefined)).files).toEqual([icon]);
    const failed = await resolvePastedComposerFiles([icon], () => Promise.reject(new Error("x")));
    expect(failed.files).toEqual([icon]);
  });

  it("reports a copied file over the limit and attaches the rest", async () => {
    const pasted = await resolvePastedComposerFiles([icon], async () => [
      { name: "huge.mov", size: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1, data: null },
      { name: "small.txt", size: 1, data: new Uint8Array([1]) },
    ]);
    expect(pasted.files.map((file) => file instanceof File && file.name)).toEqual(["small.txt"]);
    expect(pasted.error).toContain("huge.mov");
  });

  it("links a copied file over the limit by its path when the chat runs on this Mac", async () => {
    const copied = async () => [
      {
        name: "huge.mov",
        size: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1,
        data: null,
        path: "/Users/me/Movies/huge.mov",
      },
      { name: "small.txt", size: 1, data: new Uint8Array([1]) },
    ];
    const linked = await resolvePastedComposerFiles([icon], copied, true);
    expect(linked.files).toMatchObject([
      { path: "/Users/me/Movies/huge.mov" },
      { name: "small.txt" },
    ]);
    expect(linked.error).toBeNull();
    // A chat on another machine cannot read this Mac's files.
    const remote = await resolvePastedComposerFiles([icon], copied, false);
    expect(remote.files).toMatchObject([{ name: "small.txt" }]);
    expect(remote.error).toContain("huge.mov");
  });
});
