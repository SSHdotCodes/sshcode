/** `from` with `start`..`end` replaced by `text`. */
interface TextChange {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const isHighSurrogate = (text: string, index: number) => /[\uD800-\uDBFF]/.test(text[index] ?? "");

function changeBetween(from: string, to: string): TextChange {
  const shortest = Math.min(from.length, to.length);
  let start = 0;
  while (start < shortest && from[start] === to[start]) start += 1;
  if (start > 0 && isHighSurrogate(from, start - 1)) start -= 1;
  let same = 0;
  while (same < shortest - start && from[from.length - 1 - same] === to[to.length - 1 - same]) {
    same += 1;
  }
  if (same > 0 && isHighSurrogate(from, from.length - same - 1)) same -= 1;
  return { start, end: from.length - same, text: to.slice(start, to.length - same) };
}

/** Where `word` is in the changed text, when it is there once: both sides of it changed. */
function placeOfWord(change: TextChange, word: string): number {
  const at = word === "" ? -1 : change.text.indexOf(word);
  return at >= 0 && change.text.indexOf(word, at + 1) < 0 ? change.start + at : -1;
}

/**
 * Where a place in `from` is in `to`. A place inside what changed goes behind the new text, or stays
 * behind the `composed` word in front of it.
 */
export function carryDraftPosition(
  from: string,
  to: string,
  position: number,
  composed = "",
): number {
  const change = changeBetween(from, to);
  if (position <= change.start) return position;
  if (position <= change.end && from.slice(0, position).endsWith(composed)) {
    const at = placeOfWord(change, composed);
    if (at >= 0) return at + composed.length;
  }
  return Math.max(position, change.end) + to.length - from.length;
}

/**
 * The message box cannot show another window's change while an input method composes in it. What is
 * typed meanwhile (`before` to `after`, as the box shows it) goes into the message as it is by now
 * (`onto`), so neither side's words are lost.
 *
 * `composed` is the text the input method is working on. When the other change took its place away,
 * or the whole message (sent from the other window), that word is kept as a whole.
 */
export function carryDraftEdit(before: string, after: string, onto: string, composed = ""): string {
  if (before === after) return onto;
  const typed = changeBetween(before, after);
  const other = changeBetween(before, onto);
  const typedTo = typed.start + typed.text.length;
  const found = composed === "" ? -1 : after.lastIndexOf(composed, typed.start);
  const covers = found >= 0 && found + composed.length >= typedTo;
  const wordStart = covers ? found : typed.start;
  const wordEnd = covers ? found + composed.length : typedTo;
  const edit: TextChange = {
    start: wordStart,
    end: typed.end + wordEnd - typedTo,
    text: after.slice(wordStart, wordEnd),
  };
  const moved = onto.length - before.length;
  const put = (start: number, end: number) => onto.slice(0, start) + edit.text + onto.slice(end);
  if (edit.end <= other.start) return put(edit.start, edit.end);
  if (edit.start >= other.end) return put(edit.start + moved, edit.end + moved);

  const oldWord = before.slice(edit.start, edit.end);
  const at = placeOfWord(other, oldWord);
  if (at >= 0) return put(at, at + oldWord.length);
  return (
    onto.slice(0, Math.min(edit.start, other.start)) +
    other.text +
    edit.text +
    onto.slice(Math.max(edit.end, other.end) + moved)
  );
}
