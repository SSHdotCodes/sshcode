// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import type { PullRequestAction, PullRequestListInput } from "@t3tools/contracts";
import { act, type ReactNode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Route } from "../../routes/_chat.pull-requests";
import { useRightPanelStore } from "../../rightPanelStore";
import type { EnvironmentPullRequestEntry, MergedPullRequestList } from "./pullRequestList.logic";

interface Target {
  readonly environmentId: string;
  readonly input: PullRequestListInput;
}
const workspace = vi.hoisted(() => ({
  projectsKnown: true,
  projects: [] as ReadonlyArray<ReturnType<typeof project>>,
}));
const hosts = vi.hoisted(() => ({
  version: 0,
  countsCached: false,
  listeners: new Set<() => void>(),
  answer: (_targets: ReadonlyArray<unknown>): unknown => null,
  act: undefined as undefined | ((action: string, phase: "sent" | "done" | "failed") => void),
}));

vi.mock("../../state/pullRequests", async (importOriginal) => {
  const empty = { data: null, error: null, isPending: false, refresh: () => {} };
  const cache = new Map<string, unknown>();
  return {
    ...(await importOriginal<typeof import("../../state/pullRequests")>()),
    usePullRequestList: (targets: ReadonlyArray<unknown>) => {
      const version = useSyncExternalStore(
        (listener) => {
          hosts.listeners.add(listener);
          return () => hosts.listeners.delete(listener);
        },
        () => hosts.version,
      );
      if (targets.length === 0) return empty;
      const key = `${version}:${JSON.stringify(targets)}`;
      if (!cache.has(key))
        cache.set(key, {
          data: hosts.answer(targets),
          error: null,
          isPending: false,
          refresh: () => {},
        });
      return cache.get(key);
    },
    usePullRequestListStats: (targets: ReadonlyArray<unknown>) => ({
      stats: targets.length > 0 && hosts.countsCached ? cachedCounts : null,
      isPending: false,
      refresh: () => {},
    }),
    usePullRequestTurnRefreshes: () => [],
  };
});
vi.mock("../../state/environments", async (importOriginal) => {
  const environments = ["mac", "tower"].map((id) => ({
    environmentId: id,
    label: id,
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { pullRequests: true }, platform: {} } },
  }));
  return {
    ...(await importOriginal<typeof import("../../state/environments")>()),
    useEnvironments: () => ({ environments }),
  };
});
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useProjects: () => workspace.projects,
  useAllEnvironmentShellsBootstrapped: () => workspace.projectsKnown,
}));
const NOTHING = vi.hoisted((): ReadonlyArray<never> => []);
vi.mock("../../hooks/useSidebarProjectGroups", () => ({ useSidebarProjectGroups: () => NOTHING }));
vi.mock("../../hooks/useOpenPanelPullRequestUrl", () => ({
  useOpenPanelPullRequestUrl: () => null,
}));
vi.mock("../../hooks/useLiveRefresh", () => ({ useLiveRefresh: () => {} }));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: (props: { children: ReactNode }) => <main>{props.children}</main>,
}));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: (props: { children: ReactNode }) => <header>{props.children}</header>,
}));
vi.mock("../RightPanelTabs", () => ({
  RightPanelTabs: (props: { children: ReactNode }) => <aside>{props.children}</aside>,
}));
vi.mock("./PullRequestDetailPanel", () => ({
  PullRequestDetailPanel: (props: {
    onActed: (action: PullRequestAction, phase: "sent" | "done" | "failed") => void;
  }) => {
    hosts.act = props.onActed as typeof hosts.act;
    return null;
  },
}));
vi.mock("./PullRequestRow", () => ({
  PullRequestRow: (props: {
    entry: EnvironmentPullRequestEntry;
    hostActions: ReadonlySet<string>;
    onSelect: (entry: EnvironmentPullRequestEntry) => void;
    selected: boolean;
  }) => (
    <button
      type="button"
      data-row
      aria-current={props.selected}
      onClick={() => props.onSelect(props.entry)}
    >
      {`${props.entry.environmentId} ${props.entry.title}: ${[...props.hostActions].join(",")}`}
    </button>
  ),
}));

