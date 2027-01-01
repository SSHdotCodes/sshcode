import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  toast: vi.fn().mockReturnValue("notice"),
  close: vi.fn(),
  save: vi.fn(),
  away: false,
  settings: new Map<string, unknown>(),
}));
vi.mock("../../state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/server")>();
  return {
    ...original,
    serverEnvironment: {
      ...original.serverEnvironment,
      settingsValueAtom: (id: string) => state.settings.get(id),
    },
  };
});
vi.mock("../ui/toast", () => ({ toastManager: { add: state.toast, close: state.close } }));
vi.mock("../../hooks/usePendingSettings", () => ({ useSaveServerSettings: () => state.save }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(),
}));
const environments = ["one", "two"].map((id) => ({
  environmentId: EnvironmentId.make(id),
  label: `Real name ${id}`,
  connection: { phase: "connected" },
  serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () =>
    state.away
      ? {
          scope: { kind: "environment", environmentId: "one", label: "Real name one" },
          environments: environments.map((each) => ({
            ...each,
            connection: { phase: "disconnected" },
            serverConfig: null,
          })),
        }
      : {
          scope: { kind: "all", environmentIds: environments.map((item) => item.environmentId) },
          environments,
        },
}));

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useUpdateScopedSettings } from "./useScopedSettings";

function Probe() {
  const update = useUpdateScopedSettings();
  return <button onClick={() => update({ addProjectBaseDirectory: "/made/up" })}>Save</button>;
}

async function saveSetting() {
  let view!: ReturnType<typeof create>;
  await act(async () => void (view = create(<Probe />)));
  await act(async () => view.root.findByType("button").props.onClick());
  await act(async () => view.unmount());
}

beforeEach(() => {
  for (const id of ["one", "two"])
    state.settings.set(id, Atom.make(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive));
});
afterEach(() => {
  state.away = false;
  state.close.mockClear();
  state.toast.mockClear();
  __resetClientSettingsPersistenceForTests();
  vi.unstubAllGlobals();
});

it("shows no real computer name in a failed save while names are hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  state.save
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("The disk is full."))))
    .mockImplementationOnce(async ({ input }) =>
      AsyncResult.success({ ...DEFAULT_SERVER_SETTINGS, ...input.patch }),
    );
  await saveSetting();
  expect(state.toast).toHaveBeenCalledOnce();
  const { title, data } = state.toast.mock.calls[0]![0];
  expect(title).toBe("Setting saved on some computers");
  expect(data.whenNamesHidden.description).toMatch(
    /^Could not save on Computer \w+\. Try reconnecting and saving again\.\nSaved on Computer \w+\.$/,
  );
});

it("asks once about both computers when neither save was confirmed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.save
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(Object.assign(new Error("socket"), { _tag: "RpcClientError" })),
      ),
    );
  await saveSetting();
  expect(state.toast).toHaveBeenCalledOnce();
  const { title, description, data } = state.toast.mock.calls[0]![0];
  expect(title).toBe("Save not confirmed");
  expect(description).toBe(
    "Check the setting on Real name one and Real name two before trying again.",
  );
  expect(data.whenNamesHidden.description).not.toMatch(/Real name|socket|interrupt/i);
});

it("names a computer that is away only while names are shown, also in a message already open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.away = true;
  await saveSetting();
  expect(state.toast).toHaveBeenCalledExactlyOnceWith({
    type: "warning",
    title: "Setting not saved",
    description: "Connect Real name one to save this setting.",
    data: {
      whenNamesHidden: {
        description: expect.stringMatching(/^Connect Computer \w+ to save this setting\.$/),
      },
    },
  });
});

it("keeps a typed setting once for Copy, without showing it while names are hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.save.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  const words = "List tests first.\nMention the affected files.";
  function Editor() {
    const update = useUpdateScopedSettings((patch) => patch.reviewGuideInstructions);
    return <button onClick={() => update({ reviewGuideInstructions: words })}>Save</button>;
  }
  let view!: ReturnType<typeof create>;
  await act(async () => void (view = create(<Editor />)));
  await act(async () => view.root.findByType("button").props.onClick());
  await act(async () => view.unmount());
  expect(state.toast).toHaveBeenCalledOnce();
  const notice = state.toast.mock.calls[0]![0];
  expect(notice.description).toContain(words);
  expect(notice.timeout).toBe(0);
  expect(notice.data.whenNamesHidden.description).not.toMatch(
    /List tests|affected files|Real name/,
  );
  expect(notice.data.whenNamesHidden.description).toContain("Check the setting");
});

it("takes the notice with the typed words away once every computer shows them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.save.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  function Editor() {
    const update = useUpdateScopedSettings((patch) => patch.reviewGuideInstructions);
    return (
      <button onClick={() => update({ reviewGuideInstructions: "Tests first." })}>Save</button>
    );
  }
  let view!: ReturnType<typeof create>;
  await act(async () => void (view = create(<Editor />)));
  await act(async () => view.root.findByType("button").props.onClick());
  await act(async () => view.unmount());
  const arrives = async (id: string) => {
    const atom = state.settings.get(id) as Atom.Writable<typeof DEFAULT_SERVER_SETTINGS>;
    appAtomRegistry.set(atom, {
      ...DEFAULT_SERVER_SETTINGS,
      reviewGuideInstructions: "Tests first.",
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  await arrives("one");
  expect(state.close).not.toHaveBeenCalled();
  await arrives("two");
  expect(state.close).toHaveBeenCalledExactlyOnceWith("notice");
});
