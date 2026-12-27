import { toHtml } from "hast-util-to-html";
import { disposeHighlighter, getSharedHighlighter } from "@pierre/diffs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
} from "./incrementalHighlighting";
import { resolveDiffThemeName } from "./diffRendering";

const THEMES = [resolveDiffThemeName("dark"), resolveDiffThemeName("light")];

const samples = {
  typescript: "/* multi\nline comment */\nconst x = `template\n${1 + 2}`;\nconst re = /abc/;\n",
  bash: "#!/bin/bash\ncat <<EOF\nhello\nEOF\necho hi\n",
  html: "<script>\nconst x = 1;\n</script>\n<style>\np {color:red;}\n</style>\n",
  markdown: "# heading\n\n```ts\nconst a = 1;\n```\n\ntext\n",
} as const;

const highlighterOptions = {
  langs: Object.keys(samples) as Array<keyof typeof samples>,
  themes: THEMES,
};

function linesOf(
  document: ReturnType<ReturnType<typeof createIncrementalHighlightedDocument>>,
): ReadonlyArray<unknown> {
  const pre = document.children[0];
  const code = pre?.type === "element" ? pre.children[0] : undefined;
  return code?.type === "element" ? code.children.filter((node) => node.type === "element") : [];
}

describe.each(["shiki-wasm", "highlights"] as const)(
  "incremental code highlighting (%s)",
  (engine) => {
    beforeAll(() => disposeHighlighter());
    afterAll(() => disposeHighlighter());
    it.each(Object.entries(samples))(
      "matches full HTML at every streaming prefix in %s",
      async (language, code) => {
        const highlighter = await getSharedHighlighter({
          ...highlighterOptions,
          preferredHighlighter: engine,
        });
        for (const theme of THEMES) {
          const highlight = createIncrementalHighlightedDocument(highlighter, language, theme);
          for (let end = 0; end <= code.length; end++) {
            const text = code.slice(0, end);
            expect(toHtml(highlight(text)), `${theme}, prefix ${end}`).toBe(
              highlighter.codeToHtml(text, { lang: language, theme }),
            );
          }
          highlight.dispose();
        }
      },
    );

    it.each(Object.entries(samples))(
      "keeps the finished lines of an open %s block, which Markdown always ends with a newline",
      async (language, code) => {
        const highlighter = await getSharedHighlighter({
          ...highlighterOptions,
          preferredHighlighter: engine,
        });
        for (const theme of THEMES) {
          const highlight = createIncrementalHighlightedDocument(highlighter, language, theme);
          let previous: ReadonlyArray<unknown> = [];
          for (let end = 1; end <= code.length; end++) {
            const text = code.slice(0, end).replace(/(?<!\n)$/, "\n");
            const lines = linesOf(highlight(text));
            const full = linesOf(highlightCodeToHast(highlighter, text, language, theme));
            expect(lines).toHaveLength(full.length);
            // The last two are the line being written, whose colors may still change, and the
            // empty one after it.
            expect(lines.slice(0, -2), `${theme}, prefix ${end}`).toEqual(full.slice(0, -2));
            for (let index = 0; index < previous.length - 2; index++)
              expect(lines[index], `${theme}, prefix ${end}, line ${index}`).toBe(previous[index]);
            previous = lines;
          }
          highlight.dispose();
        }
      },
    );

    it("keeps completed line nodes mounted while the final line streams", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      const highlight = createIncrementalHighlightedDocument(
        highlighter,
        "typescript",
        "pierre-dark",
      );
      const first = highlight("const completed = 1;\nconst current = ");
      const next = highlight("const completed = 1;\nconst current = 2;");
      const firstPre = first.children[0]!;
      const nextPre = next.children[0]!;
      if (firstPre.type !== "element" || nextPre.type !== "element") throw new Error("Missing pre");
      const firstCode = firstPre.children[0]!;
      const nextCode = nextPre.children[0]!;
      if (firstCode.type !== "element" || nextCode.type !== "element")
        throw new Error("Missing code");
      expect(nextCode.children[0]).toBe(firstCode.children[0]);
      expect(nextCode.children[2]).not.toBe(firstCode.children[2]);
      highlight.dispose();
    });

    it("resets after edits and truncation, including edits to a completed line", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      const highlight = createIncrementalHighlightedDocument(
        highlighter,
        "typescript",
        "pierre-dark",
      );
      const inputs = [
        "/* open\ncomment\n",
        "/* open\ncomment\n*/\nconst x = 1;",
        "const edited = 2;\nconst x = 1;",
        "const edited = 2;\nconst x = 10;",
        "const edited = 2;\n",
        "",
        "\n\n\nconst fresh = true;\n",
      ];
      for (const text of inputs) {
        expect(toHtml(highlight(text))).toBe(
          highlighter.codeToHtml(text, { lang: "typescript", theme: "pierre-dark" }),
        );
      }
      highlight.dispose();
    });

    // ChatMarkdown creates the document outside its plain-text fallback.
    it("creates a document for a language the highlighter has not loaded", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      expect(() =>
        createIncrementalHighlightedDocument(highlighter, "cobol", "pierre-dark").dispose(),
      ).not.toThrow();
    });

    it.each(["text", "ansi"])("preserves %s while streaming", async (language) => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      const highlight = createIncrementalHighlightedDocument(highlighter, language, "pierre-dark");
      for (const text of ["plain\ntext", "\u001b[31mred\ncontinued", "\n"]) {
        expect(toHtml(highlight(text))).toBe(
          highlighter.codeToHtml(text, { lang: language, theme: "pierre-dark" }),
        );
      }
      highlight.dispose();
    });

    it("preserves partial CRLF and CR line endings", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      const highlight = createIncrementalHighlightedDocument(
        highlighter,
        "typescript",
        "pierre-dark",
      );
      const code = "/* multi\r\nline */\r\nconst x = 1;\r\n";
      for (let end = 0; end <= code.length; end++) {
        const text = code.slice(0, end);
        expect(toHtml(highlight(text))).toBe(
          highlighter.codeToHtml(text, { lang: "typescript", theme: "pierre-dark" }),
        );
      }
    });

    it("shows its last document again after dispose without another tokenizer", async () => {
      const highlighter = await getSharedHighlighter({
        ...highlighterOptions,
        preferredHighlighter: engine,
      });
      const createTokenizer = vi.spyOn(highlighter, "createStreamTokenizer");
      const highlight = createIncrementalHighlightedDocument(
        highlighter,
        "typescript",
        "pierre-dark",
      );
      const document = highlight("const a = 1;\n");
      highlight.dispose();
      expect(highlight("const a = 1;\n")).toBe(document);
      expect(createTokenizer).toHaveBeenCalledTimes(1);
      createTokenizer.mockRestore();
    });
  },
);
