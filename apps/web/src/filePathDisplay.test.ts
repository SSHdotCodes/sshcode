import { describe, expect, it } from "vite-plus/test";

import { formatWorkspaceRelativePath } from "./filePathDisplay";

describe("formatWorkspaceRelativePath", () => {
  it("formats absolute workspace paths from the workspace root", () => {
    expect(
      formatWorkspaceRelativePath(
        "C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts:501",
        "C:/Users/mike/dev-stuff/t3code",
      ),
    ).toBe("t3code/apps/web/src/session-logic.ts:501");
  });

  it("prefixes relative paths with the workspace root label", () => {
    expect(
      formatWorkspaceRelativePath(
        "apps/web/src/session-logic.ts:501",
        "C:/Users/mike/dev-stuff/t3code",
      ),
    ).toBe("t3code/apps/web/src/session-logic.ts:501");
  });

  it("keeps paths already rooted at the workspace label stable", () => {
    expect(
      formatWorkspaceRelativePath(
        "t3code/apps/web/src/session-logic.ts:501",
        "C:/Users/mike/dev-stuff/t3code",
      ),
    ).toBe("t3code/apps/web/src/session-logic.ts:501");
  });

  it("preserves columns when present", () => {
    expect(
      formatWorkspaceRelativePath(
        "/C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts:501:9",
        "C:/Users/mike/dev-stuff/t3code",
      ),
    ).toBe("t3code/apps/web/src/session-logic.ts:501:9");
  });

  it("keeps double-slash POSIX paths case-sensitive", () => {
    expect(formatWorkspaceRelativePath("//tmp/project/probe.txt", "//tmp/Project")).toBe(
      "//tmp/project/probe.txt",
    );
  });

  it("does not prepend the workspace label to home-relative or other-drive full paths", () => {
    expect(formatWorkspaceRelativePath("~/notes.md:10", "/work")).toBe("~/notes.md:10");
    expect(formatWorkspaceRelativePath("~/notes.md:10", "/Users/alice/project")).toBe(
      "~/notes.md:10",
    );
    expect(formatWorkspaceRelativePath("C:\\other\\file.ts:4", "/work")).toBe("C:/other/file.ts:4");
    expect(formatWorkspaceRelativePath("D:/other/file.ts", "C:/Users/mike/project")).toBe(
      "D:/other/file.ts",
    );
  });
});
