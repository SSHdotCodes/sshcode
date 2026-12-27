// @vitest-environment jsdom
import { DEFAULT_UNIFIED_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ environments: [] as ReadonlyArray<unknown> }));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => [],
}));
vi.mock("../../hooks/usePrivacyMode", () => ({
  usePrivacyMode: () => false,
  usePrivateComputers: (computers: unknown) => computers,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: state.environments, isReady: true }),
  usePrimaryEnvironmentId: () => "mac",
}));
vi.mock("../../state/server", () => ({
  EMPTY_SERVER_PROVIDERS: [],
  serverEnvironment: { providersValueAtom: () => "providers" },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentSessionState: () => ({
    data: { authenticated: true, scopes: ["providers:manage"] },
    hasError: false,
    isPending: false,
  }),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => undefined }));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => DEFAULT_UNIFIED_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
  useUpdateEnvironmentModelPreferences: () => () => undefined,
  useToggleEnvironmentModelFavorite: () => () => undefined,
  usePersistEnvironmentProviderInstanceMutation: () => async () => undefined,
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: (props: { titleAction?: ReactNode; children: ReactNode }) => (
    <section>
      {props.titleAction}
      {props.children}
    </section>
  ),
  SettingsRow: () => null,
  SettingResetButton: () => null,
  PolicyTooltip: () => null,
  useRelativeTimeTick: () => 0,
  useSettingsSearchTargetId: () => null,
}));
vi.mock("./ProviderSettingsForm", () => ({ deriveProviderSettingsFields: () => [] }));
vi.mock("./ProviderSetupSection", () => ({}));
vi.mock("./ProviderAuthenticationSection", () => ({}));
vi.mock("./CodexSetupSection", () => ({}));
vi.mock("./ProviderInstanceCard", () => ({
  ProviderInstanceCard: (props: { mode: string; instanceId: string; onSelect?: () => void }) =>
    props.mode === "list" ? (
      <button onClick={props.onSelect}>Select {props.instanceId}</button>
    ) : (
      <output>{props.instanceId}</output>
    ),
}));
vi.mock("./AddProviderInstanceDialog", () => ({
  AddProviderInstanceDialog: () => <input aria-label="API key" />,
}));
vi.mock("../ProviderUpdatesAction", () => ({ ProviderUpdatesAction: () => null }));
vi.mock("./ApiKeysSettings", () => ({ ApiKeysSettings: () => null }));
vi.mock("./SharedKeysSettings", () => ({ SharedKeysSettings: () => null }));
vi.mock("./UsageProviderSettings", () => ({ UsageProviderSettings: () => null }));

import { ProviderSettingsPanel } from "./ProviderSettingsPanel";

let root: Root;
let host: HTMLElement;

const show = (phase: "connected" | "reconnecting") => {
  state.environments = [
    {
      environmentId: EnvironmentId.make("mac"),
      label: "Mac",
      relayManaged: false,
      displayUrl: null,
      serverConfig: { environment: { platform: { os: "darwin" }, capabilities: {} } },
      connection: { phase, error: null },
      entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
    },
  ];
  return act(async () => root.render(<ProviderSettingsPanel key="panel" {...{ now: phase }} />));
};
const button = (text: string) =>
  [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === text)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("starts another provider at its name without losing the reader's place on refresh", async () => {
  const editor = () =>
    host.querySelector("output")!.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  await show("connected");
  editor().scrollTop = 195;
  await show("connected");
  expect(editor().scrollTop).toBe(195);
  await act(async () => button("Select claudeAgent").click());
  expect(host.querySelector("output")?.textContent).toBe("claudeAgent");
  expect(editor().scrollTop).toBe(0);
});

it("keeps the picked provider and a half-filled dialog while the connection is lost for a moment", async () => {
  await show("connected");
  await act(async () => button("Select claudeAgent").click());
  await act(async () => button("Add provider").click());
  host.querySelector<HTMLInputElement>('[aria-label="API key"]')!.value = "sk-half-typed";

  await show("reconnecting");
  expect(host.textContent).toContain("Provider settings are unavailable");
  expect(button("Select claudeAgent").closest(".hidden")).not.toBeNull();

  await show("connected");
  expect(host.textContent).not.toContain("Provider settings are unavailable");
  expect(button("Select claudeAgent").closest(".hidden")).toBeNull();
  expect(host.querySelector("output")?.textContent).toBe("claudeAgent");
  expect(host.querySelector<HTMLInputElement>('[aria-label="API key"]')?.value).toBe(
    "sk-half-typed",
  );
});
