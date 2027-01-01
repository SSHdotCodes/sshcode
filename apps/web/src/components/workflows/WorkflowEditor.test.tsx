// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  WORKFLOW_MAX_NODES,
  type WorkflowDefinition,
  type WorkflowOperation,
} from "@t3tools/contracts";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  connectedIds: ["desk"] as string[],
  toast: vi.fn(),
  zoomIn: vi.fn(),
  fitView: vi.fn(),
  router: { navigate: vi.fn(), state: { location: { href: "/workflows/desk/one" } } },
  listeners: new Set<() => void>(),
  workflows: [] as unknown[],
  mutate: vi.fn(),
  flowProps: null as null | {
    nodes: unknown[];
    onNodesChange: (changes: unknown[]) => void;
    onNodeDragStart?: () => void;
    onSelectionDragStart?: () => void;
    onPaneClick: (event: object) => void;
    onConnectEnd: (event: object, state: object) => void;
  },
  canvas: null as null | {
    mode: string;
    editingId: string | null;
    onCommitText: (id: string, text: string) => void;
  },
  canEdit: true,
  startDialog: null as null | {
    issues: unknown[];
    onStart: (task: string) => Promise<string | null>;
  },
}));

vi.mock("@xyflow/react", async () => ({
  Background: () => null,
  BackgroundVariant: {},
  ConnectionMode: {},
  Handle: () => null,
  MiniMap: () => null,
  NodeResizer: () => null,
  Position: {},
  ReactFlow: await (async () => {
    const { use } = await import("react");
    const { CanvasContext } = await import("./WorkflowCanvasParts");
    return (props: never) => {
      mocks.flowProps = props;
      mocks.canvas = use(CanvasContext);
      return null;
    };
  })(),
  ReactFlowProvider: ({ children }: { children: unknown }) => children,
  SelectionMode: {},
  useReactFlow: () => ({
    fitView: mocks.fitView,
    zoomIn: mocks.zoomIn,
    getZoom: () => 1,
    screenToFlowPosition: () => ({ x: 0, y: 0 }),
  }),
  useStore: () => 1,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.router.navigate,
  useRouter: () => mocks.router,
}));
vi.mock("../../state/environments", async () => {
  const { useSyncExternalStore } = await import("react");
  const useConnectedEnvironmentIds = () =>
    useSyncExternalStore(
      (listener) => {
        mocks.listeners.add(listener);
        return () => mocks.listeners.delete(listener);
      },
      () => mocks.connectedIds,
    );
  return {
    useConnectedEnvironmentIds,
    useEnvironments: () => ({
      environments: [
        {
          environmentId,
          connection: {
            phase: useConnectedEnvironmentIds().includes(environmentId) ? "connected" : "offline",
          },
        },
      ],
    }),
  };
});
vi.mock("../ui/toast", () => ({ toastManager: { add: mocks.toast } }));
vi.mock("../WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ children }: { children: unknown }) => (
    <header>{children as never}</header>
  ),
}));
vi.mock("../chat/ProviderModelPicker", () => ({ ProviderModelPicker: () => null }));
vi.mock("./WorkflowCanvasParts", async () => ({
  CanvasContext: (await import("react")).createContext(null),
  EDGE_TYPES: {},
  FLOW_CLASS_HOOKS: {},
  MARK_COLORS: {},
  NODE_TYPES: {},
}));
vi.mock("./WorkflowInspector", () => ({
  WorkflowInspector: (props: { selectionCount: number }) => (
    <output data-selected-count={props.selectionCount} />
  ),
}));
vi.mock("./WorkflowStartDialog", () => ({
  WorkflowStartDialog: (props: never) => {
    mocks.startDialog = props;
    return null;
  },
}));
vi.mock("./workflowModels", () => ({
  useWorkflowModelCatalog: () => ({ instanceEntries: [], modelOptionsByInstance: new Map() }),
}));
const commands = { mutate: mocks.mutate, compile: vi.fn(), start: vi.fn() };
vi.mock("./useWorkflows", () => ({
  useWorkflowCommands: () => commands,
  useWorkflowsState: () => ({
    state: { version: 1, workflows: mocks.workflows, runs: [] },
    loading: false,
    error: null,
    canEdit: mocks.canEdit,
  }),
}));

vi.mock("./workflowsBeta", () => ({ useWorkflowsBeta: () => true }));
import { keptTextTarget, setKeptText } from "../../hooks/useKeptText";
import { useComposerDraftStore } from "../../composerDraftStore";
import { WorkflowRunChatsTracker } from "./WorkflowRunChatsTracker";
import { exampleWorkflow } from "./workflowExamples";
import { WorkflowEditorPage } from "./WorkflowEditor";
import { unsavedDrawings } from "./pendingWorkflows";

const environmentId = EnvironmentId.make("desk");
const original = exampleWorkflow("2026-12-24T00:00:00.000Z", true);
const box = original.nodes[0]!;
let container: HTMLDivElement;
let root: Root;

function render() {
  act(() =>
    root.render(<WorkflowEditorPage environmentId={environmentId} workflowId={original.id} />),
  );
}
function setConnected(connected: boolean) {
  act(() => {
    mocks.connectedIds = connected ? ["desk"] : [];
    for (const listener of mocks.listeners) listener();
  });
}
const settle = () => act(() => vi.advanceTimersByTimeAsync(1_000));
const moveBox = (x: number) =>
  act(() =>
    mocks.flowProps!.onNodesChange([{ type: "position", id: box.id, position: { x, y: box.y } }]),
  );
const LOST = { ok: false, message: "Lost", issues: [], interrupted: false };
const label = () => container.querySelector("[aria-live=polite]")!.textContent;
const savedCopies = () =>
  mocks.mutate.mock.calls.map(
    ([operation]) => (operation as Extract<WorkflowOperation, { type: "save" }>).workflow,
  );
const press = (key: string, target: HTMLElement = document.body) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        ctrlKey: target === document.body,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
const boxCount = (workflow: WorkflowDefinition) => workflow.nodes.length;
const shownX = () =>
  (mocks.flowProps!.nodes as { id: string; position: { x: number } }[]).find(
    (node) => node.id === box.id,
  )!.position.x;
const boxX = (workflow: WorkflowDefinition) => workflow.nodes.find((node) => node.id === box.id)!.x;

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T12:00:00.000Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.connectedIds = ["desk"];
  mocks.canEdit = true;
  mocks.workflows = [original];
  mocks.router.navigate.mockReset();
  mocks.toast.mockReset();
  mocks.router.state.location.href = "/workflows/desk/one";
  commands.compile.mockReset();
  commands.start.mockReset();
  mocks.mutate
    .mockReset()
    .mockImplementation(async () =>
      mocks.connectedIds.length > 0 ? { ok: true, value: undefined } : LOST,
    );
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  unsavedDrawings.clear();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("honors motion changes on the next zoom or fit without reopening the canvas", async () => {
  let reduce = true;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query === "(prefers-reduced-motion: reduce)",
  }));
  await press("=");
  expect(mocks.zoomIn).toHaveBeenLastCalledWith({ duration: 0 });
  const fit = container.querySelector<HTMLButtonElement>('button[aria-label="Fit to screen"]')!;
  act(() => fit.click());
  expect(mocks.fitView).toHaveBeenLastCalledWith(expect.objectContaining({ duration: 0 }));
  reduce = false;
  act(() => fit.click());
  expect(mocks.fitView).toHaveBeenLastCalledWith(expect.objectContaining({ duration: 240 }));
});

const reloadWouldAsk = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

it("asks before reloading a local drawing until the conflict is resolved", async () => {
  expect(reloadWouldAsk()).toBe(false);
  moveBox(500);
  mocks.workflows = [{ ...original, name: "Theirs", updatedAt: "2026-12-24T13:00:00.000Z" }];
  render();
  expect(reloadWouldAsk()).toBe(true);
  await act(async () => root.render(null));
  expect(reloadWouldAsk()).toBe(true);
  await act(async () =>
    root.render(
      <StrictMode>
        <WorkflowEditorPage environmentId={environmentId} workflowId={original.id} />
      </StrictMode>,
    ),
  );
  const load = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Load theirs",
  )!;
  await act(async () => load.click());
  expect(reloadWouldAsk()).toBe(false);
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("protects a pending edit and lets the app await the save when it quits", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(550);
  expect(reloadWouldAsk()).toBe(true);
  const saves: Promise<unknown>[] = [];
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("t3code:flush-pending-storage", {
        detail: { waitUntil: (save: Promise<unknown>) => saves.push(save) },
      }),
    );
  });
  expect(savedCopies().map(boxX)).toEqual([550]);
  expect(saves).toHaveLength(1);
  expect(reloadWouldAsk()).toBe(true);
  await act(async () => {
    answer({ ok: true, value: undefined });
    await Promise.all(saves);
  });
  expect(reloadWouldAsk()).toBe(false);
  await settle();
  expect(savedCopies().map(boxX)).toEqual([550]);
});

