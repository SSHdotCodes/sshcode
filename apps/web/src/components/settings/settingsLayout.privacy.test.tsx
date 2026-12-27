// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ project: false, select: vi.fn() }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => null,
  usePrimaryEnvironment: () => null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(["machine"]),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true }),
  useClientSettingsHydrated: () => true,
  usePrimarySettingsAvailable: () => true,
}));
vi.mock("./useScopedSettings", () => ({
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));
vi.mock("./SettingsScopeSentence", () => ({ SettingsScopeSentence: () => null }));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { first: { defaultAutoPull: true } },
    };
    const environment = {
      environmentId: "machine",
      label: "Example desktop",
      serverConfig: { settings, environment: { platform: {} } },
    };
    return {
      groups: [
        {
          projectKey: "group",
          displayName: "Example repo",
          memberProjects: [{ environmentId: "machine", id: "first" }],
        },
      ],
      environments: [environment],
      connectedEnvironments: [environment],
      scope: { kind: state.project ? "project" : "all", environmentIds: ["machine"] },
      targets: [
        {
          ...environment,
          projectId: state.project ? "second" : null,
          settings,
          sources: { defaultAutoPull: "environment" },
        },
      ],
      search: {},
      selectScope: state.select,
    };
  },
}));

import { SettingsRow } from "./settingsLayout";

it("uses aliases in the inheritance menu and tooltip while opening the actual project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const row = () => <SettingsRow title="Pull" serverScoped settingKeys={["defaultAutoPull"]} />;
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label*="Show where"]')!;
  try {
    await act(async () => root.render(row()));
    await act(async () => trigger().click());
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).not.toContain("Example");
    expect(dialog.querySelector("h4")?.textContent).toMatch(/^Computer \w+$/);
    const project = dialog.querySelector<HTMLButtonElement>("li button")!;
    expect(project.textContent).toMatch(/^Project \w+$/);
    await act(async () => project.click());
    expect(state.select).toHaveBeenCalledWith({ project: "group" });
    state.project = true;
    await act(async () => root.render(row()));
    expect(trigger().getAttribute("aria-label")).toMatch(/^Inherited from Computer \w+\./);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
