import { describe, expect, it } from "vite-plus/test";

import { pendingDraftWork, withPendingDraftWork } from "./pendingDraftWork";

describe("PendingDraftWork", () => {
  it("holds a draft until every transfer it started has finished", async () => {
    const pending = pendingDraftWork;
    const key = "concurrent-transfers";
    // Two pasted attachments downloading at once, the second slower than the first.
    const defer = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    };
    const fast = defer();
    const slow = defer();
    const transfer = async (done: Promise<void>) => {
      pending.begin(key);
      try {
        await done;
      } finally {
        pending.end(key);
      }
    };
    const both = Promise.all([transfer(fast.promise), transfer(slow.promise)]);

    expect(pending.has(key)).toBe(true);
    fast.resolve();
    await fast.promise;
    // The first finishing must not release the draft while the second is still downloading.
    expect(pending.has(key)).toBe(true);
    slow.resolve();
    await both;
    expect(pending.has(key)).toBe(false);
  });

  it("keeps one draft's work from blocking another", () => {
    const pending = pendingDraftWork;
    pending.begin("isolated-a");
    expect(pending.has("isolated-b")).toBe(false);
    pending.end("isolated-a");
    expect(pending.has("isolated-a")).toBe(false);
  });

  it("keeps a claim on the draft across a remount of the composer", async () => {
    // The composer unmounting mid-download must not release the draft: the transfer is still
    // running, and a fresh per-instance counter would read empty and let the draft send.
    const { pendingDraftWork: first } = await import("./pendingDraftWork");
    first.begin("remounted");
    const { pendingDraftWork: second } = await import("./pendingDraftWork");
    expect(second.has("remounted")).toBe(true);
    second.end("remounted");
    expect(first.has("remounted")).toBe(false);
  });

  it("does not go negative when a transfer ends twice", () => {
    const pending = pendingDraftWork;
    pending.begin("double-end");
    pending.end("double-end");
    pending.end("double-end");
    pending.begin("double-end");
    // A stray extra `end` must not leave the counter below zero, or this begin would read false.
    expect(pending.has("double-end")).toBe(true);
    pending.end("double-end");
  });

  it("lets synchronous draft commits finish after end before notifying idle waiters", async () => {
    const key = "commit-after-end";
    const observed: Array<boolean> = [];
    let imageAdded = false;

    pendingDraftWork.begin(key);
    pendingDraftWork.whenIdle(key, () => {
      observed.push(imageAdded);
    });
    // Mirrors preparingComposerImages: placeholder onFinish releases pendingDraftWork
    // right before addComposerImage writes the prepared image to the draft store.
    pendingDraftWork.end(key);
    imageAdded = true;

    expect(observed).toEqual([]);
    await Promise.resolve();
    expect(observed).toEqual([true]);
  });

  it("keeps waiting if another transfer starts before the idle microtask runs", async () => {
    const key = "chained-transfer";
    let ran = 0;

    pendingDraftWork.begin(key);
    pendingDraftWork.whenIdle(key, () => {
      ran += 1;
    });
    pendingDraftWork.end(key);
    pendingDraftWork.begin(key);
    await Promise.resolve();
    expect(ran).toBe(0);

    pendingDraftWork.end(key);
    await Promise.resolve();
    expect(ran).toBe(1);
  });
});

describe("pending draft work", () => {
  it("blocks the original draft throughout clipboard resolution and attachment preparation", async () => {
    let resolveClipboard!: () => void;
    let resolvePreparation!: () => void;
    const clipboard = new Promise<void>((resolve) => {
      resolveClipboard = resolve;
    });
    const preparation = new Promise<void>((resolve) => {
      resolvePreparation = resolve;
    });
    const work = withPendingDraftWork("original", async () => {
      await clipboard;
      await preparation;
    });
    expect(pendingDraftWork.has("original")).toBe(true);
    expect(pendingDraftWork.has("other")).toBe(false);
    resolveClipboard();
    await clipboard;
    expect(pendingDraftWork.has("original")).toBe(true);
    resolvePreparation();
    await work;
    expect(pendingDraftWork.has("original")).toBe(false);
  });
  it("releases the reservation on failure", async () => {
    await expect(
      withPendingDraftWork("failed", async () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    expect(pendingDraftWork.has("failed")).toBe(false);
  });
  it("cancelling a wait that is over leaves the next one alone", async () => {
    const ran: string[] = [];
    pendingDraftWork.begin("again");
    const cancelFirst = pendingDraftWork.whenIdle("again", () => ran.push("first"));
    pendingDraftWork.end("again");
    await Promise.resolve();
    pendingDraftWork.begin("again");
    pendingDraftWork.whenIdle("again", () => ran.push("second"));
    cancelFirst?.();
    pendingDraftWork.end("again");
    await Promise.resolve();
    expect(ran).toEqual(["first", "second"]);
  });
});
