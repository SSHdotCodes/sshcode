// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { receiveWindowMessage } from "../chatWindow/windowMessages";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "./ChatView.logic";

const baseThread = makeThreadFixture({
  pendingBackgroundTasks: [
    { kind: "subagent", taskId: "review", description: "Review" },
    { kind: "subagent", taskId: "tests", description: "Tests" },
  ],
});
const state = vi.hoisted(() => ({
  phase: "connected",
  checking: false,
  threadStatus: "live" as "live" | "synchronizing" | "cached",
  thread: null as unknown as ReturnType<typeof makeThreadFixture>,
  projection: null as unknown as ReturnType<typeof makeThreadProjectionFixture>,
}));
state.thread = baseThread;
state.projection = makeThreadProjectionFixture();
const composer = vi.hoisted(() => ({
  props: null as unknown as {
    readonly bannerItems: ReadonlyArray<{
      readonly id: string;
      readonly title?: ReactNode;
      readonly description?: ReactNode;
      readonly content?: ReactNode;
    }>;
  },
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => ({ shell: state.thread, detailRef: null }),
  useSteadyThreadShell: () => state.thread,
  useThreadProjection: () => ({ projection: state.projection }),
  useThreadStatus: () => state.threadStatus,
}));
vi.mock("../state/environments", async (load) => ({
  ...(await load<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    isReady: true,
    environments: [
      {
        environmentId: baseThread.environmentId,
        label: "This Mac",
        entry: { enabled: true },
        connection: {
          phase: state.phase,
          checking: state.checking || undefined,
          resting: false,
          error: null,
        },
        serverConfig: null,
      },
    ],
  }),
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
// jsdom has no viewport for the virtual list. Draw its actual timeline rows.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data: ReadonlyArray<{ id: string }>;
    renderItem: (row: { item: unknown; index: number }) => ReactNode;
  }) => data.map((item, index) => <div key={item.id}>{renderItem({ item, index })}</div>),
}));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: typeof composer.props) => {
    composer.props = props;
    return (
      <div data-testid="composer-banners">
        {props.bannerItems.map((item) => (
          <div key={item.id}>
            {item.title ?? item.content}
            {item.description}
          </div>
        ))}
      </div>
    );
  },
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  state.phase = "connected";
  state.checking = false;
  state.threadStatus = "live";
  state.thread = baseThread;
  state.projection = makeThreadProjectionFixture();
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
});
afterEach(async () => {
  await act(async () => root.unmount());
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  host.remove();
  vi.unstubAllGlobals();
});

async function render(phase: string, checking = false) {
  Object.assign(state, { phase, checking });
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView
          routeKind="server"
          environmentId={baseThread.environmentId}
          threadId={baseThread.id}
        />
      </RouterContextProvider>,
    ),
  );
  return host.querySelector('[data-testid="composer-banners"]')?.textContent ?? "";
}

