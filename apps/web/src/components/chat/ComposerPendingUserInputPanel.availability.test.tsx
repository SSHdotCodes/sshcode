// @vitest-environment jsdom
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Atom } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { PendingUserInputDraftAnswer } from "../../pendingUserInput";
import type { PendingUserInput } from "../../session-logic";

const { notify } = vi.hoisted(() => ({ notify: vi.fn() }));
const pending = Atom.make<{ userInputs: PendingUserInput[] } | null>(null).pipe(Atom.keepAlive);
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { pendingRequestsAtom: () => pending },
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: notify } }));
vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => <p>{text}</p> }));
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("request"),
  createdAt: "2026-10-16T00:00:00.000Z",
  dismissible: true,
  responseCapability: "live",
  questions: [
    {
      id: "approach",
      header: "Approach",
      question: "Which approach?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: false,
    },
  ],
};
let root: Root;
let container: HTMLDivElement;
const onToggleOption = vi.fn();
const onAdvance = vi.fn();
const onDismiss = vi.fn();

function render(
  responseCapability = prompt.responseCapability,
  responding = false,
  id = "request",
  multiSelect = false,
  answers: Record<string, PendingUserInputDraftAnswer> = {},
) {
  act(() =>
    root.render(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[
          {
            ...prompt,
            requestId: RuntimeRequestId.make(id),
            responseCapability,
            questions: [{ ...prompt.questions[0]!, multiSelect }],
          },
        ]}
        cwd="/repo"
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
        respondingRequestIds={responding ? [prompt.requestId] : []}
        answers={answers}
        questionIndex={0}
        onToggleOption={onToggleOption}
        onAdvance={onAdvance}
        onDismiss={onDismiss}
      />,
    ),
  );
}
/** Long enough on screen that a number key is an answer, not the rest of a message. */
const readQuestion = () => act(() => vi.advanceTimersByTime(1_000));
const press = (key: string) =>
  act(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
function option() {
  return Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Incremental"),
  )!;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  appAtomRegistry.set(pending, { userInputs: [prompt] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the shortcut visible to undo a selection and counts choices separately from typed text", () => {
  render("live", false, "request", true, {
    approach: { selectedOptionValues: ["Incremental"], customAnswer: "Start today" },
  });
  expect(container.textContent).toContain("1 of 1 selected");
  expect(option().querySelector("kbd")?.textContent).toBe("1");
  readQuestion();
  press("1");
  expect(onToggleOption).toHaveBeenCalledWith("approach", "Incremental");
  render("live", false, "request", true, {
    approach: { selectedOptionValues: [], customAnswer: "Start today" },
  });
  expect(container.textContent).not.toContain("1 of 1 selected");
  expect(onAdvance).not.toHaveBeenCalled();
});

it("cannot select or advance a question that is no longer resumable", () => {
  render("not_resumable");
  expect(option().disabled).toBe(true);
  act(() => option().click());
  act(() => vi.advanceTimersByTime(200));
  expect(onToggleOption).not.toHaveBeenCalled();
  expect(onAdvance).not.toHaveBeenCalled();
});

it.each(["not_resumable", "responding"] as const)(
  "cancels delayed advance when a question becomes %s",
  (state) => {
    render();
    act(() => option().click());
    expect(onToggleOption).toHaveBeenCalledOnce();
    render(state === "responding" ? "live" : state, state === "responding");
    act(() => vi.advanceTimersByTime(200));
    expect(onAdvance).not.toHaveBeenCalled();
  },
);

it.each(["closed", "open", "unloaded"] as const)(
  "warns about a lost choice only when the question closed before auto-send (%s)",
  (state) => {
    render();
    act(() => option().click());
    act(() => vi.advanceTimersByTime(100));
    if (state !== "open")
      appAtomRegistry.set(pending, state === "closed" ? { userInputs: [] } : null);
    act(() => root.render(null));
    act(() => vi.advanceTimersByTime(200));
    expect(onAdvance).not.toHaveBeenCalled();
    if (state === "closed") {
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "warning", description: "Your answer wasn't sent." }),
      );
    } else {
      expect(notify).not.toHaveBeenCalled();
    }
  },
);

it("does not submit a selected answer while dismissing the question", () => {
  render();
  act(() => option().click());
  act(() => container.querySelector<HTMLElement>("[data-pending-user-input-dismiss]")!.click());
  expect(onDismiss).toHaveBeenCalledWith(prompt.requestId);
  act(() => vi.advanceTimersByTime(200));
  expect(onAdvance).not.toHaveBeenCalled();
});

