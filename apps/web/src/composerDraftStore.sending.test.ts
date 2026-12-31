import "./test/keepContracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";

const environmentId = EnvironmentId.make("env");
const chat = scopeThreadRef(environmentId, ThreadId.make("chat"));
const ids = (name: string) => ({
  commandId: CommandId.make(`command-${name}`),
  messageId: MessageId.make(`message-${name}`),
});
let windows: EventTarget[];

/** A window of the app: its own copy of the store over the storage every window shares. */
async function openWindow() {
  vi.useRealTimers();
  try {
    const target = new EventTarget();
    windows.push(target);
    vi.stubGlobal("window", target);
    vi.resetModules();
    const store = await import("./composerDraftStore");
    return { ...store, drafts: () => store.useComposerDraftStore.getState() };
  } finally {
    vi.useFakeTimers();
  }
}

const save = () => vi.advanceTimersByTimeAsync(300);

beforeEach(() => {
  windows = [];
  vi.stubGlobal("localStorage", createMemoryStorage());
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("saves a long stretch of uninterrupted typing even if the tab never closes cleanly", async () => {
  const app = await openWindow();
  for (let count = 1; count <= 20; count++) {
    app.drafts().setPrompt(chat, "x".repeat(count));
    await vi.advanceTimersByTimeAsync(100);
  }
  // No blur, beforeunload or pause between keys to flush the pending draft.
  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("x".repeat(20));
});

/** What the chat view does when a message leaves the composer. */
async function send(app: Awaited<ReturnType<typeof openWindow>>, text: string, name = "one") {
  app.drafts().setPrompt(chat, text);
  await save();
  app.holdSentDraft(chat, ids(name));
  app.drafts().clearComposerContent(chat);
  await save();
}

it("puts a message back when the app closed before the server confirmed it", async () => {
  await send(await openWindow(), "Do not lose me");

  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Do not lose me");
  expect(reopened.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
  // And again when that window closes too, still under the ids it left with.
  const later = await openWindow();
  expect(later.drafts().getComposerDraft(chat)?.prompt).toBe("Do not lose me");
  expect(later.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
});

it("forgets a message the server confirmed", async () => {
  const app = await openWindow();
  await send(app, "Delivered");
  app.settleSentDraft(ids("one").messageId, "confirmed");

  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)).toBeNull();
  expect(reopened.readRestoredSentDraft(chat)).toBeNull();
  expect(localStorage.length).toBe(0);
});

it("empties the composer once the chat shows a message that was put back", async () => {
  await send(await openWindow(), "It arrived");
  const reopened = await openWindow();
  expect(reopened.discardDeliveredSentDraft(chat)).toBe(true);
  await save();

  expect(reopened.drafts().getComposerDraft(chat)).toBeNull();
  expect((await openWindow()).drafts().getComposerDraft(chat)).toBeNull();
});

it("never gives a changed draft the ids of the message it came from", async () => {
  await send(await openWindow(), "First wording");
  const reopened = await openWindow();
  reopened.drafts().setPrompt(chat, "Second wording");
  await save();

  const later = await openWindow();
  expect(later.drafts().getComposerDraft(chat)?.prompt).toBe("Second wording");
  expect(later.readRestoredSentDraft(chat)).toBeNull();
  expect(reopened.discardDeliveredSentDraft(chat)).toBe(false);
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Second wording");
});

it("keeps text typed after the message left, and two messages in the order they left", async () => {
  const app = await openWindow();
  await send(app, "One", "one");
  await vi.advanceTimersByTimeAsync(1_000);
  await send(app, "Two", "two");
  app.drafts().setPrompt(chat, "Three");
  await save();

  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("One\n\nTwo\n\nThree");
  expect(reopened.readRestoredSentDraft(chat)).toBeNull();
  expect((await openWindow()).drafts().getComposerDraft(chat)?.prompt).toBe("One\n\nTwo\n\nThree");
});

it("remembers the ids of an unconfirmed message through a restart, but not of a refused one", async () => {
  const app = await openWindow();
  await send(app, "Maybe sent");
  app.drafts().setPrompt(chat, "Maybe sent");
  app.settleSentDraft(ids("one").messageId, "unconfirmed");
  expect(app.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
  expect((await openWindow()).readRestoredSentDraft(chat)).toMatchObject(ids("one"));

  app.holdSentDraft(chat, ids("one"));
  app.drafts().clearComposerContent(chat);
  app.drafts().setPrompt(chat, "Maybe sent");
  app.settleSentDraft(ids("one").messageId, "failed");
  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Maybe sent");
  expect(reopened.readRestoredSentDraft(chat)).toBeNull();
});

it("puts back a new chat that was still starting, with its place in the project", async () => {
  const app = await openWindow();
  const draftId = app.DraftId.make("draft");
  const threadId = ThreadId.make("new-chat");
  const project = { environmentId, projectId: ProjectId.make("project") };
  app.drafts().setProjectDraftThreadId(project, draftId, { threadId });
  app.drafts().setPrompt(draftId, "Start this");
  await save();
  app.holdSentDraft(draftId, ids("one"));
  app.drafts().clearDraftThread(draftId);
  await save();

  const reopened = await openWindow();
  expect(reopened.drafts().getDraftSession(draftId)?.threadId).toBe(threadId);
  expect(reopened.drafts().getComposerDraft(draftId)?.prompt).toBe("Start this");
  // Its chat may already be open under its own address.
  expect(reopened.readRestoredSentDraft(scopeThreadRef(environmentId, threadId))).toMatchObject(
    ids("one"),
  );
});

it("clears a second window opened during the send when the first hears it arrived", async () => {
  const first = await openWindow();
  await send(first, "Once only");
  const second = await openWindow();
  expect(second.drafts().getComposerDraft(chat)?.prompt).toBe("Once only");

  const key = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)!,
  ).find((name) => name.includes(":sent:"))!;
  first.settleSentDraft(ids("one").messageId, "confirmed");
  windows[1]!.dispatchEvent(Object.assign(new Event("storage"), { key, newValue: null }));
  await save();

  expect(second.drafts().getComposerDraft(chat)).toBeNull();
  expect((await openWindow()).drafts().getComposerDraft(chat)).toBeNull();
});

it("empties the sending window too when the second one's copy came back into it", async () => {
  const first = await openWindow();
  await send(first, "Once only");
  await openWindow();
  const key = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)!,
  ).find((name) => name.includes(":thread:"))!;
  first.applyComposerDraftFromOtherWindow(key, localStorage.getItem(key));
  expect(first.drafts().getComposerDraft(chat)?.prompt).toBe("Once only");

  first.settleSentDraft(ids("one").messageId, "confirmed");
  await save();
  expect(first.drafts().getComposerDraft(chat)).toBeNull();
  expect((await openWindow()).drafts().getComposerDraft(chat)).toBeNull();
});

