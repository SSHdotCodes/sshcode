// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { act, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ scope: {} as object, update: vi.fn(), targets: [] as object[] }));
const tool = {
  name: "ask_user",
  title: "Ask",
  description: "Asks.",
  group: "chat",
  readonly: true,
};

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "settings" ? DEFAULT_SERVER_SETTINGS : true),
}));
vi.mock("../../state/server", () => {
  const command = { permissionAtom: () => "permission" };
  return {
    serverEnvironment: {
      settingsValueAtom: () => "settings",
      updateSettings: command,
      agentMcpServers: command,
      sharedSkillsCommand: command,
      agentTokenCost: () => null,
      toolsList: () => "skills",
    },
    agentToolsEnvironment: { state: () => "tools", refresh: {} },
    computerUseEnvironment: {
      state: () => "computer-use",
      setup: command,
      stop: command,
      resume: command,
      refresh: {},
    },
  };
});
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => ({
    data:
      query === "tools"
        ? { tools: [tool], policy: DEFAULT_SERVER_SETTINGS.agentToolPolicy }
        : query === "skills"
          ? { skills: [{ name: "notes", settingsEnabled: true, providers: [] }], mcpServers: [] }
          : null,
    error: null,
    isPending: false,
    isSuccess: false,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => null,
  usePrimaryEnvironment: () => null,
  useEnvironment: () => null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(["tower"]),
  readEnvironmentScope: () => true,
}));
vi.mock("../../hooks/useSettings", () => ({ usePrimarySettingsAvailable: () => true }));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: (select: (settings: typeof DEFAULT_SERVER_SETTINGS) => unknown) =>
    select(DEFAULT_SERVER_SETTINGS),
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => h.update,
  useClearScopedSettings: () => () => undefined,
  useClearProjectOverrides: () => () => undefined,
}));
vi.mock("../../state/useSharedSkills", () => ({ useSharedSkillsCatalog: () => ({ skills: [] }) }));
vi.mock("./SettingsScopeSentence", () => ({ SettingsScopeSentence: () => null }));
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => "",
  useNavigate: () => () => undefined,
}));
vi.mock("./SettingsScopeContext", () => {
  const environment = {
    environmentId: "tower",
    label: "Tower",
    serverConfig: {
      settings: DEFAULT_SERVER_SETTINGS,
      environment: { platform: { machine: "server" } },
      providers: [],
      agentToolsSettings: true,
      mcpServerSettings: true,
      computerUse: true,
    },
  };
  const useSettingsScope = () => ({
    environment,
    environments: [environment],
    connectedEnvironments: [environment],
    targets: h.targets,
    target: null,
    groups: [],
    scope: h.scope,
  });
  return { useSettingsScope, useOptionalSettingsScope: useSettingsScope };
});

import { AgentsSettings } from "./AgentsSettings";
import { SettingsRow } from "./settingsLayout";
import { ComputerUseSettingsPanel } from "./ComputerUseSettings";
import { ToolsSettingsPanel } from "./ToolsSettings";

let root: Root;
beforeEach(() => {
  h.targets = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const labels = [
  "All providers: Ask",
  "All providers: all chat tools",
  "Disable all SSHCode tools globally",
  "Start agents with notes",
  "Enable Computer use",
];
async function lockedAt(scope: { readonly kind: string; readonly [key: string]: unknown }) {
  h.scope = scope;
  // The scope above is not a real context, so each one gets its own mount.
  await act(async () =>
    root.render(
      <Fragment key={scope.kind}>
        <ToolsSettingsPanel />
        <ComputerUseSettingsPanel />
      </Fragment>,
    ),
  );
  await act(async () => {
    for (const group of document.querySelectorAll<HTMLElement>("h3 button[aria-expanded=false]"))
      group.click();
  });
  return labels.map((label) => {
    const control = document.querySelector(`[aria-label="${label}"]`);
    if (!control) throw new Error(`Missing ${label}`);
    return control.closest("[inert]") !== null;
  });
}

it("locks choices that cover every project while a single project is picked", async () => {
  const environmentIds = [EnvironmentId.make("tower")];
  expect(await lockedAt({ kind: "environment", environmentIds, label: "Tower" })).toEqual(
    labels.map(() => false),
  );
  expect(await lockedAt({ kind: "project", environmentIds, members: [] })).toEqual(
    labels.map(() => true),
  );
});

it("does not offer to reset the computer's checks from a project", async () => {
  const render = async (kind: string) => {
    h.scope = { kind, environmentIds: ["tower"] };
    await act(async () =>
      root.render(
        <SettingsRow
          key={kind}
          title="Background activity"
          serverScoped
          settingKeys={["backgroundActivity"]}
          resetAction={<button>Reset checks</button>}
        />,
      ),
    );
    return document.body.textContent;
  };
  expect(await render("environment")).toContain("Reset checks");
  expect(await render("project")).not.toContain("Reset checks");
});

it("names both changes before a project reset clears the writing style and template choice", async () => {
  h.scope = { kind: "project", environmentIds: ["tower"] };
  h.targets = [
    {
      environmentId: "tower",
      projectId: "sample",
      label: "Computer",
      settings: DEFAULT_SERVER_SETTINGS,
      sources: { sourceControlWritingStyle: "project" },
    },
  ];
  await act(async () =>
    root.render(
      <SettingsRow
        title="Follow change request templates"
        serverScoped
        settingKeys={["sourceControlWritingStyle"]}
      />,
    ),
  );
  expect(document.querySelector('[aria-label^="Reset"]')?.getAttribute("aria-label")).toMatch(
    /writing style and templates/i,
  );
});

it("cannot unlock and edit agent behavior for just one checkout", async () => {
  const edit = async (kind: string) => {
    h.scope = { kind, environmentIds: ["tower"] };
    await act(async () => root.render(<AgentsSettings key={kind} />));
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Unlock agent settings"]')?.click(),
    );
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((item) => item.textContent === "Detailed")!
        .click(),
    );
  };
  await edit("checkout");
  expect(h.update).not.toHaveBeenCalled();
  await edit("environment");
  expect(h.update).toHaveBeenCalledExactlyOnceWith({ agentBehavior: { replies: "detailed" } });
});
