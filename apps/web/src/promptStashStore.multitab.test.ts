// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
  type PromptStashEntry,
} from "./promptStashStore";

const stash = usePromptStashStore.getState;
const prompt = (id: string) => ({
  id,
  prompt: id,
  createdAt: "2026-07-24T12:00:00.000Z",
  attachments: [],
  droppedImageNames: [],
});
const saveElsewhere = (...entries: PromptStashEntry[]) => {
  const raw = JSON.stringify({ version: 2, state: { entries } });
  localStorage.setItem(PROMPT_STASH_STORAGE_KEY, raw);
  return new StorageEvent("storage", {
    storageArea: localStorage,
    key: PROMPT_STASH_STORAGE_KEY,
    newValue: raw,
  });
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
  usePromptStashStore.setState({ entries: [] });
});

it("shows prompts saved in another tab while this chat is open", () => {
  const photo = { ...prompt("photo"), pendingImageCount: 1 };
  window.dispatchEvent(saveElsewhere(photo));
  expect(stash().entries).toEqual([photo]);
  window.dispatchEvent(saveElsewhere());
  expect(stash().entries).toEqual([]);
});

it("keeps both prompts even when this tab saves before the storage notice arrives", () => {
  const notice = saveElsewhere(prompt("first"));
  stash().stashEntry(prompt("second"));
  expect(stash().entries.map((entry) => entry.prompt)).toEqual(["second", "first"]);
  window.dispatchEvent(notice);
  expect(stash().takeEntry("first").entry?.prompt).toBe("first");
  expect(stash().takeEntry("second").entry?.prompt).toBe("second");
});

it("does not restore a prompt twice or revive it while saving images", () => {
  const photo = { ...prompt("photo"), pendingImageCount: 1 };
  stash().stashEntry(photo);
  stash().stashEntry(prompt("taken"));
  saveElsewhere(prompt("other"), photo);
  expect(stash().takeEntry("taken").entry).toBeNull();
  saveElsewhere(prompt("newest"), prompt("other"), photo);
  stash().finalizeEntryImages("photo", {
    attachments: [],
    droppedImageNames: [],
    unreadableImageNames: ["lost.png"],
  });
  expect(stash().entries.map((entry) => entry.prompt)).toEqual(["newest", "other", "photo"]);
  expect(stash().takeEntry("photo").entry?.unreadableImageNames).toEqual(["lost.png"]);
});

it("keeps a photo that only fit in this tab when another tab saves a different prompt", () => {
  const pending = { ...prompt("photo"), pendingImageCount: 1 };
  const image = {
    id: "label",
    name: "label.png",
    mimeType: "image/png",
    sizeBytes: 3,
    dataUrl: "data:image/png;base64,AAAA",
  };
  stash().stashEntry(pending);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  expect(
    stash().finalizeEntryImages("photo", {
      attachments: [image],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).durable,
  ).toBe(false);
  window.dispatchEvent(saveElsewhere(prompt("other"), pending));
  expect(stash().takeEntry("photo").entry?.attachments).toEqual([image]);
  expect(stash().entries).toEqual([prompt("other")]);
});

it("does not overwrite another tab's in-flight image encode when this tab stashes after startup", () => {
  const pending = { ...prompt("photo"), pendingImageCount: 1 };
  const raw = JSON.stringify({ version: 2, state: { entries: [pending] } });
  // Tab 2 starts up while Tab 1 is still encoding `photo`.
  writePromptStashStorageForTest(raw);
  // Tab 2 stashes an unrelated prompt before Tab 1 finishes encoding.
  stash().stashEntry(prompt("second"));
  const persisted = JSON.parse(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)!) as {
    state: { entries: PromptStashEntry[] };
  };
  const persistedPhoto = persisted.state.entries.find((entry) => entry.id === "photo");
  expect(persistedPhoto?.pendingImageCount).toBe(1);
  expect(persistedPhoto?.unreadableImageNames).toBeUndefined();
});
