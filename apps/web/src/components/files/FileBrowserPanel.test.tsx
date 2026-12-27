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
    isSearchOpen: () => false,
    subscribe: () => () => {},
    getFocusedPath: (): string | null => state.marked,
  },
  marked: null as string | null,
  matches: [] as string[],
  step: vi.fn(),
  directory: {
    entries: [{ path: "README.md", kind: "file" }],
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
    useFileTree: () => ({ model: state.model }),
    useFileTreeSelector: () => false,
    useFileTreeSearch: () => {
      const [value, setValue] = useState("");
      return {
        value,
        setValue,
        close: () => setValue(""),
        matchingPaths: state.matches,
        focusNextMatch: () => state.step(1),
        focusPreviousMatch: () => state.step(-1),
      };
    },
  };
});
vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => state.directory }));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false }),
}));
vi.mock("~/state/projects", () => ({ projectEnvironment: { searchEntries: () => "search" } }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom && state.settled ? { entries: [] } : null,
    isSuccess: Boolean(atom) && state.settled,
    isPending: Boolean(atom) && state.checking,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("~/state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("~/state/vcs", () => ({ vcsEnvironment: {} }));
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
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
