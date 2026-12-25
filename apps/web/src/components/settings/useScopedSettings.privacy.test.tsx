import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ toast: vi.fn(), save: vi.fn() }));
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
  useSettingsScope: () => ({
    scope: { kind: "all", environmentIds: environments.map((item) => item.environmentId) },
    environments,
  }),
}));

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { useUpdateScopedSettings } from "./useScopedSettings";

afterEach(() => {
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
  let update!: ReturnType<typeof useUpdateScopedSettings>;
  function Probe() {
    update = useUpdateScopedSettings();
    return null;
  }
  await act(async () => void create(<Probe />));
  await act(async () => update({ addProjectBaseDirectory: "/made/up" }));
  expect(state.toast).toHaveBeenCalledOnce();
  const { title, description } = state.toast.mock.calls[0]![0];
  expect(title).toBe("Setting saved on some computers");
  expect(description).toMatch(
    /^Could not save on Computer \w+: The disk is full\.\nSaved on Computer \w+\.$/,
  );
});
