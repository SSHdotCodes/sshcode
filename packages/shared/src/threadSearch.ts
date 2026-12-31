/** Matches one title or workspace field, including prefixes and partial identifiers. */
export function makeThreadSearchContextMatcher(query: string): (field: string) => boolean {
  const fold = (text: string) =>
    text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
  const phrase = fold(query);
  if (!phrase) return () => false;
  // With one word, every prefix match is already a substring. Keep punctuation literal too.
  if (!phrase.includes(" ") || /[^\p{L}\p{N}\s]/u.test(phrase))
    return (field) => fold(field).includes(phrase);
  const terms = phrase.match(/[\p{L}\p{N}]+/gu) ?? [];
  return (field) => {
    const normalized = fold(field);
    if (normalized.includes(phrase)) return true;
    const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
    return terms.every((term) => words.some((word) => word.startsWith(term)));
  };
}

/**
 * Scratch chats get folders named `YYYY-MM-DD-<first message words>-<id>`.
 * Only the words say what the chat is about; the date and id match everything.
 */
export function threadSearchFolderName(name: string): string {
  const dated = /^\d{4}-\d{2}-\d{2}(?:-|$)/;
  return dated.test(name) ? name.replace(dated, "").replace(/-[a-z0-9]{8}$/, "") : name;
}

/** Scores distinct title words. A complete phrase beats the same words in any other order. */
export function makeThreadSearchTitleStrength(query: string): (title: string) => number {
  const fold = (text: string) =>
    text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
  const phrase = fold(query);
  const terms = [...new Set(phrase.match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 20);
  // Single-word searches already distinguish title matches through the about tier.
  if (terms.length < 2) return () => 0;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wholePhrase = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u");
  return (title) => {
    const normalized = fold(title);
    if (wholePhrase.test(normalized)) return terms.length + 1;
    const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
    return terms.filter((term) =>
      words.some((word) => word === term || (term.length >= 3 && word.startsWith(term))),
    ).length;
  };
}

/** Words that hold a question together. A search has to find them only when there is nothing else. */
export const SEARCH_FILLER_WORDS: ReadonlyArray<string> = (
  "a about an and any are at be but by can chat chats conversation did do does for from had has " +
  "have how i in is it its me my of on or our session so some something talk talked talking that " +
  "the their them there these they this thread to us was we were what when where which who why " +
  "with you your"
).split(" ");

/** Whether one letter too many, too few or wrong, or two swapped ones, tell the words apart. */
export function isOneEditApart(left: string, right: string): boolean {
  if (Math.abs(left.length - right.length) > 1) return false;
  let index = 0;
  while (index < left.length && left[index] === right[index]) index++;
  if (left.length < right.length) return left.slice(index) === right.slice(index + 1);
  if (left.length > right.length) return left.slice(index + 1) === right.slice(index);
  if (left.slice(index + 1) === right.slice(index + 1)) return true;
  return (
    left[index] === right[index + 1] &&
    left[index + 1] === right[index] &&
    left.slice(index + 2) === right.slice(index + 2)
  );
}

type ThreadSearchOrder = {
  readonly literal?: boolean | undefined;
  readonly about?: boolean;
  readonly matchStrength?: number | undefined;
  readonly closeness?: number | undefined;
  readonly activityAt?: string | null;
};

export function compareThreadSearchOrder(
  left: ThreadSearchOrder,
  right: ThreadSearchOrder,
): number {
  return (
    Number(right.literal === true) - Number(left.literal === true) ||
    Number(right.matchStrength !== 0) - Number(left.matchStrength !== 0) ||
    Number(right.about === true) - Number(left.about === true) ||
    (right.matchStrength ?? 0) - (left.matchStrength ?? 0) ||
    // Where the words alone say little, the closest in meaning comes first, not the newest.
    (right.matchStrength === 0 ? (right.closeness ?? 0) - (left.closeness ?? 0) : 0) ||
    (right.activityAt ?? "").localeCompare(left.activityAt ?? "")
  );
}

interface ThreadSearchTextPart {
  readonly text: string;
  readonly highlighted: boolean;
  readonly start: number;
}

function foldThreadSearchCase(text: string): string {
  const lowered = text.toLowerCase().replace(/ς/g, "σ");
  if (lowered.length === text.length) return lowered;

  let folded = "";
  for (const character of text) {
    const loweredCharacter = character.toLowerCase().replace(/ς/g, "σ");
    folded += loweredCharacter.length === character.length ? loweredCharacter : character;
  }
  return folded;
}

// A search scans many segments with the same query. Retain only the latest one.
let previousQuery: { query: string; folded: string } | undefined;

function scanThreadSearchOccurrences(text: string, query: string, offsets?: number[]): number {
  if (text.length === 0 || query.length === 0) return 0;

  const foldedText = foldThreadSearchCase(text);
  if (previousQuery?.query !== query)
    previousQuery = { query, folded: foldThreadSearchCase(query) };
  const foldedQuery = previousQuery.folded;
  let count = 0;
  let cursor = 0;

  while (cursor <= foldedText.length - foldedQuery.length) {
    const offset = foldedText.indexOf(foldedQuery, cursor);
    if (offset === -1) break;
    offsets?.push(offset);
    count += 1;
    cursor = offset + foldedQuery.length;
  }
  return count;
}

// The written path is another way to find a chip. If its visible label
// already matches, the ordinary text search accounts for that occurrence.
export type ThreadSearchSegment = string | { readonly filePath: string; readonly label: string };

export function countThreadSearchOccurrences(text: ThreadSearchSegment, query: string): number {
  if (typeof text !== "string")
    return Number(
      scanThreadSearchOccurrences(text.filePath, query) > 0 &&
        !scanThreadSearchOccurrences(text.label, query),
    );
  return scanThreadSearchOccurrences(text, query);
}

export function findThreadSearchOccurrences(text: string, query: string): number[] {
  const offsets: number[] = [];
  scanThreadSearchOccurrences(text, query, offsets);
  return offsets;
}

function foldExcerpt(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ς/g, "σ");
}

