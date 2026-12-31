// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, SideChatId, ThreadId, type SideChatState } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  calls: [] as Array<{ input: { messageId: string } }>,
  resolve: null as ((result: unknown) => void) | null,
  subscribeCalls: 0,
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: {
    sideChatState: () => {
      harness.subscribeCalls += 1;
      return stateAtom;
    },
    openSideChat: "open",
  },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => (target: { input: { messageId: string } }) =>
    new Promise((resolve) => {
      harness.calls.push(target);
      harness.resolve = resolve;
    }),
}));
vi.mock("../ChatMarkdown", () => ({ default: () => null }));

import { useComposerDraftStore } from "../../composerDraftStore";
import { forgetUnsentTextsOfChat } from "../../lib/forgetUnsentTexts";
import { keptTextTarget } from "../../hooks/useKeptText";
import { sideChatPromptAbout } from "./sideChat.logic";
import { useSideChat } from "./SideChatPanel";

const threadRef = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
let stateAtom: Atom.Writable<AsyncResult.AsyncResult<SideChatState | null>>;
let registry: AtomRegistry.AtomRegistry;
let root: Root | null;
let current: ReturnType<typeof useSideChat>;
const complete: SideChatState = {
  sideChatId: SideChatId.make("side"),
  threadId: threadRef.threadId,
  kind: "btw",
  status: "idle",
  error: null,
  messages: [
    { id: "question", role: "user", text: "question", status: "complete", activities: [] },
    {
      id: "answer",
      role: "assistant",
      text: "complete answer",
      status: "complete",
      activities: [],
    },
  ],
};
function Probe({ enabled = true }: { readonly enabled?: boolean }) {
  const result = useSideChat(threadRef, enabled);
  useEffect(() => {
    current = result;
  }, [result]);
  return null;
}
function mount(enabled = true) {
  root = createRoot(document.createElement("div"));
  act(() =>
    root!.render(
      <RegistryContext.Provider value={registry}>
        <Probe enabled={enabled} />
      </RegistryContext.Provider>,
    ),
  );
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.calls = [];
  harness.resolve = null;
  harness.subscribeCalls = 0;
  registry = AtomRegistry.make();
  stateAtom = Atom.make<AsyncResult.AsyncResult<SideChatState | null>>(AsyncResult.success(null));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  registry.dispose();
  forgetUnsentTextsOfChat(threadRef);
});

it("recovers a live exchange after reload without opening it", () => {
  registry.set(stateAtom, AsyncResult.success(complete));
  mount();
  expect(current.session?.opened).toEqual(complete);
  expect(current.isOpen).toBe(false);
  expect(current.busy).toBe(false);
  act(() => current.setOpen(true));
  expect(current.isOpen).toBe(true);
  expect(current.session?.opened).toEqual(complete);
  act(() => current.setOpen(false));
  act(() => root!.unmount());
  mount();
  expect(current.session?.opened).toEqual(complete);
  expect(harness.calls).toHaveLength(0);
});

it("never brings a closed side chat back, and starts fresh from the control", () => {
  registry.set(stateAtom, AsyncResult.success({ ...complete, status: "closed" }));
  mount();
  act(() => current.setOpen(true));
  expect(current.isOpen).toBe(true);
  expect(current.session).toBeNull();
  act(() => {
    void current.open({
      environmentId: threadRef.environmentId,
      threadRef,
      kind: "btw",
      prompt: "another question",
    });
  });
  expect(current.isOpen).toBe(true);
  expect(current.busy).toBe(true);
  expect(current.session?.question).toBe("another question");
});

it("opens when a question is sent and closes the popover on request", () => {
  mount();
  expect(current.isOpen).toBe(false);
  act(() => {
    void current.open({
      environmentId: threadRef.environmentId,
      threadRef,
      kind: "btw",
      prompt: "question",
    });
  });
  expect(current.isOpen).toBe(true);
  act(() => current.setOpen(false));
  expect(current.isOpen).toBe(false);
  // The question is still in flight, so it stays for the next opening.
  expect(current.session?.question).toBe("question");
});

it("lets recovered snapshots win over a lost open acknowledgement and never resurrects an expired optimistic state", async () => {
  mount();
  let opening: Promise<void>;
  act(() => {
    opening = current.open({
      environmentId: threadRef.environmentId,
      threadRef,
      kind: "btw",
      prompt: "question",
    });
  });
  const accepted: SideChatState = {
    ...complete,
    messages: [
      { ...complete.messages[0]!, id: harness.calls[0]!.input.messageId },
      complete.messages[1]!,
    ],
  };
  act(() => registry.set(stateAtom, AsyncResult.success(accepted)));
  expect(current.session?.opened).toEqual(accepted);
  await act(async () => {
    harness.resolve!(AsyncResult.failure(Cause.die(new Error("socket closed"))));
    await opening!;
  });
  expect(current.session?.opened).toEqual(accepted);
  expect(current.session?.error).toBeNull();
  act(() => registry.set(stateAtom, AsyncResult.success(null)));
  expect(current.session).toBeNull();
});

it("opens ready for a question about selected text and forgets the text when closed", () => {
  mount();
  act(() => current.askAbout("selected words"));
  expect(current.isOpen).toBe(true);
  expect(current.quote).toBe("selected words");
  act(() => current.setOpen(false));
  expect(current.quote).toBeNull();
});

