// @vitest-environment jsdom

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, cloneElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  settled: false,
  checking: false,
  model: {
    resetPaths: vi.fn(),
    batch: vi.fn(),
    setGitStatus: vi.fn(),
    getItem: () => null,
    isSearchOpen: () => false,
    subscribe: () => () => {},
    getFocusedPath: (): string | null => state.marked,
    setSearch: vi.fn(),
  },
  marked: null as string | null,
  matches: [] as string[],
  answer: { entries: [] as Array<{ path: string; kind: "file" }> },
  step: vi.fn(),
  searched: vi.fn(),
  copied: vi.fn(async () => []),
  directory: {
    entries: [{ path: "README.md", kind: "file" }] as Array<{ path: string; kind: string }>,
    ready: true,
    error: null,
    isPending: false,
    loadingDirectories: new Set<string>(),
    load: vi.fn(),
    refresh: vi.fn(),
  },
}));
vi.mock("@pierre/trees/react", async () => {
  const { useState } = await import("react");
  return {
    FileTree: () => <div role="tree">README.md</div>,
    useFileTreeSelector: () => false,
    useFileTreeSearch: () => {
      const [value, setValue] = useState("");
      return {
        value,
        setValue: (next: string) => {
          state.searched(next);
          // The library keeps what it compares with, not what was typed.
          setValue(next.trim().toLowerCase());
        },
        close: () => setValue(""),
        matchingPaths: state.matches,
        focusNextMatch: () => state.step(1),
        focusPreviousMatch: () => state.step(-1),
      };
    },
  };
});
vi.mock("~/hooks/useFileTreeModel", () => ({ useFileTreeModel: () => state.model }));
vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => state.directory }));
vi.mock("./projectFileDrop", () => ({
  copyFilesIntoProject: state.copied,
  projectUploadLimit: () => 100,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false }),
}));
vi.mock("~/state/projects", () => ({ projectEnvironment: { searchEntries: () => "search" } }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom && state.settled ? state.answer : null,
    isSuccess: Boolean(atom) && state.settled,
    isPending: Boolean(atom) && state.checking,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("~/state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("~/state/vcs", () => ({ vcsEnvironment: {} }));
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/composerHandleContext", () => ({ useComposerHandleContext: () => null }));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenu: () => ({}) }));
vi.mock("~/components/ui/toast", () => ({ toastManager: {} }));
vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
  TooltipPopup: () => null,
}));

import FileBrowserPanel from "./FileBrowserPanel";

it("waits through debounce and initial fetch before showing no results for the current query", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.settled = false;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const panel = (
    <FileBrowserPanel
      environmentId={EnvironmentId.make("local")}
      threadId={ThreadId.make("thread")}
      cwd="/repo"
      projectName="Project"
      selectedPath={null}
      selectedPathRevealId={0}
      onOpenFile={() => {}}
      workspaceMutationId={null}
    />
  );
  const type = async (value: string) =>
    act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await act(async () => root.render(panel));
    await type("missing");
    expect(host.textContent).toContain("Searching files…");
    expect(host.textContent).not.toContain("No files found");
    await act(async () => {
      vi.advanceTimersByTime(119);
    });
    expect(host.textContent).not.toContain("No files found");
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(host.textContent).not.toContain("No files found");
    state.settled = true;
    await act(async () => root.render(cloneElement(panel)));
    expect(host.textContent).toContain("No files found");
    // A check of the same search retains its answer while an outside edit is being checked.
    state.checking = true;
    await act(async () => root.render(cloneElement(panel)));
    expect(host.textContent).toContain("No files found");
    expect(host.textContent).not.toContain("Searching files…");
    state.checking = false;
    await type("another-query");
    expect(host.textContent).not.toContain("No files found");
    expect(host.textContent).toContain("Searching files…");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    state.checking = false;
    vi.useRealTimers();
  }
});

it("searches the tree for a name as it is stored, and leaves the typed one alone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const listed = state.directory;
  state.directory = {
    ...listed,
    entries: ["회의록.md".normalize("NFD"), "메모.md"].map((path) => ({ path, kind: "file" })),
  };
  const type = async (value: string) =>
    act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await act(async () =>
      root.render(
        <FileBrowserPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          cwd="/korean-repo"
          projectName="Project"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={() => {}}
          workspaceMutationId={null}
        />,
      ),
    );
    await type("회의");
    expect(state.searched).toHaveBeenLastCalledWith("회의".normalize("NFD"));
    expect(host.querySelector("input")!.value).toBe("회의");
    // A pasted name can also have the decomposed spelling on a computer using NFC.
    await type("메모".normalize("NFD"));
    expect(state.searched).toHaveBeenLastCalledWith("메모");
    expect(host.querySelector("input")!.value).toBe("메모".normalize("NFD"));
    await type("메모");
    expect(state.searched).toHaveBeenLastCalledWith("메모");
    // A space at the end is on its way to the next word.
    await type("My ");
    expect(host.querySelector("input")!.value).toBe("My ");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    state.directory = listed;
  }
});

