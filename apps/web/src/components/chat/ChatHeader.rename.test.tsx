// @vitest-environment jsdom
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const updateMetadata = vi.hoisted(() => vi.fn());
const menusOpenedFor = vi.hoisted(() => [] as Array<ScopedThreadRef | null>);
const mode = vi.hoisted(() => ({ current: "default" }));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useLocation: () => undefined,
}));
vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
  usePrivacyMode: () => false,
}));
vi.mock("~/hooks/useThreadActionMenu", () => ({
  useThreadActionMenu: ({ threadRef }: { threadRef: ScopedThreadRef | null }) => ({
    openMenu: () => menusOpenedFor.push(threadRef),
    closeMenu: () => {},
  }),
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => updateMetadata,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => {} }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironment: () => null,
}));
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadShell: () => null,
}));
vi.mock("../../hooks/useOpenChatBeside", () => ({ useOpenChatBeside: () => async () => {} }));
vi.mock("../../hooks/useTheme", () => ({ useUiMode: () => [mode.current] }));
vi.mock("../../hooks/useLocalStorage", () => ({ useLocalStorage: () => [true, () => {}] }));
vi.mock("../../hooks/useMediaQuery", () => ({ useMediaQuery: () => false }));
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => undefined }));
vi.mock("../discord/DiscordMemberList", () => ({ DiscordMemberList: () => null }));
vi.mock("../discord/CasualVoiceControl", () => ({ CasualVoiceControl: () => null }));
vi.mock("../computer-use/ComputerUseStatus", () => ({ ComputerUseStatus: () => null }));
vi.mock("../workflows/WorkflowRunCrumb", () => ({ WorkflowRunCrumb: () => null }));

import { ChatHeader } from "./ChatHeader";
import { toastManager } from "../ui/toast";

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("chat");
let root: Root;
let host: HTMLDivElement;

const render = (
  title: string,
  movedAway = false,
  parentThreadLink: ComponentProps<typeof ChatHeader>["parentThreadLink"] = null,
) =>
  act(() =>
    root.render(
      <ChatHeader
        activeThreadEnvironmentId={environmentId}
        activeThreadId={threadId}
        activeThreadTitle={title}
        isServerThread
        movedAway={movedAway}
        activeProject={null}
        parentThreadLink={parentThreadLink}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        sideChatControlShown={false}
        onNewThreadInProject={() => {}}
      />,
    ),
  );
const titleField = () => host.querySelector<HTMLInputElement>('input[aria-label="Chat title"]');
const startRename = () =>
  act(() =>
    host
      .querySelector('button[aria-haspopup="menu"]')!
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
  );
const press = (key: string) =>
  act(() => titleField()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));

