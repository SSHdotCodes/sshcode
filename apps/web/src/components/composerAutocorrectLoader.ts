import type { ComposerPersonalWords } from "@t3tools/contracts";
import type { RemoteCorrector } from "~/autocorrect/remoteCorrector";
import { isChatWindow } from "~/chatWindow/chatWindowRole";
import type { ComposerAutocorrector } from "./composerAutocorrect";

/**
 * Loads the on-device corrector on first use and keeps what it learns on this
 * device: words the user undid a fix for, and the owner's own words from the
 * server. Typing never waits for any of it; words finished before the
 * corrector is ready simply go unchecked.
 */

export const AUTOCORRECT_LEARNED_STORAGE_KEY = "sshcode:autocorrect-learned:v1";
const MAX_LEARNED = 2000;
const RETRY_AFTER_MS = 60_000;
const PERSONAL_WORDS_TTL_MS = 30 * 60_000;
const PERSONAL_WORDS_RETRY_MS = 5_000;

let corrector: RemoteCorrector | null = null;
let loading = false;
let failedAt = 0;
let personalWords: ReadonlyMap<string, number> | null = null;
const wordsByComputer = new Map<string, ComposerPersonalWords["words"]>();
const personalWordsFetchedAt = new Map<string, number>();

export function readLearnedWords(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(AUTOCORRECT_LEARNED_STORAGE_KEY) ?? "[]",
    );
    return Array.isArray(parsed)
      ? parsed.filter((word): word is string => typeof word === "string")
      : [];
  } catch {
    return [];
  }
}

export function rememberLearnedWord(word: string): void {
  const normalized = word.toLowerCase();
  const words = readLearnedWords().filter((existing) => existing !== normalized);
  words.push(normalized);
  try {
    localStorage.setItem(
      AUTOCORRECT_LEARNED_STORAGE_KEY,
      JSON.stringify(words.slice(-MAX_LEARNED)),
    );
  } catch {
    // A full or blocked store only means the word is forgotten after a reload.
  }
}

async function load(): Promise<void> {
  try {
    const started = isChatWindow()
      ? (await import("~/chatWindow/sharedAutocorrect")).mainWindowCorrector()
      : await (await import("~/autocorrect/remoteCorrector")).startRemoteCorrector();
    started.learnWords(readLearnedWords());
    if (personalWords) started.setPersonalWords(personalWords);
    corrector = started;
  } catch {
    failedAt = Date.now();
  } finally {
    loading = false;
  }
}

/** The ready corrector, or null; the first call starts loading it. */
export function getComposerAutocorrector(): ComposerAutocorrector | null {
  if (!corrector && !loading && Date.now() - failedAt > RETRY_AFTER_MS) {
    loading = true;
    void load();
  }
  return corrector;
}

/** Fetches the owner's words from one environment at most every 30 minutes. */
export function refreshComposerPersonalWords(
  environmentId: string,
  read: (preview: boolean) => Promise<ComposerPersonalWords | undefined>,
): void {
  const last = personalWordsFetchedAt.get(environmentId) ?? 0;
  if (Date.now() - last < PERSONAL_WORDS_TTL_MS) return;
  fetchPersonalWords(environmentId, read, PERSONAL_WORDS_RETRY_MS);
}

/**
 * A failed try is made again by itself, each time after twice as long: a message box opens before
 * its computer is connected, and an older server never knows the request.
 */
function fetchPersonalWords(
  environmentId: string,
  read: (preview: boolean) => Promise<ComposerPersonalWords | undefined>,
  retryAfterMs: number,
): void {
  const askedAt = Date.now();
  personalWordsFetchedAt.set(environmentId, askedAt);
  const retry = () => {
    setTimeout(() => {
      // Another message box has asked since.
      if (personalWordsFetchedAt.get(environmentId) !== askedAt) return;
      fetchPersonalWords(environmentId, read, Math.min(retryAfterMs * 2, PERSONAL_WORDS_TTL_MS));
    }, retryAfterMs);
  };
  const apply = (result: ComposerPersonalWords | undefined) => {
    if (personalWordsFetchedAt.get(environmentId) !== askedAt) return;
    if (!result) return retry();
    // A complete count replaces this computer's preview without dropping
    // words that another computer uses.
    wordsByComputer.set(environmentId, result.words);
    const words = new Map<string, number>();
    for (const list of wordsByComputer.values()) {
      for (const { word, count } of list) words.set(word, Math.max(words.get(word) ?? 0, count));
    }
    personalWords = words;
    corrector?.setPersonalWords(words);
  };
  // After the first load this window already has a dictionary to use while it waits.
  void read(!wordsByComputer.has(environmentId)).then((result) => {
    apply(result);
    if (result?.refreshing && personalWordsFetchedAt.get(environmentId) === askedAt)
      void read(false).then(apply, retry);
  }, retry);
}
