// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { RemoteOpenState } from "../../remoteOpen";

const state = vi.hoisted(() => ({
  remote: { mode: "local-exec" } as RemoteOpenState,
  run: vi.fn(),
  openUrl: vi.fn(),
}));
vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("../../state/environments", () => ({ useEnvironment: () => ({ label: "Tower" }) }));
vi.mock("../../remoteOpen", () => ({
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => ["vscode"],
  useRemoteOpenHint: () => [true, () => undefined],
  openRemoteEditorUrl: state.openUrl,
}));
vi.mock("../../keybindings", () => ({
  isOpenFavoriteEditorShortcut: () => true,
  shortcutLabelForCommand: () => "Ctrl+O",
}));

import { OpenInPicker } from "./OpenInPicker";
import { useOpenFavoriteEditorShortcut } from "./OpenInPickerShortcut";
import { SplitChatPaneContext } from "./SplitChatPaneContext";

const environmentId = EnvironmentId.make("computer");

/** What a chat puts on the page for its folder: the key, and the button of its details panel. */
function Chat(props: { readonly folder: string; readonly panel?: boolean }) {
  const editor = {
    environmentId,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    availableEditors: ["cursor", "vscode"] as const,
    openInCwd: props.folder,
  };
  useOpenFavoriteEditorShortcut({ ...editor, enabled: true });
  return props.panel ? <OpenInPicker {...editor} displayMode="panel" /> : null;
}

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.remote = { mode: "local-exec" };
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });
  state.openUrl.mockReset().mockResolvedValue(true);
  localStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const pressKey = () =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", ctrlKey: true }));
  });

it("opens the folder once while the details panel shows its own button", async () => {
  await act(async () => root.render(<Chat folder="/work/one" panel />));
  await pressKey();
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { cwd: "/work/one", editor: "cursor" },
  });
});

it("opens the file beside the chat, and not also the chat's folder", async () => {
  const file = (
    <OpenInPicker
      environmentId={environmentId}
      keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
      availableEditors={["cursor"]}
      openInCwd="/work/one/notes.md"
      isFile
      compact
    />
  );
  const opened = () => state.run.mock.calls.map(([request]) => request.input.cwd);
  const show = (fileOpen: boolean) =>
    act(async () =>
      root.render(
        <>
          <Chat folder="/work/one" />
          {fileOpen ? file : null}
        </>,
      ),
    );
  await show(true);
  await pressKey();
  expect(opened()).toEqual(["/work/one/notes.md"]);
  await show(false);
  await pressKey();
  expect(opened()).toEqual(["/work/one/notes.md", "/work/one"]);
});

it("opens only the folder of the chat in use in split view", async () => {
  const pane = (focused: boolean) => ({ focused, splitShown: true, dock: null, controls: null });
  await act(async () =>
    root.render(
      <>
        <SplitChatPaneContext value={pane(false)}>
          <Chat folder="/work/one" />
        </SplitChatPaneContext>
        <SplitChatPaneContext value={pane(true)}>
          <Chat folder="/work/two" />
        </SplitChatPaneContext>
      </>,
    ),
  );
  await pressKey();
  expect(state.run.mock.calls.map(([request]) => request.input.cwd)).toEqual(["/work/two"]);
});

it("opens a chat of another computer here over SSH, not on that computer", async () => {
  state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "tower" } };
  localStorage.setItem("t3code:last-editor", '"cursor"');
  await act(async () => root.render(<Chat folder="/work/one" />));
  await pressKey();
  expect(state.run).not.toHaveBeenCalled();
  expect(state.openUrl).toHaveBeenCalledExactlyOnceWith(
    "vscode://vscode-remote/ssh-remote+tower/work/one",
  );
  // Cursor stays the choice for the computers that have it.
  expect(localStorage.getItem("t3code:last-editor")).toBe('"cursor"');
});

it("keeps the chosen editor when a computer without it opens another one by the button", async () => {
  state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "tower" } };
  localStorage.setItem("t3code:last-editor", '"cursor"');
  await act(async () => root.render(<Chat folder="/work/one" panel />));
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Open in VS Code"]')!.click(),
  );
  expect(state.openUrl).toHaveBeenCalledOnce();
  expect(localStorage.getItem("t3code:last-editor")).toBe('"cursor"');
});
