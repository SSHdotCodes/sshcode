// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";

vi.mock("~/state/entities", () => ({ useProjects: () => [], useThreadShell: () => null }));
const changeLink = vi.hoisted(() => vi.fn());
vi.mock("~/hooks/usePullRequestLinking", () => ({
  usePullRequestLinking: () => ({ mode: "multiple", canLink: () => true, changeLink }),
}));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { SplitChatPaneContext } from "../chat/SplitChatPaneContext";
import { LinkPullRequestDialogHost, openLinkPullRequestDialog } from "./LinkPullRequestDialog";

const pane = (focused: boolean) => ({
  focused,
  splitShown: true,
  dock: null,
  controls: null,
  splitMenuControl: null,
});

it("links once on Enter and keeps the address for retry after a refusal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const first = deferred<void>();
  changeLink
    .mockImplementationOnce(async () => {
      await first.promise;
      throw new Error("Link refused");
    })
    .mockResolvedValue(undefined);
  const thread = { environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("chat") };
  const url = "https://forge.invalid/owner/project/pulls/15";
  try {
    await act(async () => {
      openLinkPullRequestDialog(thread);
      root.render(
        <AppAtomRegistryProvider>
          <LinkPullRequestDialogHost />
        </AppAtomRegistryProvider>,
      );
    });
    const field = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, url);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = (options: KeyboardEventInit = {}) =>
      act(async () => {
        field.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...options }),
        );
      });
    await enter({ isComposing: true });
    await enter({ keyCode: 229 });
    expect.soft(changeLink).not.toHaveBeenCalled();
    await enter();
    await enter();
    expect.soft(changeLink).toHaveBeenCalledExactlyOnceWith(thread, url, true);
    expect.soft(field.readOnly).toBe(true);
    await act(async () => first.resolve());
    expect(document.body.textContent).toContain("Link refused");
    expect(field.value).toBe(url);
    expect(field.readOnly).toBe(false);
    await enter({ repeat: true });
    expect(changeLink).toHaveBeenCalledOnce();
    await enter();
    expect(changeLink).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows one dialog when two chats are side by side", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <AppAtomRegistryProvider>
        <SplitChatPaneContext value={pane(false)}>
          <LinkPullRequestDialogHost />
        </SplitChatPaneContext>
        <SplitChatPaneContext value={pane(true)}>
          <LinkPullRequestDialogHost />
        </SplitChatPaneContext>
      </AppAtomRegistryProvider>,
    ),
  );
  await act(async () => {
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("mac"),
      threadId: ThreadId.make("chat"),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  const dialogs = [...document.querySelectorAll('[role="dialog"]')];
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]!.closest('[aria-hidden="true"]')).toBeNull();
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
