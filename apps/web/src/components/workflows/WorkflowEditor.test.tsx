// @vitest-environment jsdom
import { EnvironmentId, type WorkflowDefinition, type WorkflowOperation } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  connectedIds: ["mac"] as string[],
  listeners: new Set<() => void>(),
  workflows: [] as unknown[],
  mutate: vi.fn(),
  flowProps: null as null | { onNodesChange: (changes: unknown[]) => void },
}));

vi.mock("@xyflow/react", () => ({
  Background: () => null,
  BackgroundVariant: {},
  ConnectionMode: {},
  Handle: () => null,
  MiniMap: () => null,
  NodeResizer: () => null,
  Position: {},
  ReactFlow: (props: never) => {
    mocks.flowProps = props;
    return null;
  },
  ReactFlowProvider: ({ children }: { children: unknown }) => children,
  SelectionMode: {},
  useReactFlow: () => ({ fitView: vi.fn(), getZoom: () => 1 }),
  useStore: () => 1,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../state/environments", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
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
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));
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
vi.mock("./WorkflowInspector", () => ({ WorkflowInspector: () => null }));
vi.mock("./WorkflowStartDialog", () => ({ WorkflowStartDialog: () => null }));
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
    canEdit: true,
  }),
}));

import { exampleWorkflow } from "./workflowExamples";
import { WorkflowEditorPage } from "./WorkflowEditor";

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
const boxX = (workflow: WorkflowDefinition) => workflow.nodes.find((node) => node.id === box.id)!.x;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-24T12:00:00.000Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.connectedIds = ["mac"];
  mocks.workflows = [original];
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
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