it("saves a drawing edited while the server restarts once it is back", async () => {
  mocks.mutate.mockResolvedValueOnce(LOST);
  moveBox(500);
  await settle();
  expect(label()).toBe("Not saved");

  setConnected(false);
  moveBox(600);
  await settle();
  expect(label()).toBe("Not saved");

  setConnected(true);
  await settle();
  expect(boxX(savedCopies().at(-1)!)).toBe(600);
  expect(label()).toBe("Saved");
});

it("knows its own copy when the answer to a save was lost", async () => {
  mocks.mutate.mockResolvedValueOnce(LOST);
  moveBox(500);
  await settle();
  setConnected(false);

  setConnected(true);
  mocks.workflows = [savedCopies()[0]!];
  render();
  await settle();
  expect(label()).toBe("Saved");
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
});

it("takes the computer's name for a save whose answer was lost", async () => {
  mocks.mutate.mockResolvedValueOnce(LOST);
  moveBox(500);
  await settle();
  setConnected(false);

  setConnected(true);
  mocks.workflows = [{ ...savedCopies()[0]!, name: "Check the release" }];
  render();
  await settle();
  expect(label()).toBe("Saved");
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
  moveBox(600);
  await settle();
  expect(savedCopies().at(-1)!.name).toBe("Check the release");
});

it.each(["before", "after"])(
  "keeps both drawings when a different save has the same time %s the refusal",
  async (when) => {
    let answer!: (result: unknown) => void;
    mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    moveBox(500);
    await settle();
    const receiveOther = () => {
      mocks.workflows = [{ ...original, updatedAt: savedCopies()[0]!.updatedAt }];
      render();
    };
    if (when === "before") receiveOther();
    await act(async () => answer(LOST));
    if (when === "after") receiveOther();
    expect(label()).toBe("Changed on another device");
    expect(shownX()).toBe(500);
    expect(mocks.mutate).toHaveBeenCalledOnce();
  },
);

it("asks before saving over a newer copy from another device after a reconnect", async () => {
  setConnected(false);
  moveBox(500);
  await settle();

  setConnected(true);
  await act(() => vi.advanceTimersByTimeAsync(100));
  mocks.workflows = [{ ...original, name: "Theirs", updatedAt: "2026-12-24T13:00:00.000Z" }];
  render();
  await settle();
  expect(label()).toBe("Changed on another device");
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("saves mine over theirs when theirs came while my save was on its way", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await settle();
  mocks.workflows = [{ ...original, name: "Theirs", updatedAt: "2026-12-24T13:00:00.000Z" }];
  render();
  await act(async () => answer({ ok: true, value: undefined }));
  expect(label()).toBe("Changed on another device");

  const keepMine = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Keep mine",
  )!;
  await act(async () => keepMine.click());
  await settle();
  expect(savedCopies().map((workflow) => workflow.name)).toEqual([original.name, original.name]);
  expect(savedCopies().map(boxX)).toEqual([500, 500]);
  expect(label()).toBe("Saved");
});

it("asks about the newest copy when the other device goes on while it asks", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await settle();
  const theirs = (name: string, hour: number) => {
    mocks.workflows = [{ ...original, name, updatedAt: `2026-12-24T${hour}:00:00.000Z` }];
    render();
  };
  theirs("Theirs", 13);
  await act(async () => answer({ ok: true, value: undefined }));
  theirs("Theirs, newer", 14);
  expect(label()).toBe("Changed on another device");
  // Still mine until the question is answered.
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  expect(field.value).toBe(original.name);

  const loadTheirs = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Load theirs",
  )!;
  await act(async () => loadTheirs.click());
  expect(field.value).toBe("Theirs, newer");
  expect(label()).toBe("Saved");
});

it("says saved again after an edit is undone before it was saved", async () => {
  await press("a");
  await press("d");
  expect(label()).toBe("Saving…");
  await press("z");
  await settle();
  expect(label()).toBe("Saved");
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("undoes a change from another window separately from the preceding local change", async () => {
  await act(async () => mocks.flowProps!.onNodeDragStart?.());
  moveBox(500);
  await settle();
  mocks.workflows = [
    { ...savedCopies()[0]!, name: "Renamed elsewhere", updatedAt: "2026-12-24T13:00:00.000Z" },
  ];
  render();
  await press("z");
  await settle();
  expect(savedCopies().at(-1)?.name).toBe(original.name);
  expect(shownX()).toBe(500);
  await press("z");
  expect(shownX()).toBe(box.x);
});

it("does not redo an old drawing over a newer one from another window", async () => {
  await act(async () => mocks.flowProps!.onNodeDragStart?.());
  moveBox(500);
  await press("z");
  await settle();
  mocks.workflows = [
    { ...original, name: "Renamed elsewhere", updatedAt: "2026-12-24T13:00:00.000Z" },
  ];
  render();
  await press("y");
  await settle();
  expect(shownX()).toBe(box.x);
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("saves the undone drawing when the undo came while the edit was being saved", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await press("a");
  await press("d");
  await settle();
  expect(savedCopies().map(boxCount)).toEqual([original.nodes.length * 2]);

  await press("z");
  await settle();
  await act(async () => answer({ ok: true, value: undefined }));
  await settle();
  expect(savedCopies().map(boxCount)).toEqual([original.nodes.length * 2, original.nodes.length]);
  expect(label()).toBe("Saved");
});

it("saves the undone drawing when nobody knows whether the edit was saved", async () => {
  mocks.mutate.mockResolvedValueOnce(LOST);
  await press("a");
  await press("d");
  await settle();
  expect(label()).toBe("Not saved");

  // The computer may hold the copies already, so going back has to be saved too.
  await press("z");
  await settle();
  expect(savedCopies().map(boxCount)).toEqual([original.nodes.length * 2, original.nodes.length]);
  expect(label()).toBe("Saved");
});

it("keeps the old name when Escape leaves the name field", async () => {
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  const type = (value: string) =>
    act(async () => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("Not this");
  await press("Escape", field);
  await settle();
  expect(field.value).toBe(original.name);
  expect(mocks.mutate).not.toHaveBeenCalled();

  await type("This one");
  await press("Enter", field);
  await settle();
  expect(savedCopies().map((workflow) => workflow.name)).toEqual(["This one"]);
});

it("changes nothing with the keyboard on a drawing it may only read", async () => {
  mocks.canEdit = false;
  render();
  await press("a");
  await press("d");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length);
});

it("asks the model once when ⌘Enter is pressed twice, and never on a drawing it may only read", async () => {
  let answer!: (value: unknown) => void;
  commands.compile.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const open = [...container.querySelectorAll("button")].find((button) =>
    button.textContent!.includes("Make with AI"),
  )!;
  await act(async () => open.click());
  const field = container.querySelector<HTMLTextAreaElement>(
    "textarea[aria-label='Describe the workflow']",
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Opus leads",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () =>
    act(async () => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
      );
    });
  mocks.canEdit = false;
  render();
  await submit();
  expect(commands.compile).not.toHaveBeenCalled();

  mocks.canEdit = true;
  render();
  await submit();
  await submit();
  expect(commands.compile).toHaveBeenCalledTimes(1);
  // The question outlives this visit, and the next test starts without one.
  await act(async () => answer({ ok: false, interrupted: true, message: "", issues: [] }));
  expect(mocks.toast).toHaveBeenLastCalledWith(
    expect.objectContaining({
      title: "Couldn't make it",
      description: "The answer did not arrive. Try again.",
    }),
  );
});

it("tells the start dialog that a run with things to fix did not start", async () => {
  commands.start.mockResolvedValue({
    ok: false,
    message: "Fix workflow issues before starting.",
    issues: [{ message: "Choose a model.", nodeId: box.id, edgeId: null }],
    interrupted: false,
  });
  let answer: string | null = null;
  await act(async () => {
    answer = await mocks.startDialog!.onStart("Ship it");
  });
  // Null would mean that the run started, and the dialog would drop the task.
  expect(answer).not.toBeNull();
  expect(commands.start).toHaveBeenCalledWith(
    expect.objectContaining({ expectedUpdatedAt: original.updatedAt }),
  );
});

const typeInto = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("keeps the drawing you described while you look at another page", async () => {
  const prompt = () =>
    container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Describe the workflow']")!;
  const openPrompt = () =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent!.includes("Make with AI"))!
        .click(),
    );
  await openPrompt();
  await typeInto(prompt(), "Opus leads, two Sonnets test");
  await act(async () => root.render(null));
  render();
  await openPrompt();
  expect(prompt().value).toBe("Opus leads, two Sonnets test");
  await typeInto(prompt(), "");
});

