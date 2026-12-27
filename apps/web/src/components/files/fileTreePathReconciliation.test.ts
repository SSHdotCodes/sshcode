import { FileTree } from "@pierre/trees";
import { describe, expect, it } from "vite-plus/test";

import { buildFileTreePathUpdates, updateFileTreePaths } from "./fileTreePathReconciliation";

describe("buildFileTreePathUpdates", () => {
  it("updates only paths that changed", () => {
    expect(
      buildFileTreePathUpdates(
        ["src/", "src/kept.ts", "src/removed.ts"],
        ["src/", "src/kept.ts", "src/added.ts"],
      ),
    ).toEqual([
      { type: "remove", path: "src/removed.ts" },
      { type: "add", path: "src/added.ts" },
    ]);
  });

  it("removes a missing subtree with one recursive update", () => {
    expect(
      buildFileTreePathUpdates(
        ["src/", "src/feature/", "src/feature/index.ts", "src/kept.ts"],
        ["src/", "src/kept.ts"],
      ),
    ).toEqual([{ type: "remove", path: "src/feature/", recursive: true }]);
  });

  it("does nothing when a refresh returns the same tree", () => {
    const paths = ["src/", "src/index.ts"];
    expect(buildFileTreePathUpdates(paths, [...paths])).toEqual([]);
  });
});

it("keeps the file marked with the arrows when more matches arrive", () => {
  const paths = ["src/a.ts", "src/b.ts"];
  const more = [...paths, "src/another.ts"];
  const model = new FileTree({ paths, fileTreeSearchMode: "hide-non-matches" });
  try {
    model.setSearch(".ts");
    model.focusNextSearchMatch();
    expect(model.getFocusedPath()).toBe("src/b.ts");
    updateFileTreePaths(model, paths, more);
    expect(model.getFocusedPath()).toBe("src/b.ts");
    updateFileTreePaths(model, more, ["src/a.ts"]);
    expect(model.getFocusedPath()).toBe("src/a.ts");
  } finally {
    model.cleanUp();
  }
});
