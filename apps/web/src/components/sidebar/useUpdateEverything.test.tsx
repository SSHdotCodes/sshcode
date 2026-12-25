// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";

const environmentId = EnvironmentId.make("tower");
const updates = vi.hoisted(() => ({ outcome: null as unknown }));

vi.mock("~/state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("~/state/serverRelease", () => ({ useServerReleaseAssets: () => null }));
vi.mock("../ProviderUpdatesAction", () => ({
  useProviderUpdates: () => ({ machines: [], updateAll: async () => [] }),
}));
vi.mock("../ServerUpdateAction", () => ({
  canUpdateServer: () => true,
  useServerUpdate: () => async () => updates.outcome as ServerUpdateOutcome,
}));
vi.mock("./updateEverything.logic", async (original) => {
  const target: ServerUpdateTarget = {
    environmentId: "tower" as EnvironmentId,
    serverLabel: "Tower",
    selfUpdate: null,
    targetVersion: "2.0.0",
  };
  return {
    ...(await original<typeof import("./updateEverything.logic")>()),
    collectServerUpdateTargets: () => ({ targets: [target], skipped: [] }),
    gateServerDownloads: () => ({ servers: [target], skipped: [] }),
  };
});

import { setUpdateEverythingRun, useUpdateEverythingRun } from "./updateEverythingRun";
import { useUpdateEverything } from "./useUpdateEverything";

let update: ReturnType<typeof useUpdateEverything>;
let machines: NonNullable<ReturnType<typeof useUpdateEverythingRun>>["machines"] | null;
function Probe() {
  update = useUpdateEverything(null);
  machines = useUpdateEverythingRun()?.machines ?? null;
  return null;
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  setUpdateEverythingRun(() => null);
  vi.unstubAllGlobals();
});

it.each([
  [
    { status: "skipped" },
    { environmentId, result: "failed", failure: "Could not start the update" },
  ],
  [
    { status: "failed", message: "Disk full" },
    { result: "failed", failure: "Disk full" },
  ],
  [{ status: "updated" }, null],
])("shows what became of a server whose update came back %o", async (outcome, row) => {
  updates.outcome = outcome;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <RegistryContext value={appAtomRegistry}>
          <Probe />
        </RegistryContext>,
      ),
    );
    await act(() => update.run({}));
    // A run with nothing left to say ends; a failed row stays, with its Try again.
    if (row === null) expect(machines).toBeNull();
    else {
      expect(machines).toHaveLength(1);
      expect(machines![0]).toMatchObject({ ...row, server: { serverLabel: "Tower" } });
    }
  } finally {
    act(() => root.unmount());
  }
});
