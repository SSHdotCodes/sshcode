import { useCallback, useEffect, useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

/** A computer that does not answer must not hold an Enter back for longer. */
const AWAITED_PICK_MS = 1_000;

/**
 * Enter or Tab pressed while the matches for the typed word are still on their way. The key
 * waits for them and then takes the top one, as it would have a moment later, instead of
 * sending the half-typed word.
 */
export function useAwaitedMenuPick(input: {
  /** Names the word being completed, or null without one. */
  readonly searchKey: string | null;
  readonly isLoading: boolean;
  /** Takes the highlighted match. False when nothing matches. */
  readonly pick: () => boolean;
}) {
  const { searchKey, isLoading } = input;
  const waiting = useRef<{
    readonly searchKey: string;
    readonly initialKey: string | null;
    seen: boolean;
    readonly orElse: () => void;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const pick = useStableCallback(input.pick);

  const stop = useCallback(() => {
    const stopped = waiting.current;
    waiting.current = null;
    if (stopped) clearTimeout(stopped.timer);
    return stopped;
  }, []);

  useEffect(
    () => () => {
      stop();
    },
    [stop],
  );
  useEffect(() => {
    const current = waiting.current;
    if (current === null) return;
    if (current.searchKey === searchKey) {
      current.seen = true;
      if (!isLoading) {
        const answered = stop();
        if (!pick()) answered?.orElse();
      }
      return;
    }
    // Before React catches up to the awaited word, earlier renders for the word before it may still settle.
    const catchingUp =
      !current.seen &&
      (searchKey === current.initialKey ||
        (searchKey !== null && current.searchKey.startsWith(searchKey)));
    if (!catchingUp) stop();
  }, [isLoading, pick, searchKey, stop]);

  /** Returns false when a key waits already: pressing it again goes ahead without the matches. */
  return useCallback(
    (awaitedKey: string, orElse: () => void) => {
      if (stop()) return false;
      waiting.current = {
        searchKey: awaitedKey,
        initialKey: searchKey,
        seen: awaitedKey === searchKey,
        orElse,
        timer: setTimeout(() => stop()?.orElse(), AWAITED_PICK_MS),
      };
      return true;
    },
    [searchKey, stop],
  );
}
