/**
 * Inline markdown styling for the rich text composer.
 *
 * The composer's stored prompt stays plain markdown (`**bold**`), while the
 * Tiptap surface renders styled text. These helpers translate between the two:
 * parsing markdown into marked spans for the document, serializing marked
 * spans back to markdown in the document serializer.
 *
 * Deliberately small: bold, italic, strikethrough, and inline code only.
 * Unmatched markers stay literal text so nothing the user typed is ever lost.
 */

/** A line drawn as a divider. */
export const RULE_LINE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/;

export type RichTextMark = "bold" | "italic" | "strike" | "code";

interface RichTextSpan {
  text: string;
  marks: RichTextMark[];
  /** The marks written with underscores, so `__init__` goes out as typed and not as `**init**`. */
  underscored?: RichTextMark[];
}

export const RICH_TEXT_DELIMITERS: Record<RichTextMark, string> = {
  bold: "**",
  italic: "*",
  strike: "~~",
  code: "`",
};

// Word characters in any script; callers pass two code units so a letter outside the BMP matches whole.
// Electron 44 misses such a letter in a class right before "$"; looking back from the end finds it.
const WORD_CHARACTER_BEFORE = /(?<=[\p{L}\p{M}\p{N}_])$/u;
export const WORD_CHARACTER_AFTER = /^[\p{L}\p{M}\p{N}_]/u;

/** After `***`: a `**` that can only close, or one with a lone marker after it for the italic. */
const BOLD_ENDS_FIRST = {
  "*": /^[^*]*[^\s*]\*\*(?:\s|[^*]+\*(?!\*))/,
  _: /^[^_]*[^\s_]__(?:\s|[^_]+_(?!_))/,
};

/**
 * What a mark is written with. Underscores beside a letter or digit are no marker, so there the
 * style falls back to asterisks.
 */
export function richTextDelimiter(
  mark: RichTextMark,
  underscored: boolean,
  before: string,
  after: string,
): string {
  if (!underscored || (mark !== "bold" && mark !== "italic")) return RICH_TEXT_DELIMITERS[mark];
  return WORD_CHARACTER_BEFORE.test(before.slice(-2)) || WORD_CHARACTER_AFTER.test(after)
    ? RICH_TEXT_DELIMITERS[mark]
    : RICH_TEXT_DELIMITERS[mark].replaceAll("*", "_");
}

const sameMarks = (left: readonly RichTextMark[] = [], right: readonly RichTextMark[] = []) =>
  left.length === right.length && left.every((mark, index) => mark === right[index]);

function pushSpan(
  spans: RichTextSpan[],
  text: string,
  marks: RichTextMark[],
  underscored?: RichTextMark[],
): void {
  if (!text) return;
  const last = spans[spans.length - 1];
  if (last && sameMarks(last.marks, marks) && sameMarks(last.underscored, underscored)) {
    last.text += text;
  } else {
    spans.push({ text, marks, ...(underscored?.length ? { underscored } : {}) });
  }
}

/** Parse the supported inline styles, leaving unmatched and escaped markers literal. */
export function parseInlineMarkdown(text: string): RichTextSpan[] {
  const root: RichTextSpan[] = [];
  const stack: { delimiter: string; mark: RichTextMark; spans: RichTextSpan[] }[] = [];
  const current = () => stack.at(-1)?.spans ?? root;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\\") {
      pushSpan(current(), text.slice(index, index + 2), []);
      index += 2;
      continue;
    }
    if (char === "`") {
      // Multi-backtick code stays literal; a single-backtick span owns its contents.
      const run = text.slice(index).match(/^`+/)![0];
      const close = text.indexOf(run, index + run.length);
      if (
        run.length === 1 &&
        close > index + 1 &&
        !text.slice(index, close).includes("\n") &&
        text[close + 1] !== "`"
      ) {
        pushSpan(current(), text.slice(index + 1, close), ["code"]);
        index = close + 1;
      } else {
        pushSpan(current(), run, []);
        index += run.length;
      }
      continue;
    }
    if (char !== "*" && char !== "_" && char !== "~") {
      pushSpan(current(), char, []);
      index += 1;
      continue;
    }
    let end = index;
    while (text[end] === char) end += 1;
    const before = text[index - 1] ?? "";
    const after = text[end] ?? "";
    const wordAfter = WORD_CHARACTER_AFTER.test(text.slice(end, end + 2));
    const wordBefore = WORD_CHARACTER_BEFORE.test(text.slice(Math.max(0, index - 2), index));
    const canClose = before !== "" && !/\s/.test(before) && (char !== "_" || !wordAfter);
    const canOpen = after !== "" && !/\s/.test(after) && (char !== "_" || !wordBefore);
    // Styles on everything that the last marker of this run closed.
    let ended: RichTextMark[] = [];
    while (index < end) {
      const top = stack.at(-1);
      // Inside italic, a double marker opens bold before closing the single
      // marker. Once bold is active, closing runs unwind both styles.
      const opensNestedBold =
        top?.mark === "italic" &&
        end - index === 2 &&
        canOpen &&
        (char === "*" || char === "_") &&
        !stack.some((frame) => frame.mark === "bold");
      if (
        !opensNestedBold &&
        canClose &&
        top &&
        // Four markers in a row (`sk-ab****yz`) hold nothing to style and stay as typed.
        top.spans.length > 0 &&
        text.startsWith(top.delimiter, index) &&
        index + top.delimiter.length <= end
      ) {
        const { length } = top.delimiter;
        const rest = end - index - length;
        const under = stack.at(-2)?.delimiter;
        const closesNext =
          under !== undefined && rest >= under.length && text.startsWith(under, index);
        // The same inside a mark (`**sk-ab****yz**`): closing it to open it again changes nothing.
        if (canOpen && !closesNext && (length === 2 ? rest >= 2 : rest === 1)) {
          pushSpan(current(), text.slice(index, index + 2 * length), []);
          index += 2 * length;
          continue;
        }
        stack.pop();
        for (const span of top.spans)
          pushSpan(
            current(),
            span.text,
            [top.mark, ...span.marks],
            top.delimiter[0] === "_" ? [top.mark, ...(span.underscored ?? [])] : span.underscored,
          );
        index += length;
        ended = [
          top.mark,
          ...top.spans[0]!.marks.filter((mark) =>
            top.spans.every((span) => span.marks.includes(mark)),
          ),
        ];
      } else if (canOpen && (char !== "~" || end - index >= 2)) {
        // Of `***`, the style that ends first is the inner one: `***a** b*` is bold in italic.
        const boldEndsFirst =
          end - index === 3 && BOLD_ENDS_FIRST[char === "*" ? "*" : "_"].test(text.slice(end));
        const length = char === "~" || (end - index >= 2 && !boldEndsFirst) ? 2 : 1;
        const mark = char === "~" ? "strike" : length === 2 ? "bold" : "italic";
        // A mark cannot nest inside itself, including alternate delimiters.
        // This bounds the stack to the supported styles for arbitrary input.
        // Nor does one run end a style and start it again, as in `****-****-1`:
        // the two parts would become one, and the markers between them be lost.
        if (ended.includes(mark) || stack.some((frame) => frame.mark === mark)) {
          pushSpan(current(), text.slice(index, end), []);
          index = end;
          continue;
        }
        stack.push({
          delimiter: char.repeat(length),
          mark,
          spans: [],
        });
        index += length;
      } else {
        pushSpan(current(), text.slice(index, end), []);
        index = end;
      }
    }
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    pushSpan(current(), frame.delimiter, []);
    for (const span of frame.spans) pushSpan(current(), span.text, span.marks, span.underscored);
  }
  return root;
}
