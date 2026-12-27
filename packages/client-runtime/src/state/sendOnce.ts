// @effect-diagnostics globalDate:off -- Outside any Effect runtime: when a try went unanswered.
import { gotNoAnswer } from "../errors/transport.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";

/** Where the ids outlast the app, for words that outlast it too. */
export interface KeptSendIds {
  /**
   * By the words as JSON. Read once, before the first thing is sent. The map stays the list of
   * unanswered tries: words deleted from it are something new when they are sent again.
   */
  readonly load: () => Map<string, string>;
  /** Told before something leaves as well: an app closed now never hears its answer. */
  readonly save: (ids: ReadonlyMap<string, string>) => void;
}

/** Whether a try ended without the server's answer, so what it asked for can have been done. */
export const isUnanswered = (result: AtomCommandResult<unknown, unknown>): boolean =>
  isAtomCommandInterrupted(result) ||
  (result._tag === "Failure" && gotNoAnswer(squashAtomCommandFailure(result)));

/**
 * Sends something under an id by which the server knows it again. A try without an answer can
 * have arrived all the same, so the same words tried again keep the id, also while the first try
 * is still on its way. After an answer, yes or no, they are something new. `words` is whatever
 * makes it the same thing. Make one per app: it remembers what is unanswered, for `rememberMs`
 * where the same words later mean it once more.
 */
export function makeSendOnce(newId: () => string, kept?: KeptSendIds, rememberMs = Infinity) {
  let known: Map<string, string> | undefined;
  const unansweredSince = new Map<string, number>();
  const leaving = new Map<string, string>();
  return async <R extends AtomCommandResult<unknown, unknown>>(
    words: readonly unknown[],
    send: (id: string) => Promise<R>,
  ): Promise<R> => {
    const unanswered = (known ??= kept?.load() ?? new Map<string, string>());
    const save = () => kept?.save(new Map([...unanswered, ...leaving]));
    const key = JSON.stringify(words);
    const now = Date.now();
    if (now - (unansweredSince.get(key) ?? now) > rememberMs) unanswered.delete(key);
    const id = unanswered.get(key) ?? leaving.get(key) ?? newId();
    unanswered.delete(key);
    unansweredSince.delete(key);
    leaving.set(key, id);
    save();
    const result = await send(id);
    // Without an answer to this try, another one with the same id may have got one already.
    const waited = leaving.get(key) === id;
    if (waited) leaving.delete(key);
    if (!isUnanswered(result)) {
      if (unanswered.get(key) === id) {
        unanswered.delete(key);
        unansweredSince.delete(key);
      }
    } else if (waited) {
      unanswered.set(key, id);
      unansweredSince.set(key, Date.now());
    }
    save();
    return result;
  };
}
