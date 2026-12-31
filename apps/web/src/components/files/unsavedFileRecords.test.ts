import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  makeUnsavedFileRecords,
  type UnsavedFile,
  type UnsavedFileRecord,
  type UnsavedFileStorage,
} from "./unsavedFileRecords";

const environmentId = EnvironmentId.make("computer");
const edit = (contents: string, relativePath = "notes.md"): UnsavedFile => ({
  environmentId,
  cwd: "/project",
  relativePath,
  contents,
});

/** The browser's side: a database and locks that all windows share, each lock until its window ends. */
function browser() {
  const disk = new Map<string, UnsavedFileRecord>();
  const held = new Map<string, symbol>();
  const storage: UnsavedFileStorage = {
    list: async () => [...disk.values()],
    put: async (record) => void disk.set(record.key, record),
    putNow: (record) => void disk.set(record.key, record),
    remove: async (record) => void disk.delete(record.key),
  };
  let turn: Promise<unknown> = Promise.resolve();
  const waiting = new Set<() => void>();
  return {
    disk,
    contents: () => [...disk.values()].map((record) => record.contents),
    openWindow() {
      const id = Symbol("window");
      const locks = {
        query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
        request: async (name: string, use: () => Promise<unknown>) => {
          if (name !== "t3code:unsaved-files") {
            while (held.has(name)) await new Promise<void>((resolve) => waiting.add(resolve));
            held.set(name, id);
            try {
              return await use();
            } finally {
              held.delete(name);
            }
          }
          turn = turn.then(use);
          return turn;
        },
      } as unknown as Pick<LockManager, "request" | "query">;
      const records = makeUnsavedFileRecords(storage, locks);
      return {
        ...records,
        end: () => {
          for (const [name, window] of held) if (window === id) held.delete(name);
          for (const goOn of waiting) goOn();
        },
      };
    },
  };
}

