// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  failed: [] as string[],
  refresh: vi.fn(),
  towerPhase: "connected",
  empty: false,
  extraThreads: [] as Array<Record<string, unknown>>,
  extraProjects: [] as Array<Record<string, unknown>>,
  onTower: [] as Array<Record<string, unknown>>,
  confirmAndDelete: vi.fn(),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => new Map(),
}));
vi.mock("@t3tools/client-runtime/state/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/shell")>()),
  presentThreadShell: (environmentId: string, thread: object) => ({ environmentId, ...thread }),
}));
vi.mock("../../lib/archivedThreadsState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/archivedThreadsState")>()),
  useArchivedThreadSnapshots: () => ({
    snapshots: [
      {
        environmentId: "desk",
        snapshot: {
          projects: [{ id: "p", title: "Website", workspaceRoot: "/w" }, ...state.extraProjects],
          threads: state.empty
            ? []
            : [
                {
                  id: "t",
                  projectId: "p",
                  title: "Old chat",
                  createdAt: "2026-12-01T10:00:00Z",
                  archivedAt: "2026-12-02T10:00:00Z",
                  source: {},
                },
                ...state.extraThreads,
              ],
        },
      },
      {
        environmentId: "tower",
        snapshot: {
          projects: [{ id: "q", title: "Website", workspaceRoot: "/w" }],
          threads: state.onTower,
        },
      },
    ].filter((entry) => !state.failed.includes(entry.environmentId)),
    failedEnvironmentIds: state.failed,
    isLoading: false,
    refresh: state.refresh,
  }),
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      { environmentId: "desk", label: "Desk", connection: { phase: "connected" } },
      { environmentId: "tower", label: "Tower", connection: { phase: state.towerPhase } },
    ],
  }),
}));
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({ confirmAndDeleteThread: state.confirmAndDelete }),
}));
vi.mock("./SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./SettingsScopeContext")>()),
  useSettingsScope: () => ({ scope: { kind: "all", environmentIds: ["desk", "tower"] } }),
}));
vi.mock("./settingsLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settingsLayout")>()),
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: (props: { title: string; children: ReactNode }) => (
    <section>
      <h2>{props.title}</h2>
      {props.children}
    </section>
  ),
  SettingsRow: (props: { title: ReactNode }) => <h3>{props.title}</h3>,
}));
vi.mock("../ChatRowPieces", () => ({
  ChatAgentLogo: () => null,
  ChatRowPictureOf: ({ thread }: { thread: { id: string } }) => (
    <img alt="" src={`/picture/${thread.id}`} />
  ),
}));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));

import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { ArchivedThreadsPanel } from "./SettingsPanels";

let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  state.failed = ["tower"];
  state.towerPhase = "connected";
  state.empty = false;
  state.extraThreads = [];
  state.extraProjects = [];
  state.onTower = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const makeRouter = () => {
  const rootRoute = createRootRoute();
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
  });
  return createRouter({
    routeTree: rootRoute.addChildren([threadRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
};
const mount = () => {
  const router = makeRouter();
  return act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ArchivedThreadsPanel />
      </RouterContextProvider>,
    ),
  );
};

it("reports an unreadable archive once and can load it again", async () => {
  state.failed = ["desk"];
  state.refresh.mockImplementationOnce(() => {
    state.failed = [];
    const router = makeRouter();
    root.render(
      <RouterContextProvider router={router}>
        <ArchivedThreadsPanel />
      </RouterContextProvider>,
    );
  });
  await mount();
  expect(host.textContent?.match(/Could not load archived chats/g)).toHaveLength(1);
  expect(host.textContent).not.toContain("No archived chats");
  const retry = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  );
  await act(async () => retry?.click());
  expect(host.textContent).toContain("Old chat");
  expect(host.textContent).not.toContain("Could not load");
});

it("reports the empty archive on connected computers while another is away", async () => {
  state.empty = true;
  state.towerPhase = "offline";
  await mount();
  expect(host.textContent).toContain("isn't connected");
  expect(host.textContent).toContain("No archived chats on connected computers");
});

it("waits for the computer without calling its archive empty", async () => {
  state.failed = ["desk", "tower"];
  state.towerPhase = "offline";
  await mount();
  expect(host.textContent).toContain("isn't connected");
  expect(host.textContent).toContain("Could not load archived chats");
  expect(host.textContent).not.toContain("No archived chats");
});

it("says which computer's archive is missing although another one's is shown", async () => {
  await mount();
  expect(host.textContent).toContain("Old chat");
  expect(host.querySelector("[role=alert]")?.textContent).toBe(
    "Could not load archived chats from Tower.",
  );
});

it.each(["connected", "offline"])(
  "names no computer that is missing (%s) while names are hidden",
  async (phase) => {
    state.towerPhase = phase;
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
    await mount();
    expect(host.textContent).toMatch(/Computer [0-9a-z]{7}/);
    expect(host.textContent).not.toContain("Tower");
  },
);

it("shows archived chats whose project was removed instead of dropping them", async () => {
  state.extraThreads = [
    {
      id: "orphan-arch",
      projectId: "deleted-project-id",
      title: "Chat from deleted repo",
      createdAt: "2026-06-01T10:00:00Z",
      archivedAt: "2026-06-02T10:00:00Z",
      source: {},
    },
  ];
  await mount();
  expect(host.textContent).toContain("Chat from deleted repo");
  expect(host.textContent).toContain("Removed project");
});

it("links archived chat titles so users can open and read them directly", async () => {
  await mount();
  const link = host.querySelector<HTMLAnchorElement>('a[href="/desk/t"]');
  expect(link?.textContent).toBe("Old chat");
});