it("still offers what the model drew while you looked at another page", async () => {
  const button = (words: string) =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent!.includes(words));
  const click = (words: string) => act(async () => button(words)!.click());
  for (const back of ["after", "before"] as const) {
    let answer!: (value: unknown) => void;
    commands.compile.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await click("Make with AI");
    await click("Resolve drawing");
    await act(async () => root.render(null));
    if (back === "before") {
      render();
      await click("Make with AI");
      expect((button("Resolve drawing") as HTMLButtonElement).disabled).toBe(true);
    }
    await act(async () =>
      answer({ ok: true, value: { workflow: original, summary: "Done", issues: [] } }),
    );
    if (back === "after") render();
    expect(button("Apply"), back).toBeDefined();
    await click("Apply");
    expect(button("Apply")).toBeUndefined();
  }
});

it.each(["before", "after"])(
  "forgets a proposal when its workflow disappears %s the answer",
  async (when) => {
    const button = (words: string) =>
      [...container.querySelectorAll("button")].find((entry) => entry.textContent!.includes(words));
    let answer!: (value: unknown) => void;
    commands.compile.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const finish = () =>
      act(async () =>
        answer({ ok: true, value: { workflow: original, summary: "Done", issues: [] } }),
      );
    await act(async () => button("Make with AI")!.click());
    await act(async () => button("Resolve drawing")!.click());
    if (when === "after") await finish();
    mocks.workflows = [];
    await act(async () => root.render(<WorkflowRunChatsTracker />));
    if (when === "before") await finish();
    mocks.workflows = [original];
    render();
    expect(button("Apply")).toBeUndefined();
  },
);

it("drops unsent prompts and tasks only after this computer confirms the workflow is gone", async () => {
  const gone = [`workflow-prompt:desk:${original.id}`, `workflow-start:desk:${original.id}`];
  const others = [`workflow-start:other:${original.id}`, "workflow-start:desk:another"];
  const boxes = [...gone, ...others];
  const kept = () =>
    boxes.filter(
      (key) => useComposerDraftStore.getState().getComposerDraft(keptTextTarget(key))?.prompt,
    );
  await act(async () => root.render(null));
  try {
    for (const key of boxes) setKeptText(key, "half a task");
    mocks.workflows = [original, { ...original, id: "another" }];
    await leavePage();
    expect(kept()).toEqual(boxes);
    setConnected(false);
    mocks.workflows = mocks.workflows.slice(1);
    await leavePage();
    expect(kept()).toEqual(boxes);
    setConnected(true);
    expect(kept()).toEqual(others);
  } finally {
    for (const key of boxes) setKeptText(key, "");
  }
});

it("saves the name being typed when a shortcut leads to another page", async () => {
  await typeInto(container.querySelector("input[aria-label='Workflow name']")!, "Release team");
  await act(async () => root.render(null));
  await settle();
  expect(savedCopies().map((workflow) => workflow.name)).toEqual(["Release team"]);
});

it("offers no resizing or writing on the canvas of a drawing it may only read", () => {
  expect(mocks.canvas!.mode).toBe("edit");
  mocks.canEdit = false;
  render();
  expect(mocks.canvas!.mode).not.toBe("edit");
});

it("takes one press to undo a drag of several boxes, and the next press undoes what came before", async () => {
  await press("a");
  await press("d");
  // For a marked group React Flow calls both, one after the other.
  await act(async () => {
    mocks.flowProps!.onNodeDragStart?.();
    mocks.flowProps!.onSelectionDragStart?.();
  });
  moveBox(500);
  await press("z");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length * 2);
  await press("z");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length);
});

it("keeps the new name when a change made before it is undone", async () => {
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  await press("a");
  await press("d");
  await act(async () => field.focus());
  await typeInto(field, "Release team");
  await press("Enter", field);
  expect(field.value).toBe("Release team");

  // The name is the newest change, so it goes first and by itself.
  await press("z");
  expect(field.value).toBe(original.name);
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length * 2);
  await press("z");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length);
});

it("leaves the drawing alone when the press already undid something else", async () => {
  await press("a");
  await press("d");
  // Like the app's own listener, right after a chat was settled from the sidebar.
  const undoChat = (event: Event) => event.preventDefault();
  window.addEventListener("keydown", undoChat, true);
  await press("z");
  window.removeEventListener("keydown", undoChat, true);
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length * 2);
  await press("z");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length);
});

it("clears only the words the applied drawing was made from", async () => {
  const button = (words: string) =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent!.includes(words))!;
  const prompt = () =>
    container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Describe the workflow']")!;
  const answer = { ok: true, value: { workflow: original, summary: "Done", issues: [] } };
  const click = (words: string) => act(async () => button(words).click());

  await click("Make with AI");
  await typeInto(prompt(), "Three testers");
  commands.compile.mockResolvedValue(answer);
  await click("Resolve drawing");
  await click("Apply");
  await click("Make with AI");
  expect(prompt().value).toBe("Three testers");

  await click("Make it");
  await click("Apply");
  await click("Make with AI");
  expect(prompt().value).toBe("");
});

it("no longer counts copies as selected once they are undone, so Delete keeps the redo", async () => {
  const selected = () =>
    container.querySelector<HTMLElement>("[data-selected-count]")!.dataset.selectedCount;
  await press("a");
  await press("d");
  expect(selected()).toBe(String(original.nodes.length));
  await press("z");
  expect(selected()).toBe("0");
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
  });
  await press("y");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length * 2);
});

it("forgets what the computer refused once the change behind it is undone", async () => {
  const before = mocks.startDialog!.issues;
  await press("a");
  await press("d");
  commands.start.mockResolvedValue({
    ok: false,
    message: "Fix workflow issues before starting.",
    issues: [{ message: "Too many agents.", nodeId: null, edgeId: null }],
    interrupted: false,
  });
  await act(async () => void (await mocks.startDialog!.onStart("Ship it")));
  expect(mocks.startDialog!.issues).toMatchObject([{ message: "Too many agents." }]);
  await press("z");
  expect(mocks.startDialog!.issues).toEqual(before);
});

it("leaves Enter to the button that has the focus while a box is selected", async () => {
  await act(async () =>
    mocks.flowProps!.onNodesChange([{ type: "select", id: box.id, selected: true }]),
  );
  const enterOn = async (target: HTMLElement) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => void target.dispatchEvent(event));
    return { taken: event.defaultPrevented, editing: mocks.canvas!.editingId };
  };
  const start = [...container.querySelectorAll("button")].find((button) =>
    button.textContent!.includes("Start"),
  )!;
  expect(await enterOn(start)).toEqual({ taken: false, editing: null });
  expect(await enterOn(document.body)).toEqual({ taken: true, editing: box.id });
});

it("goes on with a drawing that could not be saved before you looked at another page", async () => {
  setConnected(false);
  moveBox(500);
  await act(async () => root.render(null));
  await settle();
  expect(savedCopies()).toHaveLength(0);

  render();
  expect(shownX()).toBe(500);
  expect(label()).toBe("Not saved");
  setConnected(true);
  await settle();
  expect(boxX(savedCopies().at(-1)!)).toBe(500);
  expect(label()).toBe("Saved");

  // Saved, so the next visit shows what the computer has.
  await act(async () => root.render(null));
  mocks.workflows = [{ ...savedCopies().at(-1)!, name: "Later, elsewhere" }];
  render();
  expect(
    container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!.value,
  ).toBe("Later, elsewhere");
});

