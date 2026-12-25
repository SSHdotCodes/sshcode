// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ hidden: false, hydrated: true }));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hidden }),
  useClientSettingsHydrated: () => state.hydrated,
  getClientSettings: () => ({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hidden }),
  clientSettingsHydrated: () => state.hydrated,
}));

import { privateNameNow, usePrivacyLabel, usePrivateComputers } from "./usePrivacyMode";

it("gives a list of computers the names the rest of the window shows them under", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const computers = [
    { environmentId: EnvironmentId.make("mac"), label: "Sam's Mac", connected: true },
    { environmentId: EnvironmentId.make("tower"), label: "Tower", connected: false },
  ];
  let shown: ReadonlyArray<(typeof computers)[number]> = [];
  let elsewhere = "";
  function Probe() {
    shown = usePrivateComputers(computers);
    elsewhere = usePrivacyLabel()("Computer", "mac", "Sam's Mac");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = () => act(() => root.render(<Probe />));
  try {
    render();
    // The very same list, so nothing that depends on it runs again.
    expect(shown).toBe(computers);
    expect(privateNameNow("Computer", "mac", "Sam's Mac")).toBe("Sam's Mac");
    state.hidden = true;
    render();
    expect(shown.map((computer) => computer.label).join()).not.toMatch(/Mac|Tower/);
    expect(shown[0]!.label).toBe(elsewhere);
    // A question asked from a click uses the same name.
    expect(privateNameNow("Computer", "mac", "Sam's Mac")).toBe(elsewhere);
    expect(shown.map(({ environmentId, connected }) => [environmentId, connected])).toEqual([
      ["mac", true],
      ["tower", false],
    ]);
    // Until the saved choice is known, a name could be one the user asked to hide.
    state.hidden = false;
    state.hydrated = false;
    render();
    expect(shown[0]!.label).toBe(elsewhere);
    expect(privateNameNow("Computer", "mac", "Sam's Mac")).toBe(elsewhere);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
