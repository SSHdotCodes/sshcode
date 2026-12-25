// @vitest-environment jsdom

import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { PendingUserInput } from "../../session-logic";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { SplitChatPaneContext } from "./SplitChatPaneContext";

vi.mock("../ChatMarkdown", () => ({ default: () => null }));

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

it("lets shadow-root editors take digit keys while the question shortcut works outside", () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const host = document.createElement("div");
  const outside = document.createElement("button");
  const shadow = host.attachShadow({ mode: "open" });
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  editor.tabIndex = 0;
  const findHost = document.createElement("div");
  const find = document.createElement("input");
  findHost.attachShadow({ mode: "open" }).append(find);
  shadow.append(editor, findHost);
  document.body.append(container, host, outside);
  const root = createRoot(container);
  const onToggleOption = vi.fn();
  const press = (element: HTMLElement, key: string, at?: number) => {
    element.focus();
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    if (at !== undefined) Object.defineProperty(event, "timeStamp", { value: at });
    act(() => {
      element.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };

  const pressDigit = (element: HTMLElement, at?: number) => press(element, "1", at);

  try {
    act(() =>
      root.render(
        <ComposerPendingUserInputPanel
          pendingUserInputs={[prompt]}
          cwd={undefined}
          threadRef={{
            environmentId: EnvironmentId.make("env"),
            threadId: ThreadId.make("thread"),
          }}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={0}
          onToggleOption={onToggleOption}
          onAdvance={vi.fn()}
          onDismiss={vi.fn()}
        />,
      ),
    );
    act(() => vi.advanceTimersByTime(1_000));
    expect(pressDigit(editor)).toBe(false);
    expect(pressDigit(find)).toBe(false);
    expect(onToggleOption).not.toHaveBeenCalled();

    expect(pressDigit(outside)).toBe(true);
    expect(onToggleOption).toHaveBeenCalledExactlyOnceWith("question", "Incremental");

    // "at 1 pm", typed while a question turned the message box off.
    const now = performance.now() + 5_000;
    press(outside, "t", now);
    press(outside, " ", now + 100);
    expect(pressDigit(outside, now + 200)).toBe(false);
    expect(onToggleOption).toHaveBeenCalledOnce();
    expect(pressDigit(outside, now + 1_200)).toBe(true);
  } finally {
    act(() => root.unmount());
    container.remove();
    host.remove();
    outside.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

/** Two chats side by side that both ask, and what a number pressed on the page answers. */
function askTwice(draw: (cards: { left: ReactNode; right: ReactNode }) => ReactNode) {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const answered: string[] = [];
  const card = (name: string) => (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[{ ...prompt, requestId: RuntimeRequestId.make(`question-${name}`) }]}
      cwd={undefined}
      threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(name) }}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={() => answered.push(name)}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />
  );
  act(() => root.render(draw({ left: card("left"), right: card("right") })));
  return {
    answered,
    press(target: Element | null) {
      const event = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
      Object.defineProperty(event, "timeStamp", { value: performance.now() + 60_000 });
      act(() => {
        target!.dispatchEvent(event);
      });
    },
    end() {
      act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

it("answers the card in the half of a split view that is in use", () => {
  const pane = (focused: boolean) => ({ focused, splitShown: true, dock: null, controls: null });
  const page = askTwice(({ left, right }) => (
    <>
      <SplitChatPaneContext value={pane(false)}>{left}</SplitChatPaneContext>
      <SplitChatPaneContext value={pane(true)}>{right}</SplitChatPaneContext>
    </>
  ));
  try {
    page.press(document.body);
    expect(page.answered).toEqual(["right"]);
  } finally {
    page.end();
  }
});

it("answers the card in the compared chat a number is pressed in", () => {
  const page = askTwice(({ left, right }) => (
    <>
      <section data-comparison-member="left">{left}</section>
      <section data-comparison-member="right">{right}</section>
    </>
  ));
  try {
    page.press(document.querySelector('[data-comparison-member="right"]'));
    expect(page.answered).toEqual(["right"]);
    // On the page itself it could be for either.
    page.press(document.body);
    expect(page.answered).toEqual(["right"]);
    // With one card folded away it can only be for the other.
    act(() =>
      document
        .querySelector('[data-comparison-member="right"]')!
        .querySelector<HTMLElement>("[data-pending-user-input-toggle]")!
        .click(),
    );
    page.press(document.body);
    expect(page.answered).toEqual(["right", "left"]);
  } finally {
    page.end();
  }
});
