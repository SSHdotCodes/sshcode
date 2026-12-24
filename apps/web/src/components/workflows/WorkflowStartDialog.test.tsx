// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { WorkflowStartDialog } from "./WorkflowStartDialog";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says which box each thing to fix belongs to", async () => {
  await act(async () =>
    root.render(
      <WorkflowStartDialog
        open
        onOpenChange={vi.fn()}
        onShowIssues={vi.fn()}
        onStart={vi.fn()}
        workflowName="Team"
        nodes={[
          { id: "a", label: "Lead", text: "Opus (parent)" },
          { id: "b", label: "", text: "many haiku agents\nfix tests" },
        ]}
        issues={[
          { message: "Choose a model.", nodeId: "a" as never, edgeId: null },
          { message: "Choose a model.", nodeId: "b" as never, edgeId: null },
          { message: "Use exactly one root agent.", nodeId: null, edgeId: null },
        ]}
      />,
    ),
  );
  expect([...document.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
    "Lead: Choose a model.",
    "many haiku agents: Choose a model.",
    "Use exactly one root agent.",
  ]);
});