it("finds the same archived chat by its displayed aliases or its original names", async () => {
  state.failed = [];
  state.onTower = [
    {
      id: "other",
      projectId: "q",
      title: "Other chat",
      createdAt: "2026-11-01T10:00:00Z",
      archivedAt: "2026-12-04T10:00:00Z",
      source: {},
    },
  ];
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  await mount();
  const search = host.querySelector("input")!;
  const link = host.querySelector('a[href="/desk/t"]')!;
  const title = link.textContent;
  const heading = host.querySelector("h2")!.textContent;
  expect(heading).toMatch(/Project .*Computer /);
  expect(title).toMatch(/^Chat /);
  const find = async (query: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        query,
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('a[href="/desk/t"]')?.textContent).toBe(title);
    expect(host.querySelector('a[href="/tower/other"]')).toBeNull();
    expect(host.textContent).not.toMatch(/Old chat|Website/);
  };
  await find(title);
  await find(heading);
  await find("old website");
  // With one computer left the heading drops its name, but the scope picker still has it.
  state.onTower = [];
  await find(heading.split(" · ").at(-1)!);
});

it("loads distant pictures on approach while leaving every chat searchable and actionable", async () => {
  const approaching = new Map<Element, () => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly targets = new Set<Element>();
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.targets.add(target);
        approaching.set(target, () =>
          this.callback(
            [{ target, isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      unobserve(target: Element) {
        this.targets.delete(target);
        approaching.delete(target);
      }
      disconnect() {
        for (const target of this.targets) this.unobserve(target);
      }
    },
  );
  state.extraThreads = Array.from({ length: 100 }, (_, i) => ({
    id: `chat-${i}`,
    projectId: "p",
    title: `Saved chat ${i}`,
    createdAt: "2026-06-01T10:00:00Z",
    archivedAt: "2026-06-02T10:00:00Z",
    source: {},
  }));
  await mount();
  const last = host.querySelector<HTMLAnchorElement>('a[href="/desk/chat-0"]')!;
  expect(last.textContent).toBe("Saved chat 0");
  expect(host.querySelector('[aria-label="Delete Saved chat 0"]')).not.toBeNull();
  expect(host.querySelector('img[src="/picture/t"]')).not.toBeNull();
  expect(host.querySelector('img[src="/picture/chat-0"]')).toBeNull();
  await act(async () => approaching.get(last.closest("li")!)!());
  expect(host.querySelector('img[src="/picture/chat-0"]')).not.toBeNull();

  const search = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "Saved chat 1",
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelector('img[src="/picture/chat-1"]')).not.toBeNull();
  expect(host.contains(last)).toBe(false);
  expect(approaching.size).toBe(0);
});

it("shows the most recent archives across projects and returns to the filtered groups", async () => {
  state.failed = [];
  state.onTower = [
    {
      id: "t",
      projectId: "q",
      title: "Latest chat",
      createdAt: "2026-11-01T10:00:00Z",
      archivedAt: "2026-12-04T10:00:00Z",
      source: {},
    },
  ];
  await mount();
  const links = () => [...host.querySelectorAll("h3 a")].map((link) => link.getAttribute("href"));
  const select = async (label: string) => {
    const choice = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === label,
    );
    expect(choice).toBeDefined();
    await act(async () => choice!.click());
  };
  expect(links()).toEqual(["/desk/t", "/tower/t"]);
  await select("Newest");
  expect(links()).toEqual(["/tower/t", "/desk/t"]);
  expect(host.querySelector("li")?.textContent).toContain("Website · Tower");
  const search = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "old");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await select("By project");
  expect(links()).toEqual(["/desk/t"]);
  expect(search.value).toBe("old");
});

it("distinguishes checkouts with the same name without exposing hidden folders", async () => {
  state.extraProjects = [{ id: "other", title: "Website", workspaceRoot: "/second" }];
  state.extraThreads = [
    {
      id: "u",
      projectId: "other",
      title: "Another chat",
      createdAt: "2026-11-01T10:00:00Z",
      archivedAt: "2026-12-04T10:00:00Z",
      source: {},
    },
  ];
  await mount();
  const titles = () => [...host.querySelectorAll("h2")].map((title) => title.textContent);
  expect(titles()).toEqual(["Website · /w", "Website · /second"]);
  await act(async () => root.render(null));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  await mount();
  expect(host.textContent).not.toMatch(/Website|\/w|\/second/);
});

it("tells the same project on two computers apart", async () => {
  await mount();
  const titles = () => [...host.querySelectorAll("h2")].map((title) => title.textContent);
  expect(titles()).toEqual(["Website"]);
  state.failed = [];
  state.onTower = [
    {
      id: "u",
      projectId: "q",
      title: "Chat on the box",
      createdAt: "2026-12-01T10:00:00Z",
      archivedAt: "2026-12-02T10:00:00Z",
      source: {},
    },
  ];
  await act(async () => root.render(null));
  await mount();
  expect(titles().toSorted()).toEqual(["Website · Desk", "Website · Tower"]);
});

it("deletes an archived chat from its row, after the usual question", async () => {
  state.confirmAndDelete.mockResolvedValue({ _tag: "Success" });
  await mount();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Delete Old chat"]')!.click(),
  );
  expect(state.confirmAndDelete).toHaveBeenCalledExactlyOnceWith(
    { environmentId: "desk", threadId: "t" },
    "Old chat",
    expect.objectContaining({ id: "t" }),
  );
  expect(state.refresh).toHaveBeenCalled();
});