it.each(["before", "after"])(
  "keeps a different window's new draft saved just %s Send clears the old one",
  async (order) => {
    const first = await openWindow();
    first.drafts().setPrompt(chat, "Send me");
    await save();
    const second = await openWindow();
    second.drafts().setPrompt(chat, "Still writing");
    // The two windows flush independently. The storage event can arrive
    // in the sending window only after its own save has run.
    const flushSecond = () => windows[1]!.dispatchEvent(new Event("t3code:flush-pending-storage"));
    if (order === "before") flushSecond();
    first.holdSentDraft(chat, ids("one"));
    first.drafts().clearComposerContent(chat);
    if (order === "after") flushSecond();
    first.settleSentDraft(ids("one").messageId, "confirmed");
    await save();
    const reopened = await openWindow();
    expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Still writing");
    expect(reopened.readRestoredSentDraft(chat)).toBeNull();
  },
);

it("keeps the same words typed again in the other window after Send", async () => {
  const first = await openWindow();
  const second = await openWindow();
  first.drafts().setPrompt(chat, "continue");
  await save();
  first.holdSentDraft(chat, ids("one"));
  first.drafts().clearComposerContent(chat);
  second.drafts().setPrompt(chat, "continue");
  windows[1]!.dispatchEvent(new Event("t3code:flush-pending-storage"));
  first.settleSentDraft(ids("one").messageId, "confirmed");
  await save();
  expect((await openWindow()).drafts().getComposerDraft(chat)?.prompt).toBe("continue");
});

