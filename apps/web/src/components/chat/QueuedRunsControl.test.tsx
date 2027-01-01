// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { threadContextRecord, threadContextReference } from "../../lib/composerContextRecords";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  workflow: null as unknown,
  interrupt: vi.fn(async (_input: unknown): Promise<unknown> => ({ _tag: "Success" })),
  resume: vi.fn(async (_input: unknown): Promise<unknown> => ({ _tag: "Success" })),
  other: vi.fn(async (_input: unknown): Promise<unknown> => ({ _tag: "Success" })),
  toast: vi.fn(),
}));

vi.mock("../ui/toast", () => ({
  toastManager: { add: state.toast },
  anchoredToastManager: { add: vi.fn() },
}));
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => true }));

vi.mock("@t3tools/client-runtime/environment", () => ({
  scopeThreadRef: () => ({}) as never,
}));

vi.mock("@t3tools/client-runtime/state/thread-workflows", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/thread-workflows")>()),
  deriveThreadQueueWorkflowState: () => state.workflow,
}));

vi.mock("../../state/entities", () => ({
  useThreadProjection: () => state.projection,
}));

vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    cancelQueuedRun: Symbol("cancelQueuedRun"),
    promoteQueuedRun: Symbol("promoteQueuedRun"),
    reorderQueuedRun: Symbol("reorderQueuedRun"),
    interruptTurn: "interrupt",
    resumeThreadQueue: "resume",
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "interrupt" ? state.interrupt : command === "resume" ? state.resume : state.other,
}));

