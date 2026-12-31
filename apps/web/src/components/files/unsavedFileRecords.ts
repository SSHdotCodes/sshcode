import type { EnvironmentId, ProjectReadFileResult } from "@t3tools/contracts";

import { browserStore } from "~/lib/browserStore";
import { randomUUID } from "~/lib/utils";

/**
 * Edits of files that no save has confirmed yet, in the browser's own database. A computer that is
 * away or a full disk can hold a save up for hours, and closing, updating or losing the app
 * meanwhile must not cost what somebody typed. The next window takes them over and saves them.
 */
export interface UnsavedFile {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly contents: string;
  /** What the edit builds on. Missing for a deleted file that is to be made again. */
  readonly base?: ProjectReadFileResult | undefined;
  /** What went out to be saved without an answer. It may be on disk. */
  readonly sent?: ReadonlyArray<string>;
}

export interface UnsavedFileRecord extends UnsavedFile {
  readonly key: string;
  /** The window that is typing. The others leave its records alone while it lives. */
  readonly owner: string;
  readonly keptAt: number;
  /** Nothing is left to take over. It stands in for a record that is still to be removed. */
  readonly saved?: true;
}

export interface UnsavedFileStorage {
  readonly list: () => Promise<ReadonlyArray<UnsavedFileRecord>>;
  readonly put: (record: UnsavedFileRecord) => Promise<unknown>;
  /** Before it returns, for a page that is about to go and gets no time for anything else. */
  readonly putNow: (record: UnsavedFileRecord) => void;
  readonly remove: (record: UnsavedFileRecord) => Promise<unknown>;
}

const DATABASE = "t3code:unsaved-files";
const STORE = "files";
/** What `putNow` wrote, in `localStorage`. */
const LAST_WORDS = "t3code:unsaved-file:";
/** An edit is saved half a second after the last key. Only one that takes longer is kept here. */
const KEEP_AFTER_MS = 1_000;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

function databaseStorage(): UnsavedFileStorage {
  const run = browserStore(DATABASE, STORE);
  /** The database has caught up with `record`. What `putNow` wrote after it stays. */
  const caughtUpWith = (record: UnsavedFileRecord) => {
    const kept = localStorage.getItem(LAST_WORDS + record.key);
    if (kept !== null && (JSON.parse(kept) as UnsavedFileRecord).keptAt <= record.keptAt)
      localStorage.removeItem(LAST_WORDS + record.key);
  };
  return {
    list: async () => {
      const records = new Map<string, UnsavedFileRecord>();
      const stored = await run<UnsavedFileRecord[]>("readonly", (store) => store.getAll()).catch(
        () => [],
      );
      for (const record of stored) records.set(record.key, record);
      for (const name of Object.keys(localStorage)) {
        if (!name.startsWith(LAST_WORDS)) continue;
        try {
          const text = localStorage.getItem(name);
          if (!text) continue;
          const record = JSON.parse(text) as UnsavedFileRecord;
          if (record.keptAt > (records.get(record.key)?.keptAt ?? 0))
            records.set(record.key, record);
        } catch {
          // One damaged entry must not hide other files.
        }
      }
      return [...records.values()];
    },
    put: async (record) => {
      await run("readwrite", (store) => store.put(record));
      caughtUpWith(record);
    },
    putNow: (record) => localStorage.setItem(LAST_WORDS + record.key, JSON.stringify(record)),
    remove: async (record) => {
      await run("readwrite", (store) => store.delete(record.key));
      caughtUpWith(record);
    },
  };
}

const lockName = (owner: string) => `t3code:unsaved-files:${owner}`;
const isSameFile = (left: UnsavedFile, right: UnsavedFile) =>
  left.environmentId === right.environmentId &&
  left.cwd === right.cwd &&
  left.relativePath === right.relativePath;

export type UnsavedFileRecords = ReturnType<typeof makeUnsavedFileRecords>;

