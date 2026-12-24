import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("~/state/server", () => ({ serverEnvironment: {} }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { pendingSettingsAtom } from "~/state/pendingSettings";
import { useWithPendingSettings } from "./usePendingSettings";

afterEach(() => vi.unstubAllGlobals());

it("puts an unconfirmed edit on its own computer only, and hands back the same list without one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const mac = EnvironmentId.make("mac");
  const environments = [mac, EnvironmentId.make("tower")].map((environmentId) => ({
    environmentId,
    serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, handoffBriefEnabled: false } },
  }));
  let shown: ReadonlyArray<(typeof environments)[number]> = [];
  function Host() {
    shown = useWithPendingSettings(environments);
    return null;
  }
  await act(() => {
    create(
      <RegistryContext.Provider value={registry}>
        <Host />
      </RegistryContext.Provider>,
    );
  });
  expect(shown).toBe(environments);
  await act(() => registry.set(pendingSettingsAtom(mac), [{ handoffBriefEnabled: true }]));
  expect(shown.map((entry) => entry.serverConfig.settings.handoffBriefEnabled)).toEqual([
    true,
    false,
  ]);
  expect(shown[1]).toBe(environments[1]);
});
