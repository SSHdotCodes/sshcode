import { describe, expect, it } from "vite-plus/test";

import { classifyMarkdownImageSource, markdownImageSourceFragment } from "./markdownImages.js";

describe("classifyMarkdownImageSource", () => {
  it.each([
    "https://example.com/image.png",
    "HTTP://example.com/image.png",
    "data:image/png;base64,AAAA",
    "blob:https://app.t3.codes/image-id",
    "//cdn.example.com/image.png",
    "//localhost:3000/image.png",
    "//localhost/image.png",
  ])("keeps %s directly loadable", (uri) => {
    expect(classifyMarkdownImageSource(uri, "/workspace/project")).toEqual({
      _tag: "Direct",
      uri,
    });
  });

  it.each([
    ["images/result.png", "/workspace/project", "/workspace/project/images/result.png"],
    ["./images/result.png", "/workspace/project", "/workspace/project/./images/result.png"],
    [
      "images/result.png",
      "C:\\Users\\dara\\project",
      "C:\\Users\\dara\\project\\images\\result.png",
    ],
    [
      "images\\result.png",
      "C:\\Users\\dara\\project",
      "C:\\Users\\dara\\project\\images\\result.png",
    ],
    ["/workspace/project/image.png", null, "/workspace/project/image.png"],
    // An agent's doubled slash is still a path on the host, not a host named "Users".
    ["//Users/dara/project/docs/lensed.png", null, "/Users/dara/project/docs/lensed.png"],
    ["//home/dara/image.png", null, "/home/dara/image.png"],
    ["/C:/Users/dara/project/image.png", null, "C:/Users/dara/project/image.png"],
    ["C:/Users/dara/project/image.png", null, "C:/Users/dara/project/image.png"],
    ["\\\\server\\share\\image.png", null, "\\\\server\\share\\image.png"],
    ["file:///workspace/project/image%20one.png", null, "/workspace/project/image one.png"],
    ["file:///C:/Users/dara/project/image.png", null, "C:/Users/dara/project/image.png"],
    ["file://localhost/C:/Users/dara/project/image.png", null, "C:/Users/dara/project/image.png"],
    ["file://server/share/image.png", null, "\\\\server\\share\\image.png"],
    // A # or ? belongs to the file's name when nothing before it names a picture.
    ["</out/Chart #2 (what%3F).png>", null, "/out/Chart #2 (what?).png"],
    ["charts/Who?.png", "/workspace/project", "/workspace/project/charts/Who?.png"],
    ["/out/icons.svg#logo", null, "/out/icons.svg"],
    ["/out/icons.svg?version=2#logo.png", null, "/out/icons.svg"],
  ])("maps %s to a workspace file", (source, workspaceRoot, path) => {
    // Only a path resolved against the workspace is marked relative.
    expect(classifyMarkdownImageSource(source, workspaceRoot)).toEqual({
      _tag: "WorkspaceFile",
      path,
      ...(workspaceRoot === null ? {} : { relative: true }),
    });
  });

  it("asks for a picture beside a file outside the chat's folder as any other file there", () => {
    const image = (folder: string) =>
      classifyMarkdownImageSource("charts/a.png", folder, "/workspace/project");
    expect(image("/tmp/report")).toEqual({
      _tag: "WorkspaceFile",
      path: "/tmp/report/charts/a.png",
    });
    expect(image("/workspace/project/docs")).toEqual({
      _tag: "WorkspaceFile",
      path: "/workspace/project/docs/charts/a.png",
      relative: true,
    });
  });

  it.each([
    null,
    "",
    "#image",
    "?image=1",
    "image.png",
    "~/image.png",
    "javascript:alert(1)",
    "ftp://example.com/image.png",
    "content://media/image/1",
    "custom:image.png",
    "file://%",
  ])("blocks unsupported or unresolved source %s", (source) => {
    expect(classifyMarkdownImageSource(source)).toEqual({ _tag: "Blocked" });
  });
});

describe("markdownImageSourceFragment", () => {
  it.each([
    ["<icons.svg?version=2#logo>", "#logo"],
    ["icons.svg?version=2", ""],
    ["</out/Chart #2.png>", ""],
  ])("extracts %s as %s", (source, fragment) => {
    expect(markdownImageSourceFragment(source)).toBe(fragment);
  });
});
