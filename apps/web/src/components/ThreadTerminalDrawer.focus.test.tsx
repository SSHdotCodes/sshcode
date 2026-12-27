// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import ThreadTerminalDrawer, { TerminalActionButton } from "./ThreadTerminalDrawer";

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
  await act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

it("keeps the chosen height when a key asks for more room than a small pane has", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  let paneHeight = 397;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ height: paneHeight }) as DOMRect,
  );
  const saved: number[] = [];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const threadId = ThreadId.make("chat");
  await act(async () =>
    root!.render(
      <div>
        <div>
          <ThreadTerminalDrawer
            threadRef={{ environmentId: EnvironmentId.make("computer"), threadId }}
            threadId={threadId}
            cwd="/repo"
            height={280}
            terminalIds={[]}
            activeTerminalId=""
            terminalGroups={[]}
            activeTerminalGroupId=""
            focusRequestId={0}
            onSplitTerminal={() => {}}
            onSplitTerminalVertical={() => {}}
            onNewTerminal={() => {}}
            onActiveTerminalChange={() => {}}
            onCloseTerminal={() => {}}
            onHeightChange={(height) => saved.push(height)}
            onAddTerminalContext={() => {}}
            keybindings={[]}
          />
        </div>
      </div>,
    ),
  );
  const drawer = container.querySelector<HTMLElement>("[data-thread-terminal-drawer]")!;
  const press = (key: string) =>
    act(async () => {
      container!
        .querySelector('[role="separator"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  const resizePane = (height: number) =>
    act(async () => {
      paneHeight = height;
      window.dispatchEvent(new Event("resize"));
    });
  expect(drawer.style.height).toBe("157px");
  await press("ArrowUp");
  await press("ArrowDown");
  expect(saved).toEqual([]);
  await resizePane(1_000);
  expect(drawer.style.height).toBe("280px");
  // With room to move, the keys still choose a height.
  await press("ArrowUp");
  expect(drawer.style.height).toBe("304px");
  expect(saved).toEqual([304]);
});
