import { describe, expect, it, vi } from "vite-plus/test";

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
});
