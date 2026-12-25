// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { Command, CommandInput, CommandItem, CommandList } from "./command";

afterEach(() => vi.unstubAllGlobals());

it("tells a screen reader that the search field has a list open below it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations ??= () => [];
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <Command items={["Settings"]}>
          <CommandInput aria-label="Search commands" />
          <CommandList>
            <CommandItem value="Settings">Settings</CommandItem>
          </CommandList>
        </Command>,
      ),
    );
    const field = container.querySelector('[role="combobox"]')!;
    expect(field.getAttribute("aria-expanded")).toBe("true");
    const list = document.getElementById(field.getAttribute("aria-controls") ?? "");
    expect(list?.textContent).toBe("Settings");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
