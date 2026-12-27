import "../test/keepContracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId, EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";

const environmentId = EnvironmentId.make("env");
const chat = scopeThreadRef(environmentId, ThreadId.make("chat"));

interface AppWindow {
  readonly target: Window;
  readonly writes: Array<string>;
  readonly drafts: typeof import("../composerDraftStore");
  readonly coordinator: typeof import("./ChatWindowsCoordinator");
  readonly cards: typeof import("../pendingUserInputDraftStore");
  readonly reviews: typeof import("../components/pullRequest/pullRequestReviewStore");
}

let disk: Storage;
let windows: Array<AppWindow>;

/** What a browser does: a write reaches the page's storage and every other window hears of it. */
function windowStorage(target: Window, writes: Array<string>): Storage {
  const tell = (key: string, newValue: string | null) => {
    writes.push(key);
    for (const other of windows) {
      if (other.target === target) continue;
      vi.stubGlobal("window", other.target);
      other.target.dispatchEvent(
        Object.assign(new Event("storage"), {
          key,
          newValue,
          storageArea: other.target.localStorage,
        }),
      );
    }
    vi.stubGlobal("window", target);
  };
  return {
    clear: () => disk.clear(),
    get length() {
      return disk.length;
    },
    key: (index) => disk.key(index),
    getItem: (key) => disk.getItem(key),
    setItem: (key, value) => {
      if (disk.getItem(key) === value) return;
      disk.setItem(key, value);
      tell(key, value);
    },
    removeItem: (key) => {
      if (disk.getItem(key) === null) return;
      disk.removeItem(key);
      tell(key, null);
    },
  };
}

async function openWindow(): Promise<AppWindow> {
  const target = new EventTarget() as unknown as Window;
  const writes: Array<string> = [];
  Object.assign(target, { localStorage: windowStorage(target, writes) });
  vi.stubGlobal("window", target);
  vi.stubGlobal("localStorage", target.localStorage);
  // Keep Vitest's module runner on real timers while loading this window's own modules.
  vi.useRealTimers();
  vi.resetModules();
  const drafts = await import("../composerDraftStore");
  const coordinator = await import("./ChatWindowsCoordinator");
  const cards = await import("../pendingUserInputDraftStore");
  const reviews = await import("../components/pullRequest/pullRequestReviewStore");
  const { shareDraftsBetweenWindows } = await import("./sharedDrafts");
  vi.useFakeTimers();
  shareDraftsBetweenWindows();
  const opened = { target, writes, drafts, coordinator, cards, reviews };
  windows.push(opened);
  return opened;
}

const store = (window: AppWindow) => window.drafts.useComposerDraftStore.getState();
const prompt = (window: AppWindow) => store(window).getComposerDraft(chat)?.prompt;
const save = () => vi.advanceTimersByTimeAsync(300);

