import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ toast: vi.fn(), save: vi.fn(), away: false }));
vi.mock("../ui/toast", () => ({ toastManager: { add: state.toast } }));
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

afterEach(() => {
  state.away = false;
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
