// @effect-diagnostics nodeBuiltinImport:off - Compiles the app's real stylesheet.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { compile } from "tailwindcss";
import { expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);

it("red text takes the readable red, while red fills and borders keep theirs", async () => {
  const styles = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "index.css"), "utf8");
  const { build } = await compile(styles, {
    loadStylesheet: async () => {
      const path = require.resolve("tailwindcss/index.css");
      return { path, base: NodePath.dirname(path), content: NodeFS.readFileSync(path, "utf8") };
    },
  });
  const css = build(["text-destructive", "bg-destructive", "border-destructive"]);
  expect(css).toMatch(/\.text-destructive \{\s*color: var\(--destructive-foreground\);/);
  expect(css).toMatch(/\.bg-destructive \{\s*background-color: var\(--destructive\);/);
  expect(css).toMatch(/\.border-destructive \{\s*border-color: var\(--destructive\);/);
});