vi.mock("../../assets/assetUrls", () => ({
  useAssetUrls: (_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`),
}));

import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { QueuedRunsControl } from "./QueuedRunsControl";

it("masks chat mentions in pending and saved queue previews while recording", async () => {
  const writeText = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const environmentId = EnvironmentId.make("local");
  const chat = threadContextRecord(
    { environmentId, threadId: ThreadId.make("other") },
    "Project notes",
  );
  const text = `Compare ${formatInlineContextReference(threadContextReference(chat))}`;
  state.projection = { projection: { messages: [] } };
  state.workflow = {
    queuedRuns: [
      {
        run: { id: "run", userMessageId: "saved" },
        text,
        attachments: [],
        context: { version: 1, records: [chat] },
      },
    ],
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueuedRunsControl
          environmentId={environmentId}
          threadId={ThreadId.make("current")}
          optimisticMessages={[
            { id: "pending" as never, inputIntent: "queued_turn", text: `Pending: ${text}` },
          ]}
          editingRunId={null}
          onEditQueuedRun={vi.fn()}
          onCancelEdit={vi.fn()}
          onImageExpand={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).not.toContain(chat.title);
    expect(host.textContent).toContain(
      `Compare ${privacyLabel(true, "Chat", chat.threadId, chat.title)}`,
    );
    expect(host.textContent).toContain("Pending: Compare Chat");
    const copy = host.querySelectorAll<HTMLButtonElement>('[aria-label="Copy queued text"]');
    expect(copy).toHaveLength(2);
    await act(async () => copy[0]!.click());
    await act(async () => copy[1]!.click());
    expect(writeText.mock.calls).toEqual([
      [`Compare ${privacyLabel(true, "Chat", chat.threadId, chat.title)}`],
      ["Pending: Compare Chat"],
    ]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

describe("QueuedRunsControl refused actions", () => {
  const queuedRun = {
    run: { id: "run:queued", userMessageId: "message:queued" },
    text: "Queued follow-up",
    attachments: [],
  };
  const refused = () => AsyncResult.failure(Cause.fail(new Error("The server said no.")));
  const clickAction = async (
    label: string,
    options: { readonly startsMeanwhile?: boolean } = {},
  ) => {
    state.toast.mockClear();
    state.projection = { projection: { messages: [{ id: "message:queued" }] } };
    const workflow = {
      activeRun: { id: "run:active" },
      canPromoteToSteer: label === "Steer",
      canSendNow: label === "Send now",
      isHeld: label === "Send queued messages",
      queuedRuns: [queuedRun],
    };
    state.workflow = workflow;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = () =>
      root.render(
        <QueuedRunsControl
          environmentId={"environment:test" as never}
          threadId={"thread:test" as never}
          optimisticMessages={[]}
          editingRunId={null}
          onEditQueuedRun={() => undefined}
          onCancelEdit={() => undefined}
          onImageExpand={() => undefined}
        />,
      );
    const answer = async () => {
      if (options.startsMeanwhile) {
        await act(async () => {
          state.workflow = { ...workflow, queuedRuns: [] };
          state.projection = { projection: { messages: [{ id: "message:queued" }] } };
          render();
        });
      }
      return refused();
    };
    try {
      await act(async () => render());
      for (const command of [state.interrupt, state.resume, state.other])
        command.mockImplementationOnce(answer);
      const button = Array.from(host.querySelectorAll("button")).find(
        (candidate) =>
          candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
      );
      await act(async () => button!.click());
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      for (const command of [state.interrupt, state.resume, state.other]) command.mockReset();
      for (const command of [state.interrupt, state.resume, state.other])
        command.mockImplementation(async () => ({ _tag: "Success" }));
    }
  };

  it.each(["Steer", "Send now", "Send queued messages", "Remove queued message"])(
    "says so when the server refuses %s",
    async (label) => {
      await clickAction(label);
      expect(state.toast).toHaveBeenCalledTimes(1);
      expect(state.toast.mock.calls[0]![0]).toMatchObject({
        type: "error",
        description: "The server said no.",
      });
    },
  );

  function setupQueue() {
    const run = (id: string) => ({
      run: { id: `run:${id}`, userMessageId: `message:${id}` },
      text: id,
      attachments: [],
    });
    const show = (...ids: ReadonlyArray<string>) => {
      state.workflow = {
        activeRun: { id: "run:active" },
        canPromoteToSteer: false,
        canSendNow: false,
        isHeld: false,
        canReorder: true,
        queuedRuns: ids.map(run),
      };
      state.projection = { projection: { messages: ids.map((id) => ({ id: `message:${id}` })) } };
    };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = () =>
      root.render(
        <QueuedRunsControl
          environmentId={"environment:test" as never}
          threadId={"thread:test" as never}
          optimisticMessages={[]}
          editingRunId={null}
          onEditQueuedRun={() => undefined}
          onCancelEdit={() => undefined}
          onImageExpand={() => undefined}
        />,
      );
    return {
      host,
      show: (...ids: string[]) =>
        act(async () => {
          show(...ids);
          render();
        }),
      cleanup: async () => {
        await act(async () => root.unmount());
        host.remove();
        vi.unstubAllGlobals();
        state.other.mockClear();
      },
    };
  }

  it("copies the chosen message with its line breaks without changing the queue", async () => {
    const { host, show, cleanup } = setupQueue();
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const text = "  Run the checks\n    then tell me which failed.";
    try {
      await show("first", text);
      const copy = host.querySelectorAll<HTMLButtonElement>('[aria-label="Copy queued text"]');
      expect(copy).toHaveLength(2);
      await act(async () => copy[1]!.click());
      expect(writeText.mock.calls).toEqual([[text]]);
      expect(state.other).not.toHaveBeenCalled();
      expect(host.querySelectorAll("li")).toHaveLength(2);
    } finally {
      await cleanup();
    }
  });

  it("moves the chosen message as the queue changes under the menu and ignores a departed one", async () => {
    const { host, show, cleanup } = setupQueue();
    const open = (index: number) =>
      act(async () => {
        host.querySelectorAll<HTMLElement>('[aria-label^="Reorder queued"]')[index]!.click();
        // The browser menu ignores the opening click until the next frame.
        await new Promise(requestAnimationFrame);
      });
    const choose = (label: string) =>
      act(async () =>
        [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
          .find((button) => button.textContent === label)!
          .click(),
      );
    try {
      await show("one", "two", "three", "four");
      await open(2);
      await show("two", "three", "four");
      await choose("Move to front");
      expect(state.other.mock.lastCall?.[0]).toMatchObject({
        input: { runId: "run:three", toFront: true, beforeRunId: "run:two" },
      });
      await show("three", "two", "four");
      await open(1);
      await show("three", "four");
      await choose("Move to back");
      expect(state.other).toHaveBeenCalledOnce();
      await open(0);
      await show("three", "four", "five");
      await choose("Move to back");
      expect(state.other.mock.lastCall?.[0]).toMatchObject({
        input: { runId: "run:three", beforeRunId: null },
      });
    } finally {
      await cleanup();
    }
  });

  it.each(["before", "after", "gone"])(
    "keeps a queue drop with its target row (%s)",
    async (side) => {
      const { host, show, cleanup } = setupQueue();
      const data = new Map<string, string>();
      const dataTransfer = {
        setData: (type: string, value: string) => data.set(type, value),
        getData: (type: string) => data.get(type) ?? "",
      };
      const grip = (index: number) =>
        host.querySelectorAll<HTMLElement>('[aria-label^="Reorder queued"]')[index]!;
      const drag = (row: number, type: string) =>
        act(async () => {
          const event = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientY: side === "after" ? 1 : -1,
          });
          Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
          grip(row).closest("li")!.dispatchEvent(event);
        });
      try {
        await show("one", "two", "three", "four", "five");
        act(() => {
          grip(4).dispatchEvent(new Event("pointerdown", { bubbles: true }));
        });
        await drag(4, "dragstart");
        await drag(2, "dragover");
        if (side === "gone") {
          await show("one", "two", "four", "five");
          await drag(2, "drop");
          expect(state.other).not.toHaveBeenCalled();
        } else {
          await show("two", "three", "four", "five");
          await drag(1, "drop");
          expect(state.other.mock.lastCall?.[0]).toMatchObject({
            input: { runId: "run:five", beforeRunId: side === "after" ? "run:four" : "run:three" },
          });
        }
      } finally {
        await cleanup();
      }
    },
  );

  it("removes one message, not the one that moves up, on a double click", async () => {
    const { host, show, cleanup } = setupQueue();
    const removeFirst = (detail: number) =>
      act(async () => {
        host
          .querySelector('[aria-label="Remove queued message"]')!
          .dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
      });
    const removed = () =>
      state.other.mock.calls.map(([call]) => (call as { input: { runId: string } }).input.runId);
    try {
      await show("one", "two");
      await removeFirst(1);
      await show("two");
      await removeFirst(2);
      expect(removed()).toEqual(["run:one"]);
      await removeFirst(1);
      expect(removed()).toEqual(["run:one", "run:two"]);
    } finally {
      await cleanup();
    }
  });

  it("stays quiet when the message started on its own before the click arrived", async () => {
    await clickAction("Steer", { startsMeanwhile: true });
    expect(state.toast).not.toHaveBeenCalled();
  });
});

const holds = [null, "manual", "failure", "restart", "background_work"];
it.each(holds)("offers the correct queue action and notice for %s", async (reason) => {
  const isHeld = reason !== null;
  state.projection = { projection: { messages: [{ id: "message:queued" }] } };
  state.workflow = {
    activeRun: isHeld ? null : { id: "run:active" },
    canPromoteToSteer: false,
    canSendNow: !isHeld,
    steeringUnavailableReason: isHeld
      ? null
      : "The agent can't take messages during this turn. Queued messages go next.",
    isHeld,
    queuedRuns: [
      {
        run: {
          id: "run:queued",
          userMessageId: "message:queued",
          queueHeld: isHeld,
          queueHoldReason: reason ? { kind: reason } : undefined,
        },
        text: "Queued follow-up",
        attachments: [],
      },
    ],
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueuedRunsControl
          environmentId={"environment:test" as never}
          threadId={"thread:test" as never}
          optimisticMessages={[]}
          editingRunId={null}
          onEditQueuedRun={() => undefined}
          onCancelEdit={() => undefined}
          onImageExpand={() => undefined}
        />,
      ),
    );
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.some((button) => button.textContent?.trim() === "Steer")).toBe(false);
    expect(host.textContent).toContain(
      isHeld
        ? "Queue paused"
        : "The agent can't take messages during this turn. Queued messages go next.",
    );
    expect(host.textContent?.includes("Starts when the earlier background work finishes.")).toBe(
      reason === "background_work",
    );
    const action = buttons.find(
      (button) => button.textContent?.trim() === (isHeld ? "Send queued messages" : "Send now"),
    );
    expect(action).toBeDefined();
    const editor = host.appendChild(document.createElement("textarea"));
    editor.focus();
    await act(async () => {
      // Apply the pointer's default focus action which jsdom skips.
      if (action!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })))
        action!.focus();
      action!.click();
    });
    expect(document.activeElement).toBe(editor);
    if (isHeld) {
      expect(state.resume).toHaveBeenCalledWith({
        environmentId: "environment:test",
        input: { threadId: "thread:test" },
      });
    } else {
      expect(state.interrupt).toHaveBeenCalledWith({
        environmentId: "environment:test",
        input: { threadId: "thread:test", runId: "run:active", sendQueuedRunId: "run:queued" },
      });
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

describe("QueuedRunsControl automatic completion delivery", () => {
  it("does not render a queue control when only hidden delivery remains", () => {
    state.projection = {
      projection: {
        messages: [
          {
            delegatedCompletion: {
              parentRunId: "run:parent",
              generation: 1,
              taskIds: ["task:child"],
            },
            id: "message:completion",
          },
        ],
      },
    };
    state.workflow = {
      activeRun: { id: "run:active" },
      canPromoteToSteer: true,
      canReorder: true,
      queuedRuns: [],
    };

    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        optimisticMessages={[]}
        threadId={"thread:test" as never}
        editingRunId={null}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );

    expect(html).toBe("");
  });
});

describe("QueuedRunsControl attachments and edit mode", () => {
  const workflowWithAttachment = () => ({
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    canReorder: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Queued with a screenshot",
        attachments: [
          {
            type: "image",
            id: "attachment-1",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      },
    ],
  });

  it("announces a queued thumbnail by its private file label and still opens the original", async () => {
    state.projection = { projection: { messages: [] } };
    const workflow = workflowWithAttachment();
    const name = "private-folder/capture.png";
    workflow.queuedRuns[0]!.attachments[0]!.name = name;
    state.workflow = workflow;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const expand = vi.fn();
    try {
      await act(async () =>
        root.render(
          <QueuedRunsControl
            environmentId={EnvironmentId.make("environment:test")}
            threadId={ThreadId.make("thread:test")}
            optimisticMessages={[]}
            editingRunId={null}
            onEditQueuedRun={vi.fn()}
            onCancelEdit={vi.fn()}
            onImageExpand={expand}
          />,
        ),
      );
      const preview = host.querySelector<HTMLButtonElement>('button[aria-label^="Preview "]')!;
      const label = privacyLabel(true, "File", name, name);
      expect(preview.getAttribute("aria-label")).toBe(`Preview ${label}`);
      expect(preview.querySelector("img")!.alt).toBe(label);
      await act(() => preview.click());
      expect(expand.mock.calls[0]![0].images[0].name).toBe(name);
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders an attachment thumbnail on the queued row", () => {
    state.projection = { projection: { messages: [] } };
    state.workflow = workflowWithAttachment();

    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        optimisticMessages={[]}
        threadId={"thread:test" as never}
        editingRunId={null}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );

    expect(html).toContain("https://assets.test/attachment-1");
    expect(html).toContain("Queued with a screenshot");
    expect(html).toContain("Edit queued message");
    expect(html).toContain("Reorder queued message");
    expect(html).not.toContain("Move queued message up");
  });

  it("shows a picture sent without words without the sentence for the agent", () => {
    state.projection = { projection: { messages: [] } };
    const workflow = workflowWithAttachment();
    workflow.queuedRuns[0]!.text = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT;
    state.workflow = workflow;

    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        optimisticMessages={[]}
        threadId={"thread:test" as never}
        editingRunId={null}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );

    expect(html).not.toContain(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.slice(1, 20));
    expect(html).toContain("Attachments");
  });

  it("drops the optimistic pending row once the projection holds its message", () => {
    state.projection = {
      projection: { messages: [{ id: "message:acknowledged", text: "hello" }] },
    };
    state.workflow = {
      activeRun: { id: "run:active" },
      canPromoteToSteer: true,
      canReorder: true,
      queuedRuns: [],
    };

    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        optimisticMessages={[
          {
            id: "message:acknowledged" as never,
            inputIntent: "queued_turn",
            text: "hello",
            attachments: [],
          },
        ]}
        threadId={"thread:test" as never}
        editingRunId={null}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );

    expect(html).toBe("");
  });

  it("keeps accepted text without the saving indicator while the queue projection lags", () => {
    state.projection = { projection: { messages: [] } };
    state.workflow = { queuedRuns: [], activeRun: null };
    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        threadId={"thread:test" as never}
        optimisticMessages={[
          {
            id: "accepted" as never,
            inputIntent: "queued_turn",
            text: "Keep this follow-up",
            acknowledged: true,
          },
        ]}
        editingRunId={null}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );
    expect(html).toContain("Keep this follow-up");
    expect(html).not.toContain("Saving queued message");
  });

  it("shows one accepted row when the queued run arrives before its message", () => {
    state.projection = { projection: { messages: [] } };
    state.workflow = {
      ...workflowWithAttachment(),
      queuedRuns: [
        {
          run: { id: "run:queued", userMessageId: "accepted" },
          text: "Queued message",
          attachments: [],
        },
      ],
    };
    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        threadId={"thread:test" as never}
        optimisticMessages={[
          {
            id: "accepted" as never,
            inputIntent: "queued_turn",
            text: "My queued text",
            acknowledged: true,
          },
        ]}
        editingRunId={null}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );
    expect(html.match(/<li\b/g)).toHaveLength(1);
    expect(html).toContain("My queued text");
    expect(html).not.toContain("Saving queued message");
  });

  it.each([
    { from: "Queued with a screenshot", changed: false },
    { from: "What it said when the edit began", changed: true },
    // While it is saved, the words that arrive are one's own.
    { from: null, changed: false },
  ])("says that another device changed the message being edited: $changed", ({ from, changed }) => {
    state.projection = { projection: { messages: [] } };
    state.workflow = workflowWithAttachment();
    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        optimisticMessages={[]}
        threadId={"thread:test" as never}
        editingRunId={"run:queued" as never}
        editingFromText={from}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );
    expect(html.includes("Changed on another device")).toBe(changed);
  });

  it("keeps the original queued message visible while editing", () => {
    state.projection = { projection: { messages: [] } };
    state.workflow = workflowWithAttachment();

    const html = renderToStaticMarkup(
      <QueuedRunsControl
        environmentId={"environment:test" as never}
        optimisticMessages={[]}
        threadId={"thread:test" as never}
        editingRunId={"run:queued" as never}
        onEditQueuedRun={() => undefined}
        onCancelEdit={() => undefined}
        onImageExpand={() => undefined}
      />,
    );

    expect(html).toContain("Queued with a screenshot");
  });
});
