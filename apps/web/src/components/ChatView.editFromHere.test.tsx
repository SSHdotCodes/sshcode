// @vitest-environment jsdom
// "Edit from here" while the message box shows a queued message instead of the chat's draft.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_SERVER_SETTINGS, MessageId, RunId, type CommandId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { flushDrafts } from "../chatWindow/sharedDrafts";
import { useComposerDraftStore } from "../composerDraftStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import type { EditQueuedRunRequest } from "./chat/QueuedRunsControl";

const thread = makeThreadFixture();
const threadRef = scopeThreadRef(thread.environmentId, thread.id);
const bootstrap = { shell: thread, detailRef: threadRef };
const now = DateTime.makeUnsafe(thread.createdAt);
const sentId = MessageId.make("sent");
const queuedId = MessageId.make("queued");
const queuedRunId = RunId.make("queued-run");
const detail = {
  projection: {
    ...makeThreadProjectionFixture(),
    runs: [
      {
        id: queuedRunId,
        ordinal: 2,
        status: "queued",
        queueHeld: true,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
      },
    ],
    messages: [
      { id: sentId, text: "Paint the shed red" },
      { id: queuedId, text: "Then the fence" },
    ].map((message) => ({
      ...message,
      role: "user",
      runId: null,
      attachments: [],
      createdAt: now,
      updatedAt: now,
    })),
  } as unknown as ReturnType<typeof makeThreadProjectionFixture>,
};
const state = vi.hoisted(() => ({
  composer: null as unknown as {
    readonly composerDraftTarget: Parameters<
      ReturnType<typeof useComposerDraftStore.getState>["getComposerDraft"]
    >[0];
    readonly promptRef: RefObject<string>;
    readonly queuedRunsControl: ReactNode;
  },
  timeline: null as unknown as {
    readonly onRevertToTurnCount: (turnCount: number, messageId: MessageId) => void;
  },
  queue: null as unknown as {
    readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
    readonly onCancelEdit: () => void;
  },
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => detail,
  useThreadStatus: () => "live",
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentScopesPending: () => false,
  readPreparedConnection: () => ({ httpBaseUrl: "http://localhost" }),
}));
const environments = vi.hoisted(() => ({ isReady: true, environments: [] as unknown[] }));
vi.mock("../state/environments", async (load) => ({
  ...(await load<typeof import("../state/environments")>()),
  useEnvironments: () => environments,
}));
const wait = vi.hoisted(() => ({ forever: false }));
vi.mock("./ChatView.logic", async (load) => ({
  ...(await load<typeof import("./ChatView.logic")>()),
  waitForRevertedMessage: (...input: ReadonlyArray<unknown>) =>
    wait.forever ? new Promise(() => {}) : (input[2] as () => Promise<void>)(),
}));
const run = vi.hoisted(() => async () => AsyncResult.success({ sequence: 1 }));
vi.mock("../state/use-atom-command", async (load) => ({
  ...(await load<typeof import("../state/use-atom-command")>()),
  useAtomCommand: () => run,
}));
vi.mock("../state/use-orchestration-command", async (load) => ({
  ...(await load<typeof import("../state/use-orchestration-command")>()),
  useOrchestrationCommand: () => run,
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ThreadDetailsPanel", () => ({ ThreadDetailsPanel: () => null }));
vi.mock("./chat/MessagesTimeline", () => ({
  MessagesTimeline: (props: typeof state.timeline) => {
    state.timeline = props;
    return null;
  },
}));
vi.mock("./chat/QueuedRunsControl", () => ({
  QueuedRunsControl: (props: typeof state.queue) => {
    state.queue = props;
    return null;
  },
}));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: typeof state.composer) => {
    state.composer = props;
    return props.queuedRunsControl;
  },
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;
const openPage = async (Chat: typeof ChatView, Atoms: typeof AppAtomRegistryProvider) => {
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <Atoms>
        <RouterContextProvider router={router}>
          <Chat routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
        </RouterContextProvider>
      </Atoms>,
    ),
  );
};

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
  environments.environments = [
    {
      environmentId: thread.environmentId,
      label: "This Mac",
      connection: { phase: "connected" },
      serverConfig: {
        environment: { capabilities: {} },
        settings: DEFAULT_SERVER_SETTINGS,
        keybindings: [],
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [],
            slashCommands: [],
            skills: [],
          },
        ],
      },
    },
  ];
  await openPage(ChatView, AppAtomRegistryProvider);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useComposerDraftStore.getState().setPrompt(threadRef, "");
  flushDrafts();
  vi.unstubAllGlobals();
});