it("keeps an unsaved drawing through a visit before the computer says who may edit", async () => {
  setConnected(false);
  moveBox(500);
  await act(async () => root.render(null));
  mocks.canEdit = false;
  render();
  await act(async () => root.render(null));
  mocks.canEdit = true;
  setConnected(true);
  render();
  await settle();
  expect(shownX()).toBe(500);
  expect(boxX(savedCopies().at(-1)!)).toBe(500);
});

it("still asks about another device's change after a visit to another page", async () => {
  setConnected(false);
  moveBox(500);
  await act(async () => root.render(null));
  await settle();
  setConnected(true);
  mocks.workflows = [{ ...original, name: "Theirs", updatedAt: "2026-12-24T13:00:00.000Z" }];
  render();
  await settle();
  expect(label()).toBe("Changed on another device");
  expect(shownX()).toBe(500);
  expect(savedCopies()).toHaveLength(0);
});

it("shows the other computer's copy when you go straight to it", async () => {
  moveBox(500);
  const tower = EnvironmentId.make("tower");
  mocks.connectedIds = ["desk", "tower"];
  mocks.workflows = [{ ...original, name: "On Tower", updatedAt: "2026-12-23T00:00:00.000Z" }];
  await act(async () =>
    root.render(<WorkflowEditorPage environmentId={tower} workflowId={original.id} />),
  );
  expect(
    container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!.value,
  ).toBe("On Tower");
  expect(shownX()).toBe(box.x);
});

it("takes over the name the computer gives a new workflow, and keeps it at the next change", async () => {
  const field = () =>
    container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  await press("a");
  await press("d");
  await settle();
  const saved = savedCopies().at(-1)!;
  mocks.workflows = [saved];
  render();
  // Named by itself a few seconds after the save, which is not an edit: same stamp.
  mocks.workflows = [{ ...saved, name: "Release Crew" }];
  render();
  expect(field().value).toBe("Release Crew");
  expect(label()).toBe("Saved");

  moveBox(500);
  await settle();
  expect(savedCopies().at(-1)!.name).toBe("Release Crew");
  // Undo is about the drawing, never back to the name before.
  await press("z");
  await settle();
  expect(field().value).toBe("Release Crew");
  expect(savedCopies().at(-1)!.name).toBe("Release Crew");
});

it("keeps the name you type while the computer names the workflow", async () => {
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  await act(async () => field.focus());
  await typeInto(field, "Mine");
  await press("Enter", field);
  mocks.workflows = [{ ...original, name: "Release Crew" }];
  render();
  await settle();
  expect(field.value).toBe("Mine");
  expect(savedCopies().map((workflow) => workflow.name)).toEqual(["Mine"]);
});

it("undoes a move made with the arrow keys by itself", async () => {
  // React Flow's own key handler reports only the new place, without a drag before it.
  const nudge = (x: number) =>
    act(() =>
      mocks.flowProps!.onNodesChange([
        { type: "position", id: box.id, position: { x, y: box.y }, dragging: false },
      ]),
    );
  await press("a");
  await press("d");
  nudge(box.x + 5);
  nudge(box.x + 10);
  await press("z");
  expect(shownX()).toBe(box.x);
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length * 2);
  await press("y");
  expect(shownX()).toBe(box.x + 10);
  await press("z");
  await press("z");
  expect(mocks.flowProps!.nodes).toHaveLength(original.nodes.length);
});

it("takes one press to undo a drag also after the box was let go", async () => {
  const drag = (x: number, dragging: boolean) =>
    act(() =>
      mocks.flowProps!.onNodesChange([
        { type: "position", id: box.id, position: { x, y: box.y }, dragging },
      ]),
    );
  await act(async () => mocks.flowProps!.onNodeDragStart?.());
  drag(400, true);
  drag(500, true);
  drag(500, false);
  await press("z");
  expect(shownX()).toBe(box.x);
});

it("saves a newer stamp than the copy it replaces, also where this device's clock is behind", async () => {
  // Stamps say which copy is newer; the other device would ignore an older one and save over it.
  mocks.workflows = [{ ...original, updatedAt: "2026-12-24T12:05:00.000Z" }];
  render();
  moveBox(500);
  await settle();
  moveBox(600);
  await settle();
  const stamps = savedCopies().map((workflow) => workflow.updatedAt);
  expect(stamps).toHaveLength(2);
  expect(stamps[0]! > "2026-12-24T12:05:00.000Z").toBe(true);
  expect(stamps[1]! > stamps[0]!).toBe(true);
  expect(mocks.mutate.mock.calls.map(([operation]) => operation)).toMatchObject([
    { expectedUpdatedAt: "2026-12-24T12:05:00.000Z" },
    { expectedUpdatedAt: stamps[0] },
  ]);
});

it("keeps what you did while the model drew, and says which boxes its drawing takes away", async () => {
  const button = (words: string) =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent!.includes(words))!;
  const click = (words: string) => act(async () => button(words).click());
  let answer!: (result: unknown) => void;
  commands.compile.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await click("Make with AI");
  await click("Resolve drawing");

  await press("a");
  await press("d");
  await moveBox(box.x + 400);
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  await act(async () => field.focus());
  await typeInto(field, "Release team");
  await press("Enter", field);
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
  });
  await act(async () => mocks.flowProps!.onPaneClick({}));
  await act(async () => mocks.canvas!.onCommitText(mocks.canvas!.editingId!, "Release week"));
  await act(async () =>
    answer({ ok: true, value: { workflow: original, summary: "Done", issues: [] } }),
  );
  expect(container.textContent).toContain(
    `${original.nodes.length + original.edges.length} removed`,
  );

  await click("Apply");
  await settle();
  const saved = savedCopies().at(-1)!;
  expect(saved.nodes).toEqual([{ ...box, x: box.x + 400 }, ...original.nodes.slice(1)]);
  expect(saved.name).toBe("Release team");
  expect(saved.marks?.map((mark) => mark.kind === "text" && mark.text)).toEqual(["Release week"]);
});

it.each([
  { meanwhile: "/workflows/desk/one", revisit: false, opens: 1 },
  { meanwhile: "/desk/other-chat", revisit: false, opens: 0 },
  { meanwhile: "/workflows/desk/one", revisit: true, opens: 0 },
])(
  "opens the started run only from its own page: $meanwhile (revisit $revisit)",
  async ({ meanwhile, revisit, opens }) => {
    let answer!: (result: unknown) => void;
    commands.start.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { onStart } = mocks.startDialog!;
    await act(async () => void onStart("Ship it"));
    mocks.router.state.location.href = meanwhile;
    if (revisit) {
      await act(async () => root.render(null));
      render();
    }
    await act(async () => answer({ ok: true, value: { runId: "run" } }));
    expect(commands.start).toHaveBeenCalledOnce();
    expect(mocks.router.navigate).toHaveBeenCalledTimes(opens);
  },
);

it("keeps a drawing whose save fails only after you came back to the page", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await act(async () => root.render(null));
  render();
  await act(async () => answer(LOST));
  // This visit started before anybody knew; the next one goes on with the unsaved drawing.
  await act(async () => root.render(null));
  await settle();
  render();
  expect(shownX()).toBe(500);
  await settle();
  expect(boxX(savedCopies().at(-1)!)).toBe(500);
});

it("says that the canvas is full instead of taking boxes that could never be saved", async () => {
  while (mocks.flowProps!.nodes.length * 2 <= WORKFLOW_MAX_NODES) {
    await press("a");
    await press("d");
  }
  expect(mocks.toast).not.toHaveBeenCalled();
  const fits = mocks.flowProps!.nodes.length;
  await press("a");
  await press("d");
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(mocks.flowProps!.nodes).toHaveLength(fits);

  // Up to the last box, also one drawn by dropping an arrow on the empty canvas.
  const pane = container.appendChild(document.createElement("div"));
  pane.className = "react-flow__pane";
  const dropArrow = () =>
    act(async () =>
      mocks.flowProps!.onConnectEnd({ target: pane }, { isValid: false, fromNode: { id: box.id } }),
    );
  for (let count = fits; count < WORKFLOW_MAX_NODES; count++) await dropArrow();
  expect(mocks.toast).toHaveBeenCalledOnce();
  await dropArrow();
  expect(mocks.toast).toHaveBeenCalledTimes(2);
  await settle();
  const saved = savedCopies().at(-1)!;
  expect(saved.nodes).toHaveLength(WORKFLOW_MAX_NODES);
  expect(saved.edges.every((edge) => saved.nodes.some((node) => node.id === edge.to))).toBe(true);
});

