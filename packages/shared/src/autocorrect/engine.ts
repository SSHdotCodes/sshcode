import {
  getOrCreateNormalizedDictionary,
  getOrCreateSymSpellIndex,
  SymSpellIndex,
  type CandidateMatch,
} from "./dictionary.ts";
import { damerauLevenshtein, getAdjacentKeys, keyboardEditCost } from "./keyboard.ts";
import {
  applyCasePattern,
  classifyWordCase,
  isAmongOtherLanguage,
  isProtectedContext,
  isRegularDictionaryVariant,
  isSentenceStart,
  PROTECTED_CONTRACTIONS,
} from "./protected.ts";
import {
  DEV_TECH_SUPPLEMENT_WORDS,
  SCOWL_US_ENGLISH_SET,
  SHARED_WITH_OTHER_LANGUAGES,
} from "./supplement.ts";
import type {
  AutocorrectEngine,
  AutocorrectEngineOptions,
  AutocorrectFix,
  AutocorrectRequest,
  AutocorrectThresholds,
} from "./types.ts";

// Tuned on the dev split in scripts/autocorrect/eval.ts to maximize recall on real
// keyboard typos while keeping wrong fixes and untouched false changes at or below baseline.
export const DEFAULT_AUTOCORRECT_THRESHOLDS: AutocorrectThresholds = {
  channelWeight: 5.0,
  extraEditPenalty: 2.0,
  oovMargin: 2.7,
  unambiguousMarginDiscount: 1.0,
  shortWordExtraMargin: 0.9,
  midSentenceCapExtraMargin: 3.2,
  shortWordAmbiguityMargin: 1.1,
  personalPriorWeight: 0.4,
  personalPriorCenter: 3.5,
  personalPriorCap: 1.6,
  personalWordTypoRatio: 150,
  realWordMargin: 5.5,
  realWordAmbiguityMargin: 1.4,
  realWordFreqCeiling: 100_000_000,
  realWordMaxPersonalCount: 1,
  realWordFreqRatio: 20,
  realWordMaxEditCost: 0.85,
  maxLmCandidates: 6,
  dictOnlyMinLength: 5,
  dictOnlyMaxEditCost: 0.85,
  dictOnlyMinTargetFreq: 1_500_000,
  dictOnlyShortMinTargetFreq: 100_000_000,
  dictOnlyRunnerUpGap: 1.6,
  fastPathEnabled: true,
};

const PERSONAL_WORD_MIN_COUNT = 2;
const PERSONAL_TARGET_MIN_COUNT = 10;
const PERSONAL_TYPO_MAX_CHEAP_EDIT_COST = 0.96;
const COLD_REAL_WORD_FREQ_CEILING = 5_000_000;
const COMMON_REAL_WORD_MAX_PERSONAL = 150;
const COMMON_REAL_WORD_PERSONAL_RATIO = 15;
const COMMON_REAL_WORD_MIN_CAND_PERSONAL = 200;
const COMMON_REAL_WORD_MAX_EDIT_COST = 0.72;
const COMMON_REAL_WORD_MARGIN = 8.5;
const UNAMBIGUOUS_GAP_THRESHOLD = 3.2;
const FAST_PATH_MIN_LENGTH = 5;
const FAST_PATH_MAX_EDIT_COST = 0.72;
const FAST_PATH_MIN_TARGET_FREQ = 2_000_000;
const FAST_PATH_RUNNER_UP_GAP = 2.0;
/** Words at least this frequent say a sentence is English; rarer ones are often foreign ("ellos"). */
const COMMON_ENGLISH_FREQ = 3_000_000;
const LOWER_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const MAX_SCORER_LEFT_CHARS = 128;
const MAX_SCORER_RIGHT_CHARS = 24;

function trimLeftContext(prefix: string): string {
  if (prefix.length <= MAX_SCORER_LEFT_CHARS) return prefix;
  const cut = prefix.length - MAX_SCORER_LEFT_CHARS;
  const spaceIdx = prefix.indexOf(" ", cut);
  if (spaceIdx !== -1 && spaceIdx < prefix.length - 4) {
    return prefix.slice(spaceIdx + 1);
  }
  return prefix.slice(cut);
}

