/**
 * An answer that is still being written ends anywhere: after `**`, inside a link's address, or on
 * the `-` that starts a list. Markdown reads such an end as something else, so raw symbols flash
 * and lines jump (`text` followed by `-` is a heading). `settleStreamingMarkdown` drops or closes
 * just that end, so what is shown stays the same once the rest arrives.
 */

const CONTAINER_MARKERS = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*/;
const FENCE_LINE =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(`{3,}|~{3,})(.*)$/gm;
const DISPLAY_MATH_OPEN = /^[ \t>]*(?:\$\$|\\\[)/m;
const DISPLAY_MATH_TOKEN = /^[ \t>]*(\$\$|\\\[)|\$\$|\\\]/gm;
// A line that only holds the start of a block: a rule or underline, a number, a heading mark, a
// fence, a checkbox or an opening tag. Matched against trimmed content so whitespace cannot backtrack.
const UNDECIDED_LINE =
  /^(?:[-*_=+\t ]+|\d{1,9}[.)]?|#{1,6}|`+|~+|\[[ xX]?\]?|<[/!]?[A-Za-z][^<>]{0,200}|<[/!]?)$/;
const TABLE_DELIMITER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const PARTIAL_TAG = /^<\/?[A-Za-z][^<>\n]{0,200}$/;
const BLOCK_START_AT = /[ \t]*(?:>|[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|\|)/y;
const LITERAL_URL = /https?:\/\/\S*/y;
const LITERAL_MATH = /\$(?![\s$])[^$\n`]*[^\s$\\]\$(?!\d)/y;
// An address with its title, or a path, which agents write with its spaces.
const MAY_BE_ADDRESS = /^(?:\S*(?:\s\S*)?|(?:~?\/|[A-Za-z]:\\)[^\n]*)$/;
// Text that never gets its closing mark must not stay hidden or styled for long.
const MAX_HELD_CHARS = 2_000;
const MAX_ITALIC_CHARS = 160;
const MAX_OPEN_EMPHASIS = 8;
// Scanned again for every piece that arrives.
const MAX_INLINE_CHARS = 20_000;

const lineStartOf = (text: string, index: number) => text.lastIndexOf("\n", index - 1) + 1;

interface Fences {
  /** The fence still open at the end of the text. */
  readonly open: { readonly mark: string; readonly start: number } | null;
  /** Where the last closed code block ends. */
  readonly closedEnd: number;
}

function findFences(text: string, line = FENCE_LINE): Fences {
  let open: { mark: string; start: number } | null = null;
  let closedEnd = 0;
  if (!text.includes("```") && !text.includes("~~~")) return { open, closedEnd };
  for (const match of text.matchAll(line)) {
    const mark = match[1]!;
    const rest = match[2]!;
    if (open === null) {
      // A backtick fence's info string has no backtick: "```a``` is inline" is a code span.
      if (mark[0] === "~" || !rest.includes("`")) open = { mark, start: match.index };
    } else if (mark[0] === open.mark[0] && mark.length >= open.mark.length && !rest.trim()) {
      open = null;
      closedEnd = match.index + match[0].length;
    }
  }
  return { open, closedEnd };
}

/** A quoted or listed fence cannot swallow the next top-level message in a transcript. */
export function mayHaveOpenTopLevelFence(text: string): boolean {
  return findFences(text, /^ {0,3}(`{3,}|~{3,})(.*)$/gm).open !== null;
}

/** Drops a fence that is still being typed from the end of an open code block. */
function settleOpenFence(text: string, fence: { mark: string; start: number }): string {
  const lineStart = lineStartOf(text, text.length);
  // The language after an opening fence is known once its line ends.
  if (fence.start >= lineStart) {
    return text.length - fence.start < MAX_HELD_CHARS ? text.slice(0, fence.start) : text;
  }
  if (text.length - lineStart >= MAX_HELD_CHARS) return text;
  const line = text.slice(lineStart).trim();
  if (!line) return text;
  const markChar = fence.mark[0];
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== markChar) return text;
  }
  return text.slice(0, lineStart);
}

/** A display formula at the start of a line, until its closing mark arrives. */
function openDisplayMath(text: string): number | null {
  if (!text.includes("$$") && !text.includes("\\[")) return null;
  if (!DISPLAY_MATH_OPEN.test(text)) return null;
  let open: { close: string; start: number } | null = null;
  DISPLAY_MATH_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DISPLAY_MATH_TOKEN.exec(text)) !== null) {
    if (open) {
      if (match[0].endsWith(open.close)) open = null;
    } else if (match[1]) {
      open = { close: match[1] === "$$" ? "$$" : "\\]", start: match.index };
    }
  }
  return open && text.length - open.start < MAX_HELD_CHARS ? open.start : null;
}

/** Drops last lines that do not show yet what block they start. */
function dropUndecidedLines(text: string): string {
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  const lineStart = lineStartOf(text, end);
  if (end - lineStart >= MAX_HELD_CHARS) return text;
  const content = text.slice(lineStart, end).replace(CONTAINER_MARKERS, "");
  const trimmed = content.trimEnd();
  if (end === text.length && end > lineStart && (!trimmed || UNDECIDED_LINE.test(trimmed)))
    return text.slice(0, lineStart);
  if (!content.startsWith("|")) return text;
  // A header row is a table only once the row of dashes below it is complete.
  const rowAbove = (start: number) => {
    const aboveStart = lineStartOf(text, start - 1);
    const above = text.slice(aboveStart, Math.max(aboveStart, start - 1));
    return above.replace(CONTAINER_MARKERS, "").startsWith("|") ? aboveStart : null;
  };
  const header = lineStart > 0 ? rowAbove(lineStart) : null;
  if (header === null) return text.slice(0, lineStart);
  if (header > 0 && rowAbove(header) !== null) return text;
  if (text.length - header >= MAX_HELD_CHARS) return text;
  const cells = (row: string) => row.replace(/\\\|/g, "").split("|").length;
  const complete =
    TABLE_DELIMITER.test(content) &&
    cells(content) >= cells(text.slice(header, lineStart - 1).trimEnd());
  if (complete || !/^[|:\- \t]*$/.test(content)) return text;
  return text.slice(0, header);
}

/** Start of the paragraph, list item, heading or table cell the text ends in. */
function lastInlineStart(text: string): number {
  let start = lineStartOf(text, text.length);
  while (start > 0 && text.length - start <= MAX_INLINE_CHARS) {
    BLOCK_START_AT.lastIndex = start;
    if (BLOCK_START_AT.test(text)) break;
    const above = lineStartOf(text, start - 1);
    const line = text.slice(above, start - 1);
    if (!line.trim() || /^[ \t]*(?:#{1,6}[ \t]|\||`{3}|~{3})/.test(line)) break;
    start = above;
  }
  if (text.length - start > MAX_INLINE_CHARS && !/^[ \t>]*\|/.test(text.slice(start, start + 64))) {
    return start;
  }
  const line = text.slice(start);
  const markers = CONTAINER_MARKERS.exec(line)![0].length;
  if (line[markers] !== "|") return start + markers;
  let cell = markers;
  for (let index = markers; index < line.length; index += 1)
    if (line[index] === "\\") index += 1;
    else if (line[index] === "|") cell = index + 1;
  return start + cell;
}