it("keeps the real name behind the read-only workflow field through blur and autosave", async () => {
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  expect(field.value).toBe(original.name);
  act(() => field.focus());
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(field.value).toMatch(/^Task \w+$/);
  expect(field.readOnly).toBe(true);
  expect(container.querySelector("h1")?.textContent).toBe(field.value);
  act(() => field.blur());
  await settle();
  expect(mocks.mutate).not.toHaveBeenCalled();
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
  );
  expect(field.value).toBe(original.name);
  expect(field.readOnly).toBe(false);
});

/** A computer that keeps one copy and refuses a save made from another one, like the real one. */
function strictComputer() {
  let stored = original;
  let loseAnswer = false;
  mocks.mutate.mockImplementation(
    async (operation: Extract<WorkflowOperation, { type: "save" }>) => {
      if (
        operation.expectedUpdatedAt !== undefined &&
        operation.expectedUpdatedAt !== stored.updatedAt
      )
        return {
          ...LOST,
          message: "This workflow changed. Check it and try again.",
          changed: true,
        };
      stored = operation.workflow;
      return loseAnswer ? LOST : { ok: true, value: undefined };
    },
  );
  return {
    stored: () => stored,
    loseAnswers: (lose: boolean) => void (loseAnswer = lose),
    replace: (workflow: WorkflowDefinition) => void (stored = workflow),
    /** The list of workflows arrives in the window. */
    deliver: () => {
      mocks.workflows = [stored];
      render();
    },
  };
}

it("does not ask about its own copy when the list comes back after the second try", async () => {
  const computer = strictComputer();
  computer.loseAnswers(true);
  moveBox(500);
  await settle();
  setConnected(false);
  computer.loseAnswers(false);
  setConnected(true);
  // The list takes longer than the 600 ms the second try waits.
  await settle();
  computer.deliver();
  await settle();
  expect(label()).toBe("Saved");
});

it("sends what was drawn since, once its own copy turns up after a refusal", async () => {
  const computer = strictComputer();
  computer.loseAnswers(true);
  moveBox(500);
  await settle();
  setConnected(false);
  computer.loseAnswers(false);
  moveBox(600);
  setConnected(true);
  await settle();
  expect(label()).toBe("Not saved");
  computer.deliver();
  await settle();
  expect(label()).toBe("Saved");
  expect(boxX(computer.stored())).toBe(600);
});

it.each(["mine", "theirs"])(
  "asks when the computer went back to an older copy, and saves after keeping %s",
  async (choice) => {
    const computer = strictComputer();
    moveBox(500);
    await settle();
    computer.deliver();
    expect(label()).toBe("Saved");
    // Another computer replaced the workflow.
    computer.replace({ ...original, name: "From Desk" });
    moveBox(600);
    computer.deliver();
    await settle();
    expect(label()).toBe("Changed on another device");
    const words = choice === "mine" ? "Keep mine" : "Load theirs";
    const answer = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === words,
    );
    await act(async () => answer!.click());
    await settle();
    expect(label()).toBe("Saved");
    if (choice === "theirs") expect(shownX()).toBe(boxX(original));
    moveBox(700);
    await settle();
    expect(label()).toBe("Saved");
    expect(boxX(computer.stored())).toBe(700);
  },
);

async function answerConflict(choice: "Keep mine" | "Load theirs") {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === choice);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

it("keeps mine when the first save succeeded but its reply follows the choice", async () => {
  const computer = strictComputer();
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await settle();
  // The server applied my first edit. A second window saw it and moved the same box.
  const mine = savedCopies()[0]!;
  computer.replace(mine);
  computer.deliver();
  computer.replace({
    ...mine,
    updatedAt: "2026-12-24T13:00:00.000Z",
    nodes: mine.nodes.map((node) => (node.id === box.id ? { ...node, x: 700 } : node)),
  });
  computer.deliver();
  await answerConflict("Keep mine");
  await act(async () => answer({ ok: true, value: undefined }));
  await settle();
  expect(label()).toBe("Saved");
  expect(shownX()).toBe(500);
  expect(boxX(computer.stored())).toBe(500);
});

it("loading theirs after a lost reply does not write another revision", async () => {
  const computer = strictComputer();
  computer.loseAnswers(true);
  moveBox(500);
  await settle();
  computer.loseAnswers(false);
  computer.replace({ ...original, name: "Another copy", updatedAt: "2026-12-24T13:00:00.000Z" });
  computer.deliver();
  await answerConflict("Load theirs");
  await settle();
  expect(shownX()).toBe(box.x);
  expect(savedCopies()).toHaveLength(1);
});

it("preserves a manual rename when the other window picked the same millisecond and only the reply was lost", async () => {
  vi.setSystemTime(new Date("2026-12-23T12:00:00.000Z"));
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  await act(async () => field.focus());
  await typeInto(field, "My name");
  await press("Enter", field);
  mocks.mutate.mockResolvedValueOnce(LOST);
  await settle();
  expect(savedCopies()[0]!.name).toBe("My name");
  mocks.workflows = [{ ...original, updatedAt: savedCopies()[0]!.updatedAt, name: "Their name" }];
  render();
  await settle();
  expect({ name: field.value, status: label() }).toEqual({
    name: "My name",
    status: "Changed on another device",
  });
});

it("saves the next edit after keeping mine over a restored copy with the clock still behind both", async () => {
  const computer = strictComputer();
  computer.replace({ ...original, updatedAt: "2026-12-26T00:00:00.000Z" });
  computer.deliver();
  computer.replace({ ...original, name: "Restored", updatedAt: "2026-12-25T00:00:00.000Z" });
  moveBox(500);
  computer.deliver();
  await settle();
  await answerConflict("Keep mine");
  await settle();
  computer.deliver();
  expect(label()).toBe("Saved");
  expect(boxX(computer.stored())).toBe(500);
  moveBox(600);
  await settle();
  computer.deliver();
  expect({ status: label(), x: boxX(computer.stored()) }).toEqual({ status: "Saved", x: 600 });
});

it("does not let the first visit's late refusal evict the second visit's unsaved edit", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await act(async () => root.render(null));
  render();
  // Visits share one sender. A dropped connection can still leave a reply behind.
  setConnected(false);
  await settle();
  setConnected(true);
  moveBox(700);
  mocks.mutate.mockResolvedValueOnce(LOST);
  await act(async () => root.render(null));
  expect(savedCopies().map(boxX)).toEqual([500, 700]);
  await act(async () => answer({ ...LOST, changed: true }));
  render();
  expect(shownX()).toBe(700);
});

it("keeps a server auto-name after a lost reply when another edit is already pending before the echo arrives", async () => {
  const computer = strictComputer();
  computer.loseAnswers(true);
  moveBox(500);
  await settle();
  const first = savedCopies()[0]!;
  // The server accepted the first save and auto-named it while the reply was lost.
  computer.replace({ ...first, name: "Review pipeline" });
  computer.loseAnswers(false);
  // Another edit puts saveState into "saving" before the server's echo arrives.
  moveBox(600);
  computer.deliver();
  await settle();
  expect(label()).toBe("Saved");
  expect(computer.stored().name).toBe("Review pipeline");
});

it("keeps the computer's name if it arrives before the reply and a second save is waiting", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await settle();
  moveBox(600);
  await settle();
  mocks.workflows = [{ ...savedCopies()[0]!, name: "Review pipeline" }];
  render();
  await act(async () => answer({ ok: true, value: undefined }));
  await settle();
  expect(savedCopies().map(boxX)).toEqual([500, 600]);
  expect(savedCopies()[1]!.name).toBe("Review pipeline");
  await press("z");
  await settle();
  expect(savedCopies().at(-1)!.name).toBe("Review pipeline");
});

it("does not let the first visit's late refusal resurrect its stale edit after the second visit saved cleanly", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await act(async () => root.render(null));
  render();
  // Visits share one sender. A dropped connection can still leave a reply behind.
  setConnected(false);
  await settle();
  setConnected(true);
  moveBox(700);
  mocks.mutate.mockResolvedValueOnce({ ok: true, value: undefined });
  await act(async () => root.render(null));
  mocks.workflows = [savedCopies()[1]!];
  await act(async () => answer({ ...LOST, changed: true }));
  render();
  expect(shownX()).toBe(700);
});

