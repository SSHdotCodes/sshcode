import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useComposerDraftStore } from "./composerDraftStore";
import { pendingUserInputAnswersForSend, promptHoldsSentAnswer } from "./pendingUserInput";
import { createMemoryStorage } from "./lib/storage";
import {
  setPendingUserInputComposerAnswer,
  usePendingUserInputDraftStore,
} from "./pendingUserInputDraftStore";

const key = JSON.stringify(["env", "thread-a", "request-1"]);

afterEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  usePendingUserInputDraftStore.setState({
    answersByRequestKey: {},
    questionIndexByRequestKey: {},
  });
});

describe("pending user input drafts", () => {
  it("keeps a half-answered card outside any one chat view", () => {
    const { setAnswersByRequestKey, setQuestionIndexByRequestKey } =
      usePendingUserInputDraftStore.getState();
    setAnswersByRequestKey((existing) => ({
      ...existing,
      [key]: { q1: { selectedOptionValues: ["Switching chats"] } },
    }));
    setQuestionIndexByRequestKey((existing) => ({ ...existing, [key]: 1 }));
    // The chat view unmounts on a chat switch; the store, and the answers, stay.
    const state = usePendingUserInputDraftStore.getState();
    expect(state.answersByRequestKey[key]).toEqual({
      q1: { selectedOptionValues: ["Switching chats"] },
    });
    expect(state.questionIndexByRequestKey[key]).toBe(1);
  });

  it("skips the update when nothing changed", () => {
    const before = usePendingUserInputDraftStore.getState();
    before.setAnswersByRequestKey((existing) => existing);
    expect(usePendingUserInputDraftStore.getState()).toBe(before);
  });

  it("drops a card's draft once it is answered or dismissed", () => {
    const state = usePendingUserInputDraftStore.getState();
    const other = JSON.stringify(["env", "thread-a", "request-2"]);
    state.setAnswersByRequestKey({
      [key]: { q1: { customAnswer: "done" } },
      [other]: { q1: { customAnswer: "still open" } },
    });
    state.setQuestionIndexByRequestKey({ [key]: 2 });
    state.clearRequest(key);
    const after = usePendingUserInputDraftStore.getState();
    expect(after.answersByRequestKey).toEqual({ [other]: { q1: { customAnswer: "still open" } } });
    expect(after.questionIndexByRequestKey).toEqual({});
    after.clearRequest(key);
    expect(usePendingUserInputDraftStore.getState()).toBe(after);
  });
});

it.each(["before typing", "while typing"])(
  "keeps a different draft that synced behind an open question %s",
  (when) => {
    const target = {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread-a"),
    };
    const composer = useComposerDraftStore.getState();
    const question = {
      id: "q1",
      header: "Route",
      question: "Which route?",
      options: [],
      multiSelect: false,
    };
    const write = (text: string) => setPendingUserInputComposerAnswer(target, key, question, text);
    usePendingUserInputDraftStore.getState().setAnswersByRequestKey({ [key]: {} });
    if (when === "while typing") write("South");
    composer.setPrompt(target, "Northern trail");
    write("Southern");
    write("Southern trail");
    const drafts = usePendingUserInputDraftStore.getState().answersByRequestKey[key]!;
    const answers = pendingUserInputAnswersForSend([question], drafts, 0, drafts.q1!.customAnswer!);
    expect(answers).toEqual({ q1: "Southern trail" });
    const prompt = composer.getComposerDraft(target)!.prompt;
    expect(prompt).toBe("Northern trail");
    expect(promptHoldsSentAnswer(prompt, answers!)).toBe(false);
  },
);

it.each(["answered elsewhere", "timed out", "turn ended", "cancelled"])(
  "keeps current composer text and normal attachments when the request is %s",
  () => {
    const target = {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread-a"),
    };
    const composer = useComposerDraftStore.getState();
    const file = {
      type: "file" as const,
      id: "normal-file",
      name: "note.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["note"], "note.txt"),
    };
    composer.setPrompt(target, "Text typed before the question");
    composer.addFiles(target, [file], { appendReference: false });
    setPendingUserInputComposerAnswer(
      target,
      key,
      { id: "q1", multiSelect: false },
      "Text typed before the question and after",
    );
    expect(
      usePendingUserInputDraftStore.getState().answersByRequestKey[key]?.q1?.customAnswer,
    ).toBe("Text typed before the question and after");
    usePendingUserInputDraftStore.getState().clearRequest(key);
    expect(composer.getComposerDraft(target)?.prompt).toBe(
      "Text typed before the question and after",
    );
    expect(composer.getComposerDraft(target)?.files).toEqual([file]);
  },
);

describe("after a restart", () => {
  const openWindow = async () => {
    vi.resetModules();
    return (await import("./pendingUserInputDraftStore")).usePendingUserInputDraftStore;
  };

  beforeEach(() => {
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", createMemoryStorage());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("still has the picks, typed answers and place of a half-answered card", async () => {
    const store = await openWindow();
    const answers = {
      q1: { selectedOptionValues: ["Blue"], customAnswer: "but darker" },
      q2: { selectedOptionValues: ["Left"] },
    };
    store.getState().setAnswersByRequestKey({ [key]: answers });
    store.getState().setQuestionIndexByRequestKey({ [key]: 1 });
    window.dispatchEvent(new Event("t3code:flush-pending-storage"));

    const reopened = (await openWindow()).getState();
    expect(reopened.answersByRequestKey).toEqual({ [key]: answers });
    expect(reopened.questionIndexByRequestKey).toEqual({ [key]: 1 });
  });

  it("does not bring back an answered card, and saves only the latest ones", async () => {
    const store = await openWindow();
    const keys = Array.from({ length: 60 }, (_, index) => `request-${index}`);
    for (const requestKey of keys) {
      store.getState().setAnswersByRequestKey((existing) => ({
        ...existing,
        [requestKey]: { q1: { customAnswer: requestKey } },
      }));
    }
    store.getState().clearRequest(keys[59]!);
    window.dispatchEvent(new Event("beforeunload"));

    expect(Object.keys((await openWindow()).getState().answersByRequestKey)).toEqual(
      keys.slice(9, 59),
    );
  });
});
