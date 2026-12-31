import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS } from "./markdownPipeline.ts";
import { settleStreamingMarkdown } from "./streamingMarkdown.ts";

interface Node {
  readonly type: string;
  readonly depth?: number;
  readonly value?: string;
  readonly children?: readonly Node[];
}

const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS);
const parse = (text: string) => processor.runSync(processor.parse(text), text) as Node;

function countNodes(node: Node, counts = new Map<string, number>()) {
  counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
  node.children?.forEach((child) => countNodes(child, counts));
  return counts;
}

const LASTING = ["heading", "list", "listItem", "table", "code", "emphasis", "strong", "delete"];

/** Node types that were on screen and then went away again while `text` arrived. */
function flashes(text: string, settle: (text: string) => string): string[] {
  const seen: string[] = [];
  let previous = new Map<string, number>();
  for (let end = 1; end <= text.length; end++) {
    const counts = countNodes(parse(settle(text.slice(0, end))));
    for (const type of LASTING)
      if ((counts.get(type) ?? 0) < (previous.get(type) ?? 0))
        seen.push(`${type} lost at ${JSON.stringify(text.slice(Math.max(0, end - 20), end))}`);
    previous = counts;
  }
  return seen;
}

const ANSWERS = {
  "a list right after text": "I found two things:\n- one\n- two\n  - nested\n1. first\n2. second",
  "bold, italics and code": "It is **very `fast` now** and *quite* ***good***, ~~not slow~~.",
  "a table with formatting": "Times:\n\n| File | Before |\n|:--|--:|\n| **a** | `1 ms` |\n\nDone.",
  "tasks and rules": "Plan:\n- [ ] open\n- [x] done\n\n---\n\n## Next\n> quoted **text**\n> - item",
  "bold list items": "1. **First** step\n   - *one*\n2. **Second** step",
};

describe("settleStreamingMarkdown", () => {
  it.each(Object.entries(ANSWERS))("shows %s without anything flashing", (_name, text) => {
    expect(flashes(text, (raw) => raw)).not.toEqual([]);
    expect(flashes(text, settleStreamingMarkdown)).toEqual([]);
  });

  it.each(["```", "~~~"])("leaves the last code line alone as %s closes", (mark) => {
    const closed = mark + "txt\n**literal\n" + mark;
    expect(settleStreamingMarkdown(closed)).toBe(closed);
    expect(settleStreamingMarkdown(closed + "\n#")).toBe(closed + "\n");
    expect(settleStreamingMarkdown(closed + "\n**Next")).toBe(closed + "\n**Next**");
  });

  it("never shows a fence as text", () => {
    const text = "Run:\n```bash\npnpm test\n```\n\n````md\n```ts\nx\n```\n````\nEnd.";
    for (let end = 1; end <= text.length; end++) {
      const [, ...blocks] = parse(settleStreamingMarkdown(text.slice(0, end))).children ?? [];
      const types = blocks.map((block) => block.type);
      expect(types).toEqual(["code", "code", "paragraph"].slice(0, types.length));
    }
  });

  it.each([
    ["text:\n-", "text:\n"],
    ["text:\n- ", "text:\n"],
    ["text\n1", "text\n"],
    ["- [ ", ""],
    ["## ", ""],
    ["> ", ""],
    ["see **the", "see **the**"],
    ["see **the ", "see **the**"],
    ["see **the*", "see **the**"],
    ["see **", "see "],
    ["run `pnpm te", "run `pnpm te`"],
    ["run ``a`b`", "run ``a`b``"],
    ["**run `pnpm", "**run `pnpm`**"],
    ["see [the docs](https://exam", "see the docs"],
    ["see [the report](/Users/me/My Project/Q3 new rep", "see the report"],
    ["see [the **new** do", "see the **new** do"],
    ["![chart](/tmp/cha", ""],
    ["noted[^1", "noted"],
    ["| a | b |\n", ""],
    ["| a | b |\n|--|-", ""],
    ["```py", ""],
    ["```py\nx\n``", "```py\nx\n"],
    ["Then:\n\n$$\nx^2 + ", "Then:\n\n"],
    ["more <deta", "more "],
    ["use `<deta", "use `<deta`"],
    ["the [`", "the "],
    ["the [`name` pa", "the `name` pa"],
    ["**two lines\n2", "**two lines**"],
  ])("settles %j", (text, expected) => {
    expect(settleStreamingMarkdown(text)).toBe(expected);
  });

  it.each([
    "2 * 3 is 6",
    "about ~50 to ~60",
    "from $5 to $10",
    "arr[0] and arr[1",
    "the [first](one of those that",
    "window.__state is set",
    "see https://example.com/__a/**b for more",
    "with $a_1 *b* c_2$ and more",
    "every **/*.ts file",
    "snake_case_name",
    "a < b and x <3",
    "| a | b |\n|--|--|\n| 1 | 2",
    "```sh\necho **not bold\n",
    "```sh\necho $$\n```\n\ntext with [a](b) link",
    "1. done",
  ])("leaves %j as it is", (text) => {
    expect(settleStreamingMarkdown(text)).toBe(text);
  });

  it("does not hide text that only looks unfinished", () => {
    const math = `$$\n${"x + ".repeat(600)}`;
    expect(settleStreamingMarkdown(math)).toContain("x + x");
    const loose = `*note: ${"words ".repeat(60)}`;
    expect(settleStreamingMarkdown(loose)).toBe(loose);

    const longWord = "a".repeat(2_500);
    expect(settleStreamingMarkdown(`![alt](${longWord}`)).toContain(longWord);
    expect(settleStreamingMarkdown(`[^${longWord}`)).toContain(longWord);
    expect(settleStreamingMarkdown(`<div ${longWord}`)).toContain(longWord);
    expect(settleStreamingMarkdown(`| ${longWord}`)).toContain(longWord);
    expect(settleStreamingMarkdown(`\`\`\`${longWord}`)).toContain(longWord);
    expect(settleStreamingMarkdown("*".repeat(2_500)).length).toBeGreaterThan(0);
    expect(settleStreamingMarkdown("`".repeat(2_500)).length).toBeGreaterThan(0);
  });

  it("stays linear and bounded on large adversarial inputs of brackets, backticks, dollars, stars, and tags", () => {
    const adversarial: Array<[string, string]> = [
      ["19KB brackets", "[".repeat(19_000)],
      ["19KB nested links", "[a]((".repeat(3_166)],
      ["200KB + 19KB brackets", `${"a\n\n".repeat(66_000)}${"[".repeat(19_000)}`],
      ["200KB backticks", "`".repeat(200_000)],
      ["200KB dollars", "$".repeat(200_000)],
      ["200KB stars", "*".repeat(200_000)],
      ["19KB star-underscore", "*a_".repeat(6_333)],
      ["19KB unclosed bold", "**a ".repeat(4_750)],
      ["200KB open tag with spaces", `<a${" ".repeat(200_000)}>`],
      ["200KB short lines", "a\n".repeat(100_000)],
    ];

    for (const [label, input] of adversarial) {
      const start = performance.now();
      const settled = settleStreamingMarkdown(input);
      const elapsedMs = performance.now() - start;
      expect(settled.length, `${label} should not hide the whole input`).toBeGreaterThan(0);
      expect(
        settled.length,
        `${label} should not append runaway closing marks`,
      ).toBeLessThanOrEqual(input.length + 16);
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(250);
    }
  });
});
