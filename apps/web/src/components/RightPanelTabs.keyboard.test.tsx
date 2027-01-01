// @vitest-environment jsdom

import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { deferred } from "../test/deferred";
import { useRightPanelStore, selectThreadRightPanelState } from "../rightPanelStore";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";

import { RightPanelTabs } from "./RightPanelTabs";
import { RightPanelSheet } from "./RightPanelSheet";
import { PreviewChromeRow } from "./preview/PreviewChromeRow";
import { Dialog, DialogPopup, DialogTrigger } from "./ui/dialog";
import { Popover, PopoverPopup } from "./ui/popover";

vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/browser/browserDefaults", () => ({ useBrowserDefaults: () => ({ profiles: [] }) }));
const menu = vi.hoisted(() => vi.fn());
vi.mock("~/localApi", async (load) => ({
  ...(await load<typeof import("../localApi")>()),
  readLocalApi: () => ({ contextMenu: { show: menu } }),
}));

let root: Root;
let container: HTMLDivElement;
const addFiles = vi.fn();
const closePanel = vi.fn();
const noop = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  addFiles.mockClear();
  closePanel.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderPanel(
  overrides: Partial<ComponentProps<typeof RightPanelTabs>> = {},
  inSheet = false,
) {
  const render = (panel: ReactNode) =>
    root.render(
      <RightPanelSheet
        sheet={inSheet}
        open={overrides.open ?? true}
        onClose={closePanel}
        animationDurationMs={0}
      >
        {panel}
      </RightPanelSheet>,
    );
  await act(() =>
    render(
      <RightPanelTabs
        mode="inline"
        open
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
        surfaces={[]}
        environmentId={null}
        activeSurfaceId={null}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        desktopByTabId={{}}
        terminalLabelsById={new Map()}
        onActivate={noop}
        onCloseSurface={noop}
        onCloseOtherSurfaces={noop}
        onCloseSurfacesToRight={noop}
        onCloseAllSurfaces={noop}
        onCopyFilePath={noop}
        onAddBrowser={noop}
        onAddBrowserInProfile={noop}
        onAddTerminal={noop}
        onAddDiff={noop}
        onAddFiles={addFiles}
        onAddPullRequest={noop}
        onAddPullRequests={noop}
        onAddDevice={noop}
        browserAvailable={false}
        terminalAvailable={false}
        diffAvailable={false}
        filesAvailable
        pullRequestAvailable={false}
        pullRequestsAvailable={false}
        deviceAvailable={false}
        {...overrides}
      >
        {overrides.children ?? "content"}
      </RightPanelTabs>,
    ),
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersToNextFrame());
}

async function press(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  await act(() => (document.activeElement ?? document.body).dispatchEvent(event));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersToNextFrame());
  return event;
}

