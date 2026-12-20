export interface AutocorrectRequest {
  readonly text: string; // plain text around the word, at most ~400 chars, with right context when known
  readonly wordStart: number; // UTF-16 offsets of the word to check inside text
  readonly wordEnd: number;
}

export interface AutocorrectFix {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
  readonly confidence: number; // 0..1
}

export interface AutocorrectScorer {
  // Log-probability of each full text (texts share most of their prefix).
  // Implementations may omit any additive constant shared by all texts in the batch.
  readonly logProbs: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly number[]>;
}

export interface AutocorrectBackendStatus {
  readonly backend: "dictionary-only" | "webgpu" | "wasm";
  readonly secureContext?: boolean;
  readonly hasWebGpu?: boolean;
  readonly error?: string;
}

export interface AutocorrectEngine {
  readonly correct: (
    request: AutocorrectRequest,
    signal?: AbortSignal,
  ) => Promise<AutocorrectFix | null>;
  /**
   * Synchronous fast pre-filter: returns false when this occurrence can never produce
   * a fix regardless of left/right context (e.g. common dictionary word, protected context,
   * learned word). Lets composers skip queueing and redundant right-context rechecks.
   */
  readonly needsCheck?: (request: AutocorrectRequest) => boolean;
  /**
   * Synchronous word-only check (independent of surrounding context): returns true when
   * this word is always skipped everywhere given the current dictionary, learned words,
   * and personal words. Safe to cache across calls on remote bridges (e.g. phone WebView).
   */
  readonly isWordAlwaysSkipped?: (word: string) => boolean;
  readonly learnWord: (word: string) => void; // the user undid a fix: never change this word again
  readonly setPersonalWords: (words: ReadonlyMap<string, number>) => void; // word -> count from the user's own sent messages
}

export interface AutocorrectThresholds {
  /** Multiplier on keyboard-aware edit cost in natural log-prob units. */
  readonly channelWeight: number;
  /** Additional prior penalty in nats per edit beyond the first (ed=2 -> 1x, ed=3 -> 2x). */
  readonly extraEditPenalty: number;
  /** Minimum net score (deltaLm - channelPenalty) to replace an OOV word. */
  readonly oovMargin: number;
  /** Margin reduction for unambiguous non-short, non-mid-sentence-cap OOV words (gap >= 3.5). */
  readonly unambiguousMarginDiscount: number;
  /** Extra margin required for short OOV words (length 2-3). */
  readonly shortWordExtraMargin: number;
  /** Extra margin required for mid-sentence Capitalized words (likely proper nouns). */
  readonly midSentenceCapExtraMargin: number;
  /** Minimum gap between #1 and #2 candidate scores for short OOV words (length 2-3). */
  readonly shortWordAmbiguityMargin: number;
  /**
   * Centered log-frequency prior weight for candidates appearing in `personalWords`
   * (applied only when `personalWords` is populated): `clamp(weight * (log1p(count) - center), -cap, cap)`.
   */
  readonly personalPriorWeight: number;
  /** Log1p count center point where the personal prior is 0. */
  readonly personalPriorCenter: number;
  /** Absolute cap in nats on the personal-vocabulary prior. */
  readonly personalPriorCap: number;
  /**
   * A personal word w is NOT protected when a dictionary word d one cheap keyboard edit away
   * has personalCount(d) >= personalWordTypoRatio * personalCount(w). Set 0 to disable.
   */
  readonly personalWordTypoRatio: number;
  /** Minimum net score to replace a rare in-dictionary word. */
  readonly realWordMargin: number;
  /** Minimum gap between #1 and #2 candidates for real-word edits. */
  readonly realWordAmbiguityMargin: number;
  /** Only consider replacing in-dictionary words rarer than this frequency (0 disables real-word edits). */
  readonly realWordFreqCeiling: number;
  /** Max personal count for a real word to qualify as rare (unless shadowed by personalWordTypoRatio). */
  readonly realWordMaxPersonalCount: number;
  /** Candidate frequency must exceed original frequency by at least this ratio for real-word edits. */
  readonly realWordFreqRatio: number;
  /** Maximum keyboard edit cost allowed for real-word edits. */
  readonly realWordMaxEditCost: number;
  /** Maximum candidates sent to the LM scorer (excluding the original word). */
  readonly maxLmCandidates: number;
  /** Minimum word length for dictionary-only mode (scorer === null). */
  readonly dictOnlyMinLength: number;
  /** Maximum keyboard edit cost for dictionary-only mode. */
  readonly dictOnlyMaxEditCost: number;
  /** Minimum dictionary frequency for a dictionary-only target. */
  readonly dictOnlyMinTargetFreq: number;
  /** Minimum dictionary frequency for unambiguous 4-letter single-edit fixes in dictionary-only mode. */
  readonly dictOnlyShortMinTargetFreq: number;
  /** Minimum pre-score gap over runner-up in dictionary-only mode. */
  readonly dictOnlyRunnerUpGap: number;
  /** Allow ultra-high-confidence unambiguous 5+ letter OOV typos to short-circuit without calling the LM. */
  readonly fastPathEnabled: boolean;
}

export interface AutocorrectEngineOptions {
  readonly dictionary: ReadonlyMap<string, number>; // word -> frequency
  readonly scorer: AutocorrectScorer | null; // null = dictionary-only, stricter
  readonly thresholds?: Partial<AutocorrectThresholds>;
}
