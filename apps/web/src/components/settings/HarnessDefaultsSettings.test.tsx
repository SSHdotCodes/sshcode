// @vitest-environment jsdom
import type { HarnessDefaultsState } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  names: [] as string[],
  state: null as unknown,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("./HarnessComparison", () => ({ HarnessComparison: () => null }));
vi.mock("../HarnessMascot", () => ({ HarnessMascot: () => null }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "mac" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    harnessDefaultsState: () => "state",
    updateHarnessDefaults: { permissionAtom: () => "permission" },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: h.state, error: null, isSuccess: h.state !== null }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    connectedEnvironments: [
      {
        environmentId: "mac",
        label: "Mac",
        serverConfig: {
          settings: { providerInstances: {} },
          providers: h.names.map((name) => ({
            instanceId: name,
            driver: "codex",
            displayName: name,
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gpt-6", name: "GPT-6", isCustom: false, capabilities: null }],
          })),
        },
      },
    ],
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: (row: { title: ReactNode; control?: ReactNode }) => (
    <div>
      <h3>{row.title}</h3>
      {row.control}
    </div>
  ),
  SettingResetButton: () => null,
}));

import { HarnessDefaultsSettings } from "./HarnessDefaultsSettings";

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const show = (names: string[], state: Partial<HarnessDefaultsState> | null) => {
  h.names = names;
  h.state = state;
  return act(async () => root.render(<HarnessDefaultsSettings />));
};
const rows = () => [...document.querySelectorAll("h3")].map((title) => title.textContent);
const fold = () =>
  document.querySelector<HTMLButtonElement>('[aria-label^="Model and effort for each"]');

it("folds many harnesses into one row that names the ones with a choice of their own", async () => {
  const names = ["Work", "Home", "Client", "Local"];
  // The row stands there before the choices arrive, so nothing below it moves.
  await show(names, null);
  expect(rows()).toEqual(["Default harness", "Model and effort"]);
  await show(names, { harnesses: { Client: { model: "gpt-6" } } } as never);
  expect(rows()).toEqual(["Default harness", "Model and effort"]);
  expect(fold()?.textContent).toBe("Set for Client");
  await act(async () => fold()!.click());
  expect(rows()).toEqual(["Default harness", "Model and effort", ...names]);
});

it("shows a few harnesses right away", async () => {
  await show(["Work", "Home"], { harnesses: {} } as never);
  expect(fold()).toBeNull();
  expect(rows()).toEqual(["Default harness", "Work", "Home"]);
});
