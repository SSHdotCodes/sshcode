// @vitest-environment jsdom
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId, RunId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import { KeptChatPane } from "./chat/KeptChatPane";
import type { EditQueuedRunRequest } from "./chat/QueuedRunsControl";
import { persistQueuedEditImages } from "./chat/queuedMessageEdit";
import { useRecoveredQueuedEdits } from "./chat/recoveredQueuedEdits";
import { toastManager } from "./ui/toast";

const thread = makeThreadFixture();
const projection = makeThreadProjectionFixture();
const bootstrap = { shell: thread, detailRef: null };
let detail = { projection };

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => detail,
}));
vi.mock("@t3tools/client-runtime/thread-media", async (load) => ({
  ...(await load<typeof import("@t3tools/client-runtime/thread-media")>()),
  threadHasMedia: () => true,
}));
vi.mock("./chat/ChatHeader", () => ({
  ChatHeader: ({ onOpenMedia }: { onOpenMedia: () => void }) => (
    <button type="button" id="media" onClick={onOpenMedia}>
      Media
    </button>
  ),
}));
const details = vi.hoisted(() => ({
  props: null as unknown as {
    readonly envMode: string;
    readonly onEnvModeChange: (mode: "worktree") => void;
  },
}));
vi.mock("./chat/ThreadDetailsPanel", () => ({
  ThreadDetailsPanel: (props: typeof details.props) => {
    details.props = props;
    return null;
  },
}));
vi.mock("./chat/ThreadMediaGallery", () => ({
  ThreadMediaGallery: () => <div role="dialog" aria-label="Media" />,
}));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: ({ queuedRunsControl }: { queuedRunsControl: ReactNode }) => (
    <>{queuedRunsControl}</>
  ),
}));
vi.mock("./chat/QueuedRunsControl", () => ({
  QueuedRunsControl: ({
    onEditQueuedRun,
  }: {
    onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  }) => (
    <button
      type="button"
      id="edit"
      onClick={() =>
        onEditQueuedRun({
          runId: RunId.make("dequeued"),
          messageId: MessageId.make("message"),
          text: "queued words",
          attachments: [],
        })
      }
    >
      Edit
    </button>
  ),
}));
vi.mock("./chat/queuedMessageEdit", async (load) => ({
  ...(await load<typeof import("./chat/queuedMessageEdit")>()),
  persistQueuedEditImages: vi.fn(),
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;
let host: HTMLDivElement;
const render = (hidden: boolean) =>
  act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <KeptChatPane hidden={hidden}>
          <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
        </KeptChatPane>
      </RouterContextProvider>,
    ),
  );
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(false);
});
afterEach(async () => {
  detail = { projection };
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  useRecoveredQueuedEdits.setState({ entries: {} });
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it("closes media on returning to a kept chat", async () => {
  const media = host.querySelector<HTMLButtonElement>("#media")!;
  await act(async () => media.click());
  const gallery = () => host.querySelector('[role="dialog"][aria-label="Media"]');
  expect(gallery()).not.toBeNull();
  await render(true);
  await render(false);
  expect(host.querySelector("#media")).toBe(media);
  expect(gallery()).toBeNull();
});

it("an empty chat keeps the new worktree picked for it while another chat is looked at", async () => {
  await act(async () => details.props.onEnvModeChange("worktree"));
  expect(details.props.envMode).toBe("worktree");
  await render(true);
  await render(false);
  expect(details.props.envMode).toBe("worktree");
});

it("saves and announces a dequeued edit only once across kept chat returns", async () => {
  const toast = vi.spyOn(toastManager, "add");
  const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  useComposerDraftStore
    .getState()
    .setPrompt(DraftId.make(`queued-edit:${threadKey}:dequeued`), "edited words");
  // The queue already advanced by the time the edit reached the view.
  await act(async () => host.querySelector<HTMLButtonElement>("#edit")!.click());
  expect(persistQueuedEditImages).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Queued message is no longer queued" }),
  );
  await render(true);
  await render(false);
  expect(persistQueuedEditImages).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledTimes(1);
});

it("an untouched edit of a queued message follows what another device saved", async () => {
  const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const draftId = DraftId.make(`queued-edit:${threadKey}:dequeued`);
  const shown = () => useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt;
  const messageSays = async (text: string) => {
    detail = {
      projection: {
        ...projection,
        runs: [
          {
            id: RunId.make("dequeued"),
            status: "queued",
            modelSelection: projection.thread.modelSelection,
            providerInstanceId: projection.thread.providerInstanceId,
            requestedAt: projection.thread.createdAt,
            startedAt: null,
            completedAt: null,
          },
        ],
        messages: [{ id: MessageId.make("message"), text, attachments: [] }],
      } as unknown as typeof projection,
    };
    await render(true);
    await render(false);
  };
  useComposerDraftStore.getState().clearComposerContent(draftId);
  await messageSays("queued words");
  await act(async () => host.querySelector<HTMLButtonElement>("#edit")!.click());
  expect(shown()).toBe("queued words");

  await messageSays("newer words");
  expect(shown()).toBe("newer words");

  // Words typed here are never replaced.
  await act(async () => useComposerDraftStore.getState().setPrompt(draftId, "newer words, mine"));
  await messageSays("words from elsewhere");
  expect(shown()).toBe("newer words, mine");
});