/** `locks` is missing on a page that came over plain http. Then every record looks left behind. */
export function makeUnsavedFileRecords(
  storage: UnsavedFileStorage,
  locks: Pick<LockManager, "request" | "query"> | undefined,
) {
  const owner = randomUUID();
  const kept = new Set<{
    readonly inheritedKey: string | undefined;
    readonly current: () => UnsavedFile | null;
    readonly write: () => Promise<void>;
    readonly writeNow: () => void;
    readonly forget: () => void;
  }>();
  // One after another: a removal that overtakes the write before it would leave the record behind,
  // and the next start would bring an edit back that was saved long ago.
  let last: Promise<unknown> = Promise.resolve();
  const next = <A>(step: () => Promise<A>): Promise<A | undefined> => {
    const done = last.then(step).catch((error: unknown) => {
      console.error("[files] could not keep an unsaved edit", error);
      return undefined;
    });
    last = done;
    return done;
  };
  let lastKeptAt = 0;
  const now = () => (lastKeptAt = Math.max(Date.now(), lastKeptAt + 1));
  /** A page that goes meanwhile takes the removal along, so what was saved is marked first. */
  const drop = (record: UnsavedFileRecord) => {
    const { base: _base, sent: _sent, ...file } = record;
    const saved: UnsavedFileRecord = { ...file, contents: "", keptAt: now(), saved: true };
    try {
      storage.putNow(saved);
    } catch (error) {
      console.error("[files] could not mark an edit as saved", error);
    }
    return next(() => storage.remove(saved));
  };

  /** Held until the window ends, however it ends. */
  let living: Promise<void> | undefined;
  const live = () =>
    (living ??= new Promise((resolve) => {
      if (!locks) return resolve();
      void locks.request(lockName(owner), () => {
        resolve();
        return new Promise(() => {});
      });
    }));

  /**
   * Hands over the edits of windows that are gone, and of those open now once they close. `take`
   * keeps one as its own, or answers false when this window has an edit of that file already: then
   * it waits for another start.
   */
  const takeOver = async (take: (file: UnsavedFileRecord) => Promise<boolean>): Promise<void> => {
    if ((await next(storage.list))?.length === 0) return;
    const run = async () => {
      const names = new Set((await locks?.query())?.held?.map((lock) => lock.name));
      const others = ((await next(storage.list)) ?? []).filter((record) => record.owner !== owner);
      // An owner that opened or closed during the read can have a newer edit.
      for (const lock of (await locks?.query())?.held ?? []) names.add(lock.name);
      const isOpen = (record: UnsavedFileRecord) => names.has(lockName(record.owner));
      const taken: UnsavedFileRecord[] = [];
      for (const record of others
        .filter((record) => !isOpen(record))
        .toSorted((a, b) => b.keptAt - a.keptAt)) {
        lastKeptAt = Math.max(lastKeptAt, record.keptAt);
        const old = Date.now() - record.keptAt > MAX_AGE_MS;
        if (!old && !record.saved) {
          if (taken.some((other) => isSameFile(other, record)) || !(await take(record))) continue;
          taken.push(record);
          // The new window keeps the same key. Its write either transfers ownership
          // in place or leaves the old copy intact if neither store has room.
          if ([...kept].some((entry) => entry.inheritedKey === record.key)) continue;
        }
        await drop(record);
      }
      return new Set(others.filter(isOpen).map((record) => record.owner));
    };
    if (!locks) return void (await run());
    // Two windows that open together must not both take the same edit.
    for (const open of await locks.request("t3code:unsaved-files", run))
      void locks.request(lockName(open), () => {}).then(() => takeOver(take));
  };

  return {
    takeOver,
    /** Keeps what `current` holds from now on, until it is forgotten. */
    keep(current: () => UnsavedFile | null, inheritedKey?: string) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let written: UnsavedFileRecord | undefined;
      let changes = 1;
      let changesWritten = 0;
      let forgotten = false;
      const recordOf = (file: UnsavedFile): UnsavedFileRecord => {
        const key =
          inheritedKey ?? JSON.stringify([owner, file.environmentId, file.cwd, file.relativePath]);
        return (written = { ...file, key, owner, keptAt: now() });
      };
      const entry = {
        inheritedKey,
        current,
        write: async () => {
          clearTimeout(timer);
          timer = undefined;
          await next(async () => {
            if (forgotten) return;
            await live();
            const file = forgotten ? null : current();
            if (!file) return;
            const upTo = changes;
            const record = recordOf(file);
            try {
              await storage.put(record);
            } catch {
              if (!forgotten && written === record) storage.putNow(record);
            }
            changesWritten = upTo;
          });
        },
        writeNow: () => {
          const file = forgotten ? null : current();
          if (!file || changesWritten === changes) return;
          try {
            storage.putNow(recordOf(file));
          } catch (error) {
            // Too long for this place. The usual write has begun and may still get through.
            console.error("[files] could not keep the last words of an edit", error);
          }
        },
        forget: () => {
          forgotten = true;
          clearTimeout(timer);
          kept.delete(entry);
          if (written) void drop(written);
        },
      };
      kept.add(entry);
      return {
        changed: () => {
          if (forgotten) return;
          changes += 1;
          timer ??= setTimeout(() => void entry.write(), KEEP_AFTER_MS);
        },
        write: entry.write,
        forget: entry.forget,
      };
    },
    /** Writes every edit still unsaved, for a window that is about to go. */
    flush: () => Promise.all([...kept].map((entry) => entry.write())),
    /** The same for a page that is going now. It would be gone before the usual write is through. */
    flushNow: () => {
      for (const entry of kept) entry.writeNow();
    },
    /** A removed computer takes along the edits that waited for it. */
    async forgetComputer(environmentId: EnvironmentId): Promise<void> {
      for (const entry of kept)
        if (entry.current()?.environmentId === environmentId) entry.forget();
      for (const record of (await next(storage.list)) ?? [])
        if (record.environmentId === environmentId) await drop(record);
    },
  };
}

const records = makeUnsavedFileRecords(
  typeof indexedDB === "undefined" && typeof localStorage === "undefined"
    ? { list: async () => [], put: async () => {}, putNow: () => {}, remove: async () => {} }
    : databaseStorage(),
  typeof navigator === "undefined" ? undefined : navigator.locks,
);
export const { keep: keepUnsavedFile, takeOver: takeOverUnsavedFiles, forgetComputer } = records;

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("t3code:flush-pending-storage", (event) => {
    const written = records.flush();
    if (event instanceof CustomEvent) event.detail?.waitUntil?.(written);
  });
  window.addEventListener("pagehide", () => {
    void records.flush();
    records.flushNow();
  });
}
