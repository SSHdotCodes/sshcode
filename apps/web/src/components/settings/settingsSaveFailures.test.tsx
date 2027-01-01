// @vitest-environment jsdom
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { toast, confirm, settings, atoms } = vi.hoisted(() => ({
  toast: vi.fn(),
  confirm: vi.fn(),
  settings: { current: {} as Record<string, unknown> },
  atoms: {
    config: { environment: { platform: { os: "darwin" } } },
    providers: [],
    allowed: true,
  } as Record<string, unknown>,
}));

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: string) => atoms[atom],
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));
vi.mock("../ui/toast", () => ({ toastManager: { add: toast } }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: { permissionAtom: () => "allowed" },
    refreshProviders: {},
    checkOtlpEndpoint: { permissionAtom: () => "allowed" },
    configValueAtom: () => "config",
    providersValueAtom: () => "providers",
  },
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
const save = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => save }));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: (_id: string, select?: (value: unknown) => unknown) =>
    select ? select(settings.current) : settings.current,
  useUpdateEnvironmentSettings: () => vi.fn(),
}));
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: (select: (value: unknown) => unknown) => select(settings.current),
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: "environment" },
    environment: {
      environmentId: "computer",
      label: "Computer",
      serverConfig: { environment: { capabilities: {} } },
    },
  }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ control, children }: { control: ReactNode; children: ReactNode }) => (
    <div>
      {control}
      {children}
    </div>
  ),
}));

import { AddCodexAccountDialog } from "./AddCodexAccountDialog";
import { GitHubAccountSettings } from "./GitHubAccountSettings";
import { GitHubTokenSettings } from "./GitHubTokenSettings";
import { SourceControlHostSettings } from "./SourceControlHostSettings";
import { TelemetryExportSettings } from "./TelemetryExportSettings";
import { UsageProviderSettings } from "./UsageProviderSettings";

const environmentId = EnvironmentId.make("computer");
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  toast.mockReset();
  save
    .mockReset()
    .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("The disk is full."))));
  confirm.mockReset().mockResolvedValue(true);
  settings.current = { ...DEFAULT_UNIFIED_SETTINGS };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const show = (node: ReactNode) => act(async () => root.render(node));
const click = (element: Element) => act(async () => (element as HTMLElement).click());
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === text)!;
const type = (selector: string, value: string) =>
  act(async () => {
    const field = document.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

const host = sourceControlClients.find("bitbucket")!;

it("adding a ChatGPT account leaves a provider added in another window in place", async () => {
  await show(
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={vi.fn()}
      renderSetup={() => null}
    />,
  );
  const id = ProviderInstanceId.make("other");
  const other = { driver: ProviderDriverKind.make("codex"), displayName: "Other" };
  const latest = { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [id]: other } };
  await click(button("Continue"));
  const { patch, providerInstanceMutation } = save.mock.calls[0]![0].input;
  expect(applyServerSettingsPatch(latest, patch).providerInstances[id]).toEqual(other);
  expect(providerInstanceMutation).toMatchObject({
    operation: "create",
    instance: { displayName: "ChatGPT - Personal", driver: "codex" },
  });
});

it.each<[string, () => Promise<void>]>([
  [
    "Could not save the GitHub token",
    async () => {
      await show(<GitHubTokenSettings environmentId={environmentId} onSaved={vi.fn()} />);
      await type('input[type="password"]', "made-up-token");
      await click(button("Save"));
      // It stays, so it can be saved again.
      expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe(
        "made-up-token",
      );
    },
  ],
  [
    "Could not save the GitHub account choice",
    async () => {
      await show(
        <GitHubAccountSettings
          environmentId={environmentId}
          auth={
            {
              status: "authenticated",
              accounts: [
                { host: "github.com", account: "octo", active: true, authenticated: true },
              ],
            } as never
          }
          onSaved={vi.fn()}
        />,
      );
      await click(document.querySelector('[role="switch"]')!);
    },
  ],
  [
    `Could not save the ${host.label} settings`,
    async () => {
      settings.current = {
        ...settings.current,
        sourceControlHosts: { [host.kind]: { token: "set" } },
      };
      await show(
        <SourceControlHostSettings
          environmentId={environmentId}
          definition={host as never}
          onSaved={vi.fn()}
        />,
      );
      await click(button("Remove"));
    },
  ],
  [
    "Could not change Cursor account usage",
    async () => {
      await show(
        <UsageProviderSettings
          environmentId={environmentId}
          environmentLabel="Computer"
          sources={{}}
          cursorKeychainUsageEnabled={false}
          readOnly={false}
        />,
      );
      await click(document.querySelector('[role="switch"]')!);
    },
  ],
  [
    "Could not save the export endpoints",
    async () => {
      await show(<TelemetryExportSettings />);
      await type("#otlpTracesUrl", "http://localhost:4318/v1/traces");
      await click(button("Save"));
    },
  ],
  [
    "Could not add the ChatGPT account",
    async () => {
      await show(
        <AddCodexAccountDialog
          environmentId={environmentId}
          onClose={vi.fn()}
          renderSetup={() => null}
        />,
      );
      await click(button("Continue"));
    },
  ],
])("%s, with the reason", async (title, attempt) => {
  await attempt();
  expect(toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "error", title, description: "The disk is full." }),
  );
});

