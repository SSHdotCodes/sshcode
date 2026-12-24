import { gotNoAnswer } from "../errors/transport.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";

/**
 * Sends something under an id by which the server knows it again. A try without an answer can
 * have arrived all the same, so the same words tried again keep the id. After an answer, yes or
 * no, they are something new. `words` is whatever makes it the same thing. Make one per app: it
 * remembers what is unanswered.
 */
export function makeSendOnce(newId: () => string) {
  const unanswered = new Map<string, string>();
  return async <R extends AtomCommandResult<unknown, unknown>>(
    words: readonly unknown[],
    send: (id: string) => Promise<R>,
  ): Promise<R> => {
    const key = JSON.stringify(words);
    const id = unanswered.get(key) ?? newId();
    unanswered.delete(key);
    const result = await send(id);
    if (
      isAtomCommandInterrupted(result) ||
      (result._tag === "Failure" && gotNoAnswer(squashAtomCommandFailure(result)))
    )
      unanswered.set(key, id);
    return result;
  };
}
