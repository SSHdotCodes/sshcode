import { describe, expect, it } from "vite-plus/test";
import {
  buildFileLinkParentSuffixByPath,
  fileLinkLabel,
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
  storedAttachmentName,
} from "./fileLinks.ts";

it("expands only tied file labels, stopping at the root of shorter paths", () => {
  const paths = [
    "index.ts",
    "src/index.ts",
    "app/src/index.ts",
    "repo/one/app/src/index.ts",
    "repo/two/app/src/index.ts",
    "repo/three/lib/src/index.ts",
    "repo\\three\\lib\\src\\index.ts",
    "repo/single.ts",
    "repo/single.ts",
  ];
  expect([...buildFileLinkParentSuffixByPath(paths)]).toEqual([
    ["src/index.ts", "src"],
    ["app/src/index.ts", "app/src"],
    ["repo/one/app/src/index.ts", "one/app/src"],
    ["repo/two/app/src/index.ts", "two/app/src"],
    ["repo/three/lib/src/index.ts", "lib/src"],
  ]);
});

describe("parseFileUrlHref", () => {
  it.each([
    ["file:///Users/example/project/src/main.ts#L42", "/Users/example/project/src/main.ts", "#L42"],
    [
      "file:///D:/Programme/t3code/OpenInPicker.tsx#L69",
      "D:/Programme/t3code/OpenInPicker.tsx",
      "#L69",
    ],
    ["file://server/share/workspace-image.svg", "\\\\server\\share\\workspace-image.svg", ""],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md", ""],
    // Codex writes its own form for a file on the computer it runs on.
    ["sandbox:/tmp/report/guide.md#L3", "/tmp/report/guide.md", "#L3"],
    ["sandbox:///tmp/my%20report.md", "/tmp/my%20report.md", ""],
  ])("parses %s", (href, path, hash) => {
    expect(parseFileUrlHref(href)).toEqual({ path, hash });
  });

  it("keeps percent-encoding so the caller decodes once", () => {
    expect(parseFileUrlHref("file:///Users/example/project/file%2520name.md")?.path).toBe(
      "/Users/example/project/file%2520name.md",
    );
    expect(parseFileUrlHref("file:///c%3A/Users/x/shot.png")?.path).toBe("/c%3A/Users/x/shot.png");
  });

  it.each([
    "https://example.com/a.ts",
    "file://%",
    "/Users/example/a.ts",
    "sandbox:guide.md",
    "sandbox://example.com/guide.md",
  ])("rejects %s", (href) => {
    expect(parseFileUrlHref(href)).toBeNull();
  });
});

describe("splitFilePathPosition", () => {
  it.each([
    ["src/main.ts", "", { path: "src/main.ts" }],
    ["src/main.ts:12", "", { path: "src/main.ts", line: 12 }],
    ["src/main.ts:12:5", "", { path: "src/main.ts", line: 12, column: 5 }],
    ["src/main.ts", "#L18C2", { path: "src/main.ts", line: 18, column: 2 }],
    ["src/main.ts:3", "#L18C2", { path: "src/main.ts", line: 3 }],
    ["src/main.ts:0", "", { path: "src/main.ts" }],
    ["src/main.ts", "#section", { path: "src/main.ts" }],
    ["src/main.ts:12-20", "", { path: "src/main.ts", line: 12, endLine: 20 }],
    ["src/main.ts:12–20", "", { path: "src/main.ts", line: 12, endLine: 20 }],
    ["src/main.ts:12:3-14:5", "", { path: "src/main.ts", line: 12, column: 3, endLine: 14 }],
    // Compilers write a range within one line this way.
    ["src/main.ts:12:3-15", "", { path: "src/main.ts", line: 12, column: 3 }],
    ["src/main.ts", "#L12-L20", { path: "src/main.ts", line: 12, endLine: 20 }],
    ["src/main.ts", "#L12C3-L20C5", { path: "src/main.ts", line: 12, column: 3, endLine: 20 }],
  ])("splits %s%s", (path, hash, expected) => {
    expect(splitFilePathPosition(path, hash)).toEqual(expected);
  });
});

describe("resolvePathLinkTarget", () => {
  it("resolves relative paths against cwd", () => {
    expect(
      resolvePathLinkTarget(
        "src/components/ThreadTerminalDrawer.tsx:42:7",
        "/Users/example/project",
      ),
    ).toBe("/Users/example/project/src/components/ThreadTerminalDrawer.tsx:42:7");
  });

  it("keeps absolute paths unchanged", () => {
    expect(
      resolvePathLinkTarget("/Users/example/project/src/main.ts:12", "/Users/example/project"),
    ).toBe("/Users/example/project/src/main.ts:12");
  });

  it("keeps Windows absolute paths with forward slashes unchanged", () => {
    expect(
      resolvePathLinkTarget(
        "C:/Users/example/project/src/main.ts:12",
        "C:\\Users\\example\\project",
      ),
    ).toBe("C:/Users/example/project/src/main.ts:12");
  });

  it.each([
    ["C:\\Users\\example\\project", "C:\\Users\\example\\notes.md:3"],
    ["C:/Users/example/project", "C:/Users/example\\notes.md:3"],
  ])("resolves home paths against the Windows cwd %s", (cwd, expected) => {
    expect(resolvePathLinkTarget("~/notes.md:3", cwd)).toBe(expected);
  });

  it("normalizes . and .. segments when resolving relative links", () => {
    expect(resolvePathLinkTarget("../odd/hash#file.txt", "/repo/docs")).toBe(
      "/repo/odd/hash#file.txt",
    );
    expect(resolvePathLinkTarget("./notes.md:14", "/repo/docs")).toBe("/repo/docs/notes.md:14");
    expect(resolvePathLinkTarget("../../outside/note.md", "/var/tmp/repo/docs")).toBe(
      "/var/tmp/outside/note.md",
    );
    expect(resolvePathLinkTarget("../odd/file.txt", "C:\\repo\\docs")).toBe(
      "C:\\repo\\odd\\file.txt",
    );
    expect(resolvePathLinkTarget("../../file.txt", "\\\\server\\share\\docs")).toBe(
      "\\\\server\\share\\file.txt",
    );
    expect(resolvePathLinkTarget("/repo/docs/../odd/file.txt:5", "/repo")).toBe(
      "/repo/odd/file.txt:5",
    );
  });
});

describe("storedAttachmentName", () => {
  const stored =
    "/home/user/data/userdata/attachments/thread-delegated-task-command-3amcp-3a33333333-3333-4333-8333-333333333333-txt.txt";

  it("names a stored attachment as the agent did, never by its random id", () => {
    expect(storedAttachmentName(stored, "script_with_times.txt")).toBe("script_with_times.txt");
    expect(storedAttachmentName(stored, stored)).toBe("attachment.txt");
    expect(storedAttachmentName(stored)).toBe("attachment.txt");
    expect(fileLinkLabel({ path: stored }, new Map(), "the script")).toBe("the script");
  });

  it("leaves other files their own name", () => {
    expect(storedAttachmentName("/repo/attachments/notes.txt", "the notes")).toBeUndefined();
    expect(fileLinkLabel({ path: "/repo/attachments/notes.txt" }, new Map(), "the notes")).toBe(
      "notes.txt",
    );
  });
});
