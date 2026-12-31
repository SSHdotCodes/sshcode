import { pendingSubagentRequestsByThread } from "@t3tools/client-runtime/state/threads";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { COMPLETION_ALERT_SETTLE_MS } from "@t3tools/shared/agentAwareness";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  type DesktopNotification,
  type DesktopNotificationResponse,
  EnvironmentId,
  NodeId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2UserInputQuestion,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  mode: "off" as ClientSettings["notificationMode"],
  soundEvents: "needs-you" as ClientSettings["notificationSoundEvents"],
  inApp: true,
  privacy: false,
  hydrated: true,
  active: { environmentId: "env-1", threadId: "other-thread" },
  focused: true,
  visible: "visible",
  splitShown: true,
  live: true,
  runId: "run-1",
  completedAt: null as string | null,
  replyPreview: null as string | null,
  archivedAt: null as string | null,
  snoozedUntil: null as string | null,
  input: false,
  inputRequestId: "request-1",
  approval: false,
  plan: false,
  interactionMode: "default" as "default" | "plan",
  sessionError: false,
  turnError: false,
  limited: false,
  retryAt: null as string | null,
  helper: false,
  overview: false,
  onOverview: false,
  overviewEnabled: true,
  primary: "env-1",
  subagent: false,
  bot: false,
  background: [] as ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  delegatedChild: null as "running" | "approval" | "input" | null,
  childRequestId: "request-2",
  nestedChild: false,
  recoveredAncestor: false,
  awayRequest: false,
  muted: false,
  add: vi.fn(
    (_toast: {
      title: string;
      description: string;
      onClose: () => void;
      actionProps: { onClick: () => void };
    }) => "toast-1",
  ),
  close: vi.fn(),
  navigate: vi.fn(),
  sound: vi.fn(),
  loadProjection: vi.fn(),
  waitForConnection: vi.fn(),
  respondToApproval: vi.fn(),
  respondToUserInput: vi.fn(),
  showNative: vi.fn(async (_notification: DesktopNotification) => true),
  closeNative: vi.fn(async (_id: string) => {}),
  focusNative: vi.fn(async () => {}),
  nativeListeners: new Set<(response: DesktopNotificationResponse) => void>(),
  notification: vi.fn(function (_title: string, options: NotificationOptions) {
    return Object.assign(new EventTarget(), { tag: options.tag, close: vi.fn() });
  }),
}));

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T09:00:00.000Z");

function mockThreadShell() {
  return {
    id: state.overview ? "overview-test" : state.helper ? "models:saved" : "thread-1",
    projectId: "project-1",
    title: "Fix the login form",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: state.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: "thread-1",
      parentThreadId: state.subagent ? "parent" : null,
      relationshipToParent: state.subagent ? "subagent" : null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: state.runId,
    activeRunId: null,
    status: state.completedAt
      ? "completed"
      : state.sessionError || state.turnError || state.limited
        ? "failed"
        : "running",
    lastErrorClass: state.limited ? "usage_limit" : null,
    ...(state.retryAt === null ? {} : { providerRetryAt: state.retryAt }),
    pendingRuntimeRequest: state.input
      ? { id: state.inputRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : state.approval
        ? { id: "request-1", kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    replyPreview: state.replyPreview,
    latestUserMessageAt: null,
    hasActionableProposedPlan: state.plan,
    pendingBackgroundTasks: state.background,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: state.completedAt ? DateTime.makeUnsafe(state.completedAt) : undefined,
    archivedAt: state.archivedAt ? DateTime.makeUnsafe(state.archivedAt) : null,
    snoozedUntil: state.snoozedUntil ? DateTime.makeUnsafe(state.snoozedUntil) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(state.muted ? { notificationsMuted: true } : {}),
  };
}

// A delegated child changes while its parent's shell object stays the same.
let stableParent: ReturnType<typeof mockThreadShell> | null = null;
function mockThreads(merged: boolean) {
  if (state.delegatedChild === null) return [mockThreadShell()];
  stableParent ??= mockThreadShell();
  const child = {
    ...mockThreadShell(),
    id: "child-1",
    title: "Review the login form",
    creationSource: "mcp",
    lineage: {
      rootThreadId: "thread-1",
      parentThreadId: state.nestedChild ? "middle" : "thread-1",
      relationshipToParent: "subagent",
    },
    pendingRuntimeRequest:
      state.delegatedChild === "approval"
        ? { id: state.childRequestId, kind: "command", createdAt: SHELL_NOW }
        : state.delegatedChild === "input"
          ? { id: state.childRequestId, kind: "user_input", createdAt: SHELL_NOW }
          : null,
  };
  if (merged && state.recoveredAncestor) {
    const middle = {
      ...child,
      id: "middle",
      title: "Coordinate the review",
      status: "completed",
      lineage: { ...child.lineage, parentThreadId: "thread-1" },
      pendingRuntimeRequest: null,
    };
    return [stableParent, child, middle];
  }
  return [stableParent, child];
}

function mockSubagentAlerts() {
  const threads = mockThreads(true);
  const kinds = pendingSubagentRequestsByThread(threads as never);
  const alerts = new Map();
  for (const [threadId, kind] of kinds) {
    alerts.set(threadId, {
      environmentId: "env-1",
      id: "child-1",
      source: threads[1],
      hasPendingApprovals: kind === "approval",
    });
  }
  if (state.awayRequest)
    alerts.set("thread-1", {
      environmentId: "env-2",
      id: "away",
      source: { pendingRuntimeRequest: { id: "away-approval" } },
      hasPendingApprovals: true,
    });
  return alerts;
}

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) =>
    atom === "bots"
      ? new Set(state.bot ? ["thread-1"] : [])
      : atom === "snapshot"
        ? { threads: mockThreads(true) }
        : atom === "requests"
          ? mockSubagentAlerts()
          : {
              status: state.live ? "live" : "disconnected",
              snapshot: Option.some({ threads: mockThreads(false) }),
            },
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useParams: () => state.active,
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) =>
    select({ pathname: state.onOverview ? "/overview" : "/elsewhere" }),
}));
vi.mock("../hooks/useOverview", () => ({ useOverviewEnabled: () => [state.overviewEnabled] }));
vi.mock("../hooks/useSettings", () => ({
  useClientSettingsHydrated: () => state.hydrated,
  useClientSettings: (
    select: (
      settings: Pick<
        ClientSettings,
        | "notificationMode"
        | "notificationSoundEvents"
        | "inAppNotificationsEnabled"
        | "screenRecordingPrivacy"
      >,
    ) => unknown,
  ) =>
    select({
      notificationMode: state.mode,
      notificationSoundEvents: state.soundEvents,
      inAppNotificationsEnabled: state.inApp,
      screenRecordingPrivacy: state.privacy,
    }),
  getClientSettings: () => ({
    notificationMode: state.mode,
    notificationSoundEvents: state.soundEvents,
  }),
}));
vi.mock("../state/environments", () => ({
  useEnvironmentIds: () => ["env-1"],
  usePrimaryEnvironmentId: () => state.primary,
}));
vi.mock("../state/shell", () => ({
  environmentShell: { stateValueAtom: () => "shell" },
}));
vi.mock("../state/notificationRequests", () => ({ notificationThreadProjection: "load" }));
vi.mock("../state/threads", () => ({
  botThreadIdsAtom: () => "bots",
  environmentThreadShells: { subagentAlertSourcesAtom: () => "requests" },
  threadFamilies: { snapshotAtom: () => "snapshot" },
  threadEnvironment: {
    waitForSendConnection: "wait",
    respondToApproval: "approval",
    respondToUserInput: "input",
  },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "wait" ? state.waitForConnection : state.loadProjection,
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: string) =>
    command === "approval" ? state.respondToApproval : state.respondToUserInput,
}));
vi.mock("../threadNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../threadNotifications")>()),
  playNotificationSound: state.sound,
  setNotificationBadge: vi.fn(),
}));
vi.mock("./ui/toast", () => ({
  toastManager: { add: state.add, close: state.close },
}));

