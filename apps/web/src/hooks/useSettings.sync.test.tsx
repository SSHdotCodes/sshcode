import { RegistryContext } from "@effect/atom-react";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = vi.hoisted(() => ({
  registry: null as AtomRegistry.AtomRegistry | null,
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  environments: [] as Array<{
    environmentId: EnvironmentId;
    label: string;
    connection: { phase: "connected" | "disconnected" };
    serverConfig: {
      environment: { capabilities: { threadAutoSettlement: boolean } };
      settings: typeof DEFAULT_SERVER_SETTINGS;
    };
  }>,
  settings: null as Atom.Atom<ServerSettings | null> | null,
  persist: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("~/connection/runtime", () => ({ connectionAtomRuntime: undefined }));
vi.mock("@t3tools/client-runtime/state/session", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
  }),
}));
vi.mock("~/rpc/atomRegistry", () => ({
  get appAtomRegistry() {
    return state.registry;
  },
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: state.environments }),
  usePrimaryEnvironment: () =>
    state.environments.find((environment) => environment.environmentId === primaryId) ?? null,
}));
vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: { setClientSettings: async () => {} } }),
}));
vi.mock("~/state/server", () => ({
  get environmentServerConfigsAtom() {
    return Atom.make(
      new Map(
        state.environments.map(({ environmentId, label }) => [
          environmentId,
          { environment: { label, capabilities: { autoModelSwitch: true } } },
        ]),
      ),
    );
  },
  serverEnvironment: {
    updateSettings: Symbol("updateSettings"),
    settingsValueAtom: () => state.settings,
  },
  primaryServerSettingsAtom: undefined,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.persist }));
vi.mock("~/components/ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("~/themePalette", () => ({}));
vi.mock("./useTheme", () => ({}));

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  useUpdatePrimarySettings,
  useSetAutoModelEnabled,
} from "./useSettings";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const patch = { sidebarAutoSettleOnMerge: false } satisfies ServerSettingsPatch;
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
let renderer: ReactTestRenderer | undefined;

function SettingsEditor({ edit }: { edit: ServerSettingsPatch }) {
  const updateSettings = useUpdatePrimarySettings();
  return <button onClick={() => updateSettings(edit)}>Save shared setting</button>;
}

function saveSharedSettings() {
  renderer!.root.findByType("button").props.onClick();
}