it.each(["attachment-only", "same-prompt-with-attachment"] as const)(
  "keeps another window's %s draft saved just before Send clears the old one",
  async (kind) => {
    const first = await openWindow();
    first.drafts().setPrompt(chat, "Send me");
    await save();
    const second = await openWindow();
    second.drafts().setPrompt(chat, kind === "attachment-only" ? "" : "Send me");
    second.drafts().addImage(chat, {
      type: "image",
      id: "img-1",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
      previewUrl: "data:image/png;base64,AAAA",
      file: new File(["test"], "shot.png", { type: "image/png" }),
    });
    await second.drafts().syncPersistedAttachments(chat, [
      {
        id: "img-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,AAAA",
      },
    ]);
    windows[1]!.dispatchEvent(new Event("t3code:flush-pending-storage"));
    first.holdSentDraft(chat, ids("one"));
    first.drafts().clearComposerContent(chat);
    first.settleSentDraft(ids("one").messageId, "confirmed");
    await save();
    const reopened = await openWindow();
    expect(reopened.drafts().getComposerDraft(chat)?.persistedAttachments).toHaveLength(1);
    expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe(
      kind === "attachment-only" ? "" : "Send me",
    );
  },
);

it("clears a saved upload whose inline reference was added on reload", async () => {
  const app = await openWindow();
  app.drafts().addFiles(chat, [
    {
      id: "a",
      name: "a.txt",
      type: "file",
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["a"], "a.txt"),
    },
  ]);
  app.drafts().setFileUpload(chat, "a", environmentId, "uploaded");
  await save();
  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toContain("a.txt");
  reopened.drafts().removeFile(chat, "a");
  await save();
  expect((await openWindow()).drafts().getComposerDraft(chat)).toBeNull();
});

it("keeps the same words typed again while the first message is still on its way", async () => {
  const app = await openWindow();
  await send(app, "continue");
  app.drafts().setPrompt(chat, "continue");
  app.settleSentDraft(ids("one").messageId, "confirmed");
  await save();

  expect(app.drafts().getComposerDraft(chat)?.prompt).toBe("continue");
  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("continue");
  expect(reopened.readRestoredSentDraft(chat)).toBeNull();
});

it("does not bring messages back for a computer that was removed", async () => {
  const app = await openWindow();
  await send(app, "For a computer that is gone");
  app.clearComposerDraftsEnvironment(environmentId);
  expect((await openWindow()).drafts().getComposerDraft(chat)).toBeNull();
});

it.each(["before", "after"])(
  "keeps a follow-up typed in a new chat whose first message was still leaving, moved %s the chat shows it",
  async (order) => {
    const app = await openWindow();
    const draftId = app.DraftId.make("draft");
    const started = scopeThreadRef(environmentId, ThreadId.make("new-chat"));
    const project = { environmentId, projectId: ProjectId.make("project") };
    app.drafts().setProjectDraftThreadId(project, draftId, { threadId: started.threadId });
    app.drafts().setPrompt(draftId, "Start this");
    await save();
    app.holdSentDraft(draftId, ids("one"));
    app.drafts().clearComposerContent(draftId);
    app.finalizePromotedDraftThreadByRef(started);
    app.drafts().setPrompt(started, "And then this");
    await save();

    const reopened = await openWindow();
    const prompt = () => reopened.drafts().getComposerDraft(started)?.prompt;
    const show = () => {
      reopened.discardDeliveredSentParts(started, (id) => id === ids("one").messageId);
      // Nothing the box shows is gone, so the chat view must not empty it.
      expect(reopened.discardDeliveredSentDraft(started)).toBe(false);
    };
    if (order === "after") show();
    reopened.finalizePromotedDraftThreadByRef(started);
    if (order === "before") {
      expect(prompt()).toBe("Start this\n\nAnd then this");
      show();
    }
    expect(prompt()).toBe("And then this");
    expect(reopened.drafts().getDraftSession(draftId)).toBeNull();
    await save();
    const later = await openWindow();
    expect(later.drafts().getComposerDraft(started)?.prompt).toBe("And then this");
  },
);

