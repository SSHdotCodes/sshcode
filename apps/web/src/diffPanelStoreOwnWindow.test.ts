// "Mark reviewed" in a chat's own window, then the same chat in the main window.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";

const chat = scopeThreadRef(EnvironmentId.make("desk"), ThreadId.make("chat"));
const key = "desk:chat";

/** Starts the store as a page of its own does: its own session, the computer's shared storage. */
const openWindow = async (shared: Storage, own: boolean) => {
  vi.resetModules();
  const session = createMemoryStorage();
  vi.stubGlobal("localStorage", shared);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: shared,
      sessionStorage: session,
      desktopBridge: own ? { chatWindow: {} } : {},
    }),
  );
  return (await import("./diffPanelStore")).useDiffPanelStore;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([
  ["the main window", false],
  ["the chat's own window", true],
])("keeps what was marked as reviewed in %s after it is closed", async (_window, own) => {
  const shared = createMemoryStorage();
  const first = await openWindow(shared, own);
  first.getState().selectReview(chat, { runId: RunId.make("run-21"), turnCount: 21 });

  const later = await openWindow(shared, false);
  expect(later.getState().reviewedByThreadKey[key]).toEqual({ runId: "run-21", turnCount: 21 });
});

it("shares marks immediately without changing what the other window has open", async () => {
  const shared = createMemoryStorage();
  const main = await openWindow(shared, false);
  const mainWindow = window;
  main.getState().selectLatestTurn(chat);
  const own = await openWindow(shared, true);
  const other = scopeThreadRef(chat.environmentId, ThreadId.make("other"));
  own.getState().selectReview(chat, { runId: RunId.make("run-5"), turnCount: 5 });
  // Save something else before the storage event gets here.
  main.getState().selectReview(other, { runId: RunId.make("run-4"), turnCount: 4 });
  const deliver = (target: Window) => {
    for (let i = 0; i < shared.length; i++)
      target.dispatchEvent(
        Object.assign(new Event("storage"), { key: shared.key(i), storageArea: shared }),
      );
  };
  deliver(mainWindow);
  deliver(window);
  expect(main.getState().byThreadKey[key]).toEqual({ kind: "latest" });
  expect(main.getState().reviewedByThreadKey[key]?.turnCount).toBe(5);
  expect(own.getState().reviewedByThreadKey["desk:other"]?.turnCount).toBe(4);
  main.getState().clearReviewMark(chat);
  deliver(window);
  expect(own.getState().reviewedByThreadKey[key]).toBeUndefined();
});

it("keeps marks saved with the main window layout until they are cleared", async () => {
  const shared = createMemoryStorage();
  shared.setItem(
    "t3code:diff-panel-state:v1",
    JSON.stringify({
      version: 2,
      state: {
        reviewedByThreadKey: { [key]: { runId: "turn", turnCount: 5 } },
      },
    }),
  );
  const own = await openWindow(shared, true);
  expect(own.getState().reviewedByThreadKey[key]?.turnCount).toBe(5);
  own.getState().clearReviewMark(chat);
  const main = await openWindow(shared, false);
  expect(main.getState().reviewedByThreadKey[key]).toBeUndefined();
});

it("can undo a review after a reload and keeps the earlier mark", async () => {
  const shared = createMemoryStorage();
  const own = await openWindow(shared, true);
  const before = { runId: RunId.make("run-1"), turnCount: 1 };
  own.getState().selectReview(chat, before);
  own.getState().selectReview(chat, { runId: RunId.make("run-9"), turnCount: 9 });
  const main = await openWindow(shared, false);
  main.getState().undoReviewMark(chat);
  const reopened = await openWindow(shared, true);
  expect(reopened.getState().reviewedByThreadKey[key]).toEqual(before);
});

it("does not undo a mark the other window has just advanced", async () => {
  const shared = createMemoryStorage();
  const main = await openWindow(shared, false);
  main.getState().selectReview(chat, { runId: RunId.make("run-5"), turnCount: 5 });
  const own = await openWindow(shared, true);
  own.getState().selectReview(chat, { runId: RunId.make("run-6"), turnCount: 6 });
  // Undo for turn 5 was already pressed when the storage notification arrived.
  main.getState().undoReviewMark(chat);
  const later = await openWindow(shared, false);
  expect(later.getState().reviewedByThreadKey[key]?.turnCount).toBe(6);
  later.getState().undoReviewMark(chat);
  expect(later.getState().reviewedByThreadKey[key]?.turnCount).toBe(5);
});

it.each([5, 9])(
  "resolves a late mark through turn %i without losing the other window's progress",
  async (end) => {
    const shared = createMemoryStorage();
    const main = await openWindow(shared, false);
    main.getState().selectReview(chat, { runId: RunId.make("run-1"), turnCount: 1 });
    const own = await openWindow(shared, true);
    own.getState().selectReview(chat, { runId: RunId.make("run-6"), turnCount: 6 });
    main.getState().selectReview(chat, { runId: RunId.make("run-" + end), turnCount: end });
    const later = await openWindow(shared, false);
    expect(later.getState().reviewedByThreadKey[key]?.turnCount).toBe(Math.max(end, 6));
    later.getState().undoReviewMark(chat);
    expect(later.getState().reviewedByThreadKey[key]?.turnCount).toBe(end > 6 ? 6 : 1);
  },
);
