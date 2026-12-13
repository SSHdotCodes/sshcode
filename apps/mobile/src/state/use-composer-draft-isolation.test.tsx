// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { ComposerContextId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { act, createElement, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: "ios" },
}));
vi.mock("../lib/uuid", () => ({ uuidv4: vi.fn() }));
vi.mock("../lib/atomic-file", () => ({
  writeFileAtomically: vi.fn(async () => {}),
}));
vi.mock("./thread-outbox", () => ({
  flushThreadOutbox: vi.fn(async () => {}),
  threadOutboxManager: { subscribe: () => () => {} },
}));

import { appAtomRegistry } from "./atom-registry";
import { composerStripAttachments } from "../lib/composerImages";
import {
  composerAttachmentDraftsAtom,
  composerDraftsAtom,
  createComposerDraftContextHistory,
  getComposerDraftSnapshot,
  resetComposerDraftsLoadState,
  setComposerDraftContext,
  setComposerDraftText,
  useComposerDraft,
  useComposerDraftHasText,
} from "./use-composer-drafts";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetComposerDraftsLoadState();
  appAtomRegistry.set(composerDraftsAtom, {});
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("composer draft subscription isolation", () => {
  it("publishes each ordinary edit once when native undo restores the same context", () => {
    const key = "thread";
    const history = createComposerDraftContextHistory();
    const type = (value: string) => {
      const { context } = history.restore(value, getComposerDraftSnapshot(key));
      setComposerDraftText(key, value);
      setComposerDraftContext(key, context);
    };
    type("start");
    let updates = 0;
    const stop = appAtomRegistry.subscribe(composerDraftsAtom, () => updates++);
    const stopUploads = appAtomRegistry.subscribe(composerAttachmentDraftsAtom, () => {});
    try {
      const measure = Boolean(process.env.PHONE_TYPING_BENCH);
      const edits = measure ? 500 : 25;
      for (const otherDrafts of measure ? [0, 10, 100] : [0]) {
        const prefix = "draft";
        appAtomRegistry.set(composerDraftsAtom, {
          [key]: getComposerDraftSnapshot(key),
          ...Object.fromEntries(
            Array.from({ length: otherDrafts }, (_, i) => [
              "other" + i,
              { text: "saved", attachments: [] },
            ]),
          ),
        });
        const durations: number[] = [];
        for (let round = 0; round < (measure ? 12 : 1); round++) {
          updates = 0;
          const start = performance.now();
          for (let i = 0; i < edits; i++) type(prefix + i);
          durations.push(performance.now() - start);
        }
        if (measure) {
          const sorted = durations.slice(1).sort((a, b) => a - b);
          console.log(
            JSON.stringify({ otherDrafts, edits, updates, medianMs: sorted[5], p90Ms: sorted[9] }),
          );
        }
        expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toHaveLength(otherDrafts + 1);
        expect(getComposerDraftSnapshot(key).text).toBe(prefix + (edits - 1));
      }
      expect(updates).toBe(edits);
    } finally {
      stopUploads();
      stop();
      history.dispose();
    }
  });

  it("publishes reordered, replaced and removed records even if the identifiers are unchanged", () => {
    const first = {
      version: 1 as const,
      kind: "skill" as const,
      contextId: ComposerContextId.make("test"),
      name: "test",
      label: "Test",
    };
    const second = { ...first, contextId: ComposerContextId.make("second") };
    const next = { ...first, name: "renamed" };
    const changed = vi.fn();
    const stop = appAtomRegistry.subscribe(composerDraftsAtom, changed);
    try {
      setComposerDraftContext("thread", { version: 1, records: [first, second] });
      setComposerDraftContext("thread", { version: 1, records: [first, second] });
      expect(changed).toHaveBeenCalledTimes(1);
      setComposerDraftContext("thread", { version: 1, records: [second, first] });
      expect(getComposerDraftSnapshot("thread").context?.records).toEqual([second, first]);
      setComposerDraftContext("thread", { version: 1, records: [second, next] });
      expect(getComposerDraftSnapshot("thread").context?.records).toEqual([second, next]);
      setComposerDraftContext("thread", undefined);
      expect(getComposerDraftSnapshot("thread").context).toBeUndefined();
      expect(changed).toHaveBeenCalledTimes(4);
    } finally {
      stop();
    }
  });

  it("wakes the upload worker for file and destination changes only", () => {
    const key = "new-task:example";
    const file = {
      id: "notes",
      type: "file" as const,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: "file:///notes.txt",
    };
    const project = {
      environmentId: EnvironmentId.make("mac"),
      projectId: ProjectId.make("repo"),
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const draft = { text: "", attachments: [file], project };
    const changed = vi.fn();
    expect(appAtomRegistry.get(composerAttachmentDraftsAtom)).toEqual([]);
    const stop = appAtomRegistry.subscribe(composerAttachmentDraftsAtom, changed);
    try {
      setComposerDraftText(key, "first");
      expect(changed).not.toHaveBeenCalled();
      appAtomRegistry.set(composerDraftsAtom, { [key]: draft });
      expect(changed).toHaveBeenCalledTimes(1);
      setComposerDraftText(key, "edited");
      expect(changed).toHaveBeenCalledTimes(1);
      const moved = {
        ...draft,
        project: { ...project, environmentId: EnvironmentId.make("other") },
      };
      appAtomRegistry.set(composerDraftsAtom, { [key]: moved });
      expect(changed).toHaveBeenCalledTimes(2);
      expect(appAtomRegistry.get(composerAttachmentDraftsAtom)[0]?.project).toEqual(moved.project);
      appAtomRegistry.set(composerDraftsAtom, {});
      expect(changed).toHaveBeenCalledTimes(3);
      expect(appAtomRegistry.get(composerAttachmentDraftsAtom)).toEqual([]);
    } finally {
      stop();
    }
  });

  it.each([0, 10, 100])("keeps the strip stable while typing with %i photos", (count) => {
    const photos = Array.from({ length: count }, (_, index) => ({
      type: "image" as const,
      id: String(index),
      mimeType: "image/png" as const,
      name: `photo-${index}.png`,
      sizeBytes: 4,
      previewUri: `file:///photo-${index}.png`,
      fileUri: `file:///photo-${index}.png`,
    }));
    appAtomRegistry.set(composerDraftsAtom, { thread: { text: "x", attachments: photos } });
    const readStrip = vi.fn(composerStripAttachments);
    function Composer() {
      const { text, attachments } = useComposerDraft("thread");
      const strip = useMemo(() => readStrip(attachments), [attachments]);
      return createElement("span", null, strip.length, text);
    }
    act(() =>
      root.render(
        createElement(
          RegistryContext.Provider,
          { value: appAtomRegistry },
          createElement(Composer),
        ),
      ),
    );
    readStrip.mockClear();
    for (let i = 2; i <= 26; i++) {
      act(() => setComposerDraftText("thread", "x".repeat(i)));
    }
    expect(host.textContent).toBe(`${count}${"x".repeat(26)}`);
    expect(readStrip).not.toHaveBeenCalled();
  });

  it("keeps unrelated draft subscribers idle and fires useComposerDraftHasText only on empty/non-empty transitions", () => {
    const onDraftARender = vi.fn();
    const onDraftBRender = vi.fn();
    const onHasTextRender = vi.fn();

    function DraftA() {
      const draft = useComposerDraft("thread-a");
      onDraftARender(draft.text);
      return createElement("span", null, draft.text);
    }
    function DraftB() {
      const draft = useComposerDraft("thread-b");
      onDraftBRender(draft.text);
      return createElement("span", null, draft.text);
    }
    function HasTextA() {
      const hasText = useComposerDraftHasText("thread-a");
      onHasTextRender(hasText);
      return createElement("span", null, hasText ? "1" : "0");
    }

    act(() =>
      root.render(
        createElement(
          RegistryContext.Provider,
          { value: appAtomRegistry },
          createElement(DraftA),
          createElement(DraftB),
          createElement(HasTextA),
        ),
      ),
    );

    expect(onDraftARender).toHaveBeenCalledTimes(1);
    expect(onDraftBRender).toHaveBeenCalledTimes(1);
    expect(onHasTextRender).toHaveBeenCalledTimes(1);
    expect(onHasTextRender).toHaveBeenLastCalledWith(false);

    // Simulate 50 keystrokes typed into thread-a.
    act(() => {
      for (let i = 1; i <= 50; i += 1) {
        setComposerDraftText("thread-a", "x".repeat(i));
      }
    });
    // Flush individual keystrokes one per act (like real native keyboard events).
    onDraftARender.mockClear();
    onDraftBRender.mockClear();
    onHasTextRender.mockClear();
    for (let i = 51; i <= 75; i += 1) {
      act(() => {
        setComposerDraftText("thread-a", "x".repeat(i));
      });
    }

    // DraftB never woke up once across 25 keystrokes in thread-a.
    expect(onDraftBRender).toHaveBeenCalledTimes(0);
    // HasTextA stayed true and never re-rendered across 25 non-empty keystrokes.
    expect(onHasTextRender).toHaveBeenCalledTimes(0);
    // DraftA received every keystroke.
    expect(onDraftARender).toHaveBeenCalledTimes(25);

    // Clearing thread-a transitions HasTextA once (true -> false).
    act(() => {
      setComposerDraftText("thread-a", "");
    });
    expect(onHasTextRender).toHaveBeenCalledTimes(1);
    expect(onHasTextRender).toHaveBeenLastCalledWith(false);
    expect(onDraftBRender).toHaveBeenCalledTimes(0);
  });
});
