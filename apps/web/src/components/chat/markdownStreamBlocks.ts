/**
 * The fragment each target in a message answers to. A streamed answer renders in blocks that do
 * not know each other's headings, so a heading repeated across blocks gets its number here, as it
 * would in a whole text. `name` is the id a numbered heading had before its number.
 */
export function numberFragments(
  targets: ReadonlyArray<{ readonly id: string; readonly name?: string | undefined }>,
): string[] {
  const ids = targets.map(({ id }) => id);
  if (new Set(ids).size === ids.length) return ids;
  const taken = new Set<string>();
  return targets.map(({ id, name = id }) => {
    let unique = name;
    for (let count = 1; taken.has(unique); count++) unique = `${name}-${count}`;
    taken.add(unique);
    return unique;
  });
}

// A definition or footnote note is used by blocks before it.
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;
// Raw HTML, container directives and display math can hold blank lines, so nothing after their
// first line is cut.
const OPEN_ENDED_SYNTAX = /^ {0,3}(?:<[A-Za-z!?/]|:::|\$\$|\\\[)/;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
// After a blank line these still continue the previous block: a list item or indented content.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text, apart from the number a repeated heading's id ends in. A cut never
 * moves while text is added at the end. Returns null when a definition ties blocks together.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (text.startsWith("\ufeff") || text.includes("\r") || DEFINITION.test(text)) return null;
  const blocks: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let fence: string | null = null;
  let fenceIndent = 0;
  let afterBlankLine = false;
  for (const line of text.split("\n")) {
    const opener = FENCE_PATTERN.exec(line)?.[1];
    if (fence !== null) {
      // A line left of an indented fence may end the list item holding it, which isn't tracked.
      if (/\S/.test(line.slice(0, fenceIndent))) break;
      if (
        opener &&
        opener[0] === fence[0] &&
        opener.length >= fence.length &&
        line.trim() === opener
      ) {
        fence = null;
      }
    } else if (line.trim() === "") {
      afterBlankLine = true;
    } else {
      if (afterBlankLine && lineStart > blockStart && !CONTINUATION_PATTERN.test(line)) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
      }
      if (OPEN_ENDED_SYNTAX.test(line)) break;
      afterBlankLine = false;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
    }
    lineStart += line.length + 1;
  }
  blocks.push(text.slice(blockStart));
  return blocks;
}

const TABLE_ROWS_PER_SECTION = 128;

const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*\|[ \t:|-]*$/m;

/** Settled answers normally render as one document. Split only candidates for a large table. */
export function mayHaveLongTable(text: string) {
  if (
    text.length < TABLE_ROWS_PER_SECTION * 2 ||
    !text.includes("|") ||
    !TABLE_DELIMITER.test(text)
  )
    return false;
  let offset = -1;
  for (let i = 0; i < TABLE_ROWS_PER_SECTION + 2; i++) {
    offset = text.indexOf("\n", offset + 1);
    if (offset < 0) return false;
  }
  return true;
}

/**
 * Each section repeats the header for the GFM parser to keep alignment and inline markup.
 * Only split independent rows. A leading pipe or a plain word cannot start a new block.
 * The last row can still be missing its first separator as it streams in.
 */
export function splitTableSections(text: string) {
  if (!text.includes("|") || text.includes("<") || !TABLE_DELIMITER.test(text)) return null;
  const lines = text.trimEnd().split("\n");
  if (
    lines.length < 2 ||
    !lines[0]!.includes("|") ||
    FENCE_PATTERN.test(lines[0]!) ||
    !TABLE_DELIMITER.test(lines[1]!)
  )
    return null;
  for (let i = 2; i < lines.length; i++) {
    const row = lines[i]!;
    if (!/^ {0,3}[|\p{L}\p{N}]/u.test(row) || /^ {0,3}\d+[.)](?:\s|$)/.test(row)) return null;
    if (i < lines.length - 1 && !row.includes("|")) return null;
  }
  if (lines.length <= TABLE_ROWS_PER_SECTION + 2) return [{ start: 2, text }];
  const header = lines[0] + "\n" + lines[1] + "\n";
  const parts = [];
  for (let i = 2; i < lines.length; i += TABLE_ROWS_PER_SECTION)
    parts.push({ start: i, text: header + lines.slice(i, i + TABLE_ROWS_PER_SECTION).join("\n") });
  return parts;
}
