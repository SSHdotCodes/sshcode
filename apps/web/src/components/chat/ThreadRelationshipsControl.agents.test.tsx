import { act, cloneElement, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import {
  EnvironmentId,
  ThreadId,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type OrchestrationV2ContextTransfer,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  hidden: false,
  projection: null as unknown,
  navigate: vi.fn(),
  pathname: "/",
  shells: [] as unknown[],
  asking: [] as unknown[],
  removed: new Set<string>(),
  computer: null as {
    label: string;
    environmentId?: string;
    connection?: { phase: string };
  } | null,
  projects: [] as unknown[],
  configs: new Map<string, unknown>(),
  showTooltips: false,
  command: vi.fn().mockResolvedValue({ _tag: "Success" }),
  workflowCommand: vi.fn().mockResolvedValue({ _tag: "Success" }),
  toast: vi.fn(),
  readFamily: vi.fn(),
  olderFinishedIds: [] as ThreadId[],
  remoteFinishedIds: [] as ThreadId[],
  deleted: new Set<string>(),
  remoteDeletedKeys: new Set<string>(),
  finishedRecords: [] as unknown[],
  olderRead: { _tag: "Initial", waiting: true } as unknown,
  mayChangeChat: false,
}));

vi.mock("~/hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    ...(await import("~/test/namesShown")),
    usePrivacyLabel: () => privacyLabel.bind(null, state.hidden),
    usePrivacyMode: () => state.hidden,
  };
});
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useRouter: () => ({
    get state() {
      return { location: { pathname: state.pathname, state: { __TSR_key: state.pathname } } };
    },
    navigate: state.navigate,
  }),
}));
vi.mock("../../state/threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/threads")>()),
  useThreadFamily: (environmentId: EnvironmentId, threadId: ThreadId | null, part = "all") => {
    if (threadId !== null) state.readFamily(environmentId, threadId, part);
  },
  useOlderFinishedIds: () => state.olderFinishedIds,
  useRemoteFinishedIds: () => state.remoteFinishedIds,
  useDeletedFinishedIds: () => state.deleted,
  useLiveDeletedThreadKeys: () => state.remoteDeletedKeys,
  useFinishedSubagents: (ref: unknown) => ({
    subagents: ref === null ? [] : state.finishedRecords,
    read: ref === null ? "pending" : "settled",
    readAgain: () => {},
  }),
  useThreadFamilyResult: () => state.olderRead,
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => state.mayChangeChat,
}));
vi.mock("../../state/entities", () => ({
  useThreadProjectionPart: (_ref: unknown, select: (projection: unknown) => unknown) =>
    state.projection === null ? null : select(state.projection),
  useThreadShells: () => state.shells,
  useChildThreadInputs: () => state.asking,
  useThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    state.shells.find(
      (shell) =>
        (shell as { environmentId: string }).environmentId === ref?.environmentId &&
        (shell as { source: { id: string } }).source.id === ref?.threadId,
    ) ?? null,
  readThreadShell: (ref: { environmentId: string; threadId: string } | null) =>
    state.shells.find(
      (shell) =>
        (shell as { environmentId: string }).environmentId === ref?.environmentId &&
        (shell as { source: { id: string } }).source.id === ref?.threadId,
    ) ?? null,
  useProject: (ref: { environmentId: string; projectId: string } | null) =>
    state.projects.find((entry) => {
      const project = entry as { environmentId: string; id: string };
      return project.environmentId === ref?.environmentId && project.id === ref.projectId;
    }) ?? null,
  useProjects: () => state.projects,
  useServerConfigs: () => state.configs,
}));
vi.mock("../../state/relatedThreadShells", () => ({
  useRelatedThreadShells: () => state.shells,
}));
vi.mock("../../state/subagentStart", () => ({
  rememberSubagentLead: () => {},
  useRemovedSubagents: () => ({ removed: state.removed, remove: () => {} }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: (id: string | null) => (id === null ? null : state.computer),
  useEnvironmentIds: () => (state.computer ? [state.computer.environmentId] : []),
  useConnectedEnvironmentIds: () =>
    state.computer?.connection?.phase === "connected" ? [state.computer.environmentId] : [],
}));
vi.mock("../../lib/archivedThreadsState", () => ({
  useArchivedThreadSnapshots: () => ({ snapshots: [] }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { label: string }) =>
    command.label === "environment-data:orchestration:stop-workflow"
      ? state.workflowCommand
      : state.command,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: state.toast },
  stackedThreadToast: (toast: unknown) => toast,
}));
vi.mock("../../state/orchestration", async () => {
  const { Atom } = await import("effect/reactivity");
  const granted = Atom.make(true);
  return {
    orchestrationEnvironment: {
      stopWorkflow: {
        label: "environment-data:orchestration:stop-workflow",
        permissionAtom: () => granted,
      },
      subagentTakeoverSources: {
        label: "environment-data:orchestration:subagent-takeover-sources",
        permissionAtom: () => granted,
      },
      takeOverSubagents: {
        label: "environment-data:orchestration:take-over-subagents",
        permissionAtom: () => granted,
      },
    },
  };
});
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
  TooltipPopup: ({ children }: { children: ReactNode }) => (state.showTooltips ? children : null),
}));

import { Menu } from "../ui/menu";
import { NewSubagentControl } from "./NewSubagentControl";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { useThreadDetailsFolds } from "./threadDetailsFolds";
import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  registerConfirmDialogHost,
  resetConfirmDialogForTests,
  respondToConfirmDialog,
} from "../../confirmDialog";

let renderer: ReactTestRenderer;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  // The finished subagents fold is remembered across chats; each test starts with it closed.
  useThreadDetailsFolds.setState({ open: {} });
  vi.unstubAllGlobals();
  state.shells = [];
  state.asking = [];
  state.computer = null;
  state.projects = [];
  state.configs.clear();
  state.hidden = false;
  state.showTooltips = false;
  state.navigate.mockClear();
  state.pathname = "/";
  state.command.mockClear();
  state.workflowCommand.mockReset().mockResolvedValue({ _tag: "Success" });
  state.toast.mockClear();
  state.projection = null;
  state.readFamily.mockReset();
  state.olderFinishedIds = [];
  state.remoteFinishedIds = [];
  state.deleted = new Set();
  state.remoteDeletedKeys = new Set();
  state.finishedRecords = [];
});

/** What a row says: its words alone, also when they sit in a span that shortens them. */
const ownText = (node: ReactTestInstance) =>
  node.children
    .flatMap((child) =>
      typeof child === "string" ? child : child.type === "span" ? child.children : [],
    )
    .filter((child) => typeof child === "string")
    .join("");

it("stops the entire native workflow through its parent without changing state before acknowledgement", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const coordinator = {
    id: "workflow",
    origin: "provider_native",
    driver: "claudeAgent",
    providerInstanceId: "claude-work",
    childThreadId: "workflow-chat",
    title: "Checkout review",
    status: "running",
    startedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
    workflow: {
      name: "Checkout review",
      phases: [{ index: 0, title: "Inspect" }],
      agents: [{ index: 0, label: "Checker", state: "running", phaseIndex: 0 }],
    },
  };
  state.projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      coordinator,
      {
        ...coordinator,
        id: "worker",
        childThreadId: "worker-chat",
        origin: "app_owned",
        title: "Worker",
        workflow: undefined,
      },
    ],
  };
  state.shells = [
    {
      environmentId: "remote",
      source: {
        id: "workflow-chat",
        title: "Coordinator chat",
        lineage: { parentThreadId: "parent", relationshipToParent: "subagent" },
        activityRunStatus: "waiting",
      },
    },
  ];
  await act(async () => {
    renderer = create(
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("remote")}
        threadId={ThreadId.make("parent")}
      />,
    );
  });
  await act(async () =>
    renderer.root.findByProps({ "aria-label": "Expand Checkout review" }).props.onClick(),
  );
  const stopButton = () =>
    renderer.root.findByProps({ "aria-label": "Stop workflow Checkout review" });
  expect(
    renderer.root.findAll(
      (node) => node.type === "button" && String(node.props["aria-label"]).startsWith("Stop "),
    ),
  ).toHaveLength(2);
  let acknowledge!: (result: { _tag: string }) => void;
  state.workflowCommand.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acknowledge = resolve;
      }),
  );
  await act(async () => {
    stopButton().props.onClick();
  });
  expect(state.workflowCommand).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: { threadId: "parent", subagentId: "workflow" },
  });
  expect(state.command).not.toHaveBeenCalled();
  expect(state.navigate).not.toHaveBeenCalled();
  expect(stopButton().props.disabled).toBe(true);
  expect(renderer.root.findByProps({ "aria-label": "Stop subagent Worker" }).props.disabled).toBe(
    true,
  );
  expect(renderer.root.findByProps({ "aria-label": "Open Checker chat" })).toBeDefined();
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 2 running"]);
  await act(async () => {
    acknowledge({ _tag: "Success" });
  });
  expect(stopButton().props.disabled).toBe(false);
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 2 running"]);
  state.workflowCommand.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("The workflow already ended."))),
  );
  await act(async () => {
    stopButton().props.onClick();
  });
  expect(state.toast.mock.calls).toMatchObject([
    [{ title: "Could not stop workflow", description: "The workflow already ended." }],
  ]);
  expect(stopButton().props.disabled).toBe(false);
  expect(state.command).not.toHaveBeenCalled();
  expect(state.navigate).not.toHaveBeenCalled();
  state.hidden = true;
  await act(async () =>
    renderer.update(
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("remote")}
        threadId={ThreadId.make("parent")}
      />,
    ),
  );
  const buttons = renderer.root
    .findAll((node) => node.type === "button")
    .map((button) => button.props["aria-label"])
    .join(" ");
  expect(buttons).not.toMatch(/Checkout review|Inspect|Checker/);
  expect(buttons).toContain("Stop workflow ");
});

