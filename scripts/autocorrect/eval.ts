// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone offline eval CLI script run directly via Node.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import {
  createAutocorrectEngine,
  DEFAULT_AUTOCORRECT_THRESHOLDS,
  getAdjacentKeys,
  isProtectedContext,
  parseAutocorrectDictionary,
  type AutocorrectScorer,
  type AutocorrectThresholds,
} from "@t3tools/shared/autocorrect";

import {
  AUTOCORRECT_MODEL_CONFIG,
  type AutocorrectWorkerRequest,
} from "../../apps/web/src/autocorrect/modelConfig.ts";
import {
  loadTransformersAutocorrectScorer,
  type TransformersScorerDtype,
} from "../../apps/web/src/autocorrect/transformersScorer.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_DB_PATH = NodePath.join(NodeOS.homedir(), ".t3/userdata/statev2.sqlite");
const DEFAULT_DICT_PATH = NodePath.join(
  REPO_ROOT,
  "apps/web/public/autocorrect/frequency_dictionary_en_82_765.txt",
);

const MAX_DB_MESSAGES = 10_000;
const MAX_HISTORY_ASSISTANT_MESSAGES = 12_000;
const CONTEXT_WINDOW_CHARS = 380;
const MAX_EXAMPLE_PAIRS = 30;
const SAMPLE_EXAMPLE = "i checked the other account. of course, nothing, i swiycjed ot nacl";
const SAMPLE_EXPECTED = "i checked the other account. of course, nothing, i switched it back";

type EvalSplit = "dev" | "test";
type ContextMode = "space" | "full";

interface CliArgs {
  readonly modelId: string;
  readonly dtype: TransformersScorerDtype;
  readonly split: EvalSplit;
  readonly contextMode: ContextMode;
  readonly dbPath: string;
  readonly dictPath: string;
  readonly typoSamples: number;
  readonly untouchedMessages: number;
  readonly sweep: boolean;
  readonly dictOnly: boolean;
  readonly usePersonalWords: boolean;
  readonly seed: number;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let modelId: string = AUTOCORRECT_MODEL_CONFIG.modelId;
  let dtype: TransformersScorerDtype = AUTOCORRECT_MODEL_CONFIG.dtype;
  let split: EvalSplit = "test";
  let contextMode: ContextMode = "space";
  let dbPath = DEFAULT_DB_PATH;
  let dictPath = DEFAULT_DICT_PATH;
  let typoSamples = 250;
  let untouchedMessages = 250;
  let sweep = false;
  let dictOnly = false;
  let usePersonalWords = true;
  let seed = 20261214;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--model" && argv[i + 1]) {
      modelId = argv[++i]!;
    } else if (arg === "--dtype" && argv[i + 1]) {
      dtype = argv[++i] as Extract<AutocorrectWorkerRequest, { type: "init" }>["dtype"];
    } else if (arg === "--split" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== "dev" && val !== "test") throw new Error(`Invalid --split: ${val}`);
      split = val;
    } else if (arg === "--context-mode" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== "space" && val !== "full") throw new Error(`Invalid --context-mode: ${val}`);
      contextMode = val;
    } else if (arg === "--db" && argv[i + 1]) {
      dbPath = argv[++i]!;
    } else if (arg === "--dict" && argv[i + 1]) {
      dictPath = argv[++i]!;
    } else if (arg === "--typo-samples" && argv[i + 1]) {
      typoSamples = Number(argv[++i]!);
    } else if (arg === "--untouched-messages" && argv[i + 1]) {
      untouchedMessages = Number(argv[++i]!);
    } else if (arg === "--sweep") {
      sweep = true;
    } else if (arg === "--dict-only") {
      dictOnly = true;
    } else if (arg === "--no-personal-words") {
      usePersonalWords = false;
    } else if (arg === "--with-personal-words") {
      usePersonalWords = true;
    } else if (arg === "--seed" && argv[i + 1]) {
      seed = Number(argv[++i]!);
    }
  }

  return {
    modelId,
    dtype,
    split,
    contextMode,
    dbPath,
    dictPath,
    typoSamples,
    untouchedMessages,
    sweep,
    dictOnly,
    usePersonalWords,
    seed,
  };
}

