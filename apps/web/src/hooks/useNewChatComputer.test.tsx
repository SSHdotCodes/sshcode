// @vitest-environment jsdom
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  beginFirstScreen,
  markFirstScreen,
  resolveRememberedNewChatComputer,
  useLateNewChatComputer,
  useNewChatComputerPreference,
} from "./useNewChatComputer";

it("shares the explicit computer across entry points and keeps it when another chat opens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mac = EnvironmentId.make("mac");
  const tower = EnvironmentId.make("tower");
  const container = document.createElement("div");
  const root = createRoot(container);
  function EntryPoint({
    current,
    connected = true,
  }: {
    current: EnvironmentId;
    connected?: boolean;
  }) {
    const [remembered, remember] = useNewChatComputerPreference();
    const preferred = resolveRememberedNewChatComputer(remembered, [
      { environmentId: mac, connection: { phase: "connected" } },
      { environmentId: tower, connection: { phase: connected ? "connected" : "offline" } },
    ]);
    return (
      <>
        <button type="button" onClick={() => remember(tower)}>
          Choose Tower
        </button>
        <output>{preferred ?? current}</output>
      </>
    );
  }
  const renderedComputer = () => container.querySelector("output")?.textContent;
  try {
    await act(() => root.render(<EntryPoint key="draft" current={mac} />));
    expect(renderedComputer()).toBe(mac);
    await act(() => container.querySelector("button")?.click());
    expect(renderedComputer()).toBe(tower);

    await act(() => root.render(<EntryPoint key="next-chat" current={mac} />));
    expect(renderedComputer()).toBe(tower);
    await act(() => root.render(<EntryPoint key="next-chat" current={mac} connected={false} />));
    expect(renderedComputer()).toBe(mac);
    await act(() => root.render(<EntryPoint key="next-chat" current={mac} />));
    expect(renderedComputer()).toBe(tower);
  } finally {
    await act(() => root.unmount());
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

const press = (type: string) => () => window.dispatchEvent(new Event(type));
it.each<[string, () => void, boolean]>([
  ["nothing was pressed", () => {}, true],
  ["a key was pressed", press("keydown"), false],
  ["the mouse was pressed", press("pointerdown"), false],
  ["a file was dropped", press("drop"), false],
  ["something was pasted", press("paste"), false],
  [
    "words were dictated",
    () => useComposerDraftStore.getState().setPrompt(DraftId.make("home"), "Look at the build"),
    false,
  ],
  [
    "a model was chosen",
    () =>
      useComposerDraftStore
        .getState()
        .setModelSelection(
          DraftId.make("home"),
          { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          { explicit: true },
        ),
    false,
  ],
])(
  "the first screen's chat follows a computer that answers late: %s",
  async (_, meanwhile, moves) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const tower = EnvironmentId.make("tower");
    const home = DraftId.make("home");
    const move = vi.fn();
    const root = createRoot(document.createElement("div"));
    function Chat({ draft, computer }: { draft: DraftId; computer: EnvironmentId | null }) {
      useLateNewChatComputer(draft, computer, move);
      return null;
    }
    try {
      // A chat opened from anywhere but the first screen stays where it is.
      await act(() => root.render(<Chat draft={home} computer={tower} />));
      expect(move).not.toHaveBeenCalled();
      await act(() => root.render(<Chat draft={home} computer={null} />));
      markFirstScreen(home);
      meanwhile();
      await act(() => root.render(<Chat draft={home} computer={tower} />));
      expect(move.mock.calls).toEqual(moves ? [[tower]] : []);
    } finally {
      press("keydown")();
      await act(() => root.unmount());
      useComposerDraftStore.getState().clearComposerContent(home);
      useComposerDraftStore.getState().clearDraftThread(home);
      vi.unstubAllGlobals();
    }
  },
);

it("moves only the first screen's own draft, at most once, and never to a resting computer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mac = EnvironmentId.make("mac");
  const tower = EnvironmentId.make("tower");
  const home = DraftId.make("home");
  const other = DraftId.make("other");
  const move = vi.fn();
  const root = createRoot(document.createElement("div"));
  function Chat({ draft, computer }: { draft: DraftId; computer: EnvironmentId | null }) {
    useLateNewChatComputer(draft, computer, move);
    return null;
  }
  try {
    expect(
      resolveRememberedNewChatComputer(tower, [
        { environmentId: tower, connection: { phase: "connected", resting: true } },
      ]),
    ).toBeNull();

    // Scoped to the draft opened on the first screen, not another draft.
    markFirstScreen(home);
    await act(() => root.render(<Chat draft={other} computer={tower} />));
    expect(move).not.toHaveBeenCalled();

    // Moves once when Tower answers, then ignores a later change from another window.
    await act(() => root.render(<Chat draft={home} computer={tower} />));
    expect(move.mock.calls).toEqual([[tower]]);
    await act(() => root.render(<Chat draft={home} computer={mac} />));
    expect(move.mock.calls).toEqual([[tower]]);

    // A key pressed while the first screen is still opening its draft cancels the late move.
    const token = beginFirstScreen();
    press("keydown")();
    markFirstScreen(home, token);
    await act(() => root.render(<Chat draft={home} computer={null} />));
    await act(() => root.render(<Chat draft={home} computer={tower} />));
    expect(move.mock.calls).toEqual([[tower]]);

    // Still moves if the draft mounted before handleNewThread's promise resolved.
    const lateToken = beginFirstScreen();
    await act(() => root.render(<Chat draft={other} computer={tower} />));
    expect(move.mock.calls).toEqual([[tower]]);
    await act(() => markFirstScreen(other, lateToken));
    expect(move.mock.calls).toEqual([[tower], [tower]]);
  } finally {
    press("keydown")();
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
