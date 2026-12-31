// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, SideChatId, ThreadId, type SideChatState } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ComponentProps, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  calls: [] as Array<{ input: { messageId: string; prompt: string } }>,
  resolve: [] as Array<(result: unknown) => void>,
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: { sideChatState: () => stateAtom, sendSideChat: "send" },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => (target: { input: { messageId: string; prompt: string } }) =>
    new Promise((resolve) => {
      harness.calls.push(target);
      harness.resolve.push(resolve);
    }),
}));
vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => <p>{text}</p> }));
import {
  SideChatControl,
  SideChatPanel,
  type SideChatSession,
  useSideChat,
  useSideChatFollowUp,
} from "./SideChatPanel";
import { Popover } from "../ui/popover";
import { TooltipProvider } from "../ui/tooltip";

const complete: SideChatState = {
  sideChatId: SideChatId.make("side"),
  threadId: ThreadId.make("thread"),
  kind: "btw",
  status: "idle",
  error: null,
  messages: [
    { id: "question", role: "user", text: "question", status: "complete", activities: [] },
  ],
};
const session: SideChatSession = {
  key: "session",
  threadKey: "thread",
  environmentId: EnvironmentId.make("env"),
  threadRef: { environmentId: EnvironmentId.make("env"), threadId: complete.threadId },
  kind: "btw",
  question: "question",
  opened: complete,
  error: null,
};
let registry: AtomRegistry.AtomRegistry;
let stateAtom: Atom.Writable<AsyncResult.AsyncResult<SideChatState | null>>;
let root: Root;
let container: HTMLDivElement;
function Panel(props: Omit<ComponentProps<typeof SideChatPanel>, "followUp">) {
  const followUp = useSideChatFollowUp();
  return <SideChatPanel {...props} followUp={followUp} />;
}

function input() {
  return container.querySelector("input")!;
}
function draft(value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function enter() {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}
function acknowledge(index: number) {
  const call = harness.calls[index]!;
  act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...complete,
        messages: [
          ...complete.messages,
          {
            id: call.input.messageId,
            role: "user",
            text: call.input.prompt,
            status: "complete",
            activities: [],
          },
        ],
      }),
    ),
  );
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.calls = [];
  harness.resolve = [];
  registry = AtomRegistry.make();
  stateAtom = Atom.make<AsyncResult.AsyncResult<SideChatState | null>>(AsyncResult.success(null));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Popover open>
          <Panel
            threadKey="env:thread"
            session={session}
            kind="btw"
            cwd="/repo"
            onStart={() => {}}
          />
        </Popover>
      </RegistryContext.Provider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  registry.dispose();
  vi.unstubAllGlobals();
});

it("counts the time while an answer is on its way", () => {
  expect(container.textContent).not.toContain("Answering");
  const running: SideChatState = { ...complete, status: "running" };
  // A server from before the time was sent shows the word alone.
  act(() => registry.set(stateAtom, AsyncResult.success(running)));
  expect(container.textContent).toMatch(/· Answering(?! ?\d)/);
  act(() =>
    registry.set(stateAtom, AsyncResult.success({ ...running, askedAt: Date.now() - 200_000 })),
  );
  expect(container.textContent).toMatch(/· Answering 3m (19|20|21)s/);
  act(() => registry.set(stateAtom, AsyncResult.success({ ...complete, askedAt: Date.now() })));
  expect(container.textContent).not.toContain("Answering");
});

it("clears a successfully sent draft including surrounding whitespace", async () => {
  draft("  follow up  ");
  act(enter);
  expect(harness.calls[0]!.input.prompt).toBe("follow up");
  await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
  expect(input().value).toBe("");
});

it("clears a whitespace-padded draft when the live snapshot acknowledges it", () => {
  draft("  follow up  ");
  act(enter);
  acknowledge(0);
  expect(input().value).toBe("");
});

it("leaves a retyped follow-up alone when the first attempt is confirmed late", async () => {
  draft("Why?");
  act(enter);
  await act(async () => harness.resolve[0]!(AsyncResult.failure(Cause.interrupt())));
  draft("");
  draft("Why?");
  acknowledge(0);
  expect(input().value).toBe("Why?");
});

it("sends only once for two enter events before React renders", () => {
  draft("follow up");
  act(() => {
    enter();
    enter();
  });
  expect(harness.calls).toHaveLength(1);
});