it("continues the pending drawing immediately and accepts the earlier reply without saving twice", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await act(async () => root.render(null));
  render();
  expect(shownX()).toBe(500);
  expect(label()).toBe("Saving…");
  await settle();
  expect(savedCopies().map(boxX)).toEqual([500]);
  await act(async () => answer({ ok: true, value: undefined }));
  expect(label()).toBe("Saved");
  expect(reloadWouldAsk()).toBe(false);
  moveBox(700);
  await settle();
  expect(savedCopies().map(boxX)).toEqual([500, 700]);
  expect(mocks.mutate.mock.calls[1]![0].expectedUpdatedAt).toBe(savedCopies()[0]!.updatedAt);
});

it("keeps the next edit when the earlier visit's save appears before its reply", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await settle();
  await act(async () => root.render(null));
  render();
  moveBox(700);
  mocks.workflows = [savedCopies()[0]!];
  render();
  await act(async () => answer({ ok: true, value: undefined }));
  await settle();
  expect(shownX()).toBe(700);
  expect(label()).toBe("Saved");
  expect(savedCopies().map(boxX)).toEqual([500, 700]);
});

it("retires the first visit's waiting save after the new visit takes over the drawing", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await settle();
  moveBox(600);
  await settle();
  await act(async () => root.render(null));
  render();
  expect(shownX()).toBe(600);
  moveBox(700);
  await act(async () => answer({ ok: true, value: undefined }));
  await settle();
  expect(savedCopies().map(boxX)).toEqual([500, 700]);
  expect(mocks.mutate.mock.calls[1]![0].expectedUpdatedAt).toBe(savedCopies()[0]!.updatedAt);
});

it("a superseded save does not hold up quitting or ask to keep a saved drawing", async () => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await act(async () => root.render(null));
  render();
  // Visits share one sender. A dropped connection can still leave a reply behind.
  setConnected(false);
  await settle();
  setConnected(true);
  moveBox(700);
  await settle();
  expect(label()).toBe("Saved");
  const saves: Promise<unknown>[] = [];
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("t3code:flush-pending-storage", {
        detail: { waitUntil: (save: Promise<unknown>) => saves.push(save) },
      }),
    ),
  );
  const asked = reloadWouldAsk();
  await act(async () => answer({ ...LOST, changed: true }));
  expect({ asked, waits: saves.length }).toEqual({ asked: false, waits: 1 });
  expect(await Promise.all(saves)).toEqual([true]);
});

it.each(["before", "after"])("forgets a drawing deleted %s its save is refused", async (when) => {
  let answer!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  moveBox(500);
  await act(async () => root.render(null));
  const refuse = () => act(async () => answer({ ...LOST, changed: true }));
  if (when === "after") await refuse();
  mocks.workflows = [];
  await act(async () => root.render(<WorkflowRunChatsTracker />));
  if (when === "before") await refuse();
  const asked = reloadWouldAsk();
  mocks.workflows = [original];
  render();
  expect({ asked, x: shownX() }).toEqual({ asked: false, x: box.x });
});

// The app shell still follows the list while the drawing is off screen.
const leavePage = () => act(async () => root.render(<WorkflowRunChatsTracker />));
function quit() {
  const saves: Promise<boolean>[] = [];
  act(() => {
    window.dispatchEvent(
      new CustomEvent("t3code:flush-pending-storage", {
        detail: { quitting: true, waitUntil: (save: Promise<boolean>) => saves.push(save) },
      }),
    );
  });
  return saves;
}
/** Answers wait until asked for, as on a slow line. */
function slowComputer() {
  const waiting: Array<() => void> = [];
  let stored = original;
  mocks.mutate.mockImplementation(
    (operation: Extract<WorkflowOperation, { type: "save" }>) =>
      new Promise((resolve) => {
        waiting.push(() => {
          const ok = operation.expectedUpdatedAt === stored.updatedAt;
          if (ok) stored = operation.workflow;
          resolve(ok ? { ok: true, value: undefined } : { ...LOST, changed: true });
        });
      }),
  );
  return {
    stored: () => stored,
    answer: () => act(async () => waiting.shift()?.()),
    list: () => (mocks.workflows = [stored]),
  };
}

it("sends a drawing changed while the computer was away once it is back, also from another page", async () => {
  const taken: number[] = [];
  mocks.mutate.mockImplementation(
    async (operation: Extract<WorkflowOperation, { type: "save" }>) => {
      if (mocks.connectedIds.length === 0) return LOST;
      taken.push(boxX(operation.workflow));
      return { ok: true, value: undefined };
    },
  );
  setConnected(false);
  moveBox(500);
  await settle();
  expect(label()).toBe("Not saved");
  await leavePage();
  setConnected(true);
  await settle();
  expect(taken).toEqual([500]);
});

it("saves the last edit when the page was left, opened and left again before the first answer", async () => {
  const computer = slowComputer();
  moveBox(500);
  await leavePage();
  render();
  moveBox(600);
  await leavePage();
  for (let round = 0; round < 4; round++) {
    await computer.answer();
    computer.list();
    await settle();
  }
  expect(boxX(computer.stored())).toBe(600);
});

it("shows the drawing just saved when the page opens again before the list has it", async () => {
  moveBox(500);
  await leavePage();
  render();
  expect(shownX()).toBe(500);
});

it("does not call its own first save another device's when the line drops with a second one waiting", async () => {
  let lose!: (result: unknown) => void;
  mocks.mutate.mockReturnValueOnce(new Promise((resolve) => (lose = resolve)));
  moveBox(500);
  await settle();
  const first = savedCopies()[0]!;
  moveBox(600);
  await settle();
  // The computer kept the first copy. The line goes before its answer.
  setConnected(false);
  await act(async () => lose(LOST));
  mocks.workflows = [first];
  render();
  setConnected(true);
  await settle();
  expect(label()).toBe("Saved");
});

it("reports that a drawing left offline cannot be saved on quit", async () => {
  setConnected(false);
  moveBox(500);
  await leavePage();
  expect(await Promise.all(quit())).toContain(false);
});

it("includes a name still being typed when quitting", async () => {
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  act(() => field.focus());
  await typeInto(field, "Release team");
  await act(async () => void (await Promise.all(quit())));
  expect(savedCopies().at(-1)?.name).toBe("Release team");
});

it("asks before a browser reload loses the name still being typed", async () => {
  const field = container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!;
  act(() => field.focus());
  await typeInto(field, "Release team");
  act(() => expect(reloadWouldAsk()).toBe(true));
  await settle();
  expect(savedCopies().at(-1)?.name).toBe("Release team");
  expect(reloadWouldAsk()).toBe(false);
});

it("waits for the queued edit on quit after the page closes", async () => {
  const computer = slowComputer();
  moveBox(500);
  await settle();
  moveBox(600);
  await leavePage();
  const waiting = quit();
  let finished = false;
  const saved = Promise.all(waiting).then((results) => {
    finished = true;
    return results;
  });
  await computer.answer();
  expect(finished).toBe(false);
  await computer.answer();
  expect(await saved).toEqual([true]);
  expect(boxX(computer.stored())).toBe(600);
});

it("does not mistake a list two saves behind for a restored copy after a refusal", async () => {
  const computer = strictComputer();
  moveBox(500);
  await settle();
  computer.loseAnswers(true);
  moveBox(600);
  await settle();
  computer.loseAnswers(false);
  moveBox(700);
  await settle();
  expect(label()).toBe("Not saved");
  computer.deliver();
  await settle();
  expect(label()).toBe("Saved");
  expect(boxX(computer.stored())).toBe(700);
});

it("keeps the question answered even when the line drops before Keep mine", async () => {
  setConnected(false);
  moveBox(500);
  mocks.workflows = [{ ...original, name: "Theirs", updatedAt: "2026-12-24T13:00:00.000Z" }];
  render();
  await answerConflict("Keep mine");
  expect(label()).toBe("Not saved");
  setConnected(true);
  await settle();
  expect(label()).toBe("Saved");
  expect(savedCopies().map(boxX)).toEqual([500]);
});

it("sends the next edit once the list confirms a save even if its reply never comes", async () => {
  mocks.mutate.mockReturnValueOnce(new Promise(() => {}));
  moveBox(500);
  await settle();
  moveBox(600);
  mocks.workflows = [savedCopies()[0]!];
  render();
  await settle();
  expect(savedCopies().map(boxX)).toEqual([500, 600]);
  expect(label()).toBe("Saved");
});

