import "./test/keepContracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";
import type { UnsentAttachmentStorage } from "./unsentAttachments";

const ids = { commandId: CommandId.make("command"), messageId: MessageId.make("message") };
const chat = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("chat"));
const never = new Promise<never>(() => {});

/** What all windows of the browser share, besides `localStorage`. */
let kept: Map<string, Parameters<UnsentAttachmentStorage["put"]>[0]>;

async function openWindow() {
  vi.resetModules();
  const drafts = await import("./composerDraftStore");
  const { makeUnsentAttachments } = await import("./unsentAttachments");
  /** Nothing of a closed window goes on. */
  let open = true;
  const attachments = makeUnsentAttachments({
    storage: {
      list: async () => [...kept.values()],
      read: async (key) => kept.get(key),
      put: async (one) => (open ? kept.set(one.key, one) : never),
      remove: async (key) => (open ? kept.delete(key) : never),
    },
    marks: localStorage,
  });
  await attachments.start();
  const store = drafts.useComposerDraftStore.getState;
  return {
    ...drafts,
    store,
    draft: () => store().getComposerDraft(chat),
    names: () =>
      store()
        .getComposerDraft(chat)
        ?.images.map((image) => image.name) ?? [],
    /** Everything under way in the database is done. */
    settle: () => attachments.isPictureKept(""),
    add(name: string, bytes = `bytes of ${name}`) {
      const file = new File([bytes], name, { type: "image/png" });
      const { size: sizeBytes, type: mimeType } = file;
      const picture = { type: "image" as const, id: name, name, mimeType, sizeBytes, file };
      store().addImage(chat, { ...picture, previewUrl: `blob:${name}` });
    },
    addText(id: string, text: string) {
      const file = new File([text], "pasted-text.txt", { type: "text/plain" });
      const { name, size: sizeBytes, type: mimeType } = file;
      const source = { _tag: "pasted-text" as const };
      store().addFiles(chat, [{ type: "file", id, name, mimeType, sizeBytes, source, file }]);
    },
    /** As the message box does after every change of its pictures. */
    async save() {
      await store().syncPersistedAttachments(
        chat,
        await Promise.all(
          (store().getComposerDraft(chat)?.images ?? []).map(async (image) => ({
            id: image.id,
            name: image.name,
            mimeType: image.mimeType,
            sizeBytes: image.sizeBytes,
            dataUrl: (await attachments.isPictureKept(image.id))
              ? ""
              : "data:image/png;base64,AAAA",
          })),
        ),
      );
    },
    async attach(...names: string[]) {
      for (const name of names) this.add(name);
      await this.save();
    },
    send() {
      drafts.holdSentDraft(chat, ids);
      store().clearComposerContent(chat);
    },
    /** Hears what another window saved of the draft. */
    async hear() {
      const key = `${drafts.COMPOSER_DRAFT_STORAGE_KEY}:thread:${scopedThreadKey(chat)}`;
      drafts.applyComposerDraftFromOtherWindow(key, localStorage.getItem(key));
      await this.settle();
    },
    close: () => {
      open = false;
    },
  };
}

const savedText = () =>
  Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.getItem(localStorage.key(index)!),
  ).join();

