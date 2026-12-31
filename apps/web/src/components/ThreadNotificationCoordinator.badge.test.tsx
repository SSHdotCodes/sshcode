import {
  type DesktopNotification,
  type DesktopNotificationResponse,
  EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { COMPLETION_ALERT_SETTLE_MS } from "@t3tools/shared/agentAwareness";
import * as Option from "effect/Option";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  shells: new Map(),
  navigate: vi.fn(),
  sound: vi.fn(),
  badge: vi.fn(),
  environmentIds: ["one", "two"],
  showNative: vi.fn(async (_notification: DesktopNotification) => true),
  closeNative: vi.fn(async (_id: string) => {}),
  nativeListeners: new Set<(response: DesktopNotificationResponse) => void>(),
  loadProjection: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: ([id, kind]: [string, "shell" | "snapshot" | "bots" | "requests"]) => {
    if (kind === "bots") return new Set();
    if (kind === "requests") return new Map();
    const shell = state.shells.get(id);
    return kind === "shell" ? shell : Option.getOrNull(shell.snapshot);
  },
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useParams: () => ({}),
  useLocation: () => false,
}));
vi.mock("../hooks/useOverview", () => ({ useOverviewEnabled: () => [true] }));
vi.mock("./ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("../state/shell", () => ({
  environmentShell: { stateValueAtom: (id: string) => [id, "shell"] },
}));
vi.mock("../state/environments", () => ({
  useEnvironmentIds: () => state.environmentIds,
  usePrimaryEnvironmentId: () => state.environmentIds[0],
}));
vi.mock("../state/notificationRequests", () => ({ notificationThreadProjection: "load" }));
vi.mock("../state/threads", () => ({
  botThreadIdsAtom: (id: string) => [id, "bots"],
  environmentThreadShells: { subagentAlertSourcesAtom: (id: string) => [id, "requests"] },
  threadFamilies: { snapshotAtom: (id: string) => [id, "snapshot"] },
  threadEnvironment: {},
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => state.loadProjection }));
vi.mock("../state/use-orchestration-command", () => ({ useOrchestrationCommand: () => vi.fn() }));
vi.mock("../hooks/useSettings", () => ({
  useClientSettingsHydrated: () => true,
  useClientSettings: (
    select: (settings: { notificationMode: string; inAppNotificationsEnabled: boolean }) => unknown,
  ) => select({ notificationMode: state.mode, inAppNotificationsEnabled: state.inApp }),
  getClientSettings: () => ({ notificationMode: state.mode }),
}));
vi.mock("../threadNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../threadNotifications")>()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: vi.fn(),
  setNotificationBadge: state.badge,
}));

import { useChatWindowsStore } from "../chatWindow/chatWindows";
import { ThreadNotificationCoordinator } from "./ThreadNotificationCoordinator";

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let renderer: ReactTestRenderer | undefined;
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: latestTurn.state === "running" ? latestTurn.turnId : null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: "request-1", kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: "request-1", kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}) {
  return {
    status: "live",
    snapshot: Option.some({ threads: [toV2ThreadShell({ ...thread, ...overrides })] }),
  };
}
function mute(environment = "one") {
  const { snapshot }: ReturnType<typeof shell> = state.shells.get(environment);
  const threads = Option.getOrThrow(snapshot).threads.map((chat) => ({
    ...chat,
    notificationsMuted: true,
  }));
  state.shells.set(environment, { status: "live", snapshot: Option.some({ threads }) });
}
function complete(environment = "one", completedAt = "2026-09-13T08:00:00Z") {
  state.shells.set(
    environment,
    shell({ latestTurn: { turnId: "turn", state: "completed", completedAt } }),
  );
}
async function render() {
  await act(async () => {
    if (renderer) renderer.update(<ThreadNotificationCoordinator />);
    else renderer = create(<ThreadNotificationCoordinator />);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(COMPLETION_ALERT_SETTLE_MS);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.clearAllMocks();
  state.mode = "notifications";
  state.inApp = false;
  state.environmentIds = ["one", "two"];
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  state.nativeListeners.clear();
  state.showNative.mockResolvedValue(true);
  state.loadProjection.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Notification", TestNotification);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { focus: vi.fn(), setTimeout, clearTimeout }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      hasFocus: () => focused,
      get visibilityState() {
        return visibility;
      },
    }),
  );
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("counts notifying threads across environments, replaces repeat alerts, and clears on focus", async () => {
  await render();
  complete();
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  complete("one", "2026-09-13T08:01:00Z");
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
  focused = true;
  window.dispatchEvent(new Event("focus"));
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(
    TestNotification.sent.every((notification) => notification.close.mock.calls.length > 0),
  ).toBe(true);
  focused = false;
  complete("two", "2026-09-13T08:02:00Z");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(1);
});

