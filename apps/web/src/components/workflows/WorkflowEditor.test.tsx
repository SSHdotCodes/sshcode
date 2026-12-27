// @vitest-environment jsdom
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
  connectedIds: ["mac"] as string[],
  toast: vi.fn(),
  zoomIn: vi.fn(),
  fitView: vi.fn(),
  router: { navigate: vi.fn(), state: { location: { href: "/workflows/mac/one" } } },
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
  return {
    useEnvironments: () => ({
      environments: [{ environmentId, connection: { phase: "connected" } }],
    }),
    useConnectedEnvironmentIds: () =>
      useSyncExternalStore(
        (listener) => {
          mocks.listeners.add(listener);
          return () => mocks.listeners.delete(listener);
        },
        () => mocks.connectedIds,
      ),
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
import { WorkflowRunChatsTracker } from "./WorkflowRunChatsTracker";
import { exampleWorkflow } from "./workflowExamples";
import { unsavedDrawings, WorkflowEditorPage } from "./WorkflowEditor";

const environmentId = EnvironmentId.make("mac");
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
    mocks.connectedIds = connected ? ["mac"] : [];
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
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T12:00:00.000Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.connectedIds = ["mac"];
  mocks.canEdit = true;
  mocks.workflows = [original];
  mocks.router.navigate.mockReset();
  mocks.toast.mockReset();
  mocks.router.state.location.href = "/workflows/mac/one";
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
  expect(savedCopies()).toHaveLength(1);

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
  expect(savedCopies()).toHaveLength(1);
});

it("shows the other computer's copy when you go straight to it", async () => {
  moveBox(500);
  const tower = EnvironmentId.make("tower");
  mocks.connectedIds = ["mac", "tower"];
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
  { meanwhile: "/workflows/mac/one", opens: 1 },
  { meanwhile: "/mac/other-chat", opens: 0 },
])("opens the started run only from its own page: $meanwhile", async ({ meanwhile, opens }) => {
  let answer!: (result: unknown) => void;
  commands.start.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const { onStart } = mocks.startDialog!;
  await act(async () => void onStart("Ship it"));
  mocks.router.state.location.href = meanwhile;
  await act(async () => answer({ ok: true, value: { runId: "run" } }));
  expect(commands.start).toHaveBeenCalledOnce();
  expect(mocks.router.navigate).toHaveBeenCalledTimes(opens);
});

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
