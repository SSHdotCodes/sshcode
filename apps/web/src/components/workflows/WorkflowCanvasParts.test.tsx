// @vitest-environment jsdom
import { EnvironmentId, type WorkflowDefinition, type WorkflowOperation } from "@t3tools/contracts";
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  workflows: [] as unknown[],
  commands: { mutate: vi.fn(), compile: vi.fn(), start: vi.fn() },
  onPaneClick: null as null | ((event: { clientX: number; clientY: number }) => void),
}));

// Every box drawn by its real view, without React Flow's own measuring and dragging.
vi.mock("@xyflow/react", () => ({
  Background: () => null,
  BackgroundVariant: {},
  ConnectionMode: {},
  Handle: () => null,
  MiniMap: () => null,
  NodeResizer: () => null,
  Position: {},
  ReactFlow: (props: {
    nodes: { id: string; type: string; data: never; selected: boolean }[];
    nodeTypes: Record<string, ComponentType<object>>;
    onPaneClick: (event: { clientX: number; clientY: number }) => void;
  }) => {
    mocks.onPaneClick = props.onPaneClick;
    return props.nodes.map((node) => {
      const View = props.nodeTypes[node.type]!;
      return (
        <section key={node.id} data-id={node.id}>
          <View {...node} />
        </section>
      );
    });
  },
  ReactFlowProvider: ({ children }: { children: unknown }) => children,
  SelectionMode: {},
  useConnection: () => false,
  useReactFlow: () => ({
    fitView: vi.fn(),
    getZoom: () => 1,
    screenToFlowPosition: (point: unknown) => point,
  }),
  useStore: () => 1,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useRouter: () => ({}) }));
vi.mock("../../state/environments", () => ({ useConnectedEnvironmentIds: () => ["mac"] }));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: () => null }));
vi.mock("../chat/ProviderModelPicker", () => ({ ProviderModelPicker: () => null }));
vi.mock("./WorkflowInspector", () => ({ WorkflowInspector: () => null }));
vi.mock("./WorkflowStartDialog", () => ({ WorkflowStartDialog: () => null }));
vi.mock("./workflowModels", () => ({
  useWorkflowModelCatalog: () => ({
    instanceEntries: [],
    modelOptionsByInstance: new Map(),
    describe: () => null,
  }),
}));
vi.mock("./useWorkflows", () => ({
  useWorkflowCommands: () => mocks.commands,
  useWorkflowsState: () => ({
    state: { version: 1, workflows: mocks.workflows, runs: [] },
    loading: false,
    error: null,
    canEdit: true,
  }),
}));

import { exampleWorkflow } from "./workflowExamples";
import { WorkflowEditorPage } from "./WorkflowEditor";
import { unsavedDrawings } from "./workflowProposals";

const environmentId = EnvironmentId.make("mac");
const original = exampleWorkflow("2026-12-24T00:00:00.000Z", true);
const box = original.nodes[0]!;
let container: HTMLDivElement;
let root: Root;

const settle = () => act(() => vi.advanceTimersByTimeAsync(1_000));
const leave = async () => {
  await act(async () => root.render(null));
  await settle();
};
const lastSaved = (): WorkflowDefinition | undefined =>
  mocks.commands.mutate.mock.calls
    .map(([operation]) => (operation as Extract<WorkflowOperation, { type: "save" }>).workflow)
    .at(-1);
const type = (words: string) =>
  act(async () => {
    const field = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      words,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const key = (name: string) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.workflows = [original];
  mocks.commands.mutate.mockReset().mockResolvedValue({ ok: true, value: undefined });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() =>
    root.render(<WorkflowEditorPage environmentId={environmentId} workflowId={original.id} />),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  unsavedDrawings.clear();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("saves the words being typed in a box when a shortcut leads to another page", async () => {
  await act(async () => {
    container
      .querySelector(`[data-id="${box.id}"]`)!
      .firstElementChild!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  await type("opus leads the release");
  await leave();
  expect(lastSaved()?.nodes.find((node) => node.id === box.id)?.text).toBe(
    "opus leads the release",
  );
});

it("saves the text being written on the canvas when a shortcut leads to another page", async () => {
  await key("t");
  await act(async () => mocks.onPaneClick!({ clientX: 10, clientY: 10 }));
  await type("Release week");
  await leave();
  expect(lastSaved()?.marks?.map((mark) => mark.kind === "text" && mark.text)).toEqual([
    "Release week",
  ]);
});
