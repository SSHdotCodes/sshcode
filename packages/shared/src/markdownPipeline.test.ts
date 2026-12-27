import { expect, it } from "vite-plus/test";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { CHAT_MARKDOWN_REHYPE_PLUGINS, CHAT_MARKDOWN_REMARK_PLUGINS } from "./markdownPipeline.ts";

it("preserves in-app thread links through the shared Markdown sanitizer", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(
    processor.parse(
      '[Open thread](t3-thread://v1/environment/thread)\n\n<a href="javascript:alert(1)">Unsafe</a>',
    ),
  );
  expect(tree.children[0]).toMatchObject({
    tagName: "p",
    children: [
      {
        tagName: "a",
        properties: { href: "t3-thread://v1/environment/thread" },
        children: [{ type: "text", value: "Open thread" }],
      },
    ],
  });
  expect(JSON.stringify(tree)).not.toContain("javascript:");
});

it("keeps the links and pictures Codex writes for files on its own computer", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const html = JSON.stringify(
    processor.runSync(
      processor.parse("[guide](sandbox:/tmp/x/guide.md) ![chart](sandbox:/tmp/x/chart.png)"),
    ),
  );
  expect(html).toContain('"href":"sandbox:/tmp/x/guide.md"');
  expect(html).toContain('"src":"sandbox:/tmp/x/chart.png"');
});

it("keeps the link to a file beside the text that names its line", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const html = (markdown: string) => JSON.stringify(processor.runSync(processor.parse(markdown)));
  for (const [href, kept] of [
    ["package.json:3", "./package.json:3"],
    ["README.md:12:4", "./README.md:12:4"],
    ["Makefile:7", "./Makefile:7"],
    [".gitignore:3", "./.gitignore:3"],
    ["a.ts:3-9", "./a.ts:3-9"],
    ["src/a.ts:3", "src/a.ts:3"],
  ]) {
    expect(html(`[it](${href})`)).toContain(`"href":"${kept}"`);
    expect(html(`[it][1]\n\n[1]: ${href}`)).toContain(`"href":"${kept}"`);
  }
  // These are other programs' addresses, a computer or a word, not files.
  for (const href of ["tel:12345", "example.com:8080", "localhost:3000", "error:1", ".:1"])
    expect(html(`[it](${href})`)).not.toContain('"href"');
});

it("strikes through only double-tilde text in chat", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const html = (markdown: string) => JSON.stringify(processor.runSync(processor.parse(markdown)));
  expect(html("About ~$10/month, or ~$25 with ~/repo")).not.toContain('"del"');
  expect(html("Plan ~~cancelled~~ moved")).toContain('"del"');
});
it("keeps backslashes that CommonMark would read as escapes in prose Windows paths", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  type Node = { type: string; value?: string; tagName?: string; children?: Node[] };
  const text = (node: Node): string =>
    node.type === "text"
      ? (node.value ?? "")
      : node.tagName === "code"
        ? `<code>${(node.children ?? []).map(text).join("")}</code>`
        : (node.children ?? []).map(text).join("");
  const render = (markdown: string) => text(processor.runSync(processor.parse(markdown)) as Node);

  expect(
    render(String.raw`Saved to C:\Users\me\.t3\_build and (C:\.scratch) and C:/work\.config.`),
  ).toBe(String.raw`Saved to C:\Users\me\.t3\_build and (C:\.scratch) and C:/work\.config.`);
  // Paths render as written, so one an agent already escaped keeps its doubled backslashes.
  expect(render(String.raw`Escaped C:\\Users\\me`)).toBe(String.raw`Escaped C:\\Users\\me`);
  expect(render(String.raw`See C:\x and \*this\* and Note:\*that\*.`)).toBe(
    String.raw`See C:\x and *this* and Note:*that*.`,
  );
  expect(render(String.raw`${"`"}C:\me\.t3${"`"} and C:\me\.t3`)).toBe(
    String.raw`<code>C:\me\.t3</code> and C:\me\.t3`,
  );
});

it("turns URL-shaped inline code into a link without tagging it as a file", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const tree = processor.runSync(processor.parse("Posted `x.com/bot/status/1` and `origin/main`"));
  expect(tree.children[0]).toMatchObject({
    tagName: "p",
    children: [
      { type: "text", value: "Posted " },
      {
        tagName: "a",
        properties: { href: "https://x.com/bot/status/1" },
        children: [
          { tagName: "code", properties: {}, children: [{ value: "x.com/bot/status/1" }] },
        ],
      },
      { type: "text", value: " and " },
      { tagName: "code", properties: { dataInlineCode: "" } },
    ],
  });
});

