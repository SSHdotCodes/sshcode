import { Debouncer, Throttler } from "@tanstack/react-pacer";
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

const toDisk = new Throttler(
  () => void window.desktopBridge?.writeLocalStorage?.().catch(() => {}),
  {
    // A draft with pictures is several megabytes, so not at every pause in the typing.
    wait: 2_000,
  },
);

/**
 * Call after storing what somebody typed. The desktop app keeps stored text in memory for up to a
 * minute, and a crash or a power cut would take it along.
 */
export function keepStoredText(): void {
  if (typeof window !== "undefined" && window.desktopBridge?.writeLocalStorage)
    toDisk.maybeExecute();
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
      keepStoredText();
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
type MergeRecord = (next: unknown, saved: unknown, previous: unknown) => unknown;

const sameRecord = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

/**
 * How a store keeps a window's layout as records by chat. Browser tabs share it, and each saves
 * all the records it has: only those changed here go over what another tab saved meanwhile.
 */
export function windowLayoutRecords<S extends object>(
  mergeRecord?: MergeRecord,
): PersistStorage<S> {
  return recordStorage<S>(windowLayoutStorage(), undefined, mergeRecord);
}

/** Only replace records edited here, even when the other tab's storage event hasn't arrived. */
function recordStorage<S extends object>(
  storage: StateStorage,
  keep?: (state: S) => S,
  mergeRecord?: MergeRecord,
) {
  /** This tab's own records when it last read or wrote them. */
  let known: SavedRecords = {};
  /** The last write, to read it back without parsing. */
  let written: { readonly text: string; readonly state: SavedRecords } | null = null;
  const parse = (raw: unknown) => {
    try {
      return typeof raw === "string" ? (JSON.parse(raw) as StorageValue<S> | null) : null;
    } catch {
      return null;
    }
  };
  const stored = (name: string, version: number | undefined): SavedRecords | null => {
    const raw = storage.getItem(name);
    if (written !== null && raw === written.text) return written.state;
    const saved = parse(raw);
    return saved?.version === version ? ((saved?.state ?? null) as SavedRecords | null) : null;
  };
  return {
    known: () => known,
    getItem: (name: string) => {
      const saved = parse(storage.getItem(name));
      known = (saved?.state ?? {}) as SavedRecords;
      return saved;
    },
    setItem: (name: string, value: StorageValue<S>) => {
      const mine = (keep ? keep(value.state) : value.state) as SavedRecords;
      const theirs = stored(name, value.version);
      let state = mine;
      if (theirs) {
        const merged: Record<string, SavedRecords[string]> = {};
        for (const [field, records] of Object.entries(mine)) {
          const next = { ...theirs[field] };
          const before = known[field] ?? {};
          for (const key of new Set([...Object.keys(records), ...Object.keys(before)])) {
            if (sameRecord(records[key], before[key])) continue;
            const changed =
              mergeRecord && !sameRecord(next[key], before[key])
                ? mergeRecord(records[key], next[key], before[key])
                : records[key];
            if (changed === undefined) delete next[key];
            else next[key] = changed;
          }
          merged[field] = next;
        }
        // Apply the retention rules to the combined records too.
        state = keep ? (keep(merged as S) as SavedRecords) : merged;
      }
      const text = JSON.stringify({ state, version: value.version });
      storage.setItem(name, text);
      // Refused because storage is full: the next change saves this one too.
      if (storage.getItem(name) !== text) return;
      written = { text, state };
      known = mine;
    },
    removeItem: (name: string) => storage.removeItem(name),
  };
}

export function localRecords<S extends object>(keep?: (state: S) => S, mergeRecord?: MergeRecord) {
  return recordStorage(
    resolveStorage(typeof localStorage === "undefined" ? undefined : localStorage),
    keep,
    mergeRecord,
  );
}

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
  mergeRecord?: MergeRecord,
): {
  readonly name: string;
  readonly storage: PersistStorage<Pick<T, Saved>>;
  readonly merge: (saved: unknown, current: T) => T;
} {
  type S = Pick<T, Saved>;
  const records = localRecords(keep, mergeRecord);
  let beforeRead: SavedRecords = {};
  let version: number | undefined;
  const waiting = new Debouncer(
    (value: StorageValue<S>) => {
      records.setItem(name, value);
      keepStoredText();
    },
    { wait: 300 },
  );
  const flush = () => waiting.flush();
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", flush);
    window.addEventListener("t3code:flush-pending-storage", flush);
  }
  return {
    name,
    storage: {
      getItem: (name) => {
        beforeRead = records.known();
        return records.getItem(name);
      },
      setItem: (_, value) => {
        version = value.version;
        waiting.maybeExecute(value);
      },
      removeItem: (name) => {
        waiting.cancel();
        waiting.reset();
        records.removeItem(name);
      },
    },
    merge: (saved, current) => {
      if (typeof saved !== "object" || saved === null) return current;
      const theirs = saved as SavedRecords;
      const mine = current as SavedRecords;
      const merged: Record<string, SavedRecords[string]> = {};
      let unsaved = false;
      for (const [field, after] of Object.entries(theirs)) {
        const before = beforeRead[field] ?? {};
        const records = { ...mine[field] };
        for (const key of new Set([...Object.keys(records), ...Object.keys(after)])) {
          if (!sameRecord(records[key], before[key])) {
            // A storage notice can beat this window's pending save. Resolve the same
            // conflict here as on write, before the new snapshot becomes our baseline.
            if (mergeRecord && !sameRecord(after[key], before[key])) {
              const changed = mergeRecord(records[key], after[key], before[key]);
              if (changed === undefined) delete records[key];
              else records[key] = changed;
            }
            unsaved ||= !sameRecord(records[key], after[key]);
          } else if (!(key in after)) delete records[key];
          else if (!sameRecord(records[key], after[key])) records[key] = after[key];
        }
        merged[field] = records;
      }
      const next = { ...current, ...merged };
      // The save still waiting was made without the other window's records.
      waiting.cancel();
      waiting.reset();
      if (unsaved)
        waiting.maybeExecute(version === undefined ? { state: next } : { state: next, version });
      return next;
    },
  };
}
