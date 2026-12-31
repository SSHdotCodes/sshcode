const LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*`;
// CommonMark fences start on their own line (optional blockquotes, indentation, or list markers)
// and close on a line with at least as many of the same marker; backtick info strings hold no `.
// Quote markers are compared from the first `>`, so lines may indent them differently.
// Space after the markers is matched only after a `>`: two adjacent `[ \t]*` backtrack quadratically.
const AFTER_QUOTE = String.raw`(?:(?<=>)[ \t]*)?`;
const fencedCode = (char: "`" | "~", name: string) => {
  const bq = `${name}Bq`;
  const info = char === "`" ? "[^`\\r\\n]*" : "[^\\r\\n]*";
  const closer = String.raw`[ \t]*\k<${bq}>${AFTER_QUOTE}\k<${name}>${char}*(?!${char})[ \t]*\r?$`;
  return String.raw`^[ \t]*${LIST_MARKERS}(?<${bq}>(?:>(?:[ \t]*>)*)?)(?:(?<=>)[ \t]*${LIST_MARKERS})?(?<${name}>${char}{3,}(?!${char}))${info}(?=\r?$)(?:(?:\r\n?|\n)(?!${closer})[ \t]*\k<${bq}>[^\r\n]*)*(?:(?:\r\n?|\n)${closer})?`;
};
// A code span may wrap lines until its paragraph ends: a blank line, heading, list item, fence, or deeper blockquote.
// Consume the whole prefix once. No shorter prefix can start a break.
const SPAN_PREFIX = /[ \t>]*/y;
const SPAN_BREAK_LINE =
  /(?:\r?$|#{1,6}(?:[ \t]|\r?$)|(?:[-*+]|\d{1,9}[.)])[ \t]|`{3,}[^`\r\n]*\r?$|~{3,})/my;
const LINE_PREFIX = /([ \t]*)(>|(?:[-*+]|\d{1,9}[.)])[ \t]+)?/y;
function codeSpanLines(markdown: string) {
  const lines: Array<{ start: number; depth: number; indented: boolean }> = [];
  const listIndents: number[] = [];
  let paragraphDepth: number | undefined;
  let start = 0;
  for (const line of markdown.split(/\n|\r(?!\n)/)) {
    let offset = 0;
    let depth = 0;
    let hasList = false;
    let indented = false;
    let listOffset = 0;
    while (offset < line.length) {
      LINE_PREFIX.lastIndex = offset;
      const prefix = LINE_PREFIX.exec(line);
      if (prefix === null) break;
      const indent = prefix[1]!.replace(/\t/g, "    ").length;
      if (
        listOffset === 0 &&
        paragraphDepth === undefined &&
        indent < (listIndents[depth] ?? 0) &&
        line.trim()
      ) {
        listIndents.length = depth;
      }
      const containerIndent = listIndents[depth] ?? 0;
      const continuedIndent = indent >= containerIndent ? containerIndent : 0;
      if (indent - continuedIndent > 3) {
        // Four spaces start code outside a paragraph, after any list indentation.
        indented = !hasList && (paragraphDepth === undefined || depth > paragraphDepth);
        break;
      }
      if (prefix[2] === undefined) break;
      offset = LINE_PREFIX.lastIndex;
      if (prefix[2] === ">") {
        depth++;
        listOffset = 0;
        if (line[offset] === " " || line[offset] === "\t") offset++;
      } else {
        listOffset += indent + prefix[2]!.replace(/\t/g, "    ").length;
        listIndents[depth] = listOffset;
        hasList = true;
      }
    }
    const content = line.slice(offset);
    const endsParagraph =
      /^(?:[ \t\r]*$|[ \t]*#{1,6}(?:[ \t]|$)|[ \t]*`{3,}[^`]*$|[ \t]*~{3,})/.test(content);
    const effectiveDepth = endsParagraph || hasList ? depth : Math.max(depth, paragraphDepth ?? 0);
    lines.push({ start, depth: effectiveDepth, indented });
    paragraphDepth = endsParagraph || indented ? undefined : effectiveDepth;
    start += line.length + 1;
  }
  return lines;
}

function findCodeSpanEnd(
  markdown: string,
  openIndex: number,
  tickCount: number,
  lines: ReturnType<typeof codeSpanLines>,
  lineIndex: number,
): number {
  const openDepth = lines[lineIndex]!.depth;
  for (let i = openIndex + tickCount; i < markdown.length; i++) {
    if (markdown[i] === "`") {
      let runEnd = i + 1;
      while (markdown[runEnd] === "`") runEnd++;
      if (runEnd - i === tickCount) return runEnd;
      i = runEnd - 1;
    } else if (markdown[i] === "\n" || (markdown[i] === "\r" && markdown[i + 1] !== "\n")) {
      lineIndex++;
      SPAN_PREFIX.lastIndex = i + 1;
      SPAN_PREFIX.test(markdown);
      SPAN_BREAK_LINE.lastIndex = SPAN_PREFIX.lastIndex;
      if (SPAN_BREAK_LINE.test(markdown) || lines[lineIndex]!.depth > openDepth) return -1;
    }
  }
  return -1;
}

/** Match a multiline pattern in prose, leaving literal examples alone. */
export function* markdownProseMatches(markdown: string, prose: RegExp) {
  // Earlier alternatives consume escaped delimiters and code, including a still-open fence.
  const pattern = new RegExp(
    [
      String.raw`\\[\\\`]`,
      fencedCode("`", "backticks"),
      fencedCode("~", "tildes"),
      String.raw`(?<spanTicks>\`+)`,
      `(?<prose>${prose.source})`,
    ].join("|"),
    "gm",
  );

  let lines = / {4}|\t/.test(markdown) ? codeSpanLines(markdown) : undefined;
  let lineIndex = 0;
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const spanTicks = match.groups?.spanTicks;
    if (spanTicks !== undefined) lines ??= codeSpanLines(markdown);
    if (lines) {
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      if (lines[lineIndex]!.indented) {
        // Even a fence here is literal. Resume at the next line, not the end of that fence.
        const nextLine = lines[lineIndex + 1];
        if (!nextLine) return;
        pattern.lastIndex = nextLine.start;
        continue;
      }
    }
    if (spanTicks !== undefined && lines) {
      const spanEnd = findCodeSpanEnd(markdown, match.index, spanTicks.length, lines, lineIndex);
      if (spanEnd !== -1) pattern.lastIndex = spanEnd;
      continue;
    }
    if (match[0].length === 0) pattern.lastIndex++;
    else if (match.groups?.prose !== undefined) yield match;
  }
}
