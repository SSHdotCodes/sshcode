import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { handBackWordsOfVanishedChat, markChatDeletedHere } from "./vanishedChat";

const chat = scopeThreadRef(EnvironmentId.make("computer"), ThreadId.make("chat"));
const type = (text: string) => useComposerDraftStore.getState().setPrompt(chat, text);

afterEach(() => {
  type("");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("hands back unsent words of a chat another window deleted, and copies them", async () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  const close = vi.spyOn(toastManager, "close").mockReturnValue(undefined);
  type("half a thought");
  handBackWordsOfVanishedChat(chat);
  expect(add).toHaveBeenCalledTimes(1);
  // Nothing else holds the words any more, so it stays until the person acts.
  expect(add.mock.calls[0]![0].timeout).toBe(0);
  (add.mock.calls[0]![0].actionProps as { onClick: () => void }).onClick();
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith("notice"));
  expect(writeText).toHaveBeenCalledWith("half a thought");
});

it("says nothing without words, or for a chat this window deletes", () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  handBackWordsOfVanishedChat(chat);
  type("half a thought");
  const failed = markChatDeletedHere(chat);
  handBackWordsOfVanishedChat(chat);
  expect(add).not.toHaveBeenCalled();
  failed();
  handBackWordsOfVanishedChat(chat);
  expect(add).toHaveBeenCalledTimes(1);
});

it("shows the words themselves when they cannot be copied", async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", {});
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  const close = vi.spyOn(toastManager, "close").mockReturnValue(undefined);
  const update = vi.spyOn(toastManager, "update").mockReturnValue(undefined);
  type("half a thought");
  handBackWordsOfVanishedChat(chat);
  (add.mock.calls[0]![0].actionProps as { onClick: () => void }).onClick();
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      "notice",
      expect.objectContaining({ description: "half a thought" }),
    ),
  );
  expect(close).not.toHaveBeenCalled();
});
