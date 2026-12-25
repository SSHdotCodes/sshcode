// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/state/entities", () => ({ useProjects: () => [], useThreadShell: () => null }));
vi.mock("~/hooks/usePullRequestLinking", () => ({
  usePullRequestLinking: () => ({ mode: "multiple", canLink: () => true, changeLink: vi.fn() }),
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
