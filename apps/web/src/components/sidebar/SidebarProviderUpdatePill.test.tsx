// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  providers: [] as ReadonlyArray<unknown>,
  run: null as object | null,
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.providers,
}));
vi.mock("../../state/server", () => ({ primaryServerProvidersAtom: {} }));
vi.mock("./updateEverythingRun", () => ({ useUpdateEverythingRun: () => state.run }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => undefined,
}));

import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";

const provider = (updateState: ServerProvider["updateState"]) => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-24T15:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  updateState,
});

// As in a page whose transitions are switched off for a theme change, no transition ends here.
it("moves on from one update notice to the next and leaves, also while nothing may fade", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const show = (updateState: ServerProvider["updateState"]) =>
    act(async () => {
      state.providers = [provider(updateState)];
      root.render(<SidebarProviderUpdatePill key="pill" />);
    });
  const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const times = { startedAt: "2026-12-24T15:01:00.000Z", message: null, output: null };
  try {
    await show({ ...times, status: "running", finishedAt: null });
    expect(container.textContent).toBe("Updating Codex");
    await show({ ...times, status: "succeeded", finishedAt: "2026-12-24T15:02:00.000Z" });
    await pass(1_000);
    expect(container.textContent).toMatch(/^Codex .*updated/iu);
    // One step for the notice to run out, one for it to leave.
    await pass(3_000);
    await pass(1_000);
    expect(container.innerHTML).toBe("");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("leaves a failure to the button of the run that had it, also after that is dismissed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const times = { startedAt: "2026-12-24T15:01:00.000Z", message: null, output: null };
  const show = (minute: number) =>
    act(async () => {
      const finishedAt = `2026-12-24T15:0${minute}:00.000Z`;
      state.providers = [provider({ ...times, status: "failed", finishedAt })];
      root.render(<SidebarProviderUpdatePill key={"pill"} />);
    });
  try {
    state.run = {};
    await show(2);
    expect(container.innerHTML).toBe("");
    state.run = null;
    await show(2);
    expect(container.innerHTML).toBe("");
    // The same update failing again on its own is news.
    await show(3);
    expect(container.textContent).toBe("Codex update failed");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    state.run = null;
    vi.unstubAllGlobals();
  }
});
