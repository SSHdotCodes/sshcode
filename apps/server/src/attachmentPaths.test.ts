import { describe, expect, it } from "vite-plus/test";

import {
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths.ts";

describe("normalizeAttachmentRelativePath", () => {
  it("normalizes a simple relative path", () => {
    expect(normalizeAttachmentRelativePath("images/photo.png")).toBe("images/photo.png");
  });

  it("strips leading slashes", () => {
    expect(normalizeAttachmentRelativePath("/images/photo.png")).toBe("images/photo.png");
    expect(normalizeAttachmentRelativePath("//images/photo.png")).toBe("images/photo.png");
    expect(normalizeAttachmentRelativePath("\\\\images\\photo.png")).toBe("images/photo.png");
  });

  it("converts backslashes to forward slashes", () => {
    expect(normalizeAttachmentRelativePath("images\\photo.png")).toBe("images/photo.png");
    expect(normalizeAttachmentRelativePath("a\\b\\c.txt")).toBe("a/b/c.txt");
  });

  it("resolves dot segments", () => {
    expect(normalizeAttachmentRelativePath("a/./b")).toBe("a/b");
    expect(normalizeAttachmentRelativePath("a/b/../c")).toBe("a/c");
  });

  it("returns null for path that normalizes to empty", () => {
    expect(normalizeAttachmentRelativePath("/")).toBeNull();
    expect(normalizeAttachmentRelativePath("\\")).toBeNull();
  });

  it("returns null for an empty or dot path", () => {
    expect(normalizeAttachmentRelativePath("")).toBeNull();
    expect(normalizeAttachmentRelativePath(".")).toBeNull();
  });

  it("returns null for path starting with ..", () => {
    expect(normalizeAttachmentRelativePath("../secret.txt")).toBeNull();
    expect(normalizeAttachmentRelativePath("..\\secret.txt")).toBeNull();
    expect(normalizeAttachmentRelativePath("..")).toBeNull();
  });

  it("returns null for path containing null byte", () => {
    expect(normalizeAttachmentRelativePath("file\0name.txt")).toBeNull();
  });

  it("handles unicode in paths", () => {
    expect(normalizeAttachmentRelativePath("images/ Café.png")).toBe("images/ Café.png");
    expect(normalizeAttachmentRelativePath("bilder/ müller.jpg")).toBe("bilder/ müller.jpg");
  });

  it("handles very long paths", () => {
    const longPath = "a".repeat(500) + "/file.txt";
    expect(normalizeAttachmentRelativePath(longPath)).toBe(longPath);
  });
});

describe("resolveAttachmentRelativePath", () => {
  const attachmentsDir = "/tmp/attachments";

  it("resolves a simple relative path within attachments dir", () => {
    const result = resolveAttachmentRelativePath({
      attachmentsDir,
      relativePath: "images/photo.png",
    });
    expect(result).toBe(`${attachmentsDir}/images/photo.png`);
  });

  it("returns null when relative path is invalid", () => {
    expect(
      resolveAttachmentRelativePath({ attachmentsDir, relativePath: "../secret.txt" }),
    ).toBeNull();
    expect(resolveAttachmentRelativePath({ attachmentsDir, relativePath: "" })).toBeNull();
  });

  it("returns null when resolved path escapes attachments root", () => {
    // This tests the startsWith check in resolveAttachmentRelativePath
    const result = resolveAttachmentRelativePath({
      attachmentsDir,
      relativePath: "..",
    });
    expect(result).toBeNull();
  });

  it("handles absolute attachmentsDir", () => {
    const result = resolveAttachmentRelativePath({
      attachmentsDir: "/var/lib/app/attachments",
      relativePath: "docs/readme.md",
    });
    expect(result).toBe("/var/lib/app/attachments/docs/readme.md");
  });

  it("normalizes backslashes in relativePath", () => {
    const result = resolveAttachmentRelativePath({
      attachmentsDir,
      relativePath: "images\\photo.png",
    });
    expect(result).toBe(`${attachmentsDir}/images/photo.png`);
  });
});
