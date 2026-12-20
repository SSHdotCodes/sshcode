import {
  classifyWordCase,
  DEV_TECH_SUPPLEMENT_WORDS,
  isProtectedContext,
  PROTECTED_CONTRACTIONS,
  SCOWL_US_ENGLISH_SET,
  type AutocorrectBackendStatus,
  type AutocorrectHostEvent,
  type AutocorrectHostRequest,
} from "@t3tools/shared/autocorrect";

import type {
  ComposerAutocorrectFix,
  ComposerAutocorrector,
  ComposerAutocorrectRequest,
} from "./composerAutocorrect";

/**
 * The phone's side of the hidden autocorrect WebView. The page runs the Mac's
 * engine; this client sends it words, remembers what the user taught it on
 * this device, and hands the composer a corrector only while the page answers.
 * Typing never waits: a word finished while the page loads goes unchecked.
 */

const MAX_LEARNED = 2000;
const MAX_KNOWN_SAFE_WORDS = 4000;
const PERSONAL_WORDS_TTL_MS = 30 * 60_000;
/** A page that stops answering must not hold up the composer's one-at-a-time checks. */
const CORRECT_TIMEOUT_MS = 20_000;

export interface AutocorrectHostClientDeps {
  readonly readLearnedWords: () => string[];
  readonly writeLearnedWords: (words: readonly string[]) => void;
  readonly now?: () => number;
}

export interface AutocorrectHostClient {
  /** The ready corrector, or null while the page loads or is gone. */
  readonly getCorrector: () => ComposerAutocorrector | null;
  /** Whether the page answers; the keyboard's own autocorrection stands down only then. */
  readonly isReady: () => boolean;
  /** Last reported backend status from the host page (confirms webgpu vs wasm vs dictionary-only). */
  readonly getStatus: () => AutocorrectBackendStatus;
  /** The user undid a fix: kept on this device, and told to the page now or once it loads. */
  readonly learnWord: (word: string) => void;
  /** A composer wants corrections, typing to this environment. */
  readonly want: (environmentId: string) => void;
  /** The environment whose composer last wanted corrections, or null; for the host view. */
  readonly getWanted: () => string | null;
  /** Notified when the wanted environment changes or the page comes or goes. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Fetches the owner's words from one environment at most every 30 minutes. */
  readonly refreshPersonalWords: (
    environmentId: string,
    read: () => Promise<
      | { readonly words: ReadonlyArray<{ readonly word: string; readonly count: number }> }
      | undefined
    >,
  ) => void;
  /** The host view: the page said ready, and `send` reaches it. */
  readonly attach: (send: (message: string) => void) => void;
  /** The host view: one message from the page. */
  readonly receive: (data: string) => void;
  /** The host view: the page is gone; pending checks answer "no fix". */
  readonly detach: () => void;
}

interface PendingCorrection {
  readonly word: string;
  readonly resolve: (fix: ComposerAutocorrectFix | null) => void;
  readonly cleanup: () => void;
}

