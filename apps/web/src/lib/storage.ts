import { Debouncer } from "@tanstack/react-pacer";
import type { PersistStorage, StorageValue } from "zustand/middleware";

import { isChatWindow } from "../chatWindow/chatWindowRole";

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => R;
  removeItem: (name: string) => R;
}

export interface DeferredStorage<TValue> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: TValue) => void;
  removeItem: (name: string) => void;
  flush: () => void;
}

export function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (index) => [...store.keys()][index] ?? null,
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

function isStateStorage(
  storage: Partial<StateStorage> | null | undefined,
): storage is StateStorage {
  return (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

/**
 * Storage for state the app can do without after a restart. A write refused because storage is
 * full is logged: thrown, it would end whatever changed the state, such as opening a panel.
 */
export function resolveStorage(storage: Partial<StateStorage> | null | undefined): StateStorage {
  if (!isStateStorage(storage)) return createMemoryStorage();
  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      try {
        return storage.setItem(name, value);
      } catch (error) {
        console.error(`[storage] could not save ${name}`, error);
      }
    },
    removeItem: (name) => storage.removeItem(name),
  };
}

/**
 * Where a window keeps how its own panels are arranged. A chat in a window of its own keeps that
 * to itself: these stores are saved whole, so it would overwrite the main window's.
 */
export function windowLayoutStorage(): StateStorage {
  if (typeof window === "undefined") return resolveStorage(undefined);
  return resolveStorage(isChatWindow() ? window.sessionStorage : window.localStorage);
}

/** Keep the latest value and serialize it when the debounce fires or `flush` runs. */
export function createDeferredStorage<TValue>(
  baseStorage: Partial<StateStorage> | null | undefined,
  serialize: (value: TValue) => string,
  debounceMs: number = 300,
): DeferredStorage<TValue> {
  const resolvedStorage = resolveStorage(baseStorage);
  const debouncedSetItem = new Debouncer(
    (name: string, value: TValue) => {
      resolvedStorage.setItem(name, serialize(value));
    },
    { wait: debounceMs },
  );

  return {
    getItem: (name) => resolvedStorage.getItem(name),
    setItem: (name, value) => {
      debouncedSetItem.maybeExecute(name, value);
    },
    removeItem: (name) => {
      debouncedSetItem.cancel();
      // cancel() leaves the captured value in Pacer's lastArgs.
      debouncedSetItem.reset();
      resolvedStorage.removeItem(name);
    },
    flush: () => {
      debouncedSetItem.flush();
    },
  };
}

/** The saved fields of a store. Each holds records by chat, card or review. */
type SavedRecords = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

const sameRecord = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

/**
 * How a store keeps what somebody is still writing: saved a moment after each change, and at
 * once before the window closes. `keep` leaves out what is not worth saving.
 *
 * All records are saved together, so two windows would undo each other. Rehydrating after another
 * window saved takes over the records it changed and keeps those this window has not saved yet.
 */
export function persistUnsentText<T extends object, Saved extends keyof T>(
  name: string,
  keep: (state: Pick<T, Saved>) => Pick<T, Saved>,
): {
  readonly name: string;
  readonly storage: PersistStorage<Pick<T, Saved>>;
  readonly merge: (saved: unknown, current: T) => T;
} {
  type S = Pick<T, Saved>;
  /** What storage held when this window last read or wrote it. */
  let known: SavedRecords = {};
  const waiting = createDeferredStorage<StorageValue<S>>(
    typeof localStorage === "undefined" ? undefined : localStorage,
    ({ state, version }) => {
      const kept = keep(state);
      known = kept as SavedRecords;
      return JSON.stringify({ state: kept, version });
    },
  );
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", waiting.flush);
    window.addEventListener("t3code:flush-pending-storage", waiting.flush);
  }
  return {
    name,
    storage: {
      getItem: (name) => {
        const raw = waiting.getItem(name);
        try {
          return typeof raw === "string" ? (JSON.parse(raw) as StorageValue<S>) : null;
        } catch {
          return null;
        }
      },
      setItem: waiting.setItem,
      removeItem: waiting.removeItem,
    },
    merge: (saved, current) => {
      if (typeof saved !== "object" || saved === null) return current;
      const theirs = saved as SavedRecords;
      const mine = current as SavedRecords;
      const merged: Record<string, SavedRecords[string]> = {};
      let unsaved = false;
      for (const [field, after] of Object.entries(theirs)) {
        const before = known[field] ?? {};
        const records = { ...mine[field] };
        for (const key of new Set([...Object.keys(records), ...Object.keys(after)])) {
          if (!sameRecord(records[key], before[key])) {
            unsaved ||= !sameRecord(records[key], after[key]);
          } else if (!(key in after)) delete records[key];
          else if (!sameRecord(records[key], after[key])) records[key] = after[key];
        }
        merged[field] = records;
      }
      known = theirs;
      const next = { ...current, ...merged };
      // The save still waiting was made without the other window's records.
      if (unsaved) waiting.setItem(name, { state: next, version: 0 });
      return next;
    },
  };
}
