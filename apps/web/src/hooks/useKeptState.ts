import { useCallback, useSyncExternalStore } from "react";

const kept = new Map<string, { value: unknown; unsaved: boolean }>();
let keys: readonly string[] | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

// An edit can outlive its page. The desktop waits for saves on quit instead.
if (typeof window !== "undefined" && window.desktopBridge === undefined) {
  const ask = (event: BeforeUnloadEvent) => {
    for (const entry of kept.values()) {
      if (entry.unsaved) {
        event.preventDefault();
        return;
      }
    }
  };
  window.addEventListener?.("beforeunload", ask);
  import.meta.hot?.dispose(() => window.removeEventListener("beforeunload", ask));
}

export function forgetKeptState(matches: (key: string) => boolean) {
  let changed = false;
  for (const key of kept.keys()) {
    if (matches(key)) {
      kept.delete(key);
      changed = true;
    }
  }
  if (changed) {
    keys = undefined;
    for (const listener of listeners) listener();
  }
}

/** Follow which drafts exist without redrawing a list for each keystroke. */
export function useKeptKeys() {
  return useSyncExternalStore(subscribe, () => (keys ??= [...kept.keys()]));
}

/**
 * `useState` for what somebody picked on a page, such as whose notes it shows. It is kept while
 * the app runs, so the page is as they left it when they come back, also when what they started
 * there was answered meanwhile. The setter returns a check for a late answer: it belongs here
 * only while that particular pick has not been replaced or forgotten.
 */
export function useKeptState<T>(
  key: string,
  initial: T,
  hasUnsavedChanges?: (value: T) => boolean,
) {
  const stored = useSyncExternalStore(subscribe, () => kept.get(key));
  const pick = useCallback(
    (next: T) => {
      const entry = { value: next, unsaved: hasUnsavedChanges?.(next) ?? false };
      const before = kept.size;
      if (Object.is(next, initial)) kept.delete(key);
      else kept.set(key, entry);
      if (before !== kept.size) keys = undefined;
      for (const listener of listeners) listener();
      return () => kept.get(key) === entry;
    },
    [hasUnsavedChanges, initial, key],
  );
  return [stored === undefined ? initial : (stored.value as T), pick] as const;
}
