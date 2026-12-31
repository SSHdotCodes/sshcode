// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

const state = vi.hoisted(() => ({
  canWrite: true,
  mutate: vi.fn(),
  notice: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: () => ({ label: "Studio", connection: { phase: "connected" } }),
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => state.canWrite,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { mutateNotes: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.mutate }));
vi.mock("../ui/toast", () => ({ toastManager: { add: state.notice, close: vi.fn() } }));

let root: Root;
let viewport: HTMLElement;
const saveButton = () =>
  document.querySelector<HTMLButtonElement>('[aria-label="Save selection to Notes"]');
const select = async (markup: string) => {
  viewport.innerHTML = `<div data-assistant-citation-source="reply">${markup}</div>`;
  const range = document.createRange();
  range.selectNodeContents(viewport.firstElementChild!);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }));
    document.dispatchEvent(new Event("selectionchange"));
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(document.querySelector('[aria-label="Selection actions"]')).toBeTruthy();
};
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rect = new DOMRect(10, 10, 100, 20);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  Object.assign(Range.prototype, {
    getBoundingClientRect: () => rect,
    getClientRects: () => ({ length: 1, item: () => rect }),
  });
  viewport = document.createElement("div");
  document.body.append(viewport);
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <AssistantSelectionToolbar
        viewport={viewport}
        threadRef={{ environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("chat") }}
        onCite={() => true}
      />,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  viewport.remove();
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  state.canWrite = true;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("saves just the selected reply on its own computer and reuses the note ID after a lost answer", async () => {
  const markup = "<p>Follow up</p><button>Copy</button><p>Check <code>retry</code>.</p>";
  state.mutate
    .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.interrupt() })
    .mockResolvedValueOnce({ _tag: "Success" });
  await select(markup);
  expect(saveButton()).toBeTruthy();
  await act(async () => saveButton()!.click());
  expect(state.notice).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  expect(window.getSelection()?.isCollapsed).toBe(false);
  await select(markup);
  await act(async () => saveButton()!.click());
  expect(state.mutate).toHaveBeenCalledTimes(2);
  const first = state.mutate.mock.calls[0]![0];
  expect(first).toEqual({
    environmentId: "remote",
    input: { type: "add", id: expect.any(String), text: "Follow up\nCheck retry." },
  });
  expect(state.mutate.mock.calls[1]![0]).toEqual(first);
  expect(state.notice).toHaveBeenLastCalledWith(expect.objectContaining({ type: "success" }));
  expect(saveButton()).toBeNull();
});

it("still offers Cite when Notes is read-only", async () => {
  state.canWrite = false;
  await select("Follow up");
  expect(saveButton()).toBeNull();
  expect(document.querySelector('[aria-label="Cite selection in composer"]')).toBeTruthy();
});

it("does not truncate long selections into incomplete ideas", async () => {
  await select("a".repeat(10_001));
  const button = document.querySelector<HTMLButtonElement>('[aria-label^="Shorten the selection"]');
  expect(button?.disabled).toBe(true);
  await act(async () => button!.click());
  expect(state.mutate).not.toHaveBeenCalled();
});
