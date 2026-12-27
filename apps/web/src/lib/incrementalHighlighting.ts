import {
  renderTokenLines,
  type DiffsHighlighter,
  type ThemedToken,
  type TokensResult,
} from "@pierre/diffs";

import type { DiffThemeName } from "./diffRendering";

function highlightedDocument(
  result: TokensResult,
  lines = renderTokenLines(result.tokens, {}),
): { type: "root"; children: ReturnType<typeof renderTokenLines> } {
  return {
    type: "root" as const,
    children: [
      {
        type: "element" as const,
        tagName: "pre",
        properties: {
          class: "diffs",
          style:
            result.rootStyle === false
              ? undefined
              : (result.rootStyle ??
                [
                  result.fg != null ? `color:${result.fg}` : "",
                  result.bg != null ? `background-color:${result.bg}` : "",
                ]
                  .filter(Boolean)
                  .join(";")),
          tabIndex: 0,
        },
        children: [
          {
            type: "element" as const,
            tagName: "code",
            properties: {},
            children: lines.flatMap((line, index) =>
              index === 0 ? [line] : [{ type: "text" as const, value: "\n" }, line],
            ),
          },
        ],
      },
    ],
  };
}

export function highlightCodeToHast(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  theme: DiffThemeName,
) {
  return highlightedDocument(highlighter.codeToTokens(code, { lang: language, theme }));
}

/** Resume tokenization after the last completed line. Keep its grammar state so
 * multiline strings, comments, and embedded languages continue to highlight as
 * they do in a full pass. The current line is always highlighted again.
 */
export function createIncrementalHighlightedDocument(
  highlighter: DiffsHighlighter,
  language: string,
  theme: DiffThemeName,
) {
  const options = { lang: language, theme };
  let shell: TokensResult | undefined;
  let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
  let previous = "";
  // Each tokenizer holds a WebAssembly instance, and a page can have about 120 of them. So a
  // finished block lets go of its own and shows its last document without making another.
  let last: { code: string; document: ReturnType<typeof highlightCodeToHast> } | undefined;
  const completedLines: ReturnType<typeof renderTokenLines> = [];

  function dispose() {
    tokenizer?.dispose();
    tokenizer = undefined;
    previous = "";
    completedLines.length = 0;
  }

  function highlight(code: string) {
    // ANSI and partial CRLF sequences need the full-source normalization path.
    if (language === "ansi" || code.includes("\r")) {
      dispose();
      return highlightCodeToHast(highlighter, code, language, theme);
    }
    // Markdown ends even an unfinished block with a newline, and the next words land before it.
    // The tokenizer takes the text without it, or it would start over at each of them.
    const input = code.endsWith("\n") ? code.slice(0, -1) : code;
    if (!input.startsWith(previous)) dispose();
    // Created on first use so an unknown language throws inside the caller's fallback.
    shell ??= highlighter.codeToTokens("", options);
    tokenizer ??= highlighter.createStreamTokenizer(options);
    const update = tokenizer.enqueue(input.slice(previous.length));
    if (update instanceof Promise) {
      dispose();
      void update.catch(() => {});
      return highlightCodeToHast(highlighter, code, language, theme);
    }
    previous = input;
    let line: ThemedToken[] = [];
    for (const token of update.stable) {
      if (token.content === "\n") {
        completedLines.push(...renderTokenLines([line], {}));
        line = [];
      } else line.push(token);
    }
    // Completed line nodes retain their identity while the final line changes.
    return highlightedDocument(shell, [
      ...completedLines,
      ...renderTokenLines(input === code ? [update.unstable] : [update.unstable, []], {}),
    ]);
  }

  return Object.assign(
    (code: string) => {
      if (last?.code !== code) last = { code, document: highlight(code) };
      return last.document;
    },
    { dispose },
  );
}
