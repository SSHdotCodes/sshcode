import type { ReactElement } from "react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedKeyId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../ui/toast";
import { visitElements } from "../../test/reactElementTree";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const atoms = vi.hoisted(() => ({
  providers: null as ReadonlyArray<ServerProvider> | null,
  providersAtom: Symbol("providers"),
  refreshProviders: Symbol("refreshProviders"),
  updateProvider: Symbol("updateProvider"),
  uninstallAcpRegistryManagedBinary: Symbol("uninstallAcpRegistryManagedBinary"),
  acceptAcpRegistryUrlAuth: Symbol("acceptAcpRegistryUrlAuth"),
}));

const commands = vi.hoisted(() => ({
  refresh: vi.fn(),
  updateProvider: vi.fn(),
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  canManageProviders: true,
  canWriteSettings: true,
}));

const settingsState = vi.hoisted(() => ({
  value: null as UnifiedSettings | null,
  readEnvironmentIds: [] as EnvironmentId[],
  updateEnvironmentIds: [] as EnvironmentId[],
  mutationEnvironmentIds: [] as EnvironmentId[],
  updateSettings: vi.fn(),
  mutateProviderInstance: vi.fn(),
  updateClientSettings: vi.fn(),
}));

const settingsSearchState = vi.hoisted(() => ({
  targetId: null as string | null,
  effects: [] as Array<() => void>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useCallback: reactHookHarness.useCallback,
    useEffect: (effect: () => void) => settingsSearchState.effects.push(effect),
    useMemo: reactHookHarness.useMemo,
    useRef: reactHookHarness.useRef,
    useState: reactHookHarness.useState,
  };
});

vi.mock("./settingsLayout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./settingsLayout")>();
  return {
    ...actual,
    useSettingsSearchTargetId: () => settingsSearchState.targetId,
  };
});

const confirm = vi.hoisted(() => vi.fn());
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));
vi.mock("./SettingsScopeSentence", () => ({ SettingsScopeSentence: () => null }));
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => atoms.providers,
}));

