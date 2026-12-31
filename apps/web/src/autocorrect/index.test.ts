import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { createAutocorrectLoader } from "./index.ts";
import type { AutocorrectWorkerRequest, AutocorrectWorkerResponse } from "./modelConfig.ts";

vi.mock("./worker.ts?worker", () => ({
  default: vi.fn(),
}));

const MINI_DICT = [
  "the 23135851162",
  "it 2813163874",
  "to 12136980858",
  "back 488024109",
  "switched 5245466",
  "receive 82000000",
  "mail 42000000",
].join("\n");

class FakeWorker {
  readonly posted: AutocorrectWorkerRequest[] = [];
  private readonly messageListeners: Array<
    (event: MessageEvent<AutocorrectWorkerResponse>) => void
  > = [];
  private readonly errorListeners: Array<() => void> = [];

  readonly terminate = vi.fn();

  postMessage(message: AutocorrectWorkerRequest): void {
    this.posted.push(message);
  }

  addEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === "message") {
      this.messageListeners.push(
        listener as (event: MessageEvent<AutocorrectWorkerResponse>) => void,
      );
    } else if (type === "error") {
      this.errorListeners.push(listener as () => void);
    }
  }

  emitMessage(data: AutocorrectWorkerResponse): void {
    const event = { data } as MessageEvent<AutocorrectWorkerResponse>;
    for (const listener of this.messageListeners) {
      listener(event);
    }
  }

  emitError(): void {
    for (const listener of this.errorListeners) {
      listener();
    }
  }
}

