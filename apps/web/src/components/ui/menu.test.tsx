// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { closeOpenMenus, Menu, MenuDisabledItem, MenuItem, MenuPopup, MenuTrigger } from "./menu";

describe("Menu navigation lifecycle", () => {
  let renderer: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
    await act(() => {
      renderer.render(
        <Menu defaultOpen>
          <MenuTrigger>Open</MenuTrigger>
          <MenuPopup>
            <MenuItem>Item</MenuItem>
            <MenuDisabledItem reason="Nothing to commit.">Commit</MenuDisabledItem>
          </MenuPopup>
        </Menu>,
      );
    });
  });

  afterEach(async () => {
    await act(() => renderer.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("an item that cannot be used is still an item of the menu, and says why", () => {
    const menu = document.querySelector('[role="menu"]')!;
    const commit = [...menu.querySelectorAll('[role="menuitem"]')][1]!;
    expect(commit.textContent).toBe("Commit");
    expect(commit.getAttribute("aria-disabled")).toBe("true");
    expect(commit.getAttribute("aria-description")).toBe("Nothing to commit.");
    // A button around it would take it out of the menu, and out of reach of the arrow keys.
    expect(commit.closest('[role="button"], button')).toBeNull();
  });

  it("closes when the app navigates programmatically", async () => {
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    await act(() => closeOpenMenus());

    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("only asks an open sidebar menu to close on navigation", async () => {
    const changes: boolean[] = [];
    const show = (open: boolean) =>
      act(() => {
        renderer.render(
          <Menu key="snooze" open={open} onOpenChange={(next) => changes.push(next)}>
            <MenuTrigger>Snooze</MenuTrigger>
            <MenuPopup>
              <MenuItem>Tomorrow</MenuItem>
            </MenuPopup>
          </Menu>,
        );
      });
    await show(false);
    await act(() => closeOpenMenus());
    expect(changes).toEqual([]);
    await show(true);
    await act(() => closeOpenMenus());
    expect(changes).toEqual([false]);
    await show(false);
    await act(() => closeOpenMenus());
    expect(changes).toEqual([false]);
  });
});