it("ends Saving when a reply never comes and accepts the copy from the list", async () => {
  mocks.mutate.mockReturnValue(new Promise(() => {}));
  moveBox(500);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(label()).toBe("Not saved");
  expect(reloadWouldAsk()).toBe(true);
  mocks.workflows = [savedCopies()[0]!];
  render();
  expect(label()).toBe("Saved");
});

// Reproduce a single day by its seed. R100_COUNT=1000 runs 4,000 days through the actual editor.
function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
interface SentSave {
  workflow: WorkflowDefinition;
  expected: string | undefined;
  resolve: (result: unknown) => void;
  result: unknown;
}
async function day(
  seed: number,
  options: {
    others: boolean;
    lost: boolean;
    leave: boolean;
    naming: boolean;
    steps: number;
    restores?: boolean;
  },
) {
  const random = mulberry(seed);
  const log: string[] = [];
  let stored: WorkflowDefinition = original;
  let sent: SentSave[] = [];
  let online = true;
  let open = true;
  let last = box.x;
  let next = 1000;
  let othersEdited = false;
  let deleted = false;
  const quits: Promise<boolean>[] = [];
  let lists: WorkflowDefinition[] = [];
  const problems: string[] = [];
  mocks.mutate.mockImplementation(
    (operation: { workflow: WorkflowDefinition; expectedUpdatedAt?: string }) =>
      online
        ? new Promise((resolve) =>
            sent.push({
              workflow: operation.workflow,
              expected: operation.expectedUpdatedAt,
              resolve,
              result: undefined,
            }),
          )
        : Promise.resolve(LOST),
  );
  const show = () => {
    if (open) render();
    else root.render(<WorkflowRunChatsTracker />);
  };
  const process = () => {
    const request = sent.find((entry) => entry.result === undefined);
    if (!request) return false;
    if (!deleted && request.expected === stored.updatedAt) {
      stored = request.workflow;
      lists.push(stored);
      request.result = { ok: true, value: undefined };
    } else request.result = { ...LOST, changed: true };
    log.push(
      `process ${boxX(request.workflow)} ${(request.result as { ok: boolean }).ok ? "taken" : "refused"}`,
    );
    return true;
  };
  const answer = async (lose: boolean) => {
    const request = sent[0];
    if (!request || request.result === undefined) return false;
    sent = sent.slice(1);
    log.push(`answer ${boxX(request.workflow)}${lose ? " lost" : ""}`);
    await act(async () => request.resolve(lose ? LOST : request.result));
    return true;
  };
  const list = async () => {
    const copy = lists.shift();
    if (!copy) return false;
    log.push(`list ${boxX(copy)} ${copy.name.slice(0, 6)}`);
    mocks.workflows = [copy];
    await act(async () => show());
    return true;
  };
  const look = () => {
    if (!open || deleted) return;
    if (!othersEdited && shownX() !== last) problems.push("shows an old drawing");
    if (!othersEdited && label() === "Saved" && shownX() !== boxX(stored))
      problems.push("says Saved over another copy");
    if (!othersEdited && label() === "Changed on another device")
      problems.push("asks about its own copy");
  };
  for (let step = 0; step < options.steps; step++) {
    const dice = random();
    if (dice < 0.04 && open) {
      await press("z");
      last = shownX();
      log.push(`undo to ${last}`);
    } else if (dice < 0.08) {
      log.push("quit");
      const waits = quit();
      if (!othersEdited && boxX(stored) !== last && !waits.length)
        problems.push("quit ignores an unsaved edit");
      quits.push(...waits);
    } else if (dice < 0.26) {
      if (open && label() !== "Changed on another device") {
        last = next++;
        log.push(`edit ${last}`);
        act(() => mocks.flowProps!.onNodeDragStart?.());
        moveBox(last);
      }
    } else if (dice < 0.38) {
      const ms = random() < 0.5 ? 300 : 700;
      log.push(`wait ${ms}`);
      await act(() => vi.advanceTimersByTimeAsync(ms));
    } else if (dice < 0.52 && options.leave) {
      open = !open;
      log.push(open ? "return" : "leave");
      if (open) await act(async () => render());
      else await leavePage();
    } else if (dice < 0.66) process();
    else if (dice < 0.78) await answer(options.lost && random() < 0.35);
    else if (dice < 0.88) await list();
    else if (dice < 0.89 && options.others && online) {
      log.push("delete");
      deleted = true;
      lists = [];
      mocks.workflows = [];
      await leavePage();
      break;
    } else if (dice < 0.93 && options.restores && stored.updatedAt !== original.updatedAt) {
      log.push("restore original");
      stored = original;
      othersEdited = true;
      if (online) lists.push(stored);
    } else if (dice < 0.93 && options.others) {
      stored = {
        ...stored,
        updatedAt: new Date(Math.max(Date.now(), Date.parse(stored.updatedAt) + 1)).toISOString(),
        nodes: stored.nodes.map((node) =>
          node.id === box.id ? { ...node, x: 9000 + next++ } : node,
        ),
      };
      othersEdited = true;
      lists.push(stored);
      log.push(`other window ${boxX(stored)}`);
    } else if (dice < 0.95 && options.naming) {
      stored = { ...stored, name: `Named ${next++}` };
      lists.push(stored);
      log.push(`computer names it ${stored.name}`);
    } else if (options.lost) {
      if (online) {
        log.push("line down");
        const waiting = sent;
        sent = [];
        lists = [];
        online = false;
        setConnected(false);
        for (const request of waiting) {
          if (request.result === undefined && random() < 0.5) {
            sent = [request];
            process();
            sent = [];
          }
          lists = [];
          await act(async () => request.resolve(LOST));
        }
      } else {
        log.push("line up");
        online = true;
        lists = [stored];
        if (random() < 0.5) await list();
        setConnected(true);
      }
    }
    look();
  }
  log.push("-- drain");
  if (!online) {
    online = true;
    lists = [stored];
    setConnected(true);
  }
  for (let round = 0; round < 12; round++) {
    await settle();
    while (process() || (await answer(false)) || (await list()));
    look();
  }
  await Promise.all(quits);
  if (deleted) {
    if (reloadWouldAsk()) problems.push("still has the deleted drawing");
    return { problems, log };
  }
  const waiting = reloadWouldAsk();
  const finalX = boxX(stored);
  if (open) {
    const words = label();
    if (words === "Saving…" || words === "Not saved") problems.push(`rests at ${words}`);
    if (words === "Saved" && shownX() !== finalX) problems.push("says Saved over another copy");
    if (words === "Saved" && !othersEdited && finalX !== last) problems.push("lost the last edit");
  } else if (!othersEdited && finalX !== last) {
    problems.push(waiting ? "left page: edit never sent" : "left page: edit lost");
  }
  if (!open) {
    // Coming back must always end well.
    open = true;
    await act(async () => render());
    for (let round = 0; round < 8; round++) {
      await settle();
      while (process() || (await answer(false)) || (await list()));
      look();
    }
    const words = label();
    if (words === "Saving…" || words === "Not saved")
      problems.push(`after return rests at ${words}`);
    if (words === "Saved" && shownX() !== boxX(stored))
      problems.push("after return Saved over another copy");
    if (!othersEdited && words === "Saved" && boxX(stored) !== last)
      problems.push("after return edit lost");
  }
  if (label() === "Changed on another device") {
    const keep = random() < 0.5;
    const expected = keep ? shownX() : boxX(stored);
    log.push(keep ? "keep mine" : "load theirs");
    await answerConflict(keep ? "Keep mine" : "Load theirs");
    await settle();
    while (process() || (await answer(false)) || (await list()));
    if (label() !== "Saved" || shownX() !== expected || boxX(stored) !== expected)
      problems.push("wrong drawing after choice");
  }
  return { problems: [...new Set(problems)], log };
}
async function many(name: string, options: Parameters<typeof day>[1], count: number) {
  const found = new Map<string, { seed: number; log: string[]; times: number }>();
  let failures = 0;
  for (let seed = 1; seed <= count; seed++) {
    await act(async () => root.unmount());
    unsavedDrawings.clear();
    mocks.connectedIds = ["desk"];
    mocks.workflows = [original];
    vi.setSystemTime(new Date("2026-12-24T12:00:00.000Z"));
    root = createRoot(container);
    render();
    const { problems, log } = await day(seed, options);
    if (problems.length) failures++;
    for (const problem of problems) {
      const before = found.get(problem);
      if (!before) found.set(problem, { seed, log, times: 1 });
      else {
        before.times++;
        if (log.length < before.log.length) Object.assign(before, { seed, log });
      }
    }
  }
  const text = [...found]
    .map(
      ([problem, { seed, log, times }]) =>
        `${name}: ${problem} (${times} of ${count}, seed ${seed})\n  ${log.join("\n  ")}`,
    )
    .join("\n");
  expect(text, `${name}: ${failures} bad days of ${count}`).toBe("");
}
const COUNT = Number(process.env.R100_COUNT ?? 40);
it(
  "random days: slow line only",
  () => many("slow", { others: false, lost: false, leave: true, naming: true, steps: 14 }, COUNT),
  600_000,
);
it(
  "random days: slow and lost line",
  () => many("lost", { others: false, lost: true, leave: true, naming: true, steps: 14 }, COUNT),
  600_000,
);
it(
  "random days: slow and lost line, page kept open",
  () =>
    many("lost-open", { others: false, lost: true, leave: false, naming: true, steps: 14 }, COUNT),
  600_000,
);
it(
  "random days: second window too",
  () => many("others", { others: true, lost: true, leave: true, naming: true, steps: 16 }, COUNT),
  600_000,
);