it("releases an interrupted opening without an echo and retries the same question id", async () => {
  mount();
  const input = {
    environmentId: threadRef.environmentId,
    threadRef,
    kind: "btw" as const,
    prompt: "question",
  };
  act(() => {
    void current.open(input);
  });
  expect(current.busy).toBe(true);
  await act(async () => harness.resolve!(AsyncResult.failure(Cause.interrupt())));
  expect(current.busy).toBe(false);
  expect(current.session?.error).toMatch(/connection closed/i);
  act(() => {
    void current.open(input);
  });
  expect(harness.calls[1]?.input.messageId).toBe(harness.calls[0]?.input.messageId);
  await act(async () => harness.resolve!(AsyncResult.success(complete)));
  expect(current.busy).toBe(false);
});

it("puts a first question that did not go out back in its box, with what it was about", async () => {
  const box = () =>
    useComposerDraftStore.getState().getComposerDraft(keptTextTarget(`side-chat:${threadKey}`))
      ?.prompt ?? "";
  const threadKey = scopedThreadKey(threadRef);
  mount();
  const input = {
    environmentId: threadRef.environmentId,
    threadRef,
    kind: "btw" as const,
    prompt: sideChatPromptAbout("two\nlines", "What does this mean?"),
  };
  act(() => {
    void current.open(input);
  });
  await act(async () => harness.resolve!(AsyncResult.failure(Cause.interrupt())));
  expect(box()).toBe("What does this mean?");
  expect(current.quote).toBe("two\nlines");
  expect(sideChatPromptAbout(current.quote, box())).toBe(input.prompt);

  // Only the answer was lost: the question is there, so the box is free for the next one.
  act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...complete,
        messages: [
          { ...complete.messages[0]!, id: harness.calls[0]!.input.messageId, text: input.prompt },
        ],
      }),
    ),
  );
  expect(box()).toBe("");
  expect(current.quote).toBeNull();
});

it("keeps a new selection through a failed opening and its late confirmation", async () => {
  mount();
  act(() => {
    void current.open({
      environmentId: threadRef.environmentId,
      threadRef,
      kind: "btw",
      prompt: sideChatPromptAbout("first passage", "Why?"),
    });
  });
  act(() => current.askAbout("next passage"));
  await act(async () => harness.resolve!(AsyncResult.failure(Cause.interrupt())));
  expect(current.quote).toBe("next passage");
  act(() =>
    registry.set(
      stateAtom,
      AsyncResult.success({
        ...complete,
        messages: [{ ...complete.messages[0]!, id: harness.calls[0]!.input.messageId }],
      }),
    ),
  );
  expect(current.quote).toBe("next passage");
});

it("does not subscribe to sideChat.subscribe when disabled", () => {
  registry.set(stateAtom, AsyncResult.success(complete));
  mount(false);
  expect(harness.subscribeCalls).toBe(0);
  expect(current.session).toBeNull();
});

it.each(["dismissed", "remounted"])(
  "keeps an unanswered first question's id when %s before retry",
  async (mode) => {
    mount();
    const input = {
      environmentId: threadRef.environmentId,
      threadRef,
      kind: "btw" as const,
      prompt: "Can you count the flowers?",
    };
    act(() => {
      void current.open(input);
    });
    await act(async () => harness.resolve!(AsyncResult.failure(Cause.interrupt())));
    act(() => current.setOpen(false));
    if (mode === "remounted") {
      act(() => root!.unmount());
      mount();
    }
    act(() => current.setOpen(true));
    expect(current.session).toBeNull();
    act(() => {
      void current.open(input);
    });
    expect(harness.calls[1]?.input.messageId).toBe(harness.calls[0]?.input.messageId);
    await act(async () => harness.resolve!(AsyncResult.success(complete)));
  },
);

it.each(["answered", "superseded", "deleted"] as const)(
  "does not restore a side question from an earlier visit once it was %s",
  async (outcome) => {
    mount();
    const ask = (prompt: string) =>
      current.open({
        environmentId: threadRef.environmentId,
        threadRef,
        kind: "btw",
        prompt,
      });
    act(() => {
      void ask("Earlier");
    });
    const first = harness.resolve!;
    act(() => root!.unmount());
    root = null;
    if (outcome === "deleted") {
      forgetUnsentTextsOfChat(threadRef);
    } else {
      mount();
      if (outcome === "answered") {
        act(() =>
          registry.set(
            stateAtom,
            AsyncResult.success({
              ...complete,
              messages: [{ ...complete.messages[0]!, id: harness.calls[0]!.input.messageId }],
            }),
          ),
        );
      } else {
        act(() => {
          void ask("Later");
        });
        await act(async () => harness.resolve!(AsyncResult.success(complete)));
      }
    }
    await act(async () => first(AsyncResult.failure(Cause.interrupt())));
    const box = keptTextTarget(`side-chat:${scopedThreadKey(threadRef)}`);
    expect(useComposerDraftStore.getState().getComposerDraft(box)?.prompt ?? "").toBe("");
  },
);

it.each(["reopened", "retyped"] as const)(
  "a late answer clears only the restored side question (%s)",
  async (mode) => {
    mount();
    act(() => {
      void current.open({
        environmentId: threadRef.environmentId,
        threadRef,
        kind: "btw",
        prompt: "Why?",
      });
    });
    await act(async () => harness.resolve!(AsyncResult.failure(Cause.interrupt())));
    const box = keptTextTarget(`side-chat:${scopedThreadKey(threadRef)}`);
    const store = useComposerDraftStore.getState();
    expect(store.getComposerDraft(box)?.prompt).toBe("Why?");
    if (mode === "reopened") {
      act(() => root!.unmount());
      mount();
    } else {
      store.setPrompt(box, "");
      store.setPrompt(box, "Why?");
    }
    act(() =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...complete,
          messages: [{ ...complete.messages[0]!, id: harness.calls[0]!.input.messageId }],
        }),
      ),
    );
    expect(store.getComposerDraft(box)?.prompt ?? "").toBe(mode === "reopened" ? "" : "Why?");
  },
);
