// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { act, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({ scope: {} as object }));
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
          ? { skills: [{ name: "notes", settingsEnabled: true }], mcpServers: [] }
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
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(["tower"]),
  readEnvironmentScope: () => true,
}));
vi.mock("../../hooks/useSettings", () => ({ usePrimarySettingsAvailable: () => true }));
vi.mock("./useScopedSettings", () => ({
  useClearScopedSettings: () => () => undefined,
  useClearProjectOverrides: () => () => undefined,
}));
vi.mock("./SharedSkillsSettings", () => ({ SharedSkillsSettings: () => null }));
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
    targets: [],
    target: null,
    groups: [],
    scope: h.scope,
  });
  return { useSettingsScope, useOptionalSettingsScope: useSettingsScope };
});

import { ComputerUseSettingsPanel } from "./ComputerUseSettings";
import { ToolsSettingsPanel } from "./ToolsSettings";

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

const labels = [
  "All providers: Ask",
  "Disable all chat tools",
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
