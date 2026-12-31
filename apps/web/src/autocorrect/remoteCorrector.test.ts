import type { AutocorrectEngine, AutocorrectFix } from "@t3tools/shared/autocorrect";
import { describe, expect, it, vi } from "vite-plus/test";

import { startAutocorrectHost } from "./hostBridge";

vi.mock("./engineWorker.ts?worker", () => ({ default: vi.fn() }));
const { startRemoteCorrector } = await import("./remoteCorrector");

/** The real bridge on the other end of a stand-in worker. */
function workerWith(load: () => Promise<AutocorrectEngine>) {
  const page = new EventTarget();
  const inside = new EventTarget();
  const terminate = vi.fn();
  startAutocorrectHost(
    {
      post: (message) => void page.dispatchEvent(new MessageEvent("message", { data: message })),
      listen: (handler) =>
        inside.addEventListener("message", (event) => handler((event as MessageEvent).data)),
    },
    load,
  );
  const worker = Object.assign(page, {
    terminate,
    postMessage: (data: unknown) =>
      void inside.dispatchEvent(new MessageEvent("message", { data })),
  });
  return { worker: worker as unknown as Worker, terminate };
}

const request = { text: "i thsi", wordStart: 2, wordEnd: 6 };
const fix: AutocorrectFix = {
  start: 2,
  end: 6,
  original: "thsi",
  replacement: "this",
  confidence: 0.9,
};

describe("remote corrector", () => {
  it("answers with the fix, nothing yet, or never for a word that cannot change", async () => {
    const correct = vi.fn(async (asked: typeof request) => (asked === request ? null : fix));
    const { worker } = workerWith(async () => ({
      correct,
      needsCheck: ({ text }) => text !== "a good",
      learnWord: () => {},
      setPersonalWords: () => {},
    }));
    const corrector = await startRemoteCorrector(() => worker);
    expect(await corrector.correct(request)).toEqual(fix);
    correct.mockResolvedValueOnce(null);
    expect(await corrector.correct(request)).toBeNull();
    correct.mockClear();
    expect(await corrector.correct({ ...request, text: "a good" })).toBe("skipped");
    expect(correct).not.toHaveBeenCalled();
  });

  it("says that somebody types, but not with every letter", async () => {
    const typing = vi.fn();
    const { worker } = workerWith(async () => ({
      correct: async () => null,
      learnWord: () => {},
      setPersonalWords: () => {},
      typing,
    }));
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const corrector = await startRemoteCorrector(() => worker);
    for (let letter = 0; letter < 20; letter++) corrector.typing();
    await vi.waitFor(() => expect(typing).toHaveBeenCalledOnce());
    now.mockReturnValue(31_001);
    corrector.typing();
    await vi.waitFor(() => expect(typing).toHaveBeenCalledTimes(2));
    now.mockRestore();
  });

  it("passes on what it learns, and stops a check the text has moved past", async () => {
    const learned: string[] = [];
    let personal: ReadonlyMap<string, number> = new Map();
    let stopped: AbortSignal | undefined;
    const { worker } = workerWith(async () => ({
      correct: (_request, signal) => {
        stopped = signal;
        return new Promise(() => {});
      },
      learnWord: (word) => learned.push(word),
      setPersonalWords: (words) => {
        personal = words;
      },
    }));
    const corrector = await startRemoteCorrector(() => worker);
    corrector.learnWords(["ot", "nacl"]);
    corrector.learnWord("teh");
    corrector.setPersonalWords(new Map([["kestrel", 4]]));
    const abort = new AbortController();
    const answer = corrector.correct(request, abort.signal);
    await vi.waitFor(() => expect(stopped).toBeDefined());
    abort.abort();
    expect(await answer).toBeNull();
    expect(stopped?.aborted).toBe(true);
    expect(await corrector.correct(request, abort.signal)).toBeNull();
    expect(learned).toEqual(["ot", "nacl", "teh"]);
    expect(personal).toEqual(new Map([["kestrel", 4]]));
  });

  it("fails, and leaves no worker behind, when the dictionary or the worker does not load", async () => {
    const offline = workerWith(() => Promise.reject(new Error("offline")));
    await expect(startRemoteCorrector(() => offline.worker)).rejects.toThrow("offline");
    expect(offline.terminate).toHaveBeenCalledOnce();

    const broken = workerWith(() => new Promise(() => {}));
    const started = startRemoteCorrector(() => broken.worker);
    broken.worker.dispatchEvent(new Event("error"));
    await expect(started).rejects.toThrow("did not start");
    expect(broken.terminate).toHaveBeenCalledOnce();
  });
});
