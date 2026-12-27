// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { SidebarProvider } from "../ui/sidebar";
import { SidebarThreadHeader } from "./SidebarThreadHeader";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("starts a search from a click anywhere on the search field, also beside its text", async () => {
  const clear = vi.fn();
  await act(async () =>
    root.render(
      <SidebarProvider>
        <SidebarThreadHeader
          onNewThread={() => {}}
          newThreadShortcutLabel={null}
          searchInputRef={createRef()}
          searchQuery="login"
          onSearchQueryChange={() => {}}
          onSearchKeyDown={() => {}}
          isSearching
          searchResultCount={0}
          activeSearchResultIndex={0}
          onClearSearch={clear}
          showSearchHistory={false}
        />
      </SidebarProvider>,
    ),
  );
  const input = container.querySelector("input")!;
  const press = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
  await press(container.querySelector("svg")!);
  expect(document.activeElement).toBe(input);

  // Its own button keeps its click, and so does the text field, which places the caret itself.
  input.blur();
  await press(container.querySelector("[aria-label='Clear chat search']")!);
  await press(input);
  expect(document.activeElement).not.toBe(input);
});
