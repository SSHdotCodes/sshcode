// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("~/hooks/useSettings", () => ({ useEnvironmentIdentificationMode: () => "none" }));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";

let root: Root;
let container: HTMLDivElement;
const stop = vi.fn();
const stopReply = vi.fn();
const resume = vi.fn();
async function render(
  summary: string | null,
  canOperateThread = true,
  run: {
    waitingForConnection?: boolean;
    canInterrupt?: boolean;
    runId?: string | null;
    draft?: boolean;
    ended?: boolean;
  } = {},
) {
  await act(async () =>
    root.render(
      <ComposerPrimaryActions
        compact={false}
        canOperateThread={canOperateThread}
        pendingAction={null}
        isRunning={run.ended !== true}
        canResume={run.ended === true}
        onResume={resume}
        canInterrupt={run.canInterrupt ?? true}
        waitingForConnection={run.waitingForConnection ?? false}
        runId={run.runId ?? "run-1"}
        showPlanFollowUpPrompt={false}
        promptHasText={false}
        isSendBusy={false}
        sendDisabledReason={null}
        isConnecting={false}
        isEnvironmentUnavailable={false}
        isPreparingWorktree={false}
        hasSendableContent={run.draft === true}
        onPreviousPendingQuestion={() => {}}
        onInterrupt={stop}
        onStopReply={stopReply}
        stopHelperSummary={summary}
        onImplementPlanInNewThread={() => {}}
      />,
    ),
  );
}
async function openStop() {
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Stop generation"]')!.click(),
  );
}
function menuItem(text: string) {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) =>
    item.textContent?.startsWith(text),
  )!;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stop.mockClear();
  stopReply.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function stopButton() {
  return container.querySelector<HTMLButtonElement>(
    '[aria-label="Stop generation"], [aria-label="Stopping"], [aria-label="Stopped"]',
  )!;
}
it.each([false, true])(
  "leaves the caret in the composer when clicking Stop (draft %s)",
  async (draft) => {
    await render(null, true, { draft });
    const editor = document.createElement("textarea");
    container.prepend(editor);
    editor.focus();
    const button = stopButton();
    await act(async () => {
      // jsdom does not apply the browser's default focus action on pointerdown.
      if (
        button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }))
      ) {
        button.focus();
      }
      button.click();
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(editor);
  },
);
it.each([false, true])(
  "offers Cancel retry during a connection wait, also with a draft (%s)",
  async (draft) => {
    await render(null, true, { waitingForConnection: true, ended: true, draft });
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Cancel retry"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(stop).toHaveBeenCalledOnce();
    expect(button!.disabled).toBe(true);
  },
);
it("stops immediately when there are no helpers", async () => {
  await render(null);
  await openStop();
  expect(stop).toHaveBeenCalledOnce();
  expect(stopReply).not.toHaveBeenCalled();
  expect(document.querySelector('[role="menu"]')).toBeNull();
});
it("keeps a Stop before Send while the box has text, and in place once clicked", async () => {
  const labels = () =>
    Array.from(container.querySelectorAll("button")).map((button) =>
      button.getAttribute("aria-label"),
    );
  await render(null, true, { draft: true });
  expect(labels()).toEqual(["Stop generation", "Steer message"]);
  await openStop();
  expect(stop).toHaveBeenCalledOnce();
  expect(labels()).toEqual(["Stopping", "Steer message"]);
  await render(null, true, { draft: true, canInterrupt: false });
  expect(labels()).toEqual(["Stopped", "Steer message"]);
});
it("keeps a Stop clicked in an empty box at the edge when typing brings Send back", async () => {
  await render(null);
  await openStop();
  await render(null, true, { draft: true });
  expect(Array.from(container.querySelectorAll("button")).at(-1)?.getAttribute("aria-label")).toBe(
    "Stopping",
  );
});
it("ignores the second click of a double click on Send, which lands on Stop", async () => {
  await render(null);
  await act(async () =>
    stopButton().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })),
  );
  expect(stop).not.toHaveBeenCalled();
  expect(stopButton().getAttribute("aria-label")).toBe("Stop generation");
});
it("does not continue the agent when impatient clicks on Stop go on after it stopped", async () => {
  await render(null, true, { ended: true, canInterrupt: false, runId: null });
  const click = (detail: number) =>
    act(async () => {
      container
        .querySelector("button")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  await click(5);
  expect(resume).not.toHaveBeenCalled();
  await click(1);
  expect(resume).toHaveBeenCalledOnce();
});
it("offers Stop reply with named helpers and preserves Stop everything", async () => {
  await render("Keeps 2 subagents running: Review, Build");
  await openStop();
  expect(stop).not.toHaveBeenCalled();
  expect(menuItem("Stop reply").textContent).toContain("Review, Build");
  await act(async () => menuItem("Stop reply").click());
  expect(stopReply).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  await openStop();
  await act(async () => menuItem("Stop everything").click());
  expect(stop).toHaveBeenCalledOnce();
});
it("does not offer Stop without operate permission", async () => {
  await render("Keeps 1 subagent running: Build", false);
  await openStop();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(stop).not.toHaveBeenCalled();
  expect(stopReply).not.toHaveBeenCalled();
});
it("shows Stopping and ignores repeat clicks until the interrupt lands", async () => {
  await render(null);
  await openStop();
  expect(stop).toHaveBeenCalledOnce();
  expect(stopButton().getAttribute("aria-label")).toBe("Stopping");
  expect(stopButton().disabled).toBe(true);
  await act(async () => stopButton().click());
  expect(stop).toHaveBeenCalledOnce();

  // The run stopped: the clicked spot stays a disabled Stopped button, not Send or Resume.
  await render(null, true, { canInterrupt: false });
  expect(stopButton().getAttribute("aria-label")).toBe("Stopped");
  expect(stopButton().disabled).toBe(true);
});
it("drops the Stopped button shortly after the interrupt lands", async () => {
  vi.useFakeTimers();
  await render(null);
  await openStop();
  await render(null, true, { canInterrupt: false });
  expect(stopButton().getAttribute("aria-label")).toBe("Stopped");
  await act(async () => vi.advanceTimersByTime(1_500));
  expect(stopButton()).toBeNull();
});
it("offers Stop again when an interrupt never settles", async () => {
  vi.useFakeTimers();
  await render(null);
  await openStop();
  await act(async () => vi.advanceTimersByTime(10_000));
  expect(stopButton().getAttribute("aria-label")).toBe("Stop generation");
  expect(stopButton().disabled).toBe(false);
  await act(async () => stopButton().click());
  expect(stop).toHaveBeenCalledTimes(2);
});
it("a new run starts with an enabled Stop", async () => {
  await render(null);
  await openStop();
  await render(null, true, { canInterrupt: false });
  await render(null, true, { runId: "run-2" });
  expect(stopButton().getAttribute("aria-label")).toBe("Stop generation");
  expect(stopButton().disabled).toBe(false);
});
it("Stop everything shows Stopping while Stop reply leaves the menu usable", async () => {
  await render("Keeps 1 subagent running: Build");
  await openStop();
  await act(async () => menuItem("Stop reply").click());
  expect(stopButton().getAttribute("aria-label")).toBe("Stop generation");
  await openStop();
  await act(async () => menuItem("Stop everything").click());
  expect(stop).toHaveBeenCalledOnce();
  expect(stopButton().getAttribute("aria-label")).toBe("Stopping");
});

it("keeps the same button element across Send <-> Stop transitions for smooth morphing", async () => {
  await render(null, true, { canInterrupt: false });
  const initialButton = container.querySelector<HTMLButtonElement>("[data-composer-primary-mode]")!;
  expect(initialButton.getAttribute("data-composer-primary-mode")).toBe("send");
  expect(initialButton.getAttribute("type")).toBe("submit");

  await render(null, true, { canInterrupt: true });
  const stopNode = container.querySelector<HTMLButtonElement>("[data-composer-primary-mode]")!;
  expect(stopNode).toBe(initialButton);
  expect(stopNode.getAttribute("data-composer-primary-mode")).toBe("stop");
  expect(stopNode.getAttribute("type")).toBe("button");
  expect(stopNode.getAttribute("aria-label")).toBe("Stop generation");

  await render(null, true, { canInterrupt: false });
  const returnButton = container.querySelector<HTMLButtonElement>("[data-composer-primary-mode]")!;
  expect(returnButton).toBe(initialButton);
  expect(returnButton.getAttribute("data-composer-primary-mode")).toBe("send");
});

it("offers Stop again as soon as the server refuses it", async () => {
  stop.mockResolvedValueOnce(false);
  await render(null);
  await openStop();
  expect(stopButton().disabled).toBe(false);
  await openStop();
  expect(stop).toHaveBeenCalledTimes(2);
});

it("does not release a newer Stop when a previous attempt fails late", async () => {
  let fail!: () => void;
  const previous = new Promise<boolean>((resolve) => {
    fail = () => resolve(false);
  });
  stop.mockReturnValueOnce(previous);
  await render(null);
  await openStop();
  await render(null, true, { runId: "run-2" });
  await openStop();
  await act(async () => fail());
  expect(stopButton().getAttribute("aria-label")).toBe("Stopping");
  expect(stopButton().disabled).toBe(true);
});