// Deterministic Mulberry32 PRNG so every model and sweep sees the exact same samples.
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
}

interface TimestampedMessage {
  readonly text: string;
  readonly createdAt: string;
}

function loadOwnerMessagesReadOnly(dbPath: string): TimestampedMessage[] {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT created_at AS createdAt, json_extract(payload_json, '$.text') AS text
      FROM orchestration_v2_projection_messages
      WHERE role = 'user'
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(payload_json, '$.delegatedCompletion') IS NULL
        AND json_extract(payload_json, '$.notification') IS NULL
      ORDER BY created_at ASC, message_id ASC
      LIMIT ?
    `);
    const rows = stmt.all(MAX_DB_MESSAGES) as Array<{ createdAt: unknown; text: unknown }>;
    const messages: TimestampedMessage[] = [];
    for (const row of rows) {
      if (typeof row.text !== "string" || typeof row.createdAt !== "string") continue;
      const trimmed = row.text.trim();
      if (trimmed.length >= 12 && trimmed.length <= 2000) {
        messages.push({ text: trimmed, createdAt: row.createdAt });
      }
    }
    return messages;
  } finally {
    db.close();
  }
}

function loadHistoryAssistantMessagesReadOnly(dbPath: string, cutoffCreatedAt: string): string[] {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT json_extract(payload_json, '$.text') AS text
      FROM orchestration_v2_projection_messages
      WHERE role = 'assistant'
        AND created_at <= ?
      ORDER BY created_at DESC, message_id DESC
      LIMIT ?
    `);
    const rows = stmt.all(cutoffCreatedAt, MAX_HISTORY_ASSISTANT_MESSAGES) as Array<{
      text: unknown;
    }>;
    const messages: string[] = [];
    for (const row of rows) {
      if (typeof row.text !== "string") continue;
      if (row.text.length > 0) {
        messages.push(row.text);
      }
    }
    return messages;
  } finally {
    db.close();
  }
}

interface WordSpan {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

function extractEligibleWords(text: string): WordSpan[] {
  const spans: WordSpan[] = [];
  const regex = /[a-zA-Z]{2,}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const word = match[0];
    const start = match.index;
    const end = start + word.length;
    if (isProtectedContext(text, start, end)) continue;
    // Lowercase or Capitalized only (skip ALLCAPS / camelCase / mixedCase).
    if (!/^[a-z]+$|^[A-Z][a-z]+$/.test(word)) continue;
    spans.push({ word, start, end });
  }
  return spans;
}