it.each(["desk", "hill"])(
  "reports loss of the subagent's computer %s instead of a running clock",
  async (id) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const subagent = (id: string, change: object = {}) => ({
      id,
      origin: "app_owned",
      driver: "codex",
      providerInstanceId: "codex",
      childThreadId: `${id}-chat`,
      title: id,
      status: "running",
      progress: `${id} writes a test.`,
      startedAt: DateTime.makeUnsafe(Date.now() - 65_000),
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(Date.now()),
      ...change,
    });
    state.projection = {
      thread: { id: "parent", lineage: { relationshipToParent: null } },
      runs: [],
      providerThreads: [],
      providerSessions: [],
      contextTransfers: [],
      subagents: [subagent("Far", id === "desk" ? {} : { remote: { environmentId: id } })],
    };
    const lines = async (phase: string) => {
      state.computer = { environmentId: id, label: id, connection: { phase } };
      await act(async () => renderer?.unmount());
      await act(async () => {
        renderer = create(
          <ThreadRelationshipsPanel
            environmentId={EnvironmentId.make("desk")}
            threadId={ThreadId.make("parent")}
          />,
        );
      });
      return JSON.stringify(renderer.toJSON());
    };
    expect(await lines("connected")).toContain("Far writes a test.");
    const away = await lines("offline");
    expect(away).toContain('"Offline"');
    expect(away).not.toContain("Far writes a test.");
    expect(away).toContain("Subagents · 1 unreachable");
    expect(await lines("connected")).toContain("Subagents · 1 running");
  },
);

it.each([
  ["claudeAgent", "provider_native", "completed"],
  ["claudeAgent", "provider_native", "failed"],
  ["claudeAgent", "provider_native", "interrupted"],
  ["claudeAgent", "provider_native", "waiting"],
  ["codex", "provider_native", "running"],
  ["claudeAgent", "app_owned", "running"],
])("does not offer workflow stop for %s %s %s", async (driver, origin, status) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      {
        id: "workflow",
        driver,
        origin,
        status,
        providerInstanceId: "claude-work",
        childThreadId: "workflow-chat",
        title: "Checkout review",
        startedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
        workflow: { name: "Checkout review", phases: [], agents: [] },
      },
    ],
  };
  await act(async () => {
    renderer = create(
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("remote")}
        threadId={ThreadId.make("parent")}
      />,
    );
  });
  const previousAgents = renderer.root.findAll(
    (node) =>
      node.type === "button" && node.props["aria-expanded"] === false && !node.props["aria-label"],
  );
  if (previousAgents.length > 0) await act(async () => previousAgents[0]!.props.onClick());
  expect(renderer.root.findByProps({ "aria-label": "Expand Checkout review" })).toBeDefined();
  expect(
    renderer.root.findAllByProps({ "aria-label": "Stop workflow Checkout review" }),
  ).toHaveLength(0);
  expect(state.workflowCommand).not.toHaveBeenCalled();
});

it("opens the correct chat for every workflow phase and unphased member", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.showTooltips = true;
  state.configs.set("remote", {
    providers: [
      {
        instanceId: "claude-personal",
        driver: "claudeAgent",
        displayName: "Personal account",
        models: [],
      },
      {
        instanceId: "claude-work",
        driver: "claudeAgent",
        displayName: "Work account",
        models: [{ slug: "claude-sonnet-4-6", name: "Sonnet" }],
      },
    ],
  });
  const phases = ["Inspect", "Improve", "Verify"].map((title, index) => ({ index, title }));
  const agents = Array.from({ length: 7 }, (_, index) => ({
    index,
    label: `Member ${index}`,
    state:
      index === 2 ? "cancelled" : index === 4 ? "failed" : index === 5 ? "running" : "completed",
    ...(index < 6 ? { phaseIndex: Math.floor(index / 2) } : {}),
    childThreadId: `member-chat-${index}`,
    model: "claude-sonnet-4-6",
    result: `Result ${index}`,
    totalTokens: 1200,
    // Staggered starts, so a phase spans longer than either member's own run.
    startedAt: 1_700_000_000_000 + index * 1000,
    durationMs: 5000,
  }));
  const project = (members: typeof agents) => ({
    thread: { id: "parent", lineage: { relationshipToParent: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      {
        id: "workflow",
        driver: "claudeAgent",
        providerInstanceId: "claude-work",
        childThreadId: "workflow-chat",
        title: "Checkout review",
        status: "running",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
        workflow: { name: "Checkout review", phases, agents: members },
      },
    ],
  });
  state.projection = project(agents);
  // Matching IDs from another environment cannot make these chats available.
  const memberShells = agents.map((agent) => ({
    id: agent.childThreadId,
    title: agent.label,
    lineage: { parentThreadId: "workflow-chat", relationshipToParent: "subagent" },
    status: "completed",
    activityRunStatus: null,
  }));
  state.shells = memberShells.map((source) => ({ environmentId: "other", source }));
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={EnvironmentId.make("remote")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => {
    renderer = create(panel);
  });
  await act(async () =>
    renderer.root.findByProps({ "aria-label": "Expand Checkout review" }).props.onClick(),
  );
  const memberButtons = () =>
    renderer.root.findAll(
      (node) =>
        node.type === "button" && String(node.props["aria-label"]).startsWith("Open Member"),
    );
  const phaseButtons = () =>
    renderer.root.findAll(
      (node) =>
        node.type === "button" &&
        typeof node.props["aria-expanded"] === "boolean" &&
        String(node.props["aria-label"]).includes(" phase, "),
    );
  // Only the running phase starts open, beside the unphased member.
  expect(memberButtons()).toHaveLength(3);
  expect(phaseButtons()).toHaveLength(3);
  expect(renderer.root.findByProps({ "aria-label": "Expand Inspect phase, done" })).toBeDefined();
  expect(
    renderer.root.findByProps({ "aria-label": "Expand Improve phase, stopped" }),
  ).toBeDefined();
  expect(
    renderer.root.findByProps({ "aria-label": "Collapse Verify phase, running" }),
  ).toBeDefined();
  for (const phase of phaseButtons().slice(0, 2)) await act(async () => phase.props.onClick());
  expect(memberButtons()).toHaveLength(7);
  for (const button of memberButtons()) {
    expect(button.props.disabled).toBe(true);
    await act(async () => button.props.onClick());
  }
  expect(state.navigate).not.toHaveBeenCalled();
  // The coordinator roster arrives before the member thread shells.
  state.shells = memberShells.map((source) => ({ environmentId: "remote", source }));
  await act(async () => renderer.update(cloneElement(panel)));
  for (const button of memberButtons()) expect(button.props.disabled).toBe(false);
  for (const agent of agents) {
    await act(async () =>
      renderer.root.findByProps({ "aria-label": `Open ${agent.label} chat` }).props.onClick(),
    );
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "remote", threadId: agent.childThreadId },
    });
  }
  const rendered = JSON.stringify(renderer.toJSON());
  expect(rendered.match(/Sonnet · Work account/g)).toHaveLength(7);
  expect(rendered).not.toContain("Personal account");
  for (const phase of phases) expect(rendered).toContain(phase.title);
  // The closed row leaves phase progress to the tree.
  expect(rendered).not.toContain(" phases");
  expect(rendered).toContain('"1","/","2"," ","subagents"');
  expect(rendered).toContain("Running");
  // The phase holding the running member reports itself as the active one.
  expect(rendered).toContain("running");
  expect(rendered).toContain("done");
  expect(rendered).toContain("stopped");
  // Members 0 and 1 start a second apart and run 5s each, so Inspect took 6s.
  expect(rendered).toContain('"6s"');
  for (const phase of phaseButtons()) {
    const label = String(phase.props["aria-label"]).slice("Collapse ".length);
    await act(async () => phase.props.onClick());
    expect(memberButtons()).toHaveLength(5);
    await act(async () =>
      renderer.root.findByProps({ "aria-label": `Expand ${label}` }).props.onClick(),
    );
    expect(memberButtons()).toHaveLength(7);
  }
  // A phase the user closed stays closed once it starts running, and stays
  // closed after it settles.
  await act(async () => phaseButtons()[0]!.props.onClick());
  expect(memberButtons()).toHaveLength(5);
  const restarted = agents.map((agent) =>
    agent.index === 0 ? { ...agent, state: "running" } : agent,
  );
  state.projection = project(restarted);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(memberButtons()).toHaveLength(5);
  state.projection = project(agents);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(memberButtons()).toHaveLength(5);
  await act(async () =>
    renderer.root.findByProps({ "aria-label": "Collapse Checkout review" }).props.onClick(),
  );
  expect(memberButtons()).toHaveLength(0);
  expect(state.navigate).toHaveBeenCalledTimes(7);
});

