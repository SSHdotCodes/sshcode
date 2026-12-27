// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Sidebar, SidebarContent, SidebarProvider } from "./sidebar";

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
