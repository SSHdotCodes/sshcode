import { RuntimeRequestId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useKeepQuestionOpen } from "./useKeepQuestionOpen";

const minute = 60_000;
const question = {
  requestId: RuntimeRequestId.make("request-1"),
  createdAt: "2026-12-24T12:00:00.000Z",
  responseCapability: "live" as const,
  questions: [
    { id: "q1", header: "Deploy", question: "Deploy?", options: [], multiSelect: false },
    { id: "q2", header: "When", question: "When?", options: [], multiSelect: false },
  ],
};

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: Date.parse(question.createdAt) });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function openCard(input: Partial<Parameters<typeof useKeepQuestionOpen>[0]> = {}) {
  const keepOpen = vi.fn();
  const Card = (props: { readonly answers: unknown; readonly questionIndex: number }) => {
    useKeepQuestionOpen({ question, attachments: null, keepOpen, ...props, ...input });
    return null;
  };
  const show = (answers: unknown, questionIndex = 0) =>
    act(() => {
      const card = <Card answers={answers} questionIndex={questionIndex} />;
      if (renderer) renderer.update(card);
      else renderer = create(card);
    });
  return { keepOpen, show };
}

it("says nothing for a card answered soon after it appears, then at most every two minutes", () => {
  const { keepOpen, show } = openCard();
  show(undefined);
  vi.advanceTimersByTime(minute);
  show({ q1: "yes" });
  expect(keepOpen).not.toHaveBeenCalled();

  // An idle card, redrawn or not, is no work on it.
  vi.advanceTimersByTime(7 * minute);
  const answers = { q1: "yes" };
  show(answers);
  expect(keepOpen).toHaveBeenCalledTimes(1);
  expect(keepOpen).toHaveBeenLastCalledWith(question.requestId);
  vi.advanceTimersByTime(5 * minute);
  show(answers);
  expect(keepOpen).toHaveBeenCalledTimes(1);

  show(answers, 1);
  expect(keepOpen).toHaveBeenCalledTimes(2);
  show({ q1: "yes", q2: "n" }, 1);
  expect(keepOpen).toHaveBeenCalledTimes(2);
});

it("counts opening a chat whose card has waited a while", () => {
  vi.advanceTimersByTime(9 * minute);
  const { keepOpen, show } = openCard();
  show(undefined);
  expect(keepOpen).toHaveBeenCalledTimes(1);
});

it("stays quiet for a card the server never answers by itself", () => {
  vi.advanceTimersByTime(9 * minute);
  const { keepOpen, show } = openCard({
    question: { ...question, questions: [{ ...question.questions[0]!, waitsForUser: true }] },
  });
  show(undefined);
  show({ q1: "yes" });
  expect(keepOpen).not.toHaveBeenCalled();
});