it("does not attach a delivered picture to the follow-up while saved pictures load", async () => {
  const app = await openWindow();
  const draftId = app.DraftId.make("draft");
  const project = { environmentId, projectId: ProjectId.make("project") };
  app.drafts().setProjectDraftThreadId(project, draftId, { threadId: chat.threadId });
  const picture = (id: string) => ({
    type: "image" as const,
    id,
    name: id + ".png",
    mimeType: "image/png",
    sizeBytes: 1,
    file: new File(["x"], id + ".png", { type: "image/png" }),
    previewUrl: "blob:" + id,
  });
  app.drafts().setPrompt(draftId, "Start this");
  app.drafts().addImage(draftId, picture("sent"));
  app.holdSentDraft(draftId, ids("one"));
  app.drafts().clearComposerContent(draftId);
  app.finalizePromotedDraftThreadByRef(chat);
  app.drafts().setPrompt(chat, "And then this");
  const next = picture("next");
  app.drafts().addImage(chat, next);
  const { id, name, mimeType, sizeBytes } = next;
  await app
    .drafts()
    .syncPersistedAttachments(chat, [{ id, name, mimeType, sizeBytes, dataUrl: "" }]);

  const reopened = await openWindow();
  reopened.finalizePromotedDraftThreadByRef(chat);
  const pending = () =>
    reopened.awaitedPictures(reopened.drafts().getComposerDraft(chat)!).map(({ id }) => id);
  expect(pending()).toEqual(["sent", "next"]);
  reopened.discardDeliveredSentParts(chat, (id) => id === ids("one").messageId);
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("And then this");
  expect(pending()).toEqual(["next"]);
});

it("joins what was typed for one chat under both of its addresses", async () => {
  const app = await openWindow();
  const draftId = app.DraftId.make("draft");
  const started = scopeThreadRef(environmentId, ThreadId.make("new-chat"));
  const project = { environmentId, projectId: ProjectId.make("project") };
  app.drafts().setPrompt(started, "second");
  app.drafts().setProjectDraftThreadId(project, draftId, { threadId: started.threadId });
  app.drafts().setPrompt(draftId, "first");
  app.finalizePromotedDraftThreadByRef(started);
  expect(app.drafts().getComposerDraft(started)?.prompt).toBe("first\n\nsecond");

  // The same text under both, as when the app closed halfway through moving it, is one text.
  app.drafts().setProjectDraftThreadId(project, draftId, { threadId: started.threadId });
  app.drafts().setPrompt(draftId, "first\n\nsecond");
  app.finalizePromotedDraftThreadByRef(started);
  expect(app.drafts().getComposerDraft(started)?.prompt).toBe("first\n\nsecond");
});

it("does not add a draft from the old storage to a message the app closed on", async () => {
  // Everything in one entry, as older versions of the app saved it. It is never rewritten.
  const seeded = await openWindow();
  seeded.drafts().setPrompt(chat, "An old idea");
  await save();
  const entryKey = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)!,
  ).find((name) => name.includes(":thread:"))!;
  const { draft } = JSON.parse(localStorage.getItem(entryKey)!) as { draft: unknown };
  localStorage.clear();
  localStorage.setItem(
    seeded.COMPOSER_DRAFT_STORAGE_KEY,
    JSON.stringify({
      version: 9,
      state: {
        draftsByThreadKey: { [entryKey.split(":thread:")[1]!]: draft },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
    }),
  );

  const app = await openWindow();
  expect(app.drafts().getComposerDraft(chat)?.prompt).toBe("An old idea");
  app.drafts().setPrompt(chat, "What I sent instead");
  await save();
  app.holdSentDraft(chat, ids("one"));

  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("What I sent instead");
});

it("keeps a recovered message when a second window saves the synced follow-up late", async () => {
  const sender = await openWindow();
  const peer = await openWindow();
  await send(sender, "Still unsent");
  sender.drafts().setPrompt(chat, "Another thought");
  await save();
  // The follow-up reached the draft service before the send reached the computer.
  peer.applySyncedThreadDraft(chat, "Another thought");
  expect(peer.drafts().getComposerDraft(chat)?.prompt).toBe("Another thought");
  const back = await openWindow();
  const recovered = "Still unsent\n\nAnother thought";
  expect(back.drafts().getComposerDraft(chat)?.prompt).toBe(recovered);
  windows[1]!.dispatchEvent(new Event("t3code:flush-pending-storage"));
  expect((await openWindow()).drafts().getComposerDraft(chat)?.prompt).toBe(recovered);
});

