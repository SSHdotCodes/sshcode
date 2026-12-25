import { describe, expect, it } from "vite-plus/test";

import {
  composerMenuHighlightToKeep,
  resolveComposerMenuActiveItemId,
} from "./composerMenuHighlight";

describe("resolveComposerMenuActiveItemId", () => {
  const items = [{ id: "top" }, { id: "second" }, { id: "third" }] as const;

  it("defaults to the first item when nothing is highlighted", () => {
    expect(
      resolveComposerMenuActiveItemId({
        items,
        highlightedItemId: null,
        currentSearchKey: "skill:u",
        highlightedSearchKey: null,
      }),
    ).toBe("top");
  });

  it("preserves the highlighted item within the same query", () => {
    expect(
      resolveComposerMenuActiveItemId({
        items,
        highlightedItemId: "second",
        currentSearchKey: "skill:u",
        highlightedSearchKey: "skill:u",
      }),
    ).toBe("second");
  });

  it("resets to the top result when the query changes", () => {
    expect(
      resolveComposerMenuActiveItemId({
        items,
        highlightedItemId: "second",
        currentSearchKey: "skill:ui",
        highlightedSearchKey: "skill:u",
      }),
    ).toBe("top");
  });

  it("falls back to the first item when the highlighted item disappears", () => {
    expect(
      resolveComposerMenuActiveItemId({
        items,
        highlightedItemId: "missing",
        currentSearchKey: "skill:ui",
        highlightedSearchKey: "skill:ui",
      }),
    ).toBe("top");
  });

  it("clears the active result while async results are empty and resolves against restored results", () => {
    const search = {
      highlightedItemId: "second",
      currentSearchKey: "path:src",
      highlightedSearchKey: "path:src",
    };
    const cleared = resolveComposerMenuActiveItemId({ ...search, items: [] });
    expect(cleared).toBeNull();
    expect(
      resolveComposerMenuActiveItemId({
        ...search,
        highlightedItemId: cleared,
        items: [{ id: "new-result" }, { id: "second" }],
      }),
    ).toBe("new-result");
  });
});

describe("composerMenuHighlightToKeep", () => {
  const typed = { currentSearchKey: "path:server", highlightedSearchKey: "path:ser" };
  const oldMatches = [{ id: "serverRuntimeStartup.ts" }, { id: "server.ts" }];
  const newMatches = [{ id: "server.ts" }, { id: "serverRuntimeStartup.ts" }];

  it("highlights the new top match, not the one that led the list before", () => {
    const whileSearching = composerMenuHighlightToKeep({
      ...typed,
      items: oldMatches,
      highlightedItemId: "serverRuntimeStartup.ts",
      showsOldMatches: true,
    });
    expect(whileSearching).toBeNull();
    expect(
      composerMenuHighlightToKeep({
        ...typed,
        items: newMatches,
        highlightedItemId: "serverRuntimeStartup.ts",
        showsOldMatches: false,
      }),
    ).toEqual({ itemId: "server.ts", searchKey: "path:server" });
  });

  it("keeps a row the user moved to while the search was still running", () => {
    expect(
      composerMenuHighlightToKeep({
        items: oldMatches,
        highlightedItemId: "server.ts",
        currentSearchKey: "path:server",
        highlightedSearchKey: "path:server",
        showsOldMatches: true,
      }),
    ).toEqual({ itemId: "server.ts", searchKey: "path:server" });
  });
});
