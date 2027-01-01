// @vitest-environment jsdom
import { DEFAULT_UNIFIED_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  environments: [] as ReadonlyArray<unknown>,
  providers: [] as ReadonlyArray<unknown>,
  sent: [] as Array<{ readonly input?: { readonly undoId?: string } }>,
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.providers,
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
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (input: (typeof state.sent)[number]) => {
    state.sent.push(input);
    return { _tag: "Success" };
  },
}));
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
  ProviderInstanceCard: (props: {
    mode: string;
    instanceId: string;
    onSelect?: () => void;
    updateNote?: ReactNode;
  }) =>
    props.mode === "list" ? (
      <button onClick={props.onSelect}>Select {props.instanceId}</button>
    ) : (
      <>
        <output>{props.instanceId}</output>
        <div data-panel>{props.updateNote}</div>
      </>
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
  state.providers = [];
  state.sent = [];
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

const updated = (
  driver: string,
  finishedAt: string,
  update: { readonly message: string; readonly undoId?: string },
  instanceId = driver,
) => ({
  driver,
  instanceId,
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: finishedAt,
  models: [],
  slashCommands: [],
  skills: [],
  updateState: {
    status: update.undoId ? "succeeded" : "failed",
    startedAt: finishedAt,
    finishedAt,
    output: null,
    previousVersion: "1.0.0",
    ...update,
  },
});
const receipts = () => [...host.querySelectorAll('[role="status"]')].map((n) => n.textContent);

it("can undo the picked agent's update after another agent's update came later", async () => {
  state.providers = [
    updated("codex", "2026-04-20T10:00:00.000Z", { message: "Codex updated.", undoId: "undo-c" }),
    updated("claudeAgent", "2026-04-23T10:00:00.000Z", { message: "Claude did not update." }),
  ];
  await show("connected");
  await act(async () => button("Select claudeAgent").click());
  expect(receipts()).toEqual([expect.stringContaining("Claude did not update.")]);
  expect(button("Undo")).toBeUndefined();

  await act(async () => button("Select codex").click());
  expect(receipts()).toEqual([
    expect.stringContaining("Claude did not update."),
    expect.stringContaining("Codex updated."),
  ]);
  // In the picked agent's panel: a line above the list would push it down at each pick.
  expect(host.querySelector("[data-panel]")?.textContent).toContain("Codex updated.");
  await act(async () => button("Undo").click());
  expect(state.sent.filter((sent) => sent.input?.undoId)).toEqual([
    {
      environmentId: "mac",
      input: { provider: "codex", instanceId: "codex", undoId: "undo-c" },
    },
  ]);
});

it("shows one line for an update two accounts share, with the day it happened", async () => {
  const shared = { message: "Codex updated.", undoId: "undo-c" };
  state.providers = [
    updated("codex", "2026-04-20T10:00:00.000Z", shared),
    updated("codex", "2026-04-20T10:00:01.000Z", shared, "codex_work"),
  ];
  await show("connected");
  await act(async () => button("Select codex").click());
  expect(receipts()).toHaveLength(1);
  expect(receipts()[0]).toContain("4/20");
});