it("takes a delivered message out from above the text typed since, once the chat shows it", async () => {
  const app = await openWindow();
  await send(app, "First question");
  await send(app, "Second question", "two");
  app.drafts().setPrompt(chat, "Still writing");
  await save();

  const reopened = await openWindow();
  const prompt = () => reopened.drafts().getComposerDraft(chat)?.prompt;
  expect(prompt()).toBe("First question\n\nSecond question\n\nStill writing");
  // Only the second one arrived. The first is nowhere else, so it stays, also after a restart.
  reopened.discardDeliveredSentParts(chat, (id) => id === ids("two").messageId);
  expect(prompt()).toBe("First question\n\nStill writing");
  await save();
  const later = await openWindow();
  later.discardDeliveredSentParts(chat, (id) => id === ids("one").messageId);
  expect(later.drafts().getComposerDraft(chat)?.prompt).toBe("Still writing");
});

it("leaves a message the user rewrote after it was put back above newer text", async () => {
  const app = await openWindow();
  await send(app, "First question");
  app.drafts().setPrompt(chat, "Still writing");
  await save();
  const reopened = await openWindow();
  reopened.drafts().setPrompt(chat, "First question, better put\n\nStill writing");
  reopened.discardDeliveredSentParts(chat, () => true);
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe(
    "First question, better put\n\nStill writing",
  );
});

it("does not keep a message twice when a second window opens while it is on its way", async () => {
  const first = await openWindow();
  await send(first, "On its way");
  first.drafts().setPrompt(chat, "Still writing");
  await save();
  const second = await openWindow();
  const key = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)!,
  ).find((name) => name.includes(":thread:"))!;
  first.applyComposerDraftFromOtherWindow(key, localStorage.getItem(key));
  expect(first.drafts().getComposerDraft(chat)?.prompt).toBe("On its way\n\nStill writing");

  first.settleSentDraft(ids("one").messageId, "confirmed");
  await save();
  expect(first.drafts().getComposerDraft(chat)?.prompt).toBe("Still writing");
  second.applyComposerDraftFromOtherWindow(key, localStorage.getItem(key));
  expect(second.drafts().getComposerDraft(chat)?.prompt).toBe("Still writing");
});

it("knows the last unconfirmed message, not one put back before it", async () => {
  await send(await openWindow(), "First try");
  const app = await openWindow();
  app.drafts().setPrompt(chat, "First try, with more to say");
  await save();
  app.holdSentDraft(chat, ids("two"));
  app.drafts().clearComposerContent(chat);
  // Nothing confirmed it, so the chat view puts it back. Sent again it must keep its own ids.
  app.drafts().setPrompt(chat, "First try, with more to say");
  app.settleSentDraft(ids("two").messageId, "unconfirmed");
  expect(app.readRestoredSentDraft(chat)).toMatchObject(ids("two"));
});

it("puts a follow-up that failed into the chat its new chat became meanwhile", async () => {
  const app = await openWindow();
  const draftId = app.DraftId.make("draft");
  app
    .drafts()
    .setProjectDraftThreadId({ environmentId, projectId: ProjectId.make("project") }, draftId, {
      threadId: chat.threadId,
    });
  // Sent the moment the first message arrived, before the view moved to the chat itself.
  app.drafts().setPrompt(draftId, "one more thing");
  await save();
  app.holdSentDraft(draftId, ids("follow-up"));
  app.drafts().clearComposerContent(draftId);
  app.markPromotedDraftThreadByRef(chat);
  app.finalizePromotedDraftThreadByRef(chat);

  app.drafts().setPrompt(draftId, "one more thing");
  app.settleSentDraft(ids("follow-up").messageId, "unconfirmed");
  expect(app.drafts().getComposerDraft(chat)?.prompt).toBe("one more thing");
  // Under the ids it had, so sending it again cannot add it twice.
  expect(app.readRestoredSentDraft(chat)).toMatchObject(ids("follow-up"));
  const reopened = await openWindow();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("one more thing");
  expect(reopened.readRestoredSentDraft(chat)).toMatchObject(ids("follow-up"));
});