const pullRequest = (
  environmentId: string,
  number: number,
  fields: Partial<EnvironmentPullRequestEntry> = {},
): EnvironmentPullRequestEntry => ({
  environmentId: EnvironmentId.make(environmentId),
  provider: SourceControlProviderKind.make("github"),
  host: "github.com",
  projectId: ProjectId.make(`${environmentId}-project`),
  projectTitle: "Widget",
  repository: "acme/widget",
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/widget/pull/${number}`,
  state: "open",
  isDraft: false,
  headBranch: "topic",
  baseBranch: "main",
  author: null,
  additions: 1,
  deletions: 1,
  createdAt: "2026-12-20T10:00:00Z",
  updatedAt: "2026-12-20T10:00:00Z",
  viewerReviewRequested: false,
  labels: [],
  mergeability: "mergeable",
  ...fields,
});
const listed = (
  entries: ReadonlyArray<EnvironmentPullRequestEntry>,
  fields: Partial<MergedPullRequestList> = {},
): MergedPullRequestList => ({
  viewers: {},
  providers: ["github.com"].map((host) => summary(host)),
  entries,
  errors: [],
  truncated: false,
  nextCursors: {},
  truncatedEnvironments: [],
  ...fields,
});
const cachedCounts = [pullRequest("mac", 1, { additions: 30 }), pullRequest("mac", 2)];
const summary = (host: string) => ({
  host,
  kind: SourceControlProviderKind.make(host === "github.com" ? "github" : "gitlab"),
  searchesOnHost: true,
  projectCount: 1,
  configured: true,
  detail: null,
  actions: ["close" as const],
});

let root: Root;
let container: HTMLDivElement;
const rows = () => [...container.querySelectorAll("[data-row]")].map((row) => row.textContent);
const answerWith = (answer: (targets: ReadonlyArray<Target>) => MergedPullRequestList) =>
  act(async () => {
    hosts.answer = answer as typeof hosts.answer;
    refresh();
  });
const refresh = () => {
  hosts.version += 1;
  for (const listener of hosts.listeners) listener();
};
const project = (environmentId: string) => ({
  environmentId,
  id: `${environmentId}-project`,
  title: "Widget",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/widget",
    provider: "github",
    owner: "acme",
    name: "widget",
    locator: { remoteUrl: "https://github.com/acme/widget.git" },
  },
});
const tabs = () =>
  Object.values(useRightPanelStore.getState().byThreadKey).flatMap(({ surfaces }) =>
    surfaces.map(({ id }) => id),
  );
const open = async (url = "/pull-requests") => {
  const rootRoute = createRootRoute();
  const chat = createRoute({ getParentRoute: () => rootRoute, id: "_chat" });
  Route.update({
    id: "/pull-requests",
    path: "/pull-requests",
    getParentRoute: () => chat,
  } as never);
  const router = createRouter({
    routeTree: rootRoute.addChildren([chat.addChildren([Route as never])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  await act(async () => root.render(<RouterProvider router={router as never} />));
  return router;
};

// The route splits its page into a chunk of its own, which is slow to build the first time.
beforeAll(async () => {
  await (Route.options.component as { preload?: () => Promise<unknown> }).preload?.();
}, 120_000);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  localStorage.clear();
  hosts.countsCached = false;
  hosts.version += 1;
  Object.assign(workspace, {
    projectsKnown: true,
    projects: [project("mac"), project("tower")],
  });
  useRightPanelStore.setState({ byThreadKey: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the pull requests page", () => {
  it("updates a row under the pointer but waits to move it until the pointer leaves", async () => {
    const first = pullRequest("mac", 1);
    const second = pullRequest("mac", 2);
    hosts.answer = () => listed([first, second]);
    await open();
    const row = container.querySelector("[data-row]")!;
    await act(async () => {
      row.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
    await answerWith(() =>
      listed([first, { ...second, title: "Checks finished", checksState: "passing" }]),
    );
    expect(rows()).toEqual(["mac Change 1: close", "mac Checks finished: close"]);
    await act(async () => {
      row.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
    });
    expect(rows()).toEqual(["mac Checks finished: close", "mac Change 1: close"]);
  });

  it("waits for scrolling to finish before sorting by the new sizes", async () => {
    const first = pullRequest("mac", 1);
    const second = pullRequest("mac", 2);
    hosts.answer = () => listed([first, second]);
    await open();
    vi.useFakeTimers();
    try {
      const scroll = () =>
        act(async () => {
          container
            .querySelector("[data-row]")!
            .dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
        });
      await scroll();
      await answerWith(() => listed([{ ...first, additions: 12 }, second]));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await scroll();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(rows()).toEqual(["mac Change 1: close", "mac Change 2: close"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(rows()).toEqual(["mac Change 2: close", "mac Change 1: close"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens in size order without moving rows when the counts are already known", async () => {
    hosts.countsCached = true;
    hosts.answer = () =>
      listed([
        pullRequest("mac", 1, { additions: 0, deletions: 0 }),
        pullRequest("mac", 2, { additions: 0, deletions: 0 }),
      ]);
    const moved: Node[] = [];
    const observer = new MutationObserver((changes) => {
      for (const { removedNodes } of changes) {
        for (const node of removedNodes) {
          if (node instanceof HTMLElement && node.matches("[data-row]")) moved.push(node);
        }
      }
    });
    observer.observe(container, { subtree: true, childList: true });
    try {
      await open();
      expect(rows()).toEqual(["mac Change 2: close", "mac Change 1: close"]);
      expect(moved).toHaveLength(0);
    } finally {
      observer.disconnect();
    }
  });

  it("never flashes unsupported quick actions when a list first arrives", async () => {
    hosts.answer = () => null;
    await open();
    const frames: string[] = [];
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.target.parentElement?.closest("[data-row]") && change.oldValue) {
          frames.push(change.oldValue);
        }
      }
    });
    observer.observe(container, { subtree: true, characterDataOldValue: true });
    try {
      await answerWith(() => listed([pullRequest("mac", 1)]));
      expect(rows()).toEqual(["mac Change 1: close"]);
      expect(frames).not.toContain("mac Change 1: close,merge,ready,reopen");
    } finally {
      observer.disconnect();
    }
  });

  it("does not bring a closed pull request back from the other computer's list", async () => {
    hosts.answer = () =>
      listed([pullRequest("mac", 1), pullRequest("tower", 1), pullRequest("mac", 2)]);
    await open();
    expect(rows()).toEqual(["mac Change 1: close", "mac Change 2: close"]);

    await act(async () => container.querySelector<HTMLElement>("[data-row]")!.click());
    await act(async () => hosts.act!("close", "sent"));
    expect(rows()).toEqual(["mac Change 2: close"]);

    // Only the computer that closed it is read again at once.
    await answerWith(() => listed([pullRequest("tower", 1), pullRequest("mac", 2)]));
    expect(rows()).toEqual(["mac Change 2: close"]);
  });

  it("shows a pull request again that is reopened after the list has let it go", async () => {
    hosts.answer = () => listed([pullRequest("mac", 1), pullRequest("mac", 2)]);
    await open();
    await act(async () => container.querySelector<HTMLElement>("[data-row]")!.click());
    await act(async () => hosts.act!("close", "sent"));
    await answerWith(() => listed([pullRequest("mac", 2)]));
    await act(async () => hosts.act!("close", "done"));

    await act(async () => hosts.act!("reopen", "sent"));
    await act(async () => hosts.act!("reopen", "done"));
    await answerWith(() => listed([pullRequest("mac", 1), pullRequest("mac", 2)]));
    expect(rows()).toEqual(["mac Change 1: close", "mac Change 2: close"]);
  });

  it.each(["labels=5", "author=5", "repository=5&number=1"])(
    "ignores a number where an address wants text: %s",
    async (search) => {
      hosts.answer = () => listed([pullRequest("mac", 1)]);
      await open(`/pull-requests?${search}`);
      expect(rows()).toEqual(["mac Change 1: close"]);
    },
  );

  it("opens a cached row once when its project is no longer available", async () => {
    const stale = pullRequest("mac", 12, {
      projectId: ProjectId.make("removed"),
      host: "forge.invalid",
    });
    hosts.answer = () => listed([stale]);
    await open();
    const row = container.querySelector<HTMLElement>("[data-row]")!;
    await act(async () => row.click());
    await act(async () => row.click());
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]).not.toContain("removed");
  });

  it.each([false, true])(
    "opens a host search result once on its own computer (other checkout first: %s)",
    async (otherFirst) => {
      if (otherFirst) workspace.projects = workspace.projects.toReversed();
      const { projectId: _projectId, ...entry } = pullRequest("mac", 12);
      hosts.answer = () => listed([entry]);
      await open();
      await act(async () => container.querySelector<HTMLElement>("[data-row]")!.click());
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0]).toContain(project("mac").id);
    },
  );

  it("keeps one review open when the list switches to another computer", async () => {
    const review = pullRequest("mac", 12);
    hosts.answer = () => listed([review]);
    const router = await open();
    await act(async () => container.querySelector<HTMLElement>("[data-row]")!.click());
    const original = tabs();
    expect(original).toHaveLength(1);
    const otherComputer = workspace.projects[1]!.environmentId;
    const url = router.state.location.href;
    await act(async () => router.navigate({ href: `${url}&environmentId=${otherComputer}` }));
    expect(tabs()).toEqual(original);
    await act(async () => router.navigate({ href: url }));
    expect(tabs()).toEqual(original);
  });

  it("opens one tab for a linked pull request, before its project is known and after", async () => {
    hosts.answer = () => listed([pullRequest("mac", 1)]);
    Object.assign(workspace, { projectsKnown: false, projects: [] });
    await open(
      "/pull-requests?repository=acme%2Fwidget&number=1&selectedHost=github.com" +
        "&selectedEnvironmentId=mac&selectedProjectId=mac-project",
    );
    expect(tabs()).toHaveLength(1);

    Object.assign(workspace, { projectsKnown: true, projects: [project("mac")] });
    await act(async () => refresh());
    expect(tabs()).toHaveLength(1);
  });

  it("marks the row of an open pull request, whichever computer the link names", async () => {
    hosts.answer = () => listed([pullRequest("mac", 1), pullRequest("mac", 2)]);
    await open(
      "/pull-requests?repository=Acme%2FWidget&number=2&selectedHost=github.com" +
        "&selectedEnvironmentId=tower&selectedProjectId=tower-project",
    );
    const marked = [...container.querySelectorAll("[data-row][aria-current=true]")];
    expect(marked.map((row) => row.textContent)).toEqual(["mac Change 2: close"]);
  });

  it("keeps every host, and what it can do, when more rows come from one computer", async () => {
    const gitlab = {
      host: "gitlab.com",
      provider: SourceControlProviderKind.make("gitlab"),
    } as const;
    hosts.answer = (targets) =>
      targets.length === 2
        ? listed([pullRequest("mac", 1), pullRequest("tower", 2, gitlab)], {
            providers: [summary("github.com"), summary("gitlab.com")],
            truncated: true,
            truncatedEnvironments: ["mac"],
            nextCursors: { mac: { "github.com acme/widget": "next" } },
          })
        : listed([pullRequest("mac", 3)]);
    await open();
    const more = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Load more pull requests",
    )!;
    await act(async () => more.click());
    expect(rows()).toHaveLength(3);
    expect(rows()).toContain("tower Change 2: close");
  });
});
