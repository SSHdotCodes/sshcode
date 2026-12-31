// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));

const h = vi.hoisted(() => ({ atoms: {} as Record<string, unknown>, save: vi.fn(), ask: vi.fn() }));

vi.mock("@effect/atom-react", () => ({ useAtomValue: (atom: string) => h.atoms[atom] }));
vi.mock("@tanstack/react-router", () => ({ Link: () => null }));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: h.ask }));
vi.mock("../../state/server", () => ({
  modelRankingsEnvironment: { stateAtom: () => "state", save: {}, discard: {} },
  subagentRankingsEnvironment: { snapshotAtom: () => "evidence" },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.save }));
vi.mock("./ScopedSwitch", () => ({ ScopedSwitch: () => null }));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => ({}),
  useUpdateScopedSettings: () => vi.fn(),
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    environment: {
      environmentId: "computer",
      serverConfig: { modelFamilyRankings: true, providers: [] },
    },
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSearchTarget: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsRow: () => null,
  SettingsSection: (props: { headerAction?: ReactNode; children: ReactNode }) => (
    <section>
      {props.headerAction}
      {props.children}
    </section>
  ),
}));

import { ModelRankingsSettings } from "./ModelRankingsSettings";

it("asks before a ranking made by hand is reset or deleted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rankings = [
    {
      id: "poems",
      name: "Poems",
      entries: [{ id: "a", family: "sonnet", label: "Sonnet", tier: "S", note: "Rhymes well" }],
      order: ["a"],
      comparisons: [],
    },
  ];
  h.atoms = {
    evidence: null,
    state: {
      rankings,
      baseRankings: rankings,
      canWrite: true,
      saving: false,
      settings: DEFAULT_SERVER_SETTINGS,
    },
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<ModelRankingsSettings />));
  const press = (text: string) =>
    act(async () =>
      [...host.querySelectorAll("button")].find((button) => button.textContent === text)!.click(),
    );
  await press("Poems");
  for (const action of ["Reset", "Delete category"]) {
    h.save.mockClear();
    h.ask.mockResolvedValueOnce(false);
    await press(action);
    expect(h.ask.mock.lastCall?.[0]).toContain("Poems?");
    expect(h.save).not.toHaveBeenCalled();
    h.ask.mockResolvedValueOnce(true);
    await press(action);
    expect(h.save).toHaveBeenCalledOnce();
  }
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
