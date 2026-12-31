import "./test/keepContracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";

const environmentId = EnvironmentId.make("env");
const chat = (name: string) => scopeThreadRef(environmentId, ThreadId.make(name));

/** Like a browser's localStorage: refuses a write that would take it over its limit. */
function limitedStorage(limit: number): Storage {
  const storage = createMemoryStorage();
  const setItem = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    let used = key.length + value.length;
    for (let index = 0; index < storage.length; index++) {
      const name = storage.key(index)!;
      if (name !== key) used += name.length + storage.getItem(name)!.length;
    }
    if (used > limit) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    setItem(key, value);
  };
  return storage;
}

async function openWindow() {
  // Keep Vitest's module runner on real timers while reloading the store module.
  vi.useRealTimers();
  try {
    vi.resetModules();
    return (await import("./composerDraftStore")).useComposerDraftStore;
  } finally {
    vi.useFakeTimers();
  }
}

/** The debounced save runs in a timer, where a refused write must not surface as a crash. */
const save = async () => {
  await vi.advanceTimersByTimeAsync(300).catch(() => undefined);
};

beforeEach(() => {
  vi.stubGlobal("localStorage", limitedStorage(3_000));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("still saves other chats' drafts when one draft no longer fits", async () => {
  const store = await openWindow();
  store.getState().setPrompt(chat("long"), "x".repeat(5_000));
  store.getState().setPrompt(chat("short"), "Keep me");
  await save();

  const reopened = (await openWindow()).getState();
  expect(reopened.getComposerDraft(chat("short"))?.prompt).toBe("Keep me");
});

it("still forgets a sent draft when another draft no longer fits", async () => {
  const store = await openWindow();
  store.getState().setPrompt(chat("sent"), "Already sent");
  await save();
  store.getState().setPrompt(chat("long"), "x".repeat(5_000));
  store.getState().clearComposerContent(chat("sent"));
  await save();

  expect((await openWindow()).getState().getComposerDraft(chat("sent"))).toBeNull();
});

it("saves a draft that fits once a sent one has made room", async () => {
  const store = await openWindow();
  store.getState().setPrompt(chat("sent"), "x".repeat(2_000));
  await save();
  store.getState().setPrompt(chat("next"), "y".repeat(2_000));
  store.getState().clearComposerContent(chat("sent"));
  await save();

  expect((await openWindow()).getState().getComposerDraft(chat("next"))?.prompt).toBe(
    "y".repeat(2_000),
  );
});

it("keeps the images it saved when one more does not fit", async () => {
  const store = await openWindow();
  const image = (id: string, chars: number) => {
    const file = new File([id], `${id}.png`, { type: "image/png" });
    const base = { id, name: file.name, mimeType: file.type, sizeBytes: file.size };
    return {
      composer: { ...base, type: "image" as const, file, previewUrl: `blob:${id}` },
      saved: { ...base, dataUrl: `data:image/png;base64,${"A".repeat(chars)}` },
    };
  };
  const small = image("small", 400);
  const large = image("large", 4_000);
  store.getState().addImage(chat("images"), small.composer);
  await store.getState().syncPersistedAttachments(chat("images"), [small.saved]);
  store.getState().addImage(chat("images"), large.composer);
  await store.getState().syncPersistedAttachments(chat("images"), [small.saved, large.saved]);
  await save();

  expect(store.getState().getComposerDraft(chat("images"))?.nonPersistedImageIds).toEqual([
    "large",
  ]);
  const reopened = (await openWindow()).getState().getComposerDraft(chat("images"));
  expect(reopened?.images.map((entry) => entry.id)).toEqual(["small"]);
});

it("leaves room for what is typed when pictures fill the storage", async () => {
  vi.stubGlobal("localStorage", limitedStorage(5 * 1024 * 1024));
  const store = await openWindow();
  const pictures = ["one", "two"].map((id) => {
    const file = new File([id], `${id}.png`, { type: "image/png" });
    return { id, name: file.name, mimeType: file.type, sizeBytes: file.size, file };
  });
  for (const picture of pictures)
    store.getState().addImage(chat("pictures"), {
      ...picture,
      type: "image",
      previewUrl: `blob:${picture.id}`,
    });
  await store.getState().syncPersistedAttachments(
    chat("pictures"),
    pictures.map(({ file: _file, ...picture }) => ({
      ...picture,
      dataUrl: `data:image/png;base64,${"A".repeat(2_500_000)}`,
    })),
  );
  store.getState().setPrompt(chat("text"), "y".repeat(500_000));
  await save();

  // The first one fits, and the second one is named as not saved.
  expect(store.getState().getComposerDraft(chat("pictures"))?.nonPersistedImageIds).toEqual([
    "two",
  ]);
  const reopened = (await openWindow()).getState();
  expect(reopened.getComposerDraft(chat("text"))?.prompt).toHaveLength(500_000);
  expect(reopened.getComposerDraft(chat("pictures"))?.images).toHaveLength(1);
});
