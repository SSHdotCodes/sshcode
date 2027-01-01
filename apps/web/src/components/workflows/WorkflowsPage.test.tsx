// @vitest-environment jsdom

import { EnvironmentId, ThreadId, WorkflowRunId, type WorkflowRun } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";

const state = vi.hoisted(() => ({ saves: 0, opened: 0, saveWorks: true }));
const openedRun = vi.hoisted(() => vi.fn());
const answered = vi.hoisted(() => ({
  connection: { phase: "connected" },
  serverConfig: { settings: { workflowsBeta: true } },
}));
const page = vi.hoisted(() => ({
  here: answered as { connection: { phase: string }; serverConfig: unknown } | null,
  others: [] as unknown[],
  workflows: [] as unknown[],
  runs: [] as unknown[],
  reply: null as unknown,
  hideNames: false,
  toast: vi.fn(),
  confirm: vi.fn(),
  mutate: vi.fn(),
}));
vi.mock("../../localApi", () => ({ readLocalApi: () => ({ dialogs: { confirm: page.confirm } }) }));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => (destination: unknown) => {
    state.opened += 1;
    openedRun(destination);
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
    mutate: async (operation: unknown) => {
      page.mutate(operation);
      if (page.reply) return page.reply;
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
import { unsavedDrawings } from "./pendingWorkflows";
import { WorkflowDrawing } from "./workflowProposals";
import { WorkflowsPage } from "./WorkflowsPage";
import { STATUS_DOT } from "./WorkflowStatus";

afterEach(() => {
  unsavedDrawings.clear();
  state.saves = 0;
  state.opened = 0;
  state.saveWorks = true;
  page.here = answered;
  page.others = [];
  page.workflows = [];
  page.runs = [];
  page.reply = null;
  page.hideNames = false;
  page.toast.mockReset();
  page.confirm.mockReset();
  page.mutate.mockReset();
  openedRun.mockReset();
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

async function withPage(check: (redraw: () => Promise<void>) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<WorkflowsPage />));
    await check(async () => {
      await act(async () => root.render(<WorkflowsPage />));
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

async function chooseAction(label: string) {
  const more = document.querySelector<HTMLElement>('button[aria-label^="More for"]')!;
  await act(async () => more.click());
  const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((entry) =>
    entry.textContent!.includes(label),
  )!;
  await act(async () => item.click());
}

it("keeps a typed name for another try without renaming over a newer drawing", async () => {
  page.workflows = [snapshot];
  await withPage(async (redraw) => {
    await chooseAction("Rename");
    const input = () => document.querySelector<HTMLInputElement>("[aria-label='Workflow name']")!;
    await act(async () => {
      input().focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input(),
        "My title",
      );
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const newer = { ...snapshot, name: "Newer", updatedAt: "2090-12-25T12:00:00.000Z" };
    page.workflows = [newer];
    await redraw();
    await act(async () => input().blur());
    expect(page.mutate).not.toHaveBeenCalled();
    expect(page.toast).toHaveBeenCalled();
    expect(document.body.textContent).toContain("Newer");
    await chooseAction("Rename");
    expect(input().value).toBe("My title");
    await act(async () => {
      input().focus();
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(page.mutate).toHaveBeenCalledOnce();
    expect(page.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "save",
        expectedUpdatedAt: newer.updatedAt,
        workflow: expect.objectContaining({
          name: "My title",
          updatedAt: "2090-12-25T12:00:00.001Z",
        }),
      }),
    );
  });
});

it("keeps a workflow changed while its delete confirmation was open", async () => {
  page.workflows = [snapshot];
  const confirm = deferred<boolean>();
  page.confirm.mockReturnValueOnce(confirm.promise).mockResolvedValueOnce(true);
  await withPage(async (redraw) => {
    await chooseAction("Delete");
    expect(page.confirm).toHaveBeenCalledOnce();
    const newer = { ...snapshot, name: "Revised", updatedAt: "2026-12-25T12:00:00.000Z" };
    page.workflows = [newer];
    await redraw();
    await act(async () => confirm.resolve(true));
    expect(page.mutate).not.toHaveBeenCalled();
    expect(page.toast).toHaveBeenCalled();
    await chooseAction("Delete");
    expect(page.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "delete",
        id: newer.id,
        expectedUpdatedAt: newer.updatedAt,
      }),
    );
  });
});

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

it("distinguishes a question from waiting on other agents and forgets a replaced attempt", async () => {
  const asking = { ...attempt("ask", "failed"), status: "running", needs: "input" } as const;
  const waiting = { ...attempt("wait", "failed"), status: "waiting" } as const;
  page.workflows = [snapshot];
  page.runs = [
    run({ status: "running", agents: [asking] }),
    run({ id: WorkflowRunId.make("wait"), status: "waiting", agents: [waiting] }),
    run({
      id: WorkflowRunId.make("retry"),
      status: "running",
      agents: [asking, attempt("retry", "completed", "ask")],
    }),
  ];
  await withPage(async () => {
    expect(document.querySelector('ul[aria-label="Workflows"]')?.textContent).toContain(
      "Needs you",
    );
    const rows = [...document.querySelectorAll('ul[aria-label="Runs"] li')];
    expect(rows[0]!.textContent).toContain("Needs you");
    expect(rows[1]!.textContent).toContain("Waiting");
    expect(rows[2]!.textContent).not.toContain("Needs you");
  });
});

it("says so when a run could not be cancelled", async () => {
  page.runs = [run({ status: "running", completedAt: null })];
  page.reply = { ok: false, interrupted: false, issues: [], message: "The computer is away." };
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
      data: {
        whenNamesHidden: { title: "Couldn't cancel the run", description: "Error details hidden." },
      },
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

it("does not leave the next page when a new workflow finishes saving", async () => {
  const reply = deferred<{ ok: true }>();
  page.reply = reply.promise;
  await withPage(async () => {
    const create = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "New workflow",
    )!;
    await act(async () => create.click());
    expect(page.mutate).toHaveBeenCalledOnce();
  });
  await act(async () => reply.resolve({ ok: true }));
  expect(openedRun).not.toHaveBeenCalled();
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

it("opens the latest run of the chosen workflow, keeping its drawing a separate destination", async () => {
  const other = exampleWorkflow(AT, false);
  page.workflows = [snapshot, other];
  page.runs = [
    run({ id: WorkflowRunId.make("other"), workflowId: other.id, snapshot: other }),
    run({ id: WorkflowRunId.make("latest"), status: "failed" }),
    run({ id: WorkflowRunId.make("older") }),
  ];
  await withPage(async () => {
    const openDrawing = [...document.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === `Open ${snapshot.name}`,
    )!;
    const latest = [...openDrawing.closest("li")!.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Failed"),
    );
    expect(latest).toBeDefined();
    await act(async () => latest!.click());
    expect(openedRun).toHaveBeenCalledWith({
      to: "/workflows/$environmentId/runs/$runId",
      params: { environmentId: "here", runId: "latest" },
    });
    await act(async () => openDrawing.click());
    expect(openedRun).toHaveBeenLastCalledWith({
      to: "/workflows/$environmentId/$workflowId",
      params: { environmentId: "here", workflowId: snapshot.id },
    });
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

it("uses a private task name on the card and its menu and keeps the real duplicate source", async () => {
  page.hideNames = true;
  const original = { ...exampleWorkflow(AT, true), name: "Marble plan" };
  page.workflows = [original];
  await withPage(async () => {
    const card = document.querySelector("li")!;
    expect(card.innerHTML).not.toContain(original.name);
    expect(card.querySelector('[aria-label^="Open Task "]')).not.toBeNull();
    expect(card.querySelector('[aria-label^="More for Task "]')).not.toBeNull();
    expect(original.name).toBe("Marble plan");
  });
});

const typeWorkflowName = (name: string) =>
  act(async () => {
    const input = document.querySelector<HTMLInputElement>("[aria-label='Workflow name']")!;
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const leaveWorkflowName = () =>
  act(async () => document.querySelector<HTMLInputElement>("[aria-label='Workflow name']")!.blur());

it("renames a new workflow although the computer named it meanwhile", async () => {
  page.workflows = [{ ...snapshot, name: "Untitled workflow" }];
  await withPage(async (redraw) => {
    await chooseAction("Rename");
    await typeWorkflowName("My title");
    // The computer's own name keeps the drawing's time stamp.
    page.workflows = [{ ...snapshot, name: "Release Check Team" }];
    await redraw();
    await leaveWorkflowName();
    expect(page.toast).not.toHaveBeenCalled();
    expect(page.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: expect.objectContaining({ name: "My title" }) }),
    );
  });
});

it("deletes a new workflow although the computer named it meanwhile", async () => {
  page.workflows = [{ ...snapshot, name: "Untitled workflow" }];
  const confirm = deferred<boolean>();
  page.confirm.mockReturnValueOnce(confirm.promise);
  await withPage(async (redraw) => {
    await chooseAction("Delete");
    page.workflows = [{ ...snapshot, name: "Release Check Team" }];
    await redraw();
    await act(async () => confirm.resolve(true));
    expect(page.mutate).toHaveBeenCalledWith(expect.objectContaining({ type: "delete" }));
  });
});

it("saves the kept name when the field it came back in is left", async () => {
  page.workflows = [snapshot];
  await withPage(async (redraw) => {
    await chooseAction("Rename");
    await typeWorkflowName("My title");
    page.workflows = [{ ...snapshot, updatedAt: "2026-12-25T12:00:00.000Z" }];
    await redraw();
    await leaveWorkflowName();
    expect(page.mutate).not.toHaveBeenCalled();
    await chooseAction("Rename");
    const input = document.querySelector<HTMLInputElement>("[aria-label='Workflow name']")!;
    expect(input.value).toBe("My title");
    await act(async () => input.focus());
    await leaveWorkflowName();
    expect(page.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: expect.objectContaining({ name: "My title" }) }),
    );
  });
});

it("keeps edits made after renaming a card while the list is still on its way", async () => {
  page.workflows = [snapshot];
  await withPage(async () => {
    await chooseAction("Rename");
    await typeWorkflowName("New name");
    await leaveWorkflowName();
  });
  const rename = page.mutate.mock.calls[0]![0].workflow;
  const key = `here:${snapshot.id}`;
  const save = vi.fn().mockResolvedValue({ ok: true });
  const drawing = unsavedDrawings.get(key) ?? new WorkflowDrawing(key, snapshot, save, page.toast);
  const close = drawing.open(() => {});
  try {
    drawing.receive(snapshot, true);
    drawing.edit({ ...drawing.doc, description: "New description" });
    drawing.receive(rename, true);
    expect(await drawing.save()).toBe(true);
    expect(drawing.view()).toMatchObject({
      doc: { name: "New name", description: "New description" },
      conflict: null,
      saveState: "saved",
    });
  } finally {
    close();
  }
});

const renameConflict =
  "This workflow was changed somewhere else. Open it to choose which version to keep.";

it.each(["before", "after"])(
  "reports a refused rename once when the change arrives %s the reply",
  async (when) => {
    page.workflows = [snapshot];
    const refusal = {
      ok: false,
      interrupted: false,
      issues: [],
      message: "This workflow changed.",
      changed: true,
    };
    const reply = deferred<typeof refusal>();
    page.reply = reply.promise;
    await withPage(async (redraw) => {
      await chooseAction("Rename");
      await typeWorkflowName("My title");
      await leaveWorkflowName();
      expect(page.mutate).toHaveBeenCalledOnce();
      if (when === "after") {
        await act(async () => reply.resolve(refusal));
        expect(page.toast).toHaveBeenCalledOnce();
      }
      const changed = { ...snapshot, name: "Newer", updatedAt: "2090-12-25T12:00:00.000Z" };
      page.workflows = [changed];
      await redraw();
      // The tracker beside the page hands every new list to the drawings that are not saved yet.
      await act(async () => unsavedDrawings.get(`here:${snapshot.id}`)!.receive(changed, true));
      if (when === "before") await act(async () => reply.resolve(refusal));
      expect(document.body.textContent).toContain("Newer");
      expect(page.toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: renameConflict }),
      );
      expect(page.toast).toHaveBeenCalledOnce();
    });
  },
);

it("points to the editor once when a rename already has two versions", async () => {
  const drawing = new WorkflowDrawing(
    `here:${snapshot.id}`,
    snapshot,
    vi.fn().mockResolvedValue({ ok: true }),
    page.toast,
  );
  unsavedDrawings.set(drawing.key, drawing);
  drawing.edit({ ...drawing.doc, description: "Mine" });
  const theirs = { ...snapshot, description: "Theirs", updatedAt: "2026-12-25T12:00:00.000Z" };
  drawing.receive(theirs, true);
  expect(drawing.conflict).not.toBeNull();
  page.workflows = [theirs];
  await withPage(async () => {
    for (let press = 0; press < 2; press++) {
      await chooseAction("Rename");
      if (!press) await typeWorkflowName("My title");
      else
        await act(async () =>
          document.querySelector<HTMLInputElement>("[aria-label='Workflow name']")!.focus(),
        );
      await leaveWorkflowName();
    }
    // Only opening the workflow shows the question, so choosing Rename again never helps.
    expect(page.mutate).not.toHaveBeenCalled();
    expect(page.toast).toHaveBeenCalledOnce();
    expect(page.toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: renameConflict }),
    );
    expect(JSON.stringify(page.toast.mock.calls)).not.toContain("Choose Rename");
  });
});

it("marks an unsaved drawing on its computer until the save succeeds, keeping the run link", async () => {
  page.others = [{ environmentId: "other", label: "Other", ...answered }];
  page.workflows = [snapshot];
  const save = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, interrupted: false, message: "Could not save" })
    .mockResolvedValue({ ok: true });
  const drawing = new WorkflowDrawing(`here:${snapshot.id}`, snapshot, save, page.toast);
  const close = drawing.open(() => {});
  const row = () => document.querySelector('ul[aria-label="Workflows"] li')!;
  const pick = (computer: string) =>
    act(async () => {
      const picker = document.querySelector("select")!;
      picker.value = computer;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  try {
    await withPage(async (redraw) => {
      await pick("here");
      expect(row().textContent).toContain("Never run");
      await act(async () => drawing.edit({ ...snapshot, description: "Local edit" }));
      expect(row().textContent).toContain("Not saved yet");
      expect(row().textContent).not.toContain("Never run");
      await pick("other");
      expect(row().textContent).toContain("Never run");
      await pick("here");
      page.runs = [run({})];
      await redraw();
      await act(async () => {
        drawing.receive(snapshot, true);
        expect(await drawing.save()).toBe(false);
      });
      const latest = [...row().querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Not saved yet"),
      )!;
      await act(async () => latest.click());
      expect(openedRun).toHaveBeenCalledWith({
        to: "/workflows/$environmentId/runs/$runId",
        params: { environmentId: "here", runId: "run" },
      });
      await act(async () => {
        expect(await drawing.save()).toBe(true);
      });
      expect(row().textContent).not.toContain("Not saved yet");
      expect(row().textContent).toContain("Open latest run");
    });
  } finally {
    close();
    drawing.forget();
  }
});

it.each(["New workflow", "Delete", "Cancel run"])(
  "asks to check Workflows after an unanswered %s",
  async (name) => {
    page.workflows = [snapshot];
    page.runs = [run({ status: "running", completedAt: null })];
    page.reply = { ok: false, interrupted: true, issues: [], message: "No answer" };
    page.confirm.mockResolvedValueOnce(true);
    await withPage(async () => {
      if (name === "Delete") await chooseAction(name);
      else if (name === "New workflow") {
        const button = [...document.querySelectorAll("button")].find(
          (el) => el.textContent === name,
        )!;
        await act(async () => button.click());
      } else {
        const open = document.querySelector<HTMLElement>("[aria-label='Run actions']")!;
        await act(async () => open.click());
        const cancel = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((el) =>
          el.textContent?.includes(name),
        )!;
        await act(async () => cancel.click());
      }
      expect(page.mutate).toHaveBeenCalledOnce();
      expect(page.toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "warning",
          description: expect.stringContaining("before trying again"),
        }),
      );
    });
  },
);
