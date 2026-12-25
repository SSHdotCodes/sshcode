// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  chatsLoaded: false,
  scope: {} as Record<string, unknown>,
  phase: "connecting",
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: { component: () => ReactNode }) => ({
    options,
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
  useLocation: (options?: { select: (location: unknown) => unknown }) => {
    const location = { pathname: "/settings/general", hash: "", state: {} };
    return options ? options.select(location) : location;
  },
  Outlet: () => <p>The settings</p>,
  redirect: vi.fn(),
}));
vi.mock("./SettingsScopeContext", () => ({
  SettingsScopeProvider: ({ children }: { children: ReactNode }) => children,
  useSettingsScope: () => ({
    search: {},
    scope: state.scope,
    environment: null,
    connectedEnvironments: state.phase === "connected" ? [{}] : [],
  }),
}));
vi.mock("./ProviderSettingsPanel", () => ({ ProviderSettingsPanel: () => null }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentPending: () => !state.chatsLoaded,
  useEnvironments: () => ({
    environments: [{ environmentId: "tower", connection: { phase: state.phase } }],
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
  const scope = { kind: "environment", environmentId: "tower", label: "Tower" };
  expect(await shown({ scope, phase: "connecting" })).not.toContain("Reconnect Tower");
  expect(await shown({ scope, phase: "offline" })).toContain("Reconnect Tower");
  expect(await shown({ scope, phase: "connected" })).toContain("The settings");
});

it("asks for a computer to set up providers on only once the app has looked for its own", async () => {
  const scope = { kind: "all" };
  expect(await shown({ scope, chatsLoaded: false }, Providers)).toBe("");
  expect(await shown({ scope, chatsLoaded: true }, Providers)).toContain("Connect a computer");
});