const PERSONAL_FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const PERSONAL_INLINE_CODE = /`[^`\n]*`/g;
const PERSONAL_LINK_OR_PATH = /\b(?:https?:\/\/|www\.)\S+|(?:~|\.{0,2})\/\S+|\S+@\S+\.\S+/g;
const PERSONAL_WORD = /[A-Za-z][A-Za-z']*/g;

function buildPersonalWords(
  historyUserMessages: readonly string[],
  historyAssistantMessages: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const addTexts = (texts: readonly string[]): void => {
    for (const text of texts) {
      const prose = text
        .replace(PERSONAL_FENCED_CODE, " ")
        .replace(PERSONAL_INLINE_CODE, " ")
        .replace(PERSONAL_LINK_OR_PATH, " ");
      for (const match of prose.matchAll(PERSONAL_WORD)) {
        const word = match[0].replace(/'+$/, "").toLowerCase();
        if (word.length < 2) continue;
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
  };
  addTexts(historyUserMessages);
  addTexts(historyAssistantMessages);
  return counts;
}

function applySingleKeyboardError(word: string, rng: () => number): string {
  const len = word.length;
  const r = rng();

  // 42% adjacent-key substitution
  if (r < 0.42 || len < 3) {
    const pos = Math.floor(rng() * len);
    const ch = word[pos]!;
    const neighbors = getAdjacentKeys(ch);
    if (neighbors.length === 0) return word;
    const replacement = neighbors[Math.floor(rng() * neighbors.length)]!;
    return word.slice(0, pos) + replacement + word.slice(pos + 1);
  }

  // 22% adjacent transposition
  if (r < 0.64) {
    const candidates: number[] = [];
    for (let i = 0; i < len - 1; i++) {
      if (word[i] !== word[i + 1]) candidates.push(i);
    }
    if (candidates.length > 0) {
      const pos = candidates[Math.floor(rng() * candidates.length)]!;
      return word.slice(0, pos) + word[pos + 1]! + word[pos]! + word.slice(pos + 2);
    }
  }

  // 18% letter omission (skip first char occasionally, usually interior/end)
  if (r < 0.82 && len >= 3) {
    const pos = Math.floor(rng() * len);
    return word.slice(0, pos) + word.slice(pos + 1);
  }

  // 18% extra character: half doubled letter, half adjacent fat-finger insertion
  const pos = Math.floor(rng() * len);
  const ch = word[pos]!;
  if (rng() < 0.5) {
    return word.slice(0, pos) + ch + word.slice(pos);
  }
  const neighbors = getAdjacentKeys(ch);
  if (neighbors.length === 0) return word;
  const extra = neighbors[Math.floor(rng() * neighbors.length)]!;
  return word.slice(0, pos + 1) + extra + word.slice(pos + 1);
}

function injectKeyboardTypo(originalWord: string, rng: () => number): string | null {
  const isCap = originalWord[0]! >= "A" && originalWord[0]! <= "Z";
  const lower = originalWord.toLowerCase();

  let numEdits = 1;
  const multiRoll = rng();
  if (lower.length >= 7 && multiRoll < 0.04) {
    numEdits = 3;
  } else if (lower.length >= 4 && multiRoll < 0.16) {
    numEdits = 2;
  }

  let mutated = lower;
  for (let step = 0; step < numEdits; step++) {
    mutated = applySingleKeyboardError(mutated, rng);
  }
  if (mutated === lower || mutated.length < 2 || !/^[a-z]+$/.test(mutated)) {
    return null;
  }
  return isCap ? mutated[0]!.toUpperCase() + mutated.slice(1) : mutated;
}

interface TypoCase {
  readonly text: string;
  readonly wordStart: number;
  readonly wordEnd: number;
  readonly typo: string;
  readonly groundTruth: string;
}

interface UntouchedCase {
  readonly text: string;
  readonly wordStart: number;
  readonly wordEnd: number;
  readonly word: string;
  readonly isNonDict: boolean;
}

function buildContextSlice(
  fullText: string,
  wordStart: number,
  wordEnd: number,
  contextMode: ContextMode,
): { readonly text: string; readonly wordStart: number; readonly wordEnd: number } {
  if (contextMode === "space") {
    const start = Math.max(0, wordEnd - CONTEXT_WINDOW_CHARS);
    const trailing =
      fullText[wordEnd] && /[ \t.,!?;:]/.test(fullText[wordEnd]!) ? fullText[wordEnd]! : " ";
    return {
      text: fullText.slice(start, wordEnd) + trailing,
      wordStart: wordStart - start,
      wordEnd: wordEnd - start,
    };
  }
  const half = Math.floor(CONTEXT_WINDOW_CHARS / 2);
  const start = Math.max(0, wordStart - half);
  const end = Math.min(fullText.length, start + CONTEXT_WINDOW_CHARS);
  return {
    text: fullText.slice(start, end),
    wordStart: wordStart - start,
    wordEnd: wordEnd - start,
  };
}

function buildDatasets(
  messages: readonly string[],
  dictionary: ReadonlyMap<string, number>,
  typoTarget: number,
  untouchedMessageLimit: number,
  contextMode: ContextMode,
  seed: number,
): { readonly typoCases: TypoCase[]; readonly untouchedCases: UntouchedCase[] } {
  const rng = createRng(seed);
  const shuffled = [...messages];
  shuffleInPlace(shuffled, rng);

  // Use first slice of messages for typo injection and a disjoint slice for untouched evaluation.
  const typoCases: TypoCase[] = [];
  for (const msg of shuffled) {
    if (typoCases.length >= typoTarget) break;
    const words = extractEligibleWords(msg).filter((w) => {
      const lower = w.word.toLowerCase();
      return dictionary.has(lower);
    });
    if (words.length === 0) continue;
    const picked = words[Math.floor(rng() * words.length)]!;
    const typo = injectKeyboardTypo(picked.word, rng);
    if (!typo) continue;

    const mutatedText = msg.slice(0, picked.start) + typo + msg.slice(picked.end);
    const sliced = buildContextSlice(
      mutatedText,
      picked.start,
      picked.start + typo.length,
      contextMode,
    );
    typoCases.push({
      text: sliced.text,
      wordStart: sliced.wordStart,
      wordEnd: sliced.wordEnd,
      typo,
      groundTruth: picked.word,
    });
  }

  const untouchedCases: UntouchedCase[] = [];
  const untouchedPool = shuffled.slice(0, Math.min(shuffled.length, untouchedMessageLimit));
  for (const msg of untouchedPool) {
    const words = extractEligibleWords(msg);
    for (const span of words) {
      const lower = span.word.toLowerCase();
      const sliced = buildContextSlice(msg, span.start, span.end, contextMode);
      untouchedCases.push({
        text: sliced.text,
        wordStart: sliced.wordStart,
        wordEnd: sliced.wordEnd,
        word: span.word,
        isNonDict: !dictionary.has(lower),
      });
    }
  }

  return { typoCases, untouchedCases };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

/**
 * Wraps an AutocorrectScorer to record warm per-call latencies and optionally cache
 * `logProbs` outputs by exact input tuple for rapid threshold sweeps.
 */
function createInstrumentedScorer(
  inner: AutocorrectScorer,
  cache: Map<string, readonly number[]> | null,
): {
  readonly scorer: AutocorrectScorer;
  readonly latenciesMs: number[];
} {
  const latenciesMs: number[] = [];
  const scorer: AutocorrectScorer = {
    async logProbs(texts, signal) {
      const key = cache ? texts.join("\u0000") : "";
      if (cache) {
        const hit = cache.get(key);
        if (hit) return hit;
      }
      const t0 = performance.now();
      const res = await inner.logProbs(texts, signal);
      const dt = performance.now() - t0;
      latenciesMs.push(dt);
      if (cache) {
        cache.set(key, res);
      }
      return res;
    },
  };
  return { scorer, latenciesMs };
}

interface EvalMetrics {
  readonly totalTypos: number;
  readonly exactFixes: number;
  readonly wrongFixes: number;
  readonly missedTypos: number;
  readonly fixRate: number;
  readonly wrongFixRate: number;
  readonly untouchedTotal: number;
  readonly untouchedChanges: number;
  readonly untouchedFalseChangeRate: number;
  readonly nonDictTotal: number;
  readonly nonDictChanges: number;
  readonly nonDictChangedShare: number;
  readonly examplePairs: readonly string[];
  readonly untouchedPairs: readonly string[];
  readonly p50Ms: number;
  readonly p90Ms: number;
  readonly lmCalls: number;
}

async function evaluateThresholds(params: {
  readonly dictionary: ReadonlyMap<string, number>;
  readonly personalWords: ReadonlyMap<string, number> | null;
  readonly scorer: AutocorrectScorer | null;
  readonly thresholds?: Partial<AutocorrectThresholds>;
  readonly typoCases: readonly TypoCase[];
  readonly untouchedCases: readonly UntouchedCase[];
  readonly cache: Map<string, readonly number[]> | null;
}): Promise<EvalMetrics> {
  const instrumented = params.scorer ? createInstrumentedScorer(params.scorer, params.cache) : null;
  const engine = createAutocorrectEngine({
    dictionary: params.dictionary,
    scorer: instrumented ? instrumented.scorer : null,
    ...(params.thresholds ? { thresholds: params.thresholds } : {}),
  });
  if (params.personalWords) {
    engine.setPersonalWords(params.personalWords);
  }

  let exactFixes = 0;
  let wrongFixes = 0;
  let missedTypos = 0;
  const examplePairs: string[] = [];

  for (const tc of params.typoCases) {
    const fix = await engine.correct({
      text: tc.text,
      wordStart: tc.wordStart,
      wordEnd: tc.wordEnd,
    });
    if (!fix) {
      missedTypos++;
    } else if (fix.replacement === tc.groundTruth) {
      exactFixes++;
      if (examplePairs.length < MAX_EXAMPLE_PAIRS) {
        examplePairs.push(`${tc.typo} -> ${fix.replacement}`);
      }
    } else {
      wrongFixes++;
      if (examplePairs.length < MAX_EXAMPLE_PAIRS) {
        examplePairs.push(`${tc.typo} -> ${fix.replacement} (expected ${tc.groundTruth})`);
      }
    }
  }

  let untouchedChanges = 0;
  let nonDictTotal = 0;
  let nonDictChanges = 0;
  const untouchedPairs: string[] = [];

  for (const uc of params.untouchedCases) {
    if (uc.isNonDict) nonDictTotal++;
    const fix = await engine.correct({
      text: uc.text,
      wordStart: uc.wordStart,
      wordEnd: uc.wordEnd,
    });
    if (fix) {
      untouchedChanges++;
      if (uc.isNonDict) nonDictChanges++;
      if (untouchedPairs.length < 15) {
        untouchedPairs.push(`${uc.word} -> ${fix.replacement}`);
      }
    }
  }

  const lats = instrumented ? instrumented.latenciesMs : [];
  const totalTypos = params.typoCases.length;
  const untouchedTotal = params.untouchedCases.length;

  return {
    totalTypos,
    exactFixes,
    wrongFixes,
    missedTypos,
    fixRate: totalTypos > 0 ? exactFixes / totalTypos : 0,
    wrongFixRate: totalTypos > 0 ? wrongFixes / totalTypos : 0,
    untouchedTotal,
    untouchedChanges,
    untouchedFalseChangeRate: untouchedTotal > 0 ? untouchedChanges / untouchedTotal : 0,
    nonDictTotal,
    nonDictChanges,
    nonDictChangedShare: nonDictTotal > 0 ? nonDictChanges / nonDictTotal : 0,
    examplePairs,
    untouchedPairs,
    p50Ms: percentile(lats, 50),
    p90Ms: percentile(lats, 90),
    lmCalls: lats.length,
  };
}

async function runSampleExample(
  dictionary: ReadonlyMap<string, number>,
  scorer: AutocorrectScorer | null,
  thresholds?: Partial<AutocorrectThresholds>,
): Promise<{
  readonly output: string;
  readonly matched: boolean;
  readonly fixes: readonly string[];
}> {
  const engine = createAutocorrectEngine({
    dictionary,
    scorer,
    ...(thresholds ? { thresholds } : {}),
  });

  // Pass 1: left-to-right with right context (and 1-word lookback after each fix).
  let cur = SAMPLE_EXAMPLE;
  const fixes: string[] = [];
  let offset = 0;

  while (offset < cur.length) {
    const match = /[a-zA-Z]+/.exec(cur.slice(offset));
    if (!match) break;
    const ws = offset + match.index;
    const we = ws + match[0].length;
    const fix = await engine.correct({ text: cur, wordStart: ws, wordEnd: we });
    if (fix) {
      fixes.push(`${fix.original}->${fix.replacement}`);
      cur = cur.slice(0, fix.start) + fix.replacement + cur.slice(fix.end);
      offset = fix.start + fix.replacement.length;
    } else {
      offset = we;
    }
  }

  return {
    output: cur,
    matched: cur === SAMPLE_EXPECTED,
    fixes,
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(2)}%`;
}

