import { parsePlainFileLink } from "./markdownLinks.ts";

export type ComposerTriggerKind =
  | "path"
  | "chat"
  | "pull-request"
  | "slash-command"
  | "slash-model"
  | "skill";
export type ComposerSlashCommand = "model" | "plan" | "default";

export interface ComposerTrigger {
  kind: ComposerTriggerKind;
  query: string;
  rangeStart: number;
  rangeEnd: number;
}

/** What the word at the caret can start; `/model` with its search words is the phone's alone. */
export interface ComposerTokenTrigger extends ComposerTrigger {
  kind: Exclude<ComposerTriggerKind, "slash-model">;
}

function composerFileLinkBasename(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]&]/g, "\\$&");
}

function encodeMarkdownLinkDestination(path: string): string {
  return encodeURI(path)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("&", "%26")
    .replaceAll("#", "%23")
    .replaceAll("?", "%3F")
    .replaceAll("\\", "%5C");
}

export function serializeComposerFileLink(path: string): string {
  const label = escapeMarkdownLinkLabel(composerFileLinkBasename(path));
  const encoded = encodeMarkdownLinkDestination(path);
  const destination = needsDotSlashPrefix(path, encoded) ? `./${encoded}` : encoded;
  return `[${label}](${destination})`;
}

const DRIVE_OR_ROOTED_PATH_PATTERN = /^(?:[a-z]:[\\/]|[\\/])/i;
const URI_SCHEME_PREFIX_PATTERN = /^[a-z][a-z\d+.-]*:/i;

function needsDotSlashPrefix(path: string, encoded: string): boolean {
  return (
    path.length > 0 &&
    !DRIVE_OR_ROOTED_PATH_PATTERN.test(path) &&
    (URI_SCHEME_PREFIX_PATTERN.test(path) || !parsePlainFileLink(encoded))
  );
}

export function composerFileLinkPath(encoded: string, decoded: string): string {
  if (!encoded.startsWith("./")) return decoded;
  const path = decoded.slice(2);
  const bare = encoded.slice(2);
  return needsDotSlashPrefix(path, bare) && encodeMarkdownLinkDestination(path) === bare
    ? path
    : decoded;
}

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

export function isComposerWhitespace(char: string): boolean {
  return char === " " || char === "\n" || char === "\t" || char === "\r" || char === "\u00a0";
}

