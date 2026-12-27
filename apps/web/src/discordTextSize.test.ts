// @vitest-environment jsdom
// @effect-diagnostics nodeBuiltinImport:off - Measures the app's own Discord text styles.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const chat = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "components/chat/discordChat.css"),
  "utf8",
);
const shell = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "index.css"), "utf8");

it.each([
  [chat, "& [data-dc-message]", 16],
  [chat, "& .chat-markdown", 16],
  [chat, "& .composer-tiptap", 16],
  [chat, "& [data-approval-decision]", 14],
  [chat, "& [data-dc-typing-indicator]", 14],
  [shell, "@utility dc-chat-title", 16],
  [shell, ".dc-channel-row > span.min-w-0", 16],
  [shell, "@utility dc-member-name", 14],
] as const)("scales $1 with the interface font size", (css, selector, normal) => {
  // Use the declarations without the nesting and Tailwind wrappers, which
  // jsdom does not apply. Resolve relative lengths against each text size.
  const start = css.indexOf(selector + " {");
  expect(start).toBeGreaterThanOrEqual(0);
  const sample = document.body.appendChild(document.createElement("span"));
  const root = document.documentElement.style;
  const original = root.fontSize;
  try {
    sample.style.cssText = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
    for (const size of [16, 20, 24, 32]) {
      root.fontSize = `${size}px`;
      const font = parseFloat(getComputedStyle(sample).fontSize);
      expect(font).toBe((normal * size) / 16);
    }
  } finally {
    sample.remove();
    root.fontSize = original;
  }
});
