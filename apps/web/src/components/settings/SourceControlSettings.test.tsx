// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  environments: [] as Array<{
    environmentId: string;
    label: string;
    connection: { phase: "connected" };
    serverConfig: { settings: ServerSettings };
  }>,
  save: vi.fn(),
  hosts: [] as object[],
}));

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: {
      kind: "all",
      environmentIds: state.environments.map((environment) => environment.environmentId),
    },
    environment: state.environments[0],
    environments: state.environments,
    connectedEnvironments: state.environments,
    target: { ...state.environments[0], settings: state.environments[0]!.serverConfig.settings },
    targets: [],
  }),
  useOptionalSettingsScope: () => null,
}));
vi.mock("../../hooks/usePendingSettings", () => ({ useSaveServerSettings: () => state.save }));
vi.mock("../../hooks/useSettings", () => ({
  mergeEnvironmentSettings: (server: ServerSettings) => server,
  persistClientSettingsPatch: vi.fn(),
  useClientSettings: () => ({}),
  useMigrateModelPreferences: () => undefined,
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
}));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: { discovery: () => null },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          implemented: true,
          status: "available",
          version: Option.none(),
          installHint: "",
        },
      ],
      sourceControlProviders: state.hosts,
    },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("./ProjectDefaultsSettings", () => ({ ProjectDefaultsSettings: () => null }));
vi.mock("./SourceControlWritingSettings", () => ({
  SourceControlWritingSettingsSection: () => null,
}));
vi.mock("./SourceControlHostSettings", () => ({ SourceControlHostSettings: () => null }));
vi.mock("./GitHubAccountSettings", () => ({ GitHubAccountSettings: () => null }));
vi.mock("./GitHubTokenSettings", () => ({ GitHubTokenSettings: () => null }));
vi.mock("./settingsLayout", () => ({
  PolicyTooltip: () => null,
  SettingResetButton: () => null,
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
  SettingsSearchTarget: ({ children }: { children: ReactNode }) => children,
  SettingsSection: ({ children }: { children: ReactNode }) => children,
  useSettingsSearchTargetId: () => "git-fetch-interval",
}));
vi.mock("./settingsSearch", () => ({
  searchableSetting: (id: string) => ({ id, title: id }),
  sourceControlHostSettingsSearchId: (kind: string) => kind,
}));

import { SourceControlSettingsPanel } from "./SourceControlSettings";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.save.mockReset().mockResolvedValue({ _tag: "Success" });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const computer = (id: string, backgroundActivity: ServerSettings["backgroundActivity"]) => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  connection: { phase: "connected" as const },
  serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, backgroundActivity } },
});

it("sets the fetch interval on every computer without copying the first one's other intervals", async () => {
  state.environments = [
    computer("Mac", {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "balanced",
      overrides: { pauseWhenHostLocked: true },
    }),
    computer("Tower", {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: { providerHealthRefreshInterval: Duration.seconds(77) },
    }),
  ];
  await act(async () => root.render(<SourceControlSettingsPanel />));
  const field = container.querySelector<HTMLInputElement>(
    'input[aria-label^="Automatic Git fetch interval"]',
  )!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "90");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => field.blur());

  expect(state.save).toHaveBeenCalledTimes(2);
  const [mac, tower] = state.save.mock.calls.map(
    ([request], index) =>
      applyServerSettingsPatch(
        state.environments[index]!.serverConfig.settings,
        request.input.patch,
      ).backgroundActivity,
  );
  expect(Duration.toSeconds(mac!.overrides.automaticGitFetchInterval!)).toBe(90);
  expect(Duration.toSeconds(tower!.overrides.automaticGitFetchInterval!)).toBe(90);
  expect(tower!.baseProfile).toBe("performance");
  expect(Duration.toSeconds(tower!.overrides.providerHealthRefreshInterval!)).toBe(77);
  expect(tower!.overrides.pauseWhenHostLocked).toBeUndefined();
});

it("warns only about a host whose tool is installed but signed out", async () => {
  const signedOut = {
    status: "unauthenticated",
    account: Option.none(),
    host: Option.none(),
    detail: Option.none(),
  };
  const host = { version: Option.none(), installHint: "Install it.", auth: signedOut };
  state.hosts = [
    { ...host, kind: "github", label: "GitHub", status: "available", executable: "gh" },
    { ...host, kind: "gitlab", label: "GitLab", status: "missing", executable: "glab" },
    { ...host, kind: "bitbucket", label: "Bitbucket", status: "available" },
  ];
  state.environments = [computer("Mac", DEFAULT_SERVER_SETTINGS.backgroundActivity)];
  await act(async () => root.render(<SourceControlSettingsPanel />));
  state.hosts = [];
  expect(container.textContent).toContain("Bitbucket");
  expect(container.textContent?.match(/Not signed in/g)).toHaveLength(1);
  expect(container.querySelectorAll("[aria-hidden].bg-warning")).toHaveLength(1);
});

it("says that GitHub refused the saved token, not to sign in with gh", async () => {
  const detail = "GitHub refused the token saved in Settings.";
  state.hosts = [
    {
      kind: "github",
      label: "GitHub",
      status: "available",
      executable: "gh",
      version: Option.none(),
      installHint: "Install it.",
      auth: {
        status: "unauthenticated",
        account: Option.none(),
        host: Option.some("github.com"),
        detail: Option.some(detail),
      },
    },
  ];
  const mac = computer("Mac", DEFAULT_SERVER_SETTINGS.backgroundActivity);
  mac.serverConfig.settings = applyServerSettingsPatch(mac.serverConfig.settings, {
    sourceControlHosts: { github: { tokens: { "github.com": "saved" } } },
  });
  state.environments = [mac];
  await act(async () => root.render(<SourceControlSettingsPanel />));
  expect(container.textContent).toContain(detail);
  expect(container.textContent).not.toContain("Sign in with the");
  state.hosts = [];
});

it("offers a GitHub token where the gh tool is missing or signed out", async () => {
  const auth = {
    status: "unauthenticated",
    account: Option.none(),
    host: Option.none(),
    detail: Option.none(),
  };
  const host = { version: Option.none(), installHint: "Install it.", auth };
  state.environments = [computer("Mac", DEFAULT_SERVER_SETTINGS.backgroundActivity)];
  for (const status of ["missing", "available"]) {
    state.hosts = [
      { ...host, kind: "github", label: "GitHub", status, executable: "gh" },
      { ...host, kind: "gitlab", label: "GitLab", status, executable: "glab" },
    ];
    await act(async () => root.render(<SourceControlSettingsPanel key={status} />));
    const details = () => container.querySelector('[aria-label="Toggle GitHub details"]')!;
    expect(details().getAttribute("aria-expanded")).toBe("false");
    const buttons = [...container.querySelectorAll("button")].filter(
      (button) => button.textContent === "add a token",
    );
    expect(buttons).toHaveLength(1);
    await act(async () => buttons[0]!.click());
    expect(details().getAttribute("aria-expanded")).toBe("true");
  }
  state.hosts = [];
});
