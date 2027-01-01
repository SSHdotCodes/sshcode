import { composerFileLinkPath, UNSPACED_SCRIPT } from "./composerTrigger.ts";

export type ComposerInlineToken =
  | {
      readonly type: "mention";
      readonly value: string;
      readonly source: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: "skill";
      readonly value: string;
      readonly source: string;
      readonly start: number;
      readonly end: number;
    };

export interface CollectComposerInlineTokensOptions {
  readonly preserveTrailingFrom?: ReadonlyArray<ComposerInlineToken>;
}

/**
 * A skill name may start with a digit, but compact monetary amounts and
 * numeric expressions like "$20", "$20k", "$100M", and "$1e6" must stay prose:
 * the composer chips any matched `$name` token, known or not. Tokens beginning
 * with digits must not match numbers with currency/exponent suffixes, and must
 * contain at least one letter. Any currency symbol is accepted as the sigil.
 */
const SKILL_MENTION_SOURCE =
  /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)/u
    .source;
/**
 * Ends a skill name: a space or the end of the text, with or without punctuation before it, as in
 * "run $review, then stop." Chinese and Japanese punctuation has no space behind it.
 */
export const SKILL_END = String.raw`(?=[.,;:!?…)\]}"'’”»]*(?:\s|$|[、。，；：！？）】」』]))`;
// While typing, a token only becomes a chip once whitespace or CJK punctuation follows it, so a
// half-typed name or path at the end of the text stays plain (as in "$pdf:", "$review.md", "$review's").
const SKILL_TOKEN_REGEX = new RegExp(
  `${SKILL_MENTION_SOURCE}(?=[.,;:!?…)\\]}"'’”»]*(?:\\s|[、。，；：！？）】」』]))`,
  "gu",
);
/**
 * Skill mentions in a sent prompt, which may also end at the end of the text.
 * Group 1 is the leading delimiter and group 2 the skill name. The pattern is
 * global, so use it with `matchAll` or `replace`, not `test` or `exec`.
 */