const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);
const isPunctuation = (char: string | undefined) =>
  char !== undefined && /[\p{P}\p{S}]/u.test(char);

function buildSettledSlice(source: string, limit: number, omitted: ReadonlySet<number>): string {
  if (omitted.size === 0) return source.slice(0, limit);
  const parts: string[] = [];
  let segmentStart = 0;
  for (const skipped of omitted) {
    if (skipped >= limit) break;
    if (skipped > segmentStart) parts.push(source.slice(segmentStart, skipped));
    segmentStart = skipped + 1;
  }
  if (segmentStart < limit) parts.push(source.slice(segmentStart, limit));
  return parts.join("");
}

function charBefore(source: string, at: number, omitted: ReadonlySet<number>): string | undefined {
  for (let i = at - 1; i >= 0; i -= 1) {
    if (!omitted.has(i)) return source[i];
  }
  return undefined;
}

/** Closes emphasis and code, and shows a link's words without its half-written address. */
function settleInline(source: string, codeEnd: string): string {
  const open: Array<{ mark: string; at: number }> = [];
  const byMark: Record<string, number[]> = {
    "*": [],
    "**": [],
    _: [],
    __: [],
    "~~": [],
  };
  const lastOf = (mark: string): number => {
    const stack = byMark[mark];
    if (!stack) return -1;
    while (stack.length > 0 && stack[stack.length - 1]! >= open.length) stack.pop();
    return stack.length > 0 ? stack[stack.length - 1]! : -1;
  };
  const lastOfChar = (char: string, maxLen: number): number => {
    const single = lastOf(char);
    if (maxLen < 2) return single;
    const double = lastOf(char + char);
    return Math.max(single, double);
  };

  let closeBracket: Int32Array | null = null;
  let closeParen: Int32Array | null = null;
  if (source.includes("[") || source.includes("](")) {
    closeBracket = new Int32Array(source.length).fill(-1);
    closeParen = new Int32Array(source.length).fill(-1);
    const bracketStack: number[] = [];
    const parenStack: number[] = [];
    for (let i = 0; i < source.length; i += 1) {
      const c = source[i];
      if (c === "\\") {
        i += 1;
      } else if (c === "[") {
        bracketStack.push(i);
      } else if (c === "]" && bracketStack.length > 0) {
        closeBracket[bracketStack.pop()!] = i;
      } else if (c === "(") {
        parenStack.push(i);
      } else if (c === ")" && parenStack.length > 0) {
        closeParen[parenStack.pop()!] = i;
      }
    }
  }

  const lastDollar = source.lastIndexOf("$");
  const omitted = new Set<number>();
  let limit = source.length;
  let closing = "";
  let index = 0;
  let lastKeptChar: string | undefined;
  let lastKeptIndex = -1;

  scan: while (index < limit) {
    const char = source[index]!;
    if (char === "\\") {
      if (index === limit - 1) {
        limit -= 1;
        break;
      }
      lastKeptChar = source[index + 1];
      lastKeptIndex = index + 1;
      index += 2;
      continue;
    }
    if (char === "<" && limit - index <= 203 && PARTIAL_TAG.test(source.slice(index, limit))) {
      limit = index;
      break;
    }
    if (char === "`") {
      let runEnd = index;
      while (runEnd < limit && source[runEnd] === "`") runEnd += 1;
      const runLen = runEnd - index;
      let pos = runEnd;
      let closeAt = -1;
      while (pos < limit) {
        const found = source.indexOf("`", pos);
        if (found < 0 || found >= limit) break;
        let foundEnd = found;
        while (foundEnd < limit && source[foundEnd] === "`") foundEnd += 1;
        if (foundEnd - found === runLen) {
          closeAt = found;
          break;
        }
        pos = foundEnd;
      }
      if (closeAt >= 0) {
        lastKeptChar = "`";
        lastKeptIndex = closeAt + runLen - 1;
        index = closeAt + runLen;
        continue;
      }
      if (limit - index >= MAX_HELD_CHARS) {
        lastKeptChar = "`";
        lastKeptIndex = runEnd - 1;
        index = runEnd;
        continue;
      }
      let codeEndPos = limit;
      while (codeEndPos > runEnd && source[codeEndPos - 1] === "`") codeEndPos -= 1;
      if (!source.slice(runEnd, codeEndPos).trim()) {
        limit = index;
      } else {
        limit = codeEndPos;
        closing = codeEnd + source.slice(index, runEnd);
      }
      break;
    }
    // Marks inside an address or a formula are part of it.
    if (char === "h") {
      LITERAL_URL.lastIndex = index;
      const match = LITERAL_URL.exec(source);
      if (match) {
        const end = Math.min(index + match[0].length, limit);
        lastKeptChar = source[end - 1];
        lastKeptIndex = end - 1;
        index = end;
        continue;
      }
    } else if (char === "$" && index < lastDollar) {
      LITERAL_MATH.lastIndex = index;
      const match = LITERAL_MATH.exec(source);
      if (match && index + match[0].length <= limit) {
        const end = index + match[0].length;
        lastKeptChar = source[end - 1];
        lastKeptIndex = end - 1;
        index = end;
        continue;
      }
    }
    if (char === "[") {
      const image = lastKeptChar === "!";
      const start = image ? lastKeptIndex : index;
      const rawEnd = closeBracket![index]!;
      const end = rawEnd >= 0 && rawEnd < limit ? rawEnd : limit;
      const beforeStart = image ? charBefore(source, start, omitted) : lastKeptChar;
      const starts = isSpace(beforeStart) || /[([{*_~"'|]/.test(beforeStart!);
      const withinHold = limit - start < MAX_HELD_CHARS;
      if (end >= limit - 1) {
        // The label, or whether an address follows it, is not known yet.
        if (withinHold && (image || source[index + 1] === "^" || index === limit - 1)) {
          limit = start;
          break;
        }
        if (withinHold && starts && !isSpace(source[index + 1])) {
          omitted.add(index);
          limit = end;
          index += 1;
          continue;
        }
        lastKeptChar = char;
        lastKeptIndex = index;
        index += 1;
        continue;
      }
      if (source[end + 1] === "(") {
        const rawClose = closeParen![end + 1]!;
        const close = rawClose >= 0 && rawClose < limit ? rawClose : limit;
        if (withinHold && close >= limit && MAY_BE_ADDRESS.test(source.slice(end + 2, limit))) {
          if (image) {
            limit = start;
            break;
          }
          omitted.add(index);
          limit = end;
          index += 1;
          continue;
        }
        if (close < limit && image) {
          lastKeptChar = ")";
          lastKeptIndex = close;
          index = close + 1;
          continue;
        }
      }
      lastKeptChar = char;
      lastKeptIndex = index;
      index += 1;
      continue;
    }
    if (char === "]" && source[index + 1] === "(") {
      const rawClose = closeParen![index + 1]!;
      const close = rawClose >= 0 && rawClose < limit ? rawClose : -1;
      if (close < 0) {
        lastKeptChar = char;
        lastKeptIndex = index;
        index += 1;
      } else {
        lastKeptChar = ")";
        lastKeptIndex = close;
        index = close + 1;
      }
      continue;
    }
    if (char === "*" || char === "_" || char === "~") {
      let end = index;
      while (end < limit && source[end] === char) end += 1;
      const length = end - index;
      const before = lastKeptChar;
      const after = end < limit ? source[end] : undefined;
      if (end === limit) {
        const openerIndex = lastOfChar(char, 2);
        const opener = openerIndex >= 0 ? open[openerIndex] : undefined;
        const closes = opener !== undefined && !isSpace(before);
        // Marks at the very end open something, or are half of what closes it.
        if (!closes || length < opener.mark.length) {
          if (limit - index < MAX_HELD_CHARS && (char !== "_" || closes)) limit = index;
          break;
        }
      }
      const canOpen =
        !isSpace(after) &&
        (!isPunctuation(after) || isSpace(before) || isPunctuation(before)) &&
        (char !== "_" || isSpace(before) || /[([{"'*~>:—–-]/.test(before!));
      const canClose = !isSpace(before);
      let left = length;
      while (left > 0 && open.length > 0) {
        const at = canClose ? lastOfChar(char, left) : -1;
        if (at < 0) break;
        left -= open[at]!.mark.length;
        open.length = at;
      }
      // `~` alone is a tilde, and a glob such as `**/*.ts` opens nothing.
      if (left > 0 && canOpen && after !== "/" && after !== "." && (char !== "~" || left === 2)) {
        if (left >= 3) {
          byMark[char]!.push(open.length);
          open.push({ mark: char, at: end });
        }
        const mark = char.repeat(Math.min(left, 2));
        byMark[mark]!.push(open.length);
        open.push({ mark, at: end });
      }
      lastKeptChar = char;
      lastKeptIndex = end - 1;
      index = end;
      continue scan;
    }
    lastKeptChar = char;
    lastKeptIndex = index;
    index += 1;
  }

  let lastNewline = source.lastIndexOf("\n", limit - 1);
  let lastNonSpace = limit - 1;
  const syncLastNonSpace = () => {
    if (lastNonSpace >= limit) lastNonSpace = limit - 1;
    while (lastNonSpace >= 0 && (omitted.has(lastNonSpace) || /\s/.test(source[lastNonSpace]!))) {
      lastNonSpace -= 1;
    }
  };
  syncLastNonSpace();

  const finalLength = limit;
  const pendingMarks: string[] = [];
  for (let i = open.length - 1; i >= 0; i -= 1) {
    const { mark, at } = open[i]!;
    if (at > limit) continue;
    const maxDistance = mark.length === 1 ? MAX_ITALIC_CHARS : MAX_HELD_CHARS;
    // A single `_` or `*` far back is more likely a name or a sum than unfinished italics.
    if (finalLength - at > maxDistance || (mark.length === 1 && at <= lastNewline)) continue;
    if (lastNonSpace < at) {
      limit = at - mark.length;
      if (lastNewline >= limit) lastNewline = source.lastIndexOf("\n", limit - 1);
      syncLastNonSpace();
    } else {
      pendingMarks.push(mark);
    }
  }
  if (pendingMarks.length <= MAX_OPEN_EMPHASIS) {
    for (const mark of pendingMarks) closing += mark;
  }
  const text = buildSettledSlice(source, limit, omitted);
  return closing ? text.trimEnd() + closing : text;
}

/**
 * The text to render while an answer streams. A finished answer is rendered as written.
 * `codeEnd` goes before the mark that closes unfinished inline code: a space keeps the phone's
 * native renderer from taking half a path for a file link.
 */
export function settleStreamingMarkdown(text: string, codeEnd = ""): string {
  const { open, closedEnd } = findFences(text);
  if (open) return settleOpenFence(text, open);
  // Dropping a complete closing fence would apply inline formatting to the code above it.
  if (closedEnd === text.length) return text;
  const math = openDisplayMath(text.slice(closedEnd));
  if (math !== null) return text.slice(0, closedEnd + math);
  const decided = dropUndecidedLines(text);
  const start = lastInlineStart(decided);
  if (decided.length - start > MAX_INLINE_CHARS) return decided;
  return decided.slice(0, start) + settleInline(decided.slice(start), codeEnd);
}
