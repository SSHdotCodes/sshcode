// @effect-diagnostics nodeBuiltinImport:off -- Check the Markdown and its local links on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { SETTINGS_SECTION_LABELS } from "./components/settings/settingsSearch";

const directory = NodePath.resolve(import.meta.dirname, "../../../docs/user");
const pages = NodeFS.readdirSync(directory)
  .filter((file) => file.endsWith(".md"))
  .map((file) => ({ file, text: NodeFS.readFileSync(NodePath.join(directory, file), "utf8") }));

it("links to files that exist in the checkout", () => {
  const missing = [];
  for (const { file, text } of pages) {
    for (const [, href] of text.matchAll(/(?:\]\(|^\[[^\]]+\]:\s*)([^\s)#?]+)/gm)) {
      if (!href || /^(?:[a-z]+:|\/\/)/i.test(href)) continue;
      const target = NodePath.resolve(directory, decodeURIComponent(href));
      if (!NodeFS.existsSync(target)) missing.push(`${file}: ${href}`);
    }
  }
  expect(missing).toEqual([]);
});

it("starts Settings paths with a web, desktop or mobile page", () => {
  const pagesByName = new Set(Object.values(SETTINGS_SECTION_LABELS));
  // The phone has its own index and some pages unique to it. Read the labels
  // without pulling the native client into the web build.
  const mobile = NodeFS.readFileSync(
    NodePath.resolve(
      import.meta.dirname,
      "../../mobile/src/features/settings/settingsIndex.logic.ts",
    ),
    "utf8",
  );
  const mobilePages = new Set(Array.from(mobile.matchAll(/\blabel: "([^"]+)"/g), (m) => m[1]));
  const missing = [];
  for (const { file, text } of pages) {
    for (const paragraph of text.split(/\n\s*\n/)) {
      const mobilePath = /\b(mobile|phone|iPhone|iPad|Android|iOS)\b/i.test(paragraph);
      for (const [, name] of paragraph.matchAll(/\*\*Settings\s*[→›>]\s*([^*→›>]+)/g)) {
        const page = name!.trim().replace(/\s+/g, " ");
        if (!pagesByName.has(page) && !(mobilePath && mobilePages.has(page))) {
          missing.push(`${file}: ${page}`);
        }
      }
    }
  }
  expect(missing).toEqual([]);
});
