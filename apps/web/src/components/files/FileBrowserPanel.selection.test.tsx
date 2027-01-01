// @vitest-environment jsdom
import type { FileTree as FileTreeModel } from "@pierre/trees";
import { type ContextMenuItem, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, Activity } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  model: null as unknown,
  search: {
    isPending: false,
    entries: [] as Array<{ path: string; kind: "file" }>,
  },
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
  useProjectPathSearch: ({ query }: { query: string }) => ({
    ...mocks.search,
    isSuccess: !mocks.search.isPending,
    searchedQuery: query,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/composerHandleContext", () => ({ useComposerHandleContext: () => null }));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenu: () => ({}) }));

import { readExpandedDirectories } from "./fileTreeExpansion";
import FileBrowserPanel from "./FileBrowserPanel";
import * as changes from "./projectEntryChanges";

const model = () => mocks.model as FileTreeModel;
const onOpenFile = vi.fn();
let root: Root;
let host: HTMLElement;
const show = (selectedPath: string | null, revealId = 0, chat: "visible" | "hidden" = "visible") =>
  act(async () =>
    root.render(
      <Activity mode={chat}>
        <FileBrowserPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          cwd="/repo"
          projectName="Project"
          selectedPath={selectedPath}
          selectedPathRevealId={revealId}
          onOpenFile={onOpenFile}
          workspaceMutationId={null}
        />
      </Activity>,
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
    model().getItem(path)!.focus();
    // The tree's click handler closes the built-in search after moving focus.
    if (model().isSearchOpen()) model().closeSearch();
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
  mocks.search = { isPending: false, entries: [] };
  host.remove();
  vi.unstubAllGlobals();
});

it("saves one complete expansion and collapse, even when hundreds of folders change", async () => {
  const initial = mocks.directory;
  const paths = Array.from({ length: 180 }, (_, i) => `library-${i}`);
  const entries = paths.flatMap((path) => [
    { path, kind: "directory" },
    { path: `${path}/test.ts`, kind: "file" },
  ]);
  const load = vi.fn(async () => {});
  mocks.directory = { ...initial, entries, load };
  const save = vi.spyOn(Storage.prototype, "setItem");
  const toggle = async (label: string) => {
    save.mockClear();
    await act(async () =>
      host.querySelector<HTMLButtonElement>(`[aria-label="${label} all folders"]`)!.click(),
    );
    expect(
      save.mock.calls.filter(([key]) => key === "t3code.fileTreeExpandedDirectories"),
    ).toHaveLength(1);
  };
  try {
    await show(null);
    await toggle("Expand");
    expect(load).toHaveBeenCalledTimes(paths.length);
    expect(model().getVisibleCount()).toBe(paths.length * 2);
    expect(readExpandedDirectories("local:/repo")).toHaveLength(100);
    await toggle("Collapse");
    expect(model().getVisibleCount()).toBe(paths.length);
    expect(readExpandedDirectories("local:/repo")).toEqual([]);
    const first = model().getItem("library-0/");
    if (!first || !("expand" in first)) throw new Error("Missing first folder");
    await act(async () => first.expand());
    expect(readExpandedDirectories("local:/repo")).toEqual(["library-0/"]);
  } finally {
    save.mockRestore();
    mocks.directory = initial;
  }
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

it("opens files and follows the folder after its chat was behind another one", async () => {
  const listed = mocks.directory;
  try {
    await click("a.ts");
    await show("a.ts", 0, "hidden");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    await show("a.ts");
    await click("b.ts");
    expect(onOpenFile).toHaveBeenCalledWith("b.ts");
    await show("b.ts");

    mocks.directory = {
      ...listed,
      entries: [
        { path: "lib", kind: "directory" },
        { path: "c.ts", kind: "file" },
      ],
    };
    await show("b.ts");
    expect(model().getItem("src/")).toBeNull();
    await act(async () => model().getItem("lib/")!.select());
    await click("c.ts");
    expect(onOpenFile).toHaveBeenCalledWith("c.ts");
  } finally {
    mocks.directory = listed;
  }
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

it("undoes the delete named in the open menu even if another window deletes a file", async () => {
  const first = { project: "repo", path: "first.txt", deletedId: "first", at: 1 };
  const second = { ...first, path: "second.txt", deletedId: "second" };
  const allowed = vi.spyOn(changes, "canChangeEntries").mockReturnValue(true);
  const latest = vi.spyOn(changes, "lastDeletedEntry").mockReturnValue(first);
  const restored: string[] = [];
  const restore = vi.spyOn(changes, "restoreEntry").mockImplementation(async (_, entry) => {
    restored.push(entry.deletedId);
  });
  vi.stubGlobal("desktopBridge", {
    showContextMenu: async (items: ContextMenuItem[]) => {
      latest.mockReturnValue(second);
      return items.find((item) => item.label === "Undo delete of “first.txt”")?.id;
    },
  });
  try {
    await act(async () => {
      host
        .querySelector("[data-file-browser-panel]")!
        .lastElementChild!.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        );
    });
    expect(restored).toEqual(["first"]);
  } finally {
    restore.mockRestore();
    latest.mockRestore();
    allowed.mockRestore();
  }
});

const searchBox = () => host.querySelector("input")!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      searchBox(),
      value,
    );
    searchBox().dispatchEvent(new Event("input", { bubbles: true }));
  });

it.each(["wait", "edit", "blur", "escape"] as const)(
  "uses Enter on a file that is not in the local tree yet only while still searching (%s)",
  async (action) => {
    document.body.append(host);
    searchBox().focus();
    mocks.search.isPending = true;
    await type("ticket-count.ts");
    onOpenFile.mockClear();
    const press = (key: string) =>
      act(async () => {
        searchBox().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    await press("Enter");
    expect(onOpenFile).not.toHaveBeenCalled();
    if (action === "edit") await type("count.ts");
    if (action === "blur") searchBox().blur();
    if (action === "escape") await press("Escape");
    mocks.search = {
      isPending: false,
      entries: [{ path: "src/ticket-count.ts", kind: "file" }],
    };
    await show(null);
    await show(null);
    if (action === "wait") {
      expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("src/ticket-count.ts");
      await show("src/ticket-count.ts");
      expect(searchBox().value).toBe("ticket-count.ts");
    } else expect(onOpenFile).not.toHaveBeenCalled();
    await type("");
  },
);

it("keeps the filter and marked file after opening a result by mouse or Enter", async () => {
  await type(".ts");
  await click("b.ts");
  await show("b.ts");
  expect(searchBox().value).toBe(".ts");
  expect(model().getFocusedPath()).toBe("b.ts");
  expect(model().getSearchMatchingPaths()).toEqual(["a.ts", "b.ts"]);
  onOpenFile.mockClear();
  await act(async () => {
    for (const key of ["ArrowUp", "Enter"]) {
      searchBox().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
  });
  await show("a.ts");
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("a.ts");
  expect(model().getSelectedPaths()).toEqual(["a.ts"]);
  expect(searchBox().value).toBe(".ts");
  await show("b.ts", 1);
  expect(searchBox().value).toBe("");
});

it("asks for a name as the disk stores it again after a click on a match", async () => {
  const stored = "회의록.md".normalize("NFD");
  const listed = mocks.directory.entries;
  try {
    mocks.directory.entries = [{ path: stored, kind: "file" }, ...listed];
    await show(null);
    await type("회의");
    expect(model().getSearchMatchingPaths()).toEqual([stored]);
    await click(stored);
    await show(stored);
    expect(searchBox().value).toBe("회의");
    expect(model().getSearchMatchingPaths()).toEqual([stored]);
  } finally {
    mocks.directory.entries = listed;
  }
});

it("still has its search after a look at another tab, until another file is asked for", async () => {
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

it("keeps the focused match across directory loads and skips matching folders on arrows and Enter", async () => {
  const listed = mocks.directory.entries;
  try {
    mocks.directory.entries = [
      { path: "src", kind: "directory" },
      { path: "src/alpha.ts", kind: "file" },
      { path: "src/beta.ts", kind: "file" },
    ];
    await show(null);
    await type("src");
    expect(model().getFocusedPath()).toBe("src/alpha.ts");
    // Stepping up must not land on the matching folder "src/", where Enter does nothing.
    await act(async () => {
      searchBox().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(model().getFocusedPath()).toBe("src/alpha.ts");
    await act(async () => {
      searchBox().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(model().getFocusedPath()).toBe("src/beta.ts");
    onOpenFile.mockClear();
    await act(async () => {
      searchBox().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("src/beta.ts");

    // A background directory load adds a sibling file while filtered; keep the focused match.
    mocks.directory.entries = [...mocks.directory.entries, { path: "src/gamma.ts", kind: "file" }];
    await show("src/beta.ts");
    expect(model().getFocusedPath()).toBe("src/beta.ts");
  } finally {
    mocks.directory.entries = listed;
  }
});
