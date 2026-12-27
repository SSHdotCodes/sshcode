// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { MessageId, RunId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import ChatView from "./ChatView";
import { rememberReadyThreadTimeline, resetHeldThreadTimeline } from "./ChatView.logic";

// The chat list already knows the chat works; the chat's own messages are not here yet.
const idle = makeThreadFixture();
const startedAt = "2026-12-24T12:00:00.000Z";
const working = {
  ...idle,
  latestRun: {
    runId: RunId.make("run-1"),
    status: "running",
    requestedAt: startedAt,
    startedAt,
    completedAt: null,
  },
  runtime: {
    ...idle.runtime,
    status: "running",
    activeRunId: RunId.make("run-1"),
    activityStartedAt: startedAt,
  },
};
const state = vi.hoisted(() => ({ bootstrap: null as unknown, project: null as unknown }));
const composer = vi.hoisted(() => ({
  props: null as unknown as { readonly phase: string; readonly threadSyncPhase: string | null },
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => state.bootstrap,
  useThreadProjection: () => null,
  useThreadStatus: () => "synchronizing",
  useProject: () => state.project,
}));
vi.mock("@t3tools/client-runtime/state/projects", async (load) => ({
  ...(await load<typeof import("@t3tools/client-runtime/state/projects")>()),
  isScratchProject: (project: { readonly workspaceRoot: string }) =>
    project.workspaceRoot === "/scratch",
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: typeof composer.props) => {
    composer.props = props;
    return null;
  },
}));

const timeline = vi.hoisted(() => ({
  insets: [] as number[],
  props: null as unknown as {
    readonly isWorking: boolean;
    readonly isPreparingWorktree: boolean;
    readonly timelineEntries: readonly unknown[];
    readonly contentInsetEndAdjustment: number;
  },
}));
vi.mock("./chat/MessagesTimeline", async (load) => ({
  ...(await load<typeof import("./chat/MessagesTimeline")>()),
  MessagesTimeline: (props: typeof timeline.props) => {
    timeline.props = props;
    timeline.insets.push(props.contentInsetEndAdjustment);
    return null;
  },
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;

beforeEach(() => {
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
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  resetHeldThreadTimeline();
  state.project = null;
  vi.unstubAllGlobals();
});

const show = (shell: unknown) => {
  state.bootstrap = { shell, detailRef: null };
  return act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView routeKind="server" environmentId={idle.environmentId} threadId={idle.id} />
      </RouterContextProvider>,
    ),
  );
};

it("offers Stop for a chat the list shows as working, before its messages have loaded", async () => {
  await show(working);
  expect(composer.props.phase).toBe("running");
  expect(composer.props.threadSyncPhase).toBe("loading");
});

it("stays idle while an idle chat loads", async () => {
  await show(idle);
  expect(composer.props.phase).not.toBe("running");
});

it("keeps the working line below messages it still remembers while the chat loads again", async () => {
  await show(working);
  expect(timeline.props).toMatchObject({ isWorking: false, timelineEntries: [] });

  const sent = {
    id: "sent",
    kind: "message",
    createdAt: startedAt,
    message: {
      id: MessageId.make("sent"),
      role: "user",
      text: "Build it",
      createdAt: startedAt,
      streaming: false,
    },
  };
  rememberReadyThreadTimeline({
    threadKey: scopedThreadKey(scopeThreadRef(idle.environmentId, idle.id)),
    entries: [sent],
  });
  await show({ ...working });
  expect(timeline.props).toMatchObject({ isWorking: true, timelineEntries: [sent] });
});

it("speaks of a worktree only when the chat has one", async () => {
  const preparing = { ...working, latestRun: { ...working.latestRun, status: "preparing" } };
  await show({ ...preparing, worktreePath: null });
  expect(timeline.props.isPreparingWorktree).toBe(false);
  await show({ ...preparing, worktreePath: "/work/tree" });
  expect(timeline.props.isPreparingWorktree).toBe(true);
  // A chat without a project keeps the folder the app made for it in the same place.
  state.project = {
    environmentId: idle.environmentId,
    id: idle.projectId,
    title: "Scratch",
    workspaceRoot: "/scratch",
    scripts: [],
  };
  await show({ ...preparing, worktreePath: "/scratch/2026-12-24-hello" });
  expect(timeline.props.isPreparingWorktree).toBe(false);
});

// Keep the measurement tests last: later chat views start from the last measured height.
it("opens the window's first chat above the composer, not behind it", async () => {
  timeline.insets = [];
  const measure = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 500, this.dataset.chatComposerOverlay === "true" ? 172 : 0);
    });
  await show(idle);
  measure.mockRestore();
  expect([...new Set(timeline.insets)]).toEqual([172]);
});

it("shows comparison replies without reserving the previous draft's full-height composer", async () => {
  const measure = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 500, this.dataset.chatComposerOverlay === "true" ? 748 : 0);
    });
  await show(idle);
  measure.mockRestore();
  expect(timeline.props.contentInsetEndAdjustment).toBe(748);
  await act(async () => root.render(null));
  timeline.insets = [];
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView
          routeKind="server"
          environmentId={idle.environmentId}
          threadId={idle.id}
          comparisonColumn
        />
      </RouterContextProvider>,
    ),
  );
  expect([...new Set(timeline.insets)]).toEqual([0]);
});
