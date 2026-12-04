// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: "ios" },
}));
vi.mock("../lib/atomic-file", () => ({
  writeFileAtomically: vi.fn(async () => {}),
}));
vi.mock("./thread-outbox", () => ({
  flushThreadOutbox: vi.fn(async () => {}),
  threadOutboxManager: { subscribe: () => () => {} },
}));

import { appAtomRegistry } from "./atom-registry";
import {
  composerDraftsAtom,
  resetComposerDraftsLoadState,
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
