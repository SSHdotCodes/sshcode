// @vitest-environment jsdom
// @effect-diagnostics nodeBuiltinImport:off - Exercise the canvas stylesheet together with React Flow's.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import { expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const flow = NodeFS.readFileSync(require.resolve("@xyflow/react/dist/base.css"), "utf8");
const canvas = NodeFS.readFileSync(require.resolve("./workflows.module.css"), "utf8");

it("keeps the connection dot under the pointer when it grows on hover", () => {
  const styles = document.createElement("style");
  // Force the hover state without a pointer in jsdom.
  styles.textContent = flow + canvas.replaceAll(":hover", ".hovered");
  const host = document.createElement("div");
  host.className = "canvas";
  document.head.append(styles);
  document.body.append(host);
  try {
    for (const edge of ["top", "right", "bottom", "left"]) {
      const dot = host.appendChild(document.createElement("div"));
      dot.className = `react-flow__handle react-flow__handle-${edge} handle`;
      // React Flow centers each dot with a translation specific to that edge.
      const translation = () => getComputedStyle(dot).transform.match(/translate\([^)]+\)/)?.[0];
      const before = translation();
      expect(before).toBeDefined();
      dot.classList.add("hovered");
      expect(translation(), edge).toBe(before);
    }
  } finally {
    styles.remove();
    host.remove();
  }
});