it("groups and counts a workflow by its run status instead of its coordinator chat", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.showTooltips = true;
  const coordinator = {
    id: "workflow",
    driver: "claudeAgent",
    providerInstanceId: "claudeAgent",
    childThreadId: "workflow-chat",
    title: "Checkout review",
    status: "running",
    startedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
    progress: "Inspecting the checkout workflow",
    result: "Workflow checks complete",
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
    workflow: {
      name: "Checkout review",
      phases: [{ index: 0, title: "Inspect" }],
      agents: [{ index: 0, label: "Checker", state: "running", phaseIndex: 0 }],
    },
  };
  const projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null } },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [coordinator],
  };
  const child = {
    id: "workflow-chat",
    title: "Coordinator chat",
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent" },
    status: "completed",
    activityRunStatus: null,
  };
  state.projection = projection;
  state.shells = [{ environmentId: "test", source: child }];
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => {
    renderer = create(panel);
  });
  const text = () =>
    renderer.root
      .findAll((node) => typeof node.type === "string")
      .flatMap((node) => node.children.filter((child) => typeof child === "string"))
      .join("");
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 1 running"]);
  await act(async () =>
    renderer.root.findByProps({ "aria-label": "Expand Checkout review" }).props.onClick(),
  );
  expect(renderer.root.findByProps({ "aria-label": "Open Checker chat" })).toBeDefined();
  state.shells = [{ environmentId: "test", source: { ...child, activityRunStatus: "waiting" } }];
  await act(async () => renderer.update(cloneElement(panel)));
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 1 running"]);
  expect(text()).toContain("Inspecting the checkout workflow");
  state.projection = {
    ...projection,
    subagents: [
      {
        ...coordinator,
        status: "completed",
        completedAt: DateTime.makeUnsafe("2026-09-21T12:10:00Z"),
      },
    ],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents"]);
  expect(text()).toContain("Finished");
  expect(renderer.root.findAllByProps({ "aria-label": "Open Checker chat" })).toHaveLength(0);
  expect(renderer.root.findByProps({ "aria-label": "Expand Checkout review" })).toBeDefined();
  expect(text()).toContain("Workflow checks complete");
});

it.each([
  { driver: "codex", origin: "app_owned", runId: null, canStop: true },
  { driver: "claudeAgent", origin: "app_owned", runId: null, canStop: true },
  { driver: "claudeAgent", origin: "provider_native", runId: "run-1", canStop: true },
  { driver: "claudeAgent", origin: "provider_native", runId: null, canStop: false },
])(
  "offers individual Stop for supported $origin $driver subagents with run $runId",
  async ({ driver, origin, runId, canStop }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const parent = {
      id: "parent",
      lineage: { relationshipToParent: null },
      activeProviderThreadId: null,
    };
    const child = {
      id: "child",
      title: "Worker",
      lineage: { parentThreadId: "parent", relationshipToParent: "subagent" },
    };
    const agent = {
      id: "agent",
      childThreadId: "child",
      origin,
      threadId: "parent",
      runId,
      nativeTaskRef: { driver, nativeId: "claude-task", strength: "strong" },
      driver,
      providerInstanceId: "codex",
      title: "Worker",
      prompt: "Check the change",
      model: "gpt-5.4",
      status: "running",
      progress: null,
      result: null,
      startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    };
    state.shells = [{ environmentId: "test", source: child }];
    const projection = {
      thread: parent,
      runs: [],
      providerThreads: [],
      providerSessions: [],
      contextTransfers: [],
      subagents: [agent],
    };
    state.projection = projection;
    const panel = (
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("parent")}
      />
    );
    await act(async () => {
      renderer = create(panel);
    });
    if (!canStop) {
      expect(renderer.root.findAllByProps({ "aria-label": "Stop subagent Worker" })).toHaveLength(
        0,
      );
      return;
    }
    const stopButton = () => renderer.root.findByProps({ "aria-label": "Stop subagent Worker" });
    await act(async () => stopButton().props.onClick());
    expect(state.command).toHaveBeenCalledWith({
      environmentId: "test",
      input:
        origin === "provider_native"
          ? { threadId: "parent", subagentId: "agent" }
          : { threadId: "child" },
    });
    expect(state.navigate).not.toHaveBeenCalled();

    for (const status of ["starting", "running", "waiting"] as const) {
      state.command.mockClear();
      state.shells = [
        {
          environmentId: "test",
          source: {
            ...child,
            activityRunStatus: status,
            activityRunStartedAt: DateTime.makeUnsafe("2026-09-16T12:05:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-09-16T12:05:00Z"),
          },
        },
      ];
      state.projection = {
        ...projection,
        subagents: [{ ...agent, origin: "provider_native", status: "completed" }],
      };
      await act(async () => renderer.update(cloneElement(panel)));
      expect(renderer.root.findAllByProps({ "aria-label": "Stop subagent Worker" })).toHaveLength(
        0,
      );
      state.projection = { ...projection, subagents: [{ ...agent, status: "completed" }] };
      await act(async () => renderer.update(cloneElement(panel)));
      if (origin === "provider_native") {
        expect(renderer.root.findAllByProps({ "aria-label": "Stop subagent Worker" })).toHaveLength(
          0,
        );
        continue;
      }
      await act(async () => stopButton().props.onClick());
      expect(state.command).toHaveBeenCalledTimes(1);
      expect(state.command).toHaveBeenLastCalledWith({
        environmentId: "test",
        input: { threadId: "child" },
      });
    }
    state.shells = [{ environmentId: "test", source: child }];
    for (const status of ["completed", "failed", "interrupted"]) {
      state.projection = { ...projection, subagents: [{ ...agent, status }] };
      await act(async () => renderer.update(cloneElement(panel)));
      expect(renderer.root.findAllByProps({ "aria-label": "Stop subagent Worker" })).toHaveLength(
        0,
      );
    }
    state.projection = { ...projection, subagents: [{ ...agent, startedAt: null }] };
    await act(async () => renderer.update(cloneElement(panel)));
    expect(renderer.root.findAllByProps({ "aria-label": "Stop subagent Worker" })).toHaveLength(0);
    state.projection = {
      ...projection,
      subagents: [{ ...agent, origin: "provider_native", driver: "codex" }],
    };
    await act(async () => renderer.update(cloneElement(panel)));
    expect(renderer.root.findAllByProps({ "aria-label": "Stop subagent Worker" })).toHaveLength(0);
  },
);

it("counts pending, running, and waiting subagents in the active header", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const baseAgent = {
    driver: "codex",
    providerInstanceId: "codex",
    title: "Worker",
    prompt: "Check the change",
    model: "gpt-5.4",
    progress: null,
    result: null,
    startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
  };
  state.projection = {
    thread: {
      id: "parent",
      lineage: { relationshipToParent: null },
      activeProviderThreadId: null,
    },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: (["pending", "running", "waiting"] as const).map((status, index) => ({
      ...baseAgent,
      id: `agent-${status}`,
      childThreadId: `child-${status}`,
      title: `Worker ${index}`,
      status,
    })),
  };

  await act(async () => {
    renderer = create(
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("parent")}
      />,
    );
  });

  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 3 running"]);
});

it("counts a subagent waiting for its plan's limit as paused, not running", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const usageLimitPause = { resetAt: "2026-09-16T17:00:00.000Z", planName: "Claude" };
  const agent = (id: string, more: object = {}) => ({
    id: `agent-${id}`,
    childThreadId: `child-${id}`,
    driver: "claudeAgent",
    providerInstanceId: "claudeAgent",
    title: `Worker ${id}`,
    prompt: "Check the change",
    model: "claude-opus-5",
    status: "running",
    progress: null,
    result: null,
    startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    ...more,
  });
  state.projection = {
    thread: {
      id: "parent",
      lineage: { relationshipToParent: null },
      activeProviderThreadId: null,
    },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [agent("a"), agent("b", { usageLimitPause }), agent("c", { usageLimitPause })],
  };

  await act(async () => {
    renderer = create(
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("parent")}
      />,
    );
  });

  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 1 running · 2 paused"]);
});

