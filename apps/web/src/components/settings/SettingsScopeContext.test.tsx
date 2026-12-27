import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const home = EnvironmentId.make("home");
const away = EnvironmentId.make("away");
type Computer = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: string };
  readonly serverConfig: { readonly settings: typeof DEFAULT_SERVER_SETTINGS } | null;
};
const state = vi.hoisted(() => ({ environments: [] as ReadonlyArray<unknown> }));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: state.environments }),
  usePrimaryEnvironmentId: () => home,
}));
vi.mock("../../hooks/usePendingSettings", () => ({
  useWithPendingSettings: <T,>(environments: T) => environments,
  useSaveServerSettings: () => vi.fn(),
}));
vi.mock("./useSettingsProjectGroups", () => ({ useSettingsProjectGroups: () => [] }));

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { useScopedSettings, useScopedSettingsWriteAllowed } from "./useScopedSettings";

const computer = (
  environmentId: EnvironmentId,
  phase: string,
  settings: Partial<typeof DEFAULT_SERVER_SETTINGS> | null,
): Computer => ({
  environmentId,
  label: environmentId,
  connection: { phase },
  serverConfig:
    settings === null ? null : { settings: { ...DEFAULT_SERVER_SETTINGS, ...settings } },
});

let renderer: ReactTestRenderer | undefined;
let shown: string;
function Page() {
  const settings = useScopedSettings();
  const writable = useScopedSettingsWriteAllowed();
  shown = `${settings.addProjectBaseDirectory || "default"}${writable ? "" : ", read only"}`;
  return null;
}
const show = async (...environments: ReadonlyArray<Computer>) => {
  state.environments = environments;
  const page = (
    <SettingsScopeProvider key={JSON.stringify(environments)} search={{}} onChange={vi.fn()}>
      <Page />
    </SettingsScopeProvider>
  );
  await act(async () => {
    if (renderer) renderer.update(page);
    else renderer = create(page);
  });
  return shown;
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  __resetClientSettingsPersistenceForTests();
  vi.unstubAllGlobals();
});

it("keeps showing a computer's settings while its connection is down, not the defaults", async () => {
  const chosen = { addProjectBaseDirectory: "/work" };
  expect(await show(computer(home, "reconnecting", chosen))).toBe("/work, read only");
  // The page speaks for the same computer as before the line dropped.
  expect(
    await show(
      computer(away, "offline", { addProjectBaseDirectory: "/other" }),
      computer(home, "offline", chosen),
    ),
  ).toBe("/work, read only");
  // One that is there goes before one that is not.
  expect(
    await show(
      computer(home, "offline", chosen),
      computer(away, "connected", { addProjectBaseDirectory: "/other" }),
    ),
  ).toContain("/other");
});
