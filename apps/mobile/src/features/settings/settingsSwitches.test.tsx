// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ServerSettingsError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  save: vi.fn(),
  alert: vi.fn(),
  configs: new Map<string, unknown>(),
}));

vi.mock("react-native", () => ({
  Alert: { alert: h.alert },
  Pressable: () => null,
  StyleSheet: { hairlineWidth: 1 },
}));
vi.mock("expo-haptics", () => ({}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "configs" ? h.configs : AsyncResult.initial()),
  useAtomSet: () => () => undefined,
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({ AppText: () => null }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../lib/thread-summaries", () => ({ threadNeedsYou: () => false }));
vi.mock("../../state/entities", () => ({ useThreadShell: () => null }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: "preferences",
  updateMobilePreferencesAtom: "save-preferences",
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => h.configs } }));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: "configs",
  serverEnvironment: { updateSettings: {}, configValueAtom: () => null },
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(h.configs.keys()),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.save }));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<object>()),
  createEnvironmentRpcCommand: () => ({}),
  createEnvironmentRpcSubscriptionAtomFamily: () => ({}),
}));

import { useAutoModelEnabled } from "../autoModel/AutoModelToggle";
import { useBotsEnabled } from "../bots/state";

let root: Root;
let bots: ReturnType<typeof useBotsEnabled>;
let auto: ReturnType<typeof useAutoModelEnabled>;
function Screen() {
  const currentBots = useBotsEnabled();
  const currentAuto = useAutoModelEnabled(EnvironmentId.make("Mac"));
  return (
    <button
      onClick={() => {
        bots = currentBots;
        auto = currentAuto;
      }}
    />
  );
}
const read = () => act(() => document.querySelector("button")!.click());
const full = AsyncResult.failure(
  Cause.fail(new ServerSettingsError({ settingsPath: "/s.json", operation: "write-file" })),
);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.alert.mockReset();
  // Tower's disk is full; the Mac saves.
  h.save
    .mockReset()
    .mockImplementation(async ({ environmentId }) =>
      environmentId === "Tower" ? full : AsyncResult.success(DEFAULT_SERVER_SETTINGS),
    );
  h.configs.clear();
  for (const label of ["Mac", "Tower"])
    h.configs.set(label, {
      environment: { label, capabilities: { bots: true, autoModelSwitch: true } },
      settings: { ...DEFAULT_SERVER_SETTINGS, bots: { enabled: true, list: [] } },
    });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(() => root.render(<Screen />));
  read();
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("the Bots switch says which computer refused it and shows what is still on", async () => {
  expect(bots.enabled).toBe(true);
  await act(async () => bots.setEnabled(false));
  read();
  expect(h.save).toHaveBeenCalledTimes(2);
  expect(h.alert).toHaveBeenCalledExactlyOnceWith(
    "Setting saved on some computers",
    expect.stringMatching(/^Tower: .*disk/),
  );
  // Tower still has bots on, so the switch must not go on saying "off".
  expect(bots.enabled).toBe(true);
});

it("the Auto model switch says which computer refused it", async () => {
  await act(async () => auto[1](false));
  expect(h.alert).toHaveBeenCalledExactlyOnceWith(
    "Setting saved on some computers",
    expect.stringMatching(/^Tower: .*disk/),
  );
});
