// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  failed: [] as string[],
  towerPhase: "connected",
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
          ],
        },
      },
    ],
    failedEnvironmentIds: state.failed,
    isLoading: false,
    refresh: () => undefined,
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
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const mount = () => act(async () => root.render(<ArchivedThreadsPanel />));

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