it("random days with a restore and a slow connection", () =>
  many(
    "restore",
    { others: false, restores: true, lost: true, leave: true, naming: true, steps: 24 },
    COUNT,
  ));

/** The page beside the app shell's own follower of the list, as in the app. */
const showBoth = () =>
  act(async () =>
    root.render(
      <>
        <WorkflowEditorPage environmentId={environmentId} workflowId={original.id} />
        <WorkflowRunChatsTracker />
      </>,
    ),
  );

it("shows a restored drawing while open and when returning to it", async () => {
  const computer = slowComputer();
  await showBoth();
  moveBox(500);
  await settle();
  await computer.answer();
  computer.list();
  await showBoth();
  mocks.workflows = [original];
  await showBoth();
  expect([label(), shownX()]).toEqual(["Saved", box.x]);
  await leavePage();
  await settle();
  await showBoth();
  expect([label(), shownX()]).toEqual(["Saved", box.x]);
  await leavePage();
  expect(unsavedDrawings.size).toBe(0);
});

it("keeps a local edit if a restored drawing reuses a previous save time", async () => {
  const computer = strictComputer();
  moveBox(500);
  await settle();
  computer.deliver();
  moveBox(600);
  computer.replace({ ...original, name: "Restored", updatedAt: computer.stored().updatedAt });
  computer.deliver();
  await settle();
  expect([label(), shownX()]).toEqual(["Changed on another device", 600]);
  expect(savedCopies()).toHaveLength(1);
});

it("draws the page once for news about something else", async () => {
  const { Profiler } = await import("react");
  let commits = 0;
  const page = () =>
    act(async () =>
      root.render(
        <Profiler id="page" onRender={() => commits++}>
          <WorkflowEditorPage environmentId={environmentId} workflowId={original.id} />
          <WorkflowRunChatsTracker />
        </Profiler>,
      ),
    );
  await page();
  await settle();
  commits = 0;
  for (let i = 0; i < 10; i++) {
    // An agent of some run moved on. Every message carries all workflows, decoded anew.
    mocks.workflows = JSON.parse(JSON.stringify(mocks.workflows)) as unknown[];
    await page();
  }
  expect(commits).toBe(10);
});

it("retries an unsaved drawing after 5, 15 and then 60 seconds with one notice", async () => {
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  mocks.mutate.mockResolvedValue(LOST);
  moveBox(500);
  await advance(600);
  for (const delay of [5_000, 15_000, 60_000, 60_000]) {
    expect(label()).toBe("Not saved");
    const sent = savedCopies().length;
    await advance(delay - 1);
    expect(savedCopies()).toHaveLength(sent);
    await advance(1);
    expect(savedCopies()).toHaveLength(sent + 1);
  }
  expect(mocks.toast).toHaveBeenCalledOnce();
  mocks.mutate.mockResolvedValue({ ok: true, value: undefined });
  await advance(60_000);
  expect(label()).toBe("Saved");
  await advance(60_000);
  expect(savedCopies()).toHaveLength(6);
});

it("retries from the list and stops when the drawing goes away", async () => {
  mocks.mutate.mockResolvedValue(LOST);
  moveBox(500);
  await leavePage();
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(savedCopies().map(boxX)).toEqual([500, 500]);
  mocks.workflows = [];
  await leavePage();
  await act(() => vi.advanceTimersByTimeAsync(90_000));
  expect(unsavedDrawings.size).toBe(0);
  expect(savedCopies()).toHaveLength(2);
});

it("resumes saving when the other computer puts the original back during the question", async () => {
  const computer = strictComputer();
  moveBox(500);
  computer.replace({ ...original, name: "Another", updatedAt: "2026-12-24T13:00:00.000Z" });
  computer.deliver();
  expect(label()).toBe("Changed on another device");
  computer.replace(original);
  computer.deliver();
  await settle();
  expect([label(), boxX(computer.stored())]).toEqual(["Saved", 500]);
});

it("does not ask to choose between identical edits", async () => {
  const computer = strictComputer();
  moveBox(500);
  const doc = [...unsavedDrawings.values()][0]!.doc;
  computer.replace({ ...doc, updatedAt: "2026-12-24T13:00:00.000Z" });
  computer.deliver();
  await settle();
  expect([label(), shownX()]).toEqual(["Saved", 500]);
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("does not ask about its own save that the computer named meanwhile", async () => {
  const computer = slowComputer();
  await showBoth();
  const named = (name: string) => (mocks.workflows = [{ ...(mocks.workflows[0] as object), name }]);
  moveBox(500);
  await settle(); // on its way
  named("Draft 1"); // the computer names the copy it has
  await showBoth();
  await computer.answer();
  await act(() => vi.advanceTimersByTimeAsync(0));
  // The name alone is saved again, and that answer is lost with the line.
  expect(savedCopies().at(-1)!.name).toBe("Draft 1");
  const second = savedCopies().at(-1)!;
  setConnected(false);
  mocks.workflows = [{ ...second, name: "Draft 2" }];
  setConnected(true);
  await showBoth();
  expect(label()).toBe("Saved");
  expect(
    container.querySelector<HTMLInputElement>("input[aria-label='Workflow name']")!.value,
  ).toBe("Draft 2");
});

it("recognizes a later save even when the first reply was lost before a restore", async () => {
  mocks.mutate.mockResolvedValue(LOST);
  moveBox(500);
  await settle();
  moveBox(600);
  await settle();
  moveBox(700);
  const [first, second] = savedCopies();
  mocks.workflows = [first!];
  render();
  mocks.workflows = [original];
  render();
  mocks.workflows = [{ ...second!, name: "From the computer" }];
  render();
  mocks.mutate.mockResolvedValue({ ok: true, value: undefined });
  await settle();
  expect([label(), shownX()]).toEqual(["Saved", 700]);
  expect(savedCopies().at(-1)!.name).toBe("From the computer");
});

it("reports an unsaved drawing to the desktop without starting another save", async () => {
  const pending = () =>
    !window.dispatchEvent(new Event("t3code:check-unsaved-workflows", { cancelable: true }));
  moveBox(500);
  expect(pending()).toBe(true);
  await settle();
  expect(pending()).toBe(false);
  expect(mocks.mutate).toHaveBeenCalledOnce();
});

it("recognizes a restore when the list skips the last save and goes backwards", async () => {
  const computer = strictComputer();
  moveBox(500);
  await settle();
  computer.deliver();
  moveBox(600);
  await settle();
  computer.replace(original);
  computer.deliver();
  await leavePage();
  render();
  expect([label(), shownX()]).toEqual(["Saved", box.x]);
});

it("asks after repeated refusals when the list never echoed a save before a restore", async () => {
  const computer = strictComputer();
  moveBox(500);
  await settle();
  computer.replace(original);
  moveBox(600);
  await settle();
  expect(label()).toBe("Not saved");
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(label()).toBe("Changed on another device");
  await answerConflict("Keep mine");
  expect(boxX(computer.stored())).toBe(600);
});
