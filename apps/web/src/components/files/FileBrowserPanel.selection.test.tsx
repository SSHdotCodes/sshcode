// @vitest-environment jsdom
import type { FileTree as FileTreeModel } from "@pierre/trees";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  model: null as unknown,
  directory: {
    entries: [
      { path: "src", kind: "directory" },
      { path: "a.ts", kind: "file" },
      { path: "b.ts", kind: "file" },
    ],
    ready: true,
    error: null as string | null,
    isPending: false,
    loadingDirectories: new Set<string>(),
    load: async () => {},
    refresh: () => {},
    revalidate: () => {},
  },
}));
vi.mock("@pierre/trees/react", async (original) => ({
  ...(await original<object>()),
  FileTree: ({ model }: { model: unknown }) => {
    mocks.model = model;
    return null;
  },
}));
vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => mocks.directory }));
vi.mock("~/state/queries", () => ({
  useProjectPathSearch: () => ({ entries: [], isPending: false, error: null, refresh: () => {} }),
}));
vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/composerHandleContext", () => ({ useComposerHandleContext: () => null }));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenu: () => ({}) }));

import FileBrowserPanel from "./FileBrowserPanel";

const model = () => mocks.model as FileTreeModel;
const onOpenFile = vi.fn();
let root: Root;
let host: HTMLElement;
const show = (selectedPath: string | null, revealId = 0) =>
  act(async () =>
    root.render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("local")}
        threadId={ThreadId.make("thread")}
        cwd="/repo"
        projectName="Project"
        selectedPath={selectedPath}
        selectedPathRevealId={revealId}
        onOpenFile={onOpenFile}
        workspaceMutationId={null}
      />,
    ),
  );
/** What the tree does with a click on a row. */
const click = async (path: string) => {
  onOpenFile.mockClear();
  await act(async () => {
    for (const other of model().getSelectedPaths()) {
      if (other !== path) model().getItem(other)!.deselect();
    }
    model().getItem(path)!.select();
  });
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  root = createRoot(host);
  await show(null);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("stops announcing loading after the first read fails and recovers when access returns", async () => {
  const directory = mocks.directory;
  try {
    directory.ready = false;
    await show(null);
    expect(host.textContent).toContain("Loading files…");
    directory.error = "Could not open folder.";
    await show(null);
    expect(host.textContent).toContain("Could not open folder. Click to try again.");
    expect(host.textContent).not.toContain("Loading files…");
    expect(host.textContent).not.toContain("No files yet");
    directory.error = null;
    directory.ready = true;
    await show(null);
    expect(host.textContent).not.toContain("Could not open folder.");
    await click("a.ts");
    expect(onOpenFile).toHaveBeenCalledWith("a.ts");
  } finally {
    directory.error = null;
    directory.ready = true;
  }
});

it("opens a file again after the panel went on to something the list has no row for", async () => {
  await click("a.ts");
  expect(onOpenFile).toHaveBeenCalledWith("a.ts");
  await show("a.ts");

  // The Files tab beside it.
  await show(null);
  expect(model().getSelectedPaths()).toEqual([]);
  await click("a.ts");
  expect(onOpenFile).toHaveBeenCalledWith("a.ts");
  await show("a.ts");

  // A link in the chat to a file that is not there.
  await show("gone.ts");
  expect(model().getSelectedPaths()).toEqual([]);
  await click("a.ts");
  expect(onOpenFile).toHaveBeenCalledWith("a.ts");
});

it("opens nothing by itself when several rows were marked", async () => {
  await click("a.ts");
  await show("a.ts");
  await act(async () => model().getItem("b.ts")!.select());
  expect(onOpenFile).toHaveBeenLastCalledWith("b.ts");
  await show("b.ts");
  onOpenFile.mockClear();
  await show(null);
  expect(model().getSelectedPaths()).toEqual([]);
  expect(onOpenFile).not.toHaveBeenCalled();
});

it("leaves a marked folder alone", async () => {
  await act(async () => model().getItem("src/")!.select());
  await show(null);
  expect(model().getSelectedPaths()).toEqual(["src/"]);
});

it("still has its search after a look at another tab, until another file is asked for", async () => {
  const searchBox = () => host.querySelector("input")!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchBox(),
        value,
      );
      searchBox().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const anotherTab = () => act(async () => root.render(null));

  await type("a.t");
  await anotherTab();
  await show(null);
  expect(searchBox().value).toBe("a.t");
  expect(model().getSearchMatchingPaths()).toEqual(["a.ts"]);

  // With the found file open beside the list.
  await click("a.ts");
  await show("a.ts");
  await anotherTab();
  await show("a.ts");
  expect(searchBox().value).toBe("a.t");
  expect(model().getSearchMatchingPaths()).toEqual(["a.ts"]);
  expect(model().getSelectedPaths()).toEqual(["a.ts"]);

  // A link in the chat, while the list was away.
  await anotherTab();
  await show("b.ts", 1);
  expect(searchBox().value).toBe("");
  expect(model().getSelectedPaths()).toEqual(["b.ts"]);

  // An emptied box stays empty.
  await type("a.t");
  await type("");
  await anotherTab();
  await show("b.ts", 1);
  expect(searchBox().value).toBe("");
});
