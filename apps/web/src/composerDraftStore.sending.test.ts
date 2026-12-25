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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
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