it("shows the matching child agent details and refreshes them when the agent settles", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const agent = {
    id: "agent-1",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: "child-1",
    title: "Checker",
    prompt: "Check the change",
    model: "gpt-5.4",
    status: "running",
    progress: "Running checks",
    result: null,
    startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
  };
  const projection = {
    thread: {
      id: "parent",
      lineage: { relationshipToParent: null },
      activeProviderThreadId: null,
    },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      { ...agent, id: "unlinked", childThreadId: null, title: "Unlinked agent" },
      agent,
      { ...agent, id: "agent-2", childThreadId: "child-2", title: "Worker", model: "gpt-5.3" },
    ],
  };
  state.projection = projection;
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => {
    renderer = create(panel);
  });
  const text = () =>
    renderer.root
      .findAll((node) => typeof node.type === "string")
      .flatMap((node) => node.children.filter((child) => typeof child === "string"))
      .join(" ")
      .replace(/\s+/g, " ");
  expect(text()).toContain("Checker");
  expect(text()).toContain("Subagents · 3 running");
  expect(text()).toContain("Running checks");
  expect(text()).not.toContain("tok");
  expect(text()).not.toContain("Unlinked agent");

  state.projection = {
    ...projection,
    subagents: [
      {
        ...agent,
        status: "completed",
        progress: undefined,
        result: "## Result\n\nAll checks passed. Nothing is left.",
        completedAt: DateTime.makeUnsafe("2026-09-16T12:02:15Z"),
      },
    ],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents"]);
  // A finished subagent keeps its row, with what came of it.
  expect(text()).toContain("Finished");
  expect(text()).toContain("Checker");
  expect(text()).toContain("All checks passed. Nothing is left.");
  expect(text()).not.toContain("Running checks");

  state.projection = {
    ...projection,
    subagents: Array.from({ length: 8 }, (_, index) => ({
      ...agent,
      id: `running-agent-${index}`,
      childThreadId: `running-child-${index}`,
    })),
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("Subagents · 8 running");

  state.projection = {
    ...projection,
    subagents: Array.from({ length: 60 }, (_, index) => ({
      ...agent,
      id: `old-agent-${index}`,
      childThreadId: `old-child-${index}`,
      status: index === 7 ? "failed" : index === 8 ? "interrupted" : "completed",
      title: `Old job ${index}`,
      result: index === 7 ? "Earlier build failed" : "Done",
      completedAt: DateTime.makeUnsafe(Date.parse("2026-09-16T12:00:00Z") + index * 60_000),
    })),
  };
  await act(async () => renderer.update(cloneElement(panel)));
  // The newest three show; the rest wait behind one row.
  const rows = () => renderer.root.findAllByProps({ "data-subagent-row": true }).length;
  const button = (label: RegExp) =>
    renderer.root.findAllByType("button").find((node) => label.test(ownText(node)))!;
  expect(text()).toContain("Old job 59");
  expect(text()).not.toContain("Old job 7 ");
  expect(rows()).toBe(3);
  await act(async () => button(/^All 60 · 1 failed · 1 stopped$/u).props.onClick());
  // Only the rows near the viewport are drawn.
  expect(rows()).toBeGreaterThan(10);
  expect(rows()).toBeLessThan(30);
  // The second click on All finished lands on a row in the expanded list.
  const newlyVisible = renderer.root.findAllByProps({ "data-subagent-row": true })[4]!;
  const open = newlyVisible.findAllByType("button")[0]!;
  state.navigate.mockClear();
  await act(async () => open.props.onClick({ detail: 2 }));
  expect(state.navigate).not.toHaveBeenCalled();
  await act(async () => open.props.onClick({ detail: 1 }));
  expect(state.navigate).toHaveBeenCalledOnce();
  const find = async (query: string) =>
    act(async () =>
      renderer.root
        .findByProps({ "aria-label": "Find a finished subagent", type: "search" })
        .props.onChange({ currentTarget: { value: query } }),
    );
  await find("JOB 58");
  expect(rows()).toBe(1);
  expect(text()).toContain("Old job 58");
  state.hidden = true;
  await act(async () => renderer.update(cloneElement(panel)));
  expect(rows()).toBe(0);
  const alias = privacyLabel(true, "Chat", "old-child-58", "Old job 58");
  await find(alias);
  expect(rows()).toBe(1);
  expect(text()).toContain(alias);
  state.hidden = false;
  await act(async () => renderer.update(cloneElement(panel)));
  await find("failed");
  expect(rows()).toBe(1);
  expect(text()).toContain("Old job 7");
  expect(text()).toContain("Earlier build failed");
  await find("no such job");
  expect(text()).toContain("No subagent by that name.");
  await act(async () => button(/Show less/u).props.onClick());
  expect(rows()).toBe(3);

  state.projection = {
    ...projection,
    subagents: [{ ...agent, childThreadId: null }],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("Subagents · 1 running");
});

it("leads with subagents that need an answer and holds every row still under the pointer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const job = (name: string, minute: number, extra: object = {}) => ({
    id: `task-${name}`,
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: name,
    title: name,
    prompt: "",
    model: null,
    status: "running",
    progress: null,
    result: null,
    startedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 23, 8, minute)),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 23, 8, minute)),
    ...extra,
  });
  const projection = (subagents: ReadonlyArray<object>) => ({
    thread: { id: "parent", lineage: { relationshipToParent: null }, activeProviderThreadId: null },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents,
  });
  state.projection = projection([job("first", 1), job("second", 2), job("asks", 3)]);
  state.asking = [
    {
      id: "asks",
      title: "asks",
      hasPendingApprovals: false,
      lineage: { parentThreadId: "parent" },
    },
  ];
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => {
    renderer = create(panel);
  });
  const names = () =>
    renderer.root
      .findAllByProps({ "data-subagent-row": true })
      .map(
        (row) =>
          row.findAllByType("span").find((span) => typeof span.children[0] === "string")!
            .children[0],
      );
  expect(names()).toEqual(["asks", "first", "second"]);
  expect(renderer.root.findByType("h3").children).toEqual(["Subagents · 1 needs you · 2 running"]);
  expect(JSON.stringify(renderer.toJSON())).toContain("Needs your answer");

  const list = renderer.root.findAll((node) => node.props.onPointerLeave !== undefined)[0]!;
  await act(async () => list.props.onPointerEnter());
  state.asking = [];
  const finished = job("first", 1, {
    status: "completed",
    result: "It works.",
    completedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 23, 8, 9)),
  });
  state.projection = projection([finished, job("second", 2), job("asks", 3), job("new", 4)]);
  await act(async () => renderer.update(cloneElement(panel)));
  // The answered one, the finished one and the new one all wait for the pointer to leave.
  expect(names()).toEqual(["asks", "first", "second", "new"]);
  expect(JSON.stringify(renderer.toJSON())).toContain("It works.");
  await act(async () => list.props.onPointerLeave());
  expect(names()).toEqual(["second", "asks", "new", "first"]);
});

