// @vitest-environment jsdom
import {
  EnvironmentId,
  ThreadId,
  WorkflowRunId,
  type WorkflowAgentNode,
  type WorkflowRunAgent,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  sent: [] as string[],
  answer: (): void => undefined,
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => (command: { input: { message: { text: string } } }) =>
    new Promise((resolve) => {
      mocks.sent.push(command.input.message.text);
      mocks.answer = () => resolve({ _tag: "Success", value: undefined });
    }),
}));
vi.mock("./useWorkflows", () => ({ useWorkflowCommands: () => ({}) }));

import { WorkflowRunAgentPanel } from "./WorkflowRunAgentPanel";

it("keeps what is typed to an agent while the message before it is on its way", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const agent = {
    threadId: ThreadId.make("agent"),
    title: "Tester",
    status: "running",
    startedAt: null,
    completedAt: null,
  } as unknown as WorkflowRunAgent;
  const node = { id: "box", kind: "agent", label: "Tester", text: "", count: "one" };
  await act(async () =>
    root.render(
      <WorkflowRunAgentPanel
        environmentId={EnvironmentId.make("mac")}
        runId={WorkflowRunId.make("run")}
        box={{ node: node as unknown as WorkflowAgentNode, agents: [agent], status: "running" }}
        agent={agent}
        canEdit
        catalog={{ instanceEntries: [] } as never}
        chatTarget={() => ({ kind: "app", environmentId: "mac", threadId: "agent" })}
        onPick={vi.fn()}
        onOpenAgent={vi.fn()}
        onClose={vi.fn()}
      />,
    ),
  );
  const field = () => container.querySelector("input")!;
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field(),
        text,
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const send = () => act(async () => container.querySelector("form")!.requestSubmit());
  try {
    await type("Use the small set");
    await send();
    await type("Use the small set, then the big one");
    await act(async () => mocks.answer());
    expect(field().value).toBe("Use the small set, then the big one");

    await send();
    await act(async () => mocks.answer());
    expect(mocks.sent).toEqual(["Use the small set", "Use the small set, then the big one"]);
    expect(field().value).toBe("");

    await type("Check again");
    await send();
    await type("");
    await type("Check again");
    await act(async () => mocks.answer());
    expect(field().value).toBe("Check again");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
