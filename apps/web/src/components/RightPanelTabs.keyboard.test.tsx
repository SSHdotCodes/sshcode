// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";

import { RightPanelTabs } from "./RightPanelTabs";
import { Popover, PopoverPopup } from "./ui/popover";

vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/browser/browserDefaults", () => ({ useBrowserDefaults: () => ({ profiles: [] }) }));

let root: Root;
let container: HTMLDivElement;
const addFiles = vi.fn();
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

async function renderPanel(overrides: Partial<ComponentProps<typeof RightPanelTabs>> = {}) {
  await act(() =>
    root.render(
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

  it("keeps the keyboard in the panel when something opens from it", async () => {
    await renderPanel();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Open in this panel");
    await renderPanel({ surfaces: [filesTab], activeSurfaceId: "files" });
    expect(document.activeElement?.hasAttribute("data-right-panel-surface-content")).toBe(true);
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