it("reads bold and italics beside Chinese, Japanese and Korean letters without spaces", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const marked = (markdown: string) => {
    const found: string[] = [];
    const visit = (node: { tagName?: string; value?: string; children?: unknown[] }): string => {
      const text =
        node.value ?? (node.children ?? []).map((child) => visit(child as never)).join("");
      if (node.tagName === "strong" || node.tagName === "em") found.push(`${node.tagName}:${text}`);
      return text;
    };
    visit(processor.runSync(processor.parse(markdown)) as never);
    return found;
  };
  expect(marked("これは**「重要」**です。")).toEqual(["strong:「重要」"]);
  expect(marked("中文**注意：**這是*（斜體）*中文")).toEqual(["strong:注意：", "em:（斜體）"]);
  expect(marked('한국어 **"강조"**를 씁니다')).toEqual(['strong:"강조"']);
  // Spaces inside the marks and text in other scripts keep CommonMark's reading.
  expect(marked("中文** 注意：**這是")).toEqual([]);
  expect(marked("重要**　「注意」**　です")).toEqual([]);
  expect(marked('2 * 3 * 4, a**"foo"**b, **a:**b')).toEqual([]);
});

it("ends a bare web address at quotes, dashes and full-width marks", () => {
  const processor = unified()
    .use(remarkParse)
    .use(CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
  const links = (markdown: string) => {
    const found: string[] = [];
    let text = "";
    const visit = (node: { properties?: object; value?: string; children?: unknown[] }) => {
      const href = (node.properties as { href?: string } | undefined)?.href;
      if (href !== undefined) found.push(href);
      text += node.value ?? "";
      node.children?.forEach((child) => visit(child as never));
    };
    visit(processor.runSync(processor.parse(markdown)) as never);
    return { found, text };
  };
  for (const [markdown, ...addresses] of [
    ["„https://e.com/y“ and “https://e.com/x.”", "https://e.com/y", "https://e.com/x"],
    ["«https://e.com/z» — https://e.com/a—next", "https://e.com/z", "https://e.com/a"],
    ["https://e.com/c’s page, https://e.com/b…", "https://e.com/c", "https://e.com/b"],
    ["https://e.com/a→https://e.com/b", "https://e.com/a", "https://e.com/b"],
    [
      "打开http://localhost:3000，然后（见https://e.com/a）。",
      "http://localhost:3000",
      "https://e.com/a",
    ],
    ["http://localhost:3000を開く", "http://localhost:3000"],
    ["看【www.example.com/a】", "http://www.example.com/a"],
    ["افتح https://e.com/a، ثم https://e.com/b؟", "https://e.com/a", "https://e.com/b"],
    // Letters and marks that addresses do hold stay in them.
    ["https://de.wikipedia.org/wiki/Käse", "https://de.wikipedia.org/wiki/K%C3%A4se"],
    [
      "https://fr.wikipedia.org/wiki/L’Équipe",
      "https://fr.wikipedia.org/wiki/L%E2%80%99%C3%89quipe",
    ],
    ["https://ja.wikipedia.org/wiki/東京", "https://ja.wikipedia.org/wiki/%E6%9D%B1%E4%BA%AC"],
    ["https://e.com/a–b_(c)", "https://e.com/a%E2%80%93b_(c)"],
    // A written link keeps the address it was given.
    [
      "[x](https://e.com/a—b) <https://e.com/c—d>",
      "https://e.com/a%E2%80%94b",
      "https://e.com/c%E2%80%94d",
    ],
  ] as const) {
    const { found, text } = links(markdown);
    expect(found, markdown).toEqual(addresses);
    if (!/[<[]/.test(markdown)) expect(text).toBe(markdown);
  }
});

it("renders a long list of addresses separated by arrows without overflowing the stack", () => {
  const urls = Array.from({ length: 6000 }, (_, index) => `https://example.org/${index}`);
  const processor = unified().use(remarkParse).use(CHAT_MARKDOWN_REMARK_PLUGINS).use(remarkRehype);
  const tree = processor.runSync(processor.parse(urls.join("→")));
  const paragraph = tree.children[0];
  expect(
    paragraph?.type === "element" &&
      paragraph.children.flatMap((part) => (part.type === "element" ? [part.properties.href] : [])),
  ).toEqual(urls);
});