beforeEach(() => {
  disk = createMemoryStorage();
  windows = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("shows what is typed in one window in the other, and empties both when it is sent", async () => {
  const main = await openWindow();
  const own = await openWindow();

  store(own).setPrompt(chat, "Please look at the login form");
  await save();
  expect(prompt(main)).toBe("Please look at the login form");

  store(main).setPrompt(chat, "Please look at the login form today");
  await save();
  expect(prompt(own)).toBe("Please look at the login form today");

  // Sending clears the message box.
  store(own).clearComposerContent(chat);
  await save();
  expect(prompt(main) ?? "").toBe("");
  expect(prompt(own) ?? "").toBe("");
  expect(disk.length).toBe(0);
});

it("does not write back what came from the other window", async () => {
  const main = await openWindow();
  const own = await openWindow();
  store(own).setPrompt(chat, "Only typed here");
  await save();
  await save();
  expect(own.writes).toHaveLength(1);
  expect(main.writes).toHaveLength(0);
});

it("does not bring back a sent message when word of its draft comes late", async () => {
  const main = await openWindow();
  store(main).setPrompt(chat, "Ship it");
  await save();
  const [key] = main.writes;
  const draft = disk.getItem(key!)!;
  store(main).clearComposerContent(chat);
  await save();

  // The other window had saved the same draft, and that notice was still on its way.
  main.target.dispatchEvent(
    Object.assign(new Event("storage"), {
      key,
      newValue: draft,
      storageArea: main.target.localStorage,
    }),
  );
  expect(prompt(main) ?? "").toBe("");
});

it("keeps what is typed in a second window while the first hears its message arrived", async () => {
  const main = await openWindow();
  const ids = { commandId: CommandId.make("command"), messageId: MessageId.make("message") };
  store(main).setPrompt(chat, "Ship it");
  await save();
  main.drafts.holdSentDraft(chat, ids);
  store(main).clearComposerContent(chat);
  await save();

  const own = await openWindow();
  expect(prompt(own)).toBe("Ship it");
  store(own).setPrompt(chat, "Ship it today");
  await vi.advanceTimersByTimeAsync(50);
  main.drafts.settleSentDraft(ids.messageId, "confirmed");
  await save();
  expect(prompt(own)).toBe("Ship it today");
  await save();
  expect(prompt(own)).toBe("Ship it today");
});

it.each(["a second message is being typed", "nothing else is typed"])(
  "keeps what is typed in the front window when the other removes a delivered message, while %s",
  async (situation) => {
    const main = await openWindow();
    const ids = { commandId: CommandId.make("command"), messageId: MessageId.make("message") };
    const next = situation.startsWith("a second") ? "Next" : "";
    store(main).setPrompt(chat, "Ship it");
    await save();
    main.drafts.holdSentDraft(chat, ids);
    store(main).clearComposerContent(chat);
    store(main).setPrompt(chat, next);
    await save();

    // The app closed before word came back, and opens again with two windows.
    windows = [];
    const back = await openWindow();
    const front = await openWindow();
    const typed = `${prompt(front)} and more`;
    store(front).setPrompt(chat, typed);
    await vi.advanceTimersByTimeAsync(100);
    // The other window's chat shows first that the message had arrived.
    back.drafts.discardDeliveredSentParts(chat, () => true);
    back.drafts.discardDeliveredSentDraft(chat);
    await save();
    await save();
    expect(prompt(front)).toBe(typed);
    expect(prompt(back)).toBe(typed);
  },
);

it("takes an unconfirmed message out once it arrived, also with a second window open", async () => {
  const main = await openWindow();
  const ids = { commandId: CommandId.make("command"), messageId: MessageId.make("message") };
  store(main).setPrompt(chat, "Ship it");
  await save();
  main.drafts.holdSentDraft(chat, ids);
  store(main).clearComposerContent(chat);
  await save();
  // No answer from the server: the message is a draft again, in both windows.
  store(main).setPrompt(chat, "Ship it");
  main.drafts.settleSentDraft(ids.messageId, "unconfirmed");
  const own = await openWindow();
  store(own).setPrompt(chat, "Ship it now");
  await save();
  store(own).setPrompt(chat, "Ship it");
  await save();

  expect(main.drafts.discardDeliveredSentDraft(chat)).toBe(true);
  expect(prompt(main)).toBeUndefined();
  expect(prompt(own)).toBeUndefined();
});

it("keeps what is typed in the front window when the other opens the started chat later", async () => {
  const main = await openWindow();
  const own = await openWindow();
  const draftId = main.drafts.DraftId.make("draft");
  const project = { environmentId, projectId: ProjectId.make("project") };
  store(own).setProjectDraftThreadId(project, draftId, { threadId: chat.threadId });
  store(own).setPrompt(draftId, "While it starts");
  await save();
  own.drafts.finalizePromotedDraftThreadByRef(chat);
  store(own).setPrompt(chat, "While it starts, one more thing");
  await vi.advanceTimersByTimeAsync(50);
  main.drafts.finalizePromotedDraftThreadByRef(chat);
  await save();
  await save();
  expect(prompt(own)).toBe("While it starts, one more thing");
  expect(prompt(main)).toBe("While it starts, one more thing");
});

it("never replaces words this window has not saved yet", async () => {
  const main = await openWindow();
  const own = await openWindow();
  store(own).setPrompt(chat, "Earlier words");
  await save();

  store(main).setPrompt(chat, "Earlier words and new ones");
  // The other window saves first.
  store(own).setPrompt(chat, "Earlier words!");
  own.target.dispatchEvent(new Event("t3code:flush-pending-storage"));
  expect(prompt(main)).toBe("Earlier words and new ones");

  await save();
  expect(prompt(main)).toBe("Earlier words and new ones");
  expect(prompt(own)).toBe("Earlier words and new ones");
});

it("keeps an attachment only this window could hold", async () => {
  const main = await openWindow();
  const own = await openWindow();
  const file = new File(["image fixture"], "large.png", { type: "image/png" });
  const image = { id: "image", name: file.name, mimeType: file.type, sizeBytes: file.size };
  store(main).addImage(chat, { ...image, type: "image", file, previewUrl: "blob:fixture" });
  // Too large to save: the page keeps it, storage never sees it.
  await store(main).syncPersistedAttachments(chat, []);
  await save();

  store(own).setPrompt(chat, "About that picture");
  await save();
  const draft = store(main).getComposerDraft(chat);
  expect(draft?.prompt).toBe("About that picture");
  expect(draft?.images.map(({ id }) => id)).toEqual(["image"]);
});

it("has a new chat's draft before the main window shows it", async () => {
  const main = await openWindow();
  const own = await openWindow();
  const draftId = own.drafts.DraftId.make("new-chat");
  store(own).setLogicalProjectDraftThreadId(
    "project",
    scopeProjectRef(environmentId, ProjectId.make("project")),
    draftId,
  );
  let arrived = false;
  const waiting = main.coordinator.draftArrives("/draft/new-chat").then(() => {
    arrived = true;
  });
  await Promise.resolve();
  expect(arrived).toBe(false);
  await save();
  await waiting;
  expect(store(main).getDraftSession(draftId)?.projectId).toBe("project");
  expect(store(main).getDraftSessionByLogicalProjectKey("project")?.draftId).toBe(draftId);
});

const reviewOf = (window: AppWindow) => window.reviews.usePullRequestReviewStore.getState();
const flush = (window: AppWindow) =>
  window.target.dispatchEvent(new Event("t3code:flush-pending-storage"));

it("keeps the words of both windows in one pull request review", async () => {
  const main = await openWindow();
  const own = await openWindow();
  const comment = { path: "a.ts", position: { kind: "added" as const, newLine: 1 } };
  reviewOf(main).addComment("pr", { ...comment, id: "first", body: "From the main window" });
  reviewOf(main).setSummary("other-pr", "Another review");
  await save();
  reviewOf(own).addComment("pr", { ...comment, id: "second", body: "From the other window" });
  reviewOf(own).setSummary("pr", "Looks good");
  await save();
  for (const window of [main, own]) {
    expect(reviewOf(window).drafts.pr?.map(({ id }) => id)).toEqual(["first", "second"]);
    expect(reviewOf(window).summaries).toEqual({ "other-pr": "Another review", pr: "Looks good" });
  }
  // Sending it empties both, and nothing of it comes back.
  reviewOf(main).clear("pr");
  reviewOf(main).clearSummary("pr", "Looks good");
  await save();
  await save();
  expect(reviewOf(own).drafts).toEqual({});
  expect(reviewOf(own).summaries).toEqual({ "other-pr": "Another review" });
});

it("keeps answers being typed when the other window saves another card first", async () => {
  const main = await openWindow();
  const own = await openWindow();
  const answers = (window: AppWindow) => window.cards.usePendingUserInputDraftStore.getState();
  const type = (window: AppWindow, card: string, customAnswer: string) =>
    answers(window).setAnswersByRequestKey((existing) => ({
      ...existing,
      [card]: { q1: { customAnswer } },
    }));
  type(main, "card-a", "Not saved yet");
  type(own, "card-b", "Saved first");
  flush(own);
  expect(answers(main).answersByRequestKey["card-a"]).toEqual({
    q1: { customAnswer: "Not saved yet" },
  });
  await save();
  for (const window of [main, own])
    expect(answers(window).answersByRequestKey).toEqual({
      "card-a": { q1: { customAnswer: "Not saved yet" } },
      "card-b": { q1: { customAnswer: "Saved first" } },
    });
  // Answered in one window, the card's draft leaves both.
  answers(own).clearRequest("card-a");
  await save();
  expect(Object.keys(answers(main).answersByRequestKey)).toEqual(["card-b"]);
});
