// @vitest-environment jsdom
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("../DiffPanel", () => ({ default: () => <p>The diff</p> }));
vi.mock("../files/FilePreviewPanel", () => ({
  default: ({ relativePath }: { relativePath: string | null }) => (
    <p>{relativePath ?? "The files"}</p>
  ),
}));
vi.mock("./InlineDiff", () => ({ InlineDiff: () => <p>The code</p> }));
vi.mock("../ThreadTerminalDrawer", () => ({ default: () => <p>The terminal</p> }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

/** Lets React draw what just arrived. Far shorter than the 300 ms it holds a Suspense fallback. */
async function drawn(text: string) {
  for (let turn = 0; turn < 20 && container.textContent !== text; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  expect(container.textContent).toBe(text);
}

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

it("shows changes as soon as the code arrives on a cold opening", async () => {
  // act skips the time React normally keeps a Suspense fallback on screen.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const { DiffPanel, InlineDiff } = await import("./lazyPanels");
  const inlineProps = {} as Parameters<Panels["InlineDiff"]>[0];
  flushSync(() =>
    root.render(
      <>
        <DiffPanel {...diffProps} />
        <InlineDiff {...inlineProps} />
      </>,
    ),
  );
  expect(container.textContent).toContain("Loading changes…");
  expect(container.textContent).toContain("Loading code…");
  await vi.dynamicImportSettled();
  await drawn("The diffThe code");
});

it("opens the selected file immediately even if the viewer started loading for the file list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const { FilePreviewPanel } = await import("./lazyPanels");
  const fileProps = {} as Parameters<Panels["FilePreviewPanel"]>[0];
  flushSync(() => root.render(<FilePreviewPanel {...fileProps} relativePath={null} />));
  expect(container.textContent).toContain("Loading files…");
  flushSync(() => root.render(<FilePreviewPanel {...fileProps} relativePath="src/main.ts" />));
  expect(container.textContent).toContain("Loading file…");
  await vi.dynamicImportSettled();
  await drawn("src/main.ts");
});
