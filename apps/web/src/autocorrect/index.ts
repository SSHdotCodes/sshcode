import {
  createAutocorrectEngine,
  prepareAutocorrectDictionary,
  type AutocorrectBackendStatus,
  type AutocorrectEngine,
  type AutocorrectFix,
  type AutocorrectRequest,
  type AutocorrectScorer,
} from "@t3tools/shared/autocorrect";

import { runWhileIdle } from "../lib/idleWork.ts";
import {
  AUTOCORRECT_DICTIONARY_PATH,
  AUTOCORRECT_MODEL_CONFIG,
  type AutocorrectWorkerRequest,
  type AutocorrectWorkerResponse,
} from "./modelConfig.ts";
import AutocorrectWorker from "./worker.ts?worker";

interface PendingScoreRequest {
  readonly resolve: (scores: readonly number[]) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup?: () => void;
}

export interface AutocorrectLoaderDeps {
  readonly fetchDictionary?: () => Promise<string>;
  readonly createWorker?: () => Worker | null;
  readonly origin?: string;
  /**
   * Stop the model's worker after this long without a word to check. The next word starts it
   * again and waits for its answer, about a second. Left out, the model stays loaded.
   */
  readonly restAfterMs?: number;
  /** Load the model with the first letter somebody types instead of with the dictionary. */
  readonly startWithTyping?: boolean;
}

export interface WebAutocorrectEngine extends AutocorrectEngine {
  readonly getStatus: () => AutocorrectBackendStatus;
  readonly subscribeStatus: (listener: (status: AutocorrectBackendStatus) => void) => () => void;
  /** Somebody types: a model that is not loaded starts loading, ahead of the word to check. */
  readonly typing: () => void;
}

/** How long the first words wait for the model. It may have to be downloaded first. */
const FIRST_MODEL_WAIT_MS = 5_000;

/** How long a model that failed is left alone, before the next word tries it again. */
const RETRY_FAILED_AFTER_MS = 5 * 60_000;

function normalizeBackend(device: string): AutocorrectBackendStatus["backend"] {
  if (device === "webgpu") return "webgpu";
  if (device === "wasm") return "wasm";
  return "dictionary-only";
}

class LiveUpgradingAutocorrectEngine implements WebAutocorrectEngine {
  private readonly dictionary: ReadonlyMap<string, number>;
  private readonly dictOnlyEngine: AutocorrectEngine;
  private activeEngine: AutocorrectEngine;
  private readonly learnedWords = new Set<string>();
  private personalWords = new Map<string, number>();
  private status: AutocorrectBackendStatus = { backend: "dictionary-only" };
  private readonly statusListeners = new Set<(status: AutocorrectBackendStatus) => void>();

  readonly typing: () => void;

  /** `typing` is also called for every word, also those the dictionary answers alone. */
  constructor(dictionary: ReadonlyMap<string, number>, typing: () => void) {
    this.typing = typing;
    this.dictionary = dictionary;
    this.dictOnlyEngine = createAutocorrectEngine({ dictionary, scorer: null });
    this.activeEngine = this.dictOnlyEngine;
  }

