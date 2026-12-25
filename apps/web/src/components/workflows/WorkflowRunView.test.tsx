// @vitest-environment jsdom
import { EnvironmentId, ThreadId, WorkflowRunId, type WorkflowRun } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  runs: [] as unknown[],
  href: "/",
  navigate: vi.fn(),
  start: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useRouter: () => ({
    state: {
      get location() {
        return { href: mocks.href };
      },
    },
  }),
}));
vi.mock("../../state/environments", () => ({ useConnectedEnvironmentIds: () => ["mac"] }));
vi.mock("../../lib/visibleAnimation", () => ({ observeVisibleAnimation: () => undefined }));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children: unknown }) => (
    <header>{children as never}</header>
  ),
}));
vi.mock("./useWorkflowRunTitle", () => ({ useWorkflowRunTitle: () => "Reproduce the paper" }));
vi.mock("./workflowModels", () => ({
  useWorkflowModelCatalog: () => ({ describe: () => null }),
}));
vi.mock("./useWorkflows", () => ({
  useWorkflowCommands: () => ({ start: mocks.start }),
  useWorkflowsState: () => ({
    state: { version: 1, workflows: [], runs: mocks.runs },
    canEdit: true,
  }),
}));
vi.mock("./WorkflowRunAgentPanel", () => ({
  WorkflowRunAgentPanel: ({ box }: { box: { node: { id: string } } }) => (
    <aside>Agents of {box.node.id}</aside>
  ),
}));

import { exampleWorkflow } from "./workflowExamples";
import { WorkflowRunPage } from "./WorkflowRunView";

const environmentId = EnvironmentId.make("mac");
const snapshot = exampleWorkflow("2026-12-24T00:00:00.000Z", true);
const run: WorkflowRun = {
  id: WorkflowRunId.make("run"),
  workflowId: snapshot.id,
  snapshot,
  task: "Reproduce the paper",
  status: "running",
  leadThreadId: ThreadId.make("lead"),
  agents: [],
  createdAt: "2026-12-24T00:00:00.000Z",
  updatedAt: "2026-12-24T00:00:00.000Z",
} as never;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  mocks.runs = [run];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("opens the agents of a box with Enter, as a click does", () => {
  const box = document.querySelector<HTMLElement>(`[data-id="${snapshot.rootNodeId}"]`)!;
  expect(box.getAttribute("aria-label")).toBeTruthy();
  box.focus();
  expect(document.activeElement).toBe(box);
  expect(document.querySelector("aside")).toBeNull();
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(document.querySelector("aside")?.textContent).toBe(`Agents of ${snapshot.rootNodeId}`);
});

it("keeps the task you changed for another run when the window closes by a click beside it", async () => {
  const finished = { ...run, status: "completed", origin: "workflows" } as WorkflowRun;
  mocks.runs = [finished, { ...finished, id: WorkflowRunId.make("next"), task: "The next task" }];
  const show = (id: string) =>
    act(async () =>
      root.render(<WorkflowRunPage environmentId={environmentId} runId={WorkflowRunId.make(id)} />),
    );
  const click = (label: string) =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label)!
        .click(),
    );
  const task = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Task']");
  await show("run");
  await click("Run again");
  expect(task()!.value).toBe("Reproduce the paper");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      task()!,
      "Reproduce the paper on the big set",
    );
    task()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The window goes away with its next frames, not in the click itself.
  const closed = () => act(() => vi.waitFor(() => expect(task()).toBeNull()));
  await click("Close");
  await closed();
  await click("Run again");
  expect(task()!.value).toBe("Reproduce the paper on the big set");

  // Another run offers its own task.
  await click("Close");
  await closed();
  await show("next");
  await click("Run again");
  expect(task()!.value).toBe("The next task");
});

it.each([
  { place: "the run", href: "/", opens: 1 },
  { place: "another page", href: "/settings", opens: 0 },
])("a run started again opens for who is still at $place", async ({ href, opens }) => {
  mocks.runs = [{ ...run, status: "completed", origin: "workflows" }];
  mocks.href = "/";
  mocks.navigate.mockClear();
  let answer!: (result: unknown) => void;
  mocks.start.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await act(async () =>
    root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />),
  );
  const click = (label: string) =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .findLast((button) => (button.getAttribute("aria-label") ?? button.textContent) === label)!
        .click(),
    );
  await click("Run again");
  const start = [...document.querySelectorAll("button")].find((button) =>
    button.textContent!.includes("Start"),
  )!;
  await act(async () => start.click());
  expect(mocks.start).toHaveBeenCalled();
  mocks.href = href;
  await act(async () => answer({ ok: true, value: { runId: "next" } }));
  expect(mocks.navigate).toHaveBeenCalledTimes(opens);
});