it("shows readable models and only differing workspace details in agent tooltips", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.showTooltips = true;
  const parent = {
    id: "parent",
    projectId: "main",
    worktreePath: null,
    lineage: {},
    activeProviderThreadId: null,
  };
  const child = {
    id: "child",
    projectId: "main",
    worktreePath: null as string | null,
    branch: null as string | null,
    title: "Worker",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }] as ModelSelection["options"],
    },
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent" },
  };
  state.projects = [
    { id: "main", environmentId: "test", title: "Main", workspaceRoot: "/main" },
    {
      id: "other",
      environmentId: "elsewhere",
      title: "Wrong environment",
      workspaceRoot: "/wrong",
    },
    { id: "other", environmentId: "test", title: "Other project", workspaceRoot: "/other" },
  ];
  state.shells = [{ environmentId: "test", source: child }];
  state.configs.set("test", {
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        models: [
          { slug: "gpt-5.4", name: "My GPT model", shortName: "My GPT", aliases: ["model-alias"] },
        ],
      },
    ],
  });
  const projection = {
    thread: parent,
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      {
        id: "agent",
        childThreadId: "child",
        origin: "app_owned",
        driver: "codex",
        providerInstanceId: "codex",
        title: "Worker",
        prompt: "Check",
        model: "gpt-5.4",
        status: "pending",
        startedAt: null,
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
      },
    ],
  };
  state.projection = projection;
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={EnvironmentId.make("test")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => {
    renderer = create(panel);
  });
  const text = (visibleOnly = false) => {
    const read = (node: ReactTestInstance | string): string => {
      if (typeof node === "string") return node;
      if (visibleOnly && node.props.className === "sr-only") return "";
      // The row's own line repeats the model; this test reads the hover card.
      if (node.props["data-subagent-line"] !== undefined) return "";
      return node.children.map(read).join("");
    };
    return read(renderer.root);
  };
  const rerender = async (source = child) => {
    state.shells = [{ environmentId: "test", source: { ...source } }];
    await act(async () => renderer.update(cloneElement(panel)));
  };
  const nativeProjection = {
    ...projection,
    subagents: [{ ...projection.subagents[0], origin: "provider_native" }],
  };
  expect(text()).toContain("My GPT · high");
  state.projection = nativeProjection;
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("My GPT");
  expect(text()).not.toContain("My GPT · high");
  state.projection = projection;
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).not.toContain("Tokens");
  expect(text()).not.toContain("Open subagent");
  expect(text()).not.toContain("Project");
  expect(text()).not.toContain("Worktree");
  expect(text()).not.toContain("Workspace");

  for (const [model, expected] of [
    [null, "Not reported"],
    ["", "Not reported"],
    ["   ", "Not reported"],
    ["model-alias", "My GPT"],
    ["gpt-5.5", "GPT-5.5"],
    ["custom/model-v1", "custom/model-v1"],
  ] as const) {
    state.projection = {
      ...projection,
      subagents: [{ ...projection.subagents[0], model }],
    };
    await act(async () => renderer.update(cloneElement(panel)));
    expect(text()).toContain(expected);
    if (!model?.trim() || model === "gpt-5.5" || model === "custom/model-v1") {
      expect(text()).not.toContain(" · high");
    } else {
      expect(text()).toContain(`${expected} · high`);
    }
    expect(text()).not.toContain("Unknown");
    if (!model?.trim()) expect(text()).not.toContain("My GPT");
  }

  for (const driver of [
    "codex",
    "claudeAgent",
    "cursor",
    "opencode",
    "grok",
    "antigravity",
    "pi",
    "acpRegistry",
  ]) {
    state.projection = {
      ...projection,
      subagents: [{ ...projection.subagents[0], driver, model: null }],
    };
    await act(async () => renderer.update(cloneElement(panel)));
    expect(text()).toContain("Not reported");
    expect(text()).not.toContain("My GPT");
  }

  state.projection = projection;
  for (const [options, expected] of [
    [[{ id: "effort", value: "max" }], " · max"],
    [[{ id: "reasoning", value: "low" }], " · low"],
    [[{ id: "variant", value: "high" }], " · high"],
    [[{ id: "reasoningEffort", value: "none" }], " · none"],
    [[{ id: "reasoningEffort", value: true }], ""],
    [[{ id: "serviceTier", value: "fast" }], ""],
    [[], ""],
    [undefined, ""],
  ] as const) {
    child.modelSelection.options = options;
    await rerender();
    expect(text()).toContain(`My GPT${expected}`);
    if (!expected) expect(text()).not.toContain("My GPT ·");
  }
  const speedConfig = state.configs.get("test");
  const serviceTier: ProviderOptionDescriptor = {
    id: "serviceTier",
    label: "Service Tier",
    type: "select",
    currentValue: "priority",
    options: [
      { id: "default", label: "Standard", isDefault: true },
      { id: "priority", label: "Fast" },
      { id: "ultrafast", label: "Ultrafast" },
      { id: "flex", label: "Flex" },
    ],
  };
  const fastMode: ProviderOptionDescriptor = {
    id: "fastMode",
    label: "Fast Mode",
    type: "boolean",
    currentValue: true,
  };
  for (const [driver, descriptor, value, iconLabel] of [
    ["codex", serviceTier, "default", ""],
    ["codex", serviceTier, "priority", "Fast mode on"],
    ["codex", serviceTier, "ultrafast", "Ultrafast mode on"],
    ["codex", serviceTier, "flex", ""],
    ["codex", serviceTier, "unknown", ""],
    [
      "codex",
      { ...serviceTier, options: serviceTier.options.filter(({ id }) => id !== "ultrafast") },
      "ultrafast",
      "",
    ],
    ["codex", serviceTier, true, ""],
    ["codex", serviceTier, undefined, ""],
    ["claudeAgent", fastMode, true, "Fast mode on"],
    ["claudeAgent", fastMode, false, ""],
    ["cursor", fastMode, true, "Fast mode on"],
    ["cursor", fastMode, false, ""],
    ["opencode", fastMode, true, "Fast mode on"],
    ["cursor", fastMode, "true", ""],
    ["cursor", serviceTier, "priority", ""],
  ] as const) {
    state.configs.set("test", {
      providers: [
        {
          instanceId: "codex",
          driver,
          models: [
            {
              slug: "gpt-5.4",
              name: "My GPT",
              capabilities: { optionDescriptors: [descriptor] },
            },
          ],
        },
      ],
    });
    child.modelSelection.options = [
      { id: "reasoningEffort", value: "high" },
      ...(value === undefined ? [] : [{ id: descriptor.id, value }]),
    ];
    await rerender();
    expect(text(true)).toContain("My GPT · high");
    expect(text(true)).not.toMatch(/Fast|Ultrafast|Normal|Standard|Flex/);
    expect(text()).toContain(`My GPT · ${iconLabel}high`);
    if (!iconLabel) expect(text()).not.toContain("mode on");
    child.modelSelection.options = child.modelSelection.options.filter(
      ({ id }) => id !== "reasoningEffort",
    );
    await rerender();
    expect(text()).not.toContain(" · high");
    expect(text(true)).not.toMatch(/Fast|Ultrafast|Normal|Standard|Flex/);
    if (iconLabel) expect(text()).toContain(iconLabel);
    else expect(text()).not.toContain("mode on");
  }
  state.configs.set("test", {
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Work account",
        models: [
          {
            slug: "gpt-5.4",
            name: "My GPT",
            capabilities: { optionDescriptors: [serviceTier] },
          },
        ],
      },
      {
        instanceId: "codex_personal",
        driver: "codex",
        displayName: "Personal account",
        models: [],
      },
    ],
  });
  child.modelSelection.options = [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "priority" },
  ];
  await rerender();
  // The default instance keeps the plain brand, so its account name stays out.
  expect(text(true)).toContain("My GPT · high");
  expect(text()).toContain("My GPT · Fast mode onhigh");
  expect(text()).not.toContain("Work account");
  expect(text()).not.toContain("Personal account");
  state.projection = nativeProjection;
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).not.toMatch(/Fast|Ultrafast|Normal|Standard|Flex| · high/);
  state.projection = projection;
  for (const modelSelection of [
    { ...child.modelSelection, instanceId: "other" },
    { ...child.modelSelection, model: "gpt-5.5" },
  ]) {
    await rerender({ ...child, modelSelection });
    expect(text()).not.toMatch(/Fast|Ultrafast|Normal|Standard|Flex| · high/);
  }
  state.shells = [];
  for (const status of ["running", "completed", "failed"] as const) {
    state.projection = {
      ...projection,
      subagents: [
        {
          ...projection.subagents[0],
          origin: "provider_native",
          status,
          modelSelection: {
            instanceId: "codex",
            model: "gpt-5.4",
            options: [
              { id: "reasoningEffort", value: "low" },
              { id: "serviceTier", value: "ultrafast" },
            ],
          },
        },
      ],
    };
    await act(async () => renderer.update(cloneElement(panel)));
    expect(text()).toContain("My GPT · Ultrafast mode onlow");
    expect(text()).not.toContain(" · high");
  }
  state.projection = projection;
  state.configs.set("test", speedConfig);
  child.modelSelection.options = [{ id: "reasoningEffort", value: "high" }];
  await rerender({ ...child, modelSelection: { ...child.modelSelection, instanceId: "other" } });
  expect(text()).not.toContain("My GPT ·");
  const config = state.configs.get("test");
  state.configs.clear();
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("GPT-5.4");
  expect(text()).not.toContain("GPT-5.4 ·");
  await rerender();
  expect(text()).toContain("GPT-5.4 · high");
  state.configs.set("test", config);
  for (const model of ["custom/model-v1", "custom/model-v2"]) {
    state.projection = {
      ...projection,
      subagents: [{ ...projection.subagents[0], model }],
    };
    await rerender({
      ...child,
      modelSelection: { ...child.modelSelection, model: "custom/model-v1" },
    });
    expect(text().includes(`${model} · high`)).toBe(model === "custom/model-v1");
  }

  state.projection = {
    ...projection,
    subagents: [
      {
        ...projection.subagents[0],
        progress: "Checking the latest changes",
        result: "Old intermediate result",
      },
    ],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("Checking the latest changes");
  expect(text()).not.toContain("Old intermediate result");
  const result = "Final checks passed. " + "More detail. ".repeat(50) + "Hidden tail";
  state.projection = {
    ...projection,
    subagents: [
      { ...projection.subagents[0], status: "failed", progress: "Stale progress", result },
    ],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("Final checks passed.");
  expect(text()).not.toContain("Stale progress");
  expect(text()).not.toContain("Hidden tail");
  expect(text()).not.toContain(result);
  state.projection = projection;

  child.worktreePath = "/main/worktrees/checker";
  await rerender();
  expect(text()).toContain("Worktree");
  expect(text()).toContain("checker");
  expect(text()).not.toContain("/main/worktrees");
  expect(text()).not.toContain("Project");

  child.branch = "fix/checker";
  await rerender();
  expect(text()).toContain("Branch");
  expect(text()).toContain("fix/checker");
  expect(text()).not.toContain("Worktree");
  expect(text()).not.toContain("/main/worktrees");

  state.hidden = true;
  await rerender();
  expect(text()).not.toContain("fix/checker");
  state.hidden = false;
  child.projectId = "other";
  child.worktreePath = null;
  child.branch = null;
  await rerender();
  expect(text()).toContain("Other project");
  expect(text()).toContain("Workspace");
  expect(text()).toContain("other");
  expect(text()).not.toContain("/other");
  expect(text()).not.toContain("Wrong environment");
  state.hidden = true;
  await rerender();
  expect(text()).not.toContain("Other project");
  expect(text()).not.toContain("other");
  state.hidden = false;
  expect(text()).not.toContain("Worktree");

  state.shells = [];
  state.configs.clear();
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("GPT-5.4");
  expect(text()).not.toContain("GPT-5.4 ·");
  expect(text()).not.toContain("gpt-5.4");
  expect(text()).not.toContain("Project");
  expect(text()).not.toContain("Workspace");

  for (const [driver, model, expected] of [
    ["codex", "gpt-5.3-codex-spark", "GPT-5.3-Codex-Spark"],
    ["codex", "custom/model-v2", "custom/model-v2"],
    ["claudeAgent", "gpt-5.4", "GPT-5.4"],
    ["claudeAgent", "claude-opus-4-6", "Claude Opus 4.6"],
    ["cursor", "composer-2", "Composer 2"],
    ["grok", "grok-4-fast", "Grok 4 Fast"],
    ["antigravity", "gemini-3.8-flash-high", "Gemini 3.8 Flash High"],
    ["opencode", "anthropic/claude-sonnet-4-6", "anthropic/Claude Sonnet 4.6"],
    ["codex", null, "Not reported"],
  ] as const) {
    state.projection = {
      ...projection,
      subagents: [{ ...projection.subagents[0], driver, model }],
    };
    await act(async () => renderer.update(cloneElement(panel)));
    expect(text()).toContain(expected);
  }
});

