// @vitest-environment jsdom

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  worktreePath: "/tmp/worktree" as string | null,
  showContextMenu: vi.fn().mockResolvedValue("copy-path"),
  writeTextToClipboard: vi.fn().mockResolvedValue(true),
  privacy: false,
  draft: null as object | null,
  threads: [] as object[],
}));

vi.mock("../hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => state.privacy,
  privateNameNow: (kind: string, _identity: string, label: string) =>
    state.privacy ? `${kind} hidden` : label,
  usePrivacyLabel: () => (kind: string, _identity: string, label: string) =>
    state.privacy ? `${kind} hidden` : label,
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ contextMenu: { show: state.showContextMenu } }),
}));
vi.mock("../hooks/useCopyToClipboard", () => ({
  writeTextToClipboard: state.writeTextToClipboard,
}));
vi.mock("./BranchToolbarBranchSelector", () => ({ BranchToolbarBranchSelector: () => null }));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({ getDraftThreadByRef: () => state.draft, setDraftThreadContext: vi.fn() }),
}));
vi.mock("../state/entities", () => ({
  useThreadShellPart: (_ref: unknown, select: (shell: unknown) => unknown) =>
    state.draft
      ? null
      : select({ environmentId: "local", projectId: "project", worktreePath: state.worktreePath }),
  useProject: () => ({ workspaceRoot: "/tmp/project" }),
  useThreadShellsForProjectRefs: () => state.threads,
}));

import { BranchToolbar } from "./BranchToolbar";

it("keeps machine choices usable when the combined row's workspace is locked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onEnvironmentChange = vi.fn();
  try {
    await act(async () => {
      root.render(
        <BranchToolbar
          layout="panel"
          panelSection="workspace"
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          showGitControls
          envMode="local"
          envLocked={false}
          startFromOrigin={false}
          onStartFromOriginChange={vi.fn()}
          onEnvModeChange={vi.fn()}
          onEnvironmentChange={onEnvironmentChange}
          availableEnvironments={["local", "remote"].map((id) => ({
            environmentId: EnvironmentId.make(id),
            projectId: ProjectId.make("project"),
            label: id,
            isPrimary: id === "local",
            machine: "server",
          }))}
        />,
      );
    });
    const trigger = container.querySelector("button")!;
    expect(trigger.textContent).toBe("local");
    expect(trigger.getAttribute("aria-label")).toBe("Run context: local, Worktree");
    expect(container.querySelectorAll("button")).toHaveLength(1);
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, ctrlKey: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => trigger.click());
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(
      items.find((item) => item.textContent === "New worktree")?.getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => items.find((item) => item.textContent === "remote")!.click());
    expect(onEnvironmentChange).toHaveBeenCalledWith("remote");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["local", null, "/tmp/project", false],
  ["local", null, "/tmp/project", true],
  ["worktree", null, null, false],
  ["worktree", "/tmp/worktree", "/tmp/worktree", false],
] as const)(
  "copies only an existing workspace path with mode %s and worktree %s",
  async (envMode, worktreePath, copiedPath, hidden) => {
    state.privacy = hidden;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    state.worktreePath = worktreePath;
    state.showContextMenu.mockClear();
    state.writeTextToClipboard.mockClear();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <BranchToolbar
            layout="panel"
            panelSection="workspace"
            environmentId={EnvironmentId.make("local")}
            threadId={ThreadId.make("thread")}
            showGitControls
            envMode={envMode}
            envLocked={false}
            startFromOrigin={false}
            onStartFromOriginChange={vi.fn()}
            onEnvModeChange={vi.fn()}
          />,
        );
      });
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      await act(async () => {
        container.querySelector('[aria-label^="Run context: "]')!.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(copiedPath !== null);
      if (copiedPath === null) {
        expect(state.showContextMenu).not.toHaveBeenCalled();
        expect(state.writeTextToClipboard).not.toHaveBeenCalled();
      } else {
        expect(state.writeTextToClipboard).toHaveBeenCalledWith(copiedPath, "workspace path");
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      state.privacy = false;
      state.worktreePath = "/tmp/worktree";
      vi.unstubAllGlobals();
    }
  },
);

const computers = ["local", "remote"].map((id) => ({
  environmentId: EnvironmentId.make(id),
  projectId: ProjectId.make("project"),
  label: id,
  isPrimary: id === "local",
  machine: "server" as const,
}));

async function openPanelMenu(
  props: { envMode: "local" | "worktree"; showGitControls: boolean },
  check: (row: HTMLElement, items: HTMLElement[]) => void,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.draft = { environmentId: "local", projectId: "project", worktreePath: null };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <BranchToolbar
          layout="panel"
          panelSection="workspace"
          environmentId={EnvironmentId.make("local")}
          threadId={ThreadId.make("thread")}
          envLocked={false}
          startFromOrigin={false}
          onStartFromOriginChange={vi.fn()}
          onEnvModeChange={vi.fn()}
          onEnvironmentChange={vi.fn()}
          availableEnvironments={computers}
          {...props}
        />,
      ),
    );
    const row = container.querySelector<HTMLElement>('[aria-label^="Run context: "]')!;
    await act(async () => row.click());
    check(row, [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    state.draft = null;
    state.threads = [];
    state.privacy = false;
    vi.unstubAllGlobals();
  }
}

it("promises no worktree in a folder without Git, where the chat starts in the folder itself", () =>
  openPanelMenu({ envMode: "worktree", showGitControls: false }, (row, items) => {
    expect(row.getAttribute("aria-label")).not.toContain("New worktree");
    const worktree = items.find((item) => item.textContent === "New worktree")!;
    expect(worktree.getAttribute("aria-checked")).toBe("false");
    expect(worktree.getAttribute("aria-disabled")).toBe("true");
    expect(
      items.find((item) => item.textContent === "remote")!.getAttribute("aria-disabled"),
    ).not.toBe("true");
  }));

it("names no branch of the previous worktree while names are hidden", () => {
  state.threads = [
    { branch: "secret-client", worktreePath: "/w/one", updatedAt: "2026-12-25T10:00:00.000Z" },
  ];
  state.privacy = true;
  return openPanelMenu({ envMode: "local", showGitControls: true }, (_row, items) => {
    expect(items.some((item) => item.textContent?.includes("Previous worktree"))).toBe(true);
    expect(document.body.textContent).not.toContain("secret-client");
    // MiddleTruncate splits a long name in two.
    expect(document.body.innerHTML).not.toContain("secret-client");
  });
});
