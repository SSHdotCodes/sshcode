import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it } from "vite-plus/test";
import { useComposerDraftStore } from "../../composerDraftStore";
import { carryMovedDraft } from "./useCarryMovedDraft";

const onMac = { environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("original") };
const onTower = { environmentId: EnvironmentId.make("tower"), threadId: ThreadId.make("arrived") };
const prompt = (ref: typeof onMac) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

beforeEach(() => useComposerDraftStore.setState({ draftsByThreadKey: {} }));

it("carries a half-written message to the chat's new computer", () => {
  useComposerDraftStore.getState().setPrompt(onMac, "Half-written idea");
  carryMovedDraft(onMac, onTower);
  expect(prompt(onTower)).toBe("Half-written idea");
  expect(prompt(onMac)).toBe("");
});

it("keeps what is already typed in the arrived chat", () => {
  useComposerDraftStore.getState().setPrompt(onMac, "Old text");
  useComposerDraftStore.getState().setPrompt(onTower, "New text");
  carryMovedDraft(onMac, onTower);
  expect(prompt(onTower)).toBe("New text");
  // Reopening the arrived chat with nothing left behind must not empty its box.
  useComposerDraftStore.getState().setPrompt(onMac, "");
  carryMovedDraft(onMac, onTower);
  expect(prompt(onTower)).toBe("New text");
});
