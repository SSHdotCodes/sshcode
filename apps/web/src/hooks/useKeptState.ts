import { useCallback, useSyncExternalStore } from "react";

const kept = new Map<string, { value: unknown }>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function forgetKeptState(matches: (key: string) => boolean) {
  let changed = false;
  for (const key of kept.keys()) {
    if (matches(key)) {
      kept.delete(key);
      changed = true;
    }
  }
  if (changed) for (const listener of listeners) listener();
}

/**
 * `useState` for what somebody picked on a page, such as whose notes it shows. It is kept while
 * the app runs, so the page is as they left it when they come back, also when what they started
 * there was answered meanwhile. The setter returns a check for a late answer: it belongs here
 * only while that particular pick has not been replaced or forgotten.
 */
export function useKeptState<T>(key: string, initial: T) {
  const stored = useSyncExternalStore(subscribe, () => kept.get(key));
  const pick = useCallback(
    (next: T) => {
      const entry = { value: next };
      if (Object.is(next, initial)) kept.delete(key);
      else kept.set(key, entry);
      for (const listener of listeners) listener();
      return () => kept.get(key) === entry;
    },
    [initial, key],
  );
  return [stored === undefined ? initial : (stored.value as T), pick] as const;
}