/** Letters and signs of Chinese, Japanese and Korean, which put no space before a reference. */
export const UNSPACED_SCRIPT = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\u30fc\uff01-\uff65]`;
const REFERENCE_AFTER_UNSPACED = new RegExp(`(?<=${UNSPACED_SCRIPT})@[^@]*$`, "u");
const ENDS_UNSPACED = new RegExp(`${UNSPACED_SCRIPT}$`, "u");

/** As long as the server's chat search accepts. */
const CHAT_MENTION_MAX_LENGTH = 200;

/**
 * `@[words with spaces]` describes a chat instead of naming a word of its title; the brackets
 * are what let the description hold spaces. The trigger spans the whole bracket, closed or
 * not, so picking a chat replaces all of it, and it stays active with the caret just past the
 * closing bracket, which is where typing the description out in full ends.
 */
function detectChatMentionTrigger(text: string, cursor: number): ComposerTokenTrigger | null {
  const lineStart = text.lastIndexOf("\n", Math.max(0, cursor - 1)) + 1;
  const inside = cursor > 0 && text[cursor - 1] === "]" ? cursor - 1 : cursor;
  if (inside < 2) return null;
  const open = text.lastIndexOf("@[", inside - 2);
  if (open < lineStart) return null;
  const before = text.slice(Math.max(0, open - 2), open);
  if (before && !isComposerWhitespace(before.at(-1)!) && !ENDS_UNSPACED.test(before)) return null;
  if (text.slice(open + 2, inside).includes("]")) return null;
  // A closing bracket further along the line ends this one, unless another opens first.
  let close = -1;
  for (let index = inside; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\n" || (char === "@" && text[index + 1] === "[")) break;
    if (char === "]") {
      close = index;
      break;
    }
  }
  const end = close === -1 ? cursor : close;
  if (end - (open + 2) > CHAT_MENTION_MAX_LENGTH) return null;
  return {
    kind: "chat",
    query: text.slice(open + 2, end).trim(),
    rangeStart: open,
    rangeEnd: close === -1 ? cursor : close + 1,
  };
}

/** Detect an active trigger (@path, @[chat], #pull request, $skill, /command) at the caret. */
export function detectComposerTokenTrigger(
  text: string,
  cursorInput: number,
): ComposerTokenTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  // `@[words with spaces]` describes a chat; its brackets outrank the word-sized tokens below.
  const chat = detectChatMentionTrigger(text, cursor);
  if (chat) return chat;
  let tokenStart = cursor;
  while (tokenStart > 0 && !isComposerWhitespace(text[tokenStart - 1] ?? "")) tokenStart -= 1;
  let token = text.slice(tokenStart, cursor);
  const unspaced = token.startsWith("@") ? null : REFERENCE_AFTER_UNSPACED.exec(token);
  if (unspaced) {
    tokenStart += unspaced.index;
    token = unspaced[0];
  }
  if (token.startsWith("/")) {
    return {
      kind: "slash-command",
      query: token.slice(1),
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  const pullRequestMatch = /^#([\p{L}\p{N}][\p{L}\p{N}_-]*)?$/u.exec(token);
  if (pullRequestMatch)
    return {
      kind: "pull-request",
      query: pullRequestMatch[1] ?? "",
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  const skillPrefix = /^\p{Sc}/u.exec(token);
  if (skillPrefix) {
    const query = token.slice(skillPrefix[0].length);
    // Match price pairs even halfway through typing "$3/$15", and units or tax suffixes.
    if (/^\p{Nd}[\p{Nd}.,٫٬]*(?:\/\p{Sc}[\p{Nd}.,٫٬]*)*(?:[+/][\p{L}\p{M}]*)*[.,!?]?$/u.test(query))
      return null;
    return {
      kind: "skill",
      query,
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  if (!token.startsWith("@")) {
    return null;
  }

  return {
    kind: "path",
    query: token.slice(1),
    rangeStart: tokenStart,
    rangeEnd: cursor,
  };
}

/** The same, and a line that starts with `/model` searches models by the words after it. */
export function detectComposerTrigger(text: string, cursorInput: number): ComposerTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  const trigger = detectComposerTokenTrigger(text, cursor);
  if (trigger?.kind === "chat") return trigger;
  const lineStart = text.lastIndexOf("\n", Math.max(0, cursor - 1)) + 1;
  const model = /^\/model(?:\s+(.*))?$/i.exec(text.slice(lineStart, cursor));
  if (!model) return trigger;
  return {
    kind: "slash-model",
    query: (model[1] ?? "").trim(),
    rangeStart: lineStart,
    rangeEnd: cursor,
  };
}

/** Sending trims the message, so a trigger after only whitespace still starts it. */
export function isTriggerAtPromptStart(
  text: string,
  trigger: Pick<ComposerTrigger, "rangeStart">,
): boolean {
  return text.slice(0, trigger.rangeStart).trim() === "";
}

export function isForkComposerCommand(text: string): boolean {
  return text.trim().toLowerCase() === "/fork";
}

/** A plan mode command sent on its own switches the chat; with more after it, it is a message. */
export function parseStandaloneComposerSlashCommand(text: string): "plan" | "default" | null {
  const match = /^\/(plan|default)\s*$/i.exec(text.trim());
  if (!match) {
    return null;
  }
  const command = match[1]?.toLowerCase();
  if (command === "plan") return "plan";
  return "default";
}

export function replaceTextRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  replacement: string,
): { text: string; cursor: number } {
  const safeStart = Math.max(0, Math.min(text.length, rangeStart));
  const safeEnd = Math.max(safeStart, Math.min(text.length, rangeEnd));
  const nextText = `${text.slice(0, safeStart)}${replacement}${text.slice(safeEnd)}`;
  return { text: nextText, cursor: safeStart + replacement.length };
}

export interface ComposerEmojiTrigger {
  kind: "emoji";
  query: string;
  rangeStart: number;
  rangeEnd: number;
}

/** Emoji is opt-in for editors so existing command consumers keep their trigger contract. */
export function detectComposerEmojiTrigger(
  text: string,
  cursorInput: number,
): ComposerEmojiTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  const prefix = text.slice(0, cursor);
  const match = /(?:^|[\s([{\uFFFC])(:([a-z0-9_+-]{1,64}))$/i.exec(prefix);
  if (!match) return null;
  const rangeStart = cursor - match[1]!.length;
  // Code may still be incomplete while the user is typing it.
  let fence: { character: string; length: number } | null = null;
  let inlineTicks = 0;
  for (const line of prefix.split("\n")) {
    // "```npm i```" on one line is inline code: a backtick fence has no backticks after its run.
    const delimiter = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const run = delimiter[1]!;
      if (!fence) {
        fence = { character: run[0]!, length: run.length };
      } else if (
        run[0] === fence.character &&
        run.length >= fence.length &&
        !delimiter[2]!.trim()
      ) {
        fence = null;
      }
      inlineTicks = 0;
      continue;
    }
    if (fence) continue;
    // Inline code ends with its paragraph, so a stray backtick counts no further.
    if (!line.trim()) inlineTicks = 0;
    for (const tick of line.matchAll(/(?<!\\)`+/g)) {
      if (!inlineTicks) inlineTicks = tick[0].length;
      else if (inlineTicks === tick[0].length) inlineTicks = 0;
    }
  }
  const currentLine = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (fence || inlineTicks || /^(?: {4}|\t)/.test(currentLine)) return null;
  return { kind: "emoji", query: match[2]!, rangeStart, rangeEnd: cursor };
}
