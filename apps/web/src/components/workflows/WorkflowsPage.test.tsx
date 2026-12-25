// @vitest-environment jsdom

import { EnvironmentId, ThreadId, WorkflowRunId, type WorkflowRun } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ saves: 0, opened: 0, saveWorks: true }));
const answered = vi.hoisted(() => ({
  connection: { phase: "connected" },
  serverConfig: { settings: { workflowsBeta: true } },
}));
const page = vi.hoisted(() => ({
  here: answered as { connection: { phase: string }; serverConfig: unknown } | null,
  others: [] as unknown[],
  workflows: [] as unknown[],
  runs: [] as unknown[],
  failure: null as unknown,
  hideNames: false,
  toast: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => {
    state.opened += 1;
  },
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => (page.here ? EnvironmentId.make("here") : null),
  usePrimaryEnvironmentPending: () => !page.here,
  useEnvironments: () => ({
    environments: [
      ...page.others,
      ...(page.here ? [{ environmentId: "here", label: "Here", ...page.here }] : []),
    ],
  }),
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: page.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: page.toast } }));
vi.mock("./useWorkflowRunTitle", () => ({ useWorkflowRunTitle: () => "Ship it" }));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: (props: { children: ReactNode }) => <header>{props.children}</header>,
}));
vi.mock("./useWorkflows", () => ({
  useWorkflowsState: () => ({
    loading: false,
    error: null,
    canEdit: true,
    state: { workflows: page.workflows, runs: page.runs },
  }),
  useWorkflowCommands: () => ({
    mutate: async () => {
      if (page.failure) return page.failure;
      state.saves += 1;
      return state.saveWorks
        ? { ok: true }
        : { ok: false, interrupted: true, message: "Not connected" };
    },
  }),
}));
vi.mock("./workflowModels", () => ({
  useWorkflowModelCatalog: () => ({ describe: () => null }),
}));

import { exampleWorkflow } from "./workflowExamples";
import { WorkflowsPage } from "./WorkflowsPage";
import { STATUS_DOT } from "./WorkflowStatus";

afterEach(() => {
  page.here = answered;
  page.others = [];
  page.workflows = [];
  page.runs = [];
  page.failure = null;
  page.hideNames = false;
  page.toast.mockReset();
  vi.unstubAllGlobals();
});

const AT = "2026-12-24T12:00:00.000Z";
const snapshot = {
  ...exampleWorkflow(AT, true),
  nodes: exampleWorkflow(AT, true).nodes.slice(0, 1),
};
const attempt = (id: string, status: "failed" | "completed", retryOf?: string) => ({
  nodeId: snapshot.nodes[0]!.id,
  slot: 0,
  threadId: ThreadId.make(id),
  parentThreadId: null,
  title: id,
  model: null,
  status,
  startedAt: AT,
  completedAt: AT,
  ...(retryOf ? { retryOf: ThreadId.make(retryOf) } : {}),
});
const run = (extra: Partial<WorkflowRun>): WorkflowRun => ({
  id: WorkflowRunId.make("run"),
  workflowId: snapshot.id,
  snapshot,
  task: "Ship it",
  origin: "workflows",
  leadThreadId: ThreadId.make("lead"),
  status: "completed",
  agents: [],
  createdAt: AT,
  updatedAt: AT,
  completedAt: AT,
  ...extra,
});

async function withPage(check: () => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<WorkflowsPage />));
    await check();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it("counts an agent once after its retry, and shows how the retry went", async () => {
  page.runs = [
    run({ agents: [attempt("first", "failed"), attempt("second", "completed", "first")] }),
  ];
  await withPage(async () => {
    const row = document.querySelector("li")!;
    expect(row.textContent).toContain("1 agent");
    expect(row.textContent).not.toContain("2 agents");
    const dots = [...row.querySelectorAll("[aria-hidden] > span")].map((dot) => dot.className);
    expect(dots).toHaveLength(1);
    expect(dots[0]).toContain(STATUS_DOT.completed);
  });
});

it("says so when a run could not be cancelled", async () => {
  page.runs = [run({ status: "running", completedAt: null })];
  page.failure = { ok: false, interrupted: false, issues: [], message: "The computer is away." };
  await withPage(async () => {
    const open = document.querySelector<HTMLElement>("[aria-label='Run actions']")!;
    await act(async () => open.click());
    const cancel = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) =>
      item.textContent!.includes("Cancel run"),
    )!;
    await act(async () => cancel.click());
    expect(page.toast).toHaveBeenCalledWith({
      type: "error",
      title: "Couldn't cancel the run",
      description: "The computer is away.",
    });
  });
});

