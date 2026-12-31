// @vitest-environment jsdom

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { receiveWindowMessage } from "../../chatWindow/windowMessages";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const queryState = vi.hoisted(() => ({
  entries: [] as Array<{ path: string; kind: "file" | "directory"; ignored?: boolean }>,
  truncated: false,
}));

vi.mock("./projectFilesQueryState", () => ({
  useProjectEntriesQuery: () => ({
    data: { entries: queryState.entries, truncated: queryState.truncated },
    isPending: false,
    error: null,
    refresh: vi.fn(),
  }),
}));

vi.mock("~/hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("~/hooks/useWorkspaceMutationRefresh", () => ({
  useWorkspaceMutationRefresh: () => {},
}));
vi.mock("~/components/chat/PierreEntryIcon", () => ({
  PierreEntryIcon: () => <span data-icon />,
}));
vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: ReactNode; children?: ReactNode }) => (
    <>
      {render}
      {children}
    </>
  ),
  TooltipPopup: () => null,
}));
vi.mock("~/components/ui/menu", () => ({
  Menu: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (next: boolean) => void;
    children: ReactNode;
  }) => (
    <div data-menu-open={String(open)} data-toggle="" onClick={() => onOpenChange(!open)}>
      {children}
    </div>
  ),
  MenuTrigger: ({ render, children }: { render: ReactNode; children?: ReactNode }) => (
    <>
      {render}
      {children}
    </>
  ),
  MenuPopup: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  MenuGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  MenuRadioGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  MenuItem: ({
    children,
    disabled,
    onClick,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  }) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  MenuRadioItem: ({
    children,
    value,
    "aria-current": ariaCurrent,
  }: {
    children: ReactNode;
    value: string;
    "aria-current"?: "page" | undefined;
  }) => (
    <div role="menuitemradio" data-value={value} aria-current={ariaCurrent}>
      {children}
    </div>
  ),
  MenuSeparator: () => <hr />,
}));

import { FileBreadcrumbs } from "./FileBreadcrumbs";

describe("FileBreadcrumbs", () => {
  beforeEach(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));

  it("changes an open folder menu, its tooltips and the file together when names are hidden", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    queryState.entries = [
      { path: "pearl/gull.txt", kind: "file" },
      { path: "pearl/moth.txt", kind: "file" },
    ];
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <FileBreadcrumbs
          cwd="/repo"
          environmentId={EnvironmentId.make("local")}
          onOpenFile={vi.fn()}
          projectName="repo"
          relativePath="pearl/gull.txt"
          workspaceMutationId={null}
        />,
      ),
    );
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Browse pearl"]')!.click());
    expect(host.textContent).toContain("moth.txt");
    const toggle = (screenRecordingPrivacy: boolean) =>
      act(() => receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy } }));
    toggle(true);
    expect(host.textContent).not.toMatch(/pearl|gull|moth/);
    expect(host.querySelector("[aria-label^='Browse Folder ']")).not.toBeNull();
    const current = host.querySelector('[aria-current="page"]:not([role])')!.textContent;
    expect(current).toMatch(/File \w+/);
    expect(host.querySelector('[role="menu"]')!.textContent).toContain(current);
    toggle(false);
    expect(host.textContent).toContain("moth.txt");
    act(() => root.unmount());
  });

  afterEach(() => {
    document.body.innerHTML = "";
    queryState.entries = [];
    queryState.truncated = false;
  });

  it("can browse the last crumb when a chat link opened a folder", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    queryState.entries = [{ path: "docs/reports.md/draft.txt", kind: "file" }];
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        <FileBreadcrumbs
          cwd="/repo"
          environmentId={EnvironmentId.make("local")}
          onOpenFile={vi.fn()}
          projectName="repo"
          relativePath="docs/reports.md"
          isDirectory
          workspaceMutationId={null}
        />,
      );
    });
    act(() =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Browse reports.md"]')?.click(),
    );
    expect(host.querySelector('[role="menu"]')?.textContent).toContain("draft.txt");
    act(() => root.unmount());
  });

  it("caps large directories in the dropdown while keeping the open file reachable", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    queryState.entries = Array.from({ length: 500 }, (_, index) => ({
      path: `huge/f-${String(index).padStart(4, "0")}.txt`,
      kind: "file" as const,
    }));

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    act(() => {
      root.render(
        <FileBreadcrumbs
          cwd="/repo"
          environmentId={EnvironmentId.make("local")}
          onOpenFile={vi.fn()}
          projectName="repo"
          relativePath="huge/f-0499.txt"
          workspaceMutationId={null}
        />,
      );
    });

    const browseHuge = host.querySelector('button[aria-label="Browse huge"]');
    expect(browseHuge).not.toBeNull();

    act(() => {
      browseHuge!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const radioItems = host.querySelectorAll('[role="menuitemradio"]');
    expect(radioItems.length).toBeLessThanOrEqual(201);
    expect(
      host.querySelector(
        '[role="menuitemradio"][data-value="huge/f-0499.txt"][aria-current="page"]',
      ),
    ).not.toBeNull();
    expect(host.textContent).toContain("299 more items");

    act(() => {
      root.unmount();
    });
  });
});
