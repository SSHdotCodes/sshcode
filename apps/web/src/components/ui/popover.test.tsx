// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./popover";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations ??= () => [];
});
afterEach(() => vi.unstubAllGlobals());

const nameOf = (popup: Element) =>
  popup.getAttribute("aria-label") ??
  document.getElementById(popup.getAttribute("aria-labelledby") ?? "")?.textContent;

it.each([
  ["the button that opens it", undefined, null, "Weekly limit"],
  ["its own title", undefined, <PopoverTitle key="title">Resets</PopoverTitle>, "Resets"],
  ["its own label", "Limit details", null, "Limit details"],
] as const)("a popup is called what %s says", async (_, label, title, expected) => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <Popover>
          <PopoverTrigger>Weekly limit</PopoverTrigger>
          <PopoverPopup aria-label={label}>{title}Resets on Monday</PopoverPopup>
        </Popover>,
      );
    });
    await act(async () => container.querySelector("button")!.click());
    expect(nameOf(document.querySelector('[role="dialog"]')!)).toBe(expected);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
