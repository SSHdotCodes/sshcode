// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { TerminalActionButton } from "./ThreadTerminalDrawer";

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
  await act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

it("leaves the keyboard in the terminal a toolbar button opened", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  const terminal = document.createElement("textarea");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TerminalActionButton
        label="New Terminal"
        className=""
        onClick={() => {
          container!.append(terminal);
          terminal.focus();
        }}
      >
        +
      </TerminalActionButton>,
    ),
  );
  const button = container.querySelector("button")!;
  await act(async () => {
    button.focus();
    button.click();
  });
  // The label's popup mounts and settles its focus over the next frames.
  await act(async () => {
    for (let frame = 0; frame < 3; frame++)
      await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  expect(document.activeElement).toBe(terminal);
});
