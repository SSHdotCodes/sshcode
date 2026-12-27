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

it("keeps the task when the run did not start, and clears it once it did", async () => {
  const onStart = vi.fn(async (): Promise<string | null> => "");
  const show = (open: boolean) =>
    act(async () =>
      root.render(
        <WorkflowStartDialog
          open={open}
          onOpenChange={vi.fn()}
          onShowIssues={vi.fn()}
          onStart={onStart}
          workflowName="Team"
          issues={[]}
        />,
      ),
    );
  const field = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
  const start = () => act(async () => field().form!.requestSubmit());
  await show(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field(),
      "Ship it",
    );
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await start();
  await show(false);
  await show(true);
  expect(field().value).toBe("Ship it");

  onStart.mockResolvedValue(null);
  await start();
  expect(field().value).toBe("");
});

it("holds the submitted task steady until a failed start can be edited and retried", async () => {
  let reply!: (error: string) => void;
  const pending = new Promise<string>((resolve) => {
    reply = resolve;
  });
  await act(async () =>
    root.render(
      <WorkflowStartDialog
        open
        onOpenChange={vi.fn()}
        onShowIssues={vi.fn()}
        onStart={() => pending}
        initialTask="Check the plan"
        workflowName="Team"
        issues={[]}
      />,
    ),
  );
  const task = document.querySelector("textarea")!;
  await act(async () => task.form!.requestSubmit());
  expect(task.matches(":read-write")).toBe(false);
  await act(async () => reply("Connect and try again."));
  expect(task.matches(":read-write")).toBe(true);
  expect(task.value).toBe("Check the plan");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Connect and try again.");
});