  private publishStatus(next: AutocorrectBackendStatus): void {
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  upgrade(scorer: AutocorrectScorer, status: AutocorrectBackendStatus): void {
    const nextEngine = createAutocorrectEngine({ dictionary: this.dictionary, scorer });
    if (this.personalWords.size > 0) {
      nextEngine.setPersonalWords(this.personalWords);
    }
    for (const word of this.learnedWords) {
      nextEngine.learnWord(word);
    }
    this.activeEngine = nextEngine;
    this.publishStatus(status);
  }

  downgradeToDictionaryOnly(status?: AutocorrectBackendStatus): void {
    this.activeEngine = this.dictOnlyEngine;
    this.publishStatus(status ?? { backend: "dictionary-only" });
  }

  getStatus(): AutocorrectBackendStatus {
    return this.status;
  }

  subscribeStatus(listener: (status: AutocorrectBackendStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  correct(request: AutocorrectRequest, signal?: AbortSignal): Promise<AutocorrectFix | null> {
    this.typing();
    return this.activeEngine.correct(request, signal);
  }

  needsCheck(request: AutocorrectRequest): boolean {
    return this.activeEngine.needsCheck ? this.activeEngine.needsCheck(request) : true;
  }

  isWordAlwaysSkipped(word: string): boolean {
    return this.activeEngine.isWordAlwaysSkipped
      ? this.activeEngine.isWordAlwaysSkipped(word)
      : false;
  }

  learnWord(word: string): void {
    const normalized = word.trim().toLowerCase();
    if (normalized.length > 0) {
      this.learnedWords.add(normalized);
    }
    this.dictOnlyEngine.learnWord(word);
    if (this.activeEngine !== this.dictOnlyEngine) {
      this.activeEngine.learnWord(word);
    }
  }

  setPersonalWords(words: ReadonlyMap<string, number>): void {
    this.personalWords = new Map(words);
    this.dictOnlyEngine.setPersonalWords(words);
    if (this.activeEngine !== this.dictOnlyEngine) {
      this.activeEngine.setPersonalWords(words);
    }
  }
}

class WorkerScorerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingScoreRequest>();
  private nextRequestId = 1;
  private disposed = false;

  readonly scorer: AutocorrectScorer;

  constructor(
    worker: Worker,
    callbacks: {
      readonly onReady: (scorer: AutocorrectScorer, status: AutocorrectBackendStatus) => void;
      readonly onFailure: (status: AutocorrectBackendStatus) => void;
    },
  ) {
    this.worker = worker;

    this.scorer = {
      logProbs: (texts, signal) => this.score(texts, signal),
    };

    worker.addEventListener("message", (event: MessageEvent<AutocorrectWorkerResponse>) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === "ready") {
        if (!this.disposed) {
          callbacks.onReady(this.scorer, {
            backend: normalizeBackend(msg.device),
            ...(msg.secureContext !== undefined ? { secureContext: msg.secureContext } : {}),
            ...(msg.hasWebGpu !== undefined ? { hasWebGpu: msg.hasWebGpu } : {}),
          });
        }
        return;
      }

      if (msg.type === "init-error") {
        this.failAll(new Error(msg.message));
        callbacks.onFailure({
          backend: "dictionary-only",
          error: msg.message,
          ...(msg.secureContext !== undefined ? { secureContext: msg.secureContext } : {}),
          ...(msg.hasWebGpu !== undefined ? { hasWebGpu: msg.hasWebGpu } : {}),
        });
        return;
      }

      if (msg.type === "result") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          entry.cleanup?.();
          entry.resolve(msg.scores);
        }
        return;
      }

      if (msg.type === "score-error") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          entry.cleanup?.();
          entry.reject(new Error(msg.message));
        }
      }
    });

    worker.addEventListener("error", () => {
      this.failAll(new Error("Autocorrect worker terminated unexpectedly"));
      callbacks.onFailure({
        backend: "dictionary-only",
        error: "Autocorrect worker terminated unexpectedly",
      });
    });
  }

  init(origin: string): void {
    const msg: AutocorrectWorkerRequest = {
      type: "init",
      origin,
      modelId: AUTOCORRECT_MODEL_CONFIG.modelId,
      revision: AUTOCORRECT_MODEL_CONFIG.revision,
      dtype: AUTOCORRECT_MODEL_CONFIG.dtype,
      files: AUTOCORRECT_MODEL_CONFIG.files,
    };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated Worker.postMessage does not accept a targetOrigin string.
    this.worker.postMessage(msg);
  }

  private score(texts: readonly string[], signal?: AbortSignal): Promise<readonly number[]> {
    if (this.disposed) {
      return Promise.reject(new Error("Autocorrect worker is not available"));
    }
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }

    const id = this.nextRequestId++;
    return new Promise<readonly number[]>((resolve, reject) => {
      let cleanup: (() => void) | undefined;
      if (signal) {
        const onAbort = (): void => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          const cancelMsg: AutocorrectWorkerRequest = { type: "cancel", id };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated Worker.postMessage does not accept a targetOrigin string.
          this.worker.postMessage(cancelMsg);
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, { resolve, reject, ...(cleanup ? { cleanup } : {}) });
      const scoreMsg: AutocorrectWorkerRequest = { type: "score", id, texts };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated Worker.postMessage does not accept a targetOrigin string.
      this.worker.postMessage(scoreMsg);
    });
  }

  /** Ends the worker and the words it still had. */
  stop(): void {
    this.worker.terminate();
    this.failAll(new Error("Autocorrect worker was stopped"));
  }

  private failAll(error: Error): void {
    this.disposed = true;
    for (const entry of this.pending.values()) {
      entry.cleanup?.();
      entry.reject(error);
    }
    this.pending.clear();
  }
}

