import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId, EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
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

it("does not bring messages back for a computer that was removed", async () => {
  const app = await openWindow();
  await send(app, "For a computer that is gone");
  app.clearComposerDraftsEnvironment(environmentId);
  expect((await openWindow()).drafts().getComposerDraft(chat)).toBeNull();
});
