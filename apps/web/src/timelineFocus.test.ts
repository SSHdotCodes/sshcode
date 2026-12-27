/** @vitest-environment jsdom */
// @effect-diagnostics nodeBuiltinImport:off - Reads the app's real stylesheet.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

it.each(["true", "false"])(
  "keeps keyboard focus clear of the composer and title fade (embers %s)",
  (embers) => {
    // Only the plain CSS rules apply here. jsdom cannot load Tailwind directives.
    const css = new CSSStyleSheet();
    css.replaceSync(NodeFS.readFileSync(NodePath.join(import.meta.dirname, "index.css"), "utf8"));
    const sheet = document.createElement("style");
    sheet.textContent = Array.from(css.cssRules)
      .filter((rule) => rule instanceof CSSStyleRule)
      .map((rule) => rule.cssText)
      .join("\n");
    const canvas = document.createElement("div");
    canvas.setAttribute("data-chat-canvas", "");
    canvas.innerHTML = `<div data-chat-embers="${embers}">
    <div data-assistant-citation-viewport>
      <div class="messages-timeline-scroll topbar-scroll-fade"></div>
    </div>
  </div>`;
    document.head.append(sheet);
    document.body.append(canvas);
    try {
      const list = canvas.querySelector(".messages-timeline-scroll")!;
      const style = getComputedStyle(list);
      expect(style.scrollPaddingTop).toContain("var(--workspace-titlebar-scroll-fade-height");
      expect(style.scrollPaddingBottom).toContain("var(--chat-composer-floor");
      expect(Boolean(style.getPropertyValue("--chat-floor-fade"))).toBe(embers === "true");
    } finally {
      canvas.remove();
      sheet.remove();
    }
  },
);
