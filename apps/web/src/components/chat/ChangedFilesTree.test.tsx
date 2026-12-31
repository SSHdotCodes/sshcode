import { RunId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ChangedFilesTree } from "./ChangedFilesTree";

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));

describe("ChangedFilesTree", () => {
  it("renders a branch point after a compacted prefix collapsed when collapse-all is active", () => {
    const markup = renderToStaticMarkup(
      <ChangedFilesTree
        runId={RunId.make("turn-1")}
        files={[
          {
            path: "apps/server/src/git/Layers/GitCore.ts",
            kind: "modified",
            additions: 4,
            deletions: 3,
          },
          {
            path: "apps/server/src/provider/Layers/CodexAdapter.ts",
            kind: "modified",
            additions: 7,
            deletions: 2,
          },
        ]}
        allDirectoriesExpanded={false}
        resolvedTheme="light"
        onOpenTurnDiff={() => {}}
      />,
    );

    expect(markup).toContain("apps/server/src");
    for (const label of ["git", "provider", "GitCore.ts", "CodexAdapter.ts"]) {
      expect(markup).not.toContain(label);
    }
  });

  it("renders a branch point after a compacted prefix expanded when expand-all is active", () => {
    const markup = renderToStaticMarkup(
      <ChangedFilesTree
        runId={RunId.make("turn-1")}
        files={[
          {
            path: "apps/server/src/git/Layers/GitCore.ts",
            kind: "modified",
            additions: 4,
            deletions: 3,
          },
          {
            path: "apps/server/src/provider/Layers/CodexAdapter.ts",
            kind: "modified",
            additions: 7,
            deletions: 2,
          },
        ]}
        allDirectoriesExpanded
        resolvedTheme="light"
        onOpenTurnDiff={() => {}}
      />,
    );

    for (const label of [
      "apps/server/src",
      "git/Layers",
      "provider/Layers",
      "GitCore.ts",
      "CodexAdapter.ts",
    ]) {
      expect(markup).toContain(label);
    }
  });
});
