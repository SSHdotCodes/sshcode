import { markdownProseMatches } from "@t3tools/shared/markdownProse";

// The scanner uses multiline expressions for Markdown fences. (?![\s\S]) is the end of
// the whole reply, where a provider mark may still be arriving.
const CHATGPT_APP_MARK =
  /(?<![ \t])[ \t]*\ue200(?:(?:genui|(?:file)?cite)\ue202[^\ue201]*(?:\ue201|(?![\s\S]))|[a-z]*(?![\s\S]))/;
// Claude wraps text from memory in <cc-memory filenames="…">.
const CLAUDE_MEMORY_MARK =
  /<\/?cc-(?:memory(?:\s[^<>]*)?(?:>|(?![\s\S]))|(?:m|me|mem|memo|memor)?(?![\s\S]))/;

function removeMarks(text: string, pattern: RegExp): string {
  let cursor = 0;
  let result = "";
  for (const match of markdownProseMatches(text, pattern)) {
    result += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  return cursor === 0 ? text : result + text.slice(cursor);
}

/** A Codex reply without the marks that it writes for ChatGPT's own apps. */
export function withoutChatGptAppMarks(text: string): string {
  return text.includes("\ue200") ? removeMarks(text, CHATGPT_APP_MARK) : text;
}

/** A Codex reply as Codex shows it, from the text in its session file. */
export function savedCodexReply(text: string): string {
  if (!text.includes("<oai-mem-citation>")) return withoutChatGptAppMarks(text).trim();
  // Both tags must be in prose. An unmatched opener before a closing tag
  // quoted in code is part of the answer, as is one before a real citation.
  let start: number | undefined;
  let cursor = 0;
  let reply = "";
  for (const match of markdownProseMatches(text, /<\/?oai-mem-citation>/)) {
    if (match[0] === "<oai-mem-citation>") {
      start = match.index;
    } else if (start !== undefined) {
      reply += text.slice(cursor, start);
      cursor = match.index + match[0].length;
      start = undefined;
    }
  }
  return withoutChatGptAppMarks(reply + text.slice(cursor)).trim();
}

/** A Claude reply without the marks around what it knows from memory. */
export function withoutClaudeMemoryMarks(text: string): string {
  return text.includes("<cc-") || text.includes("</cc-")
    ? removeMarks(text, CLAUDE_MEMORY_MARK)
    : text;
}
