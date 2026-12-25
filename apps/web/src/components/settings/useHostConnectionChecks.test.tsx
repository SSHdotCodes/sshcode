// @vitest-environment jsdom
import { DeviceHostId, DeviceHostUnavailableError, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const testHost = vi.hoisted(() => vi.fn());
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/device", () => ({ deviceEnvironment: { testHost: "testHost" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => testHost }));

import { useHostConnectionChecks } from "./useHostConnectionChecks";

const mac = EnvironmentId.make("mac");
const id = DeviceHostId.make("mini");

it("shows the reason a host could not be reached, without a code trace", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  testHost.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(new DeviceHostUnavailableError({ hostId: id, reason: "Permission denied." })),
    ),
  );
  const done = vi.fn();
  function Probe() {
    const { testConnection } = useHostConnectionChecks([
      { environmentId: mac, label: "MacBook", connected: true },
    ]);
    const host = { id, label: "Mac mini", target: "dev@mini" };
    return <button onClick={() => void testConnection(host).then(done)}>Test</button>;
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(<Probe />));
  await act(async () => container.querySelector("button")!.click());
  expect(done).toHaveBeenCalledWith({
    mac: {
      status: "failed",
      error: "The computer for this device is not available: Permission denied.",
    },
  });
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
