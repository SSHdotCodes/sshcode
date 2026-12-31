import type { AutocorrectFix } from "@t3tools/shared/autocorrect";

import type { RemoteCorrector } from "../autocorrect/remoteCorrector";
import { randomUUID } from "../lib/utils";
import { onWindowMessage, postToOtherWindows, type WindowMessage } from "./windowMessages";

/**
 * The on-device corrector takes about a gigabyte, so a chat's own window has none: it asks the
 * main window's. While that window is closed nobody answers, and the word goes unchecked like any
 * word typed before a corrector is ready.
 */
export function mainWindowCorrector(): RemoteCorrector {
  const waiting = new Map<string, (fix: AutocorrectFix | "skipped" | null) => void>();
  onWindowMessage((message) => {
    if (message.type !== "autocorrect-answer") return;
    waiting.get(message.id)?.(message.fix);
    waiting.delete(message.id);
  });
  const learnWords = (words: ReadonlyArray<string>) =>
    postToOtherWindows({ type: "autocorrect-learn", words });
  return {
    correct: (request, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const id = randomUUID();
        waiting.set(id, resolve);
        signal?.addEventListener("abort", () => {
          waiting.delete(id);
          resolve(null);
        });
        postToOtherWindows({ type: "autocorrect-ask", id, request });
      }),
    // The word itself wakes the main window's model.
    typing: () => {},
    learnWord: (word) => learnWords([word]),
    // The main window has the words saved on this device, and the owner's own ones.
    learnWords: () => {},
    setPersonalWords: () => {},
  };
}

/** The main window's side. `getCorrector` starts loading the corrector when there is none yet. */
export function answerChatWindow(
  message: WindowMessage,
  getCorrector: () => Pick<RemoteCorrector, "correct" | "learnWord"> | null,
): void {
  if (message.type === "autocorrect-learn")
    for (const word of message.words) getCorrector()?.learnWord(word);
  if (message.type !== "autocorrect-ask") return;
  const { id, request } = message;
  const answer = (fix: AutocorrectFix | "skipped" | null) =>
    postToOtherWindows({ type: "autocorrect-answer", id, fix });
  // Unanswered, the word would hold up the ones after it for 20 seconds.
  const corrector = getCorrector();
  if (corrector) void corrector.correct(request).then(answer);
  else answer(null);
}