import { type OpenChatWindow, useChatWindowsStore } from "../chatWindow/chatWindows";
import { useAnnouncements } from "../lib/announce";
import { useSplitChatStore } from "../splitChatStore";
import { setNotificationBadge } from "../threadNotifications";
import {
  ThreadNotificationCoordinator,
  threadNotificationTitle,
} from "./ThreadNotificationCoordinator";

let renderer: ReactTestRenderer | undefined;

async function render() {
  await act(() => {
    if (renderer) renderer.update(<ThreadNotificationCoordinator />);
    else renderer = create(<ThreadNotificationCoordinator />);
  });
}

async function advance(ms = COMPLETION_ALERT_SETTLE_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function complete() {
  state.completedAt = "2026-09-13T10:00:00.000Z";
  await render();
  await advance();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.clearAllMocks();
  useSplitChatStore.setState({ split: null });
  Object.assign(state, {
    mode: "off",
    soundEvents: "needs-you",
    inApp: true,
    privacy: false,
    hydrated: true,
    active: { environmentId: "env-1", threadId: "other-thread" },
    focused: true,
    visible: "visible",
    splitShown: true,
    live: true,
    runId: "run-1",
    completedAt: null,
    replyPreview: null,
    archivedAt: null,
    snoozedUntil: null,
    input: false,
    inputRequestId: "request-1",
    approval: false,
    plan: false,
    interactionMode: "default",
    sessionError: false,
    turnError: false,
    limited: false,
    helper: false,
    overview: false,
    onOverview: false,
    overviewEnabled: true,
    primary: "env-1",
    subagent: false,
    bot: false,
    background: [],
    delegatedChild: null,
    childRequestId: "request-2",
    nestedChild: false,
    recoveredAncestor: false,
    awayRequest: false,
    muted: false,
  });
  stableParent = null;
  state.nativeListeners.clear();
  state.loadProjection.mockReset();
  state.waitForConnection.mockResolvedValue({ _tag: "Success" });
  state.respondToApproval.mockResolvedValue({ _tag: "Success" });
  state.respondToUserInput.mockResolvedValue({ _tag: "Success" });
  state.showNative.mockResolvedValue(true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { focus: vi.fn(), setTimeout, clearTimeout }),
  );
  vi.stubGlobal("document", {
    get visibilityState() {
      return state.visible;
    },
    hasFocus: () => state.focused,
    querySelectorAll: (selector: string) =>
      selector === "[data-split-chat]" && state.splitShown ? [{}] : [],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("Notification", Object.assign(state.notification, { permission: "granted" }));
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a chat in a window of its own", () => {
  const own = { environmentId: "env-1", threadId: "thread-1" };
  const openWindow = vi.fn(async () => true);
  const setWindows = (windows: ReadonlyArray<OpenChatWindow>) =>
    act(() => useChatWindowsStore.setState({ windows }));

  beforeEach(() => {
    enableNative();
    openWindow.mockClear();
    Object.assign(window.desktopBridge!, { chatWindows: { open: openWindow } });
  });
  afterEach(() => useChatWindowsStore.setState({ windows: [] }));

  it("raises no alert while the user looks at it there", async () => {
    await setWindows([{ ...own, focused: true }]);
    await render();
    await complete();
    expect(state.showNative).not.toHaveBeenCalled();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("keeps the current chat quiet while the browser beside it has focus", async () => {
    state.active = own;
    Object.assign(window.desktopBridge!, { windowFocus: { get: () => true } });
    await render();
    await complete();
    expect(state.showNative).not.toHaveBeenCalled();
    expect(state.add).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...own, focused: false }],
    [{ environmentId: "env-1", threadId: "another", focused: true }],
  ])("still alerts with %o", async (open) => {
    await setWindows([open]);
    await render();
    await complete();
    expect(state.showNative).toHaveBeenCalledOnce();
  });

  it("opens that window from the alert, not the main one", async () => {
    await setWindows([{ ...own, focused: false }]);
    await render();
    await complete();
    await nativeResponse({ type: "click" });
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(own);
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("opens an approval in the subagent's own window on the other computer", async () => {
    const asking = { environmentId: "env-2", threadId: "away" };
    await setWindows([{ ...asking, focused: false }]);
    await render();
    state.awayRequest = true;
    await render();
    await nativeResponse({ type: "click" });
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(asking);
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.showNative.mock.calls[0]![0].tag).toBe("env-2:away");
  });

  it("clears the lead's badge when the subagent's own window gets focus", async () => {
    await render();
    state.awayRequest = true;
    await render();
    expect(setNotificationBadge).toHaveBeenLastCalledWith(1);
    await setWindows([{ environmentId: "env-2", threadId: "away", focused: true }]);
    expect(state.closeNative).toHaveBeenCalledOnce();
    expect(setNotificationBadge).toHaveBeenLastCalledWith(0);
  });
});

describe("for a screen reader, with every alert off", () => {
  const spoken = () => useAnnouncements.getState().spoken.map(({ text }) => text);
  beforeEach(() => {
    state.inApp = false;
    useAnnouncements.setState({ spoken: [] });
  });

  it("names the chat that finished or asks something", async () => {
    await render();
    await complete();
    expect(spoken()).toEqual(["Finished: Fix the login form"]);
    state.input = true;
    await render();
    expect(spoken()).toEqual(["Finished: Fix the login form", "Question: Fix the login form"]);
    expect(state.add).not.toHaveBeenCalled();
    expect(state.notification).not.toHaveBeenCalled();
  });

  it.each([
    ["is muted", { muted: true }],
    ["is on the screen", { active: { environmentId: "env-1", threadId: "thread-1" } }],
    ["changes while another app is in front", { focused: false }],
  ])("says nothing when the chat %s", async (_, change) => {
    Object.assign(state, change);
    await render();
    await complete();
    expect(spoken()).toEqual([]);
  });

  it("keeps the title to itself in privacy mode", async () => {
    state.privacy = true;
    await render();
    await complete();
    expect(spoken()).toEqual(["Finished: Chat"]);
  });
});

describe("thread notifications", () => {
  it.each([true, false])(
    "stays quiet between delegated wakes and alerts on the final run with focus=%s",
    async (focused) => {
      enableNative();
      state.focused = focused;
      state.soundEvents = "all";
      await render();
      state.completedAt = "2026-09-13T10:00:00.000Z";
      for (const delivery of ["pending", "claimed"] as const) {
        state.background = derivePendingBackgroundWork({
          latestRun: { id: RunId.make(state.runId), ordinal: 2, status: "completed" },
          turnItems: [],
          providerThreads: [],
          subagents: [
            {
              id: NodeId.make("review"),
              origin: "app_owned",
              childThreadId: ThreadId.make("review"),
              status: "completed",
              title: "Review",
              prompt: "",
              completionDelivery: { state: delivery },
            },
          ],
        });
        await render();
        await advance(6_000);
      }
      state.background = [];
      state.runId = "run-2";
      state.completedAt = null;
      await render();
      state.completedAt = "2026-09-13T10:01:00.000Z";
      await render();
      await advance(COMPLETION_ALERT_SETTLE_MS - 1);
      expect(state.sound).not.toHaveBeenCalled();
      expect(state.add).not.toHaveBeenCalled();
      expect(state.notification).not.toHaveBeenCalled();
      expect(state.showNative).not.toHaveBeenCalled();
      await advance(1);
      expect(state.sound).toHaveBeenCalledExactlyOnceWith("completion", expect.any(Function));
      expect(focused ? state.add : state.showNative).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: "Finished" }),
      );
    },
  );

  it("doesn't call a chat finished while a usage limit pauses its subagents", async () => {
    const review = { taskId: "review", kind: "subagent" } as const;
    const usageLimitPause = { resetAt: "2026-09-13T12:00:00.000Z", planName: "Codex" };
    await render();
    state.completedAt = "2026-09-13T10:00:00.000Z";
    state.background = [review];
    await render();
    state.background = [{ ...review, usageLimitPause }];
    await render();
    await advance(6_000);
    expect(state.add).not.toHaveBeenCalled();
    // The limit reset, and the report woke the lead for its last turn.
    state.background = [];
    state.runId = "run-2";
    state.completedAt = null;
    await render();
    state.completedAt = "2026-09-13T10:01:00.000Z";
    await render();
    await advance(6_000);
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Finished" }),
    );
  });

  it("restarts confirmation after a late wake and preserves it across unrelated renders", async () => {
    await render();
    state.completedAt = "2026-09-13T10:00:00.000Z";
    await render();
    await advance(1_000);
    state.background = [{ taskId: "watch", kind: "monitor" }];
    await render();
    await advance();
    state.background = [];
    await render();
    await advance(COMPLETION_ALERT_SETTLE_MS - 1);
    await render();
    expect(state.add).not.toHaveBeenCalled();
    await advance(1);
    expect(state.add).toHaveBeenCalledOnce();
  });

  it.each([1_000, 60_000])(
    "finishes confirming an observed reply across a %i ms disconnect",
    async (away) => {
      enableNative();
      state.soundEvents = "all";
      await render();
      state.completedAt = "2026-09-13T10:00:00.000Z";
      await render();
      await advance(1_000);
      state.live = false;
      await render();
      await advance(away);
      expect(state.showNative).not.toHaveBeenCalled();
      state.live = true;
      await render();
      const remaining = COMPLETION_ALERT_SETTLE_MS - 1_000 - away;
      if (remaining > 0) {
        await advance(remaining - 1);
        expect(state.showNative).not.toHaveBeenCalled();
        await advance(1);
      }
      expect(state.showNative).toHaveBeenCalledOnce();
      await advance();
      expect(state.sound).toHaveBeenCalledOnce();
    },
  );

  it("keeps an overnight finish quiet when its confirmation timer finally runs", async () => {
    enableNative();
    state.soundEvents = "all";
    await render();
    state.completedAt = new Date().toISOString();
    await render();
    vi.setSystemTime(Date.now() + 8 * 60 * 60_000);
    await advance();
    expect(state.showNative).not.toHaveBeenCalled();
    expect(state.sound).not.toHaveBeenCalled();
  });

  it("does not carry a pending confirmation over to a different run after reconnecting", async () => {
    await render();
    state.completedAt = "2026-09-13T10:00:00.000Z";
    await render();
    state.live = false;
    await render();
    state.runId = "unseen";
    state.completedAt = "2026-09-13T10:01:00.000Z";
    state.live = true;
    await render();
    await advance();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("cancels an unconfirmed finish immediately when the agent asks a question", async () => {
    await render();
    state.completedAt = "2026-09-13T10:00:00.000Z";
    await render();
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Question" }),
    );
    await advance();
    expect(state.add).toHaveBeenCalledOnce();
  });

  it.each([true, false])("keeps subagents silent with focus=%s", async (focused) => {
    state.subagent = true;
    state.focused = focused;
    state.mode = "notifications-and-sound";
    await render();
    await complete();
    state.input = true;
    await render();
    expect(state.sound).not.toHaveBeenCalled();
    expect(state.add).not.toHaveBeenCalled();
    expect(state.notification).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "keeps Models completions and questions silent with focus=%s",
    async (focused) => {
      state.helper = true;
      state.focused = focused;
      state.mode = "notifications-and-sound";
      await render();
      await complete();
      state.input = true;
      await render();
      expect(state.sound).not.toHaveBeenCalled();
      expect(state.add).not.toHaveBeenCalled();
      expect(state.notification).not.toHaveBeenCalled();
      expect(state.showNative).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])("keeps a bot's home chat silent with focus=%s", async (focused) => {
    state.bot = true;
    state.focused = focused;
    state.mode = "notifications-and-sound";
    await render();
    await complete();
    state.input = true;
    await render();
    expect(state.sound).not.toHaveBeenCalled();
    expect(state.add).not.toHaveBeenCalled();
    expect(state.notification).not.toHaveBeenCalled();
    expect(state.showNative).not.toHaveBeenCalled();
  });

  it("alerts on the parent when its delegated subagent asks for approval", async () => {
    state.mode = "notifications-and-sound";
    state.delegatedChild = "running";
    await render();
    state.delegatedChild = "approval";
    await render();
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.add).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Approval needed", description: "Fix the login form" }),
    );
  });

  it("replaces a delegated approval when the next one arrives in the same update", async () => {
    enableNative();
    state.delegatedChild = "running";
    await render();
    state.delegatedChild = "approval";
    await render();
    state.childRequestId = "new-approval";
    await render();
    await render();
    expect(state.showNative.mock.calls.map(([alert]) => alert.title)).toEqual([
      "Approval needed",
      "Approval needed",
    ]);
    expect(state.closeNative).toHaveBeenCalledExactlyOnceWith(
      state.showNative.mock.calls[0]![0].id,
    );
    expect(state.nativeListeners.size).toBe(1);
  });

  it("never puts the lead's answer buttons on a subagent's approval", async () => {
    enableNative();
    state.input = true;
    state.delegatedChild = "running";
    await render();
    state.delegatedChild = "approval";
    await render();
    expect(state.showNative).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Approval needed", actions: [], hasReply: false }),
    );
    expect(state.loadProjection).not.toHaveBeenCalled();
  });

  it("keeps the lead quiet when the subagent is already on screen", async () => {
    state.active.threadId = "child-1";
    state.delegatedChild = "running";
    await render();
    state.delegatedChild = "approval";
    await render();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("names a subagent's API key request on its lead", async () => {
    state.delegatedChild = "running";
    await render();
    state.delegatedChild = "input";
    state.childRequestId = "turn-item:secret-request:api-key:child-1:key";
    await render();
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "API key needed", description: "Fix the login form" }),
    );
    state.add.mock.calls[0]![0].actionProps.onClick();
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "child-1" },
    });
  });

  it("alerts on the lead when its subagent on another computer asks for approval", async () => {
    state.mode = "notifications-and-sound";
    await render();
    state.awayRequest = true;
    await render();
    await render();
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Approval needed", description: "Fix the login form" }),
    );
  });

  it.each([
    { focused: true, request: "approval", title: "Approval needed" },
    { focused: false, request: "input", title: "Question" },
  ] as const)(
    "alerts on the root after recovering a nested $request",
    async ({ focused, request, title }) => {
      state.mode = "notifications-and-sound";
      state.focused = focused;
      state.nestedChild = true;
      await render();

      state.delegatedChild = request;
      await render();
      expect(state.sound).not.toHaveBeenCalled();

      state.recoveredAncestor = true;
      await render();
      await render();
      expect(state.sound).toHaveBeenCalledExactlyOnceWith("input", expect.any(Function));
      if (focused) {
        expect(state.add).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ title, description: "Fix the login form" }),
        );
      } else {
        expect(state.notification).toHaveBeenCalledExactlyOnceWith(title, {
          body: "Fix the login form",
          tag: "env-1:thread-1",
          silent: true,
        });
      }
    },
  );

  it("alerts once for an Overview answer and opens Overview from the alert", async () => {
    state.overview = true;
    state.onOverview = true;
    await render();
    state.onOverview = false;
    await complete();
    await render();
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Answer ready",
        description: "Overview",
      }),
    );
    state.add.mock.calls[0]![0].actionProps.onClick();
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/overview" });
  });

  it.each(["reading", "disabled", "secondary", "muted", "stopped", "old"])(
    "keeps Overview quiet when %s",
    async (condition) => {
      state.overview = true;
      state.mode = "notifications-and-sound";
      state.soundEvents = "all";
      if (condition === "reading") state.onOverview = true;
      if (condition === "disabled") state.overviewEnabled = false;
      if (condition === "secondary") state.primary = "env-2";
      if (condition === "muted") state.muted = true;
      if (condition === "old") state.completedAt = "2026-09-13T10:00:00.000Z";
      await render();
      if (condition === "stopped") {
        state.turnError = true;
        await render();
      } else {
        await complete();
      }
      state.onOverview = false;
      await render();
      await advance();
      expect(state.add).not.toHaveBeenCalled();
      expect(state.sound).not.toHaveBeenCalled();
    },
  );

  it("withdraws the Overview alert when the user opens Overview separately", async () => {
    state.overview = true;
    await render();
    await complete();
    state.onOverview = true;
    await render();
    expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  it("alerts once with system alerts off and opens the completed thread", async () => {
    await render();
    await complete();
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    const toast = state.add.mock.calls[0]?.[0];
    expect(toast?.title).toBe("Finished");
    expect(toast?.description).toBe("Fix the login form");
    toast?.actionProps.onClick();
    expect(state.close).toHaveBeenCalledWith("toast-1");
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
    expect(state.notification).not.toHaveBeenCalled();
  });

  it.each(["active", "blurred", "hidden", "archived", "snoozed", "disabled"])(
    "does not show a completion toast for %s threads",
    async (condition) => {
      await render();
      if (condition === "active") state.active.threadId = "thread-1";
      if (condition === "blurred") state.focused = false;
      if (condition === "hidden") state.visible = "hidden";
      if (condition === "archived") state.archivedAt = "2026-09-13T09:00:00.000Z";
      if (condition === "snoozed") state.snoozedUntil = "2099-01-01T00:00:00.000Z";
      if (condition === "disabled") state.inApp = false;
      await complete();
      expect(state.add).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["input", "Question"],
    ["approval", "Approval needed"],
    ["sessionError", "Failed"],
    ["turnError", "Failed"],
    ["limited", "Usage limit reached"],
  ] as const)("uses the same %s event for in-app and desktop alerts", async (event, title) => {
    state.mode = "notifications-and-sound";
    await render();
    state[event] = true;
    await render();
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.add).toHaveBeenLastCalledWith(expect.objectContaining({ title }));
    expect(state.sound).toHaveBeenCalledWith("input", expect.any(Function));
    expect(state.notification).not.toHaveBeenCalled();

    state[event] = false;
    await render();
    state.focused = false;
    state[event] = true;
    await render();
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.notification).toHaveBeenCalledTimes(1);
    expect(state.notification).toHaveBeenCalledWith(title, {
      body: "Fix the login form",
      tag: "env-1:thread-1",
      silent: true,
    });
  });

  it("alerts when only a dev server is left running, not while a monitor can wake the agent", async () => {
    await render();
    state.background = [{ taskId: "watch", kind: "monitor" }];
    await complete();
    expect(state.add).not.toHaveBeenCalled();
    state.background = [{ taskId: "dev", kind: "command" }];
    await render();
    await advance();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.add).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Finished" }));
  });

  it("keeps background desktop alerts when in-app notifications are disabled", async () => {
    state.focused = false;
    state.inApp = false;
    state.mode = "notifications";
    await render();
    await complete();
    expect(state.add).not.toHaveBeenCalled();
    expect(state.notification).toHaveBeenCalledTimes(1);
    state.inApp = true;
    await render();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("does not replay a completion when opting in from all alerts off", async () => {
    state.inApp = false;
    await render();
    await complete();
    state.inApp = true;
    await render();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("compares the environment as well as the thread", async () => {
    state.active = { environmentId: "env-2", threadId: "thread-1" };
    await render();
    await complete();
    expect(state.add).toHaveBeenCalledTimes(1);
  });

  it("does not replay completed threads on first load or reconnect", async () => {
    await complete();
    state.live = false;
    await render();
    state.live = true;
    await render();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("keeps a finished turn silent unless finished turns are asked for too", async () => {
    state.mode = "notifications-and-sound";
    await render();
    await complete();
    expect(state.sound).not.toHaveBeenCalled();
    // The toast still shows: only the sound is limited to chats that need the user.
    expect(state.add).toHaveBeenCalledTimes(1);
  });

  it("keeps sound but replaces the system popup when showing a toast", async () => {
    state.mode = "notifications-and-sound";
    state.soundEvents = "all";
    await render();
    await complete();
    expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.notification).not.toHaveBeenCalled();
  });

  it("keeps system alerts when the app is in the background", async () => {
    state.mode = "notifications";
    state.focused = false;
    await render();
    await complete();
    expect(state.add).not.toHaveBeenCalled();
    expect(state.notification).toHaveBeenCalledWith("Finished", {
      body: "Fix the login form",
      tag: "env-1:thread-1",
      silent: true,
    });
  });

  describe("in a muted chat", () => {
    const NOTHING_SHOWN = () => {
      expect(state.sound).not.toHaveBeenCalled();
      expect(state.add).not.toHaveBeenCalled();
      expect(state.notification).not.toHaveBeenCalled();
      expect(state.showNative).not.toHaveBeenCalled();
    };

    it.each([
      ["finished turn", true],
      ["finished turn", false],
      ["question", true],
      ["question", false],
      ["approval", true],
      ["failure", false],
    ] as const)("keeps a %s silent with focus=%s, also after unmuting", async (event, focused) => {
      enableNative();
      Object.assign(state, { mode: "both", soundEvents: "all", focused, muted: true });
      await render();
      if (event === "question") state.input = true;
      if (event === "approval") state.approval = true;
      if (event === "failure") state.turnError = true;
      if (event === "finished turn") await complete();
      else await render();
      await advance();
      NOTHING_SHOWN();
      state.muted = false;
      await render();
      await advance();
      NOTHING_SHOWN();
    });

    it.each(["approval", "input"] as const)("keeps its subagent's %s silent", async (request) => {
      enableNative();
      Object.assign(state, { mode: "both", muted: true, delegatedChild: "running" });
      await render();
      state.delegatedChild = request;
      await render();
      await advance();
      NOTHING_SHOWN();
    });

    it("drops a finish still waiting to be confirmed", async () => {
      state.soundEvents = "all";
      await render();
      state.completedAt = "2026-09-13T10:00:00.000Z";
      await render();
      state.muted = true;
      await render();
      await advance();
      state.muted = false;
      await render();
      await advance();
      NOTHING_SHOWN();
    });

    it("alerts again for what happens after unmuting", async () => {
      state.muted = true;
      await render();
      await complete();
      state.muted = false;
      await render();
      state.runId = "run-2";
      state.completedAt = null;
      state.input = true;
      await render();
      expect(state.add).toHaveBeenCalledOnce();
    });
  });

  it.each(["answered", "muted", "opened", "removed"] as const)(
    "withdraws a toast and a sound still loading when the request is %s",
    async (change) => {
      state.mode = "notifications-and-sound";
      await render();
      state.input = true;
      await render();
      const shouldPlay = state.sound.mock.calls[0]![1];
      expect(shouldPlay()).toBe(true);
      if (change === "answered") state.input = false;
      if (change === "muted") state.muted = true;
      if (change === "opened") state.active.threadId = "thread-1";
      if (change === "removed") {
        await act(() => renderer?.unmount());
        renderer = undefined;
      } else await render();
      expect(shouldPlay()).toBe(false);
      expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
    },
  );

  it("withdraws the lead's toast when opening the subagent that asked", async () => {
    await render();
    state.awayRequest = true;
    await render();
    expect(state.add).toHaveBeenCalledOnce();
    state.active = { environmentId: "env-2", threadId: "away" };
    await render();
    expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  it("closes the chat's open in-app alert when it is muted", async () => {
    await render();
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledOnce();
    expect(state.close).not.toHaveBeenCalled();
    state.muted = true;
    await render();
    expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  it("leaves an in-app alert that already closed alone when the chat is muted", async () => {
    await render();
    state.input = true;
    await render();
    state.add.mock.calls[0]![0].onClose();
    state.muted = true;
    await render();
    expect(state.close).not.toHaveBeenCalled();
  });

  it("names questions, key requests and finished chats", () => {
    expect(threadNotificationTitle("completion", "ready", undefined)).toBe("Finished");
    expect(threadNotificationTitle("input", "input", "runtime-request:ask-user:t:k")).toBe(
      "Question",
    );
    expect(threadNotificationTitle("input", "input", "turn-item:secret-request:api-key:t:k")).toBe(
      "API key needed",
    );
    expect(threadNotificationTitle("input", "input", "turn-item:secret-request:t:k")).toBe(
      "Secret needed",
    );
    expect(threadNotificationTitle("input", "approval", "request-1")).toBe("Approval needed");
  });

  it("says a chat failed only after the last of its automatic retries", async () => {
    state.mode = "notifications-and-sound";
    state.focused = false;
    await render();
    for (const attempt of [1, 2, 3]) {
      Object.assign(state, { turnError: true, retryAt: "2026-09-13T09:00:05.000Z" });
      await render();
      Object.assign(state, { turnError: false, retryAt: null, runId: `retry-${attempt}` });
      await render();
    }
    expect(state.notification).not.toHaveBeenCalled();
    expect(state.sound).not.toHaveBeenCalled();
    state.turnError = true;
    await render();
    expect(state.notification).toHaveBeenCalledTimes(1);
    expect(state.notification).toHaveBeenCalledWith("Failed", expect.anything());
  });

  it("replaces an in-app question when the next request arrives without a gap", async () => {
    await render();
    state.input = true;
    await render();
    state.inputRequestId = "turn-item:secret-request:api-key:thread-1:second";
    await render();
    expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual([
      "Question",
      "API key needed",
    ]);
    expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  describe("when a snooze runs out", () => {
    const WAKE = 60 * 60_000;
    beforeEach(() => {
      Object.assign(state, { mode: "notifications", focused: false });
      vi.setSystemTime("2026-09-13T09:00:00.000Z");
    });
    const snooze = () => {
      state.snoozedUntil = new Date(Date.now() + WAKE).toISOString();
      return render();
    };
    const titles = () => state.notification.mock.calls.map(([title]) => title);

    it.each([
      ["question", "input", "Question"],
      ["approval", "approval", "Approval needed"],
    ] as const)("tells of a %s that came meanwhile", async (_, request, title) => {
      await render();
      await snooze();
      state[request] = true;
      await render();
      await advance(WAKE - 1_000);
      expect(titles()).toEqual([]);
      await advance(2_000);
      expect(titles()).toEqual([title]);
      await advance(WAKE);
      expect(titles()).toEqual([title]);
    });

    it("tells again of a question put off until then", async () => {
      await render();
      state.input = true;
      await render();
      await snooze();
      expect(titles()).toEqual(["Question"]);
      await advance(WAKE + 1_000);
      expect(titles()).toEqual(["Question", "Question"]);
    });

    it("tells it once the other computer is back, when it ran out meanwhile", async () => {
      await render();
      await snooze();
      state.input = true;
      await render();
      state.live = false;
      await render();
      await advance(WAKE + 1_000);
      expect(titles()).toEqual([]);
      state.live = true;
      await render();
      expect(titles()).toEqual(["Question"]);
    });

    it.each([
      ["was answered", { input: false }],
      ["was woken by hand", { snoozedUntil: null }],
      ["is muted", { muted: true }],
    ] as const)("stays quiet for a chat that %s", async (_, change) => {
      await render();
      state.input = true;
      await snooze();
      Object.assign(state, change);
      await render();
      await advance(WAKE + 1_000);
      expect(titles()).toEqual([]);
    });
  });

  it("takes back Finished when a question arrives after confirmation", async () => {
    await render();
    await complete();
    state.input = true;
    await render();
    expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual(["Finished", "Question"]);
    expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  it("alerts again for a second request in the same run", async () => {
    state.mode = "notifications";
    state.focused = false;
    await render();
    state.input = true;
    state.inputRequestId = "runtime-request:ask-user:thread-1:first";
    await render();
    state.inputRequestId = "turn-item:secret-request:api-key:thread-1:second";
    await render();
    expect(state.notification).toHaveBeenCalledTimes(2);
    expect(state.notification).toHaveBeenNthCalledWith(1, "Question", expect.anything());
    expect(state.notification).toHaveBeenNthCalledWith(2, "API key needed", expect.anything());
  });
});

const question: OrchestrationV2UserInputQuestion = {
  id: "question-1",
  header: "Approach",
  question: "Which approach should I use?",
  options: [
    { label: "Second choice", description: "Second choice", value: " second-value " },
    { label: "First choice (Recommended)", description: "First choice", value: "first-value" },
    { label: "Third choice", description: "Third choice" },
  ],
};

function projection({
  kind = "user_input",
  questions = [question],
  status = "pending",
  responseCapability = "live",
  requestId = "request-1",
  approvalOptions,
}: {
  kind?: "user_input" | "command";
  questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  status?: "pending" | "resolved";
  responseCapability?: "live" | "not_resumable" | "message";
  requestId?: string;
  approvalOptions?: ReadonlyArray<{ label: string; decision: "accept" | "decline" }>;
} = {}) {
  return {
    runtimeRequests: [
      {
        id: RuntimeRequestId.make(requestId),
        kind,
        status,
        createdAt: SHELL_NOW,
        responseCapability: { type: responseCapability },
      },
    ],
    turnItems: [
      {
        type: kind === "user_input" ? "user_input_request" : "approval_request",
        requestId: RuntimeRequestId.make(requestId),
        questions,
        prompt: "Allow running the command?",
        ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
      },
    ],
  };
}

function enableNative(platform = "darwin") {
  state.mode = "notifications-and-sound";
  state.focused = false;
  Object.assign(window, {
    desktopBridge: {
      getClientPlatform: () => platform,
      showNotification: state.showNative,
      closeNotification: state.closeNative,
      focusNotificationWindow: state.focusNative,
      onNotificationResponse: (listener: (response: DesktopNotificationResponse) => void) => {
        state.nativeListeners.add(listener);
        return () => state.nativeListeners.delete(listener);
      },
    },
  });
  state.loadProjection.mockResolvedValue({ _tag: "Success", value: projection() });
}

function delayProjection() {
  let finish!: (details: unknown) => void;
  state.loadProjection.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  return finish;
}

async function nativeResponse(
  response:
    | Omit<Extract<DesktopNotificationResponse, { type: "action" }>, "id">
    | Omit<Extract<DesktopNotificationResponse, { type: "reply" }>, "id">
    | { type: "click" },
  index = 0,
) {
  const id = state.showNative.mock.calls[index]![0].id;
  await act(async () => {
    for (const listener of state.nativeListeners) listener({ id, ...response });
  });
}

describe("mac notification responses", () => {
  it("cancels a sound still decoding when the Mac alert has been used", async () => {
    enableNative();
    await render();
    state.input = true;
    await render();
    const shouldPlay = state.sound.mock.calls[0]![1];
    expect(shouldPlay()).toBe(true);
    await nativeResponse({ type: "click" });
    expect(shouldPlay()).toBe(false);
  });

  it("leaves a question with private choices for the chat", async () => {
    enableNative();
    const options = [
      { label: "ghp_madeUp0123456789abcdefABCDEF", description: "First choice" },
      { label: "Second choice", description: "Second choice" },
    ];
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: projection({ questions: [{ ...question, options }] }),
    });
    await render();
    state.input = true;
    await render();
    expect(state.showNative.mock.calls[0]![0].actions).toEqual([]);
    await nativeResponse({ type: "click" });
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it.each(["mac", "browser", "fallback", "in-app"] as const)(
    "includes the result on %s without another chat read",
    async (surface) => {
      if (surface !== "in-app") enableNative(surface === "browser" ? "linux" : "darwin");
      if (surface === "fallback") state.showNative.mockResolvedValue(false);
      await render();
      state.replyPreview = "Fixed the form. Token ghp_madeUp0123456789abcdefABCDEF";
      await complete();
      const reply = "Fixed the form. Token [REDACTED]";
      if (surface === "mac") {
        expect(state.showNative.mock.calls[0]![0]).toMatchObject({
          title: "Finished",
          subtitle: "Fix the login form",
          body: reply,
        });
      } else {
        const text =
          surface === "in-app"
            ? state.add.mock.calls[0]![0].description
            : state.notification.mock.calls[0]![1].body;
        expect(text).toContain("Fix the login form");
        expect(text).toContain(reply);
        expect(text).not.toContain("ghp_");
      }
      expect(state.loadProjection).not.toHaveBeenCalled();
    },
  );

  it.each(["private", "overview"] as const)("keeps the reply out of a %s alert", async (mode) => {
    enableNative();
    state.privacy = mode === "private";
    state.overview = mode === "overview";
    await render();
    state.replyPreview = "Unpublished report";
    await complete();
    expect(state.showNative).toHaveBeenCalledOnce();
    expect(JSON.stringify(state.showNative.mock.calls)).not.toContain("Unpublished report");
  });

  it("opens Overview on a Mac click without exposing the question or answer", async () => {
    enableNative();
    state.overview = true;
    state.onOverview = true;
    await render();
    await complete();
    expect(state.showNative).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Answer ready",
        body: "Overview",
      }),
    );
    await nativeResponse({ type: "click" });
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/overview" });
  });
  it.each(["user_input", "command"] as const)(
    "drops a %s answered on another device before its details arrive",
    async (kind) => {
      enableNative();
      state.loadProjection.mockResolvedValue({
        _tag: "Success",
        value: projection({ kind, status: "resolved" }),
      });
      await render();
      state.input = kind === "user_input";
      state.approval = kind === "command";
      await render();
      expect(state.showNative).not.toHaveBeenCalled();
      expect(state.notification).not.toHaveBeenCalled();
      expect(state.sound).not.toHaveBeenCalled();
      expect(state.nativeListeners.size).toBe(0);
      expect(setNotificationBadge).toHaveBeenLastCalledWith(0);
      expect(setNotificationBadge).not.toHaveBeenCalledWith(1);
    },
  );

  it("still opens a question whose text is missing from the server's snapshot", async () => {
    enableNative();
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: { ...projection(), turnItems: [] },
    });
    await render();
    state.input = true;
    await render();
    expect(state.showNative).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Question", actions: [], hasReply: false }),
    );
    await nativeResponse({ type: "click" });
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it("withdraws the plain alert if a late snapshot shows an answer elsewhere", async () => {
    enableNative();
    const finish = delayProjection();
    await render();
    state.input = true;
    await render();
    await advance(6_000);
    expect(state.showNative).toHaveBeenCalledOnce();
    expect(setNotificationBadge).toHaveBeenLastCalledWith(1);
    await act(async () => finish({ _tag: "Success", value: projection({ status: "resolved" }) }));
    expect(state.closeNative).toHaveBeenCalledExactlyOnceWith(
      state.showNative.mock.calls[0]![0].id,
    );
    expect(setNotificationBadge).toHaveBeenLastCalledWith(0);
    expect(state.nativeListeners.size).toBe(0);
  });

  it("alerts once even when loading an approval stalls", async () => {
    enableNative();
    const finish = delayProjection();
    await render();
    state.approval = true;
    await render();
    await advance(6_000);
    expect(state.showNative).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Approval needed", actions: [], hasReply: false }),
    );
    await act(async () => finish({ _tag: "Success", value: projection({ kind: "command" }) }));
    expect(state.showNative).toHaveBeenCalledOnce();
    expect(state.sound).toHaveBeenCalledOnce();
    await nativeResponse({ type: "click" });
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it.each([
    [0, "first-value"],
    [1, " second-value "],
    [2, "Third choice"],
  ])("answers option %s using its card value", async (actionIndex, answer) => {
    enableNative();
    state.inputRequestId = "runtime-request:ask-user:thread-1:question";
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: projection({ requestId: state.inputRequestId }),
    });
    await render();
    state.input = true;
    await render();
    expect(state.showNative).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Question",
        subtitle: "Fix the login form",
        body: question.question,
        tag: "env-1:thread-1",
        actions: ["First choice (Recommended)", "Second choice", "Third choice"],
        hasReply: true,
      }),
    );
    expect(state.notification).not.toHaveBeenCalled();
    expect(state.sound).toHaveBeenCalledWith("input", expect.any(Function));
    await nativeResponse({ type: "action", actionIndex: Number(actionIndex) });
    expect(state.waitForConnection).toHaveBeenCalledOnce();
    expect(state.loadProjection).toHaveBeenCalledTimes(2);
    expect(state.loadProjection).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { threadId: "thread-1" },
    });
    expect(state.respondToUserInput).toHaveBeenCalledExactlyOnceWith({
      environmentId: "env-1",
      input: {
        threadId: "thread-1",
        requestId: state.inputRequestId,
        resendAfterSocketLoss: true,
        answers: { "question-1": answer },
      },
    });
  });

  it.each([undefined, "seeded text"])(
    "normalizes a custom reply like the card with initial text %s",
    async (initialAnswer) => {
      enableNative();
      state.loadProjection.mockResolvedValue({
        _tag: "Success",
        value: projection({ questions: [{ ...question, initialAnswer }] }),
      });
      await render();
      state.input = true;
      await render();
      await nativeResponse({ type: "reply", reply: "  my answer  " });
      expect(state.respondToUserInput).toHaveBeenCalledWith(
        expect.objectContaining({
          input: {
            threadId: "thread-1",
            requestId: "request-1",
            resendAfterSocketLoss: true,
            answers: { "question-1": initialAnswer === undefined ? "my answer" : "  my answer  " },
          },
        }),
      );
    },
  );

  it.each(["multiple", "multi-select", "no-custom", "not-resumable", "free-text", "message"])(
    "respects the card's %s question capabilities",
    async (condition) => {
      enableNative();
      const questions =
        condition === "multiple"
          ? [question, { ...question, id: "question-2" }]
          : [
              {
                ...question,
                ...(condition === "multi-select" ? { multiSelect: true } : {}),
                ...(condition === "no-custom" ? { allowCustomAnswer: false } : {}),
                ...(condition === "free-text" ? { options: [] } : {}),
              },
            ];
      state.loadProjection.mockResolvedValue({
        _tag: "Success",
        value: projection({
          questions,
          responseCapability:
            condition === "not-resumable"
              ? "not_resumable"
              : condition === "message"
                ? "message"
                : "live",
        }),
      });
      await render();
      state.input = true;
      await render();
      const notification = state.showNative.mock.calls[0]![0];
      expect(notification.hasReply).toBe(["free-text", "message"].includes(condition));
      expect(notification.actions).toHaveLength(
        ["no-custom", "message"].includes(condition) ? 3 : 0,
      );
      if (condition === "multiple" || condition === "multi-select") {
        await nativeResponse({ type: "click" });
        expect(state.navigate).toHaveBeenCalled();
        expect(state.respondToUserInput).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    "resolved",
    "different-request",
    "unavailable",
    "changed-question",
    "revoked-custom",
    "empty-reply",
  ])("opens the chat without answering when %s", async (condition) => {
    enableNative();
    await render();
    state.input = true;
    await render();
    if (condition === "unavailable") state.loadProjection.mockResolvedValue({ _tag: "Failure" });
    else
      state.loadProjection.mockResolvedValue({
        _tag: "Success",
        value: projection({
          ...(condition === "resolved" ? { status: "resolved" } : {}),
          ...(condition === "different-request" ? { requestId: "new-request" } : {}),
          ...(condition === "changed-question"
            ? { questions: [{ ...question, id: "new-question" }] }
            : {}),
          ...(condition === "revoked-custom"
            ? { questions: [{ ...question, allowCustomAnswer: false }] }
            : {}),
        }),
      });
    await nativeResponse({
      type: "reply",
      reply: condition === "empty-reply" ? "   " : "my answer",
    });
    expect(state.respondToUserInput).not.toHaveBeenCalled();
    expect(state.respondToApproval).not.toHaveBeenCalled();
    if (condition === "resolved") {
      expect(state.add).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "This request is closed.",
          description: "Your answer wasn't sent.",
        }),
      );
    }
    expect(state.focusNative).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
  });

  it.each(["accept", "decline"])("sends the approval card's %s decision", async (decision) => {
    enableNative();
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: projection({ kind: "command" }),
    });
    await render();
    state.approval = true;
    await render();
    expect(state.showNative).toHaveBeenCalledWith(
      expect.objectContaining({ actions: ["Approve", "Decline"], hasReply: false }),
    );
    await nativeResponse({ type: "action", actionIndex: decision === "accept" ? 0 : 1 });
    expect(state.respondToApproval).toHaveBeenCalledExactlyOnceWith({
      environmentId: "env-1",
      input: {
        threadId: "thread-1",
        requestId: "request-1",
        decision,
      },
    });
    expect(state.respondToUserInput).not.toHaveBeenCalled();
  });

  it("does not offer approval decisions the provider omitted", async () => {
    enableNative();
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: projection({
        kind: "command",
        approvalOptions: [{ decision: "decline", label: "Decline" }],
      }),
    });
    await render();
    state.approval = true;
    await render();
    expect(state.showNative.mock.calls[0]![0].actions).toEqual(["Decline"]);
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: projection({ kind: "command", status: "resolved" }),
    });
    await nativeResponse({ type: "action", actionIndex: 0 });
    expect(state.respondToApproval).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalled();
  });

  it.each(["failure", "throw"])(
    "falls back to a plain native alert on a details %s",
    async (failure) => {
      enableNative();
      if (failure === "throw") state.loadProjection.mockRejectedValue(new Error("Offline"));
      else state.loadProjection.mockResolvedValue({ _tag: "Failure" });
      await render();
      state.input = true;
      await render();
      expect(state.showNative).toHaveBeenCalledWith(
        expect.objectContaining({ body: "Fix the login form", actions: [], hasReply: false }),
      );
      await nativeResponse({ type: "click" });
      expect(state.navigate).toHaveBeenCalled();
    },
  );

  it.each(["key", "secret", "completedAt", "sessionError", "limited"])(
    "keeps %s alerts click-only",
    async (condition) => {
      enableNative();
      await render();
      if (condition === "key" || condition === "secret") {
        state.input = true;
        state.inputRequestId =
          condition === "key"
            ? "turn-item:secret-request:api-key:one"
            : "turn-item:secret-request:one";
      } else if (condition === "completedAt") state.completedAt = "2026-09-13T10:00:00Z";
      else if (condition === "sessionError") state.sessionError = true;
      else state.limited = true;
      await render();
      if (condition === "completedAt") await advance();
      expect(state.showNative).toHaveBeenCalledWith(
        expect.objectContaining({ actions: [], hasReply: false }),
      );
      expect(state.loadProjection).not.toHaveBeenCalled();
      await nativeResponse({ type: "click" });
      expect(state.navigate).toHaveBeenCalled();
    },
  );

  it.each(["linux", "win32"])("keeps web notifications on %s", async (platform) => {
    enableNative(platform);
    await render();
    await complete();
    expect(state.notification).toHaveBeenCalledOnce();
    expect(state.showNative).not.toHaveBeenCalled();
    expect(state.loadProjection).not.toHaveBeenCalled();
  });

  it("keeps the in-app path while focused on mac", async () => {
    enableNative();
    state.focused = true;
    await render();
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledOnce();
    expect(state.showNative).not.toHaveBeenCalled();
    expect(state.loadProjection).not.toHaveBeenCalled();
  });

  it("falls back to web notifications when native presentation fails", async () => {
    enableNative();
    state.showNative.mockResolvedValue(false);
    await render();
    await complete();
    expect(state.notification).toHaveBeenCalledWith(
      "Finished",
      expect.objectContaining({ silent: true }),
    );
  });

  it("ignores replaced notifications and duplicate actions", async () => {
    enableNative();
    await render();
    state.input = true;
    await render();
    const oldListener = [...state.nativeListeners][0]!;
    state.inputRequestId = "request-2";
    state.loadProjection.mockResolvedValue({
      _tag: "Success",
      value: projection({ requestId: "request-2" }),
    });
    await render();
    await act(async () =>
      oldListener({ id: state.showNative.mock.calls[0]![0].id, type: "action", actionIndex: 0 }),
    );
    expect(state.respondToUserInput).not.toHaveBeenCalled();
    const latestListener = [...state.nativeListeners][0]!;
    const response = {
      id: state.showNative.mock.calls[1]![0].id,
      type: "action" as const,
      actionIndex: 0,
    };
    await act(async () => {
      latestListener(response);
      latestListener(response);
    });
    expect(state.respondToUserInput).toHaveBeenCalledOnce();
    expect(state.respondToUserInput).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ requestId: "request-2" }) }),
    );
  });

  it("warns when another device beats a reply from a Mac alert", async () => {
    enableNative();
    await render();
    state.input = true;
    await render();
    state.respondToUserInput.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("This was already answered."))),
    );
    await nativeResponse({ type: "reply", reply: "my answer" });
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "This was already answered.",
        description: "Your answer wasn't sent.",
      }),
    );
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it("opens the original chat if submitting the answer fails", async () => {
    enableNative();
    await render();
    state.input = true;
    await render();
    state.active = { environmentId: "different", threadId: "different" };
    await render();
    state.respondToUserInput.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Offline"))),
    );
    await nativeResponse({ type: "action", actionIndex: 0 });
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
  });

  it("suppresses in-app toasts for a chat already visible in the second split pane", async () => {
    const env = EnvironmentId.make("env-1");
    useSplitChatStore.setState({
      split: {
        panes: [
          { environmentId: env, threadId: ThreadId.make("other-thread") },
          { environmentId: env, threadId: ThreadId.make("thread-1") },
        ],
        orientation: "horizontal",
        ratio: 0.5,
      },
    });
    await render();
    await complete();
    expect(state.add).not.toHaveBeenCalled();

    // When the window narrows, the saved pair remains but only the active chat is visible.
    state.splitShown = false;
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Question" }),
    );
    state.input = false;
    state.splitShown = true;
    await render();

    // Moving to a third chat hides the remembered split, so alerts resume.
    state.active = { environmentId: "env-1", threadId: "third-thread" };
    state.completedAt = "2026-09-13T10:01:00.000Z";
    await render();
    await advance();
    expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual(["Question", "Finished"]);
  });

  it.each(["active-tab", "split-pane", "chat-window"] as const)(
    "stays silent when the user is already looking at the chat (%s)",
    async (where) => {
      state.mode = "notifications-and-sound";
      state.soundEvents = "all";
      const env = EnvironmentId.make("env-1");
      if (where === "active-tab") {
        state.focused = true;
        state.active = { environmentId: "env-1", threadId: "thread-1" };
      } else if (where === "split-pane") {
        state.focused = true;
        useSplitChatStore.setState({
          split: {
            panes: [
              { environmentId: env, threadId: ThreadId.make("other-thread") },
              { environmentId: env, threadId: ThreadId.make("thread-1") },
            ],
            orientation: "horizontal",
            ratio: 0.5,
          },
        });
      } else {
        state.focused = false;
        useChatWindowsStore.setState({
          windows: [
            {
              environmentId: env,
              threadId: ThreadId.make("thread-1"),
              focused: true,
            } satisfies OpenChatWindow,
          ],
        });
      }
      await render();
      state.input = true;
      await render();
      expect(state.sound).not.toHaveBeenCalled();
      expect(state.add).not.toHaveBeenCalled();
      expect(state.notification).not.toHaveBeenCalled();
      expect(state.showNative).not.toHaveBeenCalled();
      useChatWindowsStore.setState({ windows: [] });
    },
  );

  it("keeps names hidden while waiting for saved privacy settings", async () => {
    state.hydrated = false;
    await render();
    state.input = true;
    await render();
    expect(state.add.mock.calls[0]![0].description).toBe("Chat");
  });

  it("withdraws an open toast as soon as names are hidden, even offline", async () => {
    await render();
    state.input = true;
    await render();
    state.live = false;
    state.privacy = true;
    await render();
    expect(state.close).toHaveBeenCalledExactlyOnceWith("toast-1");
    state.live = true;
    await render();
    expect(state.add).toHaveBeenCalledOnce();
  });

  it("withdraws a detailed Mac alert when names are hidden", async () => {
    enableNative();
    await render();
    state.input = true;
    await render();
    const alert = state.showNative.mock.calls[0]![0];
    state.privacy = true;
    await render();
    expect(state.closeNative).toHaveBeenCalledExactlyOnceWith(alert.id);
    expect(state.nativeListeners.size).toBe(0);
    expect(state.showNative).toHaveBeenCalledOnce();
  });

  it("drops details that arrive after names are hidden", async () => {
    enableNative();
    const finish = delayProjection();
    await render();
    state.input = true;
    await render();
    state.privacy = true;
    await render();
    await act(async () => finish({ _tag: "Success", value: projection() }));
    expect(state.showNative).not.toHaveBeenCalled();
  });

  it("hides chat titles and question details when screen-recording privacy is on", async () => {
    state.privacy = true;
    state.focused = true;
    state.inApp = true;
    await render();
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Question", description: "Chat" }),
    );
    expect(state.add.mock.calls[0]![0].description).not.toContain("Fix the login form");

    state.input = false;
    enableNative();
    await render();
    state.input = true;
    await render();
    await act(async () => {});
    expect(state.loadProjection).not.toHaveBeenCalled();
    expect(state.showNative).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Question",
        body: "Chat",
        actions: [],
        hasReply: false,
      }),
    );
  });

  it("announces a normal finish for a plan left over in Code mode", async () => {
    await render();
    state.plan = true;
    await complete();
    expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual(["Finished"]);
  });

  it("alerts for a ready plan without waiting for a monitor or announcing the same finish later", async () => {
    state.interactionMode = "plan";
    await render();
    state.background = [{ taskId: "watch", kind: "monitor" }];
    state.plan = true;
    await complete();
    expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual(["Plan ready"]);
    state.background = [];
    await render();
    await advance();
    state.plan = false;
    await render();
    await advance();
    expect(state.add).toHaveBeenCalledOnce();
  });

  it("alerts immediately as needs-you when a plan is ready to review", async () => {
    state.interactionMode = "plan";
    state.mode = "notifications-and-sound";
    state.soundEvents = "needs-you";
    state.focused = true;
    await render();
    state.completedAt = "2026-09-13T10:00:00.000Z";
    state.plan = true;
    await render();
    expect(state.sound).toHaveBeenCalledExactlyOnceWith("input", expect.any(Function));
    expect(state.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Plan ready", description: "Fix the login form" }),
    );
    // Acting on the plan clears the toast and does not replay a duplicate Finished alert.
    state.plan = false;
    await render();
    await advance();
    expect(state.close).toHaveBeenCalledWith("toast-1");
    expect(state.add).toHaveBeenCalledTimes(1);
  });
});
