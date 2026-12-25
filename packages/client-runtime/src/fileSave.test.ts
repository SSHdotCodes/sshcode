import { AssetFileSaveError, FILE_SAVE_FAILURE_MESSAGES } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  FileSaveError,
  noPreviewText,
  savedName,
  transferFile,
  transferLabel,
  type FileTransfer,
} from "./fileSave.ts";

const CONTENTS = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);

/** A computer with one file. `cut` ends the first answers after that many bytes each. */
function computer(
  options: {
    readonly contents?: Uint8Array<ArrayBuffer>;
    readonly cut?: ReadonlyArray<number>;
    readonly stall?: boolean;
  } = {},
) {
  const state = {
    contents: options.contents ?? CONTENTS,
    revision: "1",
    signed: 0,
    ranges: [] as Array<string | null>,
    cancelled: 0,
  };
  const cuts = [...(options.cut ?? [])];
  const fetch: FileTransfer["fetch"] = async (_url, init) => {
    const range = new Headers(init?.headers).get("range");
    state.ranges.push(range);
    const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
    const bytes = state.contents.subarray(from);
    const cut = cuts.shift();
    let at = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          if (cut !== undefined && at >= cut) {
            if (options.stall) return new Promise<void>(() => undefined);
            controller.error(new TypeError("network"));
          } else if (at >= bytes.length) controller.close();
          else {
            controller.enqueue(bytes.slice(at, at + 100));
            at += 100;
          }
        },
        cancel: () => {
          state.cancelled++;
        },
      },
      { highWaterMark: 0 },
    );
    init?.signal?.addEventListener("abort", () => state.cancelled++);
    return new Response(body, {
      status: range ? 206 : 200,
      headers: { "content-length": String(bytes.length) },
    });
  };
  return { state, fetch };
}

function start(source: ReturnType<typeof computer>, extra: Partial<FileTransfer> = {}) {
  const saved: number[] = [];
  const stop = new AbortController();
  const progress: Array<[number, number | undefined]> = [];
  const done = transferFile({
    sign: async () => {
      source.state.signed++;
      return { url: "https://computer.test/ticket", revision: source.state.revision };
    },
    fetch: source.fetch,
    write: async (bytes, offset) => {
      expect(offset).toBe(saved.length);
      saved.push(...bytes);
    },
    signal: stop.signal,
    onProgress: (received, total) => progress.push([received, total]),
    pausesMs: [0, 0],
    ...extra,
  });
  return { saved, stop, progress, done };
}

const reasonOf = (done: Promise<unknown>) =>
  done.then(
    () => "saved",
    (error: unknown) => (error instanceof FileSaveError ? error.reason : error),
  );

