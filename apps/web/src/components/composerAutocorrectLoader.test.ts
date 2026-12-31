import type { ComposerPersonalWords } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const corrector = vi.hoisted(() => ({
  correct: vi.fn(async () => null),
  learnWord: vi.fn(),
  learnWords: vi.fn(),
  setPersonalWords: vi.fn(),
}));
vi.mock("~/chatWindow/chatWindowRole", () => ({ isChatWindow: () => false }));
vi.mock("~/autocorrect/remoteCorrector", () => ({ startRemoteCorrector: async () => corrector }));

const words: ComposerPersonalWords = { words: [{ word: "agy", count: 7 }] };
let loader: typeof import("./composerAutocorrectLoader");

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  loader = await import("./composerAutocorrectLoader");
  loader.getComposerAutocorrector();
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => void vi.useRealTimers());

it("asks for the user's words again soon when their computer was not connected yet", async () => {
  const read = vi
    .fn<() => Promise<ComposerPersonalWords | undefined>>()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("not connected"))
    .mockResolvedValue(words);
  loader.refreshComposerPersonalWords("mac", read);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(corrector.setPersonalWords).toHaveBeenCalledExactlyOnceWith(new Map([["agy", 7]]));

  // Then only every half hour, however often a message box opens.
  loader.refreshComposerPersonalWords("mac", read);
  await vi.advanceTimersByTimeAsync(29 * 60_000);
  loader.refreshComposerPersonalWords("mac", read);
  expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(60_000);
  loader.refreshComposerPersonalWords("mac", read);
  expect(read).toHaveBeenCalledTimes(4);
});

it("asks an old server without the request less and less often", async () => {
  const read = vi.fn(async () => undefined);
  loader.refreshComposerPersonalWords("old", read);
  loader.refreshComposerPersonalWords("old", read);
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  expect(read.mock.calls.length).toBeLessThan(60);
});

it("uses the first words at once and replaces them once, across two open editors", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ words: [{ word: "quick", count: 2 }], refreshing: true })
    .mockResolvedValue(words);
  loader.refreshComposerPersonalWords("one", read);
  loader.refreshComposerPersonalWords("one", read);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(corrector.setPersonalWords).toHaveBeenNthCalledWith(1, new Map([["quick", 2]]));
  expect(corrector.setPersonalWords).toHaveBeenLastCalledWith(new Map([["agy", 7]]));
});
