import type { SetStateAction } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import type { UserInputQuestion } from "@t3tools/contracts";
import { useComposerDraftStore, type ComposerThreadTarget } from "./composerDraftStore";
import { persistUnsentText } from "./lib/storage";
import {
  questionDraftText,
  setPendingUserInputCustomAnswer,
  type PendingUserInputDraftAnswer,
} from "./pendingUserInput";

type AnswersByRequestKey = Record<string, Record<string, PendingUserInputDraftAnswer>>;
type QuestionIndexByRequestKey = Record<string, number>;

interface PendingUserInputDraftState {
  readonly answersByRequestKey: AnswersByRequestKey;
  readonly questionIndexByRequestKey: QuestionIndexByRequestKey;
  readonly setAnswersByRequestKey: (update: SetStateAction<AnswersByRequestKey>) => void;
  readonly setQuestionIndexByRequestKey: (
    update: SetStateAction<QuestionIndexByRequestKey>,
  ) => void;
  /** Drops an answered or dismissed card's draft. */
  readonly clearRequest: (requestKey: string) => void;
}

type SavedDrafts = Pick<
  PendingUserInputDraftState,
  "answersByRequestKey" | "questionIndexByRequestKey"
>;

/** A card answered elsewhere stays until its chat is opened here, so only the latest are saved. */
const MAX_SAVED_REQUESTS = 50;

const latest = <T>(byRequestKey: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(byRequestKey).slice(-MAX_SAVED_REQUESTS));

const apply = <T>(update: SetStateAction<T>, current: T): T =>
  typeof update === "function" ? (update as (previous: T) => T)(current) : update;

/**
 * Half-answered question cards, by request. The chat view remounts for every
 * chat, so answers kept in it vanished when the user switched to another chat
 * before finishing; here they last until the card is answered or dismissed,
 * through a reload or restart too.
 */
export const usePendingUserInputDraftStore = create<PendingUserInputDraftState>()(
  persist(
    (set) => ({
      answersByRequestKey: {},
      questionIndexByRequestKey: {},
      setAnswersByRequestKey: (update) =>
        set((state) => {
          const next = apply(update, state.answersByRequestKey);
          return next === state.answersByRequestKey ? state : { answersByRequestKey: next };
        }),
      setQuestionIndexByRequestKey: (update) =>
        set((state) => {
          const next = apply(update, state.questionIndexByRequestKey);
          return next === state.questionIndexByRequestKey
            ? state
            : { questionIndexByRequestKey: next };
        }),
      clearRequest: (requestKey) =>
        set((state) => {
          if (
            !(requestKey in state.answersByRequestKey) &&
            !(requestKey in state.questionIndexByRequestKey)
          )
            return state;
          const { [requestKey]: _answers, ...answersByRequestKey } = state.answersByRequestKey;
          const { [requestKey]: _index, ...questionIndexByRequestKey } =
            state.questionIndexByRequestKey;
          return { answersByRequestKey, questionIndexByRequestKey };
        }),
    }),
    {
      ...persistUnsentText<PendingUserInputDraftState, keyof SavedDrafts>(
        "t3code:question-drafts:v1",
        (state) => ({
          answersByRequestKey: latest(state.answersByRequestKey),
          questionIndexByRequestKey: latest(state.questionIndexByRequestKey),
        }),
      ),
      partialize: ({ answersByRequestKey, questionIndexByRequestKey }): SavedDrafts => ({
        answersByRequestKey,
        questionIndexByRequestKey,
      }),
    },
  ),
);

/** Keep the visible answer in the normal draft until this composer successfully submits it. */
export function setPendingUserInputComposerAnswer(
  target: ComposerThreadTarget,
  requestKey: string,
  question: Pick<UserInputQuestion, "id" | "initialAnswer" | "multiSelect">,
  customAnswer: string,
): void {
  const composer = useComposerDraftStore.getState();
  const card = usePendingUserInputDraftStore.getState();
  const drafts = card.answersByRequestKey[requestKey];
  const prompt = composer.getComposerDraft(target)?.prompt ?? "";
  // A synced draft can arrive behind the question. Only replace the words
  // this editor showed, or sending here would clear the other device's text.
  const previous = drafts?.[question.id]?.customAnswer ?? "";
  if (
    !drafts ||
    !prompt ||
    prompt === previous ||
    questionDraftText(prompt) === questionDraftText(previous)
  )
    composer.setPrompt(target, customAnswer);
  card.setAnswersByRequestKey((existing) => ({
    ...existing,
    [requestKey]: {
      ...existing[requestKey],
      [question.id]: setPendingUserInputCustomAnswer(
        existing[requestKey]?.[question.id],
        customAnswer,
        question,
      ),
    },
  }));
}
