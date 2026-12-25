/** The one stretch of lines in which `next` differs from `base`. */
export function changedLines(base: ReadonlyArray<string>, next: ReadonlyArray<string>) {
  const shorter = Math.min(base.length, next.length);
  let start = 0;
  while (start < shorter && base[start] === next[start]) start += 1;
  let tail = 0;
  while (tail < shorter - start && base[base.length - 1 - tail] === next[next.length - 1 - tail])
    tail += 1;
  return { start, end: base.length - tail, lines: next.slice(start, next.length - tail) };
}

/**
 * Both changes of the same text, or null when they touch the same or neighbouring lines and
 * only a person can say which one counts.
 */
export function mergeFileEdits(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const lines = base.split("\n");
  const [first, second] = [
    changedLines(lines, mine.split("\n")),
    changedLines(lines, theirs.split("\n")),
  ].sort((left, right) => left.start - right.start || left.end - right.end);
  if (!first || !second || first.end >= second.start) return null;
  return [
    ...lines.slice(0, first.start),
    ...first.lines,
    ...lines.slice(first.end, second.start),
    ...second.lines,
    ...lines.slice(second.end),
  ].join("\n");
}

/** The whole lines in which `next` differs from `text`, as one edit for the file editor. */
export function editBetween(text: string, next: string) {
  const shorter = Math.min(text.length, next.length);
  let start = 0;
  while (start < shorter && text[start] === next[start]) start += 1;
  start = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  let tail = 0;
  while (tail < shorter - start && text[text.length - 1 - tail] === next[next.length - 1 - tail])
    tail += 1;
  const end = text.length - tail;
  if (end > start && text[end - 1] !== "\n") {
    const lineEnd = text.indexOf("\n", end);
    tail = lineEnd === -1 ? 0 : text.length - lineEnd - 1;
  }
  const position = (offset: number) => {
    // The editor starts a line after a lone "\r" too.
    const before = text.slice(0, offset).split(/\r\n|\r|\n/);
    return { line: before.length - 1, character: before.at(-1)!.length };
  };
  return {
    range: { start: position(start), end: position(text.length - tail) },
    newText: next.slice(start, next.length - tail),
  };
}
