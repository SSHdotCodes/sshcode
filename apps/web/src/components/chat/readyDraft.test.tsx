// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const openNewThread = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => openNewThread }));
vi.mock("../../lib/idleWork", () => ({ whenIdle: (work: () => void) => work() }));

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { ReadyDraftPreparer, ReadyDraftWarmUp, useReadyDraft } from "./readyDraft";

const projectRef = scopeProjectRef(EnvironmentId.make("mac"), ProjectId.make("project"));
const first = DraftId.make("draft-first");
const second = DraftId.make("draft-second");

let root: Root;
const seen: { ready: DraftId | null; warming: boolean } = { ready: null, warming: false };

function Surface(props: { shown: DraftId | null; chat?: string }) {
  const draft = useReadyDraft(props.shown);
  useEffect(() => {
    seen.ready = draft.readyDraftId;
    seen.warming = draft.cold;
  });
  return (
    <>
      {draft.prepareFor ? (
        <ReadyDraftPreparer
          projectRef={draft.prepareFor}
          shownChatKey={props.chat ?? "chat"}
          onReady={draft.setReadyDraft}
        />
      ) : null}
      {draft.cold ? <ReadyDraftWarmUp onWarm={draft.setWarm} /> : null}
    </>
  );
}

const show = (shown: DraftId | null, chat?: string) =>
  act(() => root.render(<Surface shown={shown} {...(chat ? { chat } : {})} />));

const register = (draftId: DraftId, threadId: string) =>
  useComposerDraftStore.getState().setLogicalProjectDraftThreadId("project", projectRef, draftId, {
    threadId: ThreadId.make(threadId),
  });

const send = (threadId: string) => {
  const ref = scopeThreadRef(projectRef.environmentId, ThreadId.make(threadId));
  act(() => {
    useComposerDraftStore.getState().markDraftThreadPromoting(ref);
    useComposerDraftStore.getState().finalizePromotedDraftThread(ref);
  });
};

describe("the ready new chat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    openNewThread.mockReset();
    register(first, "thread-first");
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => {
    act(() => root.unmount());
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the last new chat while it is empty, and lets go of one with text in it", async () => {
    show(first);
    show(null);
    expect(seen.ready).toBe(first);
    expect(seen.warming).toBe(false);

    act(() => useComposerDraftStore.getState().setPrompt(first, "Half a thought"));
    expect(seen.ready).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(openNewThread).not.toHaveBeenCalled();
  });

  it("prepares the next one for the same project once a sent chat has settled", async () => {
    openNewThread.mockImplementation(async () => {
      register(second, "thread-second");
      return { draftId: second, threadId: ThreadId.make("thread-second") };
    });
    show(first);
    send("thread-first");
    show(null, "thread-first");
    expect(seen.ready).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    show(null, "another chat");
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(openNewThread).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(openNewThread).toHaveBeenCalledExactlyOnceWith(projectRef, { prepareOnly: true });
    expect(seen.ready).toBe(second);

    // It runs unseen for a moment, then rests like any other hidden chat.
    expect(seen.warming).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(seen.warming).toBe(false);
    expect(seen.ready).toBe(second);
  });
});