it("shows the best find when no name has the words as they were typed", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.settled = true;
  state.answer = {
    entries: ["src/app/main.go", "src/main_go.ts"].map((path) => ({ path, kind: "file" })),
  };
  state.model.setSearch.mockClear();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const type = async (value: string) => {
    await act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
  };
  try {
    await act(async () =>
      root.render(
        <FileBrowserPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          cwd="/loose-repo"
          projectName="Project"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={() => {}}
          workspaceMutationId={null}
        />,
      ),
    );
    await type("main go");
    expect(state.model.setSearch).toHaveBeenLastCalledWith("src/app/main.go");
    expect(host.textContent).toContain("More matches available");
    expect(host.querySelector("input")!.value).toBe("main go");
    // These words are in a name, so the tree itself shows every one that has them.
    state.model.setSearch.mockClear();
    await type("main");
    expect(state.model.setSearch).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("More matches available");
    // Pierre reads a Windows separator as a slash. Keep both matching paths visible.
    await type("src\\");
    expect(host.textContent).not.toContain("More matches available");
    expect(host.querySelector("input")!.value).toBe("src\\");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    state.settled = false;
    state.answer = { entries: [] };
  }
});

it("opens the marked result with Enter and moves the mark with the arrows", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onOpenFile = vi.fn();
  const press = (key: string) =>
    act(async () => {
      host
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  state.marked = "README.md";
  state.matches = ["README.md"];
  try {
    await act(async () =>
      root.render(
        <FileBrowserPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          cwd="/another-repo"
          projectName="Project"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={onOpenFile}
          workspaceMutationId={null}
        />,
      ),
    );
    await press("Enter");
    expect(onOpenFile).not.toHaveBeenCalled();
    await act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "read",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("ArrowDown");
    await press("ArrowUp");
    expect(state.step.mock.calls).toEqual([[1], [-1]]);
    await press("Enter");
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("README.md");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("copies dropped files to the folder it names, also when an agent's new folder moved the rows", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const file = new File(["data"], "flyer.txt");
  const drag = (type: string, over: Element) =>
    act(async () => {
      const dataTransfer = { types: ["Files"], files: [file], dropEffect: "none" };
      over.dispatchEvent(
        Object.assign(new Event(type, { bubbles: true, cancelable: true, composed: true }), {
          dataTransfer,
        }),
      );
    });
  try {
    await act(async () =>
      root.render(
        <FileBrowserPanel
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          cwd="/drop-repo"
          projectName="Project"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={() => {}}
          workspaceMutationId={null}
        />,
      ),
    );
    // The tree draws its rows in a shadow root and uses one row element for one place in the list.
    const tree = host.querySelector("[role=tree]")!.attachShadow({ mode: "open" });
    tree.innerHTML = `<button data-type="item" data-item-path="art/"></button><button data-type="item" data-item-path="b.txt"></button>`;
    const [first, second] = tree.querySelectorAll<HTMLElement>("button");
    // jsdom applies no styles in a shadow root and has no :host-context. Ask which rows the rule means.
    const marked = () =>
      [...tree.querySelectorAll("style")]
        .flatMap((rule) => {
          const [where, row] = rule.textContent.split("{")[0]!.trim().split(") ");
          expect(where).toBe(":host-context([data-file-dropping]");
          return [...tree.querySelectorAll<HTMLElement>(row!)];
        })
        .map((row) => row.dataset.itemPath);
    await drag("dragover", first!);
    expect(tree.host.closest("[data-file-dropping]")).not.toBeNull();
    expect(host.querySelector("[role=status]")?.textContent).toBe("Copy to art");
    expect(marked()).toEqual(["art/"]);

    first!.dataset.itemPath = "aaa-new/";
    second!.dataset.itemPath = "art/";
    expect(marked()).toEqual(["art/"]);
    await drag("drop", first!);
    expect(state.copied).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ folder: "art/" }),
      [file],
    );
    expect(marked()).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