async function mountEditor(edit: ServerSettingsPatch = patch) {
  await act(() => {
    renderer = create(
      <RegistryContext.Provider value={state.registry!}>
        <SettingsEditor edit={edit} />
      </RegistryContext.Provider>,
    );
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.registry = AtomRegistry.make();
  state.settings = Atom.make<ServerSettings | null>(DEFAULT_SERVER_SETTINGS);
  state.sessions.clear();
  state.sessions.set(
    primaryId,
    Atom.make<SessionResult>(AsyncResult.success(session([AuthSettingsWriteScope]))),
  );
  state.sessions.set(remoteId, Atom.make<SessionResult>(AsyncResult.initial()));
  state.environments = [primaryId, remoteId].map((environmentId) => ({
    environmentId,
    label: environmentId,
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { threadAutoSettlement: true } },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  }));
  state.persist.mockReset();
  state.persist.mockResolvedValue(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
  state.toast.mockReset();
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  try {
    // The fake server answers writes without sending a settings snapshot. Expire
    // the pending edits while the registry they update is still alive.
    await vi.runOnlyPendingTimersAsync();
  } finally {
    state.registry?.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

describe("shared settings writes", () => {
  it("does not claim Save not confirmed when the computer was unavailable before sending", async () => {
    await mountEditor({
      projectSettingsOverrideKeys: ["providerInstances"],
      projectSettingsOverrides: { [ProjectId.make("sample")]: null },
    });
    // Disconnected client: nothing left this device.
    state.persist.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: "sample",
            message: "Office is not connected.",
            notSent: true,
          }),
        ),
      ),
    );
    await act(async () => saveSharedSettings());
    expect(state.toast.mock.calls[0]![0].title).toBe("Setting not saved");
  });

  it("asks to check a local setting when the save lost its reply", async () => {
    await mountEditor({
      projectSettingsOverrideKeys: ["providerInstances"],
      projectSettingsOverrides: { [ProjectId.make("sample")]: null },
    });
    state.persist.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(Object.assign(new Error("socket"), { _tag: "RpcClientError" })),
      ),
    );
    await act(async () => saveSharedSettings());
    expect(state.toast).toHaveBeenCalledOnce();
    expect(state.toast.mock.calls[0]![0]).toMatchObject({
      title: "Save not confirmed",
      description: "Check the setting on primary before trying again.",
    });
  });

  it("names confirmed and interrupted saves once, also with names hidden", async () => {
    await mountEditor();
    state.persist.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await act(async () => saveSharedSettings());
    expect(state.toast).toHaveBeenCalledOnce();
    const toast = state.toast.mock.calls[0]![0];
    expect(toast.title).toBe("Save not confirmed");
    expect(toast.description).toBe(
      "Check the setting on primary before trying again.\nSaved on remote.",
    );
    expect(toast.data.whenNamesHidden.description).toMatch(
      /^Check the setting on Computer \w+ before trying again\.\nSaved on Computer \w+\.$/,
    );
  });

  it("sends the list of edited project fields with the provider change", async () => {
    const edit = {
      projectSettingsOverrideKeys: ["providerInstances"],
      projectSettingsOverrides: { [ProjectId.make("sample")]: null },
    } satisfies ServerSettingsPatch;
    await mountEditor(edit);
    await act(async () => saveSharedSettings());
    expect(state.persist).toHaveBeenCalledExactlyOnceWith({
      environmentId: primaryId,
      input: { patch: edit },
    });
  });

  it("waits for the remaining target before reporting a partial save", async () => {
    let finishRemote = () => {};
    const remote = new Promise((resolve) => {
      finishRemote = () => resolve(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
    });
    state.persist.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Permission denied"))),
    );
    state.persist.mockReturnValueOnce(remote);
    await mountEditor();
    await act(async () => saveSharedSettings());
    expect(state.toast).not.toHaveBeenCalled();
    await act(async () => finishRemote());
    expect(state.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Setting saved on some computers",
      description: "Could not save on primary: Permission denied\nSaved on remote.",
      data: { whenNamesHidden: { description: expect.not.stringContaining("Permission") } },
    });
  });

  it("shows no real computer name in a failed save while names are hidden", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
    try {
      state.environments = state.environments.map((environment) => ({
        ...environment,
        label: `Real name ${environment.environmentId}`,
      }));
      state.persist.mockResolvedValueOnce(
        AsyncResult.failure(Cause.fail(new Error("Permission denied"))),
      );
      await mountEditor();
      await act(async () => saveSharedSettings());
      state.registry!.set(state.sessions.get(primaryId)!, AsyncResult.success(session([])));
      state.registry!.set(state.sessions.get(remoteId)!, AsyncResult.success(session([])));
      await act(async () => saveSharedSettings());
      expect(state.toast.mock.calls.length).toBeGreaterThan(1);
      const shown = JSON.stringify(
        state.toast.mock.calls.map(([toast]) => ({
          ...toast,
          ...toast.data.whenNamesHidden,
          data: 0,
        })),
      );
      expect(shown).toContain("Computer ");
      expect(shown).not.toMatch(/Real name|Permission denied/);
    } finally {
      __resetClientSettingsPersistenceForTests();
    }
  });

  it("keeps a single-target failure specific to that environment", async () => {
    state.registry!.set(state.sessions.get(remoteId)!, AsyncResult.success(session([])));
    state.persist.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Permission denied"))),
    );
    await mountEditor();
    await act(async () => saveSharedSettings());
    expect(state.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Setting not saved",
      description: "Could not save on primary: Permission denied",
      data: { whenNamesHidden: { description: expect.not.stringContaining("Permission") } },
    });
  });

  it("names the failed environment when a server rejects a save after the grant check", async () => {
    state.persist.mockResolvedValueOnce(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
    state.persist.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Permission denied"))),
    );
    await mountEditor();
    await act(async () => saveSharedSettings());
    expect(state.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Setting saved on some computers",
      description: "Could not save on remote: Permission denied\nSaved on primary.",
      data: { whenNamesHidden: { description: expect.not.stringContaining("Permission") } },
    });
  });

  it("dispatches to the primary and connected remote before the remote grant finishes loading", async () => {
    await mountEditor();
    saveSharedSettings();

    expect(state.persist.mock.calls).toEqual([
      [{ environmentId: primaryId, input: { patch } }],
      [{ environmentId: remoteId, input: { patch } }],
    ]);
    expect(state.registry!.get(state.sessions.get(remoteId)!)).toMatchObject({ _tag: "Initial" });
  });

  it.each([
    ["denied", () => AsyncResult.success(session([]))],
    ["denied while refreshing", () => AsyncResult.waiting(AsyncResult.success(session([])))],
    [
      "failed",
      () => AsyncResult.failure<AuthSessionState, Error>(Cause.fail(new Error("session rejected"))),
    ],
  ] as const)("skips a remote whose grant is %s", async (_label, result) => {
    state.registry!.set(state.sessions.get(remoteId)!, result());
    await mountEditor();
    saveSharedSettings();

    expect(state.persist).toHaveBeenCalledExactlyOnceWith({
      environmentId: primaryId,
      input: { patch },
    });
  });

  it.each(["disconnected", "unsupported"] as const)(
    "skips a %s remote even with a cold grant",
    async (condition) => {
      const remote = state.environments[1]!;
      if (condition === "disconnected") remote.connection.phase = "disconnected";
      else remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
      await mountEditor();
      saveSharedSettings();

      expect(state.persist).toHaveBeenCalledExactlyOnceWith({
        environmentId: primaryId,
        input: { patch },
      });
    },
  );

  it.each(["primary", "hosted"] as const)(
    "rechecks a cold remote grant that resolves to denied after the %s handler renders",
    async (mode) => {
      if (mode === "hosted") {
        state.environments = state.environments.filter(
          (environment) => environment.environmentId !== primaryId,
        );
      }
      await mountEditor();
      const previousUpdate = renderer!.root.findByType("button").props.onClick as () => void;
      await act(() => {
        state.registry!.set(state.sessions.get(remoteId)!, AsyncResult.success(session([])));
      });
      previousUpdate();

      if (mode === "primary") {
        expect(state.persist).toHaveBeenCalledExactlyOnceWith({
          environmentId: primaryId,
          input: { patch },
        });
        expect(state.toast).not.toHaveBeenCalled();
      } else {
        expect(state.persist).not.toHaveBeenCalled();
        expect(state.toast).toHaveBeenCalledExactlyOnceWith({
          type: "warning",
          title: "Setting not saved",
          description: "This connection lacks permission to change settings on remote.",
          data: { whenNamesHidden: { description: expect.not.stringContaining("remote") } },
        });
      }
    },
  );
});

it("names both computers once if Auto was saved here but not confirmed there", async () => {
  function AutoEditor() {
    const save = useSetAutoModelEnabled();
    return <button onClick={() => save(false)}>Turn off</button>;
  }
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  state.sessions.set(
    remoteId,
    Atom.make<SessionResult>(AsyncResult.success(session([AuthSettingsWriteScope]))),
  );
  state.persist.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  try {
    await act(() => {
      renderer = create(
        <RegistryContext.Provider value={state.registry!}>
          <AutoEditor />
        </RegistryContext.Provider>,
      );
    });
    await act(async () => saveSharedSettings());
    expect(state.persist).toHaveBeenCalledTimes(2);
    expect(state.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Save not confirmed",
        description: "Check the setting on primary before trying again.\nSaved on remote.",
      }),
    );
  } finally {
    __resetClientSettingsPersistenceForTests();
  }
});
