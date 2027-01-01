import { expandAbbreviatedInlineCodePaths } from "./markdownLinks.ts";

// A reference definition or raw HTML block can start inside quotes or
// lists. Footnotes are numbered separately after joining the paragraphs.
export const CONTEXT_BLOCK =
  /^(?: {0,3}(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]))* {0,3}(?:\[(?!\^)[^[\]\r\n]+\]:|<(?:pre|script|style|textarea)(?=[\s>]|$))/im;

const FENCE = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
/** After a blank line these still belong to the block above: a list item, or indented text. */
const CONTINUES = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
const ITEM = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))([ \t]+|\r?$)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t\r]*$/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t\r]|$)/;
/** Runs to the next blank line, whatever its lines look like. */
const HTML =
  /^ {0,3}<\/?(?:address|article|aside|blockquote|center|details|dialog|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|iframe|li|main|menu|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[\s/>]|$)/i;

/** How many columns of white space `text` has from column `from` on. A tab fills up to the next stop. */
function columns(text: string, from = 0): number {
  let column = from;
  for (const letter of text) {
    if (letter === " ") column += 1;
    else if (letter === "\t") column += 4 - (column % 4);
    else break;
  }
  return column - from;
}

/** Where the last block that can still change begins, given text that starts with a new block. */
export function openBlockStart(text: string, boundary?: (at: number) => void): number {
  let open = 0;
  let fence: string | null = null;
  let afterBlank = false;
  let html = false;
  // Where the text of the open list item starts. A fence from there on ends with its item, and its
  // lines are indented or blank, so it neither hides a new block nor has to be closed.
  let item = 0;
  for (let at = 0; at < text.length;) {
    const newline = text.indexOf("\n", at);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(at, end);
    let marks = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marks && marks[0] === fence[0] && marks.length >= fence.length && line.trim() === marks)
        fence = null;
    } else if (!/[^ \t\r]/.test(line)) {
      afterBlank = true;
      html = false;
    } else {
      const inItem = item > 0 && columns(line) >= item;
      if (inItem || html) marks = undefined;
      const heading = !html && HEADING.test(line);
      if (!inItem) {
        const marker = RULE.test(line) ? null : ITEM.exec(line);
        if (marker) {
          const start = marker[1]!.length;
          const gap = columns(marker[2]!, start);
          item = start + (gap > 0 && gap < 5 ? gap : 1);
        } else if (afterBlank || marks || heading) item = 0;
        html ||= HTML.test(line);
      }
      if (afterBlank && !CONTINUES.test(line)) {
        open = at;
        boundary?.(at);
      } else if (boundary && !CONTINUES.test(line) && (marks || heading)) {
        // Headings and fences also start blocks without a blank line. While streaming,
        // wait for the blank line as a partial opening marker can still change.
        boundary(at);
      }
      afterBlank = false;
      fence = marks ?? null;
    }
    at = end + 1;
  }
  return open;
}

/** Keep the same blocks together as a streaming reply. A short report stays in its title row. */
export function splitReport(markdown: string): readonly string[] {
  if (
    markdown.length <= 1800 ||
    CONTEXT_BLOCK.test(markdown) ||
    /^ {0,3}\[\^[^\]\n]+\]:/m.test(markdown) ||
    markdown.includes("<!--")
  )
    return [markdown];
  // A path shortened to `…/b.ts` is completed by a full one that can stand sections before it.
  markdown = expandAbbreviatedInlineCodePaths(markdown);
  const parts: string[] = [];
  let start = 0;
  openBlockStart(markdown, (at) => {
    if (at - start < 800) return;
    parts.push(markdown.slice(start, at));
    start = at;
  });
  if (start < markdown.length) parts.push(markdown.slice(start));
  return parts;
}
