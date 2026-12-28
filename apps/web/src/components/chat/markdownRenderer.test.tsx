import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
} from "@t3tools/shared/markdownPipeline";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { describe, expect, it } from "vite-plus/test";

import { createMarkdownRenderer } from "./markdownRenderer";

// Visible in the markup, so every URL attribute must pass through it.
const urlTransform = (url: string) => `${url}#seen`;

describe("createMarkdownRenderer", () => {
  const render = createMarkdownRenderer({
    remarkPlugins: CHAT_MARKDOWN_REMARK_PLUGINS,
    rehypePlugins: CHAT_MARKDOWN_REHYPE_PLUGINS,
    components: {},
    urlTransform,
  });

  it.each([
    '# Title\n\nText with `code`, **bold**, [a link](https://example.com "t") and https://bare.example.com.',
    "![shot](./shot.png) and [file](file:///C:/repo/a.ts) and [bad](javascript:alert(1))",
    "<details><summary>More</summary>\n\nHidden <b>bold</b> <script>x()</script>\n\n</details>",
    "| a | b |\n| - | - |\n| <br> | [x](#frag) |\n\n- [ ] task\n- [x] done",
    '```ts title="a.ts"\nconst a = 1;\n```\n\n> [!WARNING]\n> careful <a>bare</a>',
    "Footnote[^1] and ~~strike~~\n\n[^1]: the note",
  ])("renders what react-markdown renders: %j", (source) => {
    const expected = renderToStaticMarkup(
      <ReactMarkdown
        remarkPlugins={CHAT_MARKDOWN_REMARK_PLUGINS}
        rehypePlugins={CHAT_MARKDOWN_REHYPE_PLUGINS}
        urlTransform={urlTransform}
      >
        {source}
      </ReactMarkdown>,
    );
    const element = render(source);
    expect(renderToStaticMarkup(element)).toBe(expected);
    render.remember(source, element);
    expect(render(source)).toBe(element);
  });

  it.each([
    ["<svg><template></template></svg>\n\nafter", "<svg><template></template></svg>"],
    ["before <svg><template></template></svg> after", "before <svg>"],
  ])("shows HTML its parser fails on as written: %j", (source, shown) => {
    const markup = renderToStaticMarkup(render(source));
    expect(markup).toContain(shown.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
    expect(markup).toContain("after");
  });

  it("keeps cached messages when one far larger than the cache is rendered", () => {
    const element = render("Kept *message*");
    render.remember("Kept *message*", element);
    const large = "x".repeat(600_000);
    render.remember(large, render(large));
    expect(render("Kept *message*")).toBe(element);
  });

  it("reuses a long code answer after remount, but still evicts it under memory pressure", () => {
    const code = "~~~ts\n" + "const answer = 42; ".repeat(10).concat("\n").repeat(5_000) + "\n~~~";
    const first = "First example\n\n" + code;
    const element = render(first);
    render.remember(first, element);
    expect(render(first) === element).toBe(true);

    for (const title of ["Second", "Third"]) {
      const source = title + " example\n\n" + code;
      render.remember(source, render(source));
    }
    expect(render(first) === element).toBe(false);
  });
});