it("does not badge old completions on first load or reconnect", async () => {
  complete();
  await render();
  state.shells.set("one", { status: "connecting", snapshot: Option.none() });
  await render();
  complete("one", "2026-09-13T08:01:00Z");
  await render();
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.badge.mock.calls.every(([count]) => count === 0)).toBe(true);
});

it("alerts once when a run observed on the other computer finishes during reconnect", async () => {
  await render();
  state.shells.set("two", { status: "connecting", snapshot: Option.none() });
  await render();
  complete("two");
  await render();
  expect(TestNotification.sent.map((notification) => notification.tag)).toEqual(["two:thread"]);
  state.shells.set("two", { status: "connecting", snapshot: Option.none() });
  await render();
  complete("two");
  await render();
  expect(TestNotification.sent).toHaveLength(1);
});

it("after eight hours away alerts for a recent result and open requests, not a night of finishes", async () => {
  const chats = Array.from({ length: 60 }, (_, i) => ({ ...thread, id: `chat-${i}` }));
  state.shells.set("one", {
    status: "live",
    snapshot: Option.some({ threads: chats.map(toV2ThreadShell) }),
  });
  await render();
  state.shells.set("one", { status: "connecting", snapshot: Option.none() });
  await render();
  const early = new Date(Date.now() + 60_000).toISOString();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
  });
  const threads = chats.map((chat, i) =>
    toV2ThreadShell({
      ...chat,
      ...(i < 58
        ? {
            latestTurn: {
              turnId: "turn",
              state: "completed",
              completedAt: i === 57 ? new Date().toISOString() : early,
            },
          }
        : { hasPendingUserInput: i === 58, hasPendingApprovals: i === 59 }),
    }),
  );
  state.shells.set("one", { status: "live", snapshot: Option.some({ threads }) });
  await render();
  await render();
  expect(TestNotification.sent.map((n) => n.tag).sort()).toEqual([
    "one:chat-57",
    "one:chat-58",
    "one:chat-59",
  ]);
  expect(state.badge).toHaveBeenLastCalledWith(3);
});

it.each([
  { what: "a ten minute cut", quietMs: 0, awayMs: 10 * 60_000, clockMs: 0 },
  {
    what: "a blip with that computer's clock behind",
    quietMs: 10 * 60_000,
    awayMs: 1_000,
    clockMs: -3 * 60_000,
  },
])("still tells what finished and failed during $what", async ({ quietMs, awayMs, clockMs }) => {
  const chats = ["done", "broken"].map((id) => ({ ...thread, id }));
  const publish = (rows: typeof chats) =>
    state.shells.set("two", {
      status: "live",
      snapshot: Option.some({ threads: rows.map(toV2ThreadShell) }),
    });
  publish(chats);
  await render();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(quietMs);
  });
  state.shells.set("two", { status: "connecting", snapshot: Option.none() });
  await act(async () => renderer!.update(<ThreadNotificationCoordinator />));
  const completedAt = new Date(Date.now() + clockMs).toISOString();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(awayMs);
  });
  publish(
    chats.map((chat, i) => ({
      ...chat,
      latestTurn: { turnId: "turn", state: i === 0 ? "completed" : "error", completedAt },
    })),
  );
  await render();
  await render();
  expect(TestNotification.sent.map((n) => `${n.tag} ${n.title}`).sort()).toEqual([
    "two:broken Failed",
    "two:done Finished",
  ]);
});

it("alerts when a new chat already asks on its first update after an empty list", async () => {
  const empty = { status: "live", snapshot: Option.some({ threads: [] }) };
  state.shells.set("one", empty);
  await render();
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  await render();
  await render();
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Approval needed"]);
});

