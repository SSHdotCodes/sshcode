import type {
  AutocorrectEngine,
  AutocorrectFix,
  AutocorrectHostEvent,
  AutocorrectRequest,
} from "@t3tools/shared/autocorrect";
import { describe, expect, it } from "vite-plus/test";

import { startAutocorrectHost } from "./hostBridge";

function fakeEngine() {
  const learned: string[] = [];
  let personal: ReadonlyMap<string, number> = new Map();
  const waiting: Array<{
    request: AutocorrectRequest;
    signal: AbortSignal | undefined;
    resolve: (fix: AutocorrectFix | null) => void;
  }> = [];
  const engine: AutocorrectEngine = {
    correct: (request, signal) =>
      new Promise((resolve) => waiting.push({ request, signal, resolve })),
    learnWord: (word) => learned.push(word),
    setPersonalWords: (words) => {
      personal = words;
    },
  };
  return { engine, learned, waiting, personal: () => personal };
}

function start(load: () => Promise<AutocorrectEngine>) {
  const posted: AutocorrectHostEvent[] = [];
  let handler: ((data: unknown) => void) | undefined;
  startAutocorrectHost(
    {
      post: (message) => posted.push(message),
      listen: (listener) => {
        handler = listener;
      },
    },
    load,
  );
  return { posted, send: (message: object) => handler?.(JSON.stringify(message)) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const request = { text: "i thsi", wordStart: 2, wordEnd: 6 };

describe("autocorrect host page bridge", () => {
  it("says ready once the engine loads and answers checks with its fix", async () => {
    const fake = fakeEngine();
    const { posted, send } = start(async () => fake.engine);
    await settle();
    expect(posted).toEqual([{ type: "ready" }]);
    send({ type: "correct", id: 7, request });
    await settle();
    expect(fake.waiting[0]?.request).toEqual(request);
    const fix = { start: 2, end: 6, original: "thsi", replacement: "this", confidence: 0.9 };
    fake.waiting[0]?.resolve(fix);
    await settle();
    expect(posted.at(-1)).toEqual({ type: "result", id: 7, fix });
  });

  it("aborts a cancelled check and stays quiet about it", async () => {
    const fake = fakeEngine();
    const { posted, send } = start(async () => fake.engine);
    send({ type: "correct", id: 1, request });
    await settle();
    send({ type: "cancel", id: 1 });
    expect(fake.waiting[0]?.signal?.aborted).toBe(true);
    fake.waiting[0]?.resolve(null);
    await settle();
    expect(posted).toEqual([{ type: "ready" }]);
  });

  it("learns words and takes the owner's words", async () => {
    const fake = fakeEngine();
    const { send } = start(async () => fake.engine);
    send({ type: "learn", words: ["agyy", "kubo"] });
    send({ type: "personal-words", words: [["sshcode", 4]] });
    await settle();
    expect(fake.learned).toEqual(["agyy", "kubo"]);
    expect([...fake.personal()]).toEqual([["sshcode", 4]]);
  });

  it("reports an engine that failed to load", async () => {
    const { posted } = start(async () => {
      throw new Error("no dictionary");
    });
    await settle();
    expect(posted).toEqual([{ type: "failed", message: "no dictionary" }]);
  });

  it("short-circuits always-skipped words and forwards backend status updates", async () => {
    const fake = fakeEngine();
    let statusListener:
      | ((status: {
          readonly backend: "dictionary-only" | "webgpu" | "wasm";
          readonly secureContext?: boolean;
          readonly hasWebGpu?: boolean;
        }) => void)
      | undefined;
    const hostEngine = {
      ...fake.engine,
      isWordAlwaysSkipped: (word: string) => word === "account",
      needsCheck: (req: AutocorrectRequest) =>
        req.text.slice(req.wordStart, req.wordEnd) !== "account",
      getStatus: () => ({ backend: "dictionary-only" as const }),
      subscribeStatus: (
        listener: (status: {
          readonly backend: "dictionary-only" | "webgpu" | "wasm";
          readonly secureContext?: boolean;
          readonly hasWebGpu?: boolean;
        }) => void,
      ) => {
        statusListener = listener;
        return () => {};
      },
    };
    const { posted, send } = start(async () => hostEngine);
    await settle();
    statusListener?.({ backend: "webgpu", secureContext: true, hasWebGpu: true });
    expect(posted.at(-1)).toEqual({
      type: "status",
      backend: "webgpu",
      secureContext: true,
      hasWebGpu: true,
    });
    send({
      type: "correct",
      id: 9,
      request: { text: "the account ", wordStart: 4, wordEnd: 11 },
    });
    await settle();
    expect(fake.waiting).toHaveLength(0);
    expect(posted.at(-1)).toEqual({
      type: "result",
      id: 9,
      fix: null,
      skipRecheck: true,
      wordAlwaysSkipped: true,
    });
  });
});