it("shows the parent's own visible status as parent and child activity change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("test");
  const parent = {
    id: "parent",
    title: "Parent conversation",
    status: "completed",
    activityRunStatus: "running",
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  const child = {
    id: "child",
    title: "Current fork",
    status: "completed",
    lineage: { parentThreadId: "parent", relationshipToParent: "fork" },
  };
  state.projection = {
    thread: { ...child, activeProviderThreadId: null },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [],
  };
  const shells = (parentSource: typeof parent, childSource: typeof child) => [
    { environmentId, source: parentSource },
    { environmentId, source: childSource },
  ];
  state.shells = shells(parent, child);
  const panel = (
    <ThreadRelationshipsPanel environmentId={environmentId} threadId={ThreadId.make("child")} />
  );
  await act(async () => {
    renderer = create(panel);
  });
  const visibleText = () =>
    renderer.root
      .findAll((node) => typeof node.type === "string" && node.props.className !== "sr-only")
      .flatMap((node) => node.children.filter((child) => typeof child === "string"))
      .join(" ");
  expect(visibleText()).toContain("Parent conversation");
  expect(visibleText()).toContain("Running");
  state.shells = shells(
    { ...parent, activityRunStatus: "completed" },
    { ...child, status: "running" },
  );
  await act(async () => renderer.update(cloneElement(panel)));
  expect(visibleText()).toContain("Done");
  expect(visibleText()).not.toContain("Running");
});

it("merges back without pulling a reader who went to another chat away from it", async () => {
  // Bug covered: the merge opened the parent whenever it was done, also from another chat.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("test");
  const parent = {
    id: "parent",
    title: "Parent conversation",
    status: "completed",
    lineage: { parentThreadId: null, relationshipToParent: null },
  };
  const fork = {
    id: "fork",
    title: "Fork",
    status: "completed",
    lineage: { parentThreadId: "parent", relationshipToParent: "fork" },
  };
  state.projection = {
    thread: { ...fork, activeProviderThreadId: null },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [],
  };
  state.shells = [parent, fork].map((source) => ({ environmentId, source }));
  await act(async () => {
    renderer = create(
      <ThreadRelationshipsPanel environmentId={environmentId} threadId={ThreadId.make("fork")} />,
    );
  });
  const mergeWhile = async (meanwhile: () => void, result: unknown = { _tag: "Success" }) => {
    let finish!: (result: unknown) => void;
    state.command.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await act(async () =>
      renderer.root
        .findByProps({ "aria-label": "Merge back to Parent conversation", type: "button" })
        .props.onClick(),
    );
    meanwhile();
    await act(async () => finish(result));
  };

  state.pathname = "/test/fork";
  await mergeWhile(() => {}, AsyncResult.failure(Cause.interrupt()));
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.toast.mock.calls).toMatchObject([
    [{ type: "warning", description: expect.stringMatching(/parent chat/i) }],
  ]);
  const firstId = state.command.mock.lastCall![0].input.commandId;
  expect(firstId).toBeTypeOf("string");
  state.toast.mockClear();
  await mergeWhile(() => {
    state.pathname = "/test/elsewhere";
  });
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.command.mock.lastCall![0].input.commandId).toBe(firstId);
  const notice = state.toast.mock.calls[0]?.[0] as {
    title: string;
    actionProps: { onClick: () => void };
  };
  expect(notice.title).toBe("Merged back into “Parent conversation”");
  notice.actionProps.onClick();
  expect(state.navigate).toHaveBeenCalledOnce();

  state.navigate.mockClear();
  state.toast.mockClear();
  state.pathname = "/test/fork";
  await mergeWhile(() => {});
  expect(state.toast).not.toHaveBeenCalled();
  expect(state.navigate.mock.calls[0]?.[0]).toMatchObject({
    params: { environmentId, threadId: "parent" },
  });
});

it.each(["source", "target"])(
  "shows transfer lifecycle states when viewing the %s thread",
  async (currentThreadId) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const environmentId = EnvironmentId.make("test");
    const threads = ["source", "target"].map((id) => ({
      id,
      title: `${id} conversation`,
      status: "running",
      activityRunStatus: "running",
      lineage: { parentThreadId: null, relationshipToParent: null },
    }));
    state.shells = threads.map((source) => ({ environmentId, source }));
    const labels: Record<OrchestrationV2ContextTransfer["status"], string> = {
      pending: "Queued",
      resolved_native: "Resolved (native)",
      resolved_portable: "Resolved (portable)",
      failed: "Failed",
      consumed: "Consumed",
      superseded: "Superseded",
    };
    const panel = (
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={ThreadId.make(currentThreadId)}
      />
    );
    for (const [status, label] of Object.entries(labels)) {
      state.projection = {
        thread: {
          ...threads.find((thread) => thread.id === currentThreadId),
          activeProviderThreadId: null,
        },
        runs: [],
        providerThreads: [],
        providerSessions: [],
        subagents: [],
        contextTransfers: [{ sourceThreadId: "source", targetThreadId: "target", status }],
      };
      await act(async () => {
        if (status === "pending") renderer = create(panel);
        else renderer.update(cloneElement(panel));
      });
      const visibleText = renderer.root
        .findAll((node) => typeof node.type === "string")
        .flatMap((node) => node.children.filter((child) => typeof child === "string"))
        .join(" ");
      expect(visibleText).toContain(
        currentThreadId === "source" ? "target conversation" : "source conversation",
      );
      expect(visibleText).toContain(label);
      expect(visibleText).not.toContain("Unknown");
      expect(visibleText).not.toContain("Running");
    }
  },
);

it("opens and stops a remote subagent without a local child, then lists it with what came of it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const agent = {
    id: "remote-agent",
    childThreadId: "studio-child",
    remote: { environmentId: "studio" },
    origin: "app_owned",
    threadId: "parent",
    runId: "run-parent",
    nativeTaskRef: null,
    driver: "codex",
    providerInstanceId: "codex-studio",
    title: "Review Studio changes",
    prompt: "Review the change",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
  };
  const projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null }, activeProviderThreadId: null },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [agent],
  };
  state.projection = projection;
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={EnvironmentId.make("mac")}
      threadId={ThreadId.make("parent")}
    />
  );
  await act(async () => {
    renderer = create(panel);
  });
  const text = () =>
    renderer.root
      .findAll((node) => typeof node.type === "string")
      .flatMap((node) => node.children.filter((child) => typeof child === "string"))
      .join(" ");
  const open = () =>
    renderer.root
      .findAllByType("button")
      .find((button) =>
        button.findAllByType("span").some((span) => span.children.includes(agent.title)),
      )!;
  await act(async () => open().props.onClick({ detail: 1 }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "studio", threadId: "studio-child" },
  });
  state.projection = {
    ...projection,
    subagents: [
      {
        ...agent,
        usageLimitPause: { resetAt: new Date(2026, 11, 20, 3, 5).toISOString(), planName: "Pro" },
      },
    ],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text().replace(/\s/gu, " ")).toContain("Paused · Pro limit · resumes 3:05 AM");
  await act(async () =>
    renderer.root.findByProps({ "aria-label": `Stop subagent ${agent.title}` }).props.onClick(),
  );
  expect(state.command).toHaveBeenCalledWith({
    environmentId: "studio",
    input: { threadId: "studio-child" },
  });
  state.projection = {
    ...projection,
    subagents: [
      {
        ...agent,
        status: "completed",
        result: "Review complete",
        completedAt: DateTime.makeUnsafe("2026-09-16T12:01:00Z"),
      },
    ],
  };
  await act(async () => renderer.update(cloneElement(panel)));
  expect(text()).toContain("Finished");
  expect(text()).toContain("Review complete");
  expect(text()).toContain(agent.title);
  await act(async () => open().props.onClick({ detail: 0 }));
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "studio", threadId: "studio-child" },
  });

  // The user continues in the child's own chat. The lead's report stays finished.
  const followUp = DateTime.makeUnsafe("2026-09-16T12:02:00Z");
  const showChild = async (running: boolean) => {
    const source = {
      id: agent.childThreadId,
      title: agent.title,
      lineage: {
        parentThreadId: "parent",
        parentEnvironmentId: "mac",
        relationshipToParent: "subagent",
      },
      status: running ? "running" : "completed",
      updatedAt: followUp,
      latestRunRequestedAt: followUp,
      latestRunStartedAt: followUp,
      latestRunCompletedAt: running ? null : DateTime.makeUnsafe("2026-09-16T12:03:00Z"),
      activityRunStatus: running ? "running" : null,
      activityRunStartedAt: running ? followUp : null,
      pendingRuntimeRequest: null,
    };
    state.shells = [{ environmentId: agent.remote.environmentId, id: source.id, source }];
    await act(async () => renderer.update(cloneElement(panel)));
  };
  await showChild(true);
  expect(text()).toContain("Subagents · 1 running");
  expect(text()).not.toContain("Finished");
  await showChild(false);
  expect(text()).toContain("Finished");
  expect(text()).not.toContain("1 running");
});