it.each(["failed", "plan"] as const)(
  "reading a %s alert elsewhere clears it and marking unread does not replay it",
  async (kind) => {
    enableNative();
    await render();
    const result = {
      ...toV2ThreadShell({
        ...thread,
        latestTurn: {
          turnId: "turn",
          state: kind === "failed" ? "error" : "completed",
          completedAt: "2026-09-13T08:00:00Z",
        },
      }),
      interactionMode: "plan",
      hasActionableProposedPlan: kind === "plan",
    };
    const show = async (lastVisitedAt: DateTime.Utc | null) => {
      state.shells.set("one", {
        status: "live",
        snapshot: Option.some({ threads: [{ ...result, lastVisitedAt }] }),
      });
      await render();
    };
    await show(null);
    expect(state.badge).toHaveBeenLastCalledWith(1);
    await show(DateTime.makeUnsafe("2026-09-13T08:01:00Z"));
    expect(state.badge).toHaveBeenLastCalledWith(0);
    await show(SHELL_NOW);
    expect(state.showNative).toHaveBeenCalledOnce();
  },
);

it("keeps an unknown run silent when the other computer reconnects", async () => {
  await render();
  state.shells.set("two", { status: "connecting", snapshot: Option.none() });
  await render();
  state.shells.set(
    "two",
    shell({
      latestTurn: { turnId: "later", state: "completed", completedAt: "2026-09-13T09:05:00Z" },
    }),
  );
  await render();
  expect(TestNotification.sent).toHaveLength(0);
});

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "alerts for a run it has not seen that still waits on the user after a reconnect (%s)",
  async (flag) => {
    const away = async () => {
      state.shells.set("two", { status: "connecting", snapshot: Option.none() });
      await render();
    };
    const waiting = shell({
      latestTurn: { turnId: "later", state: "running", completedAt: null },
      [flag]: true,
    });
    // On the first load, what waits is in the lists; nothing happened while the app looked.
    await away();
    state.shells.set("two", waiting);
    await render();
    expect(TestNotification.sent).toHaveLength(0);

    state.shells.set("two", shell());
    await render();
    await away();
    state.shells.set("two", waiting);
    await render();
    expect(TestNotification.sent.map((notification) => notification.tag)).toEqual(["two:thread"]);

    await away();
    state.shells.set("two", waiting);
    await render();
    expect(TestNotification.sent).toHaveLength(1);
  },
);

it("removes alerts only from environments that leave the client", async () => {
  await render();
  complete("one");
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  const [removed, retained] = TestNotification.sent;
  state.environmentIds = ["two"];
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(removed!.close).toHaveBeenCalledOnce();
  expect(retained!.close).not.toHaveBeenCalled();
  await render();
  expect(removed!.close).toHaveBeenCalledOnce();
  state.environmentIds = [];
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(retained!.close).toHaveBeenCalledOnce();
});