describe("transferFile", () => {
  it("copies a file piece by piece and tells how far it is", async () => {
    const run = start(computer());
    expect(await run.done).toBe(1000);
    expect(run.saved).toEqual([...CONTENTS]);
    expect(run.progress.at(0)).toEqual([0, 1000]);
    expect(run.progress.at(3)).toEqual([300, 1000]);
    expect(run.progress.at(-1)).toEqual([1000, 1000]);
  });

  it("makes a copy of an empty file", async () => {
    const writes: number[] = [];
    const run = start(computer({ contents: new Uint8Array() }), {
      write: async (bytes) => void writes.push(bytes.length),
    });
    expect(await run.done).toBe(0);
    expect(writes).toEqual([0]);
  });

  it("goes on where a broken connection stopped, with a new ticket", async () => {
    // Three breaks with two pauses: progress in between starts the count again.
    const source = computer({ cut: [300, 200, 100] });
    const run = start(source);
    expect(await run.done).toBe(1000);
    expect(run.saved).toEqual([...CONTENTS]);
    expect(source.state.ranges).toEqual([null, "bytes=300-", "bytes=500-", "bytes=600-"]);
    expect(source.state.signed).toBe(4);
  });

  it("never puts two versions of a file together", async () => {
    const source = computer({ cut: [300] });
    const run = start(source, {
      onProgress: (received) => {
        if (received === 300) source.state.revision = "2";
      },
    });
    expect(await reasonOf(run.done)).toBe("changed");
    expect(run.saved).toHaveLength(300);
  });

  it("refuses to resume without a revision, on a mismatched Content-Range, or past Content-Length", async () => {
    const noRevision = start(computer({ cut: [300] }), {
      sign: async () => ({ url: "https://computer.test/ticket", revision: undefined }),
    });
    expect(await reasonOf(noRevision.done)).toBe("changed");
    expect(noRevision.saved).toHaveLength(300);

    const badRange = start(computer({ cut: [300] }), {
      fetch: async (url, init) => {
        const range = new Headers(init?.headers).get("range");
        if (!range) return computer({ cut: [300] }).fetch(url, init);
        return new Response(CONTENTS.subarray(0, 700), {
          status: 206,
          headers: {
            "content-length": "700",
            "content-range": "bytes 0-699/1000",
          },
        });
      },
    });
    expect(await reasonOf(badRange.done)).toBe("changed");
    expect(badRange.saved).toHaveLength(300);

    const oversized = start(computer(), {
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(60));
              controller.enqueue(new Uint8Array(60));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-length": "100" } },
        ),
    });
    expect(await reasonOf(oversized.done)).toBe("changed");
    expect(oversized.saved).toHaveLength(60);
  });

  it("gives up on a connection that stays broken, or goes quiet", async () => {
    const broken = start(computer({ cut: [0, 0, 0] }));
    expect(await reasonOf(broken.done)).toBe("connection");
    const quiet = start(computer({ cut: [100, 0, 0], stall: true }), { quietMs: 20 });
    expect(await reasonOf(quiet.done)).toBe("connection");
    const unreachable = start(computer(), {
      sign: () => Promise.reject(new Error("The computer is not connected.")),
    });
    expect(await reasonOf(unreachable.done)).toBe("connection");
  });

  it("says what the computer said about the file, without asking again", async () => {
    const source = computer();
    let asked = 0;
    const gone = start(source, {
      sign: () => {
        asked++;
        return Promise.reject(new AssetFileSaveError({ reason: "missing" }));
      },
    });
    await expect(gone.done).rejects.toThrow(FILE_SAVE_FAILURE_MESSAGES.missing);
    expect(asked).toBe(1);
    for (const [status, reason] of [
      [404, "missing"],
      [409, "changed"],
      [403, "no_permission"],
      [500, "unreadable"],
      [418, "unreadable"],
      [503, "connection"],
    ] as const) {
      const refused = start(source, { fetch: async () => new Response("", { status }) });
      expect(await reasonOf(refused.done), String(status)).toBe(reason);
    }
  });

  it("stops at once when the person stops it", async () => {
    const source = computer({ cut: [300], stall: true });
    const run = start(source);
    await expect.poll(() => run.saved.length).toBe(300);
    const reason = new Error("stopped");
    run.stop.abort(reason);
    await expect(run.done).rejects.toBe(reason);
    expect(source.state.cancelled).toBeGreaterThan(0);
    expect(source.state.signed).toBe(1);
  });

  it("does not try again when the answer is about the file", async () => {
    let asked = 0;
    const run = start(computer(), {
      sign: () => {
        asked++;
        return Promise.reject(new FileSaveError("unreadable"));
      },
    });
    expect(await reasonOf(run.done)).toBe("unreadable");
    expect(asked).toBe(1);
  });

  it("tells that it waits while nothing arrives, and again how far it is after that", async () => {
    const told: string[] = [];
    const source = computer({ cut: [300] });
    const run = start(source, {
      onWaiting: () => told.push("waiting"),
      onProgress: (received) => told.push(String(received)),
    });
    await run.done;
    expect(told.slice(told.indexOf("300"))).toEqual([
      "300",
      "waiting",
      "300",
      "400",
      "500",
      "600",
      "700",
      "800",
      "900",
      "1000",
    ]);
    const silent = computer({ cut: [0], stall: true });
    const quiet = start(silent, { onWaiting: () => told.push("quiet"), waitingMs: 1 });
    await expect.poll(() => told.at(-1)).toBe("quiet");
    quiet.stop.abort();
    await quiet.done.catch(() => undefined);
  });

  it("says that the room ran out", async () => {
    for (const error of [
      new DOMException("The quota has been exceeded.", "QuotaExceededError"),
      new Error("The operation couldn’t be completed. No space left on device"),
      new Error("You can’t save the file because the volume “iPhone” is out of space."),
      new Error('Error Domain=NSCocoaErrorDomain Code=640 "Die Datei wurde nicht gesichert."'),
    ]) {
      const run = start(computer(), { write: () => Promise.reject(error) });
      expect(await reasonOf(run.done)).toBe("no_room");
    }
    const other = start(computer(), { write: () => Promise.reject(new Error("EIO")) });
    await expect(other.done).rejects.toThrow("The file could not be written on this device.");
  });
});

it("labels a running save", () => {
  const size = (bytes: number) => `${bytes} B`;
  expect(transferLabel(3, 10, size)).toBe("3 B of 10 B");
  expect(transferLabel(3, undefined, size)).toBe("3 B");
});

it("names a copy after the file, and a stored attachment after its kind", () => {
  expect(savedName("/work/Q3: plan.xlsx")).toBe("Q3_ plan.xlsx");
  expect(savedName("C:\\work\\report.docx")).toBe("report.docx");
  expect(savedName("/data/attachments/thread-0123abcd-0123-0123-0123-0123456789ab.docx")).toBe(
    "attachment.docx",
  );
});

it("says what a file without a preview needs", () => {
  expect(noPreviewText("/work/report.xlsx").detail).toBe(
    "Save it to open in an app that supports xlsx files.",
  );
  for (const name of ["Makefile", ".env", "odd."])
    expect(noPreviewText(name).detail).toBe("Save it to open in an app that supports this format.");
});