export const SKILL_MENTION_PATTERN = new RegExp(`${SKILL_MENTION_SOURCE}${SKILL_END}`, "gu");
// A bare path never starts with `[`: `@[words with spaces]` describes a chat, and its first
// word must not become a file chip the moment a space follows it.
const MENTION_TOKEN_REGEX = /(^|\s)@(?:"((?:\\.|[^"\\])*)"|([^\s@"[][^\s@"]*))(?=\s)/g;
/**
 * The label body is bounded rather than `*`. Unbounded, every whitespace in
 * the composer is a candidate start: the engine scans the rest of the text for
 * a closing `]`, fails, and rescans from the next whitespace — quadratic on
 * input like " [[[[[…". A cap makes each attempt constant-bounded.
 *
 * Only a basename ever survives the `label !== basename` check below, so this
 * cannot reject a link a user could meaningfully write; the longest filename
 * any common filesystem allows is 255.
 */
const MAX_FILE_LINK_LABEL_LENGTH = 512;
const FILE_LINK_OPEN_REGEX = new RegExp(
  `(^|\\s|,|(?<=${UNSPACED_SCRIPT}))\\[((?:\\\\.|[^[\\]\\\\]){0,${MAX_FILE_LINK_LABEL_LENGTH}})\\]\\(`,
  "gu",
);
const URI_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
// Autocomplete emits canonical file links, so ambiguous bare @scope/package text stays a package.
const SCOPED_PACKAGE_REFERENCE_REGEX =
  /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?:\/[^\s@"]+)*$/;

/** A typed path without the punctuation of the sentence around it, as in "(see @src/a.ts)." */
function withoutSentencePunctuation(path: string): string {
  let end = path.length;
  while (end > 0) {
    const char = path[end - 1]!;
    if (char === ")") {
      // Strip a trailing `)` only when no earlier `(` in the remaining path matches it.
      let depth = 0;
      let matched = true;
      for (let index = 0; index < end; index += 1) {
        const current = path[index];
        if (current === "(") depth += 1;
        else if (current === ")") {
          if (depth > 0) depth -= 1;
          else if (index === end - 1) matched = false;
        }
      }
      if (matched) break;
    } else if (!".,;:!?…、。，；：！？".includes(char)) {
      break;
    }
    end -= 1;
  }
  return path.slice(0, end);
}

function fileLinkToken(
  text: string,
  open: RegExpExecArray,
  close: number,
): ComposerInlineToken | null {
  const start = open.index + (open[1]?.length ?? 0);
  const label = (open[2] ?? "").replace(/\\(.)/g, "$1");
  const encodedPath = text.slice(open.index + open[0].length, close);
  if (encodedPath.startsWith("//")) return null;
  let path = encodedPath;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    // Preserve malformed source rather than dropping a user-authored token.
  }
  if (URI_SCHEME_REGEX.test(path) && !WINDOWS_DRIVE_PATH_REGEX.test(path)) return null;
  path = composerFileLinkPath(encodedPath, path);
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (!path || label !== path.slice(separatorIndex + 1)) return null;
  return {
    type: "mention",
    value: path,
    source: text.slice(start, close + 1),
    start,
    end: close + 1,
  };
}

function collectMentionTokens(text: string): ComposerInlineToken[] {
  const matches: ComposerInlineToken[] = [];

  // Several unfinished links can share the same closing parenthesis. Scan that
  // destination once and try the last opening before falling back to the outer link.
  const destination = /[^)\s]*/y;
  let close = -1;
  let first: RegExpExecArray | undefined;
  let last: RegExpExecArray | undefined;
  const finishLink = () => {
    if (!first || !last || text[close] !== ")" || !/\s/.test(text[close + 1] ?? "")) return;
    const token =
      fileLinkToken(text, last, close) ?? (first !== last && fileLinkToken(text, first, close));
    if (token) matches.push(token);
  };
  for (const open of text.matchAll(FILE_LINK_OPEN_REGEX)) {
    // A comma can separate adjacent references inside a broken destination.
    if (open[1] === "," && open.index >= close) continue;
    const start = open.index + open[0].length;
    if (start > close) {
      finishLink();
      destination.lastIndex = start;
      destination.exec(text);
      close = destination.lastIndex;
      first = last = open;
    } else if (start < close) {
      last = open;
    }
  }
  finishLink();

  for (const match of text.matchAll(MENTION_TOKEN_REGEX)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const quotedPath = match[2];
    const typedPath = match[3] ?? "";
    const path =
      quotedPath !== undefined
        ? quotedPath.replace(/\\(["\\])/g, "$1")
        : withoutSentencePunctuation(typedPath);
    if (!path || (quotedPath === undefined && SCOPED_PACKAGE_REFERENCE_REGEX.test(path))) {
      continue;
    }
    const start = (match.index ?? 0) + prefix.length;
    const punctuation = quotedPath === undefined ? typedPath.length - path.length : 0;
    const end = start + fullMatch.length - prefix.length - punctuation;
    matches.push({
      type: "mention",
      value: path,
      source: text.slice(start, end),
      start,
      end,
    });
  }

  return matches;
}

export function collectComposerInlineTokens(
  text: string,
  options: CollectComposerInlineTokensOptions = {},
): ReadonlyArray<ComposerInlineToken> {
  const matches = collectMentionTokens(text);

  for (const match of text.matchAll(SKILL_TOKEN_REGEX)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const value = match[2] ?? "";
    if (!value) {
      continue;
    }
    const start = (match.index ?? 0) + prefix.length;
    const end = start + fullMatch.length - prefix.length;
    matches.push({
      type: "skill",
      value,
      source: text.slice(start, end),
      start,
      end,
    });
  }

  for (const token of options.preserveTrailingFrom ?? []) {
    if (
      token.end === text.length &&
      text.slice(token.start, token.end) === token.source &&
      !matches.some(
        (match) =>
          match.type === token.type && match.start === token.start && match.end === token.end,
      )
    ) {
      matches.push(token);
    }
  }

  const sorted = [...matches].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const resolved: ComposerInlineToken[] = [];
  let cursor = 0;
  for (const token of sorted) {
    if (token.start < cursor) continue;
    resolved.push(token);
    cursor = token.end;
  }
  return resolved;
}