it("ignores an old RPC completion once the live reply lets the next question send", async () => {
  draft("first");
  act(enter);
  acknowledge(0);
  draft("second");
  act(enter);
  expect(input().disabled).toBe(true);
  await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
  expect(input().disabled).toBe(true);
  await act(async () =>
    harness.resolve[1]!(AsyncResult.failure(Cause.die(new Error("connection lost")))),
  );
  expect(input().value).toBe("second");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("connection lost");
  act(enter);
  expect(harness.calls[2]!.input.messageId).toBe(harness.calls[1]!.input.messageId);
});

it("ignores a cached snapshot belonging to the previous side chat", () => {
  act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...complete,
        sideChatId: SideChatId.make("previous-side"),
        status: "running",
        messages: [
          {
            id: "old-question",
            role: "user",
            text: "Previous question",
            status: "complete",
            activities: [],
          },
        ],
      }),
    ),
  );
  expect(container.textContent).not.toContain("Previous question");
  expect(container.textContent).toContain("question");
  expect(input().disabled).toBe(false);
});

it("lets the user start another question after the side answer fails", () => {
  const start = vi.fn();
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Popover open>
          <Panel threadKey="env:thread" session={session} kind="btw" cwd="/repo" onStart={start} />
        </Popover>
      </RegistryContext.Provider>,
    ),
  );
  act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({ ...complete, status: "failed", error: "The side answer timed out." }),
    ),
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("The side answer timed out.");
  expect(input().disabled).toBe(false);
  draft("try again");
  act(enter);
  expect(start).toHaveBeenCalledWith("try again");
  expect(harness.calls).toHaveLength(0);
});

it("sends a question about selected text with its quote, then drops the quote", async () => {
  const clearQuote = vi.fn();
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Popover open>
          <Panel
            threadKey="env:thread"
            session={session}
            kind="btw"
            cwd="/repo"
            onStart={() => {}}
            quote="the selected part"
            onClearQuote={clearQuote}
          />
        </Popover>
      </RegistryContext.Provider>,
    ),
  );
  expect(container.textContent).toContain("the selected part");
  expect(input().placeholder).toBe("Ask about the selection");
  draft("why?");
  act(enter);
  expect(harness.calls[0]!.input.prompt).toBe(
    "About this part of your answer:\n> the selected part\n\nwhy?",
  );
  expect(clearQuote).not.toHaveBeenCalled();
  await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
  expect(clearQuote).toHaveBeenCalledTimes(1);
});

it("takes a keyboard follow-up in the side chat after a slash command", async () => {
  Element.prototype.getAnimations ??= () => [];
  function Control() {
    const sideChat = useSideChat(session.threadRef);
    return (
      <>
        <textarea
          onKeyDown={(event) => {
            if (event.key === "Enter")
              void sideChat.open({
                threadRef: session.threadRef,
                environmentId: session.environmentId,
                kind: "btw",
                prompt: "Why?",
              });
          }}
        />
        <SideChatControl sideChat={sideChat} kind="btw" cwd="/repo" onStart={() => {}} />
      </>
    );
  }
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <TooltipProvider>
          <Control />
        </TooltipProvider>
      </RegistryContext.Provider>,
    ),
  );
  const main = container.querySelector("textarea")!;
  main.focus();
  await act(async () => {
    main.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Message /btw"]')!;
  expect(box().disabled).toBe(true);
  acknowledge(0);
  expect(box().disabled).toBe(false);
  expect(document.activeElement).toBe(box());
});

it("takes the keyboard back for the next question once the answer arrives", async () => {
  draft("follow up");
  act(enter);
  // Browsers drop focus to the page when a box turns off; jsdom only does when it goes away.
  const focused = document.createElement("textarea");
  document.body.append(focused);
  focused.focus();
  focused.remove();
  expect(document.activeElement).toBe(document.body);
  acknowledge(0);
  await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
  expect(document.activeElement).toBe(input());
});

it("leaves the keyboard where the person moved it while the answer ran", async () => {
  const composer = document.createElement("textarea");
  document.body.append(composer);
  draft("follow up");
  act(enter);
  composer.focus();
  acknowledge(0);
  await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
  expect(document.activeElement).toBe(composer);
  composer.remove();
});