beforeEach(() => {
  kept = new Map();
  vi.stubGlobal("localStorage", createMemoryStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("brings the pictures of an unsent message back in their order", async () => {
  const before = await openWindow();
  await before.attach("one", "two");
  await before.attach("three");
  before.close();
  // They take no room beside the text, which the browser writes to the disk only so often.
  expect(savedText()).toContain('"name":"two"');
  expect(savedText()).not.toContain("base64");

  const after = await openWindow();
  expect(after.names()).toEqual(["one", "two", "three"]);
  const { file } = after.draft()!.images[1]!;
  expect([await file.text(), file.type]).toEqual(["bytes of two", "image/png"]);

  // The message box saves them again. They are still there the next time.
  await after.save();
  after.close();
  expect((await openWindow()).names()).toHaveLength(3);
});

it("does not bring a sent picture back, also when the page ends right after it", async () => {
  const before = await openWindow();
  await before.attach("one");
  before.store().clearComposerContent(chat);
  before.close();
  expect(kept.size).toBe(1);

  const after = await openWindow();
  expect(after.names()).toEqual([]);
  expect(kept.size).toBe(0);
  await vi.waitFor(() => expect(localStorage.length).toBe(0));
});

it("keeps a cleared picture out of the draft when cleaning the database fails", async () => {
  const before = await openWindow();
  await before.attach("one", "two");
  before.store().removeImage(chat, "one");
  before.close();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = vi.spyOn(kept, "delete").mockImplementationOnce(() => {
    throw new Error("database closed");
  });
  try {
    const after = await openWindow();
    await after.settle();
    expect(after.names()).toEqual(["two"]);
    after.close();
  } finally {
    remove.mockRestore();
    error.mockRestore();
  }
  expect((await openWindow()).names()).toEqual(["two"]);
  expect([...kept.keys()]).toEqual(["two"]);
});

it.each(["before", "after"])(
  "keeps a removed upload out when closing %s database cleanup",
  async (when) => {
    const before = await openWindow();
    before.addText("pasted", "draft text");
    before.store().setFileUpload(chat, "pasted", chat.environmentId, "uploaded");
    await before.save();
    expect(savedText()).toContain('"attachmentId":"uploaded"');
    before.store().removeFile(chat, "pasted");
    if (when === "after") await before.settle();
    before.close();

    const after = await openWindow();
    await after.settle();
    expect(after.draft()).toBeNull();
    expect(kept.size).toBe(0);
    after.close();
    expect((await openWindow()).draft()).toBeNull();
  },
);

it("keeps what a message on its way carries until it has arrived", async () => {
  const before = await openWindow();
  before.store().setPrompt(chat, "Look at this");
  await before.attach("one");
  before.send();
  before.close();

  // The page ended before the computer answered, so the message is a draft again.
  const after = await openWindow();
  expect(after.draft()?.prompt).toBe("Look at this");
  expect(after.names()).toEqual(["one"]);

  after.send();
  await after.settle();
  expect(kept.size).toBe(1);
  after.settleSentDraft(ids.messageId, "confirmed");
  await after.settle();
  expect(kept.size).toBe(0);
});

it("does not offer a message with a picture again that had arrived after all", async () => {
  const before = await openWindow();
  before.store().setPrompt(chat, "Look at these");
  await before.attach("one");
  // Sent before the message box has saved the second one.
  before.add("two");
  await before.settle();
  before.send();
  before.close();

  const after = await openWindow();
  expect(after.names()).toEqual(["one", "two"]);
  expect(after.discardDeliveredSentDraft(chat)).toBe(true);
  await after.settle();
  expect(after.draft()).toBeNull();
  expect(kept.size).toBe(0);
});

it("keeps a picture that Undo puts back, and what was drawn on one", async () => {
  const window = await openWindow();
  await window.attach("one", "two");
  window.store().removeImage(chat, "one");
  await window.attach("one");
  const [two, one] = window.draft()!.images;
  const file = new File(["with an arrow"], "two", { type: "image/png" });
  window.store().replaceImage(chat, "two", { ...two!, file, previewUrl: "blob:drawn" });
  await window.save();
  window.close();

  const { images } = (await openWindow()).draft()!;
  expect(images.map((image) => image.name)).toEqual(["two", one!.name]);
  expect(await images[0]!.file.text()).toBe("with an arrow");
});

it("shows the same pictures in every open window", async () => {
  const one = await openWindow();
  const two = await openWindow();
  await one.attach("one", "two");
  await two.hear();
  expect(two.names()).toEqual(["one", "two"]);
  expect(await two.draft()!.images[0]!.file.text()).toBe("bytes of one");

  two.store().removeImage(chat, "one");
  await two.save();
  await one.hear();
  expect(one.names()).toEqual(["two"]);
  await two.settle();
  expect([...kept.keys()]).toEqual(["two"]);
});

it("does not take pictures from the draft while a new window still reads them", async () => {
  await (await openWindow()).attach("one");
  vi.resetModules();
  const { useComposerDraftStore } = await import("./composerDraftStore");
  // What the message box does while it shows none.
  useComposerDraftStore.getState().clearPersistedAttachments(chat);
  await useComposerDraftStore.getState().syncPersistedAttachments(chat, []);
  expect(savedText()).toContain('"name":"one"');
});

it("leaves alone what the message of another window carries", async () => {
  const one = await openWindow();
  const two = await openWindow();
  await one.attach("one");
  await two.hear();
  one.send();
  await two.hear();
  expect(two.names()).toEqual([]);
  expect(kept.size).toBe(1);
  one.close();
  // Not sent after all. The next window has the message with its picture.
  expect((await openWindow()).names()).toEqual(["one"]);
});

it("keeps long pasted text until its message is sent", async () => {
  const text = "what I wrote on the train ".repeat(2_000);
  const before = await openWindow();
  before.addText("pasted", text);
  // Sent at once, and the page ends while the upload is still under way.
  before.send();
  await before.settle();
  before.close();

  const after = await openWindow();
  expect(await after.draft()!.files[0]!.file!.text()).toBe(text);
  // Uploaded, but the computer keeps an upload without a message for a day only.
  after.store().setFileUpload(chat, "pasted", chat.environmentId, "uploaded");
  await vi.waitFor(() => expect(savedText()).toContain('"attachmentId":"uploaded"'));
  after.close();

  const later = await openWindow();
  const [file] = later.draft()!.files;
  expect(file).toMatchObject({ uploadedAttachmentId: "uploaded", source: { _tag: "pasted-text" } });
  expect(await file!.file!.text()).toBe(text);
  later.store().clearComposerContent(chat);
  await later.settle();
  expect(kept.size).toBe(0);
});

it("brings back what the saved draft does not name yet", async () => {
  const before = await openWindow();
  before.add("one");
  before.add("two");
  before.addText("pasted", "long text");
  await before.settle();
  before.close();
  // A crash takes along what the browser had not written to the disk.
  localStorage.clear();

  const after = await openWindow();
  expect(after.names()).toEqual(["one", "two"]);
  expect(await after.draft()!.files[0]!.file!.text()).toBe("long text");
});

it("leaves no empty draft for a picture that is nowhere any more", async () => {
  const before = await openWindow();
  await before.attach("one");
  before.close();
  kept.clear();
  const after = await openWindow();
  await after.settle();
  expect(after.draft()).toBeNull();
});

it("brings pasted text into a second window before it has an upload id", async () => {
  const one = await openWindow();
  const two = await openWindow();
  one.addText("note", "draft text");
  await one.settle();
  await vi.waitFor(() => expect(savedText()).toContain("pasted-text.txt"));
  await two.hear();
  expect(await two.draft()?.files[0]?.file?.text()).toBe("draft text");
});

it("does not put pictures back after Clear while the database is opening", async () => {
  const before = await openWindow();
  await before.attach("one");
  before.close();
  vi.resetModules();
  const { useComposerDraftStore } = await import("./composerDraftStore");
  const { makeUnsentAttachments } = await import("./unsentAttachments");
  type Stored = Awaited<ReturnType<UnsentAttachmentStorage["list"]>>;
  let finish!: (value: Stored) => void;
  const loaded = new Promise<Stored>((resolve) => (finish = resolve));
  const attachments = makeUnsentAttachments({
    storage: {
      list: () => loaded,
      read: async (key) => kept.get(key),
      put: async (one) => kept.set(one.key, one),
      remove: async (key) => kept.delete(key),
    },
    marks: localStorage,
  });
  const starting = attachments.start();
  useComposerDraftStore.getState().clearComposerContent(chat);
  finish([...kept.values()]);
  await starting;
  await attachments.isPictureKept("");
  expect(useComposerDraftStore.getState().getComposerDraft(chat)).toBeNull();
  expect(kept.size).toBe(0);
});

it("does not restore a picture another window cleared during the first read", async () => {
  const first = await openWindow();
  await first.attach("one");
  vi.resetModules();
  const { useComposerDraftStore, COMPOSER_DRAFT_STORAGE_KEY, applyComposerDraftFromOtherWindow } =
    await import("./composerDraftStore");
  const { makeUnsentAttachments } = await import("./unsentAttachments");
  const attachments = makeUnsentAttachments({
    storage: {
      list: async () => {
        const snapshot = [...kept.values()];
        first.store().clearComposerContent(chat);
        await first.settle();
        applyComposerDraftFromOtherWindow(
          COMPOSER_DRAFT_STORAGE_KEY + ":thread:" + scopedThreadKey(chat),
          null,
        );
        return snapshot;
      },
      read: async (key) => kept.get(key),
      put: async (one) => kept.set(one.key, one),
      remove: async (key) => kept.delete(key),
    },
    marks: localStorage,
  });
  await attachments.start();
  await attachments.isPictureKept("");
  expect(kept.size).toBe(0);
  expect(useComposerDraftStore.getState().getComposerDraft(chat)).toBeNull();
});

it("does not count an older picture as a backup when saving the drawing fails", async () => {
  const window = await openWindow();
  await window.attach("one");
  const saved = window.draft()!.images[0]!;
  const file = new File(["drawn"], saved.name, { type: saved.mimeType });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const writes = vi.spyOn(kept, "set").mockImplementationOnce(() => {
    throw new Error("storage full");
  });
  try {
    window.store().replaceImage(chat, saved.id, { ...saved, file, previewUrl: "blob:drawn" });
    await window.save();
    expect(savedText()).toContain("data:image/png;base64,AAAA");
  } finally {
    writes.mockRestore();
    error.mockRestore();
  }
});

it("moves all 100 pictures with a chat before their bytes have loaded on this page", async () => {
  const before = await openWindow();
  const names = Array.from({ length: 100 }, (_, n) => "photo-" + n);
  before.store().setPrompt(chat, "in order");
  await before.attach(...names);
  expect(before.names()).toEqual(names);
  before.close();
  vi.resetModules();
  const { useComposerDraftStore } = await import("./composerDraftStore");
  const { carryMovedDraft } = await import("./components/chat/useCarryMovedDraft");
  const { makeUnsentAttachments } = await import("./unsentAttachments");
  const attachments = makeUnsentAttachments({
    storage: {
      list: async () => [...kept.values()],
      read: async (key) => kept.get(key),
      put: async (one) => kept.set(one.key, one),
      remove: async (key) => kept.delete(key),
    },
    marks: localStorage,
  });
  const { pendingDraftWork } = await import("./components/chat/pendingDraftWork");
  const starting = attachments.start();
  const to = scopeThreadRef(EnvironmentId.make("other"), ThreadId.make("arrived"));
  carryMovedDraft(chat, to);
  const waiting = pendingDraftWork.has(scopedThreadKey(to));
  await starting;
  await attachments.isPictureKept("");
  const draft = useComposerDraftStore.getState().getComposerDraft;
  expect(draft(to)?.prompt).toBe("in order");
  expect(draft(to)?.images.map(({ name }) => name)).toEqual(names);
  expect(draft(chat)).toBeNull();
  expect(waiting).toBe(true);
  expect(kept.size).toBe(100);
  expect([...kept.values()].every((one) => one.draftKey === scopedThreadKey(to))).toBe(true);
});
