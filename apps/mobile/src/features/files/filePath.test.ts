import { describe, expect, it } from "vite-plus/test";

import {
  fileRoutePathSegments,
  hrefInMarkdownFile,
  isMarkdownPreviewFile,
  linkedFileInMarkdownFile,
  isSvgImagePreviewFile,
  resolveWorkspaceRelativeFilePath,
  fileHeaderSubtitle,
} from "./filePath";

describe("fileRoutePathSegments", () => {
  it("round-trips workspace-relative and host paths through the route", () => {
    expect(fileRoutePathSegments("src/main.ts")).toEqual(["src", "main.ts"]);
    expect(fileRoutePathSegments("/tmp/t3-cleanup/report.md").join("/")).toBe(
      "/tmp/t3-cleanup/report.md",
    );
  });
});

describe("links in a Markdown file", () => {
  const guide = { cwd: "/home/me/app", relativePath: "docs/guide.md" };
  const report = { cwd: "/home/me/app", relativePath: "/tmp/report/index.md" };

  it.each([
    [guide, "setup.md", { path: "docs/setup.md" }],
    [guide, "../src/a.ts#L12-L20", { path: "src/a.ts", line: 12 }],
    [guide, "package.json:3", { path: "docs/package.json", line: 3 }],
    [guide, "/CONTRIBUTING.md", { path: "CONTRIBUTING.md" }],
    [guide, "/tmp/report/index.md", { path: "/tmp/report/index.md" }],
    [report, "page%202.md", { path: "/tmp/report/page 2.md" }],
    [report, "/home/me/app/src/a.ts", { path: "src/a.ts" }],
    [guide, "https://example.com/a.md", null],
    [guide, "#install", null],
  ])("in %j, %s names the file %j", (file, href, linked) => {
    expect(linkedFileInMarkdownFile(file, href)).toEqual(linked);
  });

  it("reads a leading slash as the project only in the project's own files", () => {
    expect(hrefInMarkdownFile(guide, "/assets/logo.svg")).toBe("/home/me/app/assets/logo.svg");
    expect(hrefInMarkdownFile(report, "/assets/logo.svg")).toBe("/assets/logo.svg");
  });
});

describe("resolveWorkspaceRelativeFilePath", () => {
  it("keeps normalized workspace-relative paths", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo", "./src/../src/main.ts")).toBe("src/main.ts");
  });

  it("converts absolute paths inside the workspace", () => {
    expect(
      resolveWorkspaceRelativeFilePath("/Users/julius/repo", "/Users/julius/repo/src/main.ts"),
    ).toBe("src/main.ts");
    expect(resolveWorkspaceRelativeFilePath("C:\\repo", "c:\\repo\\src\\main.ts")).toBe(
      "src/main.ts",
    );
  });

  it("rejects paths outside the workspace", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo", "/other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "../other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "/repo/../outside.txt")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath(null, "/repo/main.ts")).toBeNull();
  });
});

describe("file preview types", () => {
  it("identifies SVG images that need web rendering", () => {
    expect(isSvgImagePreviewFile("assets/diagram.svg#icon")).toBe(true);
    expect(isSvgImagePreviewFile("assets/photo.png")).toBe(false);
  });

  it("opens every common Markdown extension with the Markdown preview", () => {
    for (const path of ["README.md", "CHANGELOG.markdown", "notes.MDOWN", "todo.mkd", "a.mdx"]) {
      expect(isMarkdownPreviewFile(path)).toBe(true);
    }
    expect(isMarkdownPreviewFile("notes.txt")).toBe(false);
  });
});

describe("fileHeaderSubtitle", () => {
  it("places a workspace file under its project", () => {
    expect(
      fileHeaderSubtitle("t3code", "apps/mobile/src/features/threads/fileChipMenu.test.ts"),
    ).toBe("t3code · apps/mobile/src/features/threads");
  });

  it("shows only the directory for a host file outside the workspace", () => {
    // It is not under the project, so naming the project there would be a lie.
    expect(fileHeaderSubtitle("t3code", "/tmp/report.md")).toBe("/tmp");
  });

  it("shows only the project for a file at the workspace root", () => {
    expect(fileHeaderSubtitle("t3code", "README.md")).toBe("t3code");
  });
});
