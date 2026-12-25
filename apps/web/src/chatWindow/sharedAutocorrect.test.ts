import type { AutocorrectRequest } from "@t3tools/shared/autocorrect";
import { beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import { answerChatWindow, mainWindowCorrector } from "./sharedAutocorrect";
import { connectWindows, receiveWindowMessage, type WindowMessage } from "./windowMessages";

const fix = { start: 0, end: 3, original: "teh", replacement: "the", confidence: 0.99 };
const request: AutocorrectRequest = { text: "teh cat", wordStart: 0, wordEnd: 3 };
const main = {
  correct: vi.fn(async (): Promise<typeof fix | null> => fix),
  learnWord: vi.fn(),
};
let mainCorrector: typeof main | null = main;

beforeAll(() => {
  // What one window posts, the other gets.
  vi.stubGlobal(
    "BroadcastChannel",
    class extends EventTarget {
      postMessage(message: WindowMessage) {
        receiveWindowMessage(message);
        answerChatWindow(message, () => mainCorrector);
      }
    },
  );
  connectWindows();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  mainCorrector = main;
});

it("has the main window's corrector check a chat window's words", async () => {
  const corrector = mainWindowCorrector();
  expect(await corrector.correct(request)).toEqual(fix);
  expect(main.correct).toHaveBeenCalledExactlyOnceWith(request);
  corrector.learnWord("sshcode");
  expect(main.learnWord).toHaveBeenCalledExactlyOnceWith("sshcode");
});

it("leaves a word unchecked when no main window answers", async () => {
  main.correct.mockReturnValueOnce(new Promise(() => {}));
  const givingUp = new AbortController();
  const answer = mainWindowCorrector().correct(request, givingUp.signal);
  givingUp.abort();
  expect(await answer).toBeNull();
});

it("goes on at once while the main window's corrector still loads", async () => {
  mainCorrector = null;
  expect(await mainWindowCorrector().correct(request)).toBeNull();
});
