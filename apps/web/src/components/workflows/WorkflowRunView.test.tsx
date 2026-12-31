// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId, WorkflowRunId, type WorkflowRun } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { setKeptText } from "../../hooks/useKeptText";

const mocks = vi.hoisted(() => ({
  runs: [] as unknown[],
  workflows: [] as unknown[],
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
    state: { version: 1, workflows: mocks.workflows, runs: mocks.runs },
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
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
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
  mocks.workflows = [snapshot];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />));
});
afterEach(() => {
  act(() => root.unmount());
  setKeptText("workflow-rerun:mac:run", "");
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps the run status while a separate row points to the question", () => {
  mocks.runs = [
    {
      ...run,
      agents: [
        {
          threadId: run.leadThreadId,
          nodeId: snapshot.rootNodeId,
          slot: 0,
          title: "Lead",
          status: "waiting",
          needs: "input",
          startedAt: run.createdAt,
          completedAt: null,
        },
      ],
    },
  ];
  act(() => root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />));
  expect(document.querySelector("header")?.textContent).toContain("Running");
  expect(document.body.textContent).toContain("Lead · input");
  expect(document.body.textContent?.match(/Needs you/g)).toHaveLength(1);
});

it("distinguishes a finished lead from a workflow whose required boxes never ran", () => {
  const show = (status: WorkflowRun["status"], missing: boolean) => {
    mocks.runs = [
      {
        ...run,
        status,
        diagnostics: missing
          ? [
              {
                nodeId: snapshot.rootNodeId,
                kind: "missing",
                threadId: null,
                message: "Warehouse check missing.",
              },
            ]
          : [],
      },
    ];
    act(() => root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />));
    return document.querySelector("header")?.textContent;
  };
  expect(show("completed", true)).toContain("Incomplete");
  const firstBox = () => document.querySelector(`[data-id="${snapshot.rootNodeId}"]`)?.textContent;
  expect(firstBox()).toContain("Not started");
  expect(show("running", true)).toContain("Running");
  expect(firstBox()).toContain("Planned");
  expect(show("cancelled", true)).toContain("Cancelled");
  expect(firstBox()).toContain("Not started");
  expect(show("completed", false)).toContain("Done");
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
  await show("run");
  await click("Run again");
  expect(task()!.value).toBe("Reproduce the paper on the big set");
});

it.each([
  { place: "the run", href: "/", opens: 1 },
  { place: "another page", href: "/settings", opens: 0 },
  { place: "another visit to the same run", href: "/", opens: 0 },
])("a run started again opens for who is still at $place", async ({ place, href, opens }) => {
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
  if (place === "another visit to the same run") {
    act(() => root.render(null));
    await act(async () =>
      root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />),
    );
  }
  await act(async () => answer({ ok: true, value: { runId: "next" } }));
  expect(mocks.navigate).toHaveBeenCalledTimes(opens);
});

it("keeps the task and waits for a fresh Run again when the drawing changes", async () => {
  mocks.runs = [{ ...run, status: "completed", origin: "workflows" }];
  mocks.workflows = [snapshot];
  mocks.start.mockClear().mockResolvedValue({ ok: false, message: "Offline", issues: [] });
  const show = () =>
    act(async () => root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />));
  const open = () =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === "Run again")!
        .click(),
    );
  const task = () => document.querySelector("textarea")!;
  await show();
  await open();
  const newer = { ...snapshot, updatedAt: "2026-12-25T00:00:00.000Z" };
  mocks.workflows = [newer];
  await show();
  await act(async () => task().form!.requestSubmit());
  expect(mocks.start).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("changed");
  expect(task().value).toBe(run.task);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  await open();
  await act(async () => task().form!.requestSubmit());
  expect(mocks.start).toHaveBeenCalledWith(
    expect.objectContaining({ expectedUpdatedAt: newer.updatedAt }),
  );
});

it("keeps the original drawing in history but starts the current workflow by name", async () => {
  mocks.runs = [{ ...run, status: "completed", origin: "workflows" }];
  mocks.workflows = [{ ...snapshot, name: "New team" }];
  const show = () =>
    act(async () => root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />));
  const action = (label: string) =>
    [...document.querySelectorAll("button")].find((button) => button.textContent === label);
  await show();
  expect(document.querySelector("h1")?.textContent).toBe(snapshot.name);
  await act(async () => action("Run again")!.click());
  expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Start New team");

  // Another window deletes the workflow while the task is open.
  mocks.workflows = [];
  mocks.start.mockClear();
  await show();
  const task = document.querySelector("textarea")!;
  expect(task.value).toBe(run.task);
  await act(async () => task.form!.requestSubmit());
  expect(mocks.start).not.toHaveBeenCalled();
  expect(action("Edit workflow")).toBeUndefined();
  expect(action("Run again")).toBeUndefined();
  expect(action("Open lead chat")).toBeDefined();
});

it("shows the current drawing's problems before asking for another task", async () => {
  mocks.runs = [{ ...run, status: "completed", origin: "workflows" }];
  mocks.workflows = [
    {
      ...snapshot,
      nodes: snapshot.nodes.map((node) =>
        node.id === snapshot.rootNodeId ? { ...node, label: "Reviewer", model: null } : node,
      ),
    },
  ];
  mocks.start.mockClear();
  mocks.navigate.mockClear();
  const click = (label: string) =>
    act(async () =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === label)!
        .click(),
    );
  await act(async () =>
    root.render(<WorkflowRunPage environmentId={environmentId} runId={run.id} />),
  );
  await click("Run again");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Fix these first");
  expect(dialog.textContent).toContain("Reviewer: Choose a model.");
  expect(dialog.querySelector("textarea")).toBeNull();
  await click("Show on canvas");
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.navigate).toHaveBeenCalledWith({
    to: "/workflows/$environmentId/$workflowId",
    params: { environmentId, workflowId: snapshot.id },
  });
});

it("redraws the workflow name on a live run", async () => {
  expect(document.body.textContent).toContain(snapshot.name);
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(document.body.textContent).not.toContain(snapshot.name);
  expect(document.body.textContent).toMatch(/Task \w+/);
});