const takenBy = async (window: ReturnType<ReturnType<typeof browser>["openWindow"]>) => {
  const taken: string[] = [];
  await window.takeOver(async (file) => {
    taken.push(file.contents);
    const record = window.keep(() => file);
    await record.write();
    return true;
  });
  return taken;
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("edits no save has confirmed", () => {
  it("come back in the next window, once", async () => {
    const all = browser();
    const first = all.openWindow();
    first.keep(() => edit("typed while the disk was full")).changed();
    await vi.advanceTimersByTimeAsync(1_000);
    first.end();

    const second = all.openWindow();
    expect(await takenBy(second)).toEqual(["typed while the disk was full"]);
    expect(await takenBy(all.openWindow())).toEqual([]);
    second.end();
    expect(await takenBy(all.openWindow())).toEqual(["typed while the disk was full"]);
    expect(all.contents()).toEqual(["typed while the disk was full"]);
  });

  it("are written at once by a window that is about to go", async () => {
    const all = browser();
    const window = all.openWindow();
    window.keep(() => edit("last words")).changed();
    await window.flush();
    expect(all.contents()).toEqual(["last words"]);
  });

  it("are written before a page that is closing is gone, and removed if it stays", async () => {
    const all = browser();
    const window = all.openWindow();
    const record = window.keep(() => edit("typed a moment ago"));
    record.changed();
    window.flushNow();
    // Nothing of the window runs from here on.
    expect(all.contents()).toEqual(["typed a moment ago"]);
    expect(await takenBy(all.openWindow())).toEqual(["typed a moment ago"]);

    const back = all.openWindow();
    const other = back.keep(() => edit("saved after all", "other.md"));
    back.flushNow();
    other.forget();
    await vi.advanceTimersByTimeAsync(0);
    expect(all.contents()).toEqual(["typed a moment ago"]);
  });

  it("are kept as they were last, also after going back to words kept before", async () => {
    const all = browser();
    const window = all.openWindow();
    let file = edit("first");
    const record = window.keep(() => file);
    await record.write();
    // More was typed, sent off and taken back, all since then.
    file = { ...file, sent: ["first and more"] };
    record.changed();
    window.flushNow();
    expect([...all.disk.values()]).toMatchObject([file]);
  });

  it("do not come back when the page goes the moment they are saved", async () => {
    const all = browser();
    const window = all.openWindow();
    const record = window.keep(() => edit("only the first words"));
    await record.write();
    record.forget();
    // The page is gone before the browser's database gets to remove anything.
    const left = new Map(all.disk);
    await vi.advanceTimersByTimeAsync(0);
    for (const [key, value] of left) all.disk.set(key, value);
    window.end();

    expect(await takenBy(all.openWindow())).toEqual([]);
    expect(all.contents()).toEqual([]);
  });

  it("are not written when the save comes through as usual", async () => {
    const all = browser();
    const put = vi.fn(async () => {});
    const window = makeUnsavedFileRecords(
      { list: async () => [...all.disk.values()], put, putNow: put, remove: async () => {} },
      undefined,
    );
    const record = window.keep(() => edit("saved in time"));
    record.changed();
    await vi.advanceTimersByTimeAsync(600);
    record.forget();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(put).not.toHaveBeenCalled();
  });

  it("are gone once saved, also when that happens while they are written", async () => {
    const all = browser();
    const window = all.openWindow();
    const record = window.keep(() => edit("saved at last"));
    void record.write();
    record.forget();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(all.contents()).toEqual([]);

    const slow = window.keep(() => edit("second"));
    await slow.write();
    slow.forget();
    await vi.advanceTimersByTimeAsync(0);
    expect(all.contents()).toEqual([]);
  });

  it("stay with a window that is still open", async () => {
    const all = browser();
    const typing = all.openWindow();
    await typing.keep(() => edit("half a sentence")).write();
    expect(await takenBy(all.openWindow())).toEqual([]);
    expect(all.contents()).toEqual(["half a sentence"]);
  });

  it("go to a window that is open when theirs closes", async () => {
    const all = browser();
    const chat = all.openWindow();
    chat.keep(() => edit("typed in the chat's own window")).changed();
    await chat.flush();
    const taken: string[] = [];
    await all.openWindow().takeOver(async (file) => {
      taken.push(file.contents);
      return true;
    });
    expect(taken).toEqual([]);
    chat.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(taken).toEqual(["typed in the chat's own window"]);
  });

  it("go to one of two windows that open together", async () => {
    const all = browser();
    const gone = all.openWindow();
    await gone.keep(() => edit("only once")).write();
    gone.end();
    const both = await Promise.all([takenBy(all.openWindow()), takenBy(all.openWindow())]);
    expect(both.flat()).toEqual(["only once"]);
  });

  it("wait for another start when the window already has an edit of that file", async () => {
    const all = browser();
    for (const contents of ["older", "newer"]) {
      const gone = all.openWindow();
      await gone.keep(() => edit(contents)).write();
      gone.end();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(await takenBy(all.openWindow())).toEqual(["newer"]);
    expect(all.contents().toSorted()).toEqual(["newer", "older"]);
  });

  it("go with a removed computer, and after a month", async () => {
    const all = browser();
    const window = all.openWindow();
    await window.keep(() => edit("for a computer that is gone")).write();
    await window.forgetComputer(EnvironmentId.make("another"));
    expect(all.contents()).toHaveLength(1);
    await window.forgetComputer(environmentId);
    expect(all.contents()).toEqual([]);

    await window.keep(() => edit("old")).write();
    window.end();
    await vi.advanceTimersByTimeAsync(31 * 24 * 60 * 60_000);
    expect(await takenBy(all.openWindow())).toEqual([]);
    expect(all.contents()).toEqual([]);
  });

  it("do not stop the typing when the browser refuses to store them", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refuse = async () => Promise.reject(new Error("no database"));
    const window = makeUnsavedFileRecords(
      {
        list: refuse,
        put: refuse,
        putNow: () => {
          throw new Error("full");
        },
        remove: refuse,
      },
      undefined,
    );
    const record = window.keep(() => edit("words"));
    await record.write();
    window.flushNow();
    record.forget();
    await window.takeOver(async () => true);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

it("keeps the only copy if both stores refuse the new window's write", async () => {
  const all = browser();
  const first = all.openWindow();
  await first.keep(() => edit("all the words")).write();
  first.end();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const full = () => {
    throw new Error("full");
  };
  const second = makeUnsavedFileRecords(
    {
      list: async () => [...all.disk.values()],
      put: async () => full(),
      putNow: full,
      remove: async (record) => all.disk.delete(record.key),
    },
    undefined,
  );
  await second.takeOver(async (file) => {
    await second.keep(() => file, file.key).write();
    return true;
  });
  error.mockRestore();
  expect(all.contents()).toEqual(["all the words"]);
});

it("does not bring back an edit still waiting for its first write after its computer goes", async () => {
  const all = browser();
  const first = all.openWindow();
  first.keep(() => edit("still typing")).changed();
  await first.forgetComputer(environmentId);
  await vi.advanceTimersByTimeAsync(2_000);
  first.flushNow();
  expect(all.contents()).toEqual([]);
});

it("keeps the last words in local storage when the database refuses a write", async () => {
  const all = browser();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const window = makeUnsavedFileRecords(
    {
      list: async () => [...all.disk.values()],
      put: async () => {
        throw new Error("full");
      },
      putNow: (record) => void all.disk.set(record.key, record),
      remove: async (record) => all.disk.delete(record.key),
    },
    undefined,
  );
  await window.keep(() => edit("only copy")).write();
  error.mockRestore();
  expect(all.contents()).toEqual(["only copy"]);
});
