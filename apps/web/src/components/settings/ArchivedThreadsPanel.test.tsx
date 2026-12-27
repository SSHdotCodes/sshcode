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
  extraThreads: [] as Array<Record<string, unknown>>,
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
        environmentId: "mac",
        snapshot: {
          projects: [{ id: "p", title: "Website", workspaceRoot: "/w" }],
          threads: [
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
      { environmentId: "mac", label: "Mac", connection: { phase: "connected" } },
      { environmentId: "tower", label: "Tower", connection: { phase: state.towerPhase } },
    ],
  }),
}));
vi.mock("../../hooks/useThreadActions", () => ({ useThreadActions: () => ({}) }));
vi.mock("./SettingsScopeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./SettingsScopeContext")>()),
  useSettingsScope: () => ({ scope: { kind: "all", environmentIds: ["mac", "tower"] } }),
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
vi.mock("../ChatRowPieces", () => ({ ChatAgentLogo: () => null, ChatRowPictureOf: () => null }));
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
  state.extraThreads = [];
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
  state.failed = ["mac"];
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

it("waits for the computer without calling its archive empty", async () => {
  state.failed = ["mac", "tower"];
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
  const link = host.querySelector<HTMLAnchorElement>('a[href="/mac/t"]');
  expect(link?.textContent).toBe("Old chat");
});
