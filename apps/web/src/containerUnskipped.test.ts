// @effect-diagnostics nodeBuiltinImport:off - Compiles the app's real stylesheet.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { compile } from "tailwindcss";
import { expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);

it("compiles container-unskipped to keep size containers out of Chromium style skipping", async () => {
  const styles = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "index.css"), "utf8");
  const { build } = await compile(styles, {
    loadStylesheet: async () => {
      const path = require.resolve("tailwindcss/index.css");
      return { path, base: NodePath.dirname(path), content: NodeFS.readFileSync(path, "utf8") };
    },
  });
  const css = build(["container-unskipped"]);
  expect(css).toContain("scroll-marker-group: after;");
  expect(css).toContain("::scroll-marker-group");
  expect(css).toContain("display: none;");
});

it("marks size containers used inside content-visibility:auto rows as container-unskipped", () => {
  const readComponent = (relativePath: string) =>
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "components", relativePath), "utf8");

  expect(readComponent("ProjectFavicon.tsx")).toContain(
    "[container-type:size] container-unskipped",
  );
  expect(readComponent("pullRequest/PullRequestRow.tsx")).toContain(
    "@container/pr-row-meta container-unskipped",
  );
  expect(readComponent("Sidebar.tsx")).toContain("@container container-unskipped");
});
