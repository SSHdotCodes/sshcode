// @vitest-environment jsdom
import { act, createRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useSidebarChatTabSelection } from "./useSidebarChatTabSelection";
import { SidebarChatTabs } from "./SidebarChatTabs";

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { chatListTabsEnabledAtom: Atom.make<boolean | null>(true) };
});
import { chatListTabsEnabledAtom } from "../../state/server";

vi.mock("../ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => render,
  TooltipPopup: () => null,
}));
vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => false,
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
vi.mock("~/lib/observeResize", () => ({ observeResize: () => () => {} }));

afterEach(() => vi.restoreAllMocks());

it("navigates tabs with a roving tab stop and opens actions from the keyboard", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const menu = vi.fn();
  const tabs = ["one", "two"].map((name) => ({
    key: name,
    name,
    threadKeys: new Set<string>(),
    attention: false,
    working: false,
  }));
  function App() {
    const [selected, select] = useState("");
    return (
      <SidebarChatTabs
        enabled
        ref={createRef()}
        tabs={tabs}
        selected={selected}
        dropTarget={null}
        renaming={null}
        onSelect={select}
        onContextMenu={menu}
        onRename={() => {}}
        onRenameEnd={() => {}}
      />
    );
  }
  await act(() => root.render(<App />));
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(buttons.map((button) => button.textContent)).toEqual(["All", "one", "two"]);
  expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);
  buttons[0]!.focus();
  await act(() =>
    buttons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
  );
  expect(document.activeElement).toBe(buttons[2]);
  expect(buttons.map((button) => button.tabIndex)).toEqual([-1, -1, 0]);
  await act(() =>
    buttons[2]!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }),
    ),
  );
  expect(menu).toHaveBeenCalledWith(tabs[1], expect.any(Object));
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("has no Terminal tab: every tab takes dropped chats and End reaches the last named tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const tabs = [
    {
      key: "mine",
      name: "My chats",
      threadKeys: new Set<string>(),
      attention: false,
      working: false,
    },
  ];
  const props = {
    enabled: true,
    ref: createRef<HTMLDivElement>(),
    tabs,
    selected: "",
    dropTarget: null,
    renaming: null,
    onSelect: vi.fn(),
    onContextMenu: vi.fn(),
    onRename: vi.fn(),
    onRenameEnd: vi.fn(),
  };
  await act(() => root.render(<SidebarChatTabs {...props} />));
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(buttons.map((button) => button.textContent)).toEqual(["All", "My chats"]);
  expect(buttons.every((button) => button.hasAttribute("data-chat-tab-drop"))).toBe(true);
  buttons[0]!.focus();
  await act(() =>
    buttons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
  );
  expect(document.activeElement).toBe(buttons[1]);
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("resets the saved folder and releases Ctrl+Tab when chat list tabs are disabled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const registry = AtomRegistry.make();
  const preference = chatListTabsEnabledAtom as Atom.Writable<boolean | null>;
  const container = document.createElement("div");
  const root = createRoot(container);
  const tabs = [
    { key: "work", name: "Work", threadKeys: new Set<string>(), attention: false, working: false },
  ];
  function App() {
    const { enabled, selected, select } = useSidebarChatTabSelection();
    return (
      <SidebarChatTabs
        ref={null}
        enabled={enabled}
        selected={selected}
        tabs={tabs}
        dropTarget={null}
        renaming={null}
        onSelect={select}
        onRename={() => {}}
        onRenameEnd={() => {}}
        onContextMenu={() => {}}
      />
    );
  }
  try {
    await act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <App />
        </RegistryContext.Provider>,
      ),
    );
    const cycle = () =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, cancelable: true }),
      );
    await act(() => {
      expect(cycle()).toBe(false);
    });
    const active = () => container.querySelector('[aria-selected="true"]')?.textContent;
    expect(active()).toBe("Work");
    await act(() => registry.set(preference, false));
    expect(active()).toBe("All");
    expect(cycle()).toBe(true);
    await act(() => registry.set(preference, true));
    expect(active()).toBe("All");
  } finally {
    await act(() => root.unmount());
    registry.dispose();
    localStorage.removeItem("t3code:sidebar-chat-tab:v1");
    vi.unstubAllGlobals();
  }
});

it("goes on naming a tab when Enter only ends a word in an input method", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const renamed = vi.fn();
  const ended = vi.fn();
  const tab = {
    key: "one",
    name: "one",
    threadKeys: new Set<string>(),
    attention: false,
    working: false,
  };
  await act(() =>
    root.render(
      <SidebarChatTabs
        enabled
        ref={createRef()}
        tabs={[tab]}
        selected=""
        dropTarget={null}
        renaming="one"
        onSelect={() => {}}
        onContextMenu={() => {}}
        onRename={renamed}
        onRenameEnd={ended}
      />,
    ),
  );
  const input = container.querySelector<HTMLInputElement>('[aria-label="Tab name"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "仕事");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = (isComposing: boolean) =>
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }),
      );
    });
  await enter(true);
  expect(ended).not.toHaveBeenCalled();
  await enter(false);
  expect(renamed).toHaveBeenCalledExactlyOnceWith(tab, "仕事");
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("creates a new tab only on confirmation and cancels cleanly on Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const created = vi.fn();
  const cancelled = vi.fn();
  const renderWithDraft = (creatingTabName: string | null) =>
    act(() =>
      root.render(
        <SidebarChatTabs
          enabled
          ref={createRef()}
          tabs={[]}
          selected=""
          dropTarget={null}
          renaming={null}
          creatingTabName={creatingTabName}
          onCreateTab={created}
          onCreateTabCancel={cancelled}
          onSelect={() => {}}
          onContextMenu={() => {}}
          onRename={() => {}}
          onRenameEnd={() => {}}
        />,
      ),
    );
  await renderWithDraft("Pinned chat #1");
  const input = container.querySelector<HTMLInputElement>('[aria-label="Tab name"]');
  expect(input?.value).toBe("Pinned chat #1");
  // Escape cancels without creating any tab.
  await act(() => {
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(cancelled).toHaveBeenCalledOnce();
  expect(created).not.toHaveBeenCalled();

  // Re-opening and confirming submits the final name directly.
  await renderWithDraft(null);
  await renderWithDraft("Pinned chat #1");
  const second = container.querySelector<HTMLInputElement>('[aria-label="Tab name"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      second,
      "Old Favorites",
    );
    second.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => {
    second.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(created).toHaveBeenCalledExactlyOnceWith("Old Favorites");
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
