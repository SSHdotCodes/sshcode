import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ThreadId,
  type ContextMenuItem,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const OWN_CHAT = { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null };

const state = vi.hoisted(() => ({
  hidden: false,
  granted: new Set<string>(),
  lineage: {} as object,
  runtime: null as object | null,
  settledOverride: null as "settled" | "active" | null,
  subagents: 0,
  metadata: vi.fn(),
  effects: [] as string[],
  copied: null as string | null,
  completed: deferred<void>(),
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("../components/customSnoozeDialogStore", () => ({ requestCustomSnooze: vi.fn() }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => false } }));
vi.mock("../state/broadcast", () => ({
  hasSubagentsToMessage: () => false,
  openBroadcast: () => recordEffect("message-subagents"),
}));
vi.mock("../state/server", () => ({
  serverEnvironment: { threadLinksCommand: { permissionAtom: () => ({}) } },
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    navigate: async (to: { to: string }) =>
      recordEffect(to.to.startsWith("/team/") ? "team-page" : "project-settings"),
  }),
}));
vi.mock("./useTheme", () => ({
  useUiMode: () => ["default", () => undefined],
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readOperateRefusal: () => "This connection cannot change chats.",
}));
vi.mock("../state/entities", () => ({
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readEnvironmentSupportsNotificationMute: () => true,
  readEnvironmentSupportsPinning: () => true,
  readEnvironmentSupportsSettlement: () => true,
  readEnvironmentSupportsSnooze: () => true,
  readEnvironmentSupportsTitleRegeneration: () => true,
  readSubagentCount: () => state.subagents,
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    runtime: state.runtime,
    settledOverride: state.settledOverride,
    latestRun: null,
    lineage: state.lineage,
    archivedAt: null,
    deletedAt: null,
    source: {},
  }),
  useProjects: () => [
    { id: "project", environmentId: "secondary", workspaceRoot: "/worktrees/app-made" },
  ],
  useServerConfigs: () => new Map(),
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "primary" }));
vi.mock("../state/terminalHandoff", () => ({
  useTerminalHandoff: () => ({
    status: null,
    showAction: false,
    allowed: false,
    unavailableReason: null,
    blockReason: null,
    open: async () => {},
    bringBack: async () => {},
  }),
}));
vi.mock("../state/threads", () => ({ threadEnvironment: { updateMetadata: "metadata" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async (input: unknown) => {
    state.metadata(input);
    recordEffect("metadata");
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("../logicalProject", () => ({
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadUnread: () => recordEffect("mark-unread"),
    }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: () => state.completed.resolve() },
}));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  writeTextToClipboard: async (text: string) => {
    state.copied = text;
    recordEffect("copy");
    return true;
  },
  useCopyToClipboard: () => ({
    copyToClipboard: (text: string) => {
      state.copied = text;
      recordEffect("copy");
    },
  }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
vi.mock("./useSettings", () => ({
  clientSettingsHydrated: () => true,
  getClientSettings: () => ({ screenRecordingPrivacy: state.hidden }),
  useClientSettingsHydrated: () => true,
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      screenRecordingPrivacy: state.hidden,
      confirmThreadDelete: true,
      confirmThreadArchive: true,
      timestampFormat: "12-hour",
    }),
}));
vi.mock("./useThreadActions", () => ({
  useThreadActions: () =>
    Object.fromEntries(
      [
        "markThreadUnread",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
      ].map((action) => [
        action,
        async () => {
          recordEffect(action === "markThreadUnread" ? "mark-unread" : action);
          return AsyncResult.success(undefined);
        },
      ]),
    ),
}));

import { useThreadActionMenu } from "./useThreadActionMenu";

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = () =>
  useThreadActionMenu({
    threadRef: target,
    onStartRename: () => recordEffect("rename"),
  });

beforeEach(() => {
  state.hidden = false;
  state.granted = new Set(["primary"]);
  state.effects = [];
  state.lineage = OWN_CHAT;
  state.subagents = 0;
  state.metadata.mockReset();
  state.completed = deferred<void>();
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu permissions", () => {
  it("disables mutations for a denied secondary environment", () => {
    createMenu().openMenu(position);
    const items = state.show.mock.calls[0]![0];
    expect(items.find((item) => item.id === "rename")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "delete")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "copy")?.disabled).not.toBe(true);
  });

  it("leaves Rename out where the title cannot be typed over, and keeps its line", () => {
    createMenu().openMenu(position);
    useThreadActionMenu({ threadRef: target }).openMenu(position);
    const [withRename, without] = state.show.mock.calls.map(([items]) => items);
    const at = withRename!.findIndex((item) => item.id === "rename");
    expect(without!.map((item) => item.id)).toEqual(
      withRename!.flatMap((item) => (item.id === "rename" ? [] : [item.id])),
    );
    expect(without![at]).toEqual({ ...withRename![at + 1], separatorBefore: true });
  });

  it("allows the target grant even when the primary environment is denied", () => {
    state.granted = new Set(["secondary"]);
    createMenu().openMenu(position);
    expect(state.show.mock.calls[0]![0].find((item) => item.id === "rename")?.disabled).not.toBe(
      true,
    );
  });

  it("refreshes availability when a retained menu opener gains permission", () => {
    const menu = createMenu();
    menu.openMenu(position);
    expect(state.show.mock.calls[0]![0].find((item) => item.id === "rename")?.disabled).toBe(true);
    state.granted.add("secondary");
    menu.openMenu(position);
    expect(state.show.mock.calls[1]![0].find((item) => item.id === "rename")?.disabled).not.toBe(
      true,
    );
  });

  it.each([
    "rename",
    "regenerate-title",
    "delete",
    "pin",
    "settle",
    "archive",
    "mute-notifications",
  ] as const)("%s rechecks after the native menu closes", async (action) => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve(action);
    await state.completed.promise;
    expect(state.effects).toEqual([]);
  });

  it.each([
    ["mute-notifications", true],
    ["unmute-notifications", false],
  ] as const)("%s saves the choice on the chat", async (action, notificationsMuted) => {
    state.granted.add("secondary");
    state.show.mockResolvedValue(action);
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.metadata).toHaveBeenCalledExactlyOnceWith({
      environmentId: "secondary",
      input: { threadId: "thread", notificationsMuted },
    });
  });

  it("names the page with all subagents once the chat has two", () => {
    const labels = () => state.show.mock.calls.at(-1)![0].map((item) => item.label);
    state.subagents = 1;
    createMenu().openMenu(position);
    expect(labels().join()).not.toContain("on one page");
    state.subagents = 18;
    createMenu().openMenu(position);
    expect(labels()).toContain("All 18 subagents on one page");
  });

  it.each([
    ["copy-branch", "main"],
    ["copy-path", "/worktrees/app-made"],
  ] as const)(
    "hides the branch in the menu but copies the real one on %s",
    async (action, copied) => {
      state.hidden = true;
      createMenu().openMenu(position);
      const branch = () =>
        state.show.mock.calls.at(-1)![0].find((item) => item.id === "new-thread-on-branch")?.label;
      const masked = branch();
      expect(masked).toMatch(/^New chat on Branch \w+$/);
      state.hidden = false;
      const choice = deferred<ThreadActionMenuId | null>();
      state.show.mockReturnValue(choice.promise);
      createMenu().openMenu(position);
      expect(branch()).toBe("New chat on main");
      state.hidden = true;
      choice.resolve(action);
      await state.completed.promise;
      expect(state.copied).toBe(copied);
    },
  );

  it("copies the path of a chat's project, also one that the header does not name", async () => {
    // Bug covered: a chat in a folder the app made said it had no path to copy, though the
    // sidebar's menu copied it.
    state.show.mockResolvedValue("copy-path");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.copied).toBe("/worktrees/app-made");
  });

  it("offers Un-settle on a lead marked settled while its subagents are still running", () => {
    state.runtime = { status: "idle" };
    state.settledOverride = "settled";
    try {
      createMenu().openMenu(position);
      const ids = state.show.mock.calls[0]![0].map((item) => item.id);
      expect(ids).toContain("unsettle");
      expect(ids).not.toContain("settle");
    } finally {
      state.runtime = null;
      state.settledOverride = null;
    }
  });

  it("offers no muting on a subagent, whose alerts are its lead chat's", () => {
    state.lineage = {
      rootThreadId: "lead",
      parentThreadId: "lead",
      relationshipToParent: "subagent",
    };
    createMenu().openMenu(position);
    expect(state.show.mock.calls[0]![0].map((item) => item.id)).not.toContain("mute-notifications");
  });

  it.each([
    ["new-thread-on-branch", "draft"],
    ["copy-thread-id", "copy"],
    ["mark-unread", "mark-unread"],
    ["project-settings", "project-settings"],
    ["all-subagents", "team-page"],
  ] as const)("keeps %s available without task permission", async (action, effect) => {
    state.show.mockResolvedValue(action);
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual([effect]);
  });
});