async function defaultFetchDictionary(): Promise<string> {
  const baseUrl =
    typeof import.meta.env?.BASE_URL === "string"
      ? import.meta.env.BASE_URL.replace(/\/$/, "")
      : "";
  // oxlint-disable-next-line t3code/no-plaintext-environment-io -- Static app-bundled dictionary asset served from public/, not an environment API call.
  const response = await fetch(`${baseUrl}${AUTOCORRECT_DICTIONARY_PATH}`);
  if (!response.ok) {
    throw new Error(`Failed to fetch autocorrect dictionary (${response.status})`);
  }
  return response.text();
}

function defaultCreateWorker(): Worker | null {
  if (typeof Worker === "undefined") {
    return null;
  }
  try {
    return new AutocorrectWorker();
  } catch {
    return null;
  }
}

function resolveOrigin(override?: string): string {
  if (override) return override;
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  if (typeof self !== "undefined" && "location" in self && self.location?.origin) {
    return self.location.origin;
  }
  return "http://localhost";
}

export function createAutocorrectLoader(deps: AutocorrectLoaderDeps = {}) {
  const fetchDictionary = deps.fetchDictionary ?? defaultFetchDictionary;
  const createWorker = deps.createWorker ?? defaultCreateWorker;

  let enginePromise: Promise<LiveUpgradingAutocorrectEngine> | null = null;
  let liveEngine: LiveUpgradingAutocorrectEngine | null = null;
  let readyScorer: AutocorrectScorer | null = null;
  let readyStatus: AutocorrectBackendStatus | null = null;
  let workerStarted = false;
  let model: Promise<AutocorrectScorer> | null = null;
  let stopModel = (): void => {};
  let failedAt: number | null = null;
  let restartedAt = -Infinity;
  let firstStartedAt = 0;
  let checking = 0;
  let restTimer: ReturnType<typeof setTimeout> | undefined;

  const restLater = (): void => {
    if (deps.restAfterMs === undefined) return;
    clearTimeout(restTimer);
    restTimer = setTimeout(() => {
      if (checking > 0) return;
      stopModel();
      model = null;
    }, deps.restAfterMs);
  };

  /** The dictionary goes on alone until a word comes `RETRY_FAILED_AFTER_MS` later. */
  const modelFailed = (status: AutocorrectBackendStatus): void => {
    stopModel();
    model = null;
    failedAt = Date.now();
    readyScorer = null;
    readyStatus = status;
    liveEngine?.downgradeToDictionaryOnly(status);
  };

  /**
   * A loaded model that cannot score a word cannot score any: the GPU was reset under it. The next
   * word gets a fresh one, unless that has just been tried.
   */
  const modelBroke = (error: unknown): void => {
    if (Date.now() - restartedAt < RETRY_FAILED_AFTER_MS) {
      const message = error instanceof Error ? error.message : String(error);
      return modelFailed({ backend: "dictionary-only", error: message });
    }
    restartedAt = Date.now();
    stopModel();
    model = null;
  };

  /** What the engine asks, whether or not the model is loaded right now. */
  const scorer: AutocorrectScorer = {
    logProbs: async (texts, signal) => {
      checking += 1;
      const asked = (model ??= startModel());
      try {
        const loaded = await (readyScorer ? asked : Promise.race([asked, firstWaitOver()]));
        return await loaded.logProbs(texts, signal).catch((error: unknown) => {
          if (!signal?.aborted && model === asked) modelBroke(error);
          throw error;
        });
      } finally {
        checking -= 1;
        restLater();
      }
    },
  };

  const startModel = (): Promise<AutocorrectScorer> =>
    new Promise((resolve, reject) => {
      const worker = createWorker();
      if (!worker) return reject(new Error("Autocorrect worker is not available"));
      const client = new WorkerScorerClient(worker, {
        onReady: (loaded, status) => {
          resolve(loaded);
          restLater();
          // Coming back from a rest changes nothing for the engine.
          if (readyScorer) return;
          readyScorer = scorer;
          readyStatus = status;
          if (liveEngine) {
            liveEngine.upgrade(scorer, status);
          }
        },
        onFailure: (status) => {
          reject(new Error(status.error));
          modelFailed(status);
        },
      });
      stopModel = () => client.stop();
      client.init(resolveOrigin(deps.origin));
    });

  const startModelAhead = (): void => {
    model = startModel();
    // The engine hears of a failure through its status and goes on without the model.
    model.catch(() => {});
  };

  const typing = (): void => {
    if (failedAt !== null) return retryFailedModel();
    if (deps.startWithTyping !== true || model) return;
    startModelAhead();
    if (readyScorer) return;
    // As after a rest, the words from here on wait for it: the dictionary alone fixes few.
    const engine = liveEngine;
    engine?.upgrade(scorer, engine.getStatus());
    firstStartedAt = Date.now();
    setTimeout(() => {
      if (!readyScorer) engine?.downgradeToDictionaryOnly(engine.getStatus());
    }, FIRST_MODEL_WAIT_MS);
  };

  const firstWaitOver = () =>
    new Promise<never>((_, reject) => {
      const left = firstStartedAt + FIRST_MODEL_WAIT_MS - Date.now();
      setTimeout(() => reject(new Error("The autocorrect model is still loading")), left);
    });

  const ensureWorkerStarted = (): void => {
    if (deps.startWithTyping === true || workerStarted) return;
    workerStarted = true;
    startModelAhead();
  };

  const retryFailedModel = (): void => {
    if (failedAt === null || Date.now() - failedAt < RETRY_FAILED_AFTER_MS) return;
    failedAt = null;
    startModelAhead();
  };

  const getAutocorrectEngine = (): Promise<WebAutocorrectEngine> => {
    ensureWorkerStarted();

    if (!enginePromise) {
      enginePromise = fetchDictionary()
        .then((text) => runWhileIdle(prepareAutocorrectDictionary(text)))
        .then((dictionary) => {
          const engine = new LiveUpgradingAutocorrectEngine(dictionary, typing);
          liveEngine = engine;
          if (readyScorer && readyStatus) {
            engine.upgrade(readyScorer, readyStatus);
          } else if (readyStatus) {
            engine.downgradeToDictionaryOnly(readyStatus);
          }
          return engine;
        })
        .catch((error) => {
          enginePromise = null;
          throw error;
        });
    }

    return enginePromise;
  };

  const prefetchAutocorrect = (): void => {
    void getAutocorrectEngine().catch(() => {});
  };

  return { getAutocorrectEngine, prefetchAutocorrect };
}

const defaultLoader = createAutocorrectLoader();

/**
 * Lazily loads the autocorrect dictionary and starts loading the on-device LM in a Web Worker.
 * Resolves as soon as the dictionary is ready (never blocks typing) and starts dictionary-only
 * until the worker signals that the model is warm and ready.
 */
export function getAutocorrectEngine(): Promise<WebAutocorrectEngine> {
  return defaultLoader.getAutocorrectEngine();
}

/**
 * Begins loading the dictionary and on-device LM in the background before the user types.
 */
export function prefetchAutocorrect(): void {
  defaultLoader.prefetchAutocorrect();
}
