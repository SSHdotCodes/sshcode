// @vitest-environment jsdom
import { act, useEffect, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { showContextMenuFallback } from "../../contextMenuFallback";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./menu";
import { Sidebar, SidebarContent, SidebarProvider, useSidebar } from "./sidebar";

function watchWidth(narrow: boolean) {
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (media: string) => ({
    get matches() {
      return narrow;
    },
    media,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  }));
  return (next: boolean) =>
    act(() => {
      narrow = next;
      for (const listener of listeners) listener();
    });
}

describe("Sidebar offcanvas inertness", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        media: "",
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("marks collapsed offcanvas sidebar inert and aria-hidden unless peeking", () => {
    const renderSidebar = (open: boolean, peeking = false) => {
      act(() => {
        root.render(
          <SidebarProvider open={open}>
            <Sidebar collapsible="offcanvas" data-peek={peeking ? "true" : undefined}>
              <SidebarContent>
                <button type="button">Hidden chat</button>
              </SidebarContent>
            </Sidebar>
          </SidebarProvider>,
        );
      });
    };

    renderSidebar(false, false);
    const container = host.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
    expect(container).not.toBeNull();
    expect(container?.hasAttribute("inert")).toBe(true);
    expect(container?.getAttribute("aria-hidden")).toBe("true");

    // Hover peek makes the collapsed offcanvas sidebar interactive again.
    renderSidebar(false, true);
    expect(container?.hasAttribute("inert")).toBe(false);
    expect(container?.getAttribute("aria-hidden")).toBeNull();

    // Expanding restores normal interactivity and screen-reader visibility.
    renderSidebar(true, false);
    expect(container?.hasAttribute("inert")).toBe(false);
    expect(container?.getAttribute("aria-hidden")).toBeNull();
  });

  it("does not reopen the narrow sidebar over the page after the window was widened", () => {
    const resize = watchWidth(true);
    let sidebar!: ReturnType<typeof useSidebar>;
    const Probe = () => {
      const value = useSidebar();
      useLayoutEffect(() => {
        sidebar = value;
      }, [value]);
      return null;
    };
    act(() =>
      root.render(
        <SidebarProvider>
          <Probe />
        </SidebarProvider>,
      ),
    );
    act(() => sidebar.setOpenMobile(true));
    expect(sidebar.openMobile).toBe(true);

    resize(false);
    expect(sidebar.isMobile).toBe(false);
    resize(true);
    expect(sidebar.isMobile).toBe(true);
    expect(sidebar.openMobile).toBe(false);
  });

  it("keeps the sidebar search under the keyboard while resizing both ways", async () => {
    const resize = watchWidth(false);
    await act(async () =>
      root.render(
        <SidebarProvider>
          <Sidebar>
            <input type="search" aria-label="Search settings" />
          </Sidebar>
          <button type="button">Content</button>
        </SidebarProvider>,
      ),
    );
    const search = host.querySelector("input")!;
    search.value = "appearance";
    search.focus();
    search.setSelectionRange(1, 5, "backward");
    for (const narrow of [true, false, true, false]) {
      await resize(narrow);
      expect(document.activeElement === search).toBe(true);
      expect(search.closest("[hidden],[inert]")).toBeNull();
      expect(search.value.slice(search.selectionStart!, search.selectionEnd!)).toBe("ppea");
      expect(search.selectionDirection).toBe("backward");
    }
    const content = host.querySelector("button")!;
    content.focus();
    await resize(true);
    expect(document.activeElement === content).toBe(true);
    expect(document.querySelector('[data-mobile="true"][data-open]')).toBeNull();
    await resize(false);
    expect(host.querySelector("input")?.value).toBe("appearance");
    expect(document.activeElement === content).toBe(true);
  });

  it("does not take focus from a menu that is already open in the sidebar", async () => {
    const resize = watchWidth(false);
    await act(async () =>
      root.render(
        <SidebarProvider>
          <Sidebar>
            <Menu defaultOpen>
              <MenuTrigger>Recent searches</MenuTrigger>
              <MenuPopup>
                <MenuItem>Appearance</MenuItem>
              </MenuPopup>
            </Menu>
          </Sidebar>
        </SidebarProvider>,
      ),
    );
    const item = document.querySelector<HTMLElement>('[role="menuitem"]')!;
    await act(async () => item.focus());
    expect(document.activeElement === item).toBe(true);
    await resize(true);
    expect(document.activeElement === item).toBe(true);
    await resize(false);
    expect(document.activeElement === item).toBe(true);
  });

  it("leaves Tab, arrow keys and landmarks of a wide window's sidebar alone", async () => {
    const windowKeys = vi.fn();
    const listen = (event: KeyboardEvent) => windowKeys(event.key);
    window.addEventListener("keydown", listen);
    await act(async () =>
      root.render(
        <SidebarProvider>
          <Sidebar role="navigation" aria-label="Chats">
            <button type="button">Chat</button>
          </Sidebar>
          <textarea aria-label="Message" />
        </SidebarProvider>,
      ),
    );
    const chat = host.querySelector("button")!;
    const message = host.querySelector("textarea")!;
    // Leaving the sidebar must not take its rows out of the Tab order.
    await act(async () => chat.focus());
    await act(async () => message.focus());
    expect(chat.tabIndex).toBe(0);
    await act(async () => chat.focus());
    for (const key of ["ArrowDown", "Home"]) {
      await act(async () => {
        chat.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    }
    window.removeEventListener("keydown", listen);
    expect(windowKeys.mock.calls.flat()).toEqual(["ArrowDown", "Home"]);
    expect(
      [...document.querySelectorAll("[role]")]
        .map((element) => element.getAttribute("role"))
        .filter((role) => role !== "presentation"),
    ).toEqual(["navigation"]);
  });

  it("opens a sidebar's dialog over the whole window, and its menus over the narrow sheet", async () => {
    const resize = watchWidth(false);
    await act(async () =>
      root.render(
        <SidebarProvider>
          <Sidebar>
            <input aria-label="Search" />
            <Menu>
              <MenuTrigger>More</MenuTrigger>
              <MenuPopup>
                <MenuItem>Rename</MenuItem>
              </MenuPopup>
            </Menu>
          </Sidebar>
        </SidebarProvider>,
      ),
    );
    const open = async () => {
      await act(async () => host.querySelector<HTMLElement>('[data-slot="menu-trigger"]')!.click());
      return document.querySelector<HTMLElement>('[data-slot="menu-popup"]')!;
    };
    // Inside the page, window controls that come later would sit on top of it.
    expect(host.contains(await open())).toBe(false);
    await act(async () => document.querySelector<HTMLElement>('[role="menuitem"]')!.click());
    host.querySelector("input")!.focus();
    await resize(true);
    expect(host.querySelector('[data-mobile="true"][data-open]')).not.toBeNull();
    const popup = await open();
    expect(popup.closest('[aria-hidden="true"],[inert]')).toBeNull();
  });

  it("closes only the row menu with Escape, not the narrow sidebar behind it", async () => {
    watchWidth(true);
    let sidebar!: ReturnType<typeof useSidebar>;
    const Probe = () => {
      const value = useSidebar();
      useEffect(() => {
        sidebar = value;
      });
      return null;
    };
    await act(async () =>
      root.render(
        <SidebarProvider>
          <Sidebar>
            <button type="button">Chat</button>
          </Sidebar>
          <Probe />
        </SidebarProvider>,
      ),
    );
    await act(async () => sidebar.setOpenMobile(true));
    const escape = () =>
      act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
    host.querySelector("button")!.focus();
    const choice = showContextMenuFallback([{ id: "rename", label: "Rename" }]);
    await escape();
    expect(await choice).toBeNull();
    expect(sidebar.openMobile).toBe(true);
    await escape();
    expect(sidebar.openMobile).toBe(false);
  });

  it("keeps icon-collapsible sidebars interactive when collapsed", () => {
    act(() => {
      root.render(
        <SidebarProvider open={false}>
          <Sidebar collapsible="icon">
            <SidebarContent>
              <button type="button">Icon button</button>
            </SidebarContent>
          </Sidebar>
        </SidebarProvider>,
      );
    });

    const container = host.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
    expect(container?.hasAttribute("inert")).toBe(false);
    expect(container?.getAttribute("aria-hidden")).toBeNull();
  });
});
