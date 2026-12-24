import { damerauLevenshtein, getAdjacentKeys, keyboardEditCost } from "./keyboard.ts";
import { PROTECTED_CONTRACTIONS, VALID_TWO_LETTER_TARGETS } from "./protected.ts";
import { COMMON_TECH_TARGET_ENTRIES, SCOWL_US_ENGLISH_ENTRIES } from "./supplement.ts";

const PREFIX_LENGTH = 7;
const MAX_INDEXED_WORDS = 45_000;
const LONG_WORD_ED3_MIN_LENGTH = 7;
const FULL_DICTIONARY_SUPPLEMENT_MIN_SIZE = 1_000;
/** Lines or words handled between two pauses: about a millisecond of work. */
const PARSE_STEP = 4_000;
const NORMALIZE_STEP = 8_000;
const INDEX_STEP = 100;

function finish<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export interface CandidateMatch {
  readonly word: string;
  readonly frequency: number;
  readonly editDistance: number;
  readonly keyboardCost: number;
  readonly preScore: number;
}

/**
 * Parses a whitespace-separated English frequency dictionary (such as SymSpell's
 * `frequency_dictionary_en_82_765.txt`). Keeps pure ASCII lowercase letter words
 * with finite positive frequencies so contractions with apostrophes are excluded.
 */
export function parseAutocorrectDictionary(text: string): Map<string, number> {
  return finish(parseSteps(text));
}

function* parseSteps(text: string): Generator<void, Map<string, number>> {
  const dict = new Map<string, number>();
  const startOffset = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let pos = startOffset;
  const len = text.length;
  let line = 0;

  while (pos < len) {
    if (++line % PARSE_STEP === 0) yield;
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = len;
    let trimmedEnd = lineEnd;
    if (trimmedEnd > pos && text.charCodeAt(trimmedEnd - 1) === 13) {
      trimmedEnd--;
    }

    // Skip leading spaces/tabs
    let wordStart = pos;
    while (
      wordStart < trimmedEnd &&
      (text.charCodeAt(wordStart) === 32 || text.charCodeAt(wordStart) === 9)
    ) {
      wordStart++;
    }

    if (wordStart < trimmedEnd) {
      // Find delimiter between word and count
      let sep = wordStart;
      while (sep < trimmedEnd && text.charCodeAt(sep) !== 32 && text.charCodeAt(sep) !== 9) {
        sep++;
      }
      if (sep > wordStart && sep < trimmedEnd) {
        let validAlpha = true;
        for (let i = wordStart; i < sep; i++) {
          const c = text.charCodeAt(i);
          if (c < 97 || c > 122) {
            validAlpha = false;
            break;
          }
        }
        if (validAlpha) {
          const freq = Number(text.slice(sep + 1, trimmedEnd).trim());
          if (Number.isFinite(freq) && freq > 0) {
            const word = text.slice(wordStart, sep);
            const prev = dict.get(word);
            if (prev === undefined || freq > prev) {
              dict.set(word, freq);
            }
          }
        }
      }
    }

    pos = lineEnd + 1;
  }

  return dict;
}

function addDeleteEntry(
  deletes: Map<string, number | number[]>,
  key: string,
  wordId: number,
): void {
  const existing = deletes.get(key);
  if (existing === undefined) {
    deletes.set(key, wordId);
  } else if (typeof existing === "number") {
    if (existing !== wordId) {
      deletes.set(key, [existing, wordId]);
    }
  } else if (existing[existing.length - 1] !== wordId) {
    existing.push(wordId);
  }
}

function isPureLowerAlpha(word: string): boolean {
  if (word.length === 0) return false;
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i);
    if (c < 97 || c > 122) return false;
  }
  return true;
}

const symSpellCache = new WeakMap<ReadonlyMap<string, number>, SymSpellIndex>();
const normalizedDictCache = new WeakMap<ReadonlyMap<string, number>, Map<string, number>>();

export function getOrCreateNormalizedDictionary(
  dictionary: ReadonlyMap<string, number>,
): Map<string, number> {
  return finish(normalizeSteps(dictionary));
}

