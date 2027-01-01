import {
  formatFilePathPosition,
  parseFileUrlHref,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import { bareUrlLength } from "@t3tools/shared/markdownLinks";
import { stripSlashPrefixedWindowsDrive } from "@t3tools/shared/path";

import { isMacPlatform } from "./lib/utils";

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/giu;
// Node prints the files of ES modules this way in a stack trace.
const FILE_URL_PATTERN = /file:\/\/(?:localhost)?\/[^\s"'`<>]+/giu;
const PARENTHESIZED_LOCATION = String.raw`\((\d+)(?:,(\d+))?\)`;
// Maven's `A.java:[12,5]`.
const MAVEN_LOCATION = String.raw`:\[(\d+),(\d+)\]`;
const PATH_LOCATION = String.raw`(?:${MAVEN_LOCATION}|(?::\d+){0,2})`;
const COMPILER_DIAGNOSTIC = String.raw`:\s+(?:fatal\s+)?(?:error|warning)\s+[A-Za-z]+\d+:`;
// Below the first folder a name may also be a router's: `(auth)`, `[id]`, `@modal`, `$id`, `+page`.
// Letters stop at Latin ones: Chinese or Japanese text stands next to a path without a space.
const PATH_WORD = String.raw`[\w.\p{sc=Latin}\p{M}-]`;
const PATH_SEGMENT = String.raw`(?:\([\w.-]+\)|\[{1,2}[\w.=-]+\]{1,2}|[@$+]?${PATH_WORD})(?:[@$+]?${PATH_WORD})*`;
// A path with any other letter ends with the ending of its name: `docs/요약.md에`.
const OTHER_LETTER = String.raw`(?!\p{sc=Latin})[\p{L}\p{M}]`;
const ANY_WORD = String.raw`[\w.\p{L}\p{M}-]`;
const ANY_SEGMENT = String.raw`(?:(?!\.[A-Za-z]\w*[^\s\w./:-])${ANY_WORD})+`;
const OTHER_LETTERS_PATH = [
  String.raw`(?:(?<=^|\s)${ANY_WORD}*${OTHER_LETTER}\/`,
  String.raw`|${PATH_WORD}+\/(?=(?:${ANY_WORD}|\/)*?${OTHER_LETTER}))`,
  String.raw`(?:${ANY_SEGMENT}\/)*${ANY_SEGMENT}\.[A-Za-z]\w*(?![\w/-])${PATH_LOCATION}`,
].join("");
// `main.go:12:` as go, gcc, make and grep start a line with a file of the same folder. In the middle
// of one only a column tells it from an address: `example.com:443`.
const FILE_WITH_LINE = [
  String.raw`(?<=^|[\s(])${ANY_WORD}+\.[A-Za-z]\w*${MAVEN_LOCATION}`,
  String.raw`(?=[\w.])(?<=^\s*)(?:[\w.-]+\.[A-Za-z]\w*|(?:GNUm|[Mm])akefile):\d+(?=:)(?!:\d)`,
  String.raw`(?<=^|[\s(])[\w.-]+\.[A-Za-z]\w*:\d+:\d+(?![\w.]|:\d)`,
].join("|");
// A connection error can also start with a name and a number followed by a colon.
// Keep source extensions such as .cc and .pl even though they are also domains.
const BARE_HOST_PORT =
  /^[a-z0-9][\w.-]*\.(?:com|org|net|io|edu|gov|dev|cloud|internal|local):\d+$/iu;
const FILE_PATH_PATTERN = new RegExp(
  [
    String.raw`(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/]|\\\\)[^\s"'\x60<>]+`,
    OTHER_LETTERS_PATH,
    FILE_WITH_LINE,
    String.raw`${PATH_WORD}+(?:\/${PATH_SEGMENT})+(?:${PARENTHESIZED_LOCATION}(?=:)|${PATH_LOCATION})`,
    String.raw`(?<![\w.-])[A-Za-z0-9._-]+\.[A-Za-z][A-Za-z0-9_-]*${PARENTHESIZED_LOCATION}(?=${COMPILER_DIAGNOSTIC})`,
  ].join("|"),
  "gu",
);
const PARENTHESIZED_POSITION = new RegExp(String.raw`(?<![\\/])${PARENTHESIZED_LOCATION}$`, "u");
// Behind a file's ending a number in brackets is a line; `report(1)` is a name.
const POSITION_AFTER_ENDING = new RegExp(String.raw`\.[A-Za-z]\w*${PARENTHESIZED_LOCATION}$`, "u");
const MAVEN_POSITION = new RegExp(`${MAVEN_LOCATION}$`, "u");
const COMPILER_DIAGNOSTIC_SUFFIX = new RegExp(`^${COMPILER_DIAGNOSTIC}`, "u");
const PHP_STACK_FRAME_PREFIX = /^\s*#\d+\s+$/u;
// Python quotes the entire path, including spaces. Skip pseudo-files such as <stdin>.
const TRACEBACK_PATH = /(?<=\bFile ")[^"<>\r\n]+(?=", line \d+\b)/gu;
// Python, then Perl and PHP, then fish.
const LINE_AFTER_PATH = /^(?:",| on)? (?:line |\(line )(\d+)\b/u;
// Git names the sides a/ and b/, or c/, i/, o/ and w/ with `diff.mnemonicPrefix`.
const GIT_DIFF_LINE = /^(?:diff --git [abciow]\/(.+) |(?:---|\+\+\+) )[abciow]\/(.+?)\s*$/u;
const FILE_TIME = /\s\d{4}-\d\d-\d\d \d\d:\d\d/u;
const TRAILING_PUNCTUATION_PATTERN = /[.,;!?]+$/;
// Paths also drop a trailing colon: compilers end `file:line:col:` with one.
const TRAILING_PATH_PUNCTUATION_PATTERN = /[.,;:!?。，、；：！？]+$/;
const OPENED_BY = new Map([
  ["）", "（"],
  ["」", "「"],
  ["』", "『"],
  ["】", "【"],
  ["》", "《"],
  ["”", "“"],
]);

const PATH_BEFORE_TEXT = new RegExp(
  [
    String.raw`^.*?\.\w+(?::\d+){0,2}(?=[。，、；：！？][^\\/]*$)`,
    String.raw`^.*?\.[A-Za-z]\w*(?::\d+){0,2}(?=[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}][^\\/.]*\.?$)`,
  ].join("|"),
  "u",
);

/**
 * How much of a run of text without spaces, which starts with a path, is that path: Chinese,
 * Japanese and Korean text goes on right behind one, and a program draws its boxes there.
 */
function pathLength(run: string): number {
  const open: string[] = [];
  for (let index = 0; index < run.length; index++) {
    const character = run[index]!;
    const opener = OPENED_BY.get(character);
    if (opener === undefined ? /[\u2500-\u257f]/u.test(character) : open.pop() !== opener)
      return index;
    if ("（「『【《“".includes(character)) open.push(character);
  }
  // In a name a comma or letter is likelier than behind one, unless it has its ending already.
  return PATH_BEFORE_TEXT.exec(run)?.[0].length ?? run.length;
}

function trimClosingDelimiters(value: string, kind: TerminalLinkKind): string {
  let output = value.replace(
    kind === "path" ? TRAILING_PATH_PUNCTUATION_PATTERN : TRAILING_PUNCTUATION_PATTERN,
    "",
  );
  if (output.length === 0) return output;

  const trimUnbalanced = (open: string, close: string) => {
    while (output.endsWith(close)) {
      const opens = output.split(open).length - 1;
      const closes = output.split(close).length - 1;
      if (opens >= closes) return;
      output = output.slice(0, -1);
    }
  };

  trimUnbalanced("(", ")");
  trimUnbalanced("[", "]");
  trimUnbalanced("{", "}");
  return output;
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

// A run without spaces can hold both sides of a redirect, or a whole chain.
// Consume each run once. Looking for the end again at every arrow is quadratic.
function collectUrls(line: string): TerminalLinkMatch[] {
  const matches: TerminalLinkMatch[] = [];
  for (const match of line.matchAll(URL_PATTERN)) {
    // The pattern stops at >, the second half of -> or =>. A trailing - or =
    // on its own can be part of the address.
    const raw = match[0];
    const run =
      /[-=]$/.test(raw) && /^>https?:\/\//iu.test(line.slice(match.index + raw.length))
        ? raw.slice(0, -1)
        : raw;
    let offset = 0;
    while (offset < run.length) {
      const rest = run.slice(offset);
      const cut = bareUrlLength(rest);
      const text = trimClosingDelimiters(rest.slice(0, cut), "url");
      const start = match.index + offset;
      matches.push({ kind: "url", start, end: start + text.length, text });
      if (cut === rest.length) break;
      const next = rest.slice(cut).search(/https?:\/\/(?=.)/iu);
      if (next < 0) break;
      offset += cut + next;
    }
  }
  return matches;
}

function collectPathMatches(
  line: string,
  pattern: RegExp,
  existing: TerminalLinkMatch[],
): TerminalLinkMatch[] {
  const matches: TerminalLinkMatch[] = [];
  for (const rawMatch of line.matchAll(pattern)) {
    const raw = rawMatch[0];
    const start = rawMatch.index;
    if (pattern === FILE_PATH_PATTERN && BARE_HOST_PORT.test(raw)) continue;

    const trimmed = trimClosingDelimiters(raw.slice(0, pathLength(raw)), "path");
    if (trimmed.length === 0 || isTerminalUrl(trimmed)) continue;

    const end = start + trimmed.length;
    const lineAfterPath = LINE_AFTER_PATH.exec(line.slice(end))?.[1];
    // Without an ending, only a compiler diagnostic or a PHP stack frame says it is a line.
    const isLocation =
      POSITION_AFTER_ENDING.test(trimmed) ||
      (line[end] === ":" &&
        (COMPILER_DIAGNOSTIC_SUFFIX.test(line.slice(end)) ||
          PHP_STACK_FRAME_PREFIX.test(line.slice(0, start))));
    const located = isLocation
      ? trimmed.replace(PARENTHESIZED_POSITION, (_, row: string, column?: string) =>
          column === undefined ? `:${row}` : `:${row}:${column}`,
        )
      : trimmed;
    const text = located.replace(MAVEN_POSITION, ":$1:$2");
    const candidate: TerminalLinkMatch = {
      kind: "path",
      text: lineAfterPath === undefined ? text : `${text}:${lineAfterPath}`,
      start,
      end,
    };

    const collides = [...existing, ...matches].some((other) => overlaps(candidate, other));
    if (collides) continue;

    matches.push(candidate);
  }

  return matches;
}

/** The path a `file:` address names, with its line and column, whatever computer it names. */
export function terminalFileUrlPath(uri: string): string | null {
  const file = parseFileUrlHref(uri.replace(/^file:\/\/[^/]*/iu, "file://"));
  if (file === null) return null;
  let path = file.path;
  try {
    path = stripSlashPrefixedWindowsDrive(decodeURIComponent(path));
  } catch {
    // A name with a bare percent sign is meant as it stands.
  }
  return formatFilePathPosition(splitFilePathPosition(path, file.hash));
}

/** Paths in a folder whose own name has a space, where any other path would end. */
function spacedFolderPattern(folder: string): RegExp {
  const root = folder.replace(/[\\/]+$/u, "").replace(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);
  // `/my app2` and `/my app.bak` are other folders; `/my app.` ends a sentence.
  return new RegExp(
    String.raw`(?<![^\s"'\x60<>(=:[{])${root}(?:[\\/][^\s"'\x60<>]*|(?=[.,;:!?]*(?:$|[\s"'\x60<>)\]}])))`,
    "gu",
  );
}

/** The files a line of `git diff` names, without the side Git writes before each. */
function gitDiffFiles(line: string): TerminalLinkMatch[] {
  const [, before, after] = GIT_DIFF_LINE.exec(line) ?? [];
  // `diff -u a/x b/x` compares two real folders. Only it says when each file changed.
  if (after === undefined || FILE_TIME.test(after)) return [];
  const afterEnd = line.trimEnd().length;
  const beforeStart = "diff --git a/".length;
  return [
    ...(before === undefined
      ? []
      : [
          {
            kind: "path" as const,
            text: before,
            start: beforeStart,
            end: beforeStart + before.length,
          },
        ]),
    { kind: "path", text: after, start: afterEnd - after.length, end: afterEnd },
  ];
}

/** `folder` is the one the terminal was opened in. */
export function extractTerminalLinks(line: string, folder = ""): TerminalLinkMatch[] {
  const urlMatches = collectUrls(line);
  const fileUrlMatches = collectPathMatches(line, FILE_URL_PATTERN, urlMatches).map((match) => ({
    ...match,
    text: terminalFileUrlPath(match.text) ?? match.text,
  }));
  const matches = [...urlMatches, ...fileUrlMatches];
  if (matches.length === 0) matches.push(...gitDiffFiles(line));
  if (line.includes('File "')) matches.push(...collectPathMatches(line, TRACEBACK_PATH, matches));
  if (/\s/u.test(folder) && line.includes(folder))
    matches.push(...collectPathMatches(line, spacedFolderPattern(folder), matches));
  matches.push(...collectPathMatches(line, FILE_PATH_PATTERN, matches));
  return matches.toSorted((a, b) => a.start - b.start);
}

export function isTerminalUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (true) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
