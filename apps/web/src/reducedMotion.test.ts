// @effect-diagnostics nodeBuiltinImport:off - Compiles the app's real stylesheet.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { compile } from "tailwindcss";
import { expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const MOTION_ALLOWED = "@media (prefers-reduced-motion: no-preference) {";

/** What is left of the stylesheet for a person who asked for less motion. */
function withReducedMotion(css: string): string {
  let rest = "";
  for (let from = 0; ;) {
    const start = css.indexOf(MOTION_ALLOWED, from);
    if (start === -1) return rest + css.slice(from);
    rest += css.slice(from, start);
    let depth = 1;
    from = start + MOTION_ALLOWED.length;
    for (; depth > 0; from += 1) depth += css[from] === "{" ? 1 : css[from] === "}" ? -1 : 0;
  }
}

it("status dots hold still with reduced motion, whichever place shows them", async () => {
  const styles = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "index.css"), "utf8");
  const { build } = await compile(styles, {
    loadStylesheet: async () => {
      const path = require.resolve("tailwindcss/index.css");
      return { path, base: NodePath.dirname(path), content: NodeFS.readFileSync(path, "utf8") };
    },
  });
  const css = build(["animate-status-pulse", "animate-status-ping"]);
  for (const name of ["status-pulse", "status-ping"]) {
    expect(css).toContain(`@keyframes ${name} {`);
    expect(css).toContain(`animation: ${name} `);
    expect(withReducedMotion(css)).not.toContain(`animation: ${name} `);
  }
});
