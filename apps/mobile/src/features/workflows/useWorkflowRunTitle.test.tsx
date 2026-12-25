// @vitest-environment jsdom
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { EnvironmentId, ThreadId, type WorkflowRun } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ title: "Reproduce the paper", hideNames: false }));
vi.mock("../../state/entities", () => ({ useThreadShell: () => ({ title: state.title }) }));
vi.mock("../../state/use-privacy-mode", () => ({
  usePrivacyLabel:
    () =>
    (...label: [Parameters<typeof privacyLabel>[1], string, string]) =>
      privacyLabel(state.hideNames, ...label),
}));

import { useWorkflowRunTitle } from "./useWorkflowRunTitle";

afterEach(() => vi.unstubAllGlobals());

it("names a run as its lead chat is named, also while names are hidden", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const run = {
    origin: "workflows",
    leadThreadId: ThreadId.make("lead"),
    task: "Check the numbers of our customer",
  } as WorkflowRun;
  let title = "";
  function Probe() {
    title = useWorkflowRunTitle(EnvironmentId.make("tower"), run);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    act(() => root.render(<Probe />));
    return title;
  };
  expect(show({})).toBe("Reproduce the paper");
  expect(show({ hideNames: true })).toBe(privacyLabel(true, "Chat", "lead", ""));
  // Its task stands in until the chat has a title.
  expect(show({ title: "New thread" })).not.toContain("customer");
  expect(show({ hideNames: false })).toBe("Check the numbers of our customer");
  act(() => root.unmount());
});