vi.mock("../../state/server", () => ({
  EMPTY_SERVER_PROVIDERS: [],
  serverEnvironment: {
    providersValueAtom: () => atoms.providersAtom,
    settingsValueAtom: () => Atom.make(null),
    refreshProviders: atoms.refreshProviders,
    updateProvider: atoms.updateProvider,
    uninstallAcpRegistryManagedBinary: atoms.uninstallAcpRegistryManagedBinary,
    acceptAcpRegistryUrlAuth: atoms.acceptAcpRegistryUrlAuth,
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (atom: symbol) =>
    atom === atoms.refreshProviders
      ? commands.refresh
      : atom === atoms.uninstallAcpRegistryManagedBinary
        ? commands.uninstall
        : atom === atoms.acceptAcpRegistryUrlAuth
          ? commands.acceptUrlAuth
          : commands.updateProvider,
}));

vi.mock("../../hooks/useSettings", () => ({
  useUpdateClientSettings: () => settingsState.updateClientSettings,
  useEnvironmentSettings: (environmentId: EnvironmentId) => {
    settingsState.readEnvironmentIds.push(environmentId);
    return settingsState.value;
  },
  useUpdateEnvironmentSettings: (environmentId: EnvironmentId) => {
    settingsState.updateEnvironmentIds.push(environmentId);
    return settingsState.updateSettings;
  },
  useUpdateEnvironmentModelPreferences: () => settingsState.updateSettings,
  useToggleEnvironmentModelFavorite: () => () => undefined,
  usePersistEnvironmentProviderInstanceMutation: (environmentId: EnvironmentId) => {
    settingsState.mutationEnvironmentIds.push(environmentId);
    return settingsState.mutateProviderInstance;
  },
}));

vi.mock("../../environments/primary", () => ({
  usePrimarySessionState: () => ({ data: null, error: null, isPending: false, refresh: vi.fn() }),
}));

vi.mock("../../state/session", () => ({
  useEnvironmentSessionState: () => ({ data: null, hasError: false, isPending: true }),
  useEnvironmentScope: (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" &&
    (scope === "providers:manage"
      ? commands.canManageProviders
      : scope === "settings:write"
        ? commands.canWriteSettings
        : scope === "orchestration:read"),
  readEnvironmentScope: (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" &&
    (scope === "providers:manage"
      ? commands.canManageProviders
      : scope === "settings:write"
        ? commands.canWriteSettings
        : scope === "orchestration:read"),
}));

vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));

import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";

const environmentId = EnvironmentId.make("remote-device");
const codexId = ProviderInstanceId.make("codex");
const customId = ProviderInstanceId.make("codex_work");

function provider(): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

function renderPanel(options?: {
  readonly readOnly?: boolean;
  readonly targetInstanceId?: ProviderInstanceId;
}): ReactElement<Record<string, unknown>> {
  hooks.beginRender();
  return EnvironmentProviderSettings({
    environmentId,
    environmentLabel: "Remote device",
    ...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    ...(options?.targetInstanceId === undefined
      ? {}
      : { targetInstanceId: options.targetInstanceId }),
  }) as ReactElement<Record<string, unknown>>;
}

function isRefreshButton(element: ReactElement<Record<string, unknown>>): boolean {
  const children = element.props.children;
  return (
    Array.isArray(children) &&
    children.some(
      (child) =>
        typeof child === "object" &&
        child !== null &&
        (child as ReactElement<Record<string, unknown>>).props?.className === "sr-only" &&
        (child as ReactElement<Record<string, unknown>>).props?.children ===
          "Refresh provider status",
    )
  );
}

function isAddProviderButton(element: ReactElement<Record<string, unknown>>): boolean {
  return element.props["aria-label"] === "Add provider";
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("EnvironmentProviderSettings routing", () => {
  beforeEach(() => {
    hooks.reset();
    atoms.providers = null;
    settingsState.value = DEFAULT_UNIFIED_SETTINGS;
    settingsState.readEnvironmentIds = [];
    settingsState.updateEnvironmentIds = [];
    settingsState.mutationEnvironmentIds = [];
    settingsState.updateSettings.mockReset();
    settingsState.updateClientSettings.mockReset();
    settingsSearchState.targetId = null;
    settingsSearchState.effects = [];
    settingsState.mutateProviderInstance
      .mockReset()
      .mockResolvedValue({ _tag: "Success", value: {} });
    commands.canManageProviders = true;
    commands.canWriteSettings = true;
    commands.refresh.mockReset().mockResolvedValue({ _tag: "Success" });
    commands.updateProvider.mockReset().mockResolvedValue({ _tag: "Success" });
    commands.uninstall.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
    commands.acceptUrlAuth
      .mockReset()
      .mockResolvedValue({ _tag: "Success", value: { accepted: true } });
  });

  it("shows Codex and Claude while hiding untouched disabled provider slots", () => {
    const panel = renderPanel();
    for (const driver of ["codex", "claudeAgent"] as const) {
      expect(
        visitElements(
          panel,
          (element) => element.props.instanceId === driver && element.props.mode === "list",
        ),
      ).not.toBeNull();
    }
    for (const driver of ["cursor", "grok", "pi", "opencode", "antigravity", "stepCode"] as const) {
      expect(
        visitElements(
          panel,
          (element) => element.props.instanceId === driver && element.props.mode === "list",
        ),
      ).toBeNull();
    }
  });

  it("shows the detected Step Code default in provider settings", () => {
    const stepCode = ProviderInstanceId.make("stepCode");
    atoms.providers = [
      {
        ...provider(),
        instanceId: stepCode,
        driver: ProviderDriverKind.make("stepCode"),
        displayName: "Step Code",
        enabled: true,
        installed: true,
        trainsOnContent: true,
      },
    ];
    const row = visitElements(
      renderPanel(),
      (element) => element.props.instanceId === stepCode && element.props.mode === "list",
    );
    expect(row?.props.instance).toMatchObject({
      driver: "stepCode",
      enabled: true,
      trainsOnContent: true,
    });
  });

  it("keeps explicitly configured providers visible when disabled", () => {
    const grokId = ProviderInstanceId.make("grok");
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [grokId]: { driver: ProviderDriverKind.make("grok"), enabled: false },
      },
    };
    const panel = renderPanel();
    expect(
      visitElements(
        panel,
        (element) => element.props.instanceId === grokId && element.props.mode === "list",
      ),
    ).not.toBeNull();
  });

  it("keeps legacy provider configuration visible when disabled", () => {
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("grok")]: {
          driver: ProviderDriverKind.make("grok"),
          enabled: false,
          config: {
            binaryPath: "/custom/grok",
          },
        },
      },
    };
    const panel = renderPanel();
    expect(
      visitElements(
        panel,
        (element) => element.props.instanceId === "grok" && element.props.mode === "list",
      ),
    ).not.toBeNull();
  });

  it("coalesces a nullable provider snapshot before rendering array-backed UI", () => {
    expect(() => renderPanel()).not.toThrow();
    expect(settingsState.readEnvironmentIds).toEqual([environmentId]);
    expect(settingsState.updateEnvironmentIds).toEqual([environmentId]);
    expect(settingsState.mutationEnvironmentIds).toEqual([environmentId]);
  });

  it("routes refresh and provider update commands to the selected environment", async () => {
    atoms.providers = [provider()];
    const panel = renderPanel();
    const refreshButton = visitElements(panel, isRefreshButton);
    expect(refreshButton).not.toBeNull();
    (refreshButton?.props.onClick as (() => void) | undefined)?.();
    await flushPromises();

    expect(commands.refresh).toHaveBeenCalledWith({
      environmentId,
      input: { refreshModels: true },
    });

    const providerCard = visitElements(
      panel,
      (element) =>
        element.props.instanceId === codexId && typeof element.props.onRunUpdate === "function",
    );
    expect(providerCard).not.toBeNull();
    (providerCard?.props.onRunUpdate as (() => void) | undefined)?.();
    await flushPromises();

    expect(commands.updateProvider).toHaveBeenCalledWith({
      environmentId,
      input: { provider: ProviderDriverKind.make("codex"), instanceId: codexId },
    });
  });

  it("says so when the providers could not be checked", async () => {
    commands.refresh.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("The computer did not answer."))),
    );
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("");
    const refreshButton = visitElements(renderPanel(), isRefreshButton);
    (refreshButton?.props.onClick as () => void)();
    await flushPromises();

    expect(toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not check the providers",
      description: "The computer did not answer.",
    });
    toast.mockRestore();
  });

  it("opens the requested provider instance instead of the first provider", () => {
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    atoms.providers = [provider()];
    const panel = renderPanel({ targetInstanceId: customId });
    const editor = visitElements(panel, (element) => element.props.mode === "editor");
    expect(editor?.props.instanceId).toBe(customId);
  });

  it.each([
    [
      "onFavoriteModelsChange",
      { setModelFavorites: [{ provider: codexId, model: "chosen", favorite: true }] },
    ],
    [
      "onHiddenModelsChange",
      { setModelsHidden: [{ provider: codexId, model: "chosen", hidden: true }] },
    ],
    [
      "onModelOrderChange",
      { setProviderModelOrder: { provider: codexId, modelOrder: ["chosen"] } },
    ],
  ])("saves %s on the selected environment for every connected client", (action, expected) => {
    atoms.providers = [provider()];
    const panel = renderPanel();
    const editor = visitElements(
      panel,
      (element) => element.props.instanceId === codexId && element.props.mode === "editor",
    );
    expect(editor).not.toBeNull();
    if (!editor) throw new Error("Provider editor was not rendered");
    (editor.props[action] as (models: string[]) => void)(["chosen"]);
    expect(settingsState.updateSettings).toHaveBeenCalledExactlyOnceWith(expected);
    expect(settingsState.updateClientSettings).not.toHaveBeenCalled();
  });

  it("does not substitute another account when the requested instance was removed", () => {
    atoms.providers = [provider()];
    const panel = renderPanel({ targetInstanceId: customId });
    expect(visitElements(panel, (element) => element.props.mode === "editor")).toBeNull();
    expect(settingsState.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps provider selection available while write controls are read only", () => {
    commands.canWriteSettings = false;
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
      },
    };
    atoms.providers = [provider()];
    let panel = renderPanel({ readOnly: true });

    const inertWrapper = visitElements(panel, (element) => element.props.inert === true);
    expect(inertWrapper).not.toBeNull();

    const customRow = visitElements(
      panel,
      (element) => element.props.instanceId === customId && element.props.mode === "list",
    );
    expect(customRow?.props.readOnly).toBe(true);
    expect(customRow?.props.onSelect).toBeTypeOf("function");
    (customRow?.props.onSelect as (() => void) | undefined)?.();

    panel = renderPanel({ readOnly: true });
    const customEditor = visitElements(
      panel,
      (element) => element.props.instanceId === customId && element.props.mode === "editor",
    );
    expect(customEditor).not.toBeNull();

    const notice = visitElements(panel, (element) => element.props.title === "Limited permissions");
    expect(notice).not.toBeNull();

    expect(visitElements(panel, isRefreshButton)).not.toBeNull();
    expect(visitElements(panel, isAddProviderButton)).toBeNull();
  });

  it("keeps the editable layout interactive when not read only", () => {
    atoms.providers = [provider()];
    const panel = renderPanel();
    expect(visitElements(panel, (element) => element.props.inert === true)).toBeNull();
    expect(
      visitElements(panel, (element) => element.props.title === "Limited permissions"),
    ).toBeNull();
    expect(visitElements(panel, isRefreshButton)).not.toBeNull();
    expect(visitElements(panel, isAddProviderButton)).not.toBeNull();
  });

  it("removes an open add-instance dialog when the provider grant is revoked", () => {
    let panel = renderPanel();
    const add = visitElements(panel, isAddProviderButton);
    if (!add) throw new Error("Missing Add provider action.");
    (add.props.onClick as () => void)();
    panel = renderPanel();
    expect(
      visitElements(panel, (element) => element.type === AddProviderInstanceDialog),
    ).not.toBeNull();

    commands.canManageProviders = false;
    panel = renderPanel({ readOnly: true });
    expect(
      visitElements(panel, (element) => element.type === AddProviderInstanceDialog),
    ).toBeNull();
    expect(settingsState.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps Advanced visible when search targets the provider health interval", () => {
    let panel = renderPanel();
    expect(visitElements(panel, (element) => element.props.title === "Advanced")).not.toBeNull();
    expect(
      visitElements(panel, (element) => element.props.id === "provider-health-check-interval"),
    ).not.toBeNull();

    settingsSearchState.targetId = "provider-health-check-interval";
    panel = renderPanel();
    expect(visitElements(panel, (element) => element.props.title === "Advanced")).not.toBeNull();
    expect(
      visitElements(panel, (element) => element.props.id === "provider-health-check-interval"),
    ).not.toBeNull();
  });

  it("deletes and resets provider configuration without erasing shared preferences", async () => {
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
        },
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
        },
      },
      providerModelPreferences: {
        [customId]: { hiddenModels: ["hidden"], modelOrder: ["model"] },
      },
      favorites: [{ provider: customId, model: "favorite" }],
    };
    let panel = renderPanel();
    const customRow = visitElements(
      panel,
      (element) => element.props.instanceId === customId && element.props.mode === "list",
    );
    (customRow?.props.onSelect as (() => void) | undefined)?.();
    panel = renderPanel();
    const customCard = visitElements(
      panel,
      (element) => element.props.instanceId === customId && element.props.mode === "editor",
    );
    expect(customCard).not.toBeNull();
    (customCard?.props.onDelete as (() => void) | undefined)?.();
    await flushPromises();

    expect(settingsState.mutateProviderInstance).toHaveBeenLastCalledWith({
      operation: "remove",
      instanceId: customId,
    });

    settingsState.mutateProviderInstance.mockClear();
    const defaultRow = visitElements(
      panel,
      (element) => element.props.instanceId === codexId && element.props.mode === "list",
    );
    (defaultRow?.props.onSelect as (() => void) | undefined)?.();
    panel = renderPanel();
    const defaultCard = visitElements(
      panel,
      (element) => element.props.instanceId === codexId && element.props.mode === "editor",
    );
    const resetAction = defaultCard?.props.headerAction;
    const resetButton = visitElements(
      resetAction,
      (element) => typeof element.props.onClick === "function",
    );
    expect(resetButton).not.toBeNull();
    (resetButton?.props.onClick as (() => void) | undefined)?.();
    await flushPromises();

    const [resetMutation, resetPatch] = settingsState.mutateProviderInstance.mock.lastCall ?? [];
    expect(resetMutation).toEqual({ operation: "remove", instanceId: codexId });
    // Removing the instance is the whole reset; shared preferences stay untouched.
    expect(resetPatch ?? {}).toEqual({});
  });

  it("asks before a reset takes saved keys away", async () => {
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          environment: [{ name: "OPENAI_API_KEY", value: "", sensitive: true }],
        },
      },
    };
    const card = visitElements(
      renderPanel(),
      (element) => element.props.instanceId === codexId && element.props.mode === "editor",
    );
    const reset = visitElements(
      card?.props.headerAction,
      (element) => typeof element.props.onClick === "function",
    )?.props.onClick as () => void;

    confirm.mockResolvedValueOnce(false);
    reset();
    await flushPromises();
    expect(confirm.mock.lastCall?.[0]).toBe("Reset Codex?\nIts saved keys are removed too.");
    expect(settingsState.mutateProviderInstance).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    reset();
    await flushPromises();
    expect(settingsState.mutateProviderInstance.mock.lastCall?.[0]).toEqual({
      operation: "remove",
      instanceId: codexId,
    });
  });

  it.each([
    [
      "a password in the provider's own settings",
      "opencode",
      { serverPassword: "saved" },
      [],
      true,
    ],
    [
      "a shared key, which stays",
      "codex",
      {},
      [{ name: "OPENAI_API_KEY", value: "", sensitive: true, sharedKey: SharedKeyId.make("work") }],
      false,
    ],
  ])("a reset knows %s", async (_what, driver, config, environment, asks) => {
    const instanceId = ProviderInstanceId.make(driver);
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          config,
          environment,
        },
      },
    };
    const card = visitElements(
      renderPanel({ targetInstanceId: instanceId }),
      (element) => element.props.instanceId === instanceId && element.props.mode === "editor",
    );
    const reset = visitElements(
      card?.props.headerAction,
      (element) => typeof element.props.onClick === "function",
    )?.props.onClick as () => void;
    confirm.mockClear();
    confirm.mockResolvedValueOnce(false);
    reset();
    await flushPromises();
    expect(confirm).toHaveBeenCalledTimes(asks ? 1 : 0);
    expect(settingsState.mutateProviderInstance).toHaveBeenCalledTimes(asks ? 0 : 1);
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    const panel = renderPanel();
    const card = visitElements(panel, (element) => element.props.instanceId === customId);
    const next = {
      driver: ProviderDriverKind.make("codex"),
      enabled: false,
      displayName: "Work",
    };
    (card?.props.onUpdate as ((instance: typeof next) => void) | undefined)?.(next);
    await flushPromises();

    expect(settingsState.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: next,
        edit: { existing: true, fields: ["enabled"] },
      },
      {},
    );
  });

  it("keeps an unanswered provider rename available to copy even if the editor closed", async () => {
    const instance = { driver: ProviderDriverKind.make("codex"), displayName: "Old" };
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [customId]: instance },
    };
    settingsState.mutateProviderInstance.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("");
    try {
      const panel = renderPanel({ targetInstanceId: customId });
      const card = visitElements(panel, (element) => element.props.mode === "editor");
      const next = { ...instance, displayName: "Night shift" };
      await (card!.props.onUpdate as (instance: typeof next) => Promise<boolean>)(next);
      expect(toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          description: "Night shift",
          timeout: 0,
          title: expect.stringMatching(/check/i),
        }),
      );
      expect(JSON.stringify(toast.mock.calls[0]![0].data)).not.toContain("Night shift");
    } finally {
      toast.mockRestore();
    }
  });

  it("keeps a typed provider name next to the reason when the computer refuses it", async () => {
    const instance = { driver: ProviderDriverKind.make("codex"), displayName: "Old" };
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [customId]: instance },
    };
    settingsState.mutateProviderInstance.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: "mac",
            message: "Mac was not connected.",
            notSent: true,
          }),
        ),
      ),
    );
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("");
    try {
      const panel = renderPanel({ targetInstanceId: customId });
      const card = visitElements(panel, (element) => element.props.mode === "editor");
      const next = { ...instance, displayName: "Night shift" };
      await (card!.props.onUpdate as (instance: typeof next) => Promise<boolean>)(next);
      expect(toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          description: "Night shift",
          title: "Could not update provider instance: Mac was not connected.",
        }),
      );
    } finally {
      toast.mockRestore();
    }
  });

  it.each(["remove", "cleanup"] as const)(
    "warns once after an unanswered provider %s",
    async (step) => {
      const id = ProviderInstanceId.make("acpRegistry_kilo_one");
      settingsState.value = {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            config: { agentId: "kilo" },
          },
        },
      };
      (step === "remove"
        ? settingsState.mutateProviderInstance
        : commands.uninstall
      ).mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
      const toast = vi.spyOn(toastManager, "add").mockReturnValue("");
      try {
        const panel = renderPanel({ targetInstanceId: id });
        const card = visitElements(panel, (element) => element.props.mode === "editor");
        await (card!.props.onDelete as () => Promise<void>)();
        expect(commands.uninstall).toHaveBeenCalledTimes(step === "remove" ? 0 : 1);
        expect(toast).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: "warning",
            description: expect.stringMatching(/files/),
          }),
        );
      } finally {
        toast.mockRestore();
      }
    },
  );

  it("lets the server decide managed ACP cleanup after an atomic delete", async () => {
    const firstId = ProviderInstanceId.make("acpRegistry_kilo_one");
    const secondId = ProviderInstanceId.make("acpRegistry_kilo_two");
    const registryInstance = {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      config: { agentId: "kilo" },
    };
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [firstId]: registryInstance,
        [secondId]: registryInstance,
      },
    };
    let panel = renderPanel();
    const row = visitElements(
      panel,
      (element) => element.props.instanceId === firstId && element.props.mode === "list",
    );
    (row?.props.onSelect as (() => void) | undefined)?.();
    panel = renderPanel();
    const card = visitElements(
      panel,
      (element) => element.props.instanceId === firstId && element.props.mode === "editor",
    );
    (card?.props.onDelete as (() => void) | undefined)?.();
    await flushPromises();

    expect(settingsState.mutateProviderInstance).toHaveBeenCalledWith({
      operation: "remove",
      instanceId: firstId,
    });
    expect(commands.uninstall).toHaveBeenCalledWith({
      environmentId,
      input: { agentId: "kilo" },
    });
  });

  it("keeps the signed-in ACP account visible when login methods are no longer advertised", () => {
    const instanceId = ProviderInstanceId.make("acpRegistry_devin");
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "devin" },
        },
      },
    };
    atoms.providers = [
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "authenticated", canLogout: false },
        setup: { canAuthenticate: false, canInstall: false },
      },
    ];
    const panel = renderPanel({ targetInstanceId: instanceId });
    expect(
      visitElements(
        panel,
        (element) =>
          typeof element.type === "function" &&
          element.type.name === "ProviderAuthenticationSection",
      ),
    ).not.toBeNull();
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    settingsState.value = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    atoms.providers = [
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ];

    const panel = renderPanel();
    const card = visitElements(panel, (element) => element.props.instanceId === instanceId);
    (card?.props.onAcceptUrlAuth as ((candidate: typeof action) => void) | undefined)?.(action);
    await flushPromises();

    expect(commands.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });
});
