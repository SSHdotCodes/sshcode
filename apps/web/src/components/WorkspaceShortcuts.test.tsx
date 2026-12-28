// @vitest-environment jsdom

import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  registerConfirmDialogHost,
  requestConfirmDialog,
  respondToConfirmDialog,
  resetConfirmDialogForTests,
} from "../confirmDialog";
import { useCommandPalettePopupMount } from "../commandPaletteBus";
import { NavigationHistoryShortcuts } from "./NavigationHistoryShortcuts";
import { WorkspaceShortcuts } from "./WorkspaceShortcuts";

const state = vi.hoisted(() => ({
  pathname: "/settings/general",
  start: vi.fn(),
  local: vi.fn(),
  undo: vi.fn(() => true),
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: ({ select }: { select: (location: typeof state) => boolean }) => select(state),
  useNavigate: () => vi.fn(),
  useParams: () => null,
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    routeThreadRef: null,
    handleNewThread: state.local,
    defaultProjectRef: { environmentId: "computer", projectId: "project" },
  }),
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    newChatScratchEnvironmentId: (id: string) => id,
    startScratchThread: state.start,
  }),
}));
vi.mock("../hooks/showThreadUndoNotice", () => ({ undoLatestThreadAction: state.undo }));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "computer" }));
vi.mock("../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../state/session", () => ({ useEnvironmentScope: () => false }));
vi.mock("../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "mod+y", command: "chat.new", when: "previewFocus && rightPanelOpen" },
        { key: "mod+n", command: "chat.newLocal", when: "usagePageOpen" },
      ]),
    ),
  };
});

let root: Root;
let field: HTMLInputElement;
beforeEach(() => {
  vi.clearAllMocks();
  state.pathname = "/settings/general";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  root = createRoot(document.createElement("div"));
  field = document.body.appendChild(document.createElement("input"));
  field.focus();
});
afterEach(() => {
  act(() => root.unmount());
  field.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function press(key: string, init?: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", {
    key,
    metaKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  document.activeElement!.dispatchEvent(event);
  return event.defaultPrevented;
}

it("starts one chat from Settings, leaving capture, composing and text undo alone", () => {
  state.pathname = "/settings/general";
  act(() => root.render(<WorkspaceShortcuts />));
  field.setAttribute("data-keybinding-capture", "");
  expect(press("n")).toBe(false);
  field.removeAttribute("data-keybinding-capture");
  expect(press("n", { isComposing: true })).toBe(false);
  expect(press("n")).toBe(true);
  expect(press("n", { repeat: true })).toBe(true);
  expect(state.start).toHaveBeenCalledExactlyOnceWith("computer");
  expect(press("z")).toBe(false);
  expect(state.undo).not.toHaveBeenCalled();
  field.blur();
  expect(press("z")).toBe(true);
  expect(state.undo).toHaveBeenCalledOnce();
});

it("honors a Usage-only override and keeps the other new-chat shortcut", () => {
  state.pathname = "/usage";
  act(() => root.render(<WorkspaceShortcuts />));
  expect(press("n")).toBe(true);
  expect(state.local).toHaveBeenCalledExactlyOnceWith({
    environmentId: "computer",
    projectId: "project",
  });
  expect(state.start).not.toHaveBeenCalled();
  expect(press("O", { shiftKey: true })).toBe(true);
  expect(state.start).toHaveBeenCalledExactlyOnceWith("computer");
});

it("honors a page-only new chat binding and leaves back and forward inside the browser tab", () => {
  const goBack = vi.fn();
  const goForward = vi.fn();
  const appBack = vi.spyOn(window.history, "back").mockImplementation(() => {});
  const page = document.body.appendChild(document.createElement("webview"));
  page.dataset.previewTab = "tab";
  page.tabIndex = 0;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { preview: { goBack, goForward }, onMenuAction: () => () => {} },
  });
  try {
    act(() =>
      root.render(
        <>
          <WorkspaceShortcuts />
          <NavigationHistoryShortcuts />
        </>,
      ),
    );
    expect(press("y")).toBe(false);
    page.focus();
    expect(press("y")).toBe(true);
    expect(state.start).toHaveBeenCalledExactlyOnceWith("computer");
    expect(press("[")).toBe(true);
    expect(press("]")).toBe(true);
    expect(goBack).toHaveBeenCalledExactlyOnceWith("tab");
    expect(goForward).toHaveBeenCalledExactlyOnceWith("tab");
    expect(appBack).not.toHaveBeenCalled();
    field.focus();
    expect(press("[")).toBe(true);
    expect(appBack).toHaveBeenCalledOnce();
  } finally {
    page.remove();
    Reflect.deleteProperty(window, "desktopBridge");
  }
});

it("starts a new chat over the palette but never through an unanswered question", async () => {
  function Palette() {
    useCommandPalettePopupMount();
    return null;
  }
  const unregister = registerConfirmDialogHost();
  try {
    act(() =>
      root.render(
        <>
          <WorkspaceShortcuts />
          <Palette />
        </>,
      ),
    );
    const answer = requestConfirmDialog("Discard edits?");
    press("n");
    expect(state.start).not.toHaveBeenCalled();
    respondToConfirmDialog(false);
    expect(await answer).toBe(false);
    resetConfirmDialogForTests();
    expect(press("n")).toBe(true);
    expect(state.start).toHaveBeenCalledExactlyOnceWith("computer");
  } finally {
    unregister();
    resetConfirmDialogForTests();
  }
});

it("reaches New chat in a picker that keeps typed keys to itself", () => {
  act(() => root.render(<WorkspaceShortcuts />));
  field.setAttribute("role", "dialog");
  field.addEventListener("keydown", (event) => event.stopPropagation());
  expect(press("n", { metaKey: false })).toBe(false);
  expect(state.start).not.toHaveBeenCalled();
  expect(press("n")).toBe(true);
  expect(state.start).toHaveBeenCalledExactlyOnceWith("computer");
});
