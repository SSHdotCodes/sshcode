// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { runPrimaryHttp } = vi.hoisted(() => ({ runPrimaryHttp: vi.fn() }));
vi.mock("~/lib/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/runtime")>()),
  runPrimaryHttp,
}));
vi.mock("~/environments/primary/mcpApproval", () => ({ requestMcpInAppApproval: vi.fn() }));
vi.mock("~/environments/primary/target", () => ({ resolvePrimaryEnvironmentHttpUrl: () => "/" }));

import { ConnectAgentSurface } from "./ConnectAgentSurface";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  runPrimaryHttp.mockReset().mockResolvedValueOnce({
    kind: "ok",
    value: {
      clientName: "An agent",
      environmentHost: "mac",
      redirectHost: "127.0.0.1:4000",
      pendingApproval: { id: "approval", code: "42", pollSecret: "poll" },
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<ConnectAgentSurface />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const nextPoll = () => act(async () => vi.advanceTimersByTimeAsync(1_500));

it("goes on waiting for the answer when one question does not reach the computer", async () => {
  expect(container.textContent).toContain("Waiting for your answer in SSHCode…");
  runPrimaryHttp.mockRejectedValueOnce(new Error("Failed to fetch"));
  await nextPoll();
  expect(container.textContent).toContain("Waiting for your answer in SSHCode…");

  runPrimaryHttp.mockResolvedValueOnce({
    kind: "error",
    message: "This sign-in expired. Start it again from the agent.",
  });
  await nextPoll();
  expect(container.textContent).toContain("This sign-in cannot continue");
  expect(container.textContent).toContain("expired");
});