function* normalizeSteps(
  dictionary: ReadonlyMap<string, number>,
): Generator<void, Map<string, number>> {
  const cached = normalizedDictCache.get(dictionary);
  if (cached) return cached;
  const exact = new Map<string, number>();
  let count = 0;
  for (const [rawWord, freq] of dictionary) {
    if (++count % NORMALIZE_STEP === 0) yield;
    if (!Number.isFinite(freq) || freq <= 0) continue;
    const lower = rawWord.toLowerCase();
    if (!isPureLowerAlpha(lower)) continue;
    const prev = exact.get(lower);
    if (prev === undefined || freq > prev) {
      exact.set(lower, freq);
    }
  }
  if (exact.size >= FULL_DICTIONARY_SUPPLEMENT_MIN_SIZE) {
    for (const [word, freq] of SCOWL_US_ENGLISH_ENTRIES) {
      if (!exact.has(word)) {
        exact.set(word, freq);
      }
    }
    for (const [word, freq] of COMMON_TECH_TARGET_ENTRIES) {
      if (!exact.has(word)) {
        exact.set(word, freq);
      }
    }
    for (const word of PROTECTED_CONTRACTIONS) {
      if (word.length >= 3 && !exact.has(word)) {
        exact.set(word, 20_000_000);
      }
    }
  }
  normalizedDictCache.set(dictionary, exact);
  return exact;
}

export function getOrCreateSymSpellIndex(dictionary: ReadonlyMap<string, number>): SymSpellIndex {
  return finish(indexSteps(dictionary));
}

function* indexSteps(dictionary: ReadonlyMap<string, number>): Generator<void, SymSpellIndex> {
  const cached = symSpellCache.get(dictionary);
  if (cached) return cached;
  const normalized = yield* normalizeSteps(dictionary);
  const created = yield* SymSpellIndex.steps(normalized);
  symSpellCache.set(dictionary, created);
  return created;
}

/**
 * Everything an engine needs from the dictionary text, in pieces of about a millisecond, so a
 * page can build it while idle. Built at once it holds up the first typed letter by a quarter
 * of a second. The engine finds the result by the returned dictionary.
 */
export function* prepareAutocorrectDictionary(
  text: string,
): Generator<void, ReadonlyMap<string, number>> {
  const dictionary = yield* parseSteps(text);
  yield* indexSteps(dictionary);
  return dictionary;
}

/**
 * SymSpell-style prefix delete index for edit distance <= 2,
 * plus keyboard-guided edit distance 3 expansion for long words (length >= 7).
 */
export class SymSpellIndex {
  private readonly words: readonly string[];
  private readonly freqs: Float64Array;
  private readonly deletes: Map<string, number | number[]>;

  private constructor(
    words: readonly string[],
    freqs: Float64Array,
    deletes: Map<string, number | number[]>,
  ) {
    this.words = words;
    this.freqs = freqs;
    this.deletes = deletes;
  }

  static of(dictionary: ReadonlyMap<string, number>): SymSpellIndex {
    return finish(SymSpellIndex.steps(dictionary));
  }

  static *steps(dictionary: ReadonlyMap<string, number>): Generator<void, SymSpellIndex> {
    // Filter to pure lowercase ASCII words and sort descending by frequency so the
    // indexed cap always retains the most common English words (even if input is unsorted).
    const entries: Array<[string, number]> = [];
    for (const [rawWord, freq] of dictionary) {
      if (!Number.isFinite(freq) || freq <= 0) continue;
      const word = rawWord.toLowerCase();
      if (!isPureLowerAlpha(word)) continue;
      entries.push([word, freq]);
      if (entries.length % NORMALIZE_STEP === 0) yield;
    }
    yield;
    entries.sort((a, b) => b[1] - a[1]);

    const limit = Math.min(entries.length, MAX_INDEXED_WORDS);
    const words: string[] = [];
    const freqs = new Float64Array(limit);
    const deletes = new Map<string, number | number[]>();

    for (let id = 0; id < limit; id++) {
      if (id % INDEX_STEP === 0) yield;
      const [word, freq] = entries[id]!;
      words.push(word);
      freqs[id] = freq;

      const pref = word.length > PREFIX_LENGTH ? word.slice(0, PREFIX_LENGTH) : word;
      const pLen = pref.length;

      // Distance-0 prefix (catches edits occurring purely in the suffix past PREFIX_LENGTH).
      addDeleteEntry(deletes, pref, id);

      // Distance-1 deletes of prefix.
      for (let i = 0; i < pLen; i++) {
        const d1 = pref.slice(0, i) + pref.slice(i + 1);
        addDeleteEntry(deletes, d1, id);

        // Distance-2 deletes of prefix (skip for 2-letter words where d2 is empty string).
        if (pLen >= 3) {
          for (let j = i; j < pLen - 1; j++) {
            const d2 = d1.slice(0, j) + d1.slice(j + 1);
            addDeleteEntry(deletes, d2, id);
          }
        }
      }
    }

    return new SymSpellIndex(words, freqs, deletes);
  }

