// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { WorkflowStartDialog } from "./WorkflowStartDialog";
import { deferred } from "../../test/deferred";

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

it("focuses the task and gives the keyboard back to Start on Escape", async () => {
  function Editor() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Start</button>
        <WorkflowStartDialog
          draftKey="workflow-start:local:focus"
          open={open}
          onOpenChange={setOpen}
          onShowIssues={vi.fn()}
          onStart={vi.fn()}
          workflowName="Team"
          issues={[]}
        />
      </>
    );
  }
  await act(async () => root.render(<Editor />));
  const start = container.querySelector("button")!;
  await act(async () => {
    start.focus();
    start.click();
  });
  // The dialog sets initial focus on the next frame.
  await act(async () => {
    await new Promise(requestAnimationFrame);
  });
  const field = document.querySelector("textarea")!;
  expect(document.activeElement).toBe(field);
  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  expect(document.activeElement).toBe(start);
});

it("says which box each thing to fix belongs to", async () => {
  await act(async () =>
    root.render(
      <WorkflowStartDialog
        draftKey="workflow-start:local:issues"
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
          draftKey="workflow-start:local:failed"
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

it("keeps the next task through leaving and the first run's late start", async () => {
  const result = deferred<null>();
  const onStart = vi.fn(() => result.promise);
  const show = () =>
    act(async () =>
      root.render(
        <WorkflowStartDialog
          draftKey="workflow-start:local:team"
          open
          onOpenChange={vi.fn()}
          onShowIssues={vi.fn()}
          onStart={onStart}
          workflowName="Team"
          issues={[]}
        />,
      ),
    );
  const field = () => document.querySelector("textarea")!;
  const type = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field(),
        value,
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  await show();
  type("First task");
  await act(async () => field().form!.requestSubmit());
  act(() => root.render(null));
  await show();
  expect(field().value).toBe("First task");
  type("New task");
  await act(async () => result.resolve(null));
  expect(field().value).toBe("New task");
  await act(async () => field().form!.requestSubmit());
  expect(field().value).toBe("");
});

it("does not start twice or turn a long paste into an incomplete task", async () => {
  const onStart = vi.fn(async () => null);
  await act(async () =>
    root.render(
      <WorkflowStartDialog
        draftKey="workflow-start:local:long"
        open
        onOpenChange={vi.fn()}
        onShowIssues={vi.fn()}
        onStart={onStart}
        initialTask={"x".repeat(20001)}
        workflowName="Team"
        issues={[]}
      />,
    ),
  );
  const field = document.querySelector("textarea")!;
  await act(async () => field.form!.requestSubmit());
  expect(onStart.mock.calls).toHaveLength(0);
  expect(field.maxLength).toBe(-1);
  expect(document.body.textContent).toContain("1 over");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Shorter",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Enter",
        metaKey: true,
        isComposing: true,
      }),
    );
    expect(onStart).not.toHaveBeenCalled();
    field.form!.requestSubmit();
    field.form!.requestSubmit();
  });
  expect(onStart).toHaveBeenCalledOnce();
  expect(onStart).toHaveBeenCalledWith("Shorter");
});

it("holds the submitted task steady until a failed start can be edited and retried", async () => {
  let reply!: (error: string) => void;
  const pending = new Promise<string>((resolve) => {
    reply = resolve;
  });
  await act(async () =>
    root.render(
      <WorkflowStartDialog
        draftKey="workflow-start:local:retry"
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