describe("apps/web/src/autocorrect loader", () => {
  it("resolves immediately in dictionary-only mode, then seamlessly upgrades once worker is ready while preserving learned & personal words", async () => {
    const fakeWorker = new FakeWorker();
    const loader = createAutocorrectLoader({
      fetchDictionary: async () => MINI_DICT,
      createWorker: () => fakeWorker as unknown as Worker,
      origin: "t3code://app",
    });

    const engine = await loader.getAutocorrectEngine();

    // Init message was dispatched to the worker with the app origin.
    expect(fakeWorker.posted[0]?.type).toBe("init");
    if (fakeWorker.posted[0]?.type === "init") {
      expect(fakeWorker.posted[0].origin).toBe("t3code://app");
    }

    // Before worker signals ready: dictionary-only mode fixes clear long typos, skips short context words.
    const dictFix = await engine.correct({
      text: "i recieve mail",
      wordStart: 2,
      wordEnd: 9,
    });
    expect(dictFix?.replacement).toBe("receive");

    const skippedBeforeLm = await engine.correct({
      text: "i switched it nacl",
      wordStart: 14,
      wordEnd: 18,
    });
    expect(skippedBeforeLm).toBeNull();

    // Record learned and personal words BEFORE upgrade.
    engine.learnWord("swiycjed");
    engine.setPersonalWords(new Map([["recieve", 3]]));

    // Worker becomes ready.
    fakeWorker.emitMessage({ type: "ready", device: "webgpu" });

    // Learned and personal words must still be protected after upgrade.
    expect(await engine.correct({ text: "i swiycjed it", wordStart: 2, wordEnd: 10 })).toBeNull();
    expect(await engine.correct({ text: "i recieve mail", wordStart: 2, wordEnd: 9 })).toBeNull();

    // Now an LM-requiring typo sends a score request to the worker and returns the LM fix.
    const fixPromise = engine.correct({
      text: "i switched it nacl",
      wordStart: 14,
      wordEnd: 18,
    });

    await vi.waitFor(() => {
      expect(fakeWorker.posted.some((m) => m.type === "score")).toBe(true);
    });
    const scoreMsg = fakeWorker.posted.find((m) => m.type === "score")!;
    if (scoreMsg.type !== "score") throw new Error("Expected score message");

    const scores = scoreMsg.texts.map((t) => (t.endsWith(" back") ? -6 : -26));
    fakeWorker.emitMessage({ type: "result", id: scoreMsg.id, scores });

    const lmFix = await fixPromise;
    expect(lmFix?.replacement).toBe("back");
  });

  it("forwards AbortSignal cancellation and gracefully falls back to dictionary-only on worker error", async () => {
    const fakeWorker = new FakeWorker();
    const loader = createAutocorrectLoader({
      fetchDictionary: async () => MINI_DICT,
      createWorker: () => fakeWorker as unknown as Worker,
      origin: "http://localhost:5733",
    });

    const engine = await loader.getAutocorrectEngine();
    fakeWorker.emitMessage({ type: "ready", device: "wasm" });

    const controller = new AbortController();
    const pending = engine.correct(
      { text: "i switched it nacl", wordStart: 14, wordEnd: 18 },
      controller.signal,
    );

    await vi.waitFor(() => {
      expect(fakeWorker.posted.some((m) => m.type === "score")).toBe(true);
    });
    controller.abort();
    expect(await pending).toBeNull();
    expect(fakeWorker.posted.some((m) => m.type === "cancel")).toBe(true);

    // Worker crash downgrades cleanly back to dictionary-only without throwing.
    fakeWorker.emitError();
    const fallbackFix = await engine.correct({
      text: "i recieve mail",
      wordStart: 2,
      wordEnd: 9,
    });
    expect(fallbackFix?.replacement).toBe("receive");
  });

  it("retries dictionary loading after a failed fetch instead of caching an empty dictionary", async () => {
    const fetchDictionary = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(MINI_DICT);
    const loader = createAutocorrectLoader({
      fetchDictionary,
      createWorker: () => null,
      origin: "http://localhost:5733",
    });

    await expect(loader.getAutocorrectEngine()).rejects.toThrow("offline");
    const engine = await loader.getAutocorrectEngine();
    expect(fetchDictionary).toHaveBeenCalledTimes(2);
    const fix = await engine.correct({ text: "i recieve mail", wordStart: 2, wordEnd: 9 });
    expect(fix?.replacement).toBe("receive");
  });

  it("lets the model go after a rest, and the next word waits for it to come back", async () => {
    const workers: FakeWorker[] = [];
    const loader = createAutocorrectLoader({
      fetchDictionary: async () => MINI_DICT,
      createWorker: () => {
        workers.push(new FakeWorker());
        return workers.at(-1) as unknown as Worker;
      },
      origin: "t3code://app",
      restAfterMs: 10 * 60_000,
    });
    const engine = await loader.getAutocorrectEngine();
    vi.useFakeTimers();
    try {
      workers[0]!.emitMessage({ type: "ready", device: "webgpu" });
      const typed = () =>
        engine.correct({ text: "i switched it nacl", wordStart: 14, wordEnd: 18 });
      const answer = async (worker: FakeWorker) => {
        await vi.waitFor(() => expect(worker.posted.at(-1)?.type).toBe("score"));
        const asked = worker.posted.at(-1)!;
        if (asked.type !== "score") throw new Error("Expected score message");
        const scores = asked.texts.map((text) => (text.endsWith(" back") ? -6 : -26));
        worker.emitMessage({ type: "result", id: asked.id, scores });
      };

      // Each word starts the ten minutes again.
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      const first = typed();
      await answer(workers[0]!);
      expect((await first)?.replacement).toBe("back");
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(workers[0]!.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(workers[0]!.terminate).toHaveBeenCalledOnce();

      const afterRest = typed();
      await vi.waitFor(() => expect(workers).toHaveLength(2));
      expect(workers[1]!.posted.map(({ type }) => type)).toEqual(["init"]);
      workers[1]!.emitMessage({ type: "ready", device: "webgpu" });
      await answer(workers[1]!);
      expect((await afterRest)?.replacement).toBe("back");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("with a model that waits for somebody to type", () => {
    const word = { text: "i switched it nacl", wordStart: 14, wordEnd: 18 };

    async function setup() {
      const workers: FakeWorker[] = [];
      const loader = createAutocorrectLoader({
        fetchDictionary: async () => MINI_DICT,
        createWorker: () => {
          workers.push(new FakeWorker());
          return workers.at(-1) as unknown as Worker;
        },
        origin: "t3code://app",
        startWithTyping: true,
        restAfterMs: 10 * 60_000,
      });
      const engine = await loader.getAutocorrectEngine();
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      const answer = async (worker: FakeWorker) => {
        await vi.waitFor(() => expect(worker.posted.at(-1)?.type).toBe("score"));
        const asked = worker.posted.at(-1)!;
        if (asked.type !== "score") throw new Error("Expected score message");
        const scores = asked.texts.map((text) => (text.endsWith(" back") ? -6 : -26));
        worker.emitMessage({ type: "result", id: asked.id, scores });
      };
      return { engine, workers, answer };
    }

    it("loads nothing for a window nobody types in, and the first word gets the model's fix", async () => {
      const { engine, workers, answer } = await setup();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(workers).toHaveLength(0);

      engine.typing();
      engine.typing();
      expect(workers).toHaveLength(1);
      const first = engine.correct(word);
      await vi.advanceTimersByTimeAsync(1_000);
      workers[0]!.emitMessage({ type: "ready", device: "webgpu" });
      await answer(workers[0]!);
      expect((await first)?.replacement).toBe("back");

      // Back from a rest, the first letter already loads it again.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(workers[0]!.terminate).toHaveBeenCalledOnce();
      engine.typing();
      expect(workers).toHaveLength(2);
    });

    it("also loads for a word from another window, which sends no letters", async () => {
      const { engine, workers, answer } = await setup();
      const first = engine.correct(word);
      expect(workers).toHaveLength(1);
      workers[0]!.emitMessage({ type: "ready", device: "webgpu" });
      await answer(workers[0]!);
      expect((await first)?.replacement).toBe("back");
    });

    it("goes on with the dictionary while a first download takes long, then with the model", async () => {
      const { engine, workers, answer } = await setup();
      engine.typing();
      const slow = engine.correct(word);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slow).toBeNull();
      expect(await engine.correct(word)).toBeNull();
      const byDictionary = await engine.correct({
        text: "i recieve mail",
        wordStart: 2,
        wordEnd: 9,
      });
      expect(byDictionary?.replacement).toBe("receive");
      expect(workers[0]!.posted.map(({ type }) => type)).toEqual(["init"]);

      await vi.advanceTimersByTimeAsync(60_000);
      workers[0]!.emitMessage({ type: "ready", device: "webgpu" });
      const later = engine.correct(word);
      await answer(workers[0]!);
      expect((await later)?.replacement).toBe("back");
      expect(workers).toHaveLength(1);
    });

    it("uses the dictionary alone when the model cannot load, and tries again after a while", async () => {
      const { engine, workers } = await setup();
      const waiting = engine.correct(word);
      workers[0]!.emitMessage({ type: "init-error", message: "Failed to fetch" });
      expect(await waiting).toBeNull();
      engine.typing();
      expect(workers).toHaveLength(1);
      const fix = await engine.correct({ text: "i recieve mail", wordStart: 2, wordEnd: 9 });
      expect(fix?.replacement).toBe("receive");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      engine.typing();
      expect(workers).toHaveLength(2);
    });
  });

  describe("after the model fails", () => {
    const typed = { text: "i switched it nacl", wordStart: 14, wordEnd: 18 };

    async function setup() {
      const workers: FakeWorker[] = [];
      const loader = createAutocorrectLoader({
        fetchDictionary: async () => MINI_DICT,
        createWorker: () => {
          workers.push(new FakeWorker());
          return workers.at(-1) as unknown as Worker;
        },
        origin: "t3code://app",
        restAfterMs: 10 * 60_000,
      });
      const engine = await loader.getAutocorrectEngine();
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      const lastScore = async (worker: FakeWorker) => {
        await vi.waitFor(() => expect(worker.posted.at(-1)?.type).toBe("score"));
        const asked = worker.posted.at(-1)!;
        if (asked.type !== "score") throw new Error("Expected score message");
        return asked;
      };
      const answer = async (worker: FakeWorker) => {
        const { id, texts } = await lastScore(worker);
        const scores = texts.map((text) => (text.endsWith(" back") ? -6 : -26));
        worker.emitMessage({ type: "result", id, scores });
      };
      const breakDown = async (worker: FakeWorker) =>
        worker.emitMessage({
          type: "score-error",
          id: (await lastScore(worker)).id,
          message: "The GPU device was lost",
        });
      return { engine, workers, answer, breakDown };
    }

    it.each(["init-error", "crash"] as const)(
      "loads it again for a word typed five minutes after an %s",
      async (failure) => {
        const { engine, workers, answer } = await setup();
        if (failure === "crash") workers[0]!.emitError();
        else workers[0]!.emitMessage({ type: "init-error", message: "Failed to fetch" });
        expect(workers[0]!.terminate).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(4 * 60_000);
        expect(await engine.correct(typed)).toBeNull();
        expect(workers).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(60_000);
        // This word is still checked by the dictionary alone; it only wakes the model.
        expect(await engine.correct(typed)).toBeNull();
        expect(workers).toHaveLength(2);
        workers[1]!.emitMessage({ type: "ready", device: "webgpu" });
        const fixed = engine.correct(typed);
        await answer(workers[1]!);
        expect((await fixed)?.replacement).toBe("back");
      },
    );

    it("starts a fresh one for the next word when the loaded one stops scoring", async () => {
      const { engine, workers, answer, breakDown } = await setup();
      workers[0]!.emitMessage({ type: "ready", device: "webgpu" });
      const broken = engine.correct(typed);
      const alsoWaiting = engine.correct({ ...typed, text: `${typed.text} ` });
      await breakDown(workers[0]!);
      expect([await broken, await alsoWaiting]).toEqual([null, null]);
      expect(workers[0]!.terminate).toHaveBeenCalledOnce();

      const next = engine.correct(typed);
      await vi.waitFor(() => expect(workers).toHaveLength(2));
      workers[1]!.emitMessage({ type: "ready", device: "webgpu" });
      await answer(workers[1]!);
      expect((await next)?.replacement).toBe("back");

      // One that breaks again right away is left alone for a while.
      const again = engine.correct(typed);
      await breakDown(workers[1]!);
      await again;
      expect(await engine.correct(typed)).toBeNull();
      expect(workers).toHaveLength(2);
      expect(engine.getStatus().backend).toBe("dictionary-only");
    });
  });
});
