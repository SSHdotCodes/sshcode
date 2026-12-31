import type {
  AutocorrectFix,
  AutocorrectHostEvent,
  AutocorrectHostRequest,
  AutocorrectRequest,
} from "@t3tools/shared/autocorrect";

import EngineWorker from "./engineWorker.ts?worker";

export interface RemoteCorrector {
  /** "skipped" when no words around it could ever get this one changed. */
  readonly correct: (
    request: AutocorrectRequest,
    signal?: AbortSignal,
  ) => Promise<AutocorrectFix | "skipped" | null>;
  /** Called with every letter typed. Loads the model when it is not, ahead of the first word. */
  readonly typing: () => void;
  readonly learnWord: (word: string) => void;
  readonly learnWords: (words: readonly string[]) => void;
  readonly setPersonalWords: (words: ReadonlyMap<string, number>) => void;
}

/** The model stays loaded for minutes, so its worker need not hear of every letter. */
const TYPING_EVERY_MS = 30_000;

/** Starts the corrector in its worker; resolves once it can answer. */
export function startRemoteCorrector(
  createWorker: () => Worker = () => new EngineWorker(),
): Promise<RemoteCorrector> {
  const worker = createWorker();
  const waiting = new Map<number, (answer: AutocorrectFix | "skipped" | null) => void>();
  let nextId = 1;
  let toldTypingAt = -Infinity;
  const post = (message: AutocorrectHostRequest) =>
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Dedicated Worker.postMessage does not accept a targetOrigin string.
    worker.postMessage(JSON.stringify(message));
  const answer = (id: number, value: AutocorrectFix | "skipped" | null) => {
    waiting.get(id)?.(value);
    waiting.delete(id);
  };
  const learnWords = (words: readonly string[]) => {
    if (words.length > 0) post({ type: "learn", words });
  };

  const corrector: RemoteCorrector = {
    correct: (request, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const id = nextId++;
        const cancel = () => {
          post({ type: "cancel", id });
          answer(id, null);
        };
        waiting.set(id, (value) => {
          signal?.removeEventListener("abort", cancel);
          resolve(value);
        });
        signal?.addEventListener("abort", cancel);
        post({ type: "correct", id, request });
      }),
    typing: () => {
      const now = performance.now();
      if (now - toldTypingAt < TYPING_EVERY_MS) return;
      toldTypingAt = now;
      post({ type: "typing" });
    },
    learnWord: (word) => learnWords([word]),
    learnWords,
    setPersonalWords: (words) => post({ type: "personal-words", words: [...words] }),
  };

  return new Promise((resolve, reject) => {
    const fail = (message: string) => {
      worker.terminate();
      reject(new Error(message));
    };
    // A script that does not load reports here and nowhere else. Once running, the worker outlives
    // a stray error, and the composer gives up on an unanswered word by itself.
    const failedToStart = () => fail("The autocorrect worker did not start.");
    worker.addEventListener("error", failedToStart);
    worker.addEventListener("message", ({ data }: MessageEvent<AutocorrectHostEvent>) => {
      if (data.type === "result")
        answer(data.id, data.fix ?? (data.skipRecheck === true ? "skipped" : null));
      else if (data.type === "failed") fail(data.message);
      else if (data.type === "ready") {
        worker.removeEventListener("error", failedToStart);
        resolve(corrector);
      }
    });
  });
}
