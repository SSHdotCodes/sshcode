// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useParams: ({ select }: { select: (params: object) => unknown }) =>
    select({ environmentId: "mac", threadId: "chat" }),
  useRouteContext: () => ({ signedIn: true }),
  useRouter: () => ({}),
}));
const { start, openMain } = vi.hoisted(() => ({ start: vi.fn(), openMain: vi.fn() }));
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => start }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readThreadShell: () => ({ environmentId: "mac", projectId: "sandbox" }),
}));
vi.mock("./chatWindows", async (original) => ({
  ...(await original<typeof import("./chatWindows")>()),
  openInMainWindow: openMain,
}));
vi.mock("../components/ThreadRouteView", async () => {
  const { markUnusedComposerUndo } = await import("../keybindings");
  return {
    // Like the real message box: it blocks the browser's own undo also with nothing to undo.
    ThreadRouteView: () => (
      <div data-testid="composer-editor">
        <textarea
          aria-label="Message"
          onKeyDown={(event) => {
            event.preventDefault();
            markUnusedComposerUndo(event.nativeEvent);
          }}
        />
      </div>
    ),
  };
});
const { nothing, childrenOnly } = vi.hoisted(() => ({
  nothing: () => null,
  childrenOnly: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../components/AppDialogHosts", () => ({ AppDialogHosts: nothing }));
vi.mock("../components/AppearanceSync", () => ({ AppearanceSync: nothing }));
vi.mock("../components/CommandPaletteHost", () => ({ CommandPalette: childrenOnly }));
vi.mock("../components/NavigationHistoryShortcuts", () => ({
  NavigationHistoryShortcuts: nothing,
}));
vi.mock("../components/ReopenClosedViewShortcut", () => ({ ReopenClosedViewShortcut: nothing }));
vi.mock("../components/ui/sidebar", () => ({ SidebarProvider: childrenOnly }));
vi.mock("./KeepOnTopToggle", () => ({ KeepOnTopToggle: nothing }));
vi.mock("./popupPresence", () => ({ tellPopupPresence: () => () => {} }));
vi.mock("./sharedMachines", () => ({ followMachines: () => () => {} }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeSync: nothing }));

import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import * as ThreadUndo from "../hooks/threadUndo";
import { announce } from "../lib/announce";
import { ChatWindowShell } from "./ChatWindowShell";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<ChatWindowShell />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("undoes a settle with Ctrl+Z from the message box, as the main window does", async () => {
  const undo = vi.fn(async () => AsyncResult.success(undefined));
  showThreadUndoNotice({
    action: "Settled",
    claim: ThreadUndo.begin("settle", "mac/chat"),
    failureTitle: "Restore failed",
    undo,
  });
  await act(async () => {
    container
      .querySelector("textarea")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
  });
  expect(undo).toHaveBeenCalledTimes(1);
});

it("tells a screen reader what the chat says about itself", async () => {
  await act(async () => announce("Finished"));
  expect(container.querySelector("[aria-live=polite]")?.textContent).toBe("Finished");
});

it("starts a draft in this chat's project only for New chat in project, once per press", async () => {
  const press = (shiftKey: boolean, repeat = false) =>
    act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "n",
          code: "KeyN",
          ctrlKey: true,
          shiftKey,
          repeat,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  await press(true);
  await press(true, true);
  expect(start.mock.calls).toEqual([[{ environmentId: "mac", projectId: "sandbox" }]]);
  expect(openMain).not.toHaveBeenCalled();
  await press(false);
  await press(false, true);
  expect(openMain.mock.calls).toEqual([["/"]]);
});
