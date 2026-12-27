// @vitest-environment jsdom
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { UnsentQueuedEdits } from "./UnsentQueuedEdits";
import type { RecoveredQueuedEdit } from "./recoveredQueuedEdits";

vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => true }));

const draftId = DraftId.make("queued-edit:test");
const entry: RecoveredQueuedEdit = {
  draftId,
  threadKey: "environment:thread",
  threadId: ThreadId.make("thread"),
  runId: RunId.make("run"),
  messageId: MessageId.make("message"),
  originalText: "what I queued",
  existingAttachments: [],
};

let root: Root;
let container: HTMLDivElement;
const onResume = vi.fn();
const onRestore = vi.fn();

const render = (status: string) =>
  act(() =>
    root.render(
      <UnsentQueuedEdits
        entries={[entry]}
        projection={{ runs: [{ id: entry.runId, status }], messages: [] }}
        busy={false}
        onResume={onResume}
        onRestore={onRestore}
        onDiscard={vi.fn()}
      />,
    ),
  );
const type = (prompt: string) =>
  act(() => useComposerDraftStore.getState().setPrompt(draftId, prompt));
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onResume.mockClear();
  onRestore.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useComposerDraftStore.getState().clearComposerContent(draftId);
  vi.unstubAllGlobals();
});

it("shows an edit whose message was sent on a surface the composer dock keeps visible", () => {
  type("what I queued, but better");
  render("completed");
  // The dock above the composer hides everything unless it holds an attached surface.
  const surface = container.querySelector('[data-composer-banner-surface="attached"]');
  expect(surface?.textContent).toContain("Unsent editwhat I queued, but better");
  act(() => button("Restore")!.click());
  expect(onRestore).toHaveBeenCalledWith(entry);
});

it("reopens the edit of a still-queued message instead of copying it into a new one", () => {
  type("what I queued, but better");
  render("queued");
  expect(button("Restore")).toBeUndefined();
  act(() => button("Resume")!.click());
  expect(onResume).toHaveBeenCalledWith(entry);
});

it("keeps a mentioned chat private in an unsent edit even without its record", () => {
  type("Check [Project notes](t3-context://v1/thread/other)");
  render("queued");
  expect(container.textContent).toContain("Check Chat");
  expect(container.textContent).not.toContain("Project notes");
});

it("offers to resume an edit that only added blank spreadsheet cells", () => {
  type("\twhat I queued\t");
  render("queued");
  expect(button("Resume")).toBeDefined();
});

it("offers nothing back when the edit still says what was queued", () => {
  type("what I queued");
  render("completed");
  expect(container.childElementCount).toBe(0);
  type("what I queued, but better");
  expect(button("Restore")).toBeDefined();
});