  private collectFromDeletes(
    query: string,
    seenIds: Set<number>,
    outIds: number[],
    includeEd2Deletes: boolean,
  ): void {
    const pref = query.length > PREFIX_LENGTH ? query.slice(0, PREFIX_LENGTH) : query;
    const pLen = pref.length;

    const visitKey = (key: string): void => {
      const hit = this.deletes.get(key);
      if (hit === undefined) return;
      if (typeof hit === "number") {
        if (!seenIds.has(hit)) {
          seenIds.add(hit);
          outIds.push(hit);
        }
      } else {
        for (let k = 0; k < hit.length; k++) {
          const id = hit[k]!;
          if (!seenIds.has(id)) {
            seenIds.add(id);
            outIds.push(id);
          }
        }
      }
    };

    visitKey(pref);
    for (let i = 0; i < pLen; i++) {
      const d1 = pref.slice(0, i) + pref.slice(i + 1);
      visitKey(d1);
      if (includeEd2Deletes && pLen >= 3) {
        for (let j = i; j < pLen - 1; j++) {
          const d2 = d1.slice(0, j) + d1.slice(j + 1);
          visitKey(d2);
        }
      }
    }
  }

  /**
   * Generates keyboard-aware candidate corrections for a lowercase word.
   * Returned candidates are sorted by descending preScore (best noisy-channel + frequency prior first).
   */
  lookup(word: string, maxResults: number): CandidateMatch[] {
    const maxEditDist = word.length >= LONG_WORD_ED3_MIN_LENGTH ? 3 : word.length >= 3 ? 2 : 1;
    const maxKeyboardCost = maxEditDist === 3 ? 2.05 : maxEditDist === 2 ? 1.95 : 1.25;

    const seenIds = new Set<number>();
    const rawIds: number[] = [];

    // Primary SymSpell lookup (100% recall for Damerau-Levenshtein <= 2).
    this.collectFromDeletes(word, seenIds, rawIds, maxEditDist >= 2);

    // For long words (length >= 7), perform a keyboard-guided 1-step expansion
    // so 3-edit typos (e.g., 3 adjacent-key slips or transposition + 2 slips) are recalled.
    if (maxEditDist === 3) {
      const prefLen = Math.min(word.length, PREFIX_LENGTH);
      for (let i = 0; i < prefLen; i++) {
        const ch = word[i]!;
        // Adjacent-key 1-step substitutions
        const neighbors = getAdjacentKeys(ch);
        for (let n = 0; n < neighbors.length; n++) {
          const variant = word.slice(0, i) + neighbors[n]! + word.slice(i + 1);
          this.collectFromDeletes(variant, seenIds, rawIds, true);
        }
        // Adjacent transpositions
        if (i + 1 < word.length && word[i] !== word[i + 1]) {
          const swapped = word.slice(0, i) + word[i + 1]! + word[i]! + word.slice(i + 2);
          this.collectFromDeletes(swapped, seenIds, rawIds, true);
        }
        // Undoubling repeated letters
        if (i + 1 < word.length && word[i] === word[i + 1]) {
          const undoubled = word.slice(0, i) + word.slice(i + 1);
          this.collectFromDeletes(undoubled, seenIds, rawIds, true);
        }
      }
      // Also query 1-deletes of prefix at ed=2 (covers 3-char deletion/insertion combos).
      for (let i = 0; i < prefLen; i++) {
        const deleted = word.slice(0, i) + word.slice(i + 1);
        this.collectFromDeletes(deleted, seenIds, rawIds, true);
      }
    }

    const candidates: CandidateMatch[] = [];
    for (let i = 0; i < rawIds.length; i++) {
      const id = rawIds[i]!;
      const cand = this.words[id]!;
      if (cand === word) continue;
      if (cand.length === 1 && word.length >= 3) continue;
      if (cand.length === 2 && !VALID_TWO_LETTER_TARGETS.has(cand)) continue;
      if (Math.abs(cand.length - word.length) > maxEditDist) continue;

      const ed = damerauLevenshtein(word, cand, maxEditDist);
      if (ed === 0 || ed > maxEditDist) continue;

      // For 2-letter words, only accept tight single edits (adjacent key, transposition, or omitted letter).
      const kbCost = keyboardEditCost(word, cand);
      if (kbCost > maxKeyboardCost) continue;

      const freq = this.freqs[id]!;
      const preScore = -3.2 * kbCost + 0.55 * Math.log10(freq + 1);
      candidates.push({
        word: cand,
        frequency: freq,
        editDistance: ed,
        keyboardCost: kbCost,
        preScore,
      });
    }

    candidates.sort((a, b) => b.preScore - a.preScore);
    if (candidates.length > maxResults) {
      candidates.length = maxResults;
    }
    return candidates;
  }
}
