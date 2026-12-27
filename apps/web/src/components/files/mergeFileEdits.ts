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

interface Change {
  readonly start: number;
  readonly end: number;
  readonly lines: ReadonlyArray<string>;
}

/** More differences than this count as one change from the first to the last of them. */
const MAX_DIFFERENCES = 1_000;

/** Every stretch of lines in which `next` differs from `base` (Myers' shortest edit). */
function changes(base: ReadonlyArray<string>, next: ReadonlyArray<string>): Change[] {
  const whole = changedLines(base, next);
  const offset = whole.start;
  const from = base.slice(offset, whole.end);
  const to = whole.lines;
  if (from.length === 0 || to.length === 0) return from.length === to.length ? [] : [whole];
  // reached[k] is how far into `from` the best path on diagonal k (from minus to) came.
  let reached = new Map([[1, 0]]);
  const steps: Array<Map<number, number>> = [];
  const down = (k: number, d: number) =>
    k === -d || (k !== d && (reached.get(k - 1) ?? -1) < (reached.get(k + 1) ?? -1));
  let done = false;
  for (let d = 0; !done; d += 1) {
    if (d > MAX_DIFFERENCES) return [whole];
    steps.push(reached);
    const following = new Map(reached);
    for (let k = -d; k <= d; k += 2) {
      let x = down(k, d) ? reached.get(k + 1)! : reached.get(k - 1)! + 1;
      while (x < from.length && x - k < to.length && from[x] === to[x - k]) x += 1;
      following.set(k, x);
      if (x >= from.length && x - k >= to.length) {
        done = true;
        break;
      }
    }
    reached = following;
  }
  // Walk back from the end. Steps that touch each other are one change.
  const found: Array<{ start: number; end: number; toStart: number; toEnd: number }> = [];
  let x = from.length;
  let y = to.length;
  for (let d = steps.length - 1; d > 0; d -= 1) {
    reached = steps[d]!;
    const k = x - y;
    const added = down(k, d);
    const beforeX = reached.get(added ? k + 1 : k - 1)!;
    const beforeY = beforeX - (added ? k + 1 : k - 1);
    const endX = added ? beforeX : beforeX + 1;
    const endY = added ? beforeY + 1 : beforeY;
    const later = found.at(-1);
    if (later && later.start === endX && later.toStart === endY) {
      later.start = beforeX;
      later.toStart = beforeY;
    } else found.push({ start: beforeX, end: endX, toStart: beforeY, toEnd: endY });
    x = beforeX;
    y = beforeY;
  }
  return found.toReversed().map(({ start, end, toStart, toEnd }) => ({
    start: start + offset,
    end: end + offset,
    lines: to.slice(toStart, toEnd),
  }));
}

/**
 * Both changes of the same text, or null when they touch the same or neighbouring lines and
 * only a person can say which one counts. With `keepMine` the person did: mine wins only where
 * the two collide, and everything else somebody changed in the file stays.
 */
export function mergeFileEdits(base: string, mine: string, theirs: string): string | null;
export function mergeFileEdits(
  base: string,
  mine: string,
  theirs: string,
  options: { readonly keepMine: true },
): string;
export function mergeFileEdits(
  base: string,
  mine: string,
  theirs: string,
  options?: { readonly keepMine: true },
): string | null {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const lines = base.split("\n");
  const own = changes(lines, mine.split("\n"));
  const others = changes(lines, theirs.split("\n")).filter(
    (other) =>
      !own.some(
        (change) =>
          change.start === other.start &&
          change.end === other.end &&
          change.lines.join("\n") === other.lines.join("\n") &&
          change.lines.length === other.lines.length,
      ),
  );
  const kept: Change[] = [];
  for (const other of others) {
    if (!options) {
      if (own.some((change) => change.end >= other.start && other.end >= change.start)) return null;
    } else if (other.lines.length === 0 || other.lines.length === other.end - other.start) {
      // The diff groups consecutive replacements or deletions. Only drop the lines
      // touched on both sides. A rewrite that changes the line count has no such mapping.
      let start = other.start;
      const keepUntil = (end: number) => {
        if (start < end) {
          kept.push({
            start,
            end,
            lines: other.lines.slice(start - other.start, end - other.start),
          });
        }
      };
      for (const change of own) {
        if (change.end <= start) continue;
        if (change.start >= other.end) break;
        keepUntil(change.start);
        start = change.end;
      }
      keepUntil(other.end);
      continue;
    } else if (
      own.some(
        (change) =>
          (change.end > other.start && other.end > change.start) ||
          (change.start === other.start && change.end === other.end),
      )
    )
      continue;
    kept.push(other);
  }
  const merged: string[] = [];
  let at = 0;
  for (const change of [...own, ...kept].sort((a, b) => a.start - b.start || a.end - b.end)) {
    for (; at < change.start; at += 1) merged.push(lines[at]!);
    for (const line of change.lines) merged.push(line);
    at = change.end;
  }
  for (; at < lines.length; at += 1) merged.push(lines[at]!);
  return merged.join("\n");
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