it("asks before stopping a subagent, and stops nothing when the answer is no", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetConfirmDialogForTests();
  const unregister = registerConfirmDialogHost();
  const child = {
    id: "child",
    title: "Worker",
    lineage: { parentThreadId: "parent", relationshipToParent: "subagent" },
  };
  state.shells = [{ environmentId: "test", source: child }];
  state.projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null }, activeProviderThreadId: null },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      {
        id: "agent",
        childThreadId: "child",
        origin: "app_owned",
        threadId: "parent",
        runId: null,
        nativeTaskRef: null,
        driver: "codex",
        providerInstanceId: "codex",
        title: "Worker",
        prompt: "Check the change",
        model: "gpt-5.4",
        status: "running",
        progress: null,
        result: null,
        startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
        completedAt: null,
        updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
      },
    ],
  };
  await act(async () => {
    renderer = create(
      <ThreadRelationshipsPanel
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("parent")}
      />,
    );
  });
  const stopButton = () => renderer.root.findByProps({ "aria-label": "Stop subagent Worker" });
  try {
    // A stray click only opens the question.
    await act(async () => stopButton().props.onClick());
    expect(state.command).not.toHaveBeenCalled();
    expect(readConfirmDialogState()).toMatchObject({
      status: "confirming",
      variant: "destructive",
      message: expect.stringContaining("Stop subagent “Worker”?"),
    });
    await act(async () => respondToConfirmDialog(false));
    completeConfirmDialogClose();
    expect(state.command).not.toHaveBeenCalled();

    await act(async () => stopButton().props.onClick());
    await act(async () => respondToConfirmDialog(true));
    completeConfirmDialogClose();
    expect(state.command).toHaveBeenCalledExactlyOnceWith({
      environmentId: "test",
      input: { threadId: "child" },
    });

    const working = (runId: string) => ({
      environmentId: "test",
      source: { ...child, activeRunId: runId, latestRunId: runId },
    });
    state.command.mockClear();
    state.shells = [working("original")];
    await act(async () => stopButton().props.onClick());
    // A second window stopped this turn and gave the subagent another task.
    state.shells = [working("next")];
    await act(async () => respondToConfirmDialog(true));
    completeConfirmDialogClose();
    expect(state.command).not.toHaveBeenCalled();
    expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "info" }));

    await act(async () => stopButton().props.onClick());
    await act(async () => respondToConfirmDialog(true));
    completeConfirmDialogClose();
    expect(state.command).toHaveBeenCalledExactlyOnceWith({
      environmentId: "test",
      input: { threadId: "child", runId: "next" },
    });
  } finally {
    unregister();
    resetConfirmDialogForTests();
  }
});

it("opens an idle delegated child from the family even though the navigation snapshot omitted it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("remote");
  const parent = ThreadId.make("parent");
  const child = ThreadId.make("idle-delegated");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  state.projection = {
    thread: { id: parent, lineage },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    subagents: [],
    contextTransfers: [],
  };
  const headerShell = { environmentId, source: { id: parent, lineage } };
  const childShell = {
    environmentId,
    source: {
      id: child,
      title: "Finished delegated chat",
      lineage: { ...lineage, parentThreadId: parent, relationshipToParent: "subagent" },
      creationSource: "mcp",
      createdBy: "agent",
      status: "completed",
      latestRunId: null,
      archivedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-10-18T12:00:00Z"),
    },
  };
  state.shells = [headerShell];
  const panel = <ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />;
  await act(async () => {
    renderer = create(panel);
  });
  expect(state.readFamily).toHaveBeenCalledWith(environmentId, parent, "newest");
  expect(JSON.stringify(renderer.toJSON())).not.toContain(childShell.source.title);
  state.shells = [headerShell, childShell];
  await act(async () => renderer.update(cloneElement(panel)));
  const childButton = renderer.root
    .findAllByType("button")
    .find((node) =>
      node.findAllByType("span").some((span) => span.children.includes(childShell.source.title)),
    );
  expect(childButton).toBeDefined();
  await act(async () => childButton?.props.onClick({ detail: 1 }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: child },
  });
});

it("keeps a deleted chat's report but leaves it out of the link to Team", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = ThreadId.make("parent");
  const environmentId = EnvironmentId.make("test");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  state.projection = {
    thread: { id: parent, lineage },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: ["kept", "deleted", "archived"].map((name) => ({
      id: name,
      threadId: parent,
      childThreadId: name,
      title: name,
      status: "completed",
      origin: "app_owned",
      driver: "codex",
      providerInstanceId: "codex",
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(1),
      updatedAt: DateTime.makeUnsafe(1),
    })),
  };
  state.shells = [{ environmentId, source: { id: parent, lineage } }];
  const panel = <ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />;
  await act(async () => {
    renderer = create(panel);
  });
  const labels = () =>
    renderer.root
      .findAllByType("button")
      .map((node) => node.children.filter((child) => typeof child === "string").join(""));
  expect(labels()).toContain("All 3 on one page");
  state.deleted = new Set(["deleted", "another lead's chat"]);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(labels()).toContain("View 2 on one page");
  expect(JSON.stringify(renderer.toJSON())).toContain("deleted");

  state.deleted = new Set(["deleted", "kept"]);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(labels()).toContain("Open team page");
  state.deleted = new Set(["deleted", "kept", "archived"]);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(labels()).not.toContain("Open team page");
  expect(labels().join(" ")).not.toContain("on one page");
});

it("leaves a remote subagent deleted in this session out of the Team link count", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = ThreadId.make("parent");
  const environmentId = EnvironmentId.make("mac");
  const remoteEnv = EnvironmentId.make("tower");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  state.projection = {
    thread: { id: parent, lineage },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents: [
      {
        id: "kept",
        threadId: parent,
        childThreadId: "kept",
        title: "kept",
        status: "completed",
        startedAt: DateTime.makeUnsafe("2026-12-24T10:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-24T10:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-24T10:01:00.000Z"),
      },
      {
        id: "far",
        threadId: parent,
        childThreadId: "far-chat",
        title: "far",
        status: "completed",
        remote: { environmentId: remoteEnv },
        startedAt: DateTime.makeUnsafe("2026-12-24T10:00:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-24T10:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-24T10:01:00.000Z"),
      },
    ],
  };
  const panel = <ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />;
  await act(async () => {
    renderer = create(panel);
  });
  const labels = () =>
    renderer.root
      .findAllByType("button")
      .map((node) => node.children.filter((child) => typeof child === "string").join(""));
  expect(labels()).toContain("All 2 on one page");

  state.remoteDeletedKeys = new Set([`${remoteEnv}:far-chat`]);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(labels()).toContain("Open team page");
  expect(labels().join(" ")).not.toContain("All 2 on one page");
  expect(JSON.stringify(renderer.toJSON())).toContain("far");

  state.deleted = new Set(["kept"]);
  await act(async () => renderer.update(cloneElement(panel)));
  expect(labels()).not.toContain("Open team page");
  expect(labels().join(" ")).not.toContain("on one page");
});

it("counts older finished subagents it has no rows for, and reads them once the list is used", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("remote");
  const parent = ThreadId.make("parent");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  const finished = (index: number) => ({
    environmentId,
    source: {
      id: ThreadId.make(`done-${index}`),
      title: `Finished ${index}`,
      lineage: { ...lineage, parentThreadId: parent, relationshipToParent: "subagent" },
      creationSource: "mcp",
      createdBy: "agent",
      status: "completed",
      latestRunId: null,
      latestRunCompletedAt: DateTime.makeUnsafe(index * 60_000),
      archivedAt: null,
      updatedAt: DateTime.makeUnsafe(index * 60_000),
    },
  });
  state.projection = {
    thread: { id: parent, lineage },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    // Recorded in the open part of the chat, though its chat's row was left out.
    subagents: [
      {
        id: "task-0",
        threadId: parent,
        childThreadId: "done-0",
        title: "Finished 0",
        status: "completed",
        origin: "app_owned",
        driver: "codex",
        providerInstanceId: "codex",
        startedAt: DateTime.makeUnsafe(0),
        completedAt: DateTime.makeUnsafe(600 * 60_000),
        updatedAt: DateTime.makeUnsafe(0),
      },
    ],
    contextTransfers: [],
  };
  const header = { environmentId, source: { id: parent, lineage } };
  state.shells = [header, ...Array.from({ length: 12 }, (_, index) => finished(500 - index))];
  state.olderFinishedIds = Array.from({ length: 488 }, (_, index) =>
    ThreadId.make(`done-${487 - index}`),
  );
  const panel = <ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />;
  await act(async () => {
    renderer = create(panel);
  });
  const text = () => JSON.stringify(renderer.toJSON());
  const button = (label: string) =>
    renderer.root
      .findAllByType("button")
      .find((node) => JSON.stringify(node.children.map(String)).includes(label));
  // 12 rows and 488 ids, one of them recorded in the chat: 500 in all.
  const all = renderer.root
    .findAllByType("button")
    .find((node) => ownText(node) === "All 500 finished");
  expect(all).toBeDefined();
  const recorded = renderer.root
    .findAllByType("button")
    .find((node) =>
      node.findAllByType("span").some((span) => span.children.includes("Finished 0")),
    );
  expect(recorded?.props.disabled).toBeFalsy();
  expect(state.readFamily).not.toHaveBeenCalledWith(environmentId, parent, "all");

  await act(async () => all?.props.onClick());
  expect(state.readFamily).toHaveBeenCalledWith(environmentId, parent, "all");
  expect(text()).toContain("500");
  expect(text()).not.toContain("No subagent by that name.");
  expect(button("Show less")).toBeDefined();

  // A name typed before the older rows are there: the search says that it is not done yet.
  expect(text()).not.toContain("Looking in older ones");
  const field = renderer.root.findByProps({ "aria-label": "Find a finished subagent" });
  await act(async () => field.props.onChange({ currentTarget: { value: "Finished 77" } }));
  expect(text()).toContain("Looking in older ones…");
  state.olderRead = { _tag: "Failure", waiting: false, cause: null };
  await act(async () => renderer.update(cloneElement(panel)));
  await act(async () => field.props.onChange({ currentTarget: { value: "Finished 78" } }));
  expect(text()).toContain("Could not load the older ones.");
  expect(text()).not.toContain("Looking in older ones");
  state.olderRead = { _tag: "Initial", waiting: true };
});