it.each<[string, () => ReactNode]>([
  [
    "github.com",
    () => {
      settings.current = {
        ...settings.current,
        sourceControlHosts: { github: { tokens: { "github.com": "set" } } },
      };
      return <GitHubTokenSettings environmentId={environmentId} onSaved={vi.fn()} />;
    },
  ],
  [
    host.label,
    () => {
      settings.current = {
        ...settings.current,
        sourceControlHosts: { [host.kind]: { token: "set" } },
      };
      return (
        <SourceControlHostSettings
          environmentId={environmentId}
          definition={host as never}
          onSaved={vi.fn()}
        />
      );
    },
  ],
])("asks before the saved key of %s is erased", async (name, node) => {
  await show(node());
  confirm.mockResolvedValueOnce(false);
  await click(button("Remove"));
  expect(confirm.mock.lastCall?.[0]).toContain(name);
  expect(toast).not.toHaveBeenCalled();
  await click(button("Remove"));
  expect(toast).toHaveBeenCalledOnce();
});

it("keeps a host's plain text after a lost reply without putting it in the warning", async () => {
  save.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  await show(
    <SourceControlHostSettings
      environmentId={environmentId}
      definition={host as never}
      onSaved={vi.fn()}
    />,
  );
  const selector = 'input[placeholder="you@example.com"]';
  const field = document.querySelector<HTMLInputElement>(selector)!;
  await act(async () => field.focus());
  await type(selector, "person@example.com");
  await act(async () => field.blur());
  expect(field.value).toBe("person@example.com");
  expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "warning" }));
  expect(JSON.stringify(toast.mock.calls)).not.toContain("person@example.com");
});

it("does not create another ChatGPT account when Continue lost its answer", async () => {
  save
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    .mockResolvedValueOnce(AsyncResult.success({}));
  const onAccountCreated = vi.fn();
  await show(
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={vi.fn()}
      renderSetup={() => null}
      onAccountCreated={onAccountCreated}
    />,
  );
  await click(button("Continue"));
  await click(button("Continue"));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  expect(toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "warning", description: expect.stringMatching(/check/i) }),
  );
  expect(onAccountCreated).toHaveBeenCalledOnce();
});

it("goes on with the ChatGPT account that was added although the answer got lost", async () => {
  save.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  const dialog = () => (
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={vi.fn()}
      renderSetup={(instanceId) => <p>Sign in to {instanceId}</p>}
    />
  );
  try {
    await show(dialog());
    await click(button("Continue"));
    const id = save.mock.calls[0]![0].input.providerInstanceMutation.instanceId;
    // The computer is back and lists it. A second request for it would be refused.
    atoms.providers = [
      { instanceId: id, driver: "codex", setup: {}, auth: { status: "unauthenticated" } },
    ];
    await show(dialog());
    if (button("Continue")) await click(button("Continue"));
    expect(document.body.textContent).toContain(`Sign in to ${id}`);
    expect(save).toHaveBeenCalledOnce();
  } finally {
    atoms.providers = [];
  }
});