it("starts a fresh count after another native app window gains focus", async () => {
  let clear: (() => void) | undefined;
  const unsubscribe = vi.fn();
  Object.assign(window, {
    desktopBridge: {
      onNotificationBadgeClear: (listener: () => void) => {
        clear = listener;
        return unsubscribe;
      },
    },
  });
  await render();
  complete();
  await render();
  clear!();
  expect(state.badge).toHaveBeenLastCalledWith(0);
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  await act(async () => renderer!.unmount());
  renderer = undefined;
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it.each(["off", "sound", "focused", "denied", "archived"])(
  "does not show visual alerts when %s",
  async (condition) => {
    if (condition === "off" || condition === "sound") state.mode = condition;
    if (condition === "focused") focused = true;
    if (condition === "denied") TestNotification.permission = "denied";
    await render();
    complete();
    if (condition === "archived")
      state.shells.set(
        "one",
        shell({
          archivedAt: "2026-09-13T08:00:00Z",
          hasPendingApprovals: true,
        }),
      );
    await render();
    expect(TestNotification.sent).toHaveLength(0);
    expect(state.badge.mock.calls.every(([count]) => count === 0)).toBe(true);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await render();
    state.shells.set("one", shell({ [flag]: true }));
    await render();
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    await render();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it("shows in-app alerts without adding a badge while focused", async () => {
  state.inApp = true;
  focused = true;
  await render();
  complete();
  await render();
  expect(state.toast).toHaveBeenCalledOnce();
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.badge.mock.calls.every(([count]) => count === 0)).toBe(true);
});

it("badges background failures with in-app notifications enabled", async () => {
  state.inApp = true;
  await render();
  state.shells.set("one", shell({ latestTurn: { ...thread.latestTurn, state: "error" } }));
  await render();
  expect(TestNotification.sent[0]?.title).toBe("Failed");
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(state.toast).not.toHaveBeenCalled();
});

function enableNative() {
  Object.assign(window, {
    desktopBridge: {
      getClientPlatform: () => "darwin",
      showNotification: state.showNative,
      closeNotification: state.closeNative,
      onNotificationResponse: (listener: (response: DesktopNotificationResponse) => void) => {
        state.nativeListeners.add(listener);
        return () => state.nativeListeners.delete(listener);
      },
    },
  });
}

it("counts and replaces native alerts across environments, then clears on focus", async () => {
  enableNative();
  await render();
  complete();
  await render();
  const original = state.showNative.mock.calls[0]![0];
  expect(state.badge).toHaveBeenLastCalledWith(1);
  complete("one", "2026-09-13T08:01:00Z");
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  expect(state.closeNative).toHaveBeenCalledWith(original.id);
  expect(state.showNative.mock.calls.map(([notification]) => notification.tag)).toEqual([
    "one:thread",
    "one:thread",
    "two:thread",
  ]);
  expect(TestNotification.sent).toHaveLength(0);
  focused = true;
  window.dispatchEvent(new Event("focus"));
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(state.nativeListeners.size).toBe(0);
  for (const [notification] of state.showNative.mock.calls)
    expect(state.closeNative).toHaveBeenCalledWith(notification.id);
});

it("removes only the interacted native alert from the badge", async () => {
  enableNative();
  await render();
  complete("one");
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  const first = state.showNative.mock.calls[0]![0];
  await act(async () => {
    for (const listener of state.nativeListeners) listener({ id: first.id, type: "click" });
  });
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "one", threadId: "thread" },
  });
  expect(state.nativeListeners.size).toBe(1);
});

it.each(["focus", "disable", "remove-environment", "unmount"])(
  "cancels a native detail load on %s",
  async (condition) => {
    enableNative();
    let resolve!: (value: { _tag: string }) => void;
    state.loadProjection.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await render();
    state.shells.set("one", shell({ hasPendingUserInput: true }));
    await render();
    expect(state.showNative).not.toHaveBeenCalled();
    if (condition === "focus") {
      focused = true;
      window.dispatchEvent(new Event("focus"));
    } else if (condition === "disable") {
      state.mode = "sound";
      await render();
    } else if (condition === "remove-environment") {
      state.environmentIds = ["two"];
      await render();
    } else {
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    await act(async () => resolve({ _tag: "Failure" }));
    expect(state.showNative).not.toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);
  },
);

it.each([false, true])("closes only the muted chat's system alert (native=%s)", async (native) => {
  if (native) enableNative();
  await render();
  complete("one");
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  mute("one");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  if (native) {
    const [muted, kept] = state.showNative.mock.calls.map(([notification]) => notification);
    expect(state.closeNative).toHaveBeenCalledWith(muted!.id);
    expect(state.closeNative).not.toHaveBeenCalledWith(kept!.id);
  } else {
    expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
    expect(TestNotification.sent[1]!.close).not.toHaveBeenCalled();
  }
});

it("takes back only the alert of the chat whose own window the user goes to", async () => {
  enableNative();
  await render();
  complete("one");
  complete("two");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  const [seen, kept] = state.showNative.mock.calls.map(([notification]) => notification);
  await act(async () =>
    useChatWindowsStore.setState({
      windows: [{ environmentId: "one", threadId: "thread", focused: true }],
    }),
  );
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(state.closeNative).toHaveBeenCalledWith(seen!.id);
  expect(state.closeNative).not.toHaveBeenCalledWith(kept!.id);
  useChatWindowsStore.setState({ windows: [] });
});

