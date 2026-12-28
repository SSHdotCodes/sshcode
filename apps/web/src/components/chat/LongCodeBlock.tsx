import { hastToHtml, renderTokenLines, tokensToHtml, type DiffsHighlighter } from "@pierre/diffs";
import { useLayoutEffect, useRef, useState } from "react";

import type { DiffThemeName } from "../../lib/diffRendering";

const LINES_PER_SECTION = 64;
const MIN_CODE_LENGTH = 8_192;

interface CodeSection {
  readonly start: number;
  readonly text: string;
  readonly html: string;
}

/** A streamed fence keeps its individual lines until unmount. On its next mount
 * a long one needs sections too, so don't cache a single string for it. */
export function canSplitCodeBlock(code: string, highlighter: DiffsHighlighter) {
  return code.length >= MIN_CODE_LENGTH && highlighter.name === "highlights";
}

/** Tokenize across section boundaries so multiline strings and comments keep their
 * colours. Keep only strings in the cache, including the text as the lexer displays it. */
export function highlightSettledCode(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  theme: DiffThemeName,
) {
  const options = { lang: language, theme };
  if (!canSplitCodeBlock(code, highlighter)) return highlighter.codeToHtml(code, options);
  const result = highlighter.codeToTokens(code, options);
  const count = result.tokens.length;
  if (count < 4 * LINES_PER_SECTION || result.rootStyle !== undefined) {
    return tokensToHtml(code, result, options, true);
  }
  const sections: CodeSection[] = [];
  let length = 0;
  for (let start = 0; start < count;) {
    // The last section must cover a screen too, even if only a trailing newline is left.
    const end = count - start < 2 * LINES_PER_SECTION ? count : start + LINES_PER_SECTION;
    const lines = result.tokens.slice(start, end);
    const separator = end < count ? "\n" : "";
    const text =
      lines.map((line) => line.map((token) => token.content).join("")).join("\n") + separator;
    const html =
      renderTokenLines(lines, { cacheHtmlStyles: true })
        .map((line) => hastToHtml(line))
        .join("\n") + separator;
    sections.push({ start, text, html });
    length += text.length + html.length;
    start = end;
  }
  return { sections, length, color: result.fg, backgroundColor: result.bg };
}

export type SettledCode = ReturnType<typeof highlightSettledCode>;

/** A large answer can have a hundred thousand styled spans. Lay out the text
 * immediately for wrapping, copying and Find. Colour the two ends up front and
 * the intervening sections near the reader. */
export function LongCodeBlock({ block }: { block: Exclude<SettledCode, string> }) {
  const ref = useRef<HTMLElement>(null);
  const [shown, setShown] = useState<ReadonlySet<number>>(() => new Set());
  useLayoutEffect(() => {
    const code = ref.current;
    if (!code || typeof IntersectionObserver === "undefined") return;
    const sections = new Map<Element, number>();
    for (let i = 1; i < block.sections.length - 1; i++) sections.set(code.children[i]!, i);
    const pending = new Map<Element, boolean>();
    const apply = () => {
      const selection = code.ownerDocument.getSelection();
      const changes = new Map<number, boolean>();
      for (const [target, visible] of pending) {
        // Replacing either end would collapse a selection. Revisit it when the
        // selection moves, even if that section is now far outside the viewport.
        if (
          selection &&
          (target.contains(selection.anchorNode) || target.contains(selection.focusNode))
        )
          continue;
        pending.delete(target);
        changes.set(sections.get(target)!, visible);
      }
      if (pending.size) code.ownerDocument.addEventListener("selectionchange", apply);
      else code.ownerDocument.removeEventListener("selectionchange", apply);
      if (changes.size === 0) return;
      setShown((current) => {
        let next: Set<number> | undefined;
        for (const [index, visible] of changes) {
          if (current.has(index) === visible) continue;
          if (!next) next = new Set(current);
          if (visible) next.add(index);
          else next.delete(index);
        }
        return next ?? current;
      });
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries)
          if (sections.has(target)) pending.set(target, isIntersecting);
        apply();
      },
      { root: code.closest(".messages-timeline-scroll"), rootMargin: "1200px 0px" },
    );
    for (const section of sections.keys()) observer.observe(section);
    return () => {
      sections.clear();
      pending.clear();
      code.ownerDocument.removeEventListener("selectionchange", apply);
      observer.disconnect();
    };
  }, [block.sections.length]);
  return (
    <pre
      className="diffs"
      tabIndex={0}
      style={{ color: block.color, backgroundColor: block.backgroundColor }}
    >
      {/* A contained section hides its overflow from the pre. Without wrapping the code itself has
          to be as wide as its longest line, or the block could not scroll sideways. */}
      <code
        ref={ref}
        className="block group-data-[wrap=false]/codeblock:w-max group-data-[wrap=false]/codeblock:min-w-full"
      >
        {block.sections.map(({ start, text, html }, index) => {
          const show =
            index === 0 ||
            index === block.sections.length - 1 ||
            shown.has(index) ||
            typeof IntersectionObserver === "undefined";
          // Keep the browser from laying out every line again as one section gains its colours.
          return show ? (
            <span
              className="block [contain:layout]"
              key={start}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            <span className="block [contain:layout]" key={start}>
              {text}
            </span>
          );
        })}
      </code>
    </pre>
  );
}
