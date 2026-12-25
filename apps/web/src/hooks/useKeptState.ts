import { useCallback, useState } from "react";

const kept = new Map<string, unknown>();

/**
 * `useState` for what somebody picked on a page, such as whose notes it shows. It is kept while
 * the app runs, so the page is as they left it when they come back. `key` names the pick.
 */
export function useKeptState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial));
  const pick = useCallback(
    (next: T) => {
      kept.set(key, next);
      setValue(() => next);
    },
    [key],
  );
  return [value, pick] as const;
}