function excerptOffsets(text: string) {
  const folded = foldExcerpt(text);
  if (/^[\u0000-\u007F]*$/.test(text)) return { folded, starts: null, ends: null };
  const starts: number[] = [];
  const ends: number[] = [];
  for (const cluster of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const start = cluster.index;
    const original = cluster[0];
    const length = foldExcerpt(original).length;
    for (let index = 0; index < length; index++) {
      starts.push(start);
      ends.push(start + original.length);
    }
  }
  return { folded, starts, ends };
}

/** Highlights the phrase and the terms that say something in a global search result. */
export function splitThreadSearchExcerpt(
  text: string,
  query: string,
  correction?: string,
): ThreadSearchTextPart[] {
  const phrase = foldExcerpt(query.trim().replace(/\s+/g, " "));
  const words = phrase.match(/[\p{L}\p{N}]+/gu) ?? [];
  const telling = words.filter((word) => !SEARCH_FILLER_WORDS.includes(word));
  const terms = new Set([
    phrase,
    ...(telling.length > 0 ? telling : words),
    correction ? foldExcerpt(correction) : "",
  ]);
  const { folded, starts, ends } = excerptOffsets(text);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    if (!term || (term.length < 2 && !/\d/.test(term))) continue;
    let cursor = 0;
    while (cursor < folded.length) {
      const start = folded.indexOf(term, cursor);
      if (start < 0) break;
      const end = start + term.length;
      ranges.push({ start: starts?.[start] ?? start, end: ends?.[end - 1] ?? end });
      cursor = end;
    }
  }
  ranges.sort((left, right) => left.start - right.start || right.end - left.end);
  const parts: ThreadSearchTextPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.end <= cursor) continue;
    if (range.start < cursor) {
      const previous = parts[parts.length - 1]!;
      parts[parts.length - 1] = { ...previous, text: text.slice(previous.start, range.end) };
    } else {
      if (cursor < range.start)
        parts.push({ text: text.slice(cursor, range.start), highlighted: false, start: cursor });
      parts.push({
        text: text.slice(range.start, range.end),
        highlighted: true,
        start: range.start,
      });
    }
    cursor = range.end;
  }
  if (cursor < text.length)
    parts.push({ text: text.slice(cursor), highlighted: false, start: cursor });
  return parts;
}

/** A heading's, bold text's and code's marks say nothing in one line of plain text. */
function withoutMarks(snippet: string): string {
  // Match a code span as a whole before interpreting its glob stars or shell comments as Markdown.
  return snippet
    .replace(/`([^`]*)`|(^|\s)#{1,6}\s+|\*\*(?=\S)([^*]+)\*\*/gu, "$1$2$3")
    .replaceAll("`", "");
}

/** How much text may come before the match in a one-line result row. */
const SNIPPET_LEAD_CHARS = 18;

/**
 * A snippet for a one-line row. When the match sits further in than a row shows, the text
 * before it is cut at a word boundary and marked with "…", so the matched words are visible
 * instead of truncated away. Falls back to the query's longest word when the whole phrase is
 * not in the snippet, and does not cut a snippet with no match (a meaning match). Markdown's
 * marks go, unless the query has them too. A narrow row passes a smaller `leadChars`.
 */
export function focusThreadSearchSnippet(
  text: string,
  query: string,
  leadChars = SNIPPET_LEAD_CHARS,
): string {
  const snippet = /[`*#]/u.test(query) ? text : withoutMarks(text);
  const phrase = foldExcerpt(query.trim());
  if (phrase.length === 0) return snippet;
  const { folded, starts } = excerptOffsets(snippet);
  let match = folded.indexOf(phrase);
  if (match < 0) {
    const words = phrase
      .split(/\s+/)
      .filter((word) => word.length >= 3)
      .sort((left, right) => right.length - left.length);
    for (const word of words) {
      match = folded.indexOf(word);
      if (match >= 0) break;
    }
  }
  const offset = starts?.[match] ?? match;
  if (offset <= leadChars) return snippet;
  let start = offset - leadChars;
  const space = snippet.indexOf(" ", start);
  if (space !== -1 && space < offset) start = space + 1;
  // Never begin on the second half of a surrogate pair.
  const code = snippet.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return `…${snippet.slice(start)}`;
}

/** The reason a chat matched. A model can supply one word and a message the rest. */
export function threadSearchExcerpt(
  match: {
    readonly messageId?: string | null;
    readonly matchedPullRequest?: string;
    readonly matchedHarness?: string;
    readonly matchedModel?: string;
    readonly source: "user" | "assistant";
    readonly snippet: string;
    readonly titleCorrection?: string;
  },
  query: string,
  compact = false,
) {
  const { matchedPullRequest, matchedHarness, matchedModel } = match;
  if (matchedPullRequest) return { label: "PR", text: matchedPullRequest };
  const context = [matchedHarness, matchedModel].filter(Boolean).join(" · ");
  if (context && !match.messageId) {
    return { label: matchedHarness ? "Harness:" : "Model:", text: context };
  }
  if (match.messageId === null) return null;
  const text = focusThreadSearchSnippet(
    match.snippet,
    match.titleCorrection ?? query,
    compact ? 6 : undefined,
  );
  if (context) return { label: null, text: `${context} · ${text}` };
  return { label: match.source === "user" ? "You:" : compact ? null : "Agent:", text };
}