it("starts a new chat with the model last picked in any window, and keeps both picks", async () => {
  const key = "t3code:composer-drafts:v1:preferences";
  const pick = (app: Awaited<ReturnType<typeof openWindow>>, model: string, effort: string) =>
    app.drafts().setStickyModelSelection({
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options: [{ id: "reasoningEffort", value: effort }],
    });
  const main = await openWindow();
  const other = await openWindow();
  pick(other, "gpt-5.4", "high");
  await save();
  main.applyComposerDraftFromOtherWindow(key, localStorage.getItem(key));
  main.drafts().applyStickyState(chat);
  expect(main.drafts().getComposerDraft(chat)?.modelSelectionByProvider).toMatchObject({
    codex: { model: "gpt-5.4", options: [{ id: "reasoningEffort", value: "high" }] },
  });

  pick(main, "gpt-5.5", "low");
  // Picked here a moment ago, so an older notice does not undo it.
  main.applyComposerDraftFromOtherWindow(key, localStorage.getItem(key));
  await save();
  expect((await openWindow()).drafts().stickyOptionsByModelByProvider).toMatchObject({
    codex: {
      "gpt-5.4": [{ id: "reasoningEffort", value: "high" }],
      "gpt-5.5": [{ id: "reasoningEffort", value: "low" }],
    },
  });
});

it.each(["", "One more thing"])(
  "still recognizes a delivered first message after moving the draft and restarting again with %j",
  async (followUp) => {
    const app = await openWindow();
    const draftId = app.DraftId.make("draft");
    app
      .drafts()
      .setProjectDraftThreadId({ environmentId, projectId: ProjectId.make("project") }, draftId, {
        threadId: chat.threadId,
      });
    app.drafts().setPrompt(draftId, "Start this");
    app.holdSentDraft(draftId, ids("one"));
    app.drafts().clearComposerContent(draftId);
    app.finalizePromotedDraftThreadByRef(chat);
    app.drafts().setPrompt(chat, followUp);
    await save();

    const reopened = await openWindow();
    reopened.finalizePromotedDraftThreadByRef(chat);
    const later = await openWindow();
    if (followUp) {
      later.discardDeliveredSentParts(chat, (id) => id === ids("one").messageId);
    } else {
      expect(later.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
      expect(later.discardDeliveredSentDraft(chat)).toBe(true);
    }
    expect(later.drafts().getComposerDraft(chat)?.prompt ?? "").toBe(followUp);
  },
);

it("keeps the retry ids in another chat with the same words when a draft moves", async () => {
  await send(await openWindow(), "Continue");
  const app = await openWindow();
  const other = scopeThreadRef(environmentId, ThreadId.make("other"));
  const draftId = app.DraftId.make("draft");
  app.drafts().setPrompt(other, "And check this");
  app
    .drafts()
    .setProjectDraftThreadId({ environmentId, projectId: ProjectId.make("project") }, draftId, {
      threadId: other.threadId,
    });
  app.drafts().setPrompt(draftId, "Continue");
  app.finalizePromotedDraftThreadByRef(other);
  expect(app.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
  expect(app.drafts().getComposerDraft(other)?.prompt).toBe("Continue\n\nAnd check this");
});

it("takes a delivered follow-up out of a recovered draft without touching its first message", async () => {
  const app = await openWindow();
  const draftId = app.DraftId.make("draft");
  app
    .drafts()
    .setProjectDraftThreadId({ environmentId, projectId: ProjectId.make("project") }, draftId, {
      threadId: chat.threadId,
    });
  app.drafts().setPrompt(draftId, "Start this");
  app.holdSentDraft(draftId, ids("one"));
  app.drafts().clearComposerContent(draftId);
  app.finalizePromotedDraftThreadByRef(chat);
  await send(app, "Next", "two");

  const reopened = await openWindow();
  reopened.finalizePromotedDraftThreadByRef(chat);
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Start this\n\nNext");
  reopened.discardDeliveredSentParts(chat, (id) => id === ids("two").messageId);
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Start this");
});

function refuseDraftWrites() {
  const write = localStorage.setItem.bind(localStorage);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const full = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key.includes(":thread:")) throw new DOMException("Full", "QuotaExceededError");
    write(key, value);
  });
  return () => full.mockRestore();
}

