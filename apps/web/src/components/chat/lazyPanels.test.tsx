// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("../DiffPanel", () => ({ default: () => <p>The diff</p> }));
vi.mock("../files/FilePreviewPanel", () => ({ default: () => <p>The files</p> }));
vi.mock("../ThreadTerminalDrawer", () => ({ default: () => <p>The terminal</p> }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Panels = typeof import("./lazyPanels");
const diffProps = {} as Parameters<Panels["DiffPanel"]>[0];

it("opens a panel straight away once the window had a quiet moment", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { DiffPanel, usePreloadedPanels } = await import("./lazyPanels");
  function Surface(props: { open: boolean }) {
    usePreloadedPanels();
    return props.open ? <DiffPanel {...diffProps} /> : null;
  }
  await act(() => root.render(<Surface open={false} />));
  vi.advanceTimersByTime(3_000);
  await vi.dynamicImportSettled();

  // One plain render, with no time to wait for anything.
  act(() => root.render(<Surface open />));
  expect(container.textContent).toBe("The diff");
});

it("says what it is loading when a panel is opened before that", async () => {
  const { DiffPanel } = await import("./lazyPanels");
  act(() => root.render(<DiffPanel {...diffProps} />));
  expect(container.textContent).toContain("Loading changes…");
});