it("waits for this computer before it shows another one's workflows", async () => {
  const newWorkflow = () => document.body.textContent!.includes("New workflow");
  page.others = [{ environmentId: "other", label: "Other", ...answered }];
  page.here = null;
  await withPage(async () => expect(newWorkflow()).toBe(false));
  page.here = { connection: { phase: "connecting" }, serverConfig: null };
  await withPage(async () => expect(newWorkflow()).toBe(false));

  page.here = answered;
  await withPage(async () => expect(document.querySelector("select")!.value).toBe("here"));
  // This computer is away and may stay away.
  page.here = { connection: { phase: "reconnecting" }, serverConfig: null };
  await withPage(async () => expect(newWorkflow()).toBe(true));
});

it("keeps the computers' names out of its picker while names are hidden", async () => {
  page.hideNames = true;
  page.others = [{ environmentId: "other", label: "Other", ...answered }];
  await withPage(async () => {
    const names = [...document.querySelectorAll("select option")].map((row) => row.textContent);
    expect(names).toHaveLength(2);
    expect(names.join()).not.toMatch(/Other|Here/);
  });
});

it("still shows the computer you picked when you come back to the page", async () => {
  page.others = [{ environmentId: "other", label: "Other", ...answered }];
  const picker = () => document.querySelector("select")!;
  await withPage(async () => {
    expect(picker().value).toBe("here");
    await act(async () => {
      picker().value = "other";
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(picker().value).toBe("other");
  });
  await withPage(async () => expect(picker().value).toBe("other"));

  // It was removed since; the page goes back to this computer.
  page.others = [{ environmentId: "another", label: "Another", ...answered }];
  await withPage(async () => expect(picker().value).toBe("here"));
});

it("makes one workflow for a double click, and tries again after a save that failed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const clickNew = () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "New workflow")
      ?.click();
  try {
    await act(async () => root.render(<WorkflowsPage />));
    state.saveWorks = false;
    await act(async () => clickNew());
    expect(state).toMatchObject({ saves: 1, opened: 0 });
    state.saveWorks = true;
    await act(async () => {
      clickNew();
      clickNew();
    });
    expect(state).toMatchObject({ saves: 2, opened: 1 });
  } finally {
    await act(async () => root.unmount());
  }
});

it("names the picture that opens a workflow", async () => {
  page.workflows = [exampleWorkflow(AT, true)];
  await withPage(async () => {
    const names = [...document.querySelectorAll("li button")].map(
      (button) => button.getAttribute("aria-label") ?? button.textContent,
    );
    expect(names).toContain(`Open ${exampleWorkflow(AT, true).name}`);
  });
});

it("goes on naming a workflow when Enter only ends a word in an input method", async () => {
  page.workflows = [exampleWorkflow(AT, true)];
  await withPage(async () => {
    const more = [...document.querySelectorAll<HTMLElement>("button")].find((button) =>
      button.getAttribute("aria-label")?.startsWith("More for"),
    )!;
    await act(async () => more.click());
    const rename = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) =>
      item.textContent!.includes("Rename"),
    )!;
    await act(async () => rename.click());
    const input = () => document.querySelector<HTMLInputElement>("[aria-label='Workflow name']");
    const enter = (isComposing: boolean) =>
      act(async () => {
        input()!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }),
        );
      });
    await act(async () => input()!.focus());
    await enter(true);
    expect(input()).not.toBeNull();
    await enter(false);
    expect(input()).toBeNull();
  });
});

it("saves a name half typed on a card when a shortcut leads to another page, but not after Escape", async () => {
  page.workflows = [exampleWorkflow(AT, true)];
  const typeName = async (name: string) => {
    const more = [...document.querySelectorAll<HTMLElement>("button")].find((button) =>
      button.getAttribute("aria-label")?.startsWith("More for"),
    )!;
    await act(async () => more.click());
    const rename = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) =>
      item.textContent!.includes("Rename"),
    )!;
    await act(async () => rename.click());
    const input = document.querySelector<HTMLInputElement>("[aria-label='Workflow name']")!;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  };
  const before = state.saves;
  await withPage(async () => {
    const input = await typeName("Not this");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  });
  expect(state.saves).toBe(before);
  // The page goes away with the field still open.
  await withPage(async () => void (await typeName("Release team")));
  expect(state.saves).toBe(before + 1);
});
