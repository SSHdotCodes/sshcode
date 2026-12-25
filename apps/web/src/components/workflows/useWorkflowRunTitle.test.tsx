// @vitest-environment jsdom
import { EnvironmentId, ThreadId, type WorkflowRun } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ title: "Reproduce the paper", hideNames: false }));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../../state/entities", () => ({ useThreadShell: () => ({ title: state.title }) }));

import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useWorkflowRunTitle } from "./useWorkflowRunTitle";

it("names a run as its lead chat is named, also while names are hidden", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const run = {
    origin: "workflows",
    leadThreadId: ThreadId.make("lead"),
    task: "Check the numbers of our customer",
  } as WorkflowRun;
  let title = "";
  let chat = "";
  function Probe() {
    title = useWorkflowRunTitle(EnvironmentId.make("tower"), run);
    chat = usePrivacyLabel()("Chat", run.leadThreadId, state.title);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = () => act(() => root.render(<Probe />));
  try {
    render();
    expect(title).toBe("Reproduce the paper");
    state.hideNames = true;
    render();
    expect(title).toBe(chat);
    expect(title).not.toContain("paper");
    // Its task stands in until the chat has a title.
    state.title = "New thread";
    render();
    expect(title).not.toContain("customer");
    state.hideNames = false;
    render();
    expect(title).toBe("Check the numbers of our customer");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
