import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import {
  findFileLocations,
  inlineCodeFilePathCandidate,
  inlineCodeUrlHref,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { resolveMarkdownFileLinkMeta } from "~/markdown-links";

const EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
const POSITION_SUFFIX_PATTERN = /:\d+(?::\d+)?(?:[-–]\d+(?::\d+)?)?$/;
const QUOTED_SPAN = /(["'`])([^"'\n`]+)\1/gu;
const WORD_TOKEN = /[^\s"'`<>|,;!?]+/gu;

const OPENING_FOR: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };
const CLOSING_FOR: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/**
 * Trims surrounding prose punctuation and enclosing wrappers from a token while keeping
 * balanced route segments such as `app/(auth)/[id]/page.tsx` intact.
 */
function trimWordDelimiters(word: string): { prefix: string; core: string; suffix: string } {
  let start = 0;
  let end = word.length;
  while (end > start && (word[end - 1] === "." || word[end - 1] === ":")) end--;
  while (end - start >= 2 && CLOSING_FOR[word[start]!] === word[end - 1]) {
    start++;
    end--;
  }
  const count = (ch: string, from: number, to: number) => {
    let total = 0;
    for (let index = from; index < to; index++) if (word[index] === ch) total++;
    return total;
  };
  while (start < end) {
    const close = CLOSING_FOR[word[start]!];
    if (close && count(word[start]!, start, end) > count(close, start, end)) {
      start++;
      continue;
    }
    const open = OPENING_FOR[word[end - 1]!];
    if (open && count(word[end - 1]!, start, end) > count(open, start, end)) {
      end--;
      continue;
    }
    break;
  }
  while (end > start && (word[end - 1] === "." || word[end - 1] === ":")) end--;
  return { prefix: word.slice(0, start), core: word.slice(start, end), suffix: word.slice(end) };
}

/**
 * Reuses the answer renderer's file-chip recognisers (`inlineCodeFilePathCandidate` and
 * `parseMarkdownFileLink`) so file chips masked in an answer stay masked when quoted.
 */
function isAnswerFilePath(candidate: string): boolean {
  if (!candidate) return false;
  if (inlineCodeFilePathCandidate(candidate) !== null) return true;
  if (
    !POSITION_SUFFIX_PATTERN.test(candidate) &&
    EXTENSION_PATTERN.test(candidate) &&
    parseMarkdownFileLink(candidate) !== null &&
    inlineCodeUrlHref(candidate) === null
  ) {
    const probe = /[\\/]/.test(candidate) ? `${candidate}:1` : `./${candidate}:1`;
    return inlineCodeFilePathCandidate(probe) !== null;
  }
  return false;
}

/**
 * Masks file paths in quoted assistant text with the same `File <id>` aliases the answer uses,
 * keeping the original quote intact for sending, copying, and finding its source.
 */
export function privateQuoteText(text: string, cwd?: string): string {
  const alias = (path: string) =>
    privacyLabel(
      true,
      "File",
      resolveMarkdownFileLinkMeta(path, cwd)?.filePath ?? splitFilePathPosition(path).path,
      path,
    );
  const locations = findFileLocations(text);
  const trimmed = text.trim();
  if (!locations.length && isAnswerFilePath(trimmed)) return alias(trimmed);

  const maskWords = (part: string) =>
    part.replace(WORD_TOKEN, (word) => {
      const { prefix, core, suffix } = trimWordDelimiters(word);
      return isAnswerFilePath(core) ? prefix + alias(core) + suffix : word;
    });

  const maskInline = (part: string) => {
    let out = "";
    let offset = 0;
    for (const match of part.matchAll(QUOTED_SPAN)) {
      const matchStart = match.index;
      const quote = match[1]!;
      const inner = match[2]!;
      out += maskWords(part.slice(offset, matchStart));
      out += isAnswerFilePath(inner)
        ? `${quote}${alias(inner)}${quote}`
        : `${quote}${maskWords(inner)}${quote}`;
      offset = matchStart + match[0].length;
    }
    return out + maskWords(part.slice(offset));
  };

  let result = "";
  let offset = 0;
  for (const { start, end, path } of locations) {
    result += maskInline(text.slice(offset, start)) + alias(path);
    offset = end;
  }
  return result + maskInline(text.slice(offset));
}
