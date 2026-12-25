// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  configure: vi.fn(),
  list: vi.fn(),
  toast: vi.fn(),
  computers: [] as ReadonlyArray<object>,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: h.toast } }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [], isReady: true }),
  usePrimaryEnvironment: () => null,
  usePrimaryEnvironmentId: () => null,
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/device", () => ({
  deviceEnvironment: { configure: "configure", list: "list" },
  useDeviceState: () => ({
    loaded: true,
    state: {
      hosts: [{ id: "local", kind: "local", label: "This machine", platforms: [] }],
      hostStatus: "ready",
      hostStatuses: {},
      devices: [],
      sessions: [],
      supportsToolInspection: true,
    },
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "configure" ? h.configure : h.list),
}));
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (selector?: (settings: unknown) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
  usePrimarySettingsAvailable: () => true,
  useUpdatePrimarySettings: () => vi.fn(),
}));
vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: () => ({ ...DEFAULT_UNIFIED_SETTINGS, enableDeviceSupport: true }),
  useUpdateScopedSettings: () => vi.fn(),
  useScopedSettingsMixed: () => false,
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ control, children }: { control?: ReactNode; children?: ReactNode }) => (
    <div>
      {control}
      {children}
    </div>
  ),
  SettingsUnavailableGroup: ({ children }: { children: ReactNode }) => children,
  SettingResetButton: () => null,
}));
vi.mock("./ProjectDefaultsSettings", () => ({ AgentBrowserAccessRow: () => null }));
// Its actions sit in a popup that this test does not need to open.
vi.mock("../device/DeviceToolVersions", () => ({
  DeviceToolVersions: ({ action }: { action?: ReactNode }) => action ?? null,
}));
vi.mock("./DeviceHostsSettings", () => ({ DeviceHostsSettings: () => null }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: "all" },
    search: {},
    environment: h.computers[0],
    environments: h.computers,
    connectedEnvironments: h.computers,
    targets: [],
  }),
  useOptionalSettingsScope: () => null,
}));

import { IntegrationsSettingsPanel } from "./IntegrationsSettings";

const computer = (environmentId: string, label: string) => ({
  environmentId,
  label,
  connection: { phase: "connected" },
  serverConfig: { settings: { enableDeviceSupport: true } },
});
const refused = AsyncResult.failure(Cause.fail(new Error("The disk is full.")));

let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  h.computers = [computer("mac", "MacBook"), computer("tower", "Tower")];
  h.configure.mockReset();
  h.list.mockReset().mockResolvedValue(refused);
  h.toast.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<IntegrationsSettingsPanel />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("says why a computer did not take the device switch", async () => {
  h.configure.mockImplementation(async ({ environmentId }: { environmentId: string }) =>
    environmentId === "tower" ? refused : AsyncResult.success(undefined),
  );
  await act(async () =>
    document.querySelector<HTMLElement>('[role="switch"][aria-label="Device hub"]')!.click(),
  );
  expect(h.toast).toHaveBeenCalledExactlyOnceWith({
    type: "error",
    title: "Device settings not saved on all computers",
    description: "Tower: The disk is full.",
  });
});

it.each([
  ["Refresh", "Could not check devices"],
  ["Check versions", "Could not check versions"],
])("says that %s failed", async (button, title) => {
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((element) => element.textContent === button)!
      .click(),
  );
  expect(h.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "error", title, description: "The disk is full." }),
  );
});