function trimRightContext(suffix: string): string {
  if (suffix.trim().length === 0) {
    // Trailing whitespace alone adds an extra BPE token to every candidate with no semantic value.
    return "";
  }
  if (suffix.length <= MAX_SCORER_RIGHT_CHARS) return suffix;
  const cut = suffix.lastIndexOf(" ", MAX_SCORER_RIGHT_CHARS);
  if (cut > 8) {
    return suffix.slice(0, cut);
  }
  return suffix.slice(0, MAX_SCORER_RIGHT_CHARS);
}

function computePosteriorConfidence(
  bestLogit: number,
  thresholdLogit: number,
  allCandidateLogits: readonly number[],
): number {
  let maxLogit = Math.max(bestLogit, thresholdLogit);
  for (let i = 0; i < allCandidateLogits.length; i++) {
    const v = allCandidateLogits[i]!;
    if (v > maxLogit) maxLogit = v;
  }
  let denom = Math.exp(thresholdLogit - maxLogit);
  for (let i = 0; i < allCandidateLogits.length; i++) {
    denom += Math.exp(allCandidateLogits[i]! - maxLogit);
  }
  const prob = Math.exp(bestLogit - maxLogit) / denom;
  return Math.max(0, Math.min(1, prob));
}

export function createAutocorrectEngine(options: AutocorrectEngineOptions): AutocorrectEngine {
  const { dictionary, scorer } = options;
  const thresholds: AutocorrectThresholds = {
    ...DEFAULT_AUTOCORRECT_THRESHOLDS,
    ...options.thresholds,
  };

  const exactDict = getOrCreateNormalizedDictionary(dictionary);

  let index: SymSpellIndex | null = null;
  const getIndex = (): SymSpellIndex => {
    if (index === null) {
      index = getOrCreateSymSpellIndex(dictionary);
    }
    return index;
  };

  const learnedWords = new Set<string>();
  const personalWords = new Map<string, number>();
  const personalProtectionCache = new Map<string, boolean>();
  let personalTargetIndex: SymSpellIndex | null = null;
  let personalTargetDirty = false;

  const getPersonalTargetIndex = (): SymSpellIndex | null => {
    if (!personalTargetDirty) return personalTargetIndex;
    personalTargetDirty = false;
    const extraTargets = new Map<string, number>();
    for (const [word, count] of personalWords) {
      if (count < PERSONAL_TARGET_MIN_COUNT) continue;
      if (word.length < 3 || exactDict.has(word)) continue;
      if (!/^[a-z]+$/.test(word)) continue;
      if (!isPersonalWordProtected(word)) continue;
      extraTargets.set(word, count * 500_000);
    }
    personalTargetIndex = extraTargets.size > 0 ? SymSpellIndex.of(extraTargets) : null;
    return personalTargetIndex;
  };

  const lookupCandidates = (lower: string, limit: number): CandidateMatch[] => {
    const base = getIndex().lookup(lower, limit);
    const personalIdx = getPersonalTargetIndex();
    if (!personalIdx) return base;
    const extra = personalIdx.lookup(lower, 3);
    if (extra.length === 0) return base;
    const merged: CandidateMatch[] = [...base];
    const seen = new Set(base.map((c) => c.word));
    for (let i = 0; i < extra.length; i++) {
      const cand = extra[i]!;
      if (!seen.has(cand.word)) {
        seen.add(cand.word);
        merged.push(cand);
      }
    }
    merged.sort((a, b) => b.preScore - a.preScore);
    if (merged.length > limit) {
      merged.length = limit;
    }
    return merged;
  };

  const personalPriorBonus = (word: string): number => {
    if (personalWords.size === 0 || thresholds.personalPriorWeight <= 0) {
      return 0;
    }
    const count = personalWords.get(word) ?? 0;
    const raw =
      thresholds.personalPriorWeight * (Math.log1p(count) - thresholds.personalPriorCenter);
    return Math.max(-thresholds.personalPriorCap, Math.min(thresholds.personalPriorCap, raw));
  };

  /**
   * Returns true if `word` is protected by `personalWords`.
   * A personal word w is NOT protected if a dictionary word d one cheap keyboard edit away
   * (transposition, adjacent substitution, one omission, or one doubling/adjacent insertion)
   * appears at least `personalWordTypoRatio * personalCount(w)` times in `personalWords`.
   */
  const isPersonalWordProtected = (word: string): boolean => {
    const count = personalWords.get(word) ?? 0;
    if (count < PERSONAL_WORD_MIN_COUNT) return false;

    const ratio = thresholds.personalWordTypoRatio;
    if (ratio <= 0 || exactDict.has(word)) return true;

    const cached = personalProtectionCache.get(word);
    if (cached !== undefined) return cached;

    const minDictCount = ratio * count;
    const isOverpoweredDictNeighbor = (candidate: string): boolean => {
      if (candidate === word) return false;
      if (!exactDict.has(candidate)) return false;
      const dictPersonalCount = personalWords.get(candidate) ?? 0;
      if (dictPersonalCount < minDictCount) return false;
      return (
        damerauLevenshtein(word, candidate, 1) === 1 &&
        keyboardEditCost(word, candidate) <= PERSONAL_TYPO_MAX_CHEAP_EDIT_COST
      );
    };

    const len = word.length;
    let shadowedByDictWord = false;

    // 1. Adjacent transpositions (e.g. "teh" -> "the")
    for (let i = 0; i < len - 1 && !shadowedByDictWord; i++) {
      if (word[i] === word[i + 1]) continue;
      const swapped = word.slice(0, i) + word[i + 1]! + word[i]! + word.slice(i + 2);
      if (isOverpoweredDictNeighbor(swapped)) shadowedByDictWord = true;
    }

    // 2. Adjacent-key substitutions (e.g. "tge" -> "the", "shoild" -> "should")
    for (let i = 0; i < len && !shadowedByDictWord; i++) {
      const neighbors = getAdjacentKeys(word[i]!);
      for (let n = 0; n < neighbors.length; n++) {
        const sub = word.slice(0, i) + neighbors[n]! + word.slice(i + 1);
        if (isOverpoweredDictNeighbor(sub)) {
          shadowedByDictWord = true;
          break;
        }
      }
    }

    // 3. Single extra char typed (doubling or adjacent fat-finger, e.g. "runnning" -> "running")
    if (len >= 3) {
      for (let i = 0; i < len && !shadowedByDictWord; i++) {
        const del = word.slice(0, i) + word.slice(i + 1);
        if (isOverpoweredDictNeighbor(del)) shadowedByDictWord = true;
      }
    }

    // 4. Single omitted letter (e.g. "plese" -> "please", "acount" -> "account")
    for (let i = 0; i <= len && !shadowedByDictWord; i++) {
      const left = word.slice(0, i);
      const right = word.slice(i);
      for (let a = 0; a < LOWER_ALPHABET.length; a++) {
        const ins = left + LOWER_ALPHABET[a]! + right;
        if (isOverpoweredDictNeighbor(ins)) {
          shadowedByDictWord = true;
          break;
        }
      }
    }

    const protectedResult = !shadowedByDictWord;
    personalProtectionCache.set(word, protectedResult);
    return protectedResult;
  };

  const isEnglish = (word: string): boolean | null => {
    if (SHARED_WITH_OTHER_LANGUAGES.has(word)) return null;
    if ((exactDict.get(word) ?? 0) >= COMMON_ENGLISH_FREQ) return true;
    if (PROTECTED_CONTRACTIONS.has(word) || DEV_TECH_SUPPLEMENT_WORDS.has(word)) return true;
    // The user's own names and words are used in whatever language they write.
    if (learnedWords.has(word) || personalWords.has(word)) return null;
    return exactDict.has(word) ? null : false;
  };

  const learnWord = (word: string): void => {
    const normalized = word.trim().toLowerCase();
    if (normalized.length > 0) {
      learnedWords.add(normalized);
    }
  };

  const setPersonalWords = (words: ReadonlyMap<string, number>): void => {
    personalWords.clear();
    personalProtectionCache.clear();
    personalTargetIndex = null;
    for (const [rawWord, count] of words) {
      if (!Number.isFinite(count) || count <= 0) continue;
      const normalized = rawWord.trim().toLowerCase();
      if (normalized.length === 0) continue;
      personalWords.set(normalized, (personalWords.get(normalized) ?? 0) + count);
    }
    personalTargetDirty = personalWords.size > 0;
  };

  const correct = async (
    request: AutocorrectRequest,
    signal?: AbortSignal,
  ): Promise<AutocorrectFix | null> => {
    if (signal?.aborted) return null;

    const { text, wordStart, wordEnd } = request;
    if (wordStart < 0 || wordEnd <= wordStart || wordEnd > text.length) {
      return null;
    }

    const original = text.slice(wordStart, wordEnd);
    const casePattern = classifyWordCase(original);
    if (casePattern === "unsupported") {
      return null;
    }

    if (isProtectedContext(text, wordStart, wordEnd)) {
      return null;
    }

    const lower = original.toLowerCase();

    const origFreq = exactDict.get(lower) ?? 0;
    const isRealWord = origFreq > 0;

    // Never touch apostrophe-free contractions, dev/tech/US supplements, learned words,
    // or non-typo personal words (count >= 2) when OOV.
    // Real dictionary words are gated separately below by frequency and personal count.
    if (
      PROTECTED_CONTRACTIONS.has(lower) ||
      DEV_TECH_SUPPLEMENT_WORDS.has(lower) ||
      SCOWL_US_ENGLISH_SET.has(lower)
    ) {
      return null;
    }
    if (learnedWords.has(lower)) {
      return null;
    }
    if (!isRealWord && isPersonalWordProtected(lower)) {
      return null;
    }

    // Regular inflections / prefixed forms of dictionary words (e.g. "hydrogens", "unpinged")
    // are valid English words missing from compact frequency lists.
    if (!isRealWord && isRegularDictionaryVariant(lower, exactDict)) {
      return null;
    }

    if (isAmongOtherLanguage(text, wordStart, wordEnd, isEnglish)) {
      return null;
    }

    const midSentenceCap = casePattern === "capitalized" && !isSentenceStart(text, wordStart);

    // Dictionary-only mode never touches known dictionary words and stays strictly conservative.
    if (scorer === null) {
      if (isRealWord) return null;
      if (midSentenceCap) return null;

      const isShortFour = lower.length === 4 && thresholds.dictOnlyShortMinTargetFreq > 0;
      if (lower.length < thresholds.dictOnlyMinLength && !isShortFour) {
        return null;
      }

      const candidates = lookupCandidates(lower, 4);
      const top = candidates[0];
      if (!top) return null;

      const runnerUp = candidates[1];
      if (isShortFour && lower.length < thresholds.dictOnlyMinLength) {
        if (top.editDistance !== 1 || top.keyboardCost > 0.68) return null;
        if (top.frequency < thresholds.dictOnlyShortMinTargetFreq) return null;
        if (runnerUp && top.preScore - runnerUp.preScore < 1.5) return null;
      } else {
        if (top.keyboardCost > thresholds.dictOnlyMaxEditCost) return null;
        if (top.frequency < thresholds.dictOnlyMinTargetFreq) return null;
        if (runnerUp && top.preScore - runnerUp.preScore < thresholds.dictOnlyRunnerUpGap) {
          return null;
        }
      }

      const replacement = applyCasePattern(top.word, casePattern);
      if (replacement === original) return null;

      const gap = runnerUp ? top.preScore - runnerUp.preScore : 4;
      const confidence = Math.max(
        0.55,
        Math.min(0.95, 1 / (1 + Math.exp(-(gap - thresholds.dictOnlyRunnerUpGap + 1.0)))),
      );

      return {
        start: wordStart,
        end: wordEnd,
        original,
        replacement,
        confidence,
      };
    }

    // Fast path for common in-dictionary words: skip LM completely unless rare
    // or strongly overshadowed by a 1-edit personal neighbor (e.g. "us" -> "is", "form" -> "from").
    const origPersonalCount = personalWords.get(lower) ?? 0;
    let isCommonRealWordCheck = false;
    if (isRealWord) {
      const effectiveCeiling =
        personalWords.size > 0
          ? thresholds.realWordFreqCeiling
          : Math.min(thresholds.realWordFreqCeiling, COLD_REAL_WORD_FREQ_CEILING);
      if (effectiveCeiling <= 0) {
        return null;
      }
      if (origFreq >= effectiveCeiling) {
        if (personalWords.size === 0 || origPersonalCount > COMMON_REAL_WORD_MAX_PERSONAL) {
          return null;
        }
        isCommonRealWordCheck = true;
      }
    }

    // Short and 4-letter words (almost all 1 BPE token) get up to maxLmCandidates;
    // longer words concentrate recall in the top 4 candidates while halving multi-token work.
    const candidateLimit =
      lower.length <= 4 ? thresholds.maxLmCandidates : Math.min(thresholds.maxLmCandidates, 4);
    let candidates = lookupCandidates(lower, candidateLimit);

    if (isRealWord) {
      const ratio = thresholds.personalWordTypoRatio;
      const isRareForUser =
        !isCommonRealWordCheck &&
        (personalWords.size === 0 || origPersonalCount <= thresholds.realWordMaxPersonalCount);
      candidates = candidates.filter((c) => {
        if (c.editDistance !== 1) return false;
        const candPersonal = personalWords.get(c.word) ?? 0;
        if (isCommonRealWordCheck) {
          return (
            c.keyboardCost <= COMMON_REAL_WORD_MAX_EDIT_COST &&
            candPersonal >= COMMON_REAL_WORD_MIN_CAND_PERSONAL &&
            candPersonal >= COMMON_REAL_WORD_PERSONAL_RATIO * Math.max(1, origPersonalCount)
          );
        }
        if (c.keyboardCost > thresholds.realWordMaxEditCost) {
          return false;
        }
        const shadowedByPersonal =
          ratio > 0 && origPersonalCount > 0 && candPersonal >= ratio * origPersonalCount;
        if (!isRareForUser && !shadowedByPersonal) {
          // Also allow personal-ratio overshadowed medium-freq words (e.g. "modes" -> "models")
          if (
            origPersonalCount <= COMMON_REAL_WORD_MAX_PERSONAL &&
            c.keyboardCost <= COMMON_REAL_WORD_MAX_EDIT_COST &&
            candPersonal >= COMMON_REAL_WORD_MIN_CAND_PERSONAL &&
            candPersonal >= COMMON_REAL_WORD_PERSONAL_RATIO * Math.max(1, origPersonalCount)
          ) {
            isCommonRealWordCheck = true;
            return true;
          }
          return false;
        }
        return (
          c.frequency >= origFreq * thresholds.realWordFreqRatio ||
          (isRareForUser && candPersonal >= 80) ||
          shadowedByPersonal
        );
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    // Ultra-high-confidence dictionary fast path: unambiguous 5+ letter single-edit OOV typos
    // resolve immediately (< 0.2 ms) without waiting on the LM.
    if (
      thresholds.fastPathEnabled &&
      !isRealWord &&
      !midSentenceCap &&
      lower.length >= FAST_PATH_MIN_LENGTH
    ) {
      const top = candidates[0]!;
      const runnerUp = candidates[1];
      const topPw = personalWords.get(top.word) ?? 0;
      const runnerUpPw = runnerUp ? (personalWords.get(runnerUp.word) ?? 0) : 0;
      if (
        top.editDistance === 1 &&
        top.keyboardCost <= FAST_PATH_MAX_EDIT_COST &&
        top.frequency >= FAST_PATH_MIN_TARGET_FREQ &&
        (!runnerUp ||
          (top.preScore - runnerUp.preScore >= FAST_PATH_RUNNER_UP_GAP &&
            (runnerUpPw === 0 || topPw >= runnerUpPw)))
      ) {
        const replacement = applyCasePattern(top.word, casePattern);
        if (replacement !== original) {
          return {
            start: wordStart,
            end: wordEnd,
            original,
            replacement,
            confidence: 0.96,
          };
        }
      }
    }

    const prefix = trimLeftContext(text.slice(0, wordStart));
    let suffix = trimRightContext(text.slice(wordEnd));

    // If the immediately following word is itself a high-confidence OOV typo (e.g. "ot nacl"
    // where "nacl" -> "back"), tentatively substitute its top candidate while scoring this word
    // so the adjacent typo doesn't skew right-context probabilities. Only [wordStart, wordEnd)
    // is ever returned as a fix.
    const nextWordMatch = /^([ \t]+)([a-zA-Z]{4,})(?![a-zA-Z0-9_'./\\@-])/.exec(suffix);
    if (nextWordMatch) {
      const nextSpace = nextWordMatch[1]!;
      const nextWord = nextWordMatch[2]!;
      const nextCase = classifyWordCase(nextWord);
      const nextLower = nextWord.toLowerCase();
      const nextStart = wordEnd + nextSpace.length;
      const nextEnd = nextStart + nextWord.length;
      if (
        nextCase !== "unsupported" &&
        !exactDict.has(nextLower) &&
        !PROTECTED_CONTRACTIONS.has(nextLower) &&
        !DEV_TECH_SUPPLEMENT_WORDS.has(nextLower) &&
        !SCOWL_US_ENGLISH_SET.has(nextLower) &&
        !learnedWords.has(nextLower) &&
        !isPersonalWordProtected(nextLower) &&
        !isProtectedContext(text, nextStart, nextEnd)
      ) {
        const nextCands = lookupCandidates(nextLower, 2);
        const nextTop = nextCands[0];
        if (nextTop && nextTop.keyboardCost <= 1.35 && nextTop.frequency >= 50_000_000) {
          const repairedNext = applyCasePattern(nextTop.word, nextCase);
          suffix = nextSpace + repairedNext + suffix.slice(nextSpace.length + nextWord.length);
        }
      }
    }

    const texts: string[] = [prefix + original + suffix];
    const formattedCandidates: string[] = [];

    for (let i = 0; i < candidates.length; i++) {
      const formatted = applyCasePattern(candidates[i]!.word, casePattern);
      formattedCandidates.push(formatted);
      texts.push(prefix + formatted + suffix);
    }

    let scores: readonly number[];
    try {
      scores = await scorer.logProbs(texts, signal);
    } catch {
      return null;
    }

    if (signal?.aborted || scores.length !== texts.length) {
      return null;
    }
    // Changed back somewhere else while the model was reading: the word is learned by now.
    if (learnedWords.has(lower)) return null;

    const origLm = scores[0]!;
    if (!Number.isFinite(origLm)) {
      return null;
    }

    const isShort = lower.length <= 3;

    let requiredMargin = isRealWord
      ? isCommonRealWordCheck
        ? Math.max(thresholds.realWordMargin, COMMON_REAL_WORD_MARGIN)
        : thresholds.realWordMargin
      : thresholds.oovMargin;
    if (!isRealWord && isShort) {
      requiredMargin += thresholds.shortWordExtraMargin;
    }
    if (midSentenceCap) {
      requiredMargin += thresholds.midSentenceCapExtraMargin;
    }

    let bestIdx = -1;
    let bestScore = -Infinity;
    let secondBestScore = -Infinity;
    const candidateLogits: number[] = [];

    for (let i = 0; i < candidates.length; i++) {
      const candLm = scores[i + 1]!;
      if (!Number.isFinite(candLm)) {
        candidateLogits.push(-Infinity);
        continue;
      }
      const cand = candidates[i]!;
      const deltaLm = candLm - origLm;
      const channelPenalty =
        thresholds.channelWeight * cand.keyboardCost +
        Math.max(0, cand.editDistance - 1) * thresholds.extraEditPenalty;
      const netScore = deltaLm + personalPriorBonus(cand.word) - channelPenalty;
      candidateLogits.push(netScore);

      if (netScore > bestScore) {
        secondBestScore = bestScore;
        bestScore = netScore;
        bestIdx = i;
      } else if (netScore > secondBestScore) {
        secondBestScore = netScore;
      }
    }

    const winnerGap = secondBestScore > -Infinity ? bestScore - secondBestScore : Infinity;

    if (!isRealWord && !midSentenceCap && winnerGap >= UNAMBIGUOUS_GAP_THRESHOLD) {
      requiredMargin -= thresholds.unambiguousMarginDiscount;
    }

    if (bestIdx < 0 || bestScore < requiredMargin) {
      return null;
    }

    if (
      isRealWord &&
      secondBestScore > -Infinity &&
      winnerGap < thresholds.realWordAmbiguityMargin
    ) {
      return null;
    }

    // Ambiguity guard for short words (e.g. 2-3 letter typos with two equally plausible fixes).
    if (
      !isRealWord &&
      isShort &&
      secondBestScore > -Infinity &&
      winnerGap < thresholds.shortWordAmbiguityMargin
    ) {
      return null;
    }

    const replacement = formattedCandidates[bestIdx]!;
    if (replacement === original) {
      return null;
    }

    const confidence = computePosteriorConfidence(bestScore, requiredMargin, candidateLogits);

    return {
      start: wordStart,
      end: wordEnd,
      original,
      replacement,
      confidence,
    };
  };

  const isWordAlwaysSkipped = (word: string): boolean => {
    const casePattern = classifyWordCase(word);
    if (casePattern === "unsupported") return true;
    const lower = word.toLowerCase();
    if (
      PROTECTED_CONTRACTIONS.has(lower) ||
      DEV_TECH_SUPPLEMENT_WORDS.has(lower) ||
      SCOWL_US_ENGLISH_SET.has(lower) ||
      learnedWords.has(lower)
    ) {
      return true;
    }
    const origFreq = exactDict.get(lower) ?? 0;
    const isRealWord = origFreq > 0;
    if (!isRealWord) {
      return isPersonalWordProtected(lower) || isRegularDictionaryVariant(lower, exactDict);
    }
    const effectiveCeiling =
      personalWords.size > 0
        ? thresholds.realWordFreqCeiling
        : Math.min(thresholds.realWordFreqCeiling, COLD_REAL_WORD_FREQ_CEILING);
    if (effectiveCeiling <= 0) {
      return true;
    }
    const origPersonalCount = personalWords.get(lower) ?? 0;
    if (origFreq >= effectiveCeiling) {
      if (personalWords.size === 0 || origPersonalCount > COMMON_REAL_WORD_MAX_PERSONAL) {
        return true;
      }
    } else if (
      personalWords.size > 0 &&
      origPersonalCount > COMMON_REAL_WORD_MAX_PERSONAL &&
      thresholds.personalWordTypoRatio <= 0
    ) {
      return true;
    }
    return false;
  };

  const needsCheck = (request: AutocorrectRequest): boolean => {
    const { text, wordStart, wordEnd } = request;
    if (wordStart < 0 || wordEnd <= wordStart || wordEnd > text.length) {
      return false;
    }
    const original = text.slice(wordStart, wordEnd);
    if (isWordAlwaysSkipped(original)) {
      return false;
    }
    if (scorer === null && exactDict.has(original.toLowerCase())) {
      return false;
    }
    if (isProtectedContext(text, wordStart, wordEnd)) {
      return false;
    }
    return true;
  };

  return {
    correct,
    needsCheck,
    isWordAlwaysSkipped,
    learnWord,
    setPersonalWords,
  };
}