it.each(["dialog", "alertdialog", "menu", "listbox", "floating"])(
  "leaves number keys inside a %s to that surface",
  (role) => {
    render();
    readQuestion();
    const surface = document.createElement("div");
    if (role === "floating") surface.dataset.chatComposerFloatingLayer = "true";
    else surface.setAttribute("role", role);
    const control = document.createElement("button");
    surface.append(control);
    document.body.append(surface);
    act(() =>
      control.dispatchEvent(
        new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true }),
      ),
    );
    act(() => vi.advanceTimersByTime(200));
    surface.remove();
    expect(onToggleOption).not.toHaveBeenCalled();
    expect(onAdvance).not.toHaveBeenCalled();
  },
);

it.each(["repeat", "isComposing", "keyCode229", "defaultPrevented"])(
  "ignores a %s number-key event",
  (kind) => {
    render();
    readQuestion();
    const event = new KeyboardEvent("keydown", {
      key: "1",
      bubbles: true,
      cancelable: true,
      repeat: kind === "repeat",
      isComposing: kind === "isComposing",
      keyCode: kind === "keyCode229" ? 229 : 49,
    });
    if (kind === "defaultPrevented") event.preventDefault();
    act(() => document.body.dispatchEvent(event));
    act(() => vi.advanceTimersByTime(200));
    expect(onAdvance).not.toHaveBeenCalled();
  },
);

it("still selects a question by number from the transcript", () => {
  render();
  readQuestion();
  press("1");
  act(() => vi.advanceTimersByTime(200));
  expect(onToggleOption).toHaveBeenCalledWith("approach", "Incremental");
  expect(onAdvance).toHaveBeenCalledOnce();
});

it("does not take a digit of the message that was being typed for the answer", () => {
  render();
  for (const key of "xt I want 1 thing and 1 more") {
    press(key);
    act(() => vi.advanceTimersByTime(400));
  }
  expect(onToggleOption).not.toHaveBeenCalled();
  expect(onAdvance).not.toHaveBeenCalled();
  readQuestion();
  press("1");
  expect(onToggleOption).toHaveBeenCalledWith("approach", "Incremental");
});

it.each(["click", "Enter", " "])("cannot dismiss a submitting question with %s", (key) => {
  render("live", true);
  const dismiss = container.querySelector<HTMLElement>("[data-pending-user-input-dismiss]")!;
  act(() => {
    if (key === "click") dismiss.click();
    else
      dismiss.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  expect(onDismiss).not.toHaveBeenCalled();
  expect(
    container.querySelector("[data-pending-user-input-toggle]")!.getAttribute("aria-expanded"),
  ).toBe("true");
});

it("dismisses from a sibling native button without toggling the disclosure", () => {
  render();
  const dismiss = container.querySelector<HTMLButtonElement>("[data-pending-user-input-dismiss]")!;
  expect(dismiss.tagName).toBe("BUTTON");
  expect(dismiss.closest("[data-pending-user-input-toggle]")).toBeNull();
  act(() => dismiss.click());
  expect(onDismiss).toHaveBeenCalledExactlyOnceWith(prompt.requestId);
  expect(
    container.querySelector("[data-pending-user-input-toggle]")!.getAttribute("aria-expanded"),
  ).toBe("true");
});

const choose = (detail: number) =>
  act(() => {
    option().dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });

it("counts rapid checks and unchecks on the same multiple choice question", () => {
  render("live", false, "request", true);
  choose(1);
  choose(2);
  choose(3);
  expect(onToggleOption).toHaveBeenCalledTimes(3);
});

it("leaves a multiple choice question untouched by the previous card’s second click", () => {
  render();
  choose(1);
  act(() => vi.advanceTimersByTime(200));
  render("live", false, "next", true);
  choose(2);
  expect(onToggleOption).toHaveBeenCalledOnce();
  choose(1);
  choose(2);
  expect(onToggleOption).toHaveBeenCalledTimes(3);
});

it("leaves the next question unanswered when a double click straddles the cards", () => {
  render();
  choose(1);
  act(() => vi.advanceTimersByTime(200));
  expect(onAdvance).toHaveBeenCalledOnce();
  render("live", false, "next");
  choose(2);
  act(() => vi.advanceTimersByTime(200));
  expect(onAdvance).toHaveBeenCalledOnce();
  choose(1);
  act(() => vi.advanceTimersByTime(200));
  expect(onAdvance).toHaveBeenCalledTimes(2);
});
