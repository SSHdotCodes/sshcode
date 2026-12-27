import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { describe, expect, it } from "vite-plus/test";
import { markdownHeadingLine, resolveFileMarkdownBaseDir } from "./FileMarkdownPreview.logic";

describe("relative images in Markdown file previews", () => {
  it.each([
    ["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"],
    ["/README.md", "/diagram.png"],
    ["README.md", "/workspace/diagram.png"],
  ])("resolves an image beside %s", (documentPath, imagePath) => {
    const baseDir = resolveFileMarkdownBaseDir(documentPath, "/workspace");
    expect(resolvePathLinkTarget("diagram.png", baseDir)).toBe(imagePath);
  });
});

describe("markdownHeadingLine", () => {
  const contents = [
    "# Guide",
    "```sh",
    "# Setup",
    "```",
    "## Setup",
    "### [Set](a.md)up `now` ##",
    "## Setup\r",
    "## 6. 오류 처리",
  ].join("\n");

  it("finds the heading a link names, as the rendered document numbers it", () => {
    expect(markdownHeadingLine(contents, "setup")).toBe(5);
    expect(markdownHeadingLine(contents, "setup-now")).toBe(6);
    expect(markdownHeadingLine(contents, "setup-1")).toBe(7);
    expect(markdownHeadingLine(contents, "6-오류-처리")).toBe(8);
    expect(markdownHeadingLine(contents, "gone")).toBeNull();
  });
});
