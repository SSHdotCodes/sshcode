// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Sidebar, SidebarContent, SidebarProvider, useSidebar } from "./sidebar";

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
    let narrow = true;
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", (media: string) => ({
      get matches() {
        return narrow;
      },
      media,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }));
    let sidebar!: ReturnType<typeof useSidebar>;
    const Probe = () => {
      const value = useSidebar();
      useLayoutEffect(() => {
        sidebar = value;
      }, [value]);
      return null;
    };
    const resize = (next: boolean) =>
      act(() => {
        narrow = next;
        for (const listener of listeners) listener();
      });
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