it("never shows a native alert whose details arrive after muting", async () => {
  enableNative();
  let resolve!: (value: { _tag: string }) => void;
  state.loadProjection.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await render();
  state.shells.set("one", shell({ hasPendingUserInput: true }));
  await render();
  mute("one");
  await render();
  await act(async () => resolve({ _tag: "Failure" }));
  expect(state.showNative).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("closes native alerts only for environments that leave the client", async () => {
  enableNative();
  await render();
  complete("one");
  complete("two");
  await render();
  const [removed, kept] = state.showNative.mock.calls.map(([notification]) => notification);
  state.environmentIds = ["two"];
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(state.closeNative).toHaveBeenCalledWith(removed!.id);
  expect(state.closeNative).not.toHaveBeenCalledWith(kept!.id);
});

it("retracts the alert and badge when a question is answered or a chat is read elsewhere", async () => {
  enableNative();
  await render();
  state.shells.set("one", shell({ hasPendingUserInput: true }));
  complete("two", "2026-09-13T08:00:00Z");
  await render();
  expect(state.badge).toHaveBeenLastCalledWith(2);
  const [questionAlert, doneAlert] = state.showNative.mock.calls.map(([n]) => n);

  // Answered on the phone: pending request clears and chat resumes.
  state.shells.set("one", shell({ hasPendingUserInput: false }));
  await render();
  expect(state.closeNative).toHaveBeenCalledWith(questionAlert!.id);
  expect(state.badge).toHaveBeenLastCalledWith(1);

  // Read on the phone: server lastVisitedAt advances past completedAt.
  const { snapshot: twoSnapshot }: ReturnType<typeof shell> = state.shells.get("two");
  const twoThreads = Option.getOrThrow(twoSnapshot).threads.map((chat) => ({
    ...chat,
    lastVisitedAt: DateTime.makeUnsafe("2026-09-13T08:01:00Z"),
  }));
  state.shells.set("two", { status: "live", snapshot: Option.some({ threads: twoThreads }) });
  await render();
  expect(state.closeNative).toHaveBeenCalledWith(doneAlert!.id);
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it.each(["snoozed", "archived", "deleted", "settled"] as const)(
  "retracts the alert and badge when a chat is %s",
  async (action) => {
    enableNative();
    await render();
    complete("one");
    complete("two");
    await render();
    expect(state.badge).toHaveBeenLastCalledWith(2);
    const [removed, kept] = state.showNative.mock.calls.map(([n]) => n);
    if (action === "deleted") {
      state.shells.set("one", { status: "live", snapshot: Option.some({ threads: [] }) });
    } else if (action === "archived") {
      state.shells.set("one", shell({ archivedAt: "2026-09-13T08:05:00Z" }));
    } else {
      const { snapshot: oneSnapshot }: ReturnType<typeof shell> = state.shells.get("one");
      const threads = Option.getOrThrow(oneSnapshot).threads.map((chat) => ({
        ...chat,
        ...(action === "settled"
          ? { settledOverride: "settled", settledAt: DateTime.makeUnsafe("2026-09-13T08:05:00Z") }
          : { snoozedUntil: DateTime.makeUnsafe(Date.now() + 60 * 60_000) }),
      }));
      state.shells.set("one", { status: "live", snapshot: Option.some({ threads }) });
    }
    await render();
    expect(state.closeNative).toHaveBeenCalledWith(removed!.id);
    expect(state.closeNative).not.toHaveBeenCalledWith(kept!.id);
    expect(state.badge).toHaveBeenLastCalledWith(1);
  },
);

it("does not alert for a completion already read on another device", async () => {
  enableNative();
  await render();
  const completedAt = "2026-09-13T08:00:00Z";
  const threads = Option.getOrThrow(
    shell({ latestTurn: { turnId: "turn", state: "completed", completedAt } }).snapshot,
  ).threads.map((chat: ReturnType<typeof toV2ThreadShell>) => ({
    ...chat,
    lastVisitedAt: DateTime.makeUnsafe("2026-09-13T08:00:05Z"),
  }));
  state.shells.set("one", { status: "live", snapshot: Option.some({ threads }) });
  await render();
  expect(state.showNative).not.toHaveBeenCalled();
  expect(state.badge.mock.calls.every(([count]) => count === 0)).toBe(true);
});