async function dismissPendingFollowUp() {
  Element.prototype.getAnimations ??= () => [];
  act(() => registry.set(stateAtom, AsyncResult.success(complete)));
  let askAbout!: (text: string) => void;
  function Control() {
    const sideChat = useSideChat(session.threadRef);
    useEffect(() => {
      askAbout = sideChat.askAbout;
    }, [sideChat.askAbout]);
    return <SideChatControl sideChat={sideChat} kind="btw" cwd="/repo" onStart={() => {}} />;
  }
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <TooltipProvider>
          <Control />
        </TooltipProvider>
      </RegistryContext.Provider>,
    ),
  );
  const toggle = async () => act(async () => container.querySelector("button")!.click());
  const box = () => document.querySelector<HTMLInputElement>('input[aria-label="Message /btw"]')!;
  const submit = () =>
    act(() => {
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  await toggle();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      box(),
      "How many?",
    );
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  submit();
  await toggle();
  await act(() => vi.waitFor(() => expect(box()).toBeNull()));
  return { toggle, box, submit, askAbout };
}

it.each(["answer", "reply"])(
  "keeps the next question's selection when a previous follow-up gets its %s",
  async (settledBy) => {
    const { askAbout, box, submit } = await dismissPendingFollowUp();
    await act(async () => askAbout("the new passage"));
    expect(box().disabled).toBe(true);
    if (settledBy === "answer")
      await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
    else acknowledge(0);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        box(),
        "Why?",
      );
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    submit();
    expect(harness.calls[1]?.input.prompt).toBe(
      "About this part of your answer:\n> the new passage\n\nWhy?",
    );
  },
);

it.each(["answer", "reply"])(
  "keeps a pending follow-up on its way across closing and reopening, until its %s",
  async (settledBy) => {
    const { toggle, box, submit } = await dismissPendingFollowUp();
    await toggle();
    expect(box().value).toBe("How many?");
    expect(box().disabled).toBe(true);
    submit();
    expect(harness.calls).toHaveLength(1);
    if (settledBy === "answer")
      await act(async () => harness.resolve[0]!(AsyncResult.success(undefined)));
    else acknowledge(0);
    expect(box().value).toBe("");
    expect(box().disabled).toBe(false);
  },
);

it("says that the side chat closed rather than that its last question failed", async () => {
  const { toggle } = await dismissPendingFollowUp();
  await act(async () =>
    harness.resolve[0]!(AsyncResult.failure(Cause.die(new Error("connection lost")))),
  );
  await toggle();
  const error = () => document.querySelector('[role="alert"]')?.textContent;
  expect(error()).toContain("connection lost");
  act(() => registry.set(stateAtom, AsyncResult.success({ ...complete, status: "closed" })));
  expect(error()).toContain("This side chat has closed.");
});

it.each(["while closed", "after reopening"])(
  "shows a follow-up error that arrives %s",
  async (when) => {
    const { toggle, box, submit } = await dismissPendingFollowUp();
    if (when === "after reopening") await toggle();
    await act(async () =>
      harness.resolve[0]!(AsyncResult.failure(Cause.die(new Error("connection lost")))),
    );
    if (when === "while closed") await toggle();
    const error = () => document.querySelector('[role="alert"]')?.textContent;
    expect(error()).toContain("connection lost");
    expect(box().value).toBe("How many?");
    expect(box().disabled).toBe(false);
    submit();
    expect(error()).toBeUndefined();
    expect(harness.calls[1]!.input.messageId).toBe(harness.calls[0]!.input.messageId);
    acknowledge(1);
    expect(box().value).toBe("");
  },
);

it("allows follow-up messages after retrying a failed open with the same session key", async () => {
  const start = vi.fn();
  const failedSession: SideChatSession = {
    ...session,
    key: "retry-key",
    opened: null,
    error: "Temporary outage",
  };
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Popover open>
          <Panel
            threadKey="env:thread"
            session={failedSession}
            kind="btw"
            cwd="/repo"
            onStart={start}
          />
        </Popover>
      </RegistryContext.Provider>,
    ),
  );
  draft("question");
  act(enter);
  expect(start).toHaveBeenCalledWith("question");

  // Retry succeeds reusing the same session key (no remount).
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Popover open>
          <Panel
            threadKey="env:thread"
            session={{ ...failedSession, opened: complete, error: null }}
            kind="btw"
            cwd="/repo"
            onStart={start}
          />
        </Popover>
      </RegistryContext.Provider>,
    ),
  );

  expect(input().disabled).toBe(false);
  draft("follow up after retry");
  act(enter);
  expect(harness.calls).toHaveLength(1);
  expect(harness.calls[0]!.input.prompt).toBe("follow up after retry");
});