beforeEach(() => {
  mode.current = "default";
  // A parent crumb makes the header measure itself, which jsdom cannot.
  Object.defineProperty(document, "fonts", { value: new EventTarget(), configurable: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateMetadata.mockReset();
  updateMetadata.mockResolvedValue({ _tag: "Success" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("leaves the Discord member toggle clear of all three window buttons at large text sizes", () => {
  mode.current = "discord";
  render("A chat with a long title that fills the remaining space");
  const actions = host.querySelector<HTMLElement>(".dc-header-actions")!;
  const rootStyle = document.documentElement.style;
  const original = rootStyle.fontSize;
  try {
    for (const size of [16, 20, 24, 32]) {
      rootStyle.fontSize = `${size}px`;
      const reserved = parseFloat(getComputedStyle(actions).marginRight);
      // Three 1.75rem buttons, separated by two 0.25rem gaps.
      expect(reserved).toBeGreaterThanOrEqual((3 * 1.75 + 2 * 0.25) * size);
    }
  } finally {
    rootStyle.fontSize = original;
  }
});

it("keeps the moved archive's title without an empty chat actions menu", () => {
  render("Preserved conversation", true);
  expect(host.querySelector('[aria-label="Chat actions for Preserved conversation"]')).toBeNull();
  expect(host.textContent).toContain("Preserved conversation");
});

it("renames to the title an earlier, abandoned rename started from", () => {
  render("Old");
  startRename();
  expect(titleField()?.defaultValue).toBe("Old");
  // The title changes underneath the open field (a generated title), then the rename is dropped.
  render("Generated");
  press("Escape");
  expect(titleField()).toBeNull();

  // A second rename starts from "Generated". Typing the earlier title is a real change.
  startRename();
  expect(titleField()?.defaultValue).toBe("Generated");
  titleField()!.value = "Old";
  press("Enter");

  expect(updateMetadata).toHaveBeenCalledTimes(1);
  expect(updateMetadata).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, title: "Old", expectedTitle: "Generated" },
  });
});

it.each(["Enter", "Escape"])("returns to the chat menu button after rename with %s", (key) => {
  render("Old");
  startRename();
  titleField()!.value = "Edited";
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => {
    titleField()!.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(titleField()).toBeNull();
  expect(document.activeElement).toBe(host.querySelector('button[aria-haspopup="menu"]'));
  expect(updateMetadata).toHaveBeenCalledTimes(key === "Enter" ? 1 : 0);
});

it("keeps the typed title when another button takes focus, not when a breadcrumb does", () => {
  const elsewhere = document.body.appendChild(document.createElement("button"));
  const leaveBy = (target: Element) => {
    startRename();
    titleField()!.value = "Typed";
    act(() => {
      (target as HTMLElement).focus();
    });
    expect(titleField()).toBeNull();
  };
  render("Old", false, { environmentId, threadId: ThreadId.make("parent"), title: "Parent" });

  leaveBy(host.querySelector('button[aria-label="Open parent chat: Parent"]')!);
  expect(updateMetadata).not.toHaveBeenCalled();

  leaveBy(elsewhere);
  expect(document.activeElement).toBe(elsewhere);
  expect(updateMetadata).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, title: "Typed", expectedTitle: "Old" },
  });
  elsewhere.remove();
});

it("keeps a conflicting title for copying instead of offering a stale retry", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  try {
    updateMetadata.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("This chat was renamed elsewhere."))),
    );
    render("Original");
    startRename();
    titleField()!.value = "My edit";
    render("Newer title");
    await act(async () => press("Enter"));
    expect(updateMetadata).toHaveBeenCalledWith({
      environmentId,
      input: { threadId, title: "My edit", expectedTitle: "Original" },
    });
    const notice = add.mock.calls[0]![0];
    expect(notice).toMatchObject({
      title: "This chat was renamed elsewhere.",
      description: "My edit",
      data: { whenNamesHidden: { description: "Chat title hidden." } },
    });
    expect(notice.actionProps).toBeUndefined();
  } finally {
    add.mockRestore();
  }
});

it("offers a typed title once more when the rename did not reach the computer", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  const close = vi.spyOn(toastManager, "close");
  updateMetadata.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("This computer is not connected."))),
  );
  render("Old");
  startRename();
  titleField()!.value = "A long new title";
  await act(async () => press("Enter"));
  const notice = add.mock.calls[0]![0];
  expect(notice).toMatchObject({ title: "Could not rename chat", timeout: 0 });

  const again = notice.actionProps as { onClick: () => void };
  await act(async () => again.onClick());
  expect(close).toHaveBeenCalledWith("toast");
  expect(updateMetadata).toHaveBeenCalledTimes(2);
  expect(updateMetadata).toHaveBeenLastCalledWith({
    environmentId,
    input: { threadId, title: "A long new title", expectedTitle: "Old" },
  });
  expect(add).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks();
});

it("opens the parent's menu on its name, and this chat's menu elsewhere in the header", () => {
  menusOpenedFor.length = 0;
  render("Subagent", false, {
    environmentId,
    threadId: ThreadId.make("parent"),
    title: "Main task",
  });
  const rightClick = (selector: string) =>
    act(() =>
      host
        .querySelector(selector)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );
  rightClick('button[aria-label="Open parent chat: Main task"]');
  rightClick('button[aria-haspopup="menu"]');
  expect(menusOpenedFor).toEqual([
    { environmentId, threadId: "parent" },
    { environmentId, threadId },
  ]);
});

it.each(["default", "discord"])(
  "opens the lead's menu on its own computer in %s mode",
  (uiMode) => {
    mode.current = uiMode;
    menusOpenedFor.length = 0;
    const parent = { environmentId: EnvironmentId.make("away"), threadId: ThreadId.make("parent") };
    render("Subagent", false, { ...parent, title: "Main task" });
    act(() =>
      host
        .querySelector('button[aria-label$="Main task"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
    );
    expect(menusOpenedFor).toEqual([parent]);
  },
);

it("keeps the title for copying when the rename reply is interrupted", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  try {
    updateMetadata.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    render("Original");
    startRename();
    titleField()!.value = "Keep this title";
    await act(async () => press("Enter"));
    expect(titleField()).toBeNull();
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]![0]).toMatchObject({
      type: "error",
      title: "Check the chat title before trying again",
      description: "Keep this title",
      data: { whenNamesHidden: { description: "Chat title hidden." } },
      timeout: 0,
    });
  } finally {
    add.mockRestore();
  }
});