it("stops showing a running turn's clock and Thinking while its computer is away", async () => {
  const { thread } = state.projection;
  state.thread = makeThreadFixture();
  state.projection = {
    ...state.projection,
    runs: [
      {
        id: RunId.make("working"),
        threadId: thread.id,
        ordinal: 1,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("prompt"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: thread.createdAt,
        startedAt: thread.createdAt,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
  };
  await render("connected");
  expect(host.textContent).toContain("Working for");
  expect(host.textContent).toContain("Thinking");
  // A drop that mends at once moves nothing on the page.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await render("connected", true);
    expect(host.textContent).toContain("Working for");
    await render("reconnecting");
    expect(host.textContent).toContain("Working for");
    await act(async () => vi.advanceTimersByTime(ENVIRONMENT_RECONNECT_WARNING_GRACE_MS));
  } finally {
    vi.useRealTimers();
  }
  expect(host.textContent).not.toMatch(/Working for|Thinking|Done/);
  expect(host.textContent).not.toContain("Send a message to start");
  await render("connected");
  expect(host.textContent).toContain("Working for");
  await render("offline");
  expect(host.textContent).not.toMatch(/Working for|Thinking|Done/);
  await render("connected");
  expect(host.textContent).toContain("Working for");
  expect(host.textContent).toContain("Thinking");
});

it("hides cached running background work while its computer is away or being checked", async () => {
  expect(await render("connected")).toContain("2 subagents running");
  expect(await render("connected", true)).not.toContain("2 subagents running");
  expect(await render("reconnecting")).not.toContain("2 subagents running");
  expect(await render("connected")).toContain("2 subagents running");
});

it("keeps the right subagent link when another window hides names during work", async () => {
  const childThreadId = ThreadId.make("child-review");
  state.thread = makeThreadFixture({
    pendingBackgroundTasks: [
      { kind: "subagent", taskId: "review", childThreadId, description: "Orchard review" },
      { kind: "subagent", taskId: "tests", description: "Orchard tests" },
    ],
  });
  expect(await render("connected")).toContain("Orchard review");
  const toggle = (screenRecordingPrivacy: boolean) =>
    act(async () => receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy } }));
  await toggle(true);
  expect(host.textContent).not.toContain("Orchard");
  expect(host.querySelector('[aria-label*="Orchard"]')).toBeNull();
  expect(await render("reconnecting")).not.toContain("2 subagents running");
  expect(await render("connected")).toContain("2 subagents running");
  const alias = privacyLabel(true, "Chat", childThreadId, "");
  const link = host.querySelector<HTMLButtonElement>(`[aria-label="Open subagent ${alias}"]`);
  expect(link?.textContent).toBe(alias);
  await act(async () => link!.click());
  expect(router.history.location.pathname).toBe(`/${baseThread.environmentId}/${childThreadId}`);
  await toggle(false);
  expect(host.textContent).toContain("Orchard tests");
});

it("hides cached live progress while its computer is away or being checked", async () => {
  state.thread = makeThreadFixture({
    pendingBackgroundTasks: [],
    source: {
      ...baseThread.source,
      liveProgress: {
        source: "report",
        startedAt: Date.now(),
        reportedAt: Date.now(),
        stages: [{ title: "Running checks", status: "active" }],
        updates: [],
        percent: 50,
      },
    },
  });
  expect(await render("connected")).toContain("Running checks");
  expect(await render("connected", true)).not.toContain("Running checks");
  expect(await render("reconnecting")).not.toContain("Running checks");
  expect(await render("connected")).toContain("Running checks");
});

it("does not revive finished subagents from a stale projection while the chat catches up after reconnect", async () => {
  const baseProjection = makeThreadProjectionFixture();
  const staleRun = {
    id: "run-1" as never,
    threadId: baseThread.id,
    ordinal: 1,
    status: "completed" as const,
    providerInstanceId: baseThread.modelSelection.instanceId,
    modelSelection: baseThread.modelSelection,
    runtimeMode: baseThread.runtimeMode,
    interactionMode: baseThread.interactionMode,
    requestedAt: baseProjection.thread.createdAt,
    startedAt: baseProjection.thread.createdAt,
    completedAt: baseProjection.thread.createdAt,
    latestAttemptId: null,
    latestError: null,
  };
  state.projection = {
    ...baseProjection,
    runs: [staleRun as never],
    turnItems: [
      {
        id: "item-sub-1" as never,
        threadId: baseThread.id,
        runId: staleRun.id,
        attemptId: null,
        nodeId: "node-1" as never,
        ordinal: 1,
        type: "subagent",
        status: "running",
        title: "Old review",
        agentName: "Old review",
        childThreadId: "child-1" as never,
        createdAt: baseProjection.thread.createdAt,
        updatedAt: baseProjection.thread.createdAt,
        completedAt: null,
      } as never,
    ],
  };
  // Fresh shell after reconnect says nothing is still running, while the projection is still syncing.
  state.thread = makeThreadFixture({ pendingBackgroundTasks: [] });
  state.threadStatus = "synchronizing";
  expect(await render("connected")).not.toContain("subagent");
});