it("counts and lists the subagents that finished on the other computer in turns not loaded", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("mac");
  const parent = ThreadId.make("parent");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  const record = (index: number) => ({
    id: `task-${index}`,
    threadId: parent,
    runId: null,
    childThreadId: `tower-${index}`,
    title: `Finished ${index}`,
    prompt: "",
    status: "completed",
    result: null,
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    remote: { environmentId: "tower" },
    startedAt: DateTime.makeUnsafe(index),
    completedAt: DateTime.makeUnsafe(index * 60_000),
    updatedAt: DateTime.makeUnsafe(index * 60_000),
  });
  state.projection = {
    thread: { id: parent, lineage },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    // What an opened chat brings of its older turns.
    subagents: [record(999)],
    contextTransfers: [],
  };
  state.shells = [{ environmentId, id: parent, source: { id: parent, lineage } }];
  state.finishedRecords = Array.from({ length: 1_000 }, (_, index) => record(index));
  state.remoteFinishedIds = Array.from({ length: 1_000 }, (_, index) =>
    ThreadId.make(`tower-${index}`),
  );
  await act(async () => {
    renderer = create(<ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />);
  });
  const button = (label: string) =>
    renderer.root.findAllByType("button").find((node) => ownText(node) === label);
  expect(button("All 1,000 on one page")).toBeDefined();
  await act(async () => button("All 1,000 finished")?.props.onClick());
  const field = renderer.root.findByProps({ "aria-label": "Find a finished subagent" });
  await act(async () => field.props.onChange({ currentTarget: { value: "Finished 77" } }));
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain("Finished 779");
  expect(text).not.toContain("Looking in older ones");
  expect(button("All 1,000 on one page")).toBeDefined();
  const result = renderer.root
    .findAllByType("button")
    .find((node) =>
      node.findAllByType("span").some((span) => span.children.includes("Finished 779")),
    );
  await act(() => result!.props.onClick({ detail: 1 }));
  // The open transcript lacks this turn. The older record still names the right computer.
  const destination = (index: number) => ({
    environmentId: record(index).remote.environmentId,
    threadId: record(index).childThreadId,
  });
  expect(state.navigate.mock.lastCall?.[0].params).toEqual(destination(779));
  expect(state.navigate.mock.lastCall?.[0].state.subagentResults.slice(0, 4)).toEqual([
    destination(977),
    destination(877),
    destination(779),
    destination(778),
  ]);
  // A long walk unmounts the lead chat. Return to the same list, with the older results.
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(<ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />);
  });
  expect(renderer.root.findByProps({ "aria-label": "Find a finished subagent" }).props.value).toBe(
    "Finished 77",
  );
  expect(JSON.stringify(renderer.toJSON())).toContain("Finished 779");
});

it("opens its menu without a connection and without an error message about chats", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("remote");
  const parent = ThreadId.make("parent");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  state.projection = {
    thread: { id: parent, lineage },
    runs: [{ id: "run" }],
    providerThreads: [],
    providerSessions: [],
    subagents: [],
    contextTransfers: [],
  };
  state.shells = [{ environmentId, id: parent, source: { id: parent, lineage } }];
  state.mayChangeChat = true;
  state.command.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("This computer is not connected.")),
  });
  try {
    await act(async () => {
      renderer = create(
        <ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />,
      );
    });
    const [menu] = renderer.root.findAllByType(Menu);
    await act(async () => menu!.props.onOpenChange(true));
    expect(state.command).toHaveBeenCalled();
    expect(state.toast).not.toHaveBeenCalled();
  } finally {
    state.mayChangeChat = false;
    state.command.mockResolvedValue({ _tag: "Success" });
  }
});

it("keeps the finished list open in the next chat without reading all of it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("remote");
  const parent = ThreadId.make("parent");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  state.projection = {
    thread: { id: parent, lineage },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    subagents: [],
    contextTransfers: [],
  };
  state.shells = [
    { environmentId, source: { id: parent, lineage } },
    {
      environmentId,
      source: {
        id: ThreadId.make("done"),
        title: "Finished one",
        lineage: { ...lineage, parentThreadId: parent, relationshipToParent: "subagent" },
        creationSource: "mcp",
        createdBy: "agent",
        status: "completed",
        latestRunId: null,
        archivedAt: null,
        updatedAt: DateTime.makeUnsafe(0),
      },
    },
  ];
  state.olderFinishedIds = Array.from({ length: 30 }, (_, index) => ThreadId.make(`old-${index}`));
  useThreadDetailsFolds.setState({ open: { agents: true } });
  await act(async () => {
    renderer = create(<ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />);
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("31");
  expect(state.readFamily).not.toHaveBeenCalledWith(environmentId, parent, "all");
  const section = renderer.root.find(
    (node: ReactTestInstance) =>
      node.type === "div" && typeof node.props.onPointerEnter === "function" && node.props.onFocus,
  );
  await act(async () => section.props.onPointerEnter());
  expect(state.readFamily).toHaveBeenCalledWith(environmentId, parent, "all");
});

it("offers a new subagent before the chat has loaded, once the chat list knows it ran", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("remote");
  const threadId = ThreadId.make("parent");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId };
  state.configs.set("remote", { providers: [] });
  const offers = async (shell: { latestRun: object | null; movedTo?: object }) => {
    const { latestRun, ...source } = shell;
    state.shells = [
      {
        environmentId,
        id: threadId,
        latestRun,
        source: { id: threadId, lineage, projectId: "p1", ...source },
      },
    ];
    await act(async () => {
      renderer = create(
        <ThreadRelationshipsPanel environmentId={environmentId} threadId={threadId} />,
      );
    });
    return renderer.root.findAllByType(NewSubagentControl).length === 1;
  };
  expect(await offers({ latestRun: { status: "completed" } })).toBe(true);
  expect(await offers({ latestRun: null })).toBe(false);
  expect(await offers({ latestRun: { status: "completed" }, movedTo: { label: "Mac" } })).toBe(
    false,
  );
});

it("keeps the failed subagents of a team at work in sight, ahead of newer results", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 23, 8, minute));
  const job = (name: string, status: string, start: number, end: number | null = null) => ({
    id: `task-${name}`,
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: name,
    title: name,
    prompt: "",
    model: null,
    status,
    progress: null,
    result: null,
    startedAt: at(start),
    completedAt: end === null ? null : at(end),
    updatedAt: at(end ?? start),
  });
  const shown = async (worker: ReturnType<typeof job>) => {
    state.projection = {
      thread: {
        id: "parent",
        lineage: { relationshipToParent: null },
        activeProviderThreadId: null,
      },
      runs: [],
      providerThreads: [],
      providerSessions: [],
      contextTransfers: [],
      subagents: [
        job("earlier-team", "failed", 1, 2),
        worker,
        job("broke", "failed", 10, 12),
        job("done-1", "completed", 10, 13),
        job("done-2", "completed", 10, 14),
        job("done-3", "completed", 10, 15),
      ],
    };
    await act(async () => {
      renderer = create(
        <ThreadRelationshipsPanel
          environmentId={EnvironmentId.make("test")}
          threadId={ThreadId.make("parent")}
        />,
      );
    });
    const latest = renderer.root.findByProps({ "aria-label": "Latest finished subagents" });
    return {
      rows: latest
        .findAllByProps({ "data-subagent-row": true })
        .map(
          (row) =>
            row.findAllByType("span").find((span) => typeof span.children[0] === "string")!
              .children[0],
        ),
      failedLabel: JSON.stringify(renderer.toJSON()).includes("1 failed"),
    };
  };
  expect(await shown(job("worker", "running", 10))).toEqual({
    rows: ["broke", "done-3", "done-2"],
    failedLabel: true,
  });
  await act(async () => renderer.unmount());
  // Once nobody works any more, the newest results lead again.
  expect(await shown(job("worker", "completed", 10, 16))).toEqual({
    rows: ["worker", "done-3", "done-2"],
    failedLabel: false,
  });
});

it("caps the running subagents list shorter when finished subagents share the details panel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const environmentId = EnvironmentId.make("remote");
  const parent = ThreadId.make("parent");
  const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: parent };
  const makeSubagent = (id: string, status: "running" | "completed") => ({
    id,
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex-work",
    childThreadId: ThreadId.make(`${id}-chat`),
    title: id,
    status,
    startedAt: DateTime.makeUnsafe("2026-09-21T12:00:00Z"),
    completedAt: status === "completed" ? DateTime.makeUnsafe("2026-09-21T12:01:00Z") : null,
    updatedAt: DateTime.makeUnsafe("2026-09-21T12:01:00Z"),
  });
  state.shells = [{ environmentId, id: parent, source: { id: parent, lineage } }];

  const renderWith = async (subagents: ReadonlyArray<ReturnType<typeof makeSubagent>>) => {
    state.projection = {
      thread: { id: parent, lineage },
      runs: [],
      providerThreads: [],
      providerSessions: [],
      contextTransfers: [],
      subagents,
    };
    await act(async () => {
      renderer = create(
        <ThreadRelationshipsPanel environmentId={environmentId} threadId={parent} />,
      );
    });
    const list = renderer.root.findByProps({ "aria-label": "Running subagents" });
    return String(list.props.className);
  };

  const onlyRunning = await renderWith([makeSubagent("live-1", "running")]);
  expect(onlyRunning).toContain("max-h-[18.75rem]");

  const mixed = await renderWith([
    makeSubagent("live-1", "running"),
    makeSubagent("done-1", "completed"),
  ]);
  expect(mixed).toContain("max-h-[11.25rem]");
  expect(mixed).not.toContain("max-h-[18.75rem]");
});
