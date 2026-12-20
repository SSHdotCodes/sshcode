import type { AutocorrectHostRequest } from "@t3tools/shared/autocorrect";
import { describe, expect, it, vi } from "vite-plus/test";

import { createAutocorrectHostClient } from "./autocorrectHostClient";

function setup(learned: string[] = []) {
  const stored = { words: learned };
  let clock = 0;
  const client = createAutocorrectHostClient({
    readLearnedWords: () => [...stored.words],
    writeLearnedWords: (words) => {
      stored.words = [...words];
    },
    now: () => clock,
  });
  const sent: AutocorrectHostRequest[] = [];
  const page = (message: string) => sent.push(JSON.parse(message) as AutocorrectHostRequest);
  return {
    client,
    stored,
    sent,
    page,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const request = { text: "i thsi", wordStart: 2, wordEnd: 6 };
const fix = { start: 2, end: 6, original: "thsi", replacement: "this", confidence: 0.9 };

describe("autocorrect host client", () => {
  it("has no corrector until the page is ready, and none after it goes", () => {
    const { client, page } = setup();
    expect(client.getCorrector()).toBeNull();
    client.attach(page);
    expect(client.getCorrector()).not.toBeNull();
    client.detach();
    expect(client.getCorrector()).toBeNull();
  });

  it("asks the page and answers with its fix", async () => {
    const { client, sent, page } = setup();
    client.attach(page);
    const answer = client.getCorrector()!.correct(request);
    expect(sent).toEqual([{ type: "correct", id: 1, request }]);
    client.receive(JSON.stringify({ type: "result", id: 1, fix }));
    await expect(answer).resolves.toEqual(fix);
  });

  it("cancels an aborted check and answers no fix", async () => {
    const { client, sent, page } = setup();
    client.attach(page);
    const controller = new AbortController();
    const answer = client.getCorrector()!.correct(request, controller.signal);
    controller.abort();
    await expect(answer).resolves.toBeNull();
    expect(sent.at(-1)).toEqual({ type: "cancel", id: 1 });
    // A late answer is ignored.
    client.receive(JSON.stringify({ type: "result", id: 1, fix }));
  });

  it("answers no fix when the page dies or stops answering", async () => {
    vi.useFakeTimers();
    try {
      const { client, page } = setup();
      client.attach(page);
      const gone = client.getCorrector()!.correct(request);
      client.detach();
      await expect(gone).resolves.toBeNull();
      client.attach(page);
      const stuck = client.getCorrector()!.correct(request);
      vi.advanceTimersByTime(20_000);
      await expect(stuck).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps learned words on this device and gives them to every new page", () => {
    const { client, stored, sent, page } = setup(["agyy"]);
    client.learnWord("Kubo");
    expect(stored.words).toEqual(["agyy", "kubo"]);
    expect(sent).toEqual([]);
    client.attach(page);
    expect(sent).toEqual([{ type: "learn", words: ["agyy", "kubo"] }]);
    client.learnWord("chekc");
    expect(sent.at(-1)).toEqual({ type: "learn", words: ["chekc"] });
  });

  it("fetches the owner's words at most every 30 minutes per environment and merges them", async () => {
    const { client, sent, page, advance } = setup();
    client.attach(page);
    const read = vi.fn(async () => ({ words: [{ word: "kubo", count: 3 }] }));
    client.refreshPersonalWords("mac", read);
    client.refreshPersonalWords("mac", read);
    await Promise.resolve();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toEqual({ type: "personal-words", words: [["kubo", 3]] });
    client.refreshPersonalWords("remote-box", async () => ({
      words: [
        { word: "kubo", count: 5 },
        { word: "sshcode", count: 2 },
      ],
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(sent.at(-1)).toEqual({
      type: "personal-words",
      words: [
        ["kubo", 5],
        ["sshcode", 2],
      ],
    });
    advance(30 * 60_000);
    client.refreshPersonalWords("mac", read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("tells composers when the page comes and goes", () => {
    const { client, page } = setup();
    const listener = vi.fn();
    client.subscribe(listener);
    expect(client.isReady()).toBe(false);
    client.attach(page);
    expect(client.isReady()).toBe(true);
    client.detach();
    client.detach();
    expect(client.isReady()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("tells the host view which environment a composer types to", () => {
    const { client } = setup();
    const listener = vi.fn();
    client.subscribe(listener);
    client.want("mac");
    client.want("mac");
    expect(client.getWanted()).toBe("mac");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("tracks reported backend status and caches always-skipped lowercase words locally", async () => {
    const { client, sent, page } = setup();
    client.attach(page);
    const req = { text: "the account ", wordStart: 4, wordEnd: 11 };

    const first = client.getCorrector()!.correct(req);
    expect(sent).toEqual([{ type: "correct", id: 1, request: req }]);
    client.receive(
      JSON.stringify({
        type: "result",
        id: 1,
        fix: null,
        skipRecheck: true,
        wordAlwaysSkipped: true,
      }),
    );
    await expect(first).resolves.toBeNull();

    // Second occurrence is skipped synchronously without crossing the bridge.
    expect(client.getCorrector()!.needsCheck?.(req)).toBe(false);
    await expect(client.getCorrector()!.correct(req)).resolves.toBeNull();
    expect(sent).toHaveLength(1);

    // Status update records backend (confirming WebGPU vs WASM) and clears the cache.
    client.receive(
      JSON.stringify({
        type: "status",
        backend: "webgpu",
        secureContext: true,
        hasWebGpu: true,
      }),
    );
    expect(client.getStatus()).toEqual({
      backend: "webgpu",
      secureContext: true,
      hasWebGpu: true,
    });
    expect(client.getCorrector()!.needsCheck?.(req)).toBe(true);
  });
});
