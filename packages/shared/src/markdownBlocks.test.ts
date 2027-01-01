import { expect, it } from "vite-plus/test";
import { splitReport } from "./markdownBlocks.ts";

it("keeps the first page small when headings or code fences follow prose without blank lines", () => {
  const text = (
    "## Data\n" +
    "A short explanation. ".repeat(42) +
    "\n```js\nconst pattern = /[^a]/;\n\n// Example\n```\n"
  ).repeat(150);
  const parts = splitReport(text);
  expect(parts.join("")).toBe(text);
  expect(Math.max(...parts.map((part) => part.length))).toBeLessThan(2000);
  for (const part of parts) expect((part.match(/```/g)?.length ?? 0) % 2).toBe(0);
});

it("keeps references with their definitions when they need the rest of the document", () => {
  const text =
    "See [the report][link].\n\n" + "A paragraph.\n\n".repeat(200) + "[link]: https://example.test";
  expect(splitReport(text)).toEqual([text]);
});

it.each([
  ["opens on a list line", "- ```js\n  one();\n  ```"],
  ["opens on a numbered line", "1. ```\n   one()\n   ```"],
  ["is left open at the end of a list", "- Run\n  ```sh\n  one"],
  ["stands in a list below its text", "1. Run\n   ```sh\n   one\n\n   # two\n   ```"],
])("never cuts inside a code block after a fence that %s", (_, list) => {
  const code = "```\n" + "make all\n".repeat(120) + "\n# Not a heading\n\nmake test\n```\n\n";
  const text = (list + "\n\n" + code + "Done. ".repeat(160) + "\n\n").repeat(3);
  const parts = splitReport(text);
  expect(parts.join("")).toBe(text);
  expect(parts.length).toBeGreaterThan(3);
  for (const part of parts) expect(part).not.toMatch(/^(?:# Not|make test)/);
});

it("leaves the lines of an HTML block together", () => {
  const html = "<div>\n" + "Some words. ".repeat(80) + "\n# Not a heading\n</div>\n\n";
  for (const part of splitReport(html.repeat(4))) expect(part).toMatch(/^<div>/);
});

it("keeps a shortened path pointing at its file when the full path is in an earlier section", () => {
  const text =
    "Changed `/Users/me/app/src/a.ts`.\n\n" + "A sentence. ".repeat(160) + "\n\nAnd `…/b.ts`.";
  const parts = splitReport(text);
  expect(parts.length).toBe(2);
  expect(parts[1]).toBe("And `/Users/me/app/src/b.ts`.");
});