it.each(["close-all", "close-others", "close-to-right", "close"])(
  "does not let a stale %s menu close a new tab or terminal split",
  async (action) => {
    const ref = { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make(action) };
    const store = useRightPanelStore.getState();
    const tabs = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces;
    store.openTerminal(ref, "first");
    store.openBrowser(ref, "second");
    const render = () =>
      renderPanel({
        surfaces: tabs(),
        onCloseAllSurfaces: () => store.closeAllSurfaces(ref),
        onCloseOtherSurfaces: (tab) => store.closeOtherSurfaces(ref, tab.id),
        onCloseSurfacesToRight: (tab) => store.closeSurfacesToRight(ref, tab.id),
        onCloseSurface: (tab) => store.closeSurface(ref, tab.id),
      });
    const openMenu = () =>
      act(async () => {
        container
          .querySelector("[data-active-tab]")!
          .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
    const answer = deferred<string>();
    menu.mockReset().mockReturnValueOnce(answer.promise).mockResolvedValueOnce(action);
    await render();
    await openMenu();
    expect(menu).toHaveBeenCalledOnce();
    if (action === "close") store.splitTerminal(ref, tabs()[0]!.id, "split");
    else store.openBrowser(ref, "new");
    const before = tabs().map((s) => s.id);
    await render();
    await act(async () => answer.resolve(action));
    expect(tabs().map((s) => s.id)).toEqual(before);
    await openMenu();
    expect(tabs().length).toBeLessThan(before.length);
  },
);

it("opens a narrow panel on the current tab without arming a background tab's close button", async () => {
  const close = vi.fn();
  const activate = vi.fn();
  const tabs = ["first", "current"].map((resourceId) => ({
    id: `browser:${resourceId}` as const,
    kind: "preview" as const,
    resourceId,
  }));
  await renderPanel(
    {
      mode: "sheet",
      surfaces: tabs,
      activeSurfaceId: "browser:current",
      onActivate: activate,
      onCloseSurface: close,
    },
    true,
  );
  await act(() => (document.activeElement as HTMLElement).click());
  expect(close).not.toHaveBeenCalled();
  expect(activate).toHaveBeenCalledWith(tabs[1]);
});

describe("right panel new-tab shortcut", () => {
  it.each(["MacIntel", "Win32", "Linux x86_64"])(
    "opens the menu on %s and chooses a tab",
    async (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await renderPanel();
      const event = await press(
        "t",
        platform === "MacIntel" ? { metaKey: true } : { ctrlKey: true },
      );
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[role="menu"]')?.textContent).toContain(
        "Linked pull requests",
      );
      expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
      expect(
        (
          await press("t", {
            metaKey: platform === "MacIntel",
            ctrlKey: platform !== "MacIntel",
            repeat: true,
          })
        ).defaultPrevented,
      ).toBe(true);
      await press("f");
      expect(addFiles).toHaveBeenCalledOnce();
      expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
    },
  );

  it("leaves the shortcut alone while the mounted panel is closed", async () => {
    await renderPanel({ open: false });
    expect((await press("t", { metaKey: true })).defaultPrevented).toBe(false);
    expect((await press("f")).defaultPrevented).toBe(false);
    expect(addFiles).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
  });

  it("hides the add control and leaves the shortcut alone when no surface is available", async () => {
    await renderPanel({ filesAvailable: false });
    expect(container.querySelector('[aria-label="Open another tab"]')).toBeNull();
    expect((await press("t", { metaKey: true })).defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
  });

  it.each(["Win32", "Linux x86_64"])(
    "leaves Ctrl+T for the focused terminal on %s",
    async (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      await renderPanel({
        getShortcutContext: () => ({
          terminalFocus: true,
          terminalOpen: true,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        }),
      });
      const terminal = document.createElement("textarea");
      const onKeyDown = vi.fn();
      terminal.addEventListener("keydown", onKeyDown);
      container.append(terminal);
      await act(() => terminal.focus());
      const event = await press("t", { ctrlKey: true });
      expect(event.defaultPrevented).toBe(false);
      expect(onKeyDown).toHaveBeenCalledWith(event);
      expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
    },
  );

  it("uses a custom binding from a text field and closes on Escape", async () => {
    const input = document.createElement("input");
    await renderPanel({
      keybindings: compileResolvedKeybindingsConfig([{ key: "mod+y", command: "rightPanel.new" }]),
    });
    document.body.append(input);
    input.focus();
    expect((await press("t", { metaKey: true })).defaultPrevented).toBe(false);
    await press("y", { metaKey: true });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await press("Escape");
    expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Open another tab"]'));
    input.remove();
  });

  it("does not open over another popup or during text composition", async () => {
    await renderPanel();
    expect((await press("t", { metaKey: true, isComposing: true })).defaultPrevented).toBe(false);
    const dialog = document.createElement("div");
    dialog.dataset.slot = "dialog-popup";
    dialog.dataset.open = "";
    container.append(dialog);
    expect((await press("t", { metaKey: true })).defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("still opens beside a popup that is closed but stays in the page", async () => {
    const panelWithComposer = (open: boolean) =>
      renderPanel({
        surfaces: [{ id: "files", kind: "files" }],
        activeSurfaceId: "files",
        children: (
          <Popover open={open}>
            <PopoverPopup keepMounted>Pull request composer</PopoverPopup>
          </Popover>
        ),
      });
    await panelWithComposer(true);
    expect((await press("t", { metaKey: true })).defaultPrevented).toBe(false);
    await panelWithComposer(false);
    expect(document.querySelector('[data-slot="popover-popup"]')).not.toBeNull();
    expect((await press("t", { metaKey: true })).defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]:not([data-closed])')).not.toBeNull();
  });

  it("opens a tab by letter beside a popup that is closed but stays in the page", async () => {
    await renderPanel();
    const popup = document.createElement("div");
    popup.dataset.slot = "popover-popup";
    popup.dataset.open = "";
    container.append(popup);
    await press("f");
    expect(addFiles).not.toHaveBeenCalled();
    delete popup.dataset.open;
    popup.dataset.closed = "";
    await press("f");
    expect(addFiles).toHaveBeenCalledOnce();
    // Left open in a chat that is kept but out of sight.
    delete popup.dataset.closed;
    popup.dataset.open = "";
    popup.checkVisibility = () => false;
    await press("f");
    expect(addFiles).toHaveBeenCalledTimes(2);
  });

  it("supports arrow keys with an existing tab in sheet mode and clears the menu on close", async () => {
    const panel = {
      mode: "sheet" as const,
      surfaces: [{ id: "files" as const, kind: "files" as const }],
    };
    await renderPanel(panel);
    await press("t", { metaKey: true });
    await press("ArrowDown");
    await press("ArrowDown");
    await press("ArrowDown");
    expect(document.activeElement?.textContent).toContain("Files");
    await press("Enter");
    expect(addFiles).toHaveBeenCalledOnce();
    await press("t", { metaKey: true });
    await renderPanel({ ...panel, open: false });
    expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
    await renderPanel(panel);
    expect(document.querySelector('[role="menu"]:not([data-closed])')).toBeNull();
  });
});

describe("right panel launcher", () => {
  const filesTab = { id: "files" as const, kind: "files" as const };

  const openBlankTab = (tabId: string, focusUrlNonce?: number) => {
    const preview = {
      id: `browser:${tabId}` as const,
      kind: "preview" as const,
      resourceId: tabId,
    };
    return renderPanel({
      surfaces: [preview],
      activeSurfaceId: preview.id,
      children: (
        <PreviewChromeRow
          url=""
          blankTabId={tabId}
          focusUrlNonce={focusUrlNonce}
          loading={false}
          refreshDisabled
          canGoBack={false}
          canGoForward={false}
          onBack={noop}
          onForward={noop}
          onRefresh={noop}
          onSubmit={() => true}
        />
      ),
    });
  };

  it("focuses a new address from the launcher or add button unless focus moved on", async () => {
    await renderPanel();
    await openBlankTab("first");
    const address = container.querySelector<HTMLInputElement>("[data-preview-url-input]")!;
    expect(document.activeElement).toBe(address);

    const add = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open another tab"]',
    )!;
    await act(() => add.focus());
    await openBlankTab("second");
    expect(document.activeElement).toBe(address);
    const draft = document.body.appendChild(document.createElement("textarea"));
    try {
      await act(() => draft.focus());
      await openBlankTab("third");
      expect(document.activeElement).toBe(draft);
    } finally {
      draft.remove();
    }
  });

  it("can focus the new address before the portaled add menu releases focus", async () => {
    await renderPanel();
    await press("t", { metaKey: true });
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    await openBlankTab("local");
    expect(document.activeElement).toBe(container.querySelector("[data-preview-url-input]"));
  });

  it("selects the address again when the shortcut is used while editing it", async () => {
    await openBlankTab("first", 1);
    const address = container.querySelector<HTMLInputElement>("[data-preview-url-input]")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        address,
        "deli",
      );
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    address.setSelectionRange(4, 4);
    await openBlankTab("first", 2);
    expect(address.value.slice(address.selectionStart!, address.selectionEnd!)).toBe("deli");
  });

  it("keeps the same search, selection and focus as the panel becomes a sheet and back", async () => {
    const render = (sheet: boolean) =>
      renderPanel(
        {
          mode: sheet ? "sheet" : "inline",
          surfaces: [filesTab],
          activeSurfaceId: "files",
          children: <input aria-label="Find file" />,
        },
        sheet,
      );
    await render(false);
    const search = document.querySelector<HTMLInputElement>('[aria-label="Find file"]')!;
    search.value = "src/chat.ts";
    search.focus();
    search.setSelectionRange(4, 8, "backward");
    for (const sheet of [true, false, true]) {
      await render(sheet);
      expect(document.activeElement === search).toBe(true);
      expect(search.closest("[hidden], [inert]")).toBeNull();
      expect(search.value.slice(search.selectionStart!, search.selectionEnd!)).toBe("chat");
      expect(search.selectionDirection).toBe("backward");
    }
  });

  it("stays in the Tab order and lets arrow keys through beside the chat", async () => {
    const composer = document.body.appendChild(document.createElement("textarea"));
    const keys = vi.fn();
    const listen = (event: KeyboardEvent) => keys(event.key);
    window.addEventListener("keydown", listen);
    try {
      await renderPanel({
        surfaces: [filesTab],
        activeSurfaceId: "files",
        children: <input aria-label="Find file" />,
      });
      const search = document.querySelector<HTMLInputElement>('[aria-label="Find file"]')!;
      await act(() => search.focus());
      await act(() => composer.focus());
      expect(search.tabIndex).toBe(0);
      await act(() => search.focus());
      await press("ArrowDown");
      expect(keys).toHaveBeenCalledExactlyOnceWith("ArrowDown");
    } finally {
      window.removeEventListener("keydown", listen);
      composer.remove();
    }
  });

  it("keeps an existing chat dialog above the side panel as it becomes a sheet", async () => {
    const render = async (sheet: boolean) => {
      await act(() =>
        root.render(
          <>
            <Dialog>
              <DialogTrigger>Commit</DialogTrigger>
              <DialogPopup aria-label="Commit changes">
                <textarea aria-label="Commit message" />
              </DialogPopup>
            </Dialog>
            <RightPanelSheet sheet={sheet} open onClose={closePanel} animationDurationMs={0}>
              <button data-right-panel-activate-tab aria-current="true">
                Diff
              </button>
            </RightPanelSheet>
          </>,
        ),
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => vi.advanceTimersToNextFrame());
    };
    await render(false);
    await act(() =>
      document.querySelector<HTMLButtonElement>('[data-slot="dialog-trigger"]')!.click(),
    );
    const message = document.querySelector("textarea")!;
    await act(() => message.focus());
    await render(true);
    expect(document.activeElement === message).toBe(true);
    expect(message.closest('[aria-hidden="true"], [inert]')).toBeNull();
    await press("Escape");
    expect(message.isConnected).toBe(false);
    expect(closePanel).not.toHaveBeenCalled();
    await press("Escape");
    expect(closePanel).toHaveBeenCalledOnce();
  });

  it("does not take focus or Escape from a dialog on a tab when switching layouts", async () => {
    const render = (sheet: boolean) =>
      renderPanel(
        {
          mode: sheet ? "sheet" : "inline",
          surfaces: [filesTab],
          activeSurfaceId: "files",
          children: (
            <Dialog>
              <DialogTrigger>Commit</DialogTrigger>
              <DialogPopup aria-label="Commit changes">
                <textarea aria-label="Commit message" />
              </DialogPopup>
            </Dialog>
          ),
        },
        sheet,
      );
    await render(false);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-slot="dialog-trigger"]')!.click(),
    );
    const message = document.querySelector("textarea")!;
    await act(async () => message.focus());
    await render(true);
    expect(document.activeElement === message).toBe(true);
    expect(message.closest('[aria-hidden="true"], [inert]')).toBeNull();
    await press("Escape");
    expect(message.isConnected).toBe(false);
    expect(closePanel).not.toHaveBeenCalled();
    await press("Escape");
    expect(closePanel).toHaveBeenCalledOnce();
  });

  it("returns the keyboard to where it entered a closing panel, unless the user moved on", async () => {
    const composer = document.body.appendChild(document.createElement("textarea"));
    const other = document.body.appendChild(document.createElement("input"));
    try {
      composer.focus();
      await renderPanel();
      const files = {
        surfaces: [filesTab],
        activeSurfaceId: "files",
        children: <input aria-label="Find file" />,
      };
      await renderPanel(files);
      const search = container.querySelector<HTMLInputElement>('[aria-label="Find file"]')!;
      search.focus();
      await renderPanel({ ...files, open: false });
      expect(document.activeElement).toBe(composer);
      expect(search.closest("[inert]")).not.toBeNull();

      await renderPanel(files);
      search.focus();
      other.focus();
      await renderPanel({ ...files, open: false });
      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
      composer.remove();
    }
  });

  it("moves keyboard focus with the arrows, including after tabbing onto a row", async () => {
    await renderPanel({ terminalAvailable: true, deviceAvailable: true });
    const row = (label: string) =>
      [...container.querySelectorAll<HTMLElement>('button, [role="button"]')].find((button) =>
        button.textContent?.startsWith(label),
      )!;
    await press("ArrowDown");
    expect(document.activeElement).toBe(row("Terminal"));
    await press("ArrowUp");
    expect(document.activeElement).toBe(row("Device"));
    act(() => row("Files").focus());
    await press("ArrowRight");
    expect(document.activeElement).toBe(row("Device"));
    await press("ArrowLeft");
    expect(document.activeElement).toBe(row("Files"));
    // Native Enter clicks the focused button.
    act(() => (document.activeElement as HTMLButtonElement).click());
    expect(addFiles).toHaveBeenCalledOnce();
  });

  it("keeps the keyboard in the panel when something opens from it", async () => {
    await renderPanel();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Open in this panel");
    await renderPanel({ surfaces: [filesTab], activeSurfaceId: "files" });
    expect(document.activeElement?.hasAttribute("data-right-panel-surface-content")).toBe(true);
    const titleId = document.activeElement?.getAttribute("aria-labelledby");
    expect(document.getElementById(titleId ?? "")?.textContent).toBe("Files");
    expect(document.activeElement?.textContent).toBe("content");
  });

  it("leaves the keyboard where it is when it is outside the launcher", async () => {
    await renderPanel();
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    await renderPanel({ surfaces: [filesTab], activeSurfaceId: "files" });
    expect(document.activeElement).toBe(composer);
    composer.remove();
  });
});

it("goes on renaming a device tab after Enter picks a Japanese conversion", async () => {
  const device = { id: "device:1" as const, kind: "device" as const, title: "Phone" };
  const rename = vi.fn();
  await renderPanel({
    surfaces: [device],
    activeSurfaceId: device.id,
    onRenameDevice: rename,
  });
  const tab = container.querySelector<HTMLElement>("[data-right-panel-activate-tab]")!;
  await act(() => tab.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  const field = container.querySelector<HTMLInputElement>('[aria-label="Device tab name"]')!;
  field.value = "テスト";
  await press("Enter", { isComposing: true });
  expect(rename).not.toHaveBeenCalled();
  await press("Enter");
  expect(rename).toHaveBeenCalledExactlyOnceWith(device.id, "テスト");
});

it("marks only the tab an agent is recording and restores its title on stop", async () => {
  const tabs = ["left", "right"].map((resourceId) => ({
    id: `browser:${resourceId}` as const,
    kind: "preview" as const,
    resourceId,
  }));
  const page = (tabId: string, agentRecording: boolean) => ({
    tabId,
    threadId: "thread",
    navStatus: { _tag: "Idle" as const },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00Z",
    agentRecording,
  });
  const render = (recording: boolean) =>
    renderPanel({
      surfaces: tabs,
      activeSurfaceId: "browser:left",
      previewSessions: { left: page("left", false), right: page("right", recording) },
    });
  const titles = () =>
    [...container.querySelectorAll("[data-right-panel-activate-tab]")].map(
      (button) => button.textContent,
    );
  await render(true);
  expect(titles()).toEqual(["Browser", "Recording · Browser"]);
  await render(false);
  expect(titles()).toEqual(["Browser", "Browser"]);
});

it("keeps the active tab visible as page titles arrive unless the user scrolled away", async () => {
  const observers = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observers.set(target, this.callback);
      }
      unobserve(target: Element) {
        observers.delete(target);
      }
      disconnect() {
        observers.clear();
      }
    },
  );
  const tabs = ["a", "b", "c", "d"].map((resourceId) => ({
    id: `browser:${resourceId}` as const,
    kind: "preview" as const,
    resourceId,
  }));
  await renderPanel({ surfaces: tabs, activeSurfaceId: "browser:d" });
  const viewport = container.querySelector<HTMLElement>(
    '[data-right-panel-tab-list] [data-slot="scroll-area-viewport"]',
  )!;
  const content = viewport.firstElementChild!;
  const tab = container.querySelector<HTMLElement>('[data-active-tab="true"]')!;
  let width = 400;
  Object.defineProperties(viewport, {
    clientWidth: { value: 300 },
    scrollWidth: { get: () => width },
  });
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, 300, 32);
  tab.getBoundingClientRect = () => new DOMRect(width - 120 - viewport.scrollLeft, 0, 100, 32);
  tab.scrollIntoView = () => {
    viewport.scrollLeft = width - 320;
  };
  const resize = async (next: number) => {
    width = next;
    const entry = { target: content, contentRect: new DOMRect(0, 0, width, 32) };
    await act(async () =>
      observers.get(content)!([entry as ResizeObserverEntry], {} as ResizeObserver),
    );
  };
  await resize(400);
  expect(viewport.scrollLeft).toBe(80);
  await resize(620);
  expect(tab.getBoundingClientRect().right).toBeLessThanOrEqual(300);
  viewport.scrollLeft = 0;
  await act(() => viewport.dispatchEvent(new Event("scroll")));
  await resize(660);
  expect(viewport.scrollLeft).toBe(0);
});

it("shows the folder of files that share a name, also in what closes them", async () => {
  const file = (relativePath: string) => ({
    id: `file:${relativePath}` as const,
    kind: "file" as const,
    relativePath,
    revealLine: null,
    revealRequestId: 0,
  });
  await renderPanel({
    surfaces: [file("web/src/index.ts"), file("server/src/index.ts"), file("src/main.ts")],
    activeSurfaceId: "file:src/main.ts",
  });
  const tabs = [...container.querySelectorAll("[data-right-panel-activate-tab]")];
  expect(tabs.map((tab) => tab.textContent)).toEqual([
    "index.tsweb/src",
    "index.tsserver/src",
    "main.ts",
  ]);
  expect(
    [...container.querySelectorAll('[aria-label^="Close "]')].map((button) =>
      button.getAttribute("aria-label"),
    ),
  ).toEqual(["Close index.ts in web/src", "Close index.ts in server/src", "Close main.ts"]);
});
