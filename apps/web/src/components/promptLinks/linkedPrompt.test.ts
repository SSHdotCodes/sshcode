import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useComposerDraftStore } from "../../composerDraftStore";
import { shouldRenderThreadScopedToast } from "../ui/toast.logic";
import { placeLinkedPrompt } from "./linkedPrompt";

type Notice = {
  data?: Parameters<typeof shouldRenderThreadScopedToast>[0];
  actionProps?: { onClick: () => void };
};
const add = vi.hoisted(() => vi.fn((_notice: Notice) => "notice"));
vi.mock("../ui/toast", () => ({ toastManager: { add, close: vi.fn() } }));

const chat = scopeThreadRef(EnvironmentId.make("east"), ThreadId.make("dispatch"));
const prompt = { text: "Check the night shift", hiddenCharacters: 0 };
const store = useComposerDraftStore.getState;
const latest = () => add.mock.calls.at(-1)![0];

afterEach(() => {
  add.mockClear();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
});

it("keeps the replacement question with the chat the link opened", () => {
  store().setPrompt(chat, "First draft");
  placeLinkedPrompt(chat, prompt);
  const question = latest();
  expect(
    shouldRenderThreadScopedToast(question.data, { ...chat, threadId: ThreadId.make("other") }),
  ).toBe(false);
  expect(
    shouldRenderThreadScopedToast(question.data, {
      ...chat,
      environmentId: EnvironmentId.make("west"),
    }),
  ).toBe(false);
  expect(shouldRenderThreadScopedToast(question.data, chat)).toBe(true);
  question.actionProps!.onClick();
  expect(store().getComposerDraft(chat)?.prompt).toBe(prompt.text);
});

it("asks again if the draft changed after the link was opened", () => {
  store().setPrompt(chat, "First draft");
  placeLinkedPrompt(chat, prompt);
  const question = latest();
  store().setPrompt(chat, "First draft with the missing pallet ID");
  question.actionProps!.onClick();
  expect(store().getComposerDraft(chat)?.prompt).toBe("First draft with the missing pallet ID");
  expect(latest()).not.toBe(question);
  latest().actionProps!.onClick();
  expect(store().getComposerDraft(chat)?.prompt).toBe(prompt.text);
});
