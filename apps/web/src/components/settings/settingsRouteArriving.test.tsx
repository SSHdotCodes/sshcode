// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  chatsLoaded: false,
  scope: {} as Record<string, unknown>,
  phase: "connecting",
  lastKnownSettings: null as object | null,
  hideNames: false,
  awaitingConfig: false,
  pathname: "/settings/general",
  readers: new Set<() => void>(),
}));

vi.mock("../../hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    usePrivacyLabel: () => (kind: "Computer", id: string, name: string) =>
      privacyLabel(state.hideNames, kind, id, name),
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: { component: () => ReactNode }) => ({
    options,
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
  useLocation: (options?: { select: (location: unknown) => unknown }) => {
    const location = { pathname: state.pathname, hash: "", state: {} };
    return options ? options.select(location) : location;
  },
  Outlet: () => (
    <p>
      The settings
      <input />
    </p>
  ),
  redirect: vi.fn(),
}));
vi.mock("./SettingsScopeContext", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (changed: () => void) => {
    state.readers.add(changed);
    return () => state.readers.delete(changed);
  };
  return {
    SettingsScopeProvider: ({ children }: { children: ReactNode }) => children,
    useSettingsScope: () => {
      useSyncExternalStore(subscribe, () => state.phase);
      return {
        search: {},
        scope: state.scope,
        environment: null,
        connectedEnvironments: state.phase === "connected" && !state.awaitingConfig ? [{}] : [],
        lastKnownSettings: state.lastKnownSettings,
      };
    },
  };
});
vi.mock("./ProviderSettingsPanel", () => ({ ProviderSettingsPanel: () => null }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "home",
  usePrimaryEnvironmentPending: () => !state.chatsLoaded,
  useEnvironments: () => ({
    isReady: true,
    environments: [
      {
        environmentId: "tower",
        connection: { phase: state.phase },
        serverConfig: state.awaitingConfig ? null : {},
      },
    ],
  }),
}));
vi.mock("../../state/entities", () => ({
  useAllEnvironmentShellsBootstrapped: () => state.chatsLoaded,
}));
vi.mock("../ui/sidebar", () => ({
  SidebarInset: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./SettingsBreadcrumb", () => ({ SettingsBreadcrumb: () => null }));
vi.mock("../sidebar/mainAppLocation", () => ({ useNavigateToMainApp: () => vi.fn() }));
vi.mock("../../hooks/useNavigateBack", () => ({ useEscapeToGoBack: () => undefined }));
vi.mock("./SettingsPanels", () => ({ useSettingsRestore: () => ({ changedSettingLabels: [] }) }));

import { Route } from "../../routes/settings";
import { Route as ProvidersRoute } from "../../routes/settings.providers";

let root: Root;
let container: HTMLDivElement;
const Layout = Route.options.component!;
const Providers = ProvidersRoute.options.component!;
await Promise.all([Layout.preload?.(), Providers.preload?.()]);
const shown = async (change: Partial<typeof state>, Page = Layout) => {
  Object.assign(state, change);
  await act(async () => root.render(<Page key={JSON.stringify(state)} />));
  return container.textContent;
};

beforeEach(() => {
  state.hideNames = false;
  state.awaitingConfig = false;
  state.pathname = "/settings/general";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says that a project is gone only once every computer's projects have arrived", async () => {
  const scope = {
    kind: "unavailable",
    reason: "project-missing",
    message: "This project is gone. It may have been removed in another window.",
  };
  expect(await shown({ scope, chatsLoaded: false })).not.toContain("This project is gone");
  expect(await shown({ scope, chatsLoaded: true })).toContain("This project is gone");
});

it("asks to reconnect a computer only when it is not connecting already", async () => {
  const scope = {
    kind: "environment",
    environmentId: "tower",
    environmentIds: ["tower"],
    label: "Tower",
  };
  expect(await shown({ scope, phase: "connecting" })).not.toContain("Reconnect Tower");
  expect(await shown({ scope, phase: "offline" })).toContain("Reconnect Tower");
  expect(await shown({ scope, phase: "connected" })).toContain("The settings");
});

it("shows no defaults as the settings of all computers while they are on their way", async () => {
  const scope = { kind: "all", environmentIds: ["tower"] };
  expect(await shown({ scope, phase: "connecting" })).not.toContain("The settings");
  expect(await shown({ scope, phase: "connected" })).toContain("The settings");
  // Known from before, or not to be had: this device's own settings are on the page too.
  expect(await shown({ scope, phase: "connecting", lastKnownSettings: {} })).toContain(
    "The settings",
  );
  expect(await shown({ scope, phase: "offline", lastKnownSettings: null })).toContain(
    "The settings",
  );
});

it("asks for a computer to set up providers on only once the app has looked for its own", async () => {
  const scope = { kind: "all" };
  expect(await shown({ scope, chatsLoaded: false }, Providers)).toBe("");
  expect(await shown({ scope, chatsLoaded: true }, Providers)).toContain("Connect a computer");
});

it.each([Layout, Providers])("keeps a disconnected computer private in %s", async (Page) => {
  const scope = {
    kind: "environment",
    environmentId: "tower",
    environmentIds: ["tower"],
    label: "Example desktop",
  };
  const text = await shown({ scope, chatsLoaded: true, phase: "offline", hideNames: true }, Page);
  expect(text).not.toContain("Example desktop");
  expect(text).toMatch(/Reconnect Computer \w+/);
});

it("waits for the settings after the computer connects instead of asking to reconnect", async () => {
  const scope = {
    kind: "environment",
    environmentId: "tower",
    environmentIds: ["tower"],
    label: "Example desktop",
  };
  expect(await shown({ scope, phase: "connected", awaitingConfig: true })).toContain(
    "Loading settings",
  );
  expect(await shown({ awaitingConfig: false })).toContain("The settings");
});

it("keeps a schedule that is being edited when its computer disconnects", async () => {
  const scope = {
    kind: "environment",
    environmentId: "tower",
    environmentIds: ["tower"],
    label: "Tower",
  };
  await shown({ scope, pathname: "/settings/scheduled-tasks", phase: "connected" });
  const input = container.querySelector("input");
  expect(input).not.toBeNull();
  for (const phase of ["connecting", "offline", "connected"]) {
    await act(async () => {
      state.phase = phase;
      for (const changed of state.readers) changed();
    });
    expect(container.querySelector("input")).toBe(input);
  }
});
