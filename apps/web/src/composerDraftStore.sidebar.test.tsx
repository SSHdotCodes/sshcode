// @vitest-environment jsdom
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  DraftId,
  type DraftThreadState,
  useComposerDraftStore,
  useThreadHasUnsentDraft,
} from "./composerDraftStore";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
function session(threadId: ThreadId, environmentId = local): DraftThreadState {
  return {
    threadId,
    environmentId,
    projectId: ProjectId.make("project"),
    logicalProjectKey: "project",
    createdAt: "2026-10-01T00:00:00.000Z",
    runtimeMode: "full-access",
    interactionMode: "default",
    envMode: "local",
    branch: null,
    worktreePath: null,
    startFromOrigin: false,
  };
}

afterEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  vi.unstubAllGlobals();
});

it("prefers saved thread content, then the first draft on that computer after moves and removals", () => {
  const id = ThreadId.make("shared");
  const here = scopeThreadRef(local, id);
  const there = scopeThreadRef(remote, id);
  const draft = session(id);
  const other = session(id, remote);
  const store = useComposerDraftStore.getState();
  store.setPrompt(here, "server");
  useComposerDraftStore.setState({ draftThreadsByThreadKey: { a: draft, b: draft, c: other } });
  store.setPrompt(DraftId.make("a"), "first");
  store.setPrompt(DraftId.make("b"), "second");
  expect(store.getComposerDraft(here)?.prompt).toBe("server");
  expect(store.getDraftIdByRef(here)).toBe("a");
  expect(store.getDraftSessionByRef(there)).toBe(other);
  store.setPrompt(here, "");
  expect(store.getComposerDraft(here)?.prompt).toBe("first");
  useComposerDraftStore.setState({ draftThreadsByThreadKey: { a: other, b: draft } });
  expect(store.getComposerDraft(here)?.prompt).toBe("second");
  expect(store.getComposerDraft(there)?.prompt).toBe("first");
  useComposerDraftStore.setState({ draftThreadsByThreadKey: { a: other } });
  expect(store.getDraftIdByRef(here)).toBeNull();
  expect(store.getComposerDraft(here)).toBeNull();
});

function Badge({ thread }: { thread: ScopedThreadRef }) {
  return useThreadHasUnsentDraft(thread) ? "draft" : null;
}

const measure = process.env.SIDEBAR_DRAFT_BENCH === "1";
const cases: [number, number][] = measure
  ? [
      [120, 0],
      [120, 8],
      [120, 64],
      [1000, 8],
      [1000, 64],
    ]
  : [[3, 2]];
it.each(cases)(
  "updates draft markers for %i mounted chats with %i other drafts",
  (count, drafts) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const targets = Array.from({ length: count }, (_, i) =>
      scopeThreadRef(local, ThreadId.make("thread-" + i)),
    );
    const sessions = Object.fromEntries(
      Array.from({ length: drafts }, (_, i) => [
        "draft-" + i,
        session(ThreadId.make("other-" + i)),
      ]),
    );
    useComposerDraftStore.setState({ draftThreadsByThreadKey: sessions });
    const type = (text: string) =>
      act(() => useComposerDraftStore.getState().setPrompt(targets[0]!, text));
    try {
      act(() =>
        root.render(targets.map((thread) => <Badge key={thread.threadId} thread={thread} />)),
      );
      expect(host.textContent).toBe("");
      type("first");
      expect(host.textContent).toBe("draft");
      const times: number[] = [];
      for (let i = 0; i < (measure ? 36 : 2); i++) {
        const start = performance.now();
        type("edit " + i);
        if (i >= 5) times.push(performance.now() - start);
      }
      if (measure) {
        times.sort((a, b) => a - b);
        console.log(JSON.stringify({ count, drafts, p50: times[15], p90: times[27] }));
      }
      expect(host.textContent).toBe("draft");
      type("");
      expect(host.textContent).toBe("");
    } finally {
      act(() => root.unmount());
    }
  },
);
