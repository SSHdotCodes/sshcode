// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useBranchMismatchBanner } from "./useBranchMismatchBanner";

it("watches the draft only until the current branch warning has appeared", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const target = DraftId.make("branch-warning");
  const store = useComposerDraftStore.getState();
  const root = createRoot(document.createElement("div"));
  const commits: boolean[] = [];
  function Chat({ mismatch, dismissed }: { mismatch: string | null; dismissed: boolean }) {
    const shown = useBranchMismatchBanner(target, mismatch, dismissed);
    useLayoutEffect(() => {
      commits.push(shown);
    });
    return null;
  }
  const show = (mismatch: string | null, dismissed = false) =>
    act(async () => root.render(<Chat mismatch={mismatch} dismissed={dismissed} />));
  const type = (text: string) => act(async () => store.setPrompt(target, text));

  try {
    await show(null);
    await type("already written");
    expect(commits).toEqual([false]);
    await show("one");
    expect(commits.at(-1)).toBe(true);
    const revealed = commits.length;
    await type("");
    expect(commits).toHaveLength(revealed);

    await show(null);
    await show("one");
    expect(commits.at(-1)).toBe(false);
    await type("typing now");
    expect(commits.at(-1)).toBe(true);
    await show("one", true);
    expect(commits.at(-1)).toBe(false);
    await show("two");
    expect(commits.at(-1)).toBe(true);
  } finally {
    await act(async () => root.unmount());
    store.setPrompt(target, "");
    vi.unstubAllGlobals();
  }
});
