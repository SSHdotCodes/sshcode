/**
 * One plain line that says how a message opens, for chat list rows. The server cuts it once
 * so every client shows the same words. Runs on Hermes too: no lookbehind, no newer helpers.
 */

import { endsInWindowsDrivePath } from "./path.ts";

/** Hidden text of the author's, up to the end when it goes on past what was read. Code keeps it. */
const COMMENT_OR_CODE = /(`+)[^]*?\1|<!--[^]*?(?:-->|$)/g;
/** Code keeps its own marks, and an escaped mark is a character: `costs \$20`. */
const MARKS = /(`+)(.+?)\1|\\([!-/:-@[-`{-~])|\*\*|__|~~|`/g;

/** Only the opening of a message is read; a preview never needs more. */
export const MESSAGE_PREVIEW_SCAN_CHARS = 400;
/** A phone row shows about 50 characters; the rest is room for wider lists. */
export const MESSAGE_PREVIEW_MAX_CHARS = 120;

const MARKDOWN_LINK = /!?\[((?:[^[\]]|\[[^[\]]*\])*)\]\((?:(?:[^()\n]|\([^()\n]*\))*\)|\S*$)/g;

/**
 * Links and pictures as their words alone. A name may hold brackets and an address parentheses
 * in pairs, as app/(auth)/[id]/page.tsx does. An address may also go on past the end of what was read.
 */
export const linksAsWords = (markdown: string): string => markdown.replace(MARKDOWN_LINK, "$1");

/** One plain line from a message's opening: markdown marks, code blocks and extra space removed. */
export function messagePreviewLine(text: string): string | null {
  return messagePreviewExcerpt(text, MESSAGE_PREVIEW_MAX_CHARS);
}

/** A longer, still bounded quote for surfaces with space for more than one line. */
export function messagePreviewExcerpt(text: string, maxChars: number): string | null {
  const parts: string[] = [];
  let length = 0;
  let fenced = false;
  const opening = text
    .slice(0, MESSAGE_PREVIEW_SCAN_CHARS)
    .replace(COMMENT_OR_CODE, (found, code) => (code ? found : ""));
  for (const raw of opening.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || trimmed === "") continue;
    // Rules and table separator rows carry no words.
    if (/^[-|:\s*_=]+$/.test(trimmed)) continue;
    // A table row reads as its cells: "| Mac | 12 |" becomes "Mac · 12".
    const row = trimmed.startsWith("|")
      ? trimmed
          .split("|")
          .map((cell) => cell.trim())
          .filter((cell) => cell !== "")
          .join(" · ")
      : trimmed;
    const plain = linksAsWords(row.replace(/^(#{1,6}|>+|[-*+]|\d+[.)])\s+/, ""))
      .replace(MARKS, (mark, _ticks, code, escaped, offset, line) => {
        if (escaped && endsInWindowsDrivePath(line.slice(0, offset))) return mark;
        return code ?? escaped ?? "";
      })
      // *Slanted* and _slanted_ words, but not 2 * 3 or snake_case.
      .replace(/(^|[\s("'“‘—])\*([^\s*]|[^\s*][^*]*[^\s*])\*(?![\w*])/g, "$1$2")
      .replace(/(^|[\s("'“‘—])_([^\s_]|[^\s_][^_]*[^\s_])_(?!\w)/g, "$1$2")
      .replace(/\s+/g, " ")
      .trim();
    if (plain === "") continue;
    parts.push(plain);
    length += plain.length + 1;
    if (length >= maxChars) break;
  }
  if (parts.length === 0) return null;
  const line = parts.join(" ");
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}
