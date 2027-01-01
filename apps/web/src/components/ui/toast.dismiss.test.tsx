// @vitest-environment jsdom
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { toastCommandFailure } from "~/state/commandFailureToast";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useSplitChatStore } from "../../splitChatStore";
import { ToastProvider, toastManager } from "./toast";

const route = vi.hoisted(() => ({ current: null as object | null }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useParams: () => route.current,
}));

let root: Root;
const toastNamed = (title: string) =>
  [...document.querySelectorAll<HTMLElement>("[role=dialog]")].find((toast) =>
    toast.textContent?.includes(title),
  )!;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<ToastProvider>{null}</ToastProvider>));
});
afterEach(async () => {
  await act(async () => toastManager.close());
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const pointer = (target: HTMLElement, type: string, x: number) =>
  act(async () => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0 });
    Object.defineProperties(event, {
      pointerId: { value: 1 },
      pointerType: { value: "mouse" },
      movementX: { value: 30 },
      movementY: { value: 0 },
    });
    target.dispatchEvent(event);
  });

it.each(["the X", "Escape", "a swipe"])("tells its owner when %s puts it away", async (how) => {
  const onClose = vi.fn();
  await act(async () => {
    toastManager.add({ title: "Update Codex", timeout: 0, data: { onClose } });
  });
  const toast = toastNamed("Update Codex");
  if (how === "the X")
    await act(async () => toast.querySelector<HTMLElement>("[data-slot=toast-close]")!.click());
  else if (how === "Escape")
    await act(async () => {
      toast.focus();
      toast.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  else {
    toast.setPointerCapture = () => {};
    toast.releasePointerCapture = () => {};
    await pointer(toast, "pointerdown", 10);
    for (const x of [20, 60, 120, 180]) await pointer(toast, "pointermove", x);
    await pointer(toast, "pointerup", 180);
  }
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("tells its owner nothing when the app itself takes it back", async () => {
  const onClose = vi.fn();
  let id = "";
  await act(async () => {
    id = toastManager.add({ title: "Update Codex", timeout: 0, data: { onClose } });
  });
  await act(async () => toastManager.close(id));
  expect(onClose).not.toHaveBeenCalled();
});

it.each(["Newest", "Oldest"])(
  "Escape on %s moves focus past a different chat's hidden error",
  async (title) => {
    await act(async () => {
      toastManager.add({ title: "Oldest", timeout: 0 });
      toastManager.add({ title: "Hidden", timeout: 0, data: { threadId: ThreadId.make("other") } });
      toastManager.add({ title: "Newest", timeout: 0 });
    });
    expect(document.body.textContent).not.toContain("Hidden");
    const closing = toastNamed(title);
    const remaining = toastNamed(title === "Newest" ? "Oldest" : "Newest");
    await act(async () => {
      closing.focus();
      closing.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.activeElement === remaining).toBe(true);
  },
);

it("stays readable while newer notices belong to chats that are not open", async () => {
  await act(async () => {
    toastManager.add({ title: "Message not sent", timeout: 0 });
  });
  for (const chat of ["one", "two", "three"])
    await act(async () => {
      toastManager.add({
        title: `Pushed ${chat}`,
        timeout: 0,
        data: {
          threadRef: {
            environmentId: EnvironmentId.make("computer"),
            threadId: ThreadId.make(chat),
          },
        },
      });
    });
  expect(document.body.textContent).not.toContain("Pushed");
  const toast = toastNamed("Message not sent");
  expect(toast.hasAttribute("data-limited")).toBe(false);
  expect(toast.hasAttribute("inert")).toBe(false);
});

it("waits with leaving by itself while the pointer is on the notices", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const ending = () => toastNamed("Pushed to main").hasAttribute("data-ending-style");
  try {
    await act(async () => {
      toastManager.add({
        title: "Pushed to main",
        timeout: 0,
        data: { dismissAfterVisibleMs: 1_000 },
      });
    });
    const notices = document.querySelector("[data-slot=toast-viewport]")!;
    await act(async () => vi.advanceTimersByTimeAsync(600));
    notices.dispatchEvent(new MouseEvent("pointerenter"));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(ending()).toBe(false);
    notices.dispatchEvent(new MouseEvent("pointerleave"));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(ending()).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(document.body.textContent?.includes("Pushed to main") && !ending()).toBe(false);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("shows a chat's own notice while it stands beside the active chat in split view", async () => {
  const chat = (id: string) => ({
    environmentId: EnvironmentId.make("computer"),
    threadId: ThreadId.make(id),
  });
  route.current = { kind: "server", threadRef: chat("left") };
  useSplitChatStore.getState().openBeside(chat("left"), chat("right"));
  try {
    for (const id of ["right", "elsewhere"])
      await act(async () => {
        toastManager.add({
          type: "error",
          title: `Could not push ${id}`,
          timeout: 0,
          data: { threadRef: chat(id) },
        });
      });
    expect(document.body.textContent).toContain("Could not push right");
    expect(document.body.textContent).not.toContain("Could not push elsewhere");
  } finally {
    useSplitChatStore.getState().close();
    route.current = null;
  }
});

it("clears the check and reports a refused second copy without offering to copy that error", async () => {
  const writeText = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("Denied"));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await act(async () => {
    toastManager.add({ type: "error", title: "File missing", description: "No such file" });
  });
  const notice = toastNamed("File missing");
  const copy = (label: string) =>
    notice.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  await act(async () => copy("Copy error").click());
  expect(writeText).toHaveBeenCalledWith("No such file");
  await act(async () => copy("Copied error").click());
  expect(document.body.textContent).toContain("Could not copy");
  expect(copy("Copy error")).not.toBeNull();
  expect(toastNamed("Could not copy").querySelector('[aria-label="Copy error"]')).toBeNull();
});

it("conceals a computer's command error without losing its reason when the setting changes", async () => {
  const show = (hidden: boolean) =>
    act(async () => root.render(<ToastProvider hideNames={hidden}>{null}</ToastProvider>));
  await show(false);
  await act(async () =>
    toastCommandFailure(
      AsyncResult.failure(Cause.fail(new Error("No file /zuqname"))),
      "Could not open file on Zuqhost",
      { hiddenTitle: "Could not open file on Computer 0000000" },
    ),
  );
  expect(toastNamed("Could not open file").textContent).toContain("No file /zuqname");
  await show(true);
  expect(document.body.textContent).not.toMatch(/zuq/i);
  expect(
    toastNamed("Could not open file").querySelector('[aria-label="Copy error"]'),
  ).not.toBeNull();
  await show(false);
  expect(toastNamed("Could not open file").textContent).toContain("No file /zuqname");
});

it("takes no yes to a question it does not show while names are hidden", async () => {
  const show = (hidden: boolean) =>
    act(async () => root.render(<ToastProvider hideNames={hidden}>{null}</ToastProvider>));
  await show(false);
  await act(async () => {
    toastManager.add({
      title: "Push anyway?",
      description: "notes.md names Zuqplan",
      timeout: 0,
      actionProps: { children: "Push" },
      data: {
        whenNamesHidden: {
          description: "Something was found.",
          actionProps: { children: "Push", disabled: true },
        },
      },
    });
  });
  const push = () =>
    [...toastNamed("Push anyway?").querySelectorAll("button")].find(
      (each) => each.textContent === "Push",
    )!;
  expect(push().disabled).toBe(false);
  await show(true);
  expect(toastNamed("Push anyway?").textContent).not.toMatch(/zuq/i);
  expect(push().disabled).toBe(true);
  await show(false);
  expect(push().disabled).toBe(false);
});