function printMetrics(label: string, m: EvalMetrics): void {
  console.log(`\n=== ${label} ===`);
  console.log(
    `Typos (${m.totalTypos}): fix=${fmtPct(m.fixRate)} (${m.exactFixes}), wrong-fix=${fmtPct(m.wrongFixRate)} (${m.wrongFixes}), missed=${fmtPct(m.missedTypos / Math.max(1, m.totalTypos))} (${m.missedTypos})`,
  );
  console.log(
    `Untouched (${m.untouchedTotal} words): false-change=${fmtPct(m.untouchedFalseChangeRate)} (${m.untouchedChanges}/${m.untouchedTotal}) [target <= 0.10%]`,
  );
  console.log(
    `Real non-dictionary words changed: ${fmtPct(m.nonDictChangedShare)} (${m.nonDictChanges}/${m.nonDictTotal})`,
  );
  if (m.lmCalls > 0) {
    console.log(
      `Warm LM latency (${m.lmCalls} calls): p50=${m.p50Ms.toFixed(1)} ms, p90=${m.p90Ms.toFixed(1)} ms`,
    );
  }
  console.log(`Example typo->fix pairs (${m.examplePairs.length}/${MAX_EXAMPLE_PAIRS} max):`);
  for (const pair of m.examplePairs) {
    console.log(`  ${pair}`);
  }
  if (m.untouchedPairs.length > 0) {
    console.log(`Untouched changed word pairs (${m.untouchedPairs.length} shown):`);
    for (const pair of m.untouchedPairs) {
      console.log(`  ${pair}`);
    }
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const dictText = NodeFS.readFileSync(args.dictPath, "utf8");
  const dictionary = parseAutocorrectDictionary(dictText);

  const allMessages = loadOwnerMessagesReadOnly(args.dbPath);
  const historyEnd = Math.floor(allMessages.length * 0.5);
  const devEnd = Math.floor(allMessages.length * 0.75);

  const historyRows = allMessages.slice(0, historyEnd);
  const historyUserMessages = historyRows.map((m) => m.text);
  const historyCutoff = historyRows[historyRows.length - 1]?.createdAt ?? "";
  const historyAssistantMessages =
    args.usePersonalWords && historyCutoff
      ? loadHistoryAssistantMessagesReadOnly(args.dbPath, historyCutoff)
      : [];
  const devMessages = allMessages.slice(historyEnd, devEnd).map((m) => m.text);
  const testMessages = allMessages.slice(devEnd).map((m) => m.text);

  const personalWords = args.usePersonalWords
    ? buildPersonalWords(historyUserMessages, historyAssistantMessages)
    : null;
  const splitMessages = args.split === "dev" ? devMessages : testMessages;
  const splitSeed = args.split === "dev" ? args.seed : args.seed + 997;

  const { typoCases, untouchedCases } = buildDatasets(
    splitMessages,
    dictionary,
    args.typoSamples,
    args.untouchedMessages,
    args.contextMode,
    splitSeed,
  );

  console.log(
    `Loaded ${allMessages.length} owner messages (history=${historyUserMessages.length} user + ${historyAssistantMessages.length} assistant, dev=${devMessages.length}, test=${testMessages.length}); split=${args.split}, contextMode=${args.contextMode}, personalWords=${personalWords ? personalWords.size : 0}`,
  );
  console.log(
    `Dataset: ${typoCases.length} injected typos, ${untouchedCases.length} untouched words (${untouchedCases.filter((u) => u.isNonDict).length} non-dict)`,
  );

  if (args.dictOnly) {
    const dictMetrics = await evaluateThresholds({
      dictionary,
      personalWords,
      scorer: null,
      typoCases,
      untouchedCases,
      cache: null,
    });
    printMetrics(`Dictionary-only (${args.split})`, dictMetrics);
    return;
  }

  const loadStart = performance.now();
  const loaded = await loadTransformersAutocorrectScorer({
    modelId: args.modelId,
    // The shipped model is evaluated at the commit the app pins; other models at their latest.
    ...(args.modelId === AUTOCORRECT_MODEL_CONFIG.modelId
      ? { revision: AUTOCORRECT_MODEL_CONFIG.revision }
      : {}),
    dtype: args.dtype,
    device: "cpu",
  });
  console.log(
    `Loaded ${args.modelId} (${args.dtype}) on ${loaded.device} in ${(performance.now() - loadStart).toFixed(0)} ms`,
  );

  // Warmup pass so reported p50/p90 exclude one-time ONNX graph JIT/allocation.
  await loaded.scorer.logProbs([
    "i checked the other account. of course, nothing, i swiycjed",
    "i checked the other account. of course, nothing, i switched",
  ]);

  const cache = args.sweep ? new Map<string, readonly number[]>() : null;

  // Prime cache with widest candidate set if sweeping (disable personalWordTypoRatio filter
  // on prime pass? Actually pass low ratio=50 so shadowed personal words also enter cache).
  const baseline = await evaluateThresholds({
    dictionary,
    personalWords,
    scorer: loaded.scorer,
    ...(args.sweep ? { thresholds: { personalWordTypoRatio: 25 } } : {}),
    typoCases,
    untouchedCases,
    cache,
  });

  printMetrics(`${args.modelId} (${args.dtype}) [${args.split}]`, baseline);

  const exampleResult = await runSampleExample(dictionary, loaded.scorer);
  console.log(
    `\nSample example: ${exampleResult.matched ? "PASS" : "FAIL"} | fixes=[${exampleResult.fixes.join(", ")}]`,
  );

  if (args.sweep && cache) {
    console.log("\n=== Threshold & R sweep on cached LM scores ===");
    const candidates: Array<{
      readonly thresholds: Partial<AutocorrectThresholds>;
      readonly metrics: EvalMetrics;
      readonly objective: number;
    }> = [];

    const ratios = [0, 50, 100, 150, 200, 250, 300, 500];
    const extraEditPenalties = [0, 1.0, 1.5, 2.0, 2.5];
    const oovMargins = [3.0, 3.5, 4.0];

    for (const personalWordTypoRatio of ratios) {
      for (const extraEditPenalty of extraEditPenalties) {
        for (const oovMargin of oovMargins) {
          const thresholds: Partial<AutocorrectThresholds> = {
            ...DEFAULT_AUTOCORRECT_THRESHOLDS,
            personalWordTypoRatio,
            extraEditPenalty,
            oovMargin,
          };
          const metrics = await evaluateThresholds({
            dictionary,
            personalWords,
            scorer: loaded.scorer,
            thresholds,
            typoCases,
            untouchedCases,
            cache,
          });
          const fpPenalty = metrics.untouchedFalseChangeRate > 0.001 ? 10 : 0;
          const objective =
            metrics.fixRate -
            4 * metrics.wrongFixRate -
            20 * metrics.untouchedFalseChangeRate -
            fpPenalty;
          candidates.push({ thresholds, metrics, objective });
        }
      }
    }

    candidates.sort((a, b) => b.objective - a.objective);
    console.log(
      "Top 12 configs (sorted by fixRate - 4*wrongFix - 20*falseChange, <=0.1% FP preferred):",
    );
    for (const c of candidates.slice(0, 12)) {
      const t = c.thresholds;
      const m = c.metrics;
      console.log(
        `  R=${String(t.personalWordTypoRatio).padStart(3)} edPen=${t.extraEditPenalty} oov=${t.oovMargin} => fix=${fmtPct(m.fixRate)} wrong=${fmtPct(m.wrongFixRate)} fp=${fmtPct(m.untouchedFalseChangeRate)} (${m.untouchedChanges}/${m.untouchedTotal}) nonDict=${fmtPct(m.nonDictChangedShare)}`,
      );
    }

    console.log("\nBreakdown by R (at extraEditPenalty=1.5, oovMargin=3.0):");
    for (const r of ratios) {
      const hit = candidates.find(
        (c) =>
          c.thresholds.personalWordTypoRatio === r &&
          c.thresholds.extraEditPenalty === 1.5 &&
          c.thresholds.oovMargin === 3.0,
      );
      if (hit) {
        const m = hit.metrics;
        console.log(
          `  R=${String(r).padStart(3)} => fix=${fmtPct(m.fixRate)} (${m.exactFixes}) wrong=${fmtPct(m.wrongFixRate)} (${m.wrongFixes}) fp=${fmtPct(m.untouchedFalseChangeRate)} (${m.untouchedChanges}/${m.untouchedTotal}) nonDict=${fmtPct(m.nonDictChangedShare)}`,
        );
      }
    }
  }

  await loaded.dispose();
}

await main();