export function createAutocorrectHostClient(
  deps: AutocorrectHostClientDeps,
): AutocorrectHostClient {
  const now = deps.now ?? Date.now;
  let send: ((message: string) => void) | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingCorrection>();
  let learned: string[] | null = null;
  let learnedSet: Set<string> | null = null;
  // Lowercase words the host engine marked always-skipped (e.g. common dictionary words).
  // Cleared whenever personalWords or the backend status changes so we never stale-skip.
  const knownSafeWords = new Set<string>();
  let personalWords: ReadonlyMap<string, number> | null = null;
  const personalWordsFetchedAt = new Map<string, number>();
  let wanted: string | null = null;
  let status: AutocorrectBackendStatus = { backend: "dictionary-only" };
  const listeners = new Set<() => void>();

  const post = (message: AutocorrectHostRequest) => send?.(JSON.stringify(message));
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const learnedWords = () => {
    if (learned === null) {
      learned = deps.readLearnedWords();
      learnedSet = new Set(learned.map((w) => w.toLowerCase()));
    }
    return learned;
  };
  const getLearnedSet = () => {
    learnedWords();
    return learnedSet!;
  };

  const rememberSafeWord = (word: string) => {
    const lower = word.toLowerCase();
    if (word !== lower || knownSafeWords.has(lower)) return;
    if (knownSafeWords.size >= MAX_KNOWN_SAFE_WORDS) {
      knownSafeWords.clear();
    }
    knownSafeWords.add(lower);
  };

  const finish = (id: number, fix: ComposerAutocorrectFix | null, wordAlwaysSkipped?: boolean) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (wordAlwaysSkipped && fix === null) {
      rememberSafeWord(entry.word);
    }
    entry.cleanup();
    entry.resolve(fix);
  };

  const needsCheck = (request: ComposerAutocorrectRequest): boolean => {
    const { text, wordStart, wordEnd } = request;
    if (wordStart < 0 || wordEnd <= wordStart || wordEnd > text.length) return false;
    const original = text.slice(wordStart, wordEnd);
    if (classifyWordCase(original) === "unsupported") return false;
    const lower = original.toLowerCase();
    if (
      PROTECTED_CONTRACTIONS.has(lower) ||
      DEV_TECH_SUPPLEMENT_WORDS.has(lower) ||
      SCOWL_US_ENGLISH_SET.has(lower) ||
      getLearnedSet().has(lower)
    ) {
      return false;
    }
    if (original === lower && knownSafeWords.has(lower)) {
      return false;
    }
    if (isProtectedContext(text, wordStart, wordEnd)) {
      return false;
    }
    return true;
  };

  const correct = (
    request: ComposerAutocorrectRequest,
    signal?: AbortSignal,
  ): Promise<ComposerAutocorrectFix | null> => {
    if (!send || signal?.aborted) return Promise.resolve(null);
    if (!needsCheck(request)) return Promise.resolve(null);
    const id = nextId++;
    const word = request.text.slice(request.wordStart, request.wordEnd);
    return new Promise((resolve) => {
      const onAbort = () => {
        if (!pending.has(id)) return;
        post({ type: "cancel", id });
        finish(id, null);
      };
      const timeout = setTimeout(onAbort, CORRECT_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(id, {
        word,
        resolve,
        cleanup: () => {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", onAbort);
        },
      });
      post({ type: "correct", id, request });
    });
  };

  const learnWord = (word: string) => {
    const normalized = word.trim().toLowerCase();
    if (normalized.length === 0) return;
    const words = learnedWords().filter((existing) => existing !== normalized);
    words.push(normalized);
    learned = words.slice(-MAX_LEARNED);
    learnedSet = new Set(learned.map((w) => w.toLowerCase()));
    deps.writeLearnedWords(learned);
    post({ type: "learn", words: [normalized] });
  };

  const corrector: ComposerAutocorrector = { correct, needsCheck, learnWord };

  const sendPersonalWords = () => {
    if (personalWords) post({ type: "personal-words", words: [...personalWords] });
  };

  return {
    getCorrector: () => (send ? corrector : null),
    isReady: () => send !== null,
    getStatus: () => status,
    learnWord,
    want: (environmentId) => {
      if (wanted === environmentId) return;
      wanted = environmentId;
      notify();
    },
    getWanted: () => wanted,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refreshPersonalWords: (environmentId, read) => {
      const last = personalWordsFetchedAt.get(environmentId);
      if (last !== undefined && now() - last < PERSONAL_WORDS_TTL_MS) return;
      personalWordsFetchedAt.set(environmentId, now());
      void read()
        .then((result) => {
          if (!result) return;
          const words = new Map(personalWords ?? []);
          for (const { word, count } of result.words) {
            words.set(word, Math.max(words.get(word) ?? 0, count));
          }
          personalWords = words;
          knownSafeWords.clear();
          sendPersonalWords();
        })
        .catch(() => {
          // An older server without the request: try again after the same wait.
        });
    },
    attach: (nextSend) => {
      for (const id of pending.keys()) finish(id, null);
      knownSafeWords.clear();
      status = { backend: "dictionary-only" };
      send = nextSend;
      // A fresh page knows nothing yet; give it this device's words first.
      const words = learnedWords();
      if (words.length > 0) post({ type: "learn", words });
      sendPersonalWords();
      notify();
    },
    receive: (data) => {
      let message: AutocorrectHostEvent;
      try {
        message = JSON.parse(data) as AutocorrectHostEvent;
      } catch {
        return;
      }
      if (message?.type === "result") {
        finish(message.id, message.fix ?? null, message.wordAlwaysSkipped);
      } else if (message?.type === "status") {
        knownSafeWords.clear();
        status = {
          backend: message.backend,
          ...(message.secureContext !== undefined ? { secureContext: message.secureContext } : {}),
          ...(message.hasWebGpu !== undefined ? { hasWebGpu: message.hasWebGpu } : {}),
          ...(message.error !== undefined ? { error: message.error } : {}),
        };
        if (typeof __DEV__ !== "undefined" && __DEV__) {
          console.info(
            `[autocorrect-host] backend=${status.backend} secureContext=${String(status.secureContext)} hasWebGpu=${String(status.hasWebGpu)}${status.error ? ` error=${status.error}` : ""}`,
          );
        }
        notify();
      }
    },
    detach: () => {
      const wasReady = send !== null;
      send = null;
      knownSafeWords.clear();
      status = { backend: "dictionary-only" };
      for (const id of pending.keys()) finish(id, null);
      if (wasReady) notify();
    },
  };
}