async function reopenWithoutRoomForDrafts() {
  const allowWrites = refuseDraftWrites();
  try {
    return await openWindow();
  } finally {
    allowWrites();
  }
}

it.each(["", "Follow-up"])(
  "keeps an unconfirmed message when there is no room to restore it alongside %j",
  async (followUp) => {
    const app = await openWindow();
    await send(app, "In transit");
    app.drafts().setPrompt(chat, followUp);
    await save();
    const expected = ["In transit", followUp].filter(Boolean).join("\n\n");
    const reopened = await reopenWithoutRoomForDrafts();
    expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe(expected);

    const later = await openWindow();
    expect(later.drafts().getComposerDraft(chat)?.prompt).toBe(expected);
    if (followUp) {
      later.discardDeliveredSentParts(chat, () => true);
      expect(later.drafts().getComposerDraft(chat)?.prompt).toBe(followUp);
    } else {
      expect(later.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
    }
  },
);

it.each(["", "Edited in place"])(
  "does not bring back the backup after a later save of %j",
  async (next) => {
    await send(await openWindow(), "In transit");
    const reopened = await reopenWithoutRoomForDrafts();
    reopened.drafts().setPrompt(chat, next);
    await save();
    const later = await openWindow();
    expect(later.drafts().getComposerDraft(chat)?.prompt ?? "").toBe(next);
    expect(later.readRestoredSentDraft(chat)).toBeNull();
  },
);

it("keeps both unconfirmed messages when neither fits as a draft", async () => {
  const app = await openWindow();
  await send(app, "One", "one");
  await send(app, "Two", "two");
  const reopened = await reopenWithoutRoomForDrafts();
  expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("One\n\nTwo");
  const later = await openWindow();
  expect(later.drafts().getComposerDraft(chat)?.prompt).toBe("One\n\nTwo");
});

it("keeps an unanswered send when putting it back into the composer runs out of space", async () => {
  const app = await openWindow();
  await send(app, "Please keep this");
  const allowWrites = refuseDraftWrites();
  app.drafts().setPrompt(chat, "Please keep this");
  app.settleSentDraft(ids("one").messageId, "unconfirmed");
  allowWrites();
  const later = await openWindow();
  expect(later.drafts().getComposerDraft(chat)?.prompt).toBe("Please keep this");
  expect(later.readRestoredSentDraft(chat)).toMatchObject(ids("one"));
});

it.each(["cleared", "kept"])(
  "keeps an unanswered first message through full storage while its chat starts, old draft %s",
  async (old) => {
    const app = await openWindow();
    const draftId = app.DraftId.make("draft");
    app
      .drafts()
      .setProjectDraftThreadId({ environmentId, projectId: ProjectId.make("project") }, draftId, {
        threadId: chat.threadId,
      });
    app.drafts().setPrompt(draftId, "Start this");
    await save();
    app.holdSentDraft(draftId, ids("one"));
    app.drafts().clearComposerContent(draftId);
    await save();

    const allowWrites = refuseDraftWrites();
    const reopened = await openWindow();
    // Its chat turns out to have started, and nothing new can be saved for it yet.
    reopened.finalizePromotedDraftThreadByRef(chat);
    await save();
    expect(reopened.drafts().getComposerDraft(chat)?.prompt).toBe("Start this");
    if (old === "kept") {
      allowWrites();
      reopened.drafts().setPrompt(chat, "Start this, please");
      await save();
    }
    allowWrites();

    const later = await openWindow();
    const prompts = Object.values(later.drafts().draftsByThreadKey).map((draft) => draft?.prompt);
    expect(prompts.filter(Boolean)).toEqual([old === "kept" ? "Start this, please" : "Start this"]);
  },
);
