// @vitest-environment jsdom
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import { KeptChatPane } from "./chat/KeptChatPane";
import type { EditQueuedRunRequest } from "./chat/QueuedRunsControl";
import { persistQueuedEditImages } from "./chat/queuedMessageEdit";
import { pendingDraftWork } from "./chat/pendingDraftWork";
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
  useThreadVisibleTurnItems: () => detail.projection.visibleTurnItems,
}));
vi.mock("./chat/useChatTranscript", async (load) => ({
  ...(await load<typeof import("./chat/useChatTranscript")>()),
  useChatHasMedia: () => true,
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
vi.mock("./chat/MessagesTimeline", () => ({
  MessagesTimeline: ({
    timelineEntries,
  }: {
    timelineEntries: ReadonlyArray<{ id: string; kind: string; message?: { text: string } }>;
  }) => (
    <div data-testid="timeline">
      {timelineEntries.map((entry) =>
        entry.kind === "message" ? <p key={entry.id}>{entry.message?.text}</p> : null,
      )}
    </div>
  ),
}));
const composer = vi.hoisted(() => ({
  resetCursorState: vi.fn(),
}));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: ({
    queuedRunsControl,
    composerRef,
  }: {
    queuedRunsControl: ReactNode;
    composerRef?: Ref<{
      focus: () => void;
      focusAtEnd: () => void;
      resetCursorState: typeof composer.resetCursorState;
    }>;
  }) => {
    useImperativeHandle(composerRef, () => ({
      focus: () => {},
      focusAtEnd: () => {},
      resetCursorState: composer.resetCursorState,
    }));
    return <>{queuedRunsControl}</>;
  },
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
  bootstrap.shell = thread;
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
  const messageSays = async (
    text: string,
    attachments: ReadonlyArray<{
      type: "image";
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
    }> = [],
  ) => {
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
        messages: [{ id: MessageId.make("message"), text, attachments }],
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

  pendingDraftWork.begin(draftId);
  pendingDraftWork.begin(draftId);
  await messageSays("superseded remote edit");
  await messageSays("remote edit while attaching");
  await act(async () => pendingDraftWork.end(draftId));
  expect(shown()).toBe("newer words");
  // The file was rejected and nothing has changed locally.
  await act(async () => pendingDraftWork.end(draftId));
  expect(shown()).toBe("remote edit while attaching");

  // A prepared image releases its preparing placeholder right before joining the draft store
  // in the same synchronous turn; the remote edit must not overwrite the draft in between.
  pendingDraftWork.begin(draftId);
  await messageSays("remote edit while image finished");
  await act(async () => {
    pendingDraftWork.end(draftId);
    expect(
      useComposerDraftStore.getState().addImages(draftId, [
        {
          type: "image",
          id: "img-1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
          previewUrl: "blob:shot",
          file: new File(["test"], "shot.png", { type: "image/png" }),
        },
      ]),
    ).toEqual(["img-1"]);
  });
  expect(shown()).toBe("remote edit while attaching");

  await act(async () => useComposerDraftStore.getState().removeImage(draftId, "img-1"));
  composer.resetCursorState.mockClear();
  await messageSays(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, [
    { type: "image", id: "remote-img", name: "photo.png", mimeType: "image/png", sizeBytes: 4 },
  ]);
  expect(shown() ?? "").toBe("");
  expect(composer.resetCursorState).toHaveBeenLastCalledWith({ prompt: "", cursor: 0 });

  pendingDraftWork.begin(draftId);
  await messageSays("updated while typing");
  // Words typed here are never replaced.
  await act(async () => useComposerDraftStore.getState().setPrompt(draftId, "newer words, mine"));
  await act(async () => pendingDraftWork.end(draftId));
  expect(shown()).toBe("newer words, mine");
  await messageSays("words from elsewhere");
  expect(shown()).toBe("newer words, mine");
});

it("keeps a queued message in the chat when the queue control is not mounted", async () => {
  const messageId = MessageId.make("queued-hidden-msg");
  const runId = RunId.make("queued-hidden-run");
  const base = {
    ...projection,
    runs: [
      {
        id: runId,
        threadId: projection.thread.id,
        ordinal: 1,
        status: "queued" as const,
        userMessageId: messageId,
        providerInstanceId: projection.thread.providerInstanceId,
        modelSelection: projection.thread.modelSelection,
        requestedAt: projection.thread.createdAt,
        startedAt: null,
        completedAt: null,
      },
    ],
    messages: [
      {
        id: MessageId.make("earlier-msg"),
        threadId: projection.thread.id,
        runId: null,
        nodeId: null,
        role: "user" as const,
        text: "Earlier message",
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: projection.thread.createdAt,
        updatedAt: projection.thread.createdAt,
      },
      {
        id: messageId,
        threadId: projection.thread.id,
        runId,
        nodeId: null,
        role: "user" as const,
        text: "Waiting for the next turn",
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: projection.thread.createdAt,
        updatedAt: projection.thread.createdAt,
      },
    ],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: projection.thread.id,
        sourceItemId: TurnItemId.make("turn-item:earlier-msg"),
        item: {
          id: TurnItemId.make("turn-item:earlier-msg"),
          threadId: projection.thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed" as const,
          title: null,
          startedAt: projection.thread.createdAt,
          completedAt: projection.thread.createdAt,
          updatedAt: projection.thread.createdAt,
          type: "user_message" as const,
          messageId: MessageId.make("earlier-msg"),
          inputIntent: "turn_start" as const,
          text: "Earlier message",
          attachments: [],
          createdBy: "user" as const,
          creationSource: "web" as const,
        },
      },
      {
        position: 1,
        visibility: "local" as const,
        sourceThreadId: projection.thread.id,
        sourceItemId: TurnItemId.make("turn-item:queued-hidden-msg"),
        item: {
          id: TurnItemId.make("turn-item:queued-hidden-msg"),
          threadId: projection.thread.id,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "pending" as const,
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: projection.thread.createdAt,
          type: "user_message" as const,
          messageId,
          inputIntent: "queued_turn" as const,
          text: "Waiting for the next turn",
          attachments: [],
          createdBy: "user" as const,
          creationSource: "web" as const,
        },
      },
    ],
  };

  // Normal chat: composer + queue control are mounted, so the message stays out of the timeline.
  detail = { projection: base as unknown as typeof projection };
  await render(true);
  await render(false);
  expect(host.querySelector("#edit")).not.toBeNull();
  expect(host.querySelector('[data-testid="timeline"]')?.textContent).toContain("Earlier message");
  expect(host.querySelector('[data-testid="timeline"]')?.textContent).not.toContain(
    "Waiting for the next turn",
  );

  // Provider-native side chat: status bar replaces the composer and queue, so it stays visible.
  const subagentThread = {
    ...projection.thread,
    creationSource: "provider" as const,
    lineage: {
      parentThreadId: ThreadId.make("parent-thread"),
      relationshipToParent: "subagent" as const,
      rootThreadId: ThreadId.make("parent-thread"),
    },
  };
  bootstrap.shell = {
    ...thread,
    source: {
      ...thread.source,
      creationSource: "provider" as const,
      lineage: subagentThread.lineage,
    },
  };
  detail = {
    projection: {
      ...base,
      thread: subagentThread,
    } as unknown as typeof projection,
  };
  await render(true);
  await render(false);
  expect(host.querySelector("#edit")).toBeNull();
  expect(host.querySelector('[data-testid="timeline"]')?.textContent).toContain(
    "Waiting for the next turn",
  );
});