const editFromHere = async () => {
  await act(async () => state.timeline.onRevertToTurnCount(0, sentId));
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Edit from here",
  );
  await act(async () => button!.click());
};
const shownDraft = () =>
  useComposerDraftStore.getState().getComposerDraft(state.composer.composerDraftTarget)?.prompt;

it("puts the message back into the message box", async () => {
  await editFromHere();
  await vi.waitFor(() => expect(shownDraft()).toBe("Paint the shed red"));
  expect(state.composer.promptRef.current).toBe("Paint the shed red");
});

it("warns about later edits in a worktree and lets the person keep them while editing", async () => {
  const before = detail.projection;
  try {
    detail.projection = { ...before, thread: { ...before.thread, worktreePath: "/garden" } };
    await act(async () => root.unmount());
    await openPage(ChatView, AppAtomRegistryProvider);
    await act(async () => state.timeline.onRevertToTurnCount(0, sentId));
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("edits you made after this message");
    const keep = [...dialog.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Revert and keep changes",
    );
    await act(async () => keep!.click());
    await vi.waitFor(() => expect(shownDraft()).toBe("Paint the shed red"));
  } finally {
    detail.projection = before;
  }
});

it("keeps the message out of the queued one being edited, and shows it after that edit", async () => {
  await act(async () =>
    state.queue.onEditQueuedRun({
      runId: queuedRunId,
      messageId: queuedId,
      text: "Then the fence",
      attachments: [],
    }),
  );
  expect(shownDraft()).toBe("Then the fence");
  await editFromHere();
  await vi.waitFor(() => expect(useComposerDraftStore.getState().rewindingThreadKeys.size).toBe(0));
  expect(shownDraft()).toBe("Then the fence");
  await act(async () => state.queue.onCancelEdit());
  expect(shownDraft()).toBe("Paint the shed red");
});

it("puts the message back when the page was reloaded while it left the chat", async () => {
  const before = detail.projection;
  wait.forever = true;
  await editFromHere();
  const key = Object.keys(localStorage).find((name) => name.startsWith("t3code:rewinding-"))!;
  const { requestId } = JSON.parse(localStorage.getItem(key)!) as { requestId: CommandId };
  await act(async () => root.unmount());

  vi.resetModules();
  const page = {
    ...(await import("./ChatView")),
    ...(await import("../rpc/atomRegistry")),
    ...(await import("../composerDraftStore")),
  };
  const words = () =>
    page.useComposerDraftStore.getState().getComposerDraft(state.composer.composerDraftTarget)
      ?.prompt ?? "";
  try {
    // The computer is still at it: the message is in the chat, so not in the message box too.
    detail.projection = { ...before, thread: { ...before.thread, rollbackRequestId: requestId } };
    await openPage(page.default, page.AppAtomRegistryProvider);
    expect(words()).toBe("");
    await act(async () => root.unmount());

    detail.projection = { ...detail.projection, messages: [], runs: [] };
    await openPage(page.default, page.AppAtomRegistryProvider);
    await vi.waitFor(() => expect(words()).toBe("Paint the shed red"));
    expect(state.composer.promptRef.current).toBe("Paint the shed red");
    // Once, also when the chat is opened again.
    await act(async () => root.unmount());
    await openPage(page.default, page.AppAtomRegistryProvider);
    expect(words()).toBe("Paint the shed red");
    expect(localStorage.getItem(key)).toBeNull();
  } finally {
    detail.projection = before;
    wait.forever = false;
    page.useComposerDraftStore.getState().setPrompt(threadRef, "");
  }
}, 60_000);
