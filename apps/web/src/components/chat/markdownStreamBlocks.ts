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
