import { describe, expect, it } from "vite-plus/test";

import {
  FILE_TEXT_PREVIEW_MAX_BYTES,
  decodeFilePreviewText,
  filePreviewKind,
  hostPreviewMimeTypeFromExtension,
  isAuthoredAudio,
  isWorkspaceAudioPreviewPath,
  isWorkspaceBrowserPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspacePreviewEntryPath,
  isWorkspaceVideoPreviewPath,
  linkedMediaKind,
  mediaKindFromPath,
} from "./filePreview.ts";

describe("workspace file previews", () => {
  it.each(["report.html", "report.HTM", "document#draft.pdf", "reports?old/document.pdf"])(
    "recognizes browser preview path %s",
    (path) => {
      expect(isWorkspaceBrowserPreviewPath(path)).toBe(true);
      expect(isWorkspacePreviewEntryPath(path)).toBe(true);
    },
  );

  it.each([
    "icon.png",
    "photo.JPEG",
    "animation.gif",
    "vector#mark.svg",
    "photo?edited.JPEG",
    "images#archive/icon.png",
    "texture.webp",
    "photo.JFIF",
    "image.avif",
  ])("recognizes image preview path %s", (path) => {
    expect(isWorkspaceImagePreviewPath(path)).toBe(true);
    expect(isWorkspacePreviewEntryPath(path)).toBe(true);
  });

  it.each([
    "README.md",
    "src/index.ts",
    "image.png.ts",
    "png",
    "image.png#notes.txt",
    "image.svg?notes.txt",
    "document.pdf?download=1",
    "report.html#notes.txt",
    "image%2Epng",
  ])("rejects non-preview path %s", (path) => {
    expect(isWorkspacePreviewEntryPath(path)).toBe(false);
  });

  it("serves audio in place from the host like video and browser documents", () => {
    expect(isWorkspaceAudioPreviewPath("notes/recording.WAV")).toBe(true);
    expect(isWorkspaceAudioPreviewPath("recording.wav.ts")).toBe(false);
    expect(hostPreviewMimeTypeFromExtension(".m4a")).toBe("audio/mp4");
    expect(hostPreviewMimeTypeFromExtension(".mp4")).toBe("video/mp4");
    expect(hostPreviewMimeTypeFromExtension(".txt")).toBeNull();
  });
});

describe("media path parsing", () => {
  it.each([
    ["https://cdn.example/clip.webm?download=1#t=2", "video"],
    ["https://example.com/download?name=recording.mp4", null],
    ["https://example.png", null],
    ["images%2Fresult%2Epng", "image"],
    ["images/result%23v2.png", "image"],
    ["images/result.png%23secret.txt", null],
    ["images/result.png%3Fsecret.txt", null],
    ["/tmp/100%.png", "image"],
  ])("classifies the decoded pathname of %s", (source, kind) => {
    expect(mediaKindFromPath(source)).toBe(kind);
  });

  it.each([
    ["recording.mp4#t=2", "video", false],
    ["recording%2Emp4", "video", false],
    ["recording#take2.mp4", null, true],
    ["recording?take2.mp4", null, true],
  ])("distinguishes authored URLs from literal filenames in %s", (source, kind, literalVideo) => {
    expect(mediaKindFromPath(source)).toBe(kind);
    expect(isWorkspaceVideoPreviewPath(source)).toBe(literalVideo);
  });
});

describe("links to media", () => {
  it.each([
    "https://github.com/acme/app/blob/main/docs/logo.png",
    "https://gitlab.com/acme/team/app/-/blob/main/logo.png",
    "https://huggingface.co/datasets/acme/set/blob/main/plot.png",
    "https://en.wikipedia.org/wiki/File:Logo.png",
  ])("takes %s for the page it is", (href) => {
    expect(linkedMediaKind(href)).toBeNull();
  });

  it.each([
    "https://github.com/acme/app/blob/main/logo.png?raw=true",
    "https://github.com/acme/app/raw/main/logo.png",
    "https://cdn.example.com/blob/logo.png",
    "/repo/web/blob/main/logo.png",
    "logo.png",
  ])("takes %s for a picture", (href) => {
    expect(linkedMediaKind(href)).toBe("image");
  });
});

describe("attachment preview classification", () => {
  it.each([
    ["photo.JFIF", "application/octet-stream", "image"],
    ["photo.jfif", "application/pdf", "pdf"],
    ["report.CSV", "application/vnd.ms-excel", "text"],
    ["report.xls", "application/vnd.ms-excel", "unsupported"],
    ["report.csv", "application/csv", "text"],
    ["report.bin", "application/csv", "unsupported"],
    ["GNUmakefile", "", "text"],
    ["ios/Podfile", "", "text"],
    ["Tiltfile", "application/octet-stream", "text"],
    ["Caddyfile.dev", "", "text"],
    ["src\\Pipfile", "", "text"],
    ["Pipfile", "application/zip", "unsupported"],
    ["Podfiles", "", "unsupported"],
    ["go.mod", "audio/x-mod", "text"],
    ["project/go.mod", "audio/mod", "text"],
    ["src\\go.mod", "application/x-object", "text"],
    ["go.mod", "application/octet-stream", "text"],
    ["go.sum", "", "text"],
    ["go.work", "", "text"],
    ["go.work.sum", "", "text"],
    ["go.mod", "application/pdf", "pdf"],
    ["tracker.mod", "audio/x-mod", "audio"],
    ["demo.go.mod", "audio/mod", "audio"],
    ["example.json", "application/octet-stream", "text"],
    ["README.md", "text/plain", "markdown"],
    ["component.tsx", "", "text"],
    ["report.pdf", "application/pdf", "pdf"],
    ["page.HTML", "", "html"],
    ["recording.mp3", "", "audio"],
    ["payload", "application/problem+json", "text"],
    ["archive.zip", "application/zip", "unsupported"],
    ["misleading.json", "application/pdf", "pdf"],
    ["misleading.pdf", "application/zip", "unsupported"],
  ])("classifies %s (%s) as %s", (name, mimeType, expected) => {
    expect(filePreviewKind({ name, mimeType })).toBe(expected);
  });
  it("rejects binary and invalid UTF-8 data", () => {
    expect(() => decodeFilePreviewText(new Uint8Array([65, 0, 66]))).toThrow("binary");
    expect(() => decodeFilePreviewText(new Uint8Array([255, 1]))).toThrow("binary");
    // "Müller" as an older spreadsheet exports it.
    expect(decodeFilePreviewText(new Uint8Array([77, 252, 108, 108, 101, 114])).text).toBe(
      "Müller",
    );
  });
  it("does not corrupt a multi-byte character at the preview boundary", () => {
    const bytes = new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES + 1).fill(97);
    bytes[FILE_TEXT_PREVIEW_MAX_BYTES - 1] = 0xe2;
    bytes[FILE_TEXT_PREVIEW_MAX_BYTES] = 0x82;
    const preview = decodeFilePreviewText(bytes);
    expect(preview.truncated).toBe(true);
    expect(preview.text.endsWith("�")).toBe(false);
    expect(preview.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES - 1);
  });
});

it("knows a recording by its authored path or URL", () => {
  for (const path of [
    "/tmp/First-Light.wav",
    "</tmp/First Light.MP3>",
    "file:///tmp/First%20Light.m4a",
    "https://example.com/rain.ogg?token=1#t=2",
  ])
    expect(isAuthoredAudio(path)).toBe(true);
  for (const path of ["/tmp/a.png", "/tmp/clip.mp4", "/tmp/wav", "data:audio/wav;base64,AA"])
    expect(isAuthoredAudio(path)).toBe(false);
});
