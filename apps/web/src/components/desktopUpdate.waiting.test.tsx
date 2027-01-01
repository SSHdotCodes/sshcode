// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  addToast: vi.fn(),
  hidden: false,
}));

vi.mock("./ui/toast", () => ({
  toastManager: { add: testState.addToast, close: vi.fn() },
}));

vi.mock("../hooks/useSettings", () => ({
  useClientSettings: () => testState.hidden,
  useClientSettingsHydrated: () => true,
}));
vi.mock("../state/desktopUpdate", () => ({ useDesktopUpdateState: () => null }));

import { showDesktopUpdateWaitingToast } from "./desktopUpdate.toast";
import { exampleWorkflow } from "./workflows/workflowExamples";
import { WorkflowDrawing } from "./workflows/workflowProposals";

it("offers Cancel as soon as the install is waiting for a first chat count", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const cancelUpdateWhenIdle = vi.fn().mockResolvedValue(undefined);
    testState.addToast.mockClear();
    showDesktopUpdateWaitingToast(
      { cancelUpdateWhenIdle },
      { installWhenIdle: { working: 0, counting: true } },
    );
    const toast = testState.addToast.mock.calls[0]![0];
    await act(async () => root.render(toast.description));
    expect(host.textContent).toBe("Checking for working chats");
    expect(toast.actionProps.children).toBe("Cancel");
    toast.actionProps.onClick();
    expect(cancelUpdateWhenIdle).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("follows pending workflows and privacy while the update notice is visible", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const doc = exampleWorkflow("2026-01-01T00:00:00.000Z", true);
  const one = new WorkflowDrawing("here:one", doc, vi.fn(), vi.fn());
  const two = new WorkflowDrawing("there:two", doc, vi.fn(), vi.fn());
  const closeOne = one.open(() => {});
  const closeTwo = two.open(() => {});
  try {
    one.edit({ ...doc, name: "Proofread" });
    testState.addToast.mockClear();
    showDesktopUpdateWaitingToast({}, { installWhenIdle: { working: 0 } });
    await act(async () => root.render(testState.addToast.mock.calls[0]![0].description));
    expect(host.textContent).toBe('Waiting for the workflow "Proofread" to save');
    testState.hidden = true;
    await act(async () => one.edit({ ...doc, name: "Another name" }));
    expect(host.textContent).toMatch(/^Waiting for the workflow "Task [a-z0-9]+" to save$/);
    await act(async () => two.edit({ ...doc, name: "Second" }));
    expect(host.textContent).toBe("Waiting for 2 workflows to save");
    await act(async () => two.forget());
    expect(host.textContent).toContain('workflow "Task ');
  } finally {
    await act(async () => root.unmount());
    closeOne();
    closeTwo();
    one.forget();
    two.forget();
    testState.hidden = false;
    vi.unstubAllGlobals();
  }
});
